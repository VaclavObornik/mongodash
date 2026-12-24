import * as _debug from 'debug';
import { Document, Filter, FindOptions } from 'mongodb';
import { inspect } from 'util';
import { createContinuousLock, getRenewalDelay } from '../createContinuousLock';
import { startStopwatch } from '../getRealTime';
import { onError } from '../OnError';
import { onInfo } from '../OnInfo';
import { compileWatchProjection, orderFields } from './compileWatchProjection';
import { getErrorText } from './getErrorText';
import { LeaderState } from './leaderState';
import { BARRIER, selectByIds } from './queryFilter';
import { ReactiveTaskRegistry } from './ReactiveTaskRegistry';
import {
    CODE_REACTIVE_TASK_DEFER_IGNORED,
    CODE_REACTIVE_TASK_FAILED,
    CODE_REACTIVE_TASK_FINISHED,
    CODE_REACTIVE_TASK_LOCK_LOST,
    CODE_REACTIVE_TASK_RUN_LOST,
    CODE_REACTIVE_TASK_STARTED,
    CODE_REACTIVE_TASK_THREW_AFTER_COMPLETION,
    CODE_REACTIVE_TASK_YIELDED,
    isClientClosedError,
    ReactiveTaskCaller,
    ReactiveTaskContext,
    ReactiveTaskFilter,
    ReactiveTaskInternal,
    ReactiveTaskRecord,
    TaskConditionFailedError,
} from './ReactiveTaskTypes';
import { readDocument } from './readDocument';

import { MetricsCollector } from './MetricsCollector';

export interface WorkerCallbacks {
    onTaskFound: (collectionName: string) => void;
    loadLeaderState: (taskName: string) => Promise<LeaderState>;
    noteYieldedRun: (taskName: string) => Promise<void>;
}

const debug = _debug('mongodash:reactiveTasks:worker');

/** After this time, one yielded task shows whether this instance still has another config than the leader. */
const SKIP_YIELDED_MS = 10 * 1000;
/** Longer than a usual rolling deploy. */
const MAX_YIELD_MS = 60 * 60 * 1000;
const NOTE_YIELDED_RUN_MS = 60 * 1000;
const LOST_RUN_ERROR = 'The run did not finish. Its process probably stopped.';

/** A rejection without an error must still count as a failure: an empty value means "no error" further on. */
function toFailure(reason: unknown): Error {
    return (reason || new Error('The handler rejected without an error.')) as Error;
}

/**
 * Responsible for executing reactive tasks.
 *
 * Responsibilities:
 * - Polls for pending tasks from the database.
 * - Applies filtering to restrict which tasks this worker processes.
 * - Locks tasks during execution to prevent concurrent processing.
 * - Fetches the source document and executes the user-defined handler.
 * - Handles task completion, failure, retries, and dead-letter queueing.
 * - Manages the visibility timeout lock extension.
 */
export class ReactiveTaskWorker {
    private taskCaller: ReactiveTaskCaller;
    private throttledUntil = new Map<string, Date>();
    private runningTasks = new Set<Promise<void>>();
    private isRefusingTasks = false;
    public lastTaskEndedAt = 0;
    private skipsYieldedUntil = 0;
    private yieldedRunNotedAt = new Map<string, number>();
    private tasksWithAbandonedConfig = new Set<string>();

    constructor(
        private instanceId: string,
        private registry: ReactiveTaskRegistry,
        private callbacks: WorkerCallbacks,
        private internalOptions: { visibilityTimeoutMs: number } = { visibilityTimeoutMs: 300000 },
        taskCaller?: ReactiveTaskCaller,
        private taskFilter?: ReactiveTaskFilter,
        private metricsCollector?: MetricsCollector,
    ) {
        this.taskCaller = taskCaller || ((task) => task());
    }

    /** A poll that answers after stop() was called must not run what it found. */
    public refuseNewTasks(): void {
        this.isRefusingTasks = true;
    }

