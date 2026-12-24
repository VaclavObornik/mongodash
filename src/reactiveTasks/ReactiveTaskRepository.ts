import { Collection, Document, Filter, MongoError, Timestamp, UpdateFilter, UpdateOptions } from 'mongodb';
import { createClaim, replyBeforeLockEnds } from '../createClaim';
import { getRealTime, startStopwatch } from '../getRealTime';
import { isLockExpired, serverFieldOf } from '../lockExpiration';
import {
    CompatibleBulkWriteOptions,
    CompatibleFindOneAndUpdateOptions,
    CompatibleModifyResult,
    EXACT_IDS,
    EXACT_VALUES,
    getNumberOptions,
    isDocumentRefused,
    replyWithin,
} from '../mongoCompatibility';
import { defaultOnError, OnError } from '../OnError';
import { defaultOnInfo, OnInfo } from '../OnInfo';
import { processIdsInBatches } from '../processInBatches';
import { repeatWrite } from '../repeatWrite';
import { cutText, getErrorText } from './getErrorText';
import { findRefusedIds, MAX_REFUSED_DOCUMENTS, splitIds } from './idBatches';
import { FILTER_COLLATION, isEmptyFilter, selectByIds } from './queryFilter';
import { ReactiveTaskRetryStrategy } from './ReactiveTaskRetryStrategy';
import {
    CleanupDeleteWhen,
    CODE_REACTIVE_TASK_CLEANUP,
    isClientClosedError,
    ReactiveTaskInternal,
    ReactiveTaskRecord,
    ReactiveTaskStatsOptions,
    ReactiveTaskStatsResult,
    ReactiveTaskStatus,
    SeenPlanning,
} from './ReactiveTaskTypes';
import { getErrorCode, isRefusedByServer } from './serverErrors';
import { getEndOfYieldedTimes, toYieldedTime } from './yieldedTime';

/** Characters of all errors in one execution history. Together with the other fields it stays far below the 16 MB of a document. */
const MAX_HISTORY_TEXT = 1_000_000;
const MAX_DOCUMENT_BYTES = 16 * 1024 * 1024;
const VALIDATION_FAILURE_CODE = 121;
const HAS_NO_ROOM = { $expr: { $gt: [{ $bsonSize: '$$ROOT' }, MAX_DOCUMENT_BYTES - 1024] } };
const DROPPED_FIELDS = { lastObservedValues: null, executionHistory: [] };

/** The planner may have set the attempts to 0 since the claim. */
const ATTEMPTS_BEFORE_CLAIM = { $max: [0, { $subtract: ['$attempts', 1] }] };

/** When a record that was changed or retried during its run starts again. Without a date nobody would ever claim it. */
const DUE_AT = { $ifNull: ['$dueAt', '$$NOW'] };

/** The end of a skipped run sets the values aside. When its process stops at that moment, the next run needs them again. */
const VALUES = { $ifNull: ['$lastObservedValues', '$skippedValues', '$lastObservedValues'] };

const IS_RUNNING = { $in: ['$status', ['processing', 'processing_dirty']] };

const RESET = {
    updatedAt: '$$NOW',
    dueAt: '$$NOW',
    attempts: 0,
    firstErrorAt: null,
    status: { $cond: [IS_RUNNING, 'processing_dirty', 'pending'] },
    // While a task is processed, nextRunAt is the expiration of its lock.
    nextRunAt: { $cond: [IS_RUNNING, '$nextRunAt', '$$NOW'] },
};

/** Bounded, so that every step of the reset ends before a client or the leader gives up. */
const UPGRADE_PAGE_SIZE = 1000;

const LOST_RUNS_PAUSE_MS = 30 * 1000;

/** For the writes that end a run. After the lock, another worker would run the task again. */
const replyBeforeOwnLockEnds = ({ startedAt, nextRunAt }: Pick<ReactiveTaskRecord, 'startedAt' | 'nextRunAt'>): object =>
    startedAt && nextRunAt ? replyBeforeLockEnds(nextRunAt.getTime() - startedAt.getTime()) : replyWithin();

/**
 * The reply has come, but JavaScript has no form for one of its values, such as the regular expression `(?i)a`.
 * Every other error comes from the driver, and those have this method.
 */
const isUnreadableReply = (error: unknown): boolean => typeof (error as MongoError | undefined)?.hasErrorLabel !== 'function';

const isTooLarge = (error: unknown): boolean => isDocumentRefused(error) && getErrorCode(error) !== VALIDATION_FAILURE_CODE;

/** Bounded, because the collection can be larger than what the server reads before a client gives up. */
const FORGET_PAGE_SIZE = 5000;

interface RecordsPage<T extends Document> {
    records: ReactiveTaskRecord<T>[];
    lastId: ReactiveTaskRecord['_id'] | null;
}

/** Lets a new version of the handler run finished tasks again. */
export interface HandlerReset {
    task: string;
    mode: 'failed' | 'all';
    version: number;
    /** Only the tasks of an earlier reset for this version that no such handler has ever run. */
    isRepair?: boolean;
}

