import * as _debug from 'debug';
import { AggregateOptions, Document, Timestamp } from 'mongodb';
import { getMongoClient } from '../getMongoClient';
import { ANY_TEXT, calculateObjectSize, commandReplyWithin, replyWithin } from '../mongoCompatibility';
import { compileWatchProjection } from './compileWatchProjection';
import { findRefusedIds, MAX_REFUSED_DOCUMENTS, splitIds } from './idBatches';
import { getOperationTime, readAfter } from './operationTime';
import { FILTER_COLLATION, selectByIds } from './queryFilter';
import { ReactiveTaskRegistry, TaskMapEntry } from './ReactiveTaskRegistry';
import { ReactiveTaskInternal, SeenPlanning } from './ReactiveTaskTypes';
import { getErrorCode, isRefusedByServer } from './serverErrors';
import { surviveFailover } from './surviveFailover';
import { findUnreadableIds } from './unreadableIds';

const debug = _debug('mongodash:reactiveTasks:ops');

/** The server reads the documents once per filter, and refuses a pipeline of more than 1000 stages. */
const MAX_FILTERS_PER_PIPELINE = 10;
const MAX_PARALLEL_PIPELINES = 4;
const MAX_FILTERS_BYTES = 4 * 1024 * 1024;
/** No planning waits for so long. A record from further ahead was copied from a cluster with a wrong clock. */
const MAX_PLANNING_LEAD_S = 24 * 60 * 60;

type PlannedTask = ReactiveTaskInternal<Document>;

export interface TaskFailure {
    task: string;
    error: Error;
}

/** The server cannot evaluate the task on this document, usually because an expression fails on it. */
export interface RefusedDocument extends TaskFailure {
    docId: unknown;
}

export interface PlanningResult {
    refusedDocuments: RefusedDocument[];
    /** Some documents of these tasks are not planned although the server could plan them. */
    unfinishedTasks: TaskFailure[];
    /** No task can handle these documents, because the driver cannot ask for them. */
    unreadableIds: unknown[];
}

export interface PlanningOptions {
    allowedTaskNames?: Set<string>;
    /** The cluster time of the newest planned event. */
    eventTime?: Timestamp;
    /** Plans documents without an event. It does not write a record that has not changed. */
    isScan?: boolean;
    /** Takes any time to plan every document that can be planned. */
    isPatient?: boolean;
    /** Asked after every reply of the server. The result means nothing after a stop. */
    shouldStop?: () => boolean;
}

interface PlanningOrder {
    /** The planning sees every write up to this time. The server sets `$$CLUSTER_TIME` after it has read, which is too late. */
    time: Timestamp;
    /** An event comes only when its write and all earlier ones are visible. The time of the server comes sooner. */
    isTimeOfEvent: boolean;
    isScan: boolean;
    /** Plannings with a time up to this one can still be under way, also those that nobody waits for any more. */
    olderUntil: Timestamp;
    /** The only planning that this one replaces. */
    replaced?: SeenPlanning;
}

/** The server ends the planning of a worker before the worker goes on without it. Later, it could bring back an old version. */
const WORKER_LIMITS = { ...replyWithin(30 * 1000), maxTimeMS: 24 * 1000 };

/** Another version has another text. Only decimal places make no difference. */
export const DOCUMENT_VERSION = { $toString: { $toHashedIndexKey: '$$ROOT' } };

/** Keys of the unique index that the planning `$merge` legitimately races on. */
const PLANNING_UNIQUE_KEYS = ['sourceDocId', 'task'];
/** Default name MongoDB gives that index, as it appears in a duplicate-key message. */
const PLANNING_INDEX_NAME = /sourceDocId_1_task_1/;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function isPlanningUniqueViolation(err: any): boolean {
    if (![11000, 11001].includes(getErrorCode(err))) return false;
    // Without a keyPattern we cannot tell which index was hit; treat it as the
    // planning index only if the message names both of its fields, so an
    // unrelated unique index is never silently swallowed.
    const pattern = err.keyPattern ?? err.keyValue;
    if (pattern && typeof pattern === 'object') {
        const keys = Object.keys(pattern);
        return keys.length === PLANNING_UNIQUE_KEYS.length && PLANNING_UNIQUE_KEYS.every((k) => keys.includes(k));
    }
    const message = String(err.errmsg ?? err.message ?? '');
    // Prefer the index name MongoDB reports; fall back to whole-word matches so
    // an app index on e.g. `taskType` is not mistaken for `task`.
    return PLANNING_INDEX_NAME.test(message) || PLANNING_UNIQUE_KEYS.every((k) => new RegExp(`\\b${k}\\b`).test(message));
}