    /** Includes the write of the outcome, and of a skip that is taken back: without them the task would run again, or never. */
    public async waitForTasks(): Promise<void> {
        while (this.runningTasks.size > 0) {
            await Promise.all([...this.runningTasks].map((task) => task.catch(() => undefined)));
        }
    }

    private async runTask(
        taskRecord: ReactiveTaskRecord<Document>,
        taskDef: ReactiveTaskInternal<Document>,
        getClaimAgeMs: () => number,
        work: () => Promise<void>,
    ): Promise<void> {
        // The questions before a run take time. A stop can come meanwhile, and the lock must last until its first renewal.
        const { visibilityTimeoutMs } = this.internalOptions;
        const isLockEnding = getClaimAgeMs() >= visibilityTimeoutMs - getRenewalDelay(visibilityTimeoutMs);
        if (this.isRefusingTasks || isLockEnding) {
            await taskDef.repository.returnTask(taskRecord);
            return;
        }
        const running = work();
        this.runningTasks.add(running);
        try {
            await running;
        } finally {
            this.runningTasks.delete(running);
            this.lastTaskEndedAt = Date.now();
        }
    }

    public async tryRunATask(collectionName: string): Promise<void> {
        const entry = this.registry.getEntry(collectionName);

        let tasks = this.registry.getAllTasks();
        if (this.taskFilter) {
            tasks = tasks.filter((t) => this.taskFilter!({ task: t.task }));
        }
        if (!tasks.length) {
            return;
        }

        // Filter out throttled tasks
        const now = Date.now();
        tasks = tasks.filter((t) => {
            const until = this.throttledUntil.get(t.task);
            if (until && until.getTime() > now) {
                return false;
            }
            if (until) {
                this.throttledUntil.delete(t.task); // Cleanup expired throttle
            }
            return true;
        });

        if (!tasks.length) {
            return;
        }

        const getClaimAgeMs = startStopwatch();
        const claimed = await entry.repository.findAndLockNextTask(tasks, {
            visibilityTimeoutMs: this.internalOptions.visibilityTimeoutMs,
            isStopped: () => this.isRefusingTasks,
            skipsYielded: now < this.skipsYieldedUntil,
        });
        if (!claimed) return;

        const { previousStatus, ...taskRecord } = claimed;
        // Not from the registry: a late check of the filter can remove the task there at any time.
        const taskDef = tasks.find(({ task }) => task === taskRecord.task)!;
        if (!this.isRefusingTasks) {
            this.callbacks.onTaskFound(collectionName);
        }

        // Before the task can be given back as `pending`, which does not show that its last run was lost.
        const wasRunLost = previousStatus !== 'pending';
        // A change of the document during the lost run (`processing_dirty`) always gets its own run.
        if (previousStatus === 'processing' && taskDef.retryStrategy.shouldFail(taskRecord.attempts - 1)) {
            await this.failAbandonedTask(taskRecord, taskDef);
            return;
        }
        if (wasRunLost) {
            await this.reportLostRun(taskRecord, taskDef);
        }
        if (this.isRefusingTasks) {
            await entry.repository.returnTask(taskRecord);
            return;
        }
        await this.runOrYield(taskRecord, taskDef, getClaimAgeMs, wasRunLost);
    }

    /** The next run starts also when this fails, because the attempt is already counted. */
    private async reportLostRun(
        taskRecord: ReactiveTaskRecord<Document>,
        { repository, executionHistoryLimit }: ReactiveTaskInternal<Document>,
    ): Promise<void> {
        const { task, attempts } = taskRecord;
        onInfo({
            message: `Reactive task '${task}' runs again, because its last run did not finish.`,
            taskId: taskRecord._id.toString(),
            code: CODE_REACTIVE_TASK_RUN_LOST,
            attempt: attempts,
        });
        await repository.addLostRun(taskRecord, LOST_RUN_ERROR, executionHistoryLimit).catch((error) => this.reportFailure(error));
    }

