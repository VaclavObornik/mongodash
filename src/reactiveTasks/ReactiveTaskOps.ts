import * as _debug from 'debug';
import { Document } from 'mongodb';
import { calculateObjectSize } from '../mongoCompatibility';
import { compileWatchProjection } from './compileWatchProjection';
import { findRefusedIds, MAX_REFUSED_DOCUMENTS, splitIds } from './idBatches';
import { FILTER_COLLATION, selectByIds } from './queryFilter';
import { ReactiveTaskRegistry, TaskMapEntry } from './ReactiveTaskRegistry';
import { ReactiveTaskInternal } from './ReactiveTaskTypes';
import { isRefusedByServer } from './serverErrors';

const debug = _debug('mongodash:reactiveTasks:ops');

/** The server reads the documents once per filter, and refuses a pipeline of more than 1000 stages. */
const MAX_FILTERS_PER_PIPELINE = 10;
const MAX_PARALLEL_PIPELINES = 4;
const MAX_FILTERS_BYTES = 4 * 1024 * 1024;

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
}

export interface PlanningOptions {
    allowedTaskNames?: Set<string>;
    /** Takes any time to plan every document that can be planned. */
    isPatient?: boolean;
    /** Asked after every reply of the server. The result means nothing after a stop. */
    shouldStop?: () => boolean;
}

/** Keys of the unique index that the planning `$merge` legitimately races on. */
const PLANNING_UNIQUE_KEYS = ['sourceDocId', 'task'];
/** Default name MongoDB gives that index, as it appears in a duplicate-key message. */
const PLANNING_INDEX_NAME = /sourceDocId_1_task_1/;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function isPlanningUniqueViolation(err: any): boolean {
    if (err?.code !== 11000 && err?.code !== 11001) return false;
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
    return (error as { code?: unknown })?.code === 51183;
}

/**
 * True only for the expected duplicate-key race on the `{ sourceDocId, task }`
 * index that `$merge` relies on. Any other unique-index violation (an
 * application-created index, an `_id` collision) is a real error and must
 * surface rather than be retried and swallowed.
 */
export function isDuplicateKeyError(error: unknown): boolean {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const err = error as any;
    if (!err) return false;
    if (isPlanningUniqueViolation(err)) return true;
    if (Array.isArray(err.writeErrors) && err.writeErrors.some((we: unknown) => isPlanningUniqueViolation(we))) return true;
    return false;
}

/**
 * Helper class for generating and executing reactive task operations.
 *
 * Responsibilities:
 * - Generates upsert operations for tasks based on source documents and task definitions.
 * - Executes bulk write operations to the task collections.
 * - Handles duplicate key errors gracefully (which can occur during reconciliation).
 * - Manages debouncing logic by tracking the minimum debounce time for planned tasks.
 */
export class ReactiveTaskOps {
    constructor(
        private registry: ReactiveTaskRegistry,
        private onTaskPlanned: (tasksCollectionName: string, debounceMs: number) => void,
    ) {}

    private _forceDebounceMs?: number;

    public setForceDebounce(debounceMs: number | undefined) {
        this._forceDebounceMs = debounceMs;
    }

    public get forceDebounceMs(): number | undefined {
        return this._forceDebounceMs;
    }