export interface YieldOptions {
    /** A transaction of the handler has completed the task. */
    wasCompleted?: boolean;
    /** Default: until the lock of the claim ends. */
    canRepeat?: () => boolean;
}

/** With another `previousStatus` than `pending`, the last run ended without an outcome, e.g. because its process stopped. */
export type ClaimedTaskRecord<T extends Document> = ReactiveTaskRecord<T> & { previousStatus: ReactiveTaskStatus };

/** Claims, finishes, lists and deletes the task records of one collection. ReactiveTaskOps creates them. */
export class ReactiveTaskRepository<T extends Document> {
    private indexesPromise: Promise<void> | null = null;
    private indexesExist = false;
    /**
     * The transaction of a killed process can hold the record of a lost run for more than a minute. So only one claim may
     * wait for it, and when that claim fails, the next ones leave the lost runs out for a while.
     */
    private lostRunsPausedUntil = 0;

    constructor(
        private tasksCollection: Collection<ReactiveTaskRecord<T>>,
        private onInfo: OnInfo = defaultOnInfo,
        private onError: OnError = defaultOnError,
    ) {}

    /** Resolves when the indexes exist, or after stopIndexCreation(). A failure is not kept: the next read tries again. */
    public get initPromise(): Promise<void> {
        if (!this.indexesPromise) {
            const creation: Promise<void> = this.ensureIndexes(() => this.indexesPromise !== creation).catch((err) => {
                if (this.indexesPromise === creation) {
                    this.indexesPromise = null;
                }
                throw err;
            });
            this.indexesPromise = creation;
        }
        return this.indexesPromise;
    }

    public async recreateIndexes(): Promise<void> {
        this.indexesExist = false;
        this.indexesPromise = null;
        await this.initPromise;
    }

    /** No further index is created until the next read of `initPromise`, which begins again. */
    public stopIndexCreation(): void {
        if (!this.indexesExist) {
            this.indexesPromise = null;
        }
    }

    /**
     * Records of versions before 2.3.1 have `scheduledAt` and no `nextRunAt`, so nobody polls them. Finished ones must not run again.
     * It reads the whole collection, so only the leader calls it, once per collection.
     */
    public async migrateLegacyScheduledFields(): Promise<number> {
        const result = await this.tasksCollection.updateMany(
            { nextRunAt: { $exists: false }, scheduledAt: { $exists: true } } as Filter<ReactiveTaskRecord<T>>,
            [
                {
                    $set: {
                        nextRunAt: {
                            $switch: {
                                branches: [
                                    { case: { $in: ['$status', ['completed', 'failed']] }, then: null },
                                    // An old worker can still be running the task, so its lock has to stay.
                                    { case: { $in: ['$status', ['processing', 'processing_dirty']] }, then: { $ifNull: ['$lockExpiresAt', '$scheduledAt'] } },
                                ],
                                default: '$scheduledAt',
                            },
                        },
                        // Those versions wrote `initialScheduledAt` only after a deferral or a retry.
                        dueAt: { $ifNull: ['$initialScheduledAt', '$scheduledAt'] },
                    },
                },
                { $unset: ['scheduledAt', 'initialScheduledAt', 'lockExpiresAt'] },
            ],
        );
        return result.modifiedCount;
    }

