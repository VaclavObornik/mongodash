import { Collection, Document, Filter, UpdateFilter } from 'mongodb';
import { isLockExpired, lockExpirationFields, serverFieldOf } from '../lockExpiration';
import { CompatibleBulkWriteOptions, CompatibleFindOneAndUpdateOptions, CompatibleModifyResult, isDocumentRefused } from '../mongoCompatibility';
import { defaultOnError, OnError } from '../OnError';
import { defaultOnInfo, OnInfo } from '../OnInfo';
import { processInBatches } from '../processInBatches';
import { cutText, getErrorText } from './getErrorText';
import { ReactiveTaskRetryStrategy } from './ReactiveTaskRetryStrategy';
import {
    CleanupDeleteWhen,
    CODE_REACTIVE_TASK_CLEANUP,
    isClientClosedError,
    ReactiveTaskInternal,
    ReactiveTaskRecord,
    ReactiveTaskStatsOptions,
    ReactiveTaskStatsResult,
} from './ReactiveTaskTypes';

/** Characters of all errors in one execution history. Together with the other fields it stays far below the 16 MB of a document. */
const MAX_HISTORY_TEXT = 1_000_000;

/**
 * Handles all database interactions for reactive tasks.
 *
 * Responsibilities:
 * - Generates MongoDB operations for creating, updating, and deleting tasks.
 * - Manages task state transitions (pending -> processing -> completed/failed).
 * - Implements the locking mechanism for task execution.
 * - Handles task finalization (retries, completion, failure).
 * - Manages database indexes for performance.
 * - Cleans up orphaned tasks.
 */