    /**
     * Plans all the tasks, except for the documents that the server refuses.
     *
     * @throws When the documents could not be planned for a temporary reason.
     */
    public async executePlanningPipeline(
        collectionName: string,
        sourceDocIds: unknown[],
        { allowedTaskNames, isPatient = false, shouldStop = () => false }: PlanningOptions = {},
    ): Promise<PlanningResult> {
        debug(`executePlanningPipeline called for ${collectionName} with ${sourceDocIds.length} ids`);
        const result: PlanningResult = { refusedDocuments: [], unfinishedTasks: [] };
        const entry = this.registry.getEntry(collectionName);
        if (!entry) {
            debug(`No entry found for collection ${collectionName}`);
            return result;
        }

        const tasks = Array.from(entry.tasks.values()).filter(({ task }) => !allowedTaskNames || allowedTaskNames.has(task));
        const runs = groupByPipeline(tasks).flatMap((groups) => splitIds(sourceDocIds, groups.length).map((ids) => ({ groups, ids })));

        debug(`Executing ${runs.length} pipelines for ${collectionName} handling ${sourceDocIds.length} docs`);

        const plan = async (groups: PlannedTask[][], ids: unknown[]): Promise<void> => {
            await this.executePipeline(entry, this.generatePlanningPipeline(entry, groups, ids), shouldStop);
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
        return result;
    }

    private notifyPlanned(tasks: PlannedTask[]): void {
        for (const task of tasks) {
            this.onTaskPlanned(task.tasksCollection.collectionName, this.getDebounceMs(task));
        }
    }

    private getDebounceMs(task: PlannedTask): number {
        return this.forceDebounceMs ?? task.debounceMs;
    }

    private async executePipeline({ sourceCollection, repository }: TaskMapEntry, pipeline: Document[], shouldStop: () => boolean): Promise<void> {
        // The $merge (whenNotMatched:'insert') is not atomic between its
        // match-check and insert. When the live change stream and a reconcile
        // scan plan the same freshly-inserted (task, sourceDocId) concurrently,
        // one $merge collides with the unique index and throws E11000. That is a
        // benign race - the unique index preserved correctness and the task
        // exists - so retry: the colliding document now takes the whenMatched
        // path, which is a no-op when nothing changed.
        const maxAttempts = 3;
        for (let attempt = 1; ; attempt++) {
            try {
                await sourceCollection.aggregate(pipeline, { collation: FILTER_COLLATION }).toArray();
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
                    // Past the retries this is no longer benign: $merge is not
                    // atomic, so swallowing would advance the resume token past
                    // unplanned documents (silent loss). Fail the flush - the
                    // token stays put and the batch replays.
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

    private generatePlanningPipeline(entry: TaskMapEntry, groups: PlannedTask[][], ids: unknown[]): Document[] {
        const isUnfinished: Document = { $not: [{ $in: ['$status', ['completed', 'failed']] }] };
        const isPlannedAnew: Document = { $or: ['$hasChanged', { $ne: ['$triggerSignature', '$$new.triggerSignature'] }] };
        // A record keeps `attempts` after a success. The outcome of a run in progress is not known yet.
        const hasNoFailureToCount: Document = {
            $and: [{ $not: [{ $in: ['$status', ['processing', 'processing_dirty']] }] }, { $eq: [{ $ifNull: ['$firstErrorAt', null] }, null] }],
        };

        const [firstBranch, ...otherBranches] = groups.map((tasks): Document[] => [
            ...selectByIds(ids, tasks[0].filter),
            {
                $project: {
                    _id: 0,
                    sourceDocId: '$_id',
                    tasks: tasks.map((task) => ({
                        task: { $literal: task.task },
                        watchedValues: compileWatchProjection(task.watchProjection),
                        debounceMs: this.getDebounceMs(task),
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
                    nextRunAt: { $add: ['$$NOW', '$tasks.debounceMs'] },
                    dueAt: { $add: ['$$NOW', '$tasks.debounceMs'] },
                    resetRetriesOnDataChange: { $ifNull: ['$tasks.resetRetriesOnDataChange', true] },
                    triggerSignature: '$tasks.triggerSignature',
                },
            },
            {
                $merge: {
                    into: entry.tasksCollection.collectionName,
                    on: ['task', 'sourceDocId'],
                    whenNotMatched: 'insert',
                    // Parsed for every record, so its size must not depend on the number of tasks.
                    whenMatched: [
                        {
                            $set: {
                                hasChanged: { $ne: ['$lastObservedValues', '$$new.lastObservedValues'] },
                            },
                        },
                        {
                            $set: {
                                sourceDocId: '$$new.sourceDocId',
                                task: '$$new.task',
                                lastObservedValues: '$$new.lastObservedValues',
                                // A finished record is not rewritten only because the config changed.
                                triggerSignature: { $cond: [{ $or: ['$hasChanged', isUnfinished] }, '$$new.triggerSignature', '$triggerSignature'] },
                                yieldedSince: { $cond: [isPlannedAnew, '$$REMOVE', '$yieldedSince'] },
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
                                                case: { $and: [isPlannedAnew, { $eq: ['$status', 'pending'] }, { $gt: ['$yieldedSince', null] }] },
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
                        { $unset: ['hasChanged', 'skippedValues'] },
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