    public async findAndLockNextTask(
        taskDefs: ReactiveTaskInternal<T>[],
        options: { visibilityTimeoutMs: number; isStopped?: () => boolean; skipsYielded?: boolean },
    ): Promise<ClaimedTaskRecord<T> | null> {
        const now = new Date();
        const tasks = taskDefs.map((c) => c.task);
        const takesLostRuns = getRealTime() >= this.lostRunsPausedUntil;

        const filter = {
            task: { $in: tasks },
            nextRunAt: { $lte: now, $type: 'date', ...(options.skipsYielded ? { $gt: getEndOfYieldedTimes(now) } : {}) },
            // Versions before 2.3.1 leave a date in the `nextRunAt` of a finished task, which must not run again.
            status: takesLostRuns ? { $nin: ['completed', 'failed'] } : 'pending',
            // While a task is processed, nextRunAt is the expiration of its lock.
            $or: [{ status: { $nin: ['processing', 'processing_dirty'] } }, { $expr: isLockExpired('nextRunAt') }],
        } as Filter<ReactiveTaskRecord<T>>;

        const claim = createClaim('nextRunAt', options.visibilityTimeoutMs, { status: '$status', nextRunAt: '$nextRunAt', startedAt: '$startedAt' });
        // The partial index needs the type.
        const ownClaim = { task: { $in: tasks }, $and: [claim.filter, { nextRunAt: { $type: 'date' } }] } as Filter<ReactiveTaskRecord<T>>;
        const claimed = { status: 'processing' as const, nextRunAt: claim.lockFields.nextRunAt, startedAt: now };
        const attempts = { $add: [{ $ifNull: ['$attempts', 0] }, 1] };
        const update: Document[] = [{ $set: { ...claim.lockFields, ...claimed, attempts, lastObservedValues: VALUES } }, { $unset: 'skippedValues' }];
        const readOptions = { ...getNumberOptions(taskDefs[0].sourceCollection), ...EXACT_IDS };
        const claimFirst = async (condition: Filter<ReactiveTaskRecord<T>>, change: Document[]) => {
            const result = await this.tasksCollection.findOneAndUpdate(condition, change, {
                sort: { nextRunAt: 1 },
                returnDocument: 'before',
                includeResultMetadata: true,
                ...readOptions,
                ...claim.options,
            } as CompatibleFindOneAndUpdateOptions);
            return (result as unknown as CompatibleModifyResult<ReactiveTaskRecord<T>>).value;
        };
        // As the first one in line, a record without room for the claim would stop all the tasks of the collection.
        let droppedFields = {};
        const makeRoomAndClaim = async (error: unknown) => {
            if (!isTooLarge(error)) throw error;
            droppedFields = DROPPED_FIELDS;
            return claimFirst({ $and: [filter, HAS_NO_ROOM] } as Filter<ReactiveTaskRecord<T>>, [...update, { $set: droppedFields }]);
        };
        const readStoredClaim = async (error: unknown) => {
            if (!isUnreadableReply(error)) throw error;
            const record = await this.tasksCollection.findOne(ownClaim, { ...readOptions, bsonRegExp: true, enableUtf8Validation: false, ...replyWithin() });
            if (!record) throw error;
            return { ...record, attempts: Number(record.attempts) - 1, status: record.nextRunAtByServer!.claim!.status };
        };

        if (takesLostRuns) this.lostRunsPausedUntil = Infinity;
        try {
            const previous = await claimFirst(filter, update).catch(makeRoomAndClaim).catch(readStoredClaim);
            if (takesLostRuns) this.lostRunsPausedUntil = 0;
            if (!previous) return null;
            const { skippedValues, ...record } = previous;
            const lastObservedValues = record.lastObservedValues ?? skippedValues;
            const claimedAttempts = Number(record.attempts ?? 0) + 1;
            return { ...record, lastObservedValues, ...droppedFields, ...claimed, attempts: claimedAttempts, previousStatus: record.status };
        } catch (claimError) {
            if (takesLostRuns) this.lostRunsPausedUntil = getRealTime() + Math.min(options.visibilityTimeoutMs, LOST_RUNS_PAUSE_MS);
            const isStopped = () => Boolean(options.isStopped?.());
            const report = (error: unknown) => {
                if (!(isStopped() && isClientClosedError(error))) this.onError(error as Error);
            };
            report(claimError);
            // Given back, the record would be the first in line again, and no other task would ever run.
            if (isUnreadableReply(claimError)) return null;
            await repeatWrite(
                () => this.undoClaim(ownClaim),
                () => !isStopped() || Date.now() < claimed.nextRunAt.getTime(),
            ).catch(report);
            return null;
        }
    }

    /** Leaves the claimed task as if nobody had claimed it. Otherwise the claim would count as a run that did not finish. */
    private async undoClaim(ownClaim: Filter<ReactiveTaskRecord<T>>): Promise<void> {
        const replaced = `$${serverFieldOf('nextRunAt')}.claim`;
        const wasPending = { $eq: [`${replaced}.status`, 'pending'] };
        const hasChanged = { $eq: ['$status', 'processing_dirty'] };

        await this.tasksCollection.updateOne(
            ownClaim,
            [
                {
                    $set: {
                        status: { $cond: [{ $and: [hasChanged, { $not: [wasPending] }] }, 'processing_dirty', `${replaced}.status`] },
                        nextRunAt: { $cond: [{ $and: [hasChanged, wasPending] }, DUE_AT, `${replaced}.nextRunAt`] },
                        startedAt: `${replaced}.startedAt`,
                        attempts: ATTEMPTS_BEFORE_CLAIM,
                    },
                },
                { $unset: serverFieldOf('nextRunAt') },
            ],
            replyWithin(),
        );
    }