/** `$merge` found no unique index on its `on` fields. */
function isMissingIndexError(error: unknown): boolean {
    return getErrorCode(error) === 51183;
}

/** The expected race on the index that `$merge` needs. Any other unique index, such as one of the application, is a real error. */
export function isDuplicateKeyError(error: unknown): boolean {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const err = error as any;
    if (!err) return false;
    if (isPlanningUniqueViolation(err)) return true;
    if (Array.isArray(err.writeErrors) && err.writeErrors.some((we: unknown) => isPlanningUniqueViolation(we))) return true;
    return false;
}

/** Plans the tasks of changed documents with `$merge` pipelines, which create the records or update the existing ones. */
export class ReactiveTaskOps {
    constructor(
        private registry: ReactiveTaskRegistry,
        private onTaskPlanned: (tasksCollectionName: string, debounceMs: number) => void,
    ) {}

    /** By the name of the source collection. */
    private planningsUnderWay = new Map<string, number>();
    private olderPlanningsUntil?: Promise<Timestamp | undefined>;

    /** The server goes on with a planning also when its client has given up or its leader is gone. */
    public expectOlderPlannings(): void {
        this.olderPlanningsUntil = undefined;
    }

    /**
     * Plans all the tasks, except for the documents that the server refuses.
     *
     * @throws When the documents could not be planned for a temporary reason.
     */
    public async executePlanningPipeline(collectionName: string, sourceDocIds: unknown[], options: PlanningOptions = {}): Promise<PlanningResult> {
        const { eventTime, isScan = false } = options;
        const countUnderWay = () => this.planningsUnderWay.get(collectionName) ?? 0;
        this.planningsUnderWay.set(collectionName, countUnderWay() + 1);
        try {
            this.olderPlanningsUntil ??= getOperationTime();
            const olderUntil = (await this.olderPlanningsUntil)!;
            const time = eventTime ?? (await getOperationTime())!;
            const order = { time, isTimeOfEvent: !!eventTime, isScan, olderUntil: countUnderWay() > 1 ? time : olderUntil };
            return await this.planDocuments(collectionName, sourceDocIds, options, order);
        } catch (error) {
            this.expectOlderPlannings();
            throw error;
        } finally {
            this.planningsUnderWay.set(collectionName, countUnderWay() - 1);
        }
    }

    /** Plans one document for a worker whose record does not fit it. Newer plannings stay, also those of 2.x, which have no time. */
    public async planAgain({ task, sourceCollection }: PlannedTask, sourceDocId: unknown, replaced: SeenPlanning): Promise<void> {
        const time = (await getOperationTime(commandReplyWithin(getMongoClient())))!;
        const order = { time, isTimeOfEvent: false, isScan: true, olderUntil: time, replaced };
        await this.planDocuments(sourceCollection.collectionName, [sourceDocId], { allowedTaskNames: new Set([task]) }, order);
    }

    private async planDocuments(
        collectionName: string,
        sourceDocIds: unknown[],
        { allowedTaskNames, isPatient = false, shouldStop = () => false }: PlanningOptions,
        order: PlanningOrder,
    ): Promise<PlanningResult> {
        debug(`executePlanningPipeline called for ${collectionName} with ${sourceDocIds.length} ids`);
        const result: PlanningResult = { refusedDocuments: [], unfinishedTasks: [], unreadableIds: [] };
        const entry = this.registry.getEntry(collectionName);
        if (!entry) {
            debug(`No entry found for collection ${collectionName}`);
            return result;
        }

        const tasks = Array.from(entry.tasks.values()).filter(({ task }) => !allowedTaskNames || allowedTaskNames.has(task));
        const runs = groupByPipeline(tasks).flatMap((groups) => splitIds(sourceDocIds, groups.length).map((ids) => ({ groups, ids })));

        debug(`Executing ${runs.length} pipelines for ${collectionName} handling ${sourceDocIds.length} docs`);

        const plan = async (groups: PlannedTask[][], ids: unknown[]): Promise<void> => {
            await this.executePipeline(entry, this.generatePlanningPipeline(entry, groups, ids, order), order, shouldStop);
            this.notifyPlanned(groups.flat());
        };
        const planAcceptedDocuments = async (task: PlannedTask, ids: unknown[], error: Error): Promise<void> => {
            const limit = isPatient ? Infinity : MAX_REFUSED_DOCUMENTS;
            const refused = await findRefusedIds(ids, (part) => plan([[task]], part), limit, shouldStop);
            result.refusedDocuments.push(...(refused ?? []).map(({ id, error }) => ({ task: task.task, docId: id, error })));
            if (!refused) result.unfinishedTasks.push({ task: task.task, error });
        };

        // A failure does not keep the other tasks from being planned, but the batch must fail as a whole:
        // the caller then replays it from the last resume token.
        const errors: unknown[] = [];
        const executeRemaining = async (): Promise<void> => {
            for (let run = runs.shift(); run && !shouldStop(); run = runs.shift()) {
                const { groups, ids } = run;
                try {
                    await plan(groups, ids);
                } catch (error) {
                    const parts = splitGroups(groups);
                    if (!isRefusedByServer(error)) {
                        errors.push(error);
                    } else if (parts.length > 1) {
                        runs.push(...parts.map((part) => ({ groups: part, ids })));
                    } else {
                        await planAcceptedDocuments(groups[0][0], ids, error as Error).catch((reason) => errors.push(reason));
                    }
                }
            }
        };
        await Promise.all(Array.from({ length: Math.min(MAX_PARALLEL_PIPELINES, runs.length) }, executeRemaining));
        if (errors.length > 0) {
            throw errors[0];
        }
        if (!shouldStop()) result.unreadableIds = await findUnreadableIds(entry.sourceCollection, sourceDocIds);
        return result;
    }