    /** Ends the task as if its handler had thrown in the last allowed attempt. */
    private async failAbandonedTask(
        taskRecord: ReactiveTaskRecord<Document>,
        { repository, retryStrategy, debounceMs, executionHistoryLimit }: ReactiveTaskInternal<Document>,
    ): Promise<void> {
        const { task, sourceDocId } = taskRecord;
        const error = new Error(
            `Abandoned: the last run of the reactive task '${task}' for the document ${inspect(sourceDocId, { breakLength: Infinity })} did not finish ` +
                `(its process probably stopped), and no attempt is left (maxAttempts: ${retryStrategy.policy.maxAttempts}).`,
        );

        onError(error);
        onInfo({
            message: `Reactive task '${task}' failed without a run.`,
            taskId: taskRecord._id.toString(),
            code: CODE_REACTIVE_TASK_FAILED,
            reason: error.message,
            duration: 0,
        });
        this.metricsCollector?.recordTaskExecution(task, 'failed', 0);

        const finalized = await repository.finalizeTask(taskRecord, retryStrategy, error, debounceMs, { durationMs: 0 }, executionHistoryLimit);
        if (!finalized) {
            this.reportFailureNotSaved(taskRecord);
        }
    }

    /**
     * In a rolling deploy, instances have different filters, and the filter of the leader decides. A task whose document
     * does not match here is left to an instance with that filter. It is finished without a run only when this instance has it.
     */
    private async runOrYield(
        taskRecord: ReactiveTaskRecord<Document>,
        taskDef: ReactiveTaskInternal<Document>,
        getClaimAgeMs: () => number,
        wasRunLost: boolean,
    ): Promise<void> {
        const hasOwnConfig = !taskRecord.triggerSignature || taskRecord.triggerSignature === taskDef.triggerSignature;
        const leader = hasOwnConfig ? undefined : await this.askForLeader(taskRecord.task);
        const hasRightConfig = hasOwnConfig || (leader !== undefined && this.hasConfigOfLeader(taskDef, leader));

        if (hasRightConfig || this.isRefusingTasks || !(await this.matchesOnlyElsewhere(taskRecord, taskDef))) {
            if (hasRightConfig && taskRecord.yieldedSince) await this.noteYieldedRun(taskRecord.task);
            // Straight after the claim, a task runs also with a slow database and a short visibility timeout.
            const hasWaited = wasRunLost || !hasOwnConfig || !!taskRecord.yieldedSince;
            await this.runTask(taskRecord, taskDef, hasWaited ? getClaimAgeMs : () => 0, async () => {
                const run = { wasSkipped: false };
                await this.processTask(taskRecord, taskDef, run);
                if (run.wasSkipped) await this.takeBackSkip(taskRecord, taskDef);
            });
            return;
        }

        const now = Date.now();
        const waitingSince = Math.max(taskRecord.yieldedSince?.getTime() ?? now, leader?.yieldedRunAt?.getTime() ?? 0);
        if (leader && now - waitingSince >= MAX_YIELD_MS) {
            this.reportAbandonedConfig(taskRecord.task);
            await this.runTask(taskRecord, taskDef, getClaimAgeMs, () => this.processTask(taskRecord, taskDef));
            return;
        }

        // Not later with every further task, or a steady flow of them would hide the older ones for ever.
        if (now >= this.skipsYieldedUntil) this.skipsYieldedUntil = now + SKIP_YIELDED_MS;
        if (await taskDef.repository.yieldTask(taskRecord)) {
            onInfo({
                message: `Reactive task '${taskRecord.task}' left to an instance with the filter and watchProjection of the leader.`,
                taskId: taskRecord._id.toString(),
                code: CODE_REACTIVE_TASK_YIELDED,
            });
        }
    }