    /**
     * Stores the outcome of a run and returns it: `completed`, `failed`, or `pending` when the task runs again after an error.
     * Returns undefined, and changes nothing, when the run does not own the record any more.
     */
    public async finalizeTask(
        taskRecord: ReactiveTaskRecord<T>,
        strategy: ReactiveTaskRetryStrategy,
        error?: Error,
        executionStats?: { durationMs: number },
        executionHistoryLimit = 5,
        { session, wasSkipped = false, handlerVersion = 1 }: { session?: import('mongodb').ClientSession; wasSkipped?: boolean; handlerVersion?: number } = {},
    ): Promise<ReactiveTaskStatus | undefined> {
        const isError = !!error;
        const errorMessage = getErrorText(error);
        // A message may start with "$", which means a field path in the update below.
        const getLastErrorUpdate = (message: string) => {
            const lastError = { $literal: isError ? message : null };
            return {
                $cond: {
                    if: { $eq: ['$status', 'processing_dirty'] },
                    then: keepsHistoryOnChange ? lastError : '$lastError',
                    else: lastError,
                },
            };
        };

        const now = new Date();
        // From the stored record, because a retry by hand during the run has cleared it.
        const firstErrorAt = isError ? { $ifNull: ['$firstErrorAt', now] } : null;

        const attempts = taskRecord.attempts || 0;
        const shouldFail = isError && strategy.shouldFail(attempts, taskRecord.firstErrorAt);
        const nextRetryScheduledAt = isError && !shouldFail ? strategy.calculateNextRetry(attempts) : null;

        // A reset during the run is for a newer handler, which gets its own try when this one has failed for good.
        const wasReset = { $ne: [{ $ifNull: ['$handlerUpgrade.resetAt', null] }, taskRecord.handlerUpgrade?.resetAt ?? null] };

        // The planner has already reset the history of a dirty record, unless the policy says to keep it.
        const keepsHistoryOnChange = strategy.policy.resetRetriesOnDataChange === false;

        const finalizedAt = new Date();
        const updateSet: Document = {
            status: {
                $cond: {
                    if: { $eq: ['$status', 'processing_dirty'] },
                    then: 'pending',
                    else: isError ? (shouldFail ? { $cond: [wasReset, 'pending', 'failed'] } : 'pending') : 'completed',
                },
            },
            nextRunAt: {
                $cond: {
                    if: { $eq: ['$status', 'processing_dirty'] },
                    then: DUE_AT,
                    else: isError ? (shouldFail ? { $cond: [wasReset, now, null] } : nextRetryScheduledAt) : null,
                },
            },
            completedAt: {
                $cond: {
                    if: { $eq: ['$status', 'processing_dirty'] },
                    then: '$completedAt',
                    else: isError ? '$completedAt' : new Date(),
                },
            },
            firstErrorAt: {
                $cond: {
                    if: { $eq: ['$status', 'processing_dirty'] },
                    then: keepsHistoryOnChange ? firstErrorAt : '$firstErrorAt',
                    else: firstErrorAt,
                },
            },
            lastError: getLastErrorUpdate(errorMessage),
            lastFinalizedAt: finalizedAt,
        };
        if (keepsHistoryOnChange && !isError) {
            updateSet.attempts = { $cond: { if: { $eq: ['$status', 'processing_dirty'] }, then: 0, else: '$attempts' } };
        }

        if (wasSkipped) {
            // No run has seen the document, so the next leader whose filter selects it plans it again.
            updateSet.lastObservedValues = { $cond: { if: { $eq: ['$status', 'processing_dirty'] }, then: VALUES, else: null } };
            // After a transaction, the task can still be given back.
            updateSet.skippedValues = session
                ? { $cond: { if: { $eq: ['$status', 'processing'] }, then: '$lastObservedValues', else: '$$REMOVE' } }
                : '$$REMOVE';
        }

        if (taskRecord.yieldedSince) {
            updateSet.yieldedSince = '$$REMOVE';
        }
        if (taskRecord.plannedAgain) {
            updateSet.plannedAgain = { $cond: { if: { $eq: ['$status', 'processing_dirty'] }, then: '$plannedAgain', else: '$$REMOVE' } };
        }

        if (taskRecord.handlerUpgrade && !wasSkipped) {
            const isNewEnough = { $lte: ['$handlerUpgrade.version', handlerVersion] };
            updateSet['handlerUpgrade.ranAt'] = { $cond: [isNewEnough, finalizedAt, '$handlerUpgrade.ranAt'] };
        }

        const durationMs = executionStats?.durationMs ?? 0;
        const historyEntry = {
            at: new Date(),
            status: isError ? 'failed' : 'completed',
            durationMs: durationMs,
            ...(isError ? { error: cutText(errorMessage, Math.floor(MAX_HISTORY_TEXT / executionHistoryLimit)) } : {}),
        };

        if (!isError) {
            updateSet.lastSuccess = {
                at: new Date(),
                durationMs: durationMs,
            };
        }

        // Matches only while this run owns the record: every claim sets a new startedAt, and a finished task is not active any more.
        // So a run that lost its lock changes nothing, and a throw after a durable markCompleted() does not reopen the task.
        const activeStatuses = ['processing', 'processing_dirty'];
        const finalizeFilter: Filter<ReactiveTaskRecord<T>> = taskRecord.startedAt
            ? ({ _id: taskRecord._id, startedAt: taskRecord.startedAt, status: { $in: activeStatuses } } as Filter<ReactiveTaskRecord<T>>)
            : ({ _id: taskRecord._id, status: { $in: activeStatuses } } as Filter<ReactiveTaskRecord<T>>);

        const executionHistory = {
            $slice: [
                {
                    $concatArrays: [{ $ifNull: ['$executionHistory', []] }, [{ $literal: historyEntry }]],
                },
                -executionHistoryLimit,
            ],
        };

        const unlock = { $unset: serverFieldOf('nextRunAt') };
        const store = async (update: Document[]): Promise<ReactiveTaskStatus | undefined> => {
            const options = { session, ...replyBeforeOwnLockEnds(taskRecord) };
            if (!isError) return (await this.tasksCollection.updateOne(finalizeFilter, update, options)).matchedCount > 0 ? 'completed' : undefined;
            // Only the server knows whether the document has changed during the run, so that the task runs again.
            const result = await this.tasksCollection.findOneAndUpdate(finalizeFilter, update, {
                ...options,
                projection: { status: 1 },
                returnDocument: 'after',
                includeResultMetadata: true,
            } as CompatibleFindOneAndUpdateOptions);
            return (result as unknown as CompatibleModifyResult<ReactiveTaskRecord<T>>).value?.status;
        };

        try {
            return await store([{ $set: updateSet }, { $set: { executionHistory } }, unlock]);
        } catch (writeError) {
            if (session || !isDocumentRefused(writeError)) {
                throw writeError;
            }
            this.onError(writeError as Error);

            // Without a stored outcome the task would run again after every visibility timeout, whatever maxAttempts says.
            const reason = cutText(getErrorText(writeError), 200);
            const lastError = getLastErrorUpdate(`The result of the run could not be stored: ${reason}`);
            return store([
                { $set: { ...updateSet, lastError, ...(isTooLarge(writeError) ? { lastObservedValues: null } : {}), executionHistory: [] } },
                unlock,
            ]);
        }
    }