    private notifyPlanned(tasks: PlannedTask[]): void {
        for (const task of tasks) {
            this.onTaskPlanned(task.tasksCollection.collectionName, task.debounceMs);
        }
    }

    private async executePipeline(
        { sourceCollection, repository }: TaskMapEntry,
        pipeline: Document[],
        { time, isTimeOfEvent, replaced }: PlanningOrder,
        shouldStop: () => boolean,
    ): Promise<void> {
        const callOptions = { collation: FILTER_COLLATION, ...ANY_TEXT, ...surviveFailover(sourceCollection), ...(replaced && WORKER_LIMITS) };
        const execute = (options?: AggregateOptions) => sourceCollection.aggregate(pipeline, { ...callOptions, ...options }).toArray();
        // $merge looks for a record and inserts it in two steps. When the change stream and a scan plan the same
        // new document at once, one of them fails with a duplicate key. The next attempt finds the record.
        const maxAttempts = 3;
        for (let attempt = 1; ; attempt++) {
            try {
                await (isTimeOfEvent ? execute() : readAfter(time, execute));
                debug(`Pipeline executed successfully for ${sourceCollection.collectionName}`);
                return;
            } catch (error) {
                if (isMissingIndexError(error) && attempt < maxAttempts) {
                    // The tasks collection was dropped, and its indexes with it.
                    await repository.recreateIndexes();
                    if (shouldStop()) throw error;
                    continue;
                }
                if (isDuplicateKeyError(error)) {
                    if (shouldStop()) return;
                    if (attempt < maxAttempts) {
                        debug(`Duplicate key during planning for ${sourceCollection.collectionName} (benign race), retry ${attempt}.`);
                        continue;
                    }
                    // Ignored, this would move the resume token past documents that are not planned.
                    throw new Error(
                        `ReactiveTasks: planning for '${sourceCollection.collectionName}' still hit a duplicate key after ${attempt} attempts; ` +
                            `not all tasks in this batch could be planned. Original: ${(error as Error)?.message}`,
                    );
                }
                debug(`Error executing pipeline for ${sourceCollection.collectionName}: `, error);
                throw error;
            }
        }
    }