export class ReactiveTaskRepository<T extends Document> {
    private indexesPromise: Promise<void> | null = null;
    private indexesExist = false;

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
     * Heals pre-2.3.1 records (`scheduledAt` schema): without `nextRunAt` the
     * polling query never sees them. The mapping is status-aware - a verbatim
     * copy would re-run every historical record (see the 2.9.0 upgrade notes in
     * CHANGELOG.md). Run once per cluster by the leader via
     * ReactiveTaskPlanner.migrateLegacyTaskRecords (the query is a collection scan).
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
                                    // In-flight records keep the old visibility deadline: a
                                    // pre-2.3.1 worker may still own them during a rolling
                                    // upgrade; a past nextRunAt would double-run the task.
                                    { case: { $in: ['$status', ['processing', 'processing_dirty']] }, then: { $ifNull: ['$lockExpiresAt', '$scheduledAt'] } },
                                ],
                                default: '$scheduledAt',
                            },
                        },
                        // Baseline mirrors pre-2.3.1: initialScheduledAt was only written on defer/retry.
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
    ): Promise<ReactiveTaskRecord<T> | null> {
        const now = new Date();

        const filter: Filter<ReactiveTaskRecord<T>> = {
            task: { $in: taskDefs.map((c) => c.task) },
            nextRunAt: { $lte: now, $type: 'date' },
            // Terminal records can carry a dated nextRunAt in a mixed-version
            // window (a pre-2.3.1 finalize cannot null it) - never re-claim them.
            status: { $nin: ['completed', 'failed'] },
            // While a task is processed, nextRunAt is the expiration of its lock.
            $or: [{ status: { $nin: ['processing', 'processing_dirty'] } }, { $expr: isLockExpired('nextRunAt') }],
        };
        if (options.skipsYielded) {
            const signatures = taskDefs.map((c) => c.triggerSignature);
            filter.$and = [{ $or: [{ yieldedUntil: { $not: { $gt: now } } }, { triggerSignature: { $in: signatures } }] }] as Filter<ReactiveTaskRecord<T>>[];
        }

        const update: Document[] = [
            {
                $set: {
                    status: 'processing',
                    ...lockExpirationFields('nextRunAt', options.visibilityTimeoutMs),
                    startedAt: now,
                    attempts: { $add: [{ $ifNull: ['$attempts', 0] }, 1] },
                },
            },
        ];

        try {
            const result = await this.tasksCollection.findOneAndUpdate(filter, update, {
                sort: { nextRunAt: 1 },
                returnDocument: 'after',
                includeResultMetadata: true,
            } as CompatibleFindOneAndUpdateOptions);

            // In MongoDB v4, findOneAndUpdate returns { value: T } by default.
            // In MongoDB v6+, if includeResultMetadata: true, it returns { value: T }.
            // If we cast options to any, TS might infer return type as Document or ModifyResult depending on library version.
            // We treat 'result' as any or check strictly.
            // result is derived from findOneAndUpdate which is generic.

            // Should be safe to access .value if runtime behaves as expected.
            return (result as unknown as CompatibleModifyResult<ReactiveTaskRecord<T>>).value || null;
        } catch (error) {
            if (!(options.isStopped?.() && isClientClosedError(error))) {
                this.onError(error as Error);
            }
            return null;
        }
    }

    /**
     * Finalize a task record (success or failure). Returns `true` when the
     * update matched the record, `false` when it did not - which in
     * practice means another worker has since re-claimed the task (its
     * startedAt no longer matches) and this call was a no-op.
     *
     * Callers that care about the distinction (e.g. to suppress success /
     * failure metrics for a stolen task) should inspect the return value.
     */
    public async finalizeTask(
        taskRecord: ReactiveTaskRecord<T>,
        strategy: ReactiveTaskRetryStrategy,
        error?: Error,
        debounceMs = 1000,
        executionStats?: { durationMs: number },
        executionHistoryLimit = 5,
        { session, wasSkipped = false }: { session?: import('mongodb').ClientSession; wasSkipped?: boolean } = {},
    ): Promise<boolean> {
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

        // Determine First Error At
        let firstErrorAt = taskRecord.firstErrorAt;
        if (isError && !firstErrorAt) {
            firstErrorAt = new Date();
        } else if (!isError) {
            firstErrorAt = null; // Reset on success
        }

        const attempts = taskRecord.attempts || 0;
        const shouldFail = isError && strategy.shouldFail(attempts, firstErrorAt);
        const nextRetryScheduledAt = isError && !shouldFail ? strategy.calculateNextRetry(attempts) : null;

        // The planner has already reset the history of a dirty record, unless the policy says to keep it.
        const keepsHistoryOnChange = strategy.policy.resetRetriesOnDataChange === false;

        const updateSet: Document = {
            status: {
                $cond: {
                    if: { $eq: ['$status', 'processing_dirty'] },
                    then: 'pending',
                    else: isError ? (shouldFail ? 'failed' : 'pending') : 'completed',
                },
            },
            nextRunAt: {
                $cond: {
                    if: { $eq: ['$status', 'processing_dirty'] },
                    then: { $add: ['$updatedAt', debounceMs] },
                    else: isError ? (shouldFail ? null : nextRetryScheduledAt) : null,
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
            lastFinalizedAt: new Date(),
        };
        if (keepsHistoryOnChange && !isError) {
            updateSet.attempts = { $cond: { if: { $eq: ['$status', 'processing_dirty'] }, then: 0, else: '$attempts' } };
        }

        if (wasSkipped) {
            // No run has seen the document, so the next leader whose filter selects it plans it again.
            updateSet.lastObservedValues = { $cond: { if: { $eq: ['$status', 'processing_dirty'] }, then: '$lastObservedValues', else: null } };
        }

        if (taskRecord.yieldedSince) {
            updateSet.yieldedSince = '$$REMOVE';
            updateSet.yieldedUntil = '$$REMOVE';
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

        // CAS on startedAt: if another worker has since re-claimed this task
        // (visibility timeout expired and a new claim set its own startedAt),
        // the filter does not match and we leave the new claimant's state
        // alone. A task without startedAt (shouldn't happen once claimed) falls
        // back to _id-only matching to preserve BC.
        //
        // The status guard ensures finalize only ever transitions a task that is
        // still being processed. Without it, a handler that calls markCompleted()
        // (durably writing status='completed') and then throws would have its
        // error-finalize revert the completed record to pending/failed and
        // re-run the whole handler. An aborted transaction rolls the status back
        // to 'processing', so that legitimate retry path still matches.
        const activeStatuses = ['processing', 'processing_dirty'];
        const finalizeFilter: Filter<ReactiveTaskRecord<T>> = taskRecord.startedAt
            ? ({ _id: taskRecord._id, startedAt: taskRecord.startedAt, status: { $in: activeStatuses } } as Filter<ReactiveTaskRecord<T>>)
            : ({ _id: taskRecord._id, status: { $in: activeStatuses } } as Filter<ReactiveTaskRecord<T>>);

        const executionHistory = {
            $slice: [
                {
                    $concatArrays: [{ $ifNull: ['$executionHistory', []] }, [{ $literal: historyEntry }]],
                },
                -executionHistoryLimit, // Keep last N
            ],
        };

        const unlock = { $unset: serverFieldOf('nextRunAt') };

        try {
            const result = await this.tasksCollection.updateOne(
                finalizeFilter,
                [{ $set: updateSet }, { $set: { executionHistory } }, unlock],
                session ? { session } : {},
            );
            return result.matchedCount > 0;
        } catch (writeError) {
            if (session || !isDocumentRefused(writeError)) {
                throw writeError;
            }
            this.onError(writeError as Error);

            // Without a stored outcome the task would run again after every visibility timeout, whatever maxAttempts says.
            const reason = cutText(getErrorText(writeError), 200);
            const lastError = getLastErrorUpdate(`The result of the run could not be stored: ${reason}`);
            const result = await this.tasksCollection.updateOne(finalizeFilter, [{ $set: { ...updateSet, lastError, executionHistory: [] } }, unlock]);
            return result.matchedCount > 0;
        }
    }

    /** Gives back a task that was claimed, but whose handler did not run. */
    public async returnTask({ _id, startedAt }: ReactiveTaskRecord<T>): Promise<void> {
        await this.tasksCollection.updateOne(
            { _id, startedAt, status: 'processing' } as Filter<ReactiveTaskRecord<T>>,
            {
                $set: { status: 'pending', nextRunAt: startedAt },
                $inc: { attempts: -1 },
                $unset: { [serverFieldOf('nextRunAt')]: '' },
            } as UpdateFilter<ReactiveTaskRecord<T>>,
        );
    }

    /**
     * Defer the task. Returns `false` when the CAS did not match, i.e. this
     * worker no longer owns the record (its lock was stolen or it already
     * finished) - the caller should surface that, like the finalize path does.
     */
    public async deferTask(taskRecord: ReactiveTaskRecord<T>, delay: number | Date): Promise<boolean> {
        const now = Date.now();
        const nextRunAt = typeof delay === 'number' ? new Date(now + delay) : delay;
        // Keeping dueAt unchanged (it shouldn't change on deferral if we want to track original intent,
        // but if we want 'lag' to be reset, we would update it.
        // Based on plan: "Never changes" -> so we don't update dueAt here.
        // Wait, if we defer, we are explicitly saying "don't run yet".
        // In clean slate, dueAt is set at creation and never changes (unless strictly needed for lag reset).

        // CAS on startedAt + active status, like finalizeTask: if this worker's
        // visibility lock was stolen (another worker re-claimed with a new
        // startedAt, or already completed the task), the defer must be a no-op
        // rather than reviving the record and causing a double execution.
        const deferFilter: Filter<ReactiveTaskRecord<T>> = taskRecord.startedAt
            ? ({ _id: taskRecord._id, startedAt: taskRecord.startedAt, status: { $in: ['processing', 'processing_dirty'] } } as Filter<ReactiveTaskRecord<T>>)
            : // Keep the status guard on the no-startedAt fallback too (as
              // finalizeTask does), so a stale defer cannot revive a record that
              // is no longer being processed.
              ({ _id: taskRecord._id, status: { $in: ['processing', 'processing_dirty'] } } as Filter<ReactiveTaskRecord<T>>);

        const result = await this.tasksCollection.updateOne(deferFilter, {
            $set: {
                status: 'pending',
                nextRunAt: nextRunAt,
                // dueAt: not changed
                attempts: 0,
            },
            $unset: { [serverFieldOf('nextRunAt')]: '', ...(taskRecord.yieldedSince ? { yieldedSince: '', yieldedUntil: '' } : {}) },
        } as UpdateFilter<ReactiveTaskRecord<T>>);

        return result.matchedCount > 0;
    }

    public async executeBulkWrite(
        operations: Parameters<Collection<ReactiveTaskRecord<T>>['bulkWrite']>[0],
        options?: CompatibleBulkWriteOptions,
    ): Promise<void> {
        await this.tasksCollection.bulkWrite(operations, options || {});
    }

    public async findTasks(
        filter: Filter<ReactiveTaskRecord<T>>,
        options: { limit?: number; skip?: number; sort?: Record<string, 1 | -1> } = {},
    ): Promise<ReactiveTaskRecord<T>[]> {
        return this.tasksCollection.find(filter, options).toArray();
    }

    public async countTasks(filter: Filter<ReactiveTaskRecord<T>>): Promise<number> {
        return this.tasksCollection.countDocuments(filter);
    }

    public async updateTasks(
        filter: Filter<ReactiveTaskRecord<T>>,
        update: UpdateFilter<ReactiveTaskRecord<T>> | Document[],
    ): Promise<{ matchedCount: number; modifiedCount: number }> {
        const result = await this.tasksCollection.updateMany(filter, update);
        return {
            matchedCount: result.matchedCount,
            modifiedCount: result.modifiedCount,
        };
    }

    public async resetTasks(filter: Filter<ReactiveTaskRecord<T>>): Promise<{ matchedCount: number; modifiedCount: number }> {
        const updatePipeline: Document[] = [
            {
                $set: {
                    updatedAt: '$$NOW',
                    status: {
                        $cond: {
                            if: { $in: ['$status', ['processing', 'processing_dirty']] },
                            then: 'processing_dirty',
                            else: 'pending',
                        },
                    },
                    nextRunAt: {
                        // If it was processing, keep it running (don't break lock) - wait, resetTasks usually implies "fix stuff".
                        // Logic: if processing/dirty -> keep nextRunAt (lock), else -> $$NOW.
                        // If we reset a stuck task, we want it to run NOW.
                        // If we reset a completed/failed task, we want it to run NOW.
                        $cond: {
                            if: { $in: ['$status', ['processing', 'processing_dirty']] },
                            then: '$nextRunAt', // Keep current timeout
                            else: '$$NOW', // Run immediately
                        },
                    },
                    // Preserve dueAt
                },
            },
        ];

        const result = await this.tasksCollection.updateMany(filter, updatePipeline);
        return {
            matchedCount: result.matchedCount,
            modifiedCount: result.modifiedCount,
        };
    }

    /**
     * Gives a claimed task back for an instance with another config, as if it had not been claimed.
     * Returns `false` when this worker no longer owns the record, like the finalize path.
     */
    public async yieldTask(taskRecord: ReactiveTaskRecord<T>, reservedForMs: number): Promise<boolean> {
        const now = new Date();
        const ifUnchanged = (value: unknown, otherwise: string) => ({ $cond: [{ $eq: ['$status', 'processing'] }, value, otherwise] });

        const result = await this.tasksCollection.updateOne(
            { _id: taskRecord._id, startedAt: taskRecord.startedAt, status: { $in: ['processing', 'processing_dirty'] } } as Filter<ReactiveTaskRecord<T>>,
            [
                {
                    $set: {
                        status: 'pending',
                        // The planner may have set it to 0 since the claim.
                        attempts: { $max: [0, { $subtract: ['$attempts', 1] }] },
                        nextRunAt: ifUnchanged(now, '$dueAt'),
                        yieldedSince: ifUnchanged({ $ifNull: ['$yieldedSince', now] }, '$$REMOVE'),
                        yieldedUntil: ifUnchanged(new Date(now.getTime() + reservedForMs), '$$REMOVE'),
                    },
                },
                { $unset: serverFieldOf('nextRunAt') },
            ],
        );
        return result.matchedCount > 0;
    }

    public async resetTasksForUpgrade(taskName: string, mode: 'failed' | 'all'): Promise<{ modifiedCount: number }> {
        const filter: Filter<ReactiveTaskRecord<T>> = { task: taskName };

        if (mode === 'failed') {
            filter.status = 'failed';
        } else if (mode === 'all') {
            filter.status = { $in: ['failed', 'completed'] };
        }

        // Use safe reset logic
        const result = await this.resetTasks(filter);
        return { modifiedCount: result.modifiedCount };
    }

    private async ensureIndexes(isStopped: () => boolean): Promise<void> {
        // Optimized index for findAndLockNextTask (ESR Rule Compliance)
        // 1. Equality: task (via $in)
        // 2. Sort: nextRunAt
        // 3. Range: nextRunAt ($lte)
        // Partial Index: only index tasks that are eligible to run (nextRunAt != null)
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

        // Unique index to ensure one task per task definition per source document
        await this.tasksCollection.createIndex({ sourceDocId: 1, task: 1 }, { unique: true });
        this.indexesExist = true;
    }

    /**
     * Periodically cleans up orphaned tasks that match the cleanupPolicy.
     * This runs on a schedule (e.g. hourly) in the Leader instance.
     */
    public async deleteOrphanedTasks(
        taskName: string,
        sourceCollectionName: string,
        taskFilter: Filter<Document>,
        cleanupPolicy: { deleteWhen: CleanupDeleteWhen; keepForMs: number },
        shouldStop: () => boolean,
        limitToSourceIds?: unknown[],
    ): Promise<void> {
        const { deleteWhen, keepForMs } = cleanupPolicy;

        if (deleteWhen === 'never') {
            return;
        }
        const cutoffDate = new Date(Date.now() - keepForMs);

        const matchStage: Document = {
            task: taskName,
            $expr: {
                $lt: [
                    {
                        $max: ['$updatedAt', { $ifNull: ['$lastFinalizedAt', '$createdAt'] }],
                    },
                    cutoffDate,
                ],
            },
        };

        if (limitToSourceIds && limitToSourceIds.length > 0) {
            matchStage.sourceDocId = { $in: limitToSourceIds };
        }

        const pipeline: Document[] = [
            {
                $match: matchStage,
            },
        ];

        // We need to determine if the source document is "gone" or "no longer matching".
        // Strategy:
        // 1. If deleteWhen === 'sourceDocumentDeleted', we just check if document exists by ID.
        // 2. If deleteWhen === 'sourceDocumentDeletedOrNoLongerMatching', we check if document exists AND matches filter.

        const lookupPipeline: Document[] = [{ $match: { $expr: { $eq: ['$_id', '$$sId'] } } }];

        if (deleteWhen === 'sourceDocumentDeletedOrNoLongerMatching' && Object.keys(taskFilter).length > 0) {
            // taskFilter (normalized) is an Expression body. Must wrap in $expr for $match.
            lookupPipeline.push({ $match: { $expr: taskFilter } });
        }

        pipeline.push(
            {
                $lookup: {
                    from: sourceCollectionName,
                    let: { sId: '$sourceDocId' },
                    pipeline: lookupPipeline,
                    as: 'orphanCheck',
                },
            },
            {
                $match: {
                    'orphanCheck.0': { $exists: false }, // If empty, it means it was deleted OR didn't match filter
                },
            },
            {
                $project: {
                    _id: 1,
                    orphanCheck: 1,
                },
            },
        );

        await processInBatches(
            this.tasksCollection,
            pipeline,
            (task) => task._id,
            async (batch) => {
                // eslint-disable-next-line @typescript-eslint/no-explicit-any
                await this.tasksCollection.deleteMany({ _id: { $in: batch as any } });
                this.onInfo({
                    message: `Cleaned up ${batch.length} orphaned tasks for '${taskName}'`,
                    code: CODE_REACTIVE_TASK_CLEANUP,
                    meta: { count: batch.length },
                });
            },
            { batchSize: 1000, shouldStop },
        );
    }

    public async getStatistics(filter: Filter<ReactiveTaskRecord<T>>, options: ReactiveTaskStatsOptions): Promise<ReactiveTaskStatsResult> {
        const pipeline: object[] = [];

        if (Object.keys(filter).length > 0) {
            pipeline.push({ $match: filter });
        }

        const facets: Record<string, object[]> = {};

        if (options.includeStatusCounts) {
            const groupId = options.groupByTask ? { task: '$task', status: '$status' } : '$status';
            facets.statuses = [{ $group: { _id: groupId, count: { $sum: 1 } } }];
        }

        if (options.includeErrorCount) {
            if (options.groupByTask) {
                facets.errorCounts = [{ $match: { lastError: { $exists: true, $ne: null } } }, { $group: { _id: '$task', count: { $sum: 1 } } }];
            } else {
                facets.errorCount = [{ $match: { lastError: { $exists: true, $ne: null } } }, { $count: 'count' }];
            }
        }

        if (options.includeGlobalLag) {
            facets.globalLag = [{ $match: { status: 'pending' } }, { $group: { _id: '$task', minScheduledAt: { $min: '$dueAt' } } }];
        }

        pipeline.push({ $facet: facets });

        const projection: Record<string, unknown> = { statuses: 1 };

        if (options.includeErrorCount) {
            if (options.groupByTask) {
                projection.errorCounts = 1;
            } else {
                projection.errorCount = { $ifNull: [{ $arrayElemAt: ['$errorCount.count', 0] }, 0] };
            }
        }

        if (options.includeGlobalLag) {
            projection.globalLag = 1;
        }

        pipeline.push({ $project: projection });

        const [result] = await this.tasksCollection.aggregate<ReactiveTaskStatsResult>(pipeline, { readPreference: options.readPreference }).toArray();

        return (
            result || {
                statuses: [],
                errorCount: options.includeErrorCount ? 0 : undefined,
                globalLag: options.includeGlobalLag ? [] : undefined,
            }
        );
    }
}