    /** Gives back a task that was claimed, but whose handler did not run. */
    public async returnTask(taskRecord: ReactiveTaskRecord<T>): Promise<void> {
        const { startedAt, yieldedSince } = taskRecord;
        await this.giveBack(taskRecord, yieldedSince ? toYieldedTime(startedAt!) : startedAt!, '$yieldedSince');
    }

    public async addLostRun({ _id, startedAt }: ReactiveTaskRecord<T>, error: string, executionHistoryLimit: number): Promise<void> {
        const entry = { at: new Date(), status: 'failed', durationMs: 0, error };
        const executionHistory = { $slice: [{ $concatArrays: [{ $ifNull: ['$executionHistory', []] }, [{ $literal: entry }]] }, -executionHistoryLimit] };
        await this.tasksCollection.updateOne({ _id, startedAt } as Filter<ReactiveTaskRecord<T>>, [{ $set: { executionHistory } }], replyWithin());
    }

    /** Returns `false`, and changes nothing, when the run does not own the record any more. */
    public async deferTask(taskRecord: ReactiveTaskRecord<T>, delay: number | Date): Promise<boolean> {
        const now = Date.now();
        const nextRunAt = typeof delay === 'number' ? new Date(now + delay) : delay;
        const deferFilter: Filter<ReactiveTaskRecord<T>> = taskRecord.startedAt
            ? ({ _id: taskRecord._id, startedAt: taskRecord.startedAt, status: { $in: ['processing', 'processing_dirty'] } } as Filter<ReactiveTaskRecord<T>>)
            : ({ _id: taskRecord._id, status: { $in: ['processing', 'processing_dirty'] } } as Filter<ReactiveTaskRecord<T>>);

        const update = [
            {
                $set: {
                    status: 'pending',
                    nextRunAt: { $cond: [{ $eq: ['$status', 'processing_dirty'] }, DUE_AT, nextRunAt] },
                    // dueAt stays, so the lag counts the time of the deferral.
                    attempts: 0,
                    firstErrorAt: null,
                },
            },
            { $unset: [serverFieldOf('nextRunAt'), 'yieldedSince'] },
        ];
        const result = await this.tasksCollection.updateOne(deferFilter, update, replyBeforeOwnLockEnds(taskRecord));

        return result.matchedCount > 0;
    }

    public async executeBulkWrite(
        operations: Parameters<Collection<ReactiveTaskRecord<T>>['bulkWrite']>[0],
        options?: CompatibleBulkWriteOptions,
    ): Promise<void> {
        await this.tasksCollection.bulkWrite(operations, options || {});
    }

    public async countTasks(filter: Filter<ReactiveTaskRecord<T>>): Promise<number> {
        return this.tasksCollection.countDocuments(filter, replyWithin());
    }

    public async resetTasks(filter: Filter<ReactiveTaskRecord<T>>, options?: UpdateOptions): Promise<{ matchedCount: number; modifiedCount: number }> {
        const result = await this.tasksCollection.updateMany(filter, [{ $set: RESET }], options ?? {});
        return {
            matchedCount: result.matchedCount,
            modifiedCount: result.modifiedCount,
        };
    }

    /**
     * Gives a claimed task back for an instance with another config, as if it had not been claimed.
     * Returns `false` when this worker no longer owns the record, like the finalize path.
     */
    public async yieldTask(taskRecord: ReactiveTaskRecord<T>, { wasCompleted = false, canRepeat }: YieldOptions = {}): Promise<boolean> {
        const now = new Date();
        const condition = wasCompleted ? { status: 'completed' } : {};
        return this.giveBack(taskRecord, toYieldedTime(now), { $ifNull: ['$yieldedSince', now] }, condition, canRepeat);
    }

    /** Gives back a task whose handler did not run, when it has been planned with this config since the claim. Otherwise it returns `false`. */
    public async returnTaskPlannedWith(triggerSignature: string, taskRecord: ReactiveTaskRecord<T>): Promise<boolean> {
        return this.giveBack(taskRecord, taskRecord.startedAt!, '$$REMOVE', { triggerSignature });
    }