    private generatePlanningPipeline(
        entry: TaskMapEntry,
        groups: PlannedTask[][],
        ids: unknown[],
        { time, isScan, olderUntil, replaced }: PlanningOrder,
    ): Document[] {
        const isUnfinished: Document = { $not: [{ $in: ['$status', ['completed', 'failed']] }] };
        // `$merge` reads the documents first and can wait long before it writes. The last change of a document is planned
        // with its time or a later one, so only a planning with an earlier time can have read an older version.
        const isLatest: Document = {
            $or: [
                { $lte: ['$planning', '$$new.planning'] },
                { $gt: [{ $tsSecond: '$planning' }, { $add: [{ $tsSecond: '$$CLUSTER_TIME' }, MAX_PLANNING_LEAD_S] }] },
            ],
        };
        const isReplaced = replaced && [
            { $eq: ['$updatedAt', replaced.updatedAt] },
            { $eq: [{ $ifNull: ['$triggerSignature', null] }, { $literal: replaced.triggerSignature ?? null }] },
        ];
        const hasOtherValues: Document = { $ne: ['$lastObservedValues', '$$new.lastObservedValues'] };
        const hasOtherConfig: Document = { $ne: ['$triggerSignature', '$$new.triggerSignature'] };
        const isRewritten: Document = { $or: ['$hasChanged', { $and: ['$isPlannedAnew', isUnfinished] }] };
        // Keeps an older planning from writing over the unchanged values. A write for every event would cost too much.
        const isConfirmed = !isScan && { $lte: ['$planning', olderUntil] };
        // A record keeps `attempts` after a success. The outcome of a run in progress is not known yet.
        const hasNoFailureToCount: Document = {
            $and: [{ $not: [{ $in: ['$status', ['processing', 'processing_dirty']] }] }, { $eq: [{ $ifNull: ['$firstErrorAt', null] }, null] }],
        };

        const plannedAgain = { updatedAt: '$updatedAt', version: '$$new.plannedAgain.version' };

        const [firstBranch, ...otherBranches] = groups.map((tasks): Document[] => [
            ...selectByIds(ids, tasks[0].filter),
            {
                $project: {
                    _id: 0,
                    sourceDocId: '$_id',
                    ...(replaced && { version: DOCUMENT_VERSION }),
                    tasks: tasks.map((task) => ({
                        task: { $literal: task.task },
                        watchedValues: compileWatchProjection(task.watchProjection),
                        debounceMs: task.debounceMs,
                        resetRetriesOnDataChange: task.retryStrategy.policy.resetRetriesOnDataChange,
                        triggerSignature: task.triggerSignature,
                    })),
                },
            },
        ]);

        return [
            ...firstBranch,
            ...otherBranches.map((pipeline) => ({ $unionWith: { coll: entry.sourceCollection.collectionName, pipeline } })),
            { $unwind: '$tasks' },
            {
                $project: {
                    sourceDocId: 1,
                    task: '$tasks.task',
                    lastObservedValues: '$tasks.watchedValues',
                    status: { $literal: 'pending' },
                    attempts: { $literal: 0 },
                    createdAt: '$$NOW',
                    updatedAt: '$$NOW',
                    planning: time,
                    nextRunAt: { $add: ['$$NOW', '$tasks.debounceMs'] },
                    dueAt: { $add: ['$$NOW', '$tasks.debounceMs'] },
                    // For the update below. A new record keeps it, but nobody reads it there.
                    resetRetriesOnDataChange: { $ifNull: ['$tasks.resetRetriesOnDataChange', true] },
                    triggerSignature: '$tasks.triggerSignature',
                    ...(replaced && { plannedAgain: { updatedAt: '$$NOW', version: '$version' } }),
                },
            },
            {
                $merge: {
                    into: entry.tasksCollection.collectionName,
                    on: ['task', 'sourceDocId'],
                    whenNotMatched: 'insert',
                    // Parsed for every record, so its size must not depend on the number of tasks.
                    whenMatched: [
                        { $set: { isLatest: isReplaced ? { $and: [isLatest, ...isReplaced] } : isLatest } },
                        {
                            $set: {
                                hasChanged: { $and: ['$isLatest', hasOtherValues] },
                                isPlannedAnew: { $and: ['$isLatest', { $or: [hasOtherValues, hasOtherConfig] }] },
                            },
                        },
                        {
                            $set: {
                                sourceDocId: '$$new.sourceDocId',
                                task: '$$new.task',
                                lastObservedValues: { $cond: ['$hasChanged', '$$new.lastObservedValues', '$lastObservedValues'] },
                                planning: { $cond: [{ $or: [isRewritten, { $and: ['$isLatest', isConfirmed] }] }, '$$new.planning', '$planning'] },
                                skippedValues: { $cond: ['$isLatest', '$$REMOVE', '$skippedValues'] },
                                // A finished record is not rewritten only because the config changed.
                                triggerSignature: { $cond: [isRewritten, '$$new.triggerSignature', '$triggerSignature'] },
                                yieldedSince: { $cond: ['$isPlannedAnew', '$$REMOVE', '$yieldedSince'] },
                                updatedAt: {
                                    $cond: { if: '$hasChanged', then: '$$new.updatedAt', else: '$updatedAt' },
                                },
                                firstErrorAt: {
                                    $cond: {
                                        if: '$hasChanged',
                                        then: {
                                            $cond: {
                                                if: '$$new.resetRetriesOnDataChange',
                                                then: null,
                                                else: '$firstErrorAt',
                                            },
                                        },
                                        else: '$firstErrorAt',
                                    },
                                },
                                lastError: {
                                    $cond: {
                                        if: '$hasChanged',
                                        then: {
                                            $cond: {
                                                if: '$$new.resetRetriesOnDataChange',
                                                then: null,
                                                else: '$lastError',
                                            },
                                        },
                                        else: '$lastError',
                                    },
                                },
                                status: {
                                    $cond: {
                                        if: '$hasChanged',
                                        then: {
                                            $cond: {
                                                if: { $in: ['$status', ['processing', 'processing_dirty']] },
                                                then: 'processing_dirty',
                                                else: 'pending',
                                            },
                                        },
                                        else: '$status',
                                    },
                                },
                                dueAt: {
                                    $cond: {
                                        if: '$hasChanged',
                                        then: '$$new.dueAt', // Always reset dueAt for the new version
                                        else: '$dueAt',
                                    },
                                },
                                nextRunAt: {
                                    $switch: {
                                        branches: [
                                            // Self-heal a legacy straggler: a pre-2.3.1 record written
                                            // after the one-time migration ran has no dated nextRunAt and
                                            // is invisible to polling. Same mapping as migrateLegacyScheduledFields.
                                            {
                                                case: {
                                                    $and: [
                                                        { $ne: [{ $type: '$nextRunAt' }, 'date'] },
                                                        { $not: [{ $in: ['$status', ['completed', 'failed']] }] },
                                                    ],
                                                },
                                                then: {
                                                    $cond: {
                                                        if: { $in: ['$status', ['processing', 'processing_dirty']] },
                                                        then: { $ifNull: ['$lockExpiresAt', '$$new.nextRunAt'] },
                                                        else: '$$new.nextRunAt',
                                                    },
                                                },
                                            },
                                            {
                                                case: '$hasChanged',
                                                then: {
                                                    $cond: {
                                                        if: { $in: ['$status', ['processing', 'processing_dirty']] },
                                                        then: '$nextRunAt',
                                                        else: '$$new.nextRunAt',
                                                    },
                                                },
                                            },
                                            // A task planned with another config waits in line again, not among the yielded ones.
                                            {
                                                case: { $and: ['$isPlannedAnew', { $eq: ['$status', 'pending'] }, { $gt: ['$yieldedSince', null] }] },
                                                then: '$dueAt',
                                            },
                                        ],
                                        default: '$nextRunAt',
                                    },
                                },
                                attempts: {
                                    $cond: {
                                        if: '$hasChanged',
                                        then: { $cond: { if: { $or: ['$$new.resetRetriesOnDataChange', hasNoFailureToCount] }, then: 0, else: '$attempts' } },
                                        else: '$attempts',
                                    },
                                },
                            },
                        },
                        ...(replaced ? [{ $set: { plannedAgain: { $cond: ['$isPlannedAnew', plannedAgain, '$plannedAgain'] } } }] : []),
                        { $unset: ['isLatest', 'hasChanged', 'isPlannedAnew'] },
                    ],
                },
            },
        ];
    }
}