    /**
     * A leader with another config may have planned the record during the run. It saw a task that was still open, so it will
     * not plan the skipped one again. When it has not come to the record yet, the signature is still the one of this instance.
     */
    private async takeBackSkip(taskRecord: ReactiveTaskRecord<Document>, taskDef: ReactiveTaskInternal<Document>): Promise<void> {
        const leader = await this.askForLeader(taskRecord.task);
        if (leader && this.hasConfigOfLeader(taskDef, leader)) return;
        // Every instance skips the task of a deleted document, so it would come back without end.
        if (!(await taskDef.sourceCollection.findOne({ _id: taskRecord.sourceDocId }, { projection: { _id: 1 } }))) return;

        await taskDef.repository.updateTasks(
            {
                _id: taskRecord._id,
                startedAt: taskRecord.startedAt,
                status: 'completed',
                lastObservedValues: null,
                triggerSignature: { $nin: [taskDef.triggerSignature, null] },
            } as Filter<ReactiveTaskRecord<Document>>,
            { $set: { status: 'pending', attempts: 0, nextRunAt: new Date(), lastObservedValues: taskRecord.lastObservedValues } },
        );
    }

    private async matchesOnlyElsewhere(taskRecord: ReactiveTaskRecord<Document>, taskDef: ReactiveTaskInternal<Document>): Promise<boolean> {
        try {
            const isFound = async (stages: Document[]) => (await readDocument(taskDef.sourceCollection, stages, { projection: { _id: 1 } })) !== undefined;
            return !(await isFound(this.createDocumentStages(taskRecord, taskDef))) && (await isFound(selectByIds([taskRecord.sourceDocId], undefined)));
        } catch {
            // The run of the handler meets the same error and counts it as a failure.
            return false;
        }
    }

    /** Undefined when the question failed. An error here must not keep the claimed task locked. */
    private async askForLeader(taskName: string): Promise<LeaderState | undefined> {
        return this.callbacks.loadLeaderState(taskName).catch((error) => this.reportFailure(error));
    }

    private reportFailure(error: unknown): undefined {
        if (!(this.isRefusingTasks && isClientClosedError(error))) onError(error as Error);
    }

    /** Also true when no leader has stored a config: there is nobody to leave the task to. */
    private hasConfigOfLeader({ triggerSignature }: ReactiveTaskInternal<Document>, leader: LeaderState): boolean {
        return (leader.signature ?? triggerSignature) === triggerSignature;
    }

    /** Tells the instances that leave such tasks to others that somebody works on them. */
    private async noteYieldedRun(taskName: string): Promise<void> {
        const now = Date.now();
        if (now - (this.yieldedRunNotedAt.get(taskName) ?? 0) < NOTE_YIELDED_RUN_MS) return;
        this.yieldedRunNotedAt.set(taskName, now);
        await this.callbacks.noteYieldedRun(taskName).catch((error) => this.reportFailure(error));
    }

    private createDocumentStages(taskRecord: ReactiveTaskRecord<Document>, taskDef: ReactiveTaskInternal<Document>): Document[] {
        const stages = selectByIds([taskRecord.sourceDocId], taskDef.filter as Document | undefined);

        if (taskRecord.lastObservedValues && Object.keys(taskRecord.lastObservedValues).length > 0) {
            // Optimistic Locking: Ensure watched values match what triggered the task
            // We use the same projection logic as the planner to compare current DB state vs snapshot
            const projectionExpr = compileWatchProjection(taskDef.watchProjection);
            const observedValues = { $literal: orderFields(taskRecord.lastObservedValues, projectionExpr) };
            // The projection can rely on the filter, like in the planning.
            stages.push(BARRIER, { $match: { $expr: { $eq: [projectionExpr, observedValues] } } });
        }

        return stages;
    }