    /**
     * From now on, every planning that selects the document of a skipped run sees a change. Returns the last planning until now,
     * or null when the task is already open for a newer version or another worker has it.
     */
    public async setValuesAside({ _id, startedAt }: ReactiveTaskRecord<T>): Promise<SeenPlanning | null> {
        // A transaction of the handler can have completed the task.
        const ownRun = { _id, startedAt, status: { $in: ['processing', 'completed'] } } as Filter<ReactiveTaskRecord<T>>;
        const update = [{ $set: { skippedValues: { $ifNull: ['$lastObservedValues', '$skippedValues'] }, lastObservedValues: null } }];
        const result = await this.tasksCollection.findOneAndUpdate(ownRun, update, {
            projection: { updatedAt: 1, triggerSignature: 1 },
            includeResultMetadata: true,
            ...replyWithin(),
        } as CompatibleFindOneAndUpdateOptions);
        return (result as unknown as CompatibleModifyResult<ReactiveTaskRecord<T>>).value ?? null;
    }

    /** When the document changed after the claim, the task is a plain new version with its own time. */
    private async giveBack(
        taskRecord: ReactiveTaskRecord<T>,
        nextRunAt: Date,
        yieldedSince: unknown,
        condition: Document = {},
        canRepeat?: () => boolean,
    ): Promise<boolean> {
        const ifUnchanged = (value: unknown, otherwise: unknown) => ({ $cond: [{ $ne: ['$status', 'processing_dirty'] }, value, otherwise] });

        const { _id, startedAt, nextRunAt: lockedTill } = taskRecord;
        const ownRun = { _id, startedAt, status: { $in: ['processing', 'processing_dirty'] }, ...condition } as Filter<ReactiveTaskRecord<T>>;
        const update = [
            {
                $set: {
                    status: 'pending',
                    attempts: ATTEMPTS_BEFORE_CLAIM,
                    nextRunAt: ifUnchanged(nextRunAt, DUE_AT),
                    yieldedSince: ifUnchanged(yieldedSince, '$$REMOVE'),
                    lastObservedValues: VALUES,
                },
            },
            { $unset: [serverFieldOf('nextRunAt'), 'skippedValues'] },
        ];

        const lockLeftMs = lockedTill!.getTime() - Date.now();
        const getElapsedMs = startStopwatch();
        const isLocked = () => getElapsedMs() < lockLeftMs;
        const result = await repeatWrite(() => this.tasksCollection.updateOne(ownRun, update, replyBeforeOwnLockEnds(taskRecord)), canRepeat ?? isLocked);
        return result.matchedCount > 0;
    }

    /** Records copied from a cluster whose time was ahead: until that time, no planning could change them. */
    public async forgetPlanningsAfter(time: Timestamp, shouldStop: () => boolean): Promise<void> {
        let lastId: ReactiveTaskRecord['_id'] | null = null;
        do {
            const page: RecordsPage<T> = await this.readNextRecords(lastId, FORGET_PAGE_SIZE, { planning: 1 });
            const ids = page.records.filter(({ planning }) => planning && planning.compare(time) > 0).map(({ _id }) => _id);
            if (ids.length > 0) {
                await this.tasksCollection.updateMany(
                    { _id: { $in: ids } } as Document as Filter<ReactiveTaskRecord<T>>,
                    { $unset: { planning: '' } } as Document,
                );
            }
            lastId = page.lastId;
        } while (lastId !== null && !shouldStop());
    }

    /** In the order of `_id`, after `afterId`. `lastId` is null at the end of the collection. */
    private async readNextRecords(afterId: ReactiveTaskRecord['_id'] | null, limit: number, projection: Document): Promise<RecordsPage<T>> {
        // $expr compares ids of different types too; a plain $gt would stop at the first other type.
        const position = (afterId === null ? {} : { $expr: { $gt: ['$_id', { $literal: afterId }] } }) as Filter<ReactiveTaskRecord<T>>;
        const records = await this.tasksCollection.find(position, { projection, sort: { _id: 1 }, limit, ...EXACT_VALUES }).toArray();
        return { records, lastId: records.length < limit ? null : records[records.length - 1]._id };
    }

    /**
     * One bounded step through the collection. Returns the place that it has reached, or null at the end.
     * An interrupted reset begins again from the start, because an older handler can have run the tasks before that place meanwhile.
     */
    public async resetTasksForUpgrade(
        { task, mode, version, isRepair = false }: HandlerReset,
        afterId: ReactiveTaskRecord['_id'] | null,
    ): Promise<ReactiveTaskRecord['_id'] | null> {
        const { records, lastId } = await this.readNextRecords(afterId, UPGRADE_PAGE_SIZE, { _id: 1 });

        // A waiting task only gets the mark, so that it still waits for its retry. An old handler can be at work on a running one.
        const isWaiting = { $eq: ['$status', 'pending'] };
        const isReset = mode === 'all' ? { $not: [isWaiting] } : { $eq: ['$status', 'failed'] };
        const isFinished = { $in: ['$status', ['completed', 'failed']] };
        const hasRun = { $and: [isFinished, { $eq: ['$handlerUpgrade.ranAt', { $ifNull: ['$lastFinalizedAt', null] }] }] };
        const isDone = { $and: [{ $gte: ['$handlerUpgrade.version', version] }, { $or: [isWaiting, hasRun] }] };
        const selected: Document = {
            _id: { $in: records.map(({ _id }) => _id) },
            task,
            ...(mode === 'failed' && { status: { $ne: 'completed' } }),
            ...(isRepair && { 'handlerUpgrade.version': { $gte: version }, 'handlerUpgrade.ranAt': null }),
            $expr: { $not: [isDone] },
        };
        const handlerUpgrade = { version: { $max: ['$handlerUpgrade.version', version] }, resetAt: '$$NOW' };
        const reset = (filter: Document, fields: Document = {}) =>
            this.tasksCollection.updateMany(filter as Filter<ReactiveTaskRecord<T>>, [
                { $replaceWith: { $mergeObjects: ['$$ROOT', { $cond: [isReset, RESET, {}] }, { handlerUpgrade, ...fields }] } },
            ]);
        await reset(selected).catch(async (error) => {
            if (!isTooLarge(error)) throw error;
            await reset({ $and: [selected, HAS_NO_ROOM] }, DROPPED_FIELDS);
            await reset(selected);
        });
        return lastId;
    }