export function groupByFilter(tasks: PlannedTask[]): PlannedTask[][] {
    const groups = new Map<string, PlannedTask[]>();
    for (const task of tasks) {
        const { filter } = task.storedConfig;
        groups.set(filter, [...(groups.get(filter) ?? []), task]);
    }
    return Array.from(groups.values());
}

/** Tasks with the same filter share one branch. The result has the groups of every pipeline. */
function groupByPipeline(tasks: PlannedTask[]): PlannedTask[][][] {
    const pipelines: PlannedTask[][][] = [];
    let filtersBytes = 0;
    for (const group of groupByFilter(tasks)) {
        const last = pipelines[pipelines.length - 1];
        const filterBytes = calculateObjectSize({ stages: selectByIds([], group[0].filter) });
        filtersBytes += filterBytes;
        if (last && last.length < MAX_FILTERS_PER_PIPELINE && filtersBytes <= MAX_FILTERS_BYTES) {
            last.push(group);
        } else {
            pipelines.push([group]);
            filtersBytes = filterBytes;
        }
    }
    return pipelines;
}

/** One part per filter. The tasks of one filter can still differ in their `watchProjection`. */
function splitGroups(groups: PlannedTask[][]): PlannedTask[][][] {
    return groups.length > 1 ? groups.map((group) => [group]) : groups[0].map((task) => [[task]]);
}