    /**
     * Lets the server compare the watched values with the stored ones. JavaScript cannot send back everything as it was
     * stored: of the keys '105' and '23', it always puts the smaller number first.
     */
    private async hasObservedValuesOnServer(
        { _id, startedAt, sourceDocId, lastObservedValues }: ReactiveTaskRecord<Document>,
        { tasksCollection, sourceCollection, watchProjection }: ReactiveTaskInternal<Document>,
        session?: import('mongodb').ClientSession,
    ): Promise<boolean> {
        if (!lastObservedValues) return false;

        const hasSameValues = { $eq: [compileWatchProjection(watchProjection), '$$observedValues'] };
        const pipeline = [
            // In a dirty record, the values already belong to the next run.
            { $match: { _id, startedAt, status: 'processing' } },
            {
                $lookup: {
                    from: sourceCollection.collectionName,
                    let: { observedValues: '$lastObservedValues' },
                    pipeline: [{ $match: { _id: sourceDocId, $expr: hasSameValues } }, { $project: { _id: 1 } }],
                    as: 'sourceDocs',
                },
            },
            { $match: { 'sourceDocs.0': { $exists: true } } },
            { $project: { _id: 1 } },
        ];
        return (await tasksCollection.aggregate(pipeline, { session }).toArray()).length > 0;
    }

    private reportAbandonedConfig(taskName: string): void {
        if (this.tasksWithAbandonedConfig.has(taskName)) return;
        this.tasksWithAbandonedConfig.add(taskName);
        onError(
            new Error(
                `Reactive task '${taskName}' is planned with another filter or watchProjection than this instance has, ` +
                    `and no instance with the config of the leader has started such a task for an hour. It runs here now, although the document does not match. ` +
                    `Use the same filter and watchProjection in every instance.`,
            ),
        );
    }

    private async isCompletedByThisRun(
        taskRecord: ReactiveTaskRecord<Document>,
        { tasksCollection }: ReactiveTaskInternal<Document>,
        session: import('mongodb').ClientSession,
    ): Promise<boolean> {
        const { _id, startedAt } = taskRecord;
        const status: Filter<ReactiveTaskRecord<Document>>['status'] = { $nin: ['processing', 'processing_dirty'] };
        return (await tasksCollection.findOne({ _id, startedAt, status }, { session })) !== null;
    }