    private async ensureIndexes(isStopped: () => boolean): Promise<void> {
        // For findAndLockNextTask(). Finished tasks have no nextRunAt, so they are not in it.
        await this.tasksCollection.createIndex(
            {
                task: 1,
                nextRunAt: 1,
            },
            {
                partialFilterExpression: { nextRunAt: { $type: 'date' } },
                name: 'polling_idx',
            },
        );
        if (isStopped()) return;

        // The `$merge` of the planning needs it for its `on` fields, and no document gets two records of one task.
        await this.tasksCollection.createIndex({ sourceDocId: 1, task: 1 }, { unique: true });
        this.indexesExist = true;
    }

    /** Removes the records of these source documents that are gone, or no longer match when the policy says so. */
    public async deleteOrphanedTasks(
        taskName: string,
        sourceCollection: Collection<Document>,
        taskFilter: Document | undefined,
        cleanupPolicy: { deleteWhen: CleanupDeleteWhen; keepForMs: number },
        shouldStop: () => boolean,
        sourceIds: unknown[],
    ): Promise<void> {
        const { deleteWhen, keepForMs } = cleanupPolicy;
        if (deleteWhen === 'never') return;

        const expired = this.getExpiredFilter(taskName, keepForMs);
        const requiredFilter = deleteWhen === 'sourceDocumentDeletedOrNoLongerMatching' ? taskFilter : undefined;

        const deleteBatch = async (ids: unknown[]): Promise<void> => {
            const deletedCount = await this.deleteOrphans(expired, ids, sourceCollection, requiredFilter, shouldStop);
            if (deletedCount === 0) return;
            this.onInfo({
                message: `Cleaned up ${deletedCount} orphaned tasks for '${taskName}'`,
                code: CODE_REACTIVE_TASK_CLEANUP,
                meta: { count: deletedCount },
            });
        };

        for (const ids of splitIds(sourceIds)) {
            if (shouldStop()) return;
            const pipeline = [{ $match: { ...expired, sourceDocId: { $in: ids } } }];
            await processIdsInBatches(this.tasksCollection, pipeline, 'sourceDocId', deleteBatch, { batchSize: 1000, shouldStop });
        }
    }

    /**
     * One bounded step through the whole collection, in the order of `_id`: applies the cleanup policies
     * to the next `limit` records after `afterId`. `lastId` is null at the end of the collection.
     */
    public async cleanUpNextRecords(
        taskDefs: ReactiveTaskInternal<T>[],
        afterId: ReactiveTaskRecord['_id'] | null,
        limit: number,
        shouldStop: () => boolean,
    ): Promise<{ lastId: ReactiveTaskRecord['_id'] | null; deletedByTask: Map<string, number> }> {
        const deletedByTask = new Map<string, number>();
        const { records, lastId } = await this.readNextRecords(afterId, limit, { task: 1, sourceDocId: 1 });

        for (const { task, filter, sourceCollection, cleanupPolicyParsed } of taskDefs) {
            const { deleteWhen, keepForMs } = cleanupPolicyParsed;
            const ids = records.filter((record) => record.task === task).map(({ sourceDocId }) => sourceDocId);
            if (deleteWhen === 'never' || ids.length === 0) continue;

            const requiredFilter = deleteWhen === 'sourceDocumentDeletedOrNoLongerMatching' ? (filter as Document | undefined) : undefined;
            const expired = this.getExpiredFilter(task, keepForMs);
            const deletedCount = await this.deleteOrphans(expired, ids, sourceCollection as unknown as Collection<Document>, requiredFilter, shouldStop);
            if (deletedCount > 0) deletedByTask.set(task, deletedCount);
        }

        return { lastId, deletedByTask };
    }

    private getExpiredFilter(taskName: string, keepForMs: number): Document {
        const lastActivity = { $max: ['$updatedAt', { $ifNull: ['$lastFinalizedAt', '$createdAt'] }] };
        return {
            task: taskName,
            $expr: { $lt: [lastActivity, new Date(Date.now() - keepForMs)] },
            // The result of a run is stored in the record, so a running task keeps it. nextRunAt is the expiration of its lock.
            $or: [{ status: { $nin: ['processing', 'processing_dirty'] } }, { $expr: isLockExpired('nextRunAt') }],
        };
    }

    /**
     * A document can come back at any moment. The planner changes the record of a returned document only when its watched
     * values differ, so they are cleared first: a changed record is not expired any more.
     */
    private async deleteOrphans(
        expired: Document,
        sourceDocIds: unknown[],
        sourceCollection: Collection<Document>,
        requiredFilter: Document | undefined,
        shouldStop: () => boolean,
    ): Promise<number> {
        let deletedCount = 0;
        // The queries below contain the ids twice.
        for (const ids of splitIds(sourceDocIds, 2)) {
            const selectOrphans = async (): Promise<Filter<ReactiveTaskRecord<T>> | null> => {
                if (shouldStop()) return null;
                const keptIds = await this.findKeptIds(ids, sourceCollection, requiredFilter, shouldStop);
                return keptIds && !shouldStop() ? ({ ...expired, sourceDocId: { $in: ids, $nin: keptIds } } as Filter<ReactiveTaskRecord<T>>) : null;
            };
            const orphans = await selectOrphans();
            if (!orphans) continue;
            const cleared = { lastObservedValues: null };
            const { matchedCount } = await this.tasksCollection.updateMany(orphans, { $set: cleared } as UpdateFilter<ReactiveTaskRecord<T>>);
            const confirmedOrphans = matchedCount > 0 ? await selectOrphans() : null;
            if (!confirmedOrphans) continue;
            // A record planned after the second check has values again. The time alone would not show it with a wrong clock here.
            deletedCount += (await this.tasksCollection.deleteMany({ ...confirmedOrphans, ...cleared })).deletedCount;
        }
        return deletedCount;
    }

    /**
     * Includes the documents that the server cannot check: their records stay, and planning reports them.
     * Null when there are too many of those. The next cleanup tries it again.
     */
    private async findKeptIds(
        ids: unknown[],
        sourceCollection: Collection<Document>,
        requiredFilter: Document | undefined,
        shouldStop: () => boolean,
    ): Promise<unknown[] | null> {
        const isFiltered = !isEmptyFilter(requiredFilter);
        // Only the default collation of the collection can use the index on a text `_id`. The deletion compares the ids exactly.
        const options = { collation: isFiltered ? FILTER_COLLATION : undefined, ...EXACT_VALUES };
        const keptIds: unknown[] = [];
        const keepMatching = async (part: unknown[]): Promise<void> => {
            const documents = await sourceCollection.aggregate([...selectByIds(part, requiredFilter), { $project: { _id: 1 } }], options).toArray();
            keptIds.push(...documents.map(({ _id }) => _id));
        };
        try {
            await keepMatching(ids);
        } catch (error) {
            if (!isRefusedByServer(error)) throw error;
            const refusedIds = await findRefusedIds(ids, keepMatching, MAX_REFUSED_DOCUMENTS, shouldStop);
            if (!refusedIds) return null;
            keptIds.push(...refusedIds.map(({ id }) => id));
        }
        return keptIds;
    }

    public async getStatistics(filter: Filter<ReactiveTaskRecord<T>>, options: ReactiveTaskStatsOptions): Promise<ReactiveTaskStatsResult> {
        // Not a $facet: it keeps up to 100 MB of records in the memory of the server, and every collection has its own query.
        const pipeline = [
            { $match: filter },
            {
                $group: {
                    _id: { task: '$task', status: '$status' },
                    count: { $sum: 1 },
                    errorCount: { $sum: { $cond: [{ $gt: ['$lastError', null] }, 1, 0] } },
                    minScheduledAt: { $min: '$dueAt' },
                },
            },
        ];
        const rows = await this.tasksCollection.aggregate<StatisticsRow>(pipeline, { readPreference: options.readPreference, ...replyWithin() }).toArray();

        const result: ReactiveTaskStatsResult = { statuses: [] };
        if (options.includeStatusCounts) {
            result.statuses = options.groupByTask ? rows.map(({ _id, count }) => ({ _id, count })) : addUp(rows.map(({ _id, count }) => [_id.status, count]));
        }
        if (options.includeErrorCount) {
            const errorCounts = addUp(rows.filter((row) => row.errorCount > 0).map((row) => [row._id.task, row.errorCount]));
            if (options.groupByTask) result.errorCounts = errorCounts;
            else result.errorCount = errorCounts.reduce((sum, { count }) => sum + count, 0);
        }
        if (options.includeGlobalLag) {
            result.globalLag = rows.filter(({ _id }) => _id.status === 'pending').map(({ _id, minScheduledAt }) => ({ _id: _id.task, minScheduledAt }));
        }
        return result;
    }
}

interface StatisticsRow {
    _id: { task: string; status: string };
    count: number;
    errorCount: number;
    minScheduledAt: Date | null;
}

function addUp(counts: [key: string, count: number][]): { _id: string; count: number }[] {
    const sums = new Map<string, number>();
    for (const [key, count] of counts) sums.set(key, (sums.get(key) ?? 0) + count);
    return Array.from(sums, ([_id, count]) => ({ _id, count }));
}