    private async processTask(taskRecord: ReactiveTaskRecord<Document>, taskDef: ReactiveTaskInternal<Document>, run = { wasSkipped: false }): Promise<void> {
        const tasksCollection = taskDef.tasksCollection;

        let deferredTo: Date | undefined;
        let throttledUntil: Date | undefined;

        let isManuallyFinalized = false;
        let lockLost = false;
        /** Duration of a transactional markCompleted() whose success sample is not recorded yet. */
        let pendingSuccessSample: number | null = null;
        // Set by the outer flow once the continuous-lock is stopped; used by
        // markCompleted below so we can halt renewal *before* the finalize
        // write changes nextRunAt. Without this the next CAS renewal would
        // see its expected value no longer present and falsely report
        // onLockLost for a completion the same worker performed.
        let stopLock: () => Promise<void> = async () => {};

        const finalizeTaskSuccess = async (duration: number, session?: import('mongodb').ClientSession) => {
            if (lockLost) {
                // Lock was stolen mid-handler. The new owner's claim rewrote
                // nextRunAt; writing completion here would either clobber that
                // claim or violate the at-least-once contract by marking the
                // task complete before the new owner finishes.
                return;
            }

            // Record the metric eagerly so scrapes that happen between the
            // handler returning and this DB write observing the success are
            // not misled. The finalize CAS below is a second line of defence
            // against a stolen lock; if it fires we surface lock-lost but
            // keep the duration sample (the handler did run successfully).
            //
            // Exception: inside a transaction the completion is not durable yet.
            // If the transaction later aborts, the error path records a failure
            // for the same execution - so hold the sample until the handler has
            // returned (i.e. the transaction committed) and record it there.
            if (session) {
                pendingSuccessSample = duration;
            } else {
                this.metricsCollector?.recordTaskExecution(taskRecord.task, 'success', duration);
            }

            const entry = this.registry.getEntry(tasksCollection.collectionName);
            const finalized = await entry.repository.finalizeTask(
                taskRecord,
                taskDef.retryStrategy,
                undefined,
                taskDef.debounceMs,
                { durationMs: duration },
                taskDef.executionHistoryLimit,
                { session, wasSkipped: run.wasSkipped },
            );

            if (!finalized && !lockLost) {
                // Silent lock loss: startedAt changed out from under us
                // between the continuous-lock CAS renewal ticks. Flip the
                // flag so later paths skip their own writes, bump the
                // lock-lost counter, and emit onInfo for operator visibility.
                lockLost = true;
                this.metricsCollector?.recordLockLost(taskRecord.task);
                onInfo({
                    message: `Reactive task '${taskRecord.task}' finalize skipped - lock lost (startedAt mismatch). Another worker is handling this task.`,
                    taskId: taskRecord._id.toString(),
                    code: CODE_REACTIVE_TASK_LOCK_LOST,
                });
            }
        };

        const context: ReactiveTaskContext<Document> = {
            docId: taskRecord.sourceDocId,
            watchedValues: taskRecord.lastObservedValues || null,
            getDocument: async (options?: FindOptions) => {
                const read = (stages: Document[], readOptions = options) => readDocument(taskDef.sourceCollection, stages, readOptions);
                let sourceDoc = await read(this.createDocumentStages(taskRecord, taskDef));
                if (!sourceDoc) {
                    // Checked after the read and on the same view of the data, so that no other version gets through.
                    const sameView: FindOptions = { readPreference: 'primary', readConcern: undefined };
                    const candidate = await read(selectByIds([taskRecord.sourceDocId], taskDef.filter as Document | undefined), { ...options, ...sameView });
                    if (candidate && (await this.hasObservedValuesOnServer(taskRecord, taskDef, options?.session))) sourceDoc = candidate;
                }

                run.wasSkipped = !sourceDoc;
                if (!sourceDoc) {
                    throw new TaskConditionFailedError();
                }

                return sourceDoc;
            },
            deferCurrent: (delay: number | Date) => {
                deferredTo = typeof delay === 'number' ? new Date(Date.now() + delay) : delay;
            },
            throttleAll: (until: number | Date) => {
                throttledUntil = typeof until === 'number' ? new Date(Date.now() + until) : until;
            },
            markCompleted: async (options?: { session?: import('mongodb').ClientSession }) => {
                const session = options?.session;
                // The driver repeats a transaction after a temporary error. The first completion is
                // rolled back then, and another worker may have taken the task meanwhile.
                if (isManuallyFinalized && (!session || (await this.isCompletedByThisRun(taskRecord, taskDef, session)))) {
                    return; // Idempotent
                }

                isManuallyFinalized = true;
                const duration = Date.now() - start;

                // Stop the continuous-lock renewal *before* finalize writes a
                // new nextRunAt. Otherwise an in-flight renewal CAS would see
                // its expected value overwritten and report a false
                // onLockLost for a completion the same worker performed.
                await stopLock();

                try {
                    await finalizeTaskSuccess(duration, session);
                } catch (error) {
                    isManuallyFinalized = false;
                    throw error;
                }
                if (lockLost && session) {
                    // The new owner of the task repeats the work, so this transaction must not commit it as well.
                    throw new Error(`Reactive task '${taskRecord.task}' lost its lock. The transaction has to be aborted.`);
                }
            },
        };

        stopLock = createContinuousLock(tasksCollection, taskRecord._id, 'nextRunAt', this.internalOptions.visibilityTimeoutMs, {
            expectedInitialValue: taskRecord.nextRunAt,
            onLockLost: () => {
                lockLost = true;
                this.metricsCollector?.recordLockLost(taskRecord.task);
                onInfo({
                    message: `Reactive task '${taskRecord.task}' lock lost - another worker took over (likely visibility timeout elapsed). Skipping finalize to preserve new claim.`,
                    taskId: taskRecord._id.toString(),
                    code: CODE_REACTIVE_TASK_LOCK_LOST,
                });
            },
        });

        const processTheTask = async () => {
            const start = Date.now();
            onInfo({
                message: `Reactive task '${taskRecord.task}' started.`,
                taskId: taskRecord._id.toString(),
                code: CODE_REACTIVE_TASK_STARTED,
            });

            try {
                await taskDef.handler(context);

                const duration = Date.now() - start;
                onInfo({
                    message: `Reactive task '${taskRecord.task}' finished in ${duration}ms.`,
                    taskId: taskRecord._id.toString(),
                    code: CODE_REACTIVE_TASK_FINISHED,
                    duration,
                });
            } catch (rejection) {
                const err = toFailure(rejection);
                if (err instanceof TaskConditionFailedError) {
                    const duration = Date.now() - start;
                    debug(
                        `[Scheduler ${this.instanceId}] Source document ${taskRecord.sourceDocId} not found or does not match filter for task ${taskRecord._id}. Marking as completed (skipped).`,
                    );
                    onInfo({
                        message: `Reactive task '${taskRecord.task}' finished in ${duration}ms (skipped - filter mismatch).`,
                        taskId: taskRecord._id.toString(),
                        code: CODE_REACTIVE_TASK_FINISHED,
                        duration,
                    });
                    // Treat as success
                    return;
                }

                onError(err);

                const duration = Date.now() - start;
                const reason = getErrorText(err);
                onInfo({
                    message: `Reactive task '${taskRecord.task}' failed in ${duration}ms.`,
                    taskId: taskRecord._id.toString(),
                    code: CODE_REACTIVE_TASK_FAILED,
                    reason,
                    duration,
                });
                throw err;
            }
        };

        const start = Date.now();

        if (taskRecord.attempts > 1) {
            this.metricsCollector?.recordRetry(taskRecord.task);
        }

        try {
            await this.taskCaller(processTheTask);
            await stopLock();
            const duration = Date.now() - start;

            if (throttledUntil) {
                this.throttledUntil.set(taskRecord.task, throttledUntil);
                debug(`[Scheduler ${this.instanceId}] Throttling task '${taskRecord.task}' until ${throttledUntil.toISOString()}`);
            }

            if (lockLost) {
                // Another worker took over this task. Skip state transitions to
                // avoid stomping on the new owner's updates. Side effects done
                // by the handler have executed (at-least-once), the replacement
                // worker will run the task again and finalize it.
                return;
            }

            if (deferredTo) {
                if (isManuallyFinalized) {
                    if (pendingSuccessSample !== null) {
                        // The handler returned, so a transactional markCompleted()
                        // committed; the ignored defer must not drop its sample.
                        this.metricsCollector?.recordTaskExecution(taskRecord.task, 'success', pendingSuccessSample);
                        pendingSuccessSample = null;
                    }
                    onInfo({
                        message: `[ReactiveTask] Task '${taskRecord.task}' (ID: ${taskRecord._id}) was manually marked as completed, but deferCurrent() was also called. Ignoring defer request.`,
                        code: CODE_REACTIVE_TASK_DEFER_IGNORED,
                        taskId: taskRecord._id.toString(),
                    });
                    return;
                }

                debug(`[Scheduler ${this.instanceId}] Deferring task '${taskRecord.task}' until ${deferredTo.toISOString()}`);
                const entry = this.registry.getEntry(tasksCollection.collectionName);
                const deferred = await entry.repository.deferTask(taskRecord, deferredTo);
                if (!deferred) {
                    // Same silent lock loss the finalize path reports: the CAS
                    // refused because another worker owns the record now, so the
                    // caller's deferCurrent() did not take effect.
                    this.metricsCollector?.recordLockLost(taskRecord.task);
                    onInfo({
                        message: `Reactive task '${taskRecord.task}' defer skipped - lock lost (startedAt mismatch). Another worker is handling this task.`,
                        taskId: taskRecord._id.toString(),
                        code: CODE_REACTIVE_TASK_LOCK_LOST,
                    });
                }
                return;
            }

            if (!isManuallyFinalized) {
                await finalizeTaskSuccess(duration);
            } else if (pendingSuccessSample !== null) {
                // The handler returned normally, so a transactional
                // markCompleted() did commit: the deferred sample is now real.
                this.metricsCollector?.recordTaskExecution(taskRecord.task, 'success', pendingSuccessSample);
                pendingSuccessSample = null;
            }
        } catch (rejection) {
            const error = toFailure(rejection);
            // Logging is already done in processTheTask via onInfo
            await stopLock();
            const duration = Date.now() - start;

            if (lockLost) {
                // Skip both metrics and finalize: the new owner will execute
                // and record its own metrics. See the success branch above
                // for the reasoning behind skipping finalize.
                return;
            }

            // Record eagerly - as the success path does - so a scrape landing
            // between the handler returning and the CAS below is not misled.
            // The exception is a handler that already called markCompleted():
            // that recorded a success, and whether this throw is really a
            // failure depends on whether the completion survived (an aborted
            // transaction rolls it back). Decided after the CAS instead.
            if (!isManuallyFinalized) {
                this.metricsCollector?.recordTaskExecution(taskRecord.task, 'failed', duration);
            }

            const entry = this.registry.getEntry(tasksCollection.collectionName);

            const finalized = await entry.repository.finalizeTask(
                taskRecord,
                taskDef.retryStrategy,
                error,
                taskDef.debounceMs,
                { durationMs: duration },
                taskDef.executionHistoryLimit,
            );

            if (finalized) {
                if (isManuallyFinalized) {
                    // The record was still in-flight, so the manual completion
                    // did not survive (the canonical case: markCompleted() ran
                    // inside a transaction that then aborted). This is a real
                    // failed execution and has just been scheduled for retry.
                    this.metricsCollector?.recordTaskExecution(taskRecord.task, 'failed', duration);
                }
                return;
            }

            if (isManuallyFinalized) {
                // The completion is durable (the status CAS refused to revert a
                // record that is no longer processing) and the handler threw
                // afterwards. Nothing was stolen, so reporting lock-lost would
                // be wrong. The throw itself has already reached onError.
                if (pendingSuccessSample !== null) {
                    // Transactional markCompleted(): its sample is still pending
                    // and the completion committed - the throw must not drop it.
                    this.metricsCollector?.recordTaskExecution(taskRecord.task, 'success', pendingSuccessSample);
                    pendingSuccessSample = null;
                }
                onInfo({
                    message: `Reactive task '${taskRecord.task}' threw after markCompleted(); the task stays completed and is not retried.`,
                    taskId: taskRecord._id.toString(),
                    code: CODE_REACTIVE_TASK_THREW_AFTER_COMPLETION,
                    reason: getErrorText(error),
                });
                return;
            }

            // Silent lock loss (startedAt no longer matches): another worker has
            // re-claimed the task. The failure metric is kept (the handler did
            // throw) but we surface lock-lost so operators can see why retry
            // scheduling / dead-letter transitions did not persist.
            this.reportFailureNotSaved(taskRecord);
        }
    }

    private reportFailureNotSaved(taskRecord: ReactiveTaskRecord<Document>): void {
        this.metricsCollector?.recordLockLost(taskRecord.task);
        onInfo({
            message: `Reactive task '${taskRecord.task}' error-finalize skipped - lock lost (startedAt mismatch). Another worker is handling this task.`,
            taskId: taskRecord._id.toString(),
            code: CODE_REACTIVE_TASK_LOCK_LOST,
        });
    }
}
