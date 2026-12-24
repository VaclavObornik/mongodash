import * as _debug from 'debug';
import { ClientSession, Document, FindOptions } from 'mongodb';
import { inspect, types } from 'util';
import { callTask } from '../callTask';
import { createContinuousLock, getRenewalDelay } from '../createContinuousLock';
import { getRealTime, startStopwatch } from '../getRealTime';
import { replyWithin, toClientValue } from '../mongoCompatibility';
import { onError } from '../OnError';
import { onInfo } from '../OnInfo';
import { repeatWrite } from '../repeatWrite';
import { toFailure } from '../toFailure';
import { compileWatchProjection, orderFields } from './compileWatchProjection';
import { getErrorText } from './getErrorText';
import { getHandlerVersion, LeaderState } from './leaderState';
import { runOutsideOfReactiveHandler, runReactiveHandler } from './nestedReactiveCalls';
import { BARRIER, selectByIds } from './queryFilter';
import { DOCUMENT_VERSION } from './ReactiveTaskOps';
import { ReactiveTaskRegistry } from './ReactiveTaskRegistry';
import { YieldOptions } from './ReactiveTaskRepository';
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
    ReactiveTaskStatus,
    SeenPlanning,
    TaskConditionFailedError,
} from './ReactiveTaskTypes';
import { readDocument } from './readDocument';
import { isRefusedByServer } from './serverErrors';
import { STOP_WAIT_MS } from './waitForInFlight';

import { MetricsCollector } from './MetricsCollector';

export interface WorkerCallbacks {
    onTaskFound: (collectionName: string) => void;
    loadLeaderState: (taskName: string) => Promise<LeaderState>;
    noteYieldedRun: (taskName: string) => Promise<void>;
    planAgain: (taskDef: ReactiveTaskInternal<Document>, sourceDocId: unknown, replaced: SeenPlanning) => Promise<void>;
}

const debug = _debug('mongodash:reactiveTasks:worker');

/** After this time, one yielded task shows whether this instance still has another config than the leader. */
const SKIP_YIELDED_MS = 10 * 1000;
/** Longer than a usual rolling deploy. */
const MAX_YIELD_MS = 60 * 60 * 1000;
const NOTE_YIELDED_RUN_MS = 60 * 1000;
/** A longer delay can only be a point in time, such as `Date.now() + 60000`. */
const LONGEST_DELAY_MS = 10 * 365 * 24 * 60 * 60 * 1000;
const LOST_RUN_ERROR = 'The run did not finish. Its process probably stopped.';

/** Made by markCompleted(). */
interface Completion {
    durationMs: number;
    isInTransaction: boolean;
    wasSkipped: boolean;
    /** In a transaction, and after an error, only the record shows whether the completion is there. */
    isUncertain: boolean;
}

interface Failure {
    error: Error;
    durationMs: number;
}

/** What is known about one run of a task. */
interface TaskRun {
    taskRecord: ReactiveTaskRecord<Document>;
    taskDef: ReactiveTaskInternal<Document>;
    getDurationMs: () => number;
    /** An outcome changes `nextRunAt`, and the next renewal would take that for a lost lock. So this comes before every outcome. */
    stopLock: () => Promise<void>;
    isLockLost: boolean;
    /** The handler or its caller has ended, so the outcome is decided. A handler that was given up can still work. */
    isOver: boolean;
    /** The last getDocument() has found no document. */
    wasSkipped: boolean;
    /** It has found none although the document is still the one that a worker has just planned. */
    isUnstable: boolean;
    /** No instance with the config of the leader takes the task. */
    isLeftToNobody: boolean;
    /** Of the handler or the caller, without their events yet. */
    failures: Failure[];
    deferredTo?: Date;
    completion?: Completion;
    hasEnded: boolean;
    /** The status that this run has stored. */
    outcome?: ReactiveTaskStatus;
}

/** Not with `Date`, which can be set back during a run. */
const measureDuration = (): (() => number) => {
    const startedAt = getRealTime();
    return () => Math.round(getRealTime() - startedAt);
};

const createRun = (taskRecord: ReactiveTaskRecord<Document>, taskDef: ReactiveTaskInternal<Document>): TaskRun => ({
    taskRecord,
    taskDef,
    getDurationMs: measureDuration(),
    stopLock: async () => {},
    isLockLost: false,
    isOver: false,
    wasSkipped: false,
    isUnstable: false,
    isLeftToNobody: false,
    failures: [],
    hasEnded: false,
});

const identify = ({ _id, task }: ReactiveTaskRecord<Document>) => ({ taskId: _id.toString(), task });

const describeTask = ({ task, sourceDocId }: ReactiveTaskRecord<Document>): string =>
    `the reactive task '${task}' for the document ${inspect(sourceDocId, { breakLength: Infinity })}`;

/** Another value would break every claim of this instance, or park the task for ever. */
function toTime(taskName: string, method: string, delay: unknown): Date {
    const isDelay = typeof delay === 'number' && delay <= LONGEST_DELAY_MS;
    const time = new Date(isDelay ? Date.now() + delay : types.isDate(delay) ? delay.getTime() : NaN);
    if (Number.isNaN(time.getTime())) {
        const value = inspect(delay, { depth: 0, breakLength: Infinity });
        throw new TypeError(`Reactive task '${taskName}': ${method}() needs a delay in milliseconds (at most 10 years) or a valid Date, not ${value}.`);
    }
    return time;
}

const isOpen = (status?: ReactiveTaskStatus): boolean => status === 'processing' || status === 'processing_dirty';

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
    private throttledUntil = new Map<string, number>();
    private runningTasks = new Set<Promise<void>>();
    private isRefusingTasks = false;
    public lastTaskEndedAt = 0;
    private skipsYieldedUntil = 0;
    private yieldedRunNotedAt = new Map<string, number>();
    private tasksWithAbandonedConfig = new Set<string>();
    private unstableTasks = new Set<string>();

    constructor(
        private instanceId: string,
        private registry: ReactiveTaskRegistry,
        private callbacks: WorkerCallbacks,
        private internalOptions: { visibilityTimeoutMs: number } = { visibilityTimeoutMs: 300000 },
        taskCaller?: ReactiveTaskCaller,
        private taskFilter?: ReactiveTaskFilter,
        private metricsCollector?: MetricsCollector,
    ) {
        const caller: ReactiveTaskCaller = taskCaller ?? ((task) => task());
        this.taskCaller = (task) => runReactiveHandler(() => caller(() => runOutsideOfReactiveHandler(task)));
    }

    /** A poll that answers after stop() was called must not run what it found. */
    public refuseNewTasks(): void {
        this.isRefusingTasks = true;
    }

    /** Includes the write of the outcome: without it the task would run again. */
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
            this.lastTaskEndedAt = getRealTime();
        }
    }

    public async tryRunATask(collectionName: string): Promise<void> {
        const entry = this.registry.getEntryOfTasksCollection(collectionName);

        // Not all registered tasks: a task that has moved to another collection can still have records here.
        let tasks = [...entry.tasks.values()];
        if (this.taskFilter) {
            tasks = tasks.filter((t) => this.taskFilter!({ task: t.task }));
        }
        if (!tasks.length) {
            return;
        }

        // Filter out throttled tasks
        const now = getRealTime();
        tasks = tasks.filter((t) => {
            const until = this.throttledUntil.get(t.task);
            if (until && until > now) {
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
            ...identify(taskRecord),
            code: CODE_REACTIVE_TASK_RUN_LOST,
            attempt: attempts,
        });
        await repository.addLostRun(taskRecord, LOST_RUN_ERROR, executionHistoryLimit).catch((error) => this.reportFailure(error));
    }

    /** Ends the task as if its handler had thrown in the last allowed attempt. */
    private async failAbandonedTask(taskRecord: ReactiveTaskRecord<Document>, taskDef: ReactiveTaskInternal<Document>): Promise<void> {
        const error = new Error(
            `Abandoned: the last run of ${describeTask(taskRecord)} did not finish ` +
                `(its process probably stopped), and no attempt is left (maxAttempts: ${taskDef.retryStrategy.policy.maxAttempts}).`,
        );

        const run = createRun(taskRecord, taskDef);
        this.noteFailure(run, error, 0);
        await this.endRun(run, 0, error);
    }

    /**
     * In a rolling deploy, instances have different filters, and the filter of the leader decides. A task whose document
     * does not match here is left to an instance with that filter. It is finished without a run only when this instance has it.
     * A task that was reset for a newer handler is left to such an instance until the leader has an old handler too, as after a rollback.
     */
    private async runOrYield(
        taskRecord: ReactiveTaskRecord<Document>,
        taskDef: ReactiveTaskInternal<Document>,
        getClaimAgeMs: () => number,
        wasRunLost: boolean,
    ): Promise<void> {
        const hasOwnSignature = taskRecord.triggerSignature === taskDef.triggerSignature;
        const handlerVersion = getHandlerVersion(taskDef);
        const neededVersion = Number(taskRecord.handlerUpgrade?.version ?? 0);
        const isOrdinary = hasOwnSignature && neededVersion <= handlerVersion;
        const leader = isOrdinary ? undefined : await this.askForLeader(taskRecord.task);
        const needsNewerHandler = neededVersion > handlerVersion && (!leader || leader.handlerVersion > handlerVersion);
        const hasRightConfig = !needsNewerHandler && (hasOwnSignature || this.hasConfigOfLeader(taskDef, leader));

        if (hasRightConfig || this.isRefusingTasks || !(needsNewerHandler || (await this.matchesOnlyElsewhere(taskRecord, taskDef)))) {
            if (hasRightConfig && taskRecord.yieldedSince) await this.noteYieldedRun(taskRecord.task);
            if (hasRightConfig && !hasOwnSignature && !this.isRefusingTasks && (await this.planWithOwnConfig(taskRecord, taskDef))) return;
            // Straight after the claim, a task runs also with a slow database and a short visibility timeout.
            const hasWaited = wasRunLost || !isOrdinary || !!taskRecord.yieldedSince;
            await this.runTask(taskRecord, taskDef, hasWaited ? getClaimAgeMs : () => 0, () => this.processTask(createRun(taskRecord, taskDef)));
            return;
        }

        const now = Date.now();
        const waitingSince = Math.max(taskRecord.yieldedSince?.getTime() ?? now, leader?.yieldedRunAt?.getTime() ?? 0);
        if (leader && now - waitingSince >= MAX_YIELD_MS) {
            this.reportAbandonedConfig(taskRecord.task, needsNewerHandler ? neededVersion : undefined);
            await this.runTask(taskRecord, taskDef, getClaimAgeMs, () => this.processTask({ ...createRun(taskRecord, taskDef), isLeftToNobody: true }));
            return;
        }
        await this.leaveToOthers(taskRecord, taskDef);
    }

    /**
     * The values of another watchProjection never equal the own ones, and the handler does not know them. Returns `false` when the
     * task has to run as it is, because its document is not selected or cannot be planned now.
     */
    private async planWithOwnConfig(taskRecord: ReactiveTaskRecord<Document>, taskDef: ReactiveTaskInternal<Document>): Promise<boolean> {
        try {
            await this.callbacks.planAgain(taskDef, taskRecord.sourceDocId, taskRecord);
            return await taskDef.repository.returnTaskPlannedWith(taskDef.triggerSignature, taskRecord);
        } catch (error) {
            this.reportFailure(error);
            return false;
        }
    }

    /** Returns `false` when this run does not own the task any more. */
    private async leaveToOthers(taskRecord: ReactiveTaskRecord<Document>, taskDef: ReactiveTaskInternal<Document>, options?: YieldOptions): Promise<boolean> {
        // Not later with every further task, or a steady flow of them would hide the older ones for ever.
        if (getRealTime() >= this.skipsYieldedUntil) this.skipsYieldedUntil = getRealTime() + SKIP_YIELDED_MS;
        if (!(await taskDef.repository.yieldTask(taskRecord, options))) return false;
        onInfo({
            message: `Reactive task '${taskRecord.task}' left to an instance with the filter, watchProjection and handlerVersion of the leader.`,
            ...identify(taskRecord),
            code: CODE_REACTIVE_TASK_YIELDED,
        });
        return true;
    }

    /**
     * A skip shows only that the planned version is outdated. A newer one can match here or in an instance with the config of the
     * leader, and nobody else plans it when its event came while the record still had the old values. So this comes before the outcome.
     * Returns `true` when the task was left to others and has no outcome.
     */
    private async settleSkip(run: TaskRun, wasCompleted = false): Promise<boolean> {
        const { taskRecord, taskDef } = run;
        try {
            const seen = await taskDef.repository.setValuesAside(taskRecord);
            if (!seen) return false;
            if (run.isUnstable && seen.triggerSignature === taskDef.triggerSignature) {
                this.reportUnstableTask(taskRecord);
                return false;
            }
            if (await this.hasRightConfigFor(seen, taskDef)) {
                await this.callbacks.planAgain(taskDef, taskRecord.sourceDocId, seen);
                return false;
            }
            // Every instance skips the task of a deleted document, so it would come back without end.
            if (run.isLeftToNobody || !(await this.isFound(taskRecord, taskDef))) return false;
        } catch (error) {
            this.reportFailure(error);
            if (isRefusedByServer(error)) return false;
        }
        const isLeft = await this.leaveToOthers(taskRecord, taskDef, { wasCompleted, canRepeat: this.limitRepeats() });
        if (!isLeft && !wasCompleted) this.loseLock(run);
        return true;
    }

    private async hasRightConfigFor({ triggerSignature }: SeenPlanning, taskDef: ReactiveTaskInternal<Document>): Promise<boolean> {
        return triggerSignature === taskDef.triggerSignature || this.hasConfigOfLeader(taskDef, await this.askForLeader(taskDef.task));
    }

    private async matchesOnlyElsewhere(taskRecord: ReactiveTaskRecord<Document>, taskDef: ReactiveTaskInternal<Document>): Promise<boolean> {
        try {
            return !(await this.isFound(taskRecord, taskDef, this.createDocumentStages(taskRecord, taskDef))) && (await this.isFound(taskRecord, taskDef));
        } catch (error) {
            // The run of the handler meets the same error and counts it as a failure.
            if (isRefusedByServer(error)) return false;
            this.reportFailure(error);
            return true;
        }
    }

    private async isFound(
        { sourceDocId }: ReactiveTaskRecord<Document>,
        { sourceCollection }: ReactiveTaskInternal<Document>,
        stages = selectByIds([sourceDocId], undefined),
    ): Promise<boolean> {
        return (await readDocument(sourceCollection, sourceDocId, stages, { projection: { _id: 1 } })) !== undefined;
    }

    /**
     * After a worker has planned a skipped task again, a second skip is normal only when the document has changed since then. Both
     * answers come from one read of the document. Otherwise, a random value in a `$function` would repeat the task without end.
     */
    private async isSkippedWithoutChange({ taskRecord, taskDef }: TaskRun): Promise<boolean> {
        const { plannedAgain, updatedAt, sourceDocId } = taskRecord;
        if (!plannedAgain || plannedAgain.updatedAt.getTime() !== updatedAt.getTime()) return false;
        const isSame = [{ $match: { $expr: { $eq: [DOCUMENT_VERSION, plannedAgain.version] } } }, { $project: { _id: 1 } }];
        const isSelected = [...this.createDocumentStages(taskRecord, taskDef), { $project: { _id: 1 } }];
        const stages = [...selectByIds([sourceDocId], undefined), { $facet: { isSame, isSelected } }, { $match: { isSame: { $ne: [] }, isSelected: [] } }];
        try {
            return await this.isFound(taskRecord, taskDef, stages);
        } catch (error) {
            this.reportFailure(error);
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
    private hasConfigOfLeader({ triggerSignature }: ReactiveTaskInternal<Document>, leader: LeaderState | undefined): boolean {
        return leader !== undefined && (leader.signature ?? triggerSignature) === triggerSignature;
    }

    /** Tells the instances that leave such tasks to others that somebody works on them. */
    private async noteYieldedRun(taskName: string): Promise<void> {
        const now = getRealTime();
        if (now - (this.yieldedRunNotedAt.get(taskName) ?? -Infinity) < NOTE_YIELDED_RUN_MS) return;
        this.yieldedRunNotedAt.set(taskName, now);
        await this.callbacks.noteYieldedRun(taskName).catch((error) => this.reportFailure(error));
    }

    private createDocumentStages(taskRecord: ReactiveTaskRecord<Document>, taskDef: ReactiveTaskInternal<Document>): Document[] {
        const stages = selectByIds([taskRecord.sourceDocId], taskDef.filter as Document | undefined);

        if (taskRecord.lastObservedValues && Object.keys(taskRecord.lastObservedValues).length > 0) {
            // The projection can rely on the filter, like in the planning.
            stages.push(BARRIER, ...this.createObservedValuesStages(taskRecord, taskDef));
        }

        return stages;
    }

    /**
     * Lets only the version of the document through that the task was planned for. The values never leave the server: JavaScript
     * cannot send back everything as it was stored, of the keys '105' and '23' it always puts the smaller number first.
     */
    private createObservedValuesStages(
        { _id, updatedAt }: ReactiveTaskRecord<Document>,
        { tasksCollection, watchProjection }: ReactiveTaskInternal<Document>,
    ): Document[] {
        const projection = compileWatchProjection(watchProjection);
        const hasSameValues = { $eq: [orderFields('$lastObservedValues', projection), '$$currentValues'] };
        // Every new version changes `updatedAt`, but two of them can come in the same millisecond.
        const isSameVersion = { _id, updatedAt, status: { $ne: 'processing_dirty' } };
        return [
            { $replaceWith: { document: '$$ROOT', currentValues: projection } },
            {
                $lookup: {
                    from: tasksCollection.collectionName,
                    let: { currentValues: '$currentValues' },
                    // MongoDB 7 cannot plan a single $match with the values of a large document.
                    pipeline: [{ $match: isSameVersion }, BARRIER, { $match: { $expr: hasSameValues } }, { $project: { _id: 1 } }],
                    as: 'tasks',
                },
            },
            { $match: { tasks: { $size: 1 } } },
            { $replaceWith: '$document' },
        ];
    }

    private reportAbandonedConfig(taskName: string, neededVersion?: number): void {
        if (this.tasksWithAbandonedConfig.has(taskName)) return;
        this.tasksWithAbandonedConfig.add(taskName);
        onError(
            new Error(
                neededVersion
                    ? `Reactive task '${taskName}' needs handlerVersion ${neededVersion}, and no instance with it has started such a task for an hour. ` +
                          `It runs here now with an older handler. To run such tasks with the new one after all, start workers that have it and raise handlerVersion again.`
                    : `Reactive task '${taskName}' is planned with another filter or watchProjection than this instance has, ` +
                          `and no instance with the config of the leader has started such a task for an hour. It runs here now, although the document does not match. ` +
                          `Use the same filter and watchProjection in every instance.`,
            ),
        );
    }

    private reportUnstableTask({ task, sourceDocId }: ReactiveTaskRecord<Document>): void {
        if (this.unstableTasks.has(task)) return;
        this.unstableTasks.add(task);
        onError(
            new Error(
                `Reactive task '${task}' was planned and skipped twice, although the document ${inspect(sourceDocId, { breakLength: Infinity })} looks unchanged. ` +
                    `It ends without a run now. Its filter or watchProjection probably gives another result each time: ` +
                    `a $function there must not use random numbers or the current time.`,
            ),
        );
    }

    private async processTask(run: TaskRun): Promise<void> {
        const { taskRecord, taskDef } = run;
        // Before the lock: nobody would stop the renewals if this threw.
        const context = this.createContext(run);
        run.stopLock = createContinuousLock(taskDef.tasksCollection, taskRecord._id, 'nextRunAt', this.internalOptions.visibilityTimeoutMs, {
            expectedInitialValue: taskRecord.nextRunAt,
            onLockLost: () => this.loseLock(run),
        });

        if (taskRecord.attempts > 1) {
            this.metricsCollector?.recordRetry(taskRecord.task);
        }

        let error: Error | undefined;
        try {
            await this.callHandler(run, context);
        } catch (rejection) {
            error = toFailure(rejection);
        }
        run.isOver = true;
        const durationMs = run.getDurationMs();
        // The caller failed itself. One that wraps the error of the handler does not count.
        if (error && run.failures.length === 0) this.noteFailure(run, error, durationMs);
        await run.stopLock();
        await this.endRun(run, durationMs, error);
    }

    private createContext(run: TaskRun): ReactiveTaskContext<Document> {
        const { taskRecord, taskDef } = run;
        return {
            docId: toClientValue(taskRecord.sourceDocId, taskDef.sourceCollection),
            watchedValues: toClientValue(taskRecord.lastObservedValues || null, taskDef.sourceCollection),
            getDocument: async (options?: FindOptions) => {
                const sourceDoc = await readDocument(taskDef.sourceCollection, taskRecord.sourceDocId, this.createDocumentStages(taskRecord, taskDef), options);
                run.wasSkipped = !sourceDoc;
                run.isUnstable = !sourceDoc && (await this.isSkippedWithoutChange(run));
                if (!sourceDoc) throw new TaskConditionFailedError();
                return sourceDoc;
            },
            deferCurrent: (delay: number | Date) => {
                run.deferredTo = toTime(taskRecord.task, 'deferCurrent', delay);
            },
            throttleAll: (delay: number | Date) => {
                const now = Date.now();
                const pauseMs = toTime(taskRecord.task, 'throttleAll', delay).getTime() - now;
                this.throttledUntil.set(taskRecord.task, getRealTime() + pauseMs);
            },
            markCompleted: (options?: { session?: ClientSession }) => this.markCompleted(run, options?.session),
        };
    }

    private async markCompleted(run: TaskRun, session?: ClientSession): Promise<void> {
        if (run.completion && !run.completion.isUncertain) return;
        // The driver repeats a transaction after a temporary error. The first completion is
        // rolled back then, and another worker may have taken the task meanwhile.
        const isStored = !!run.completion && !!(await this.readStoredOutcome(run, session));
        if (run.isOver && session) {
            // The stored outcome can be a failure, and the task runs again after it.
            throw new Error(
                `Reactive task '${run.taskRecord.task}': the run was already over when markCompleted() was called. The transaction has to be aborted.`,
            );
        }
        if (isStored) return;

        const { wasSkipped } = run;
        const completion = { durationMs: run.getDurationMs(), isInTransaction: !!session, wasSkipped, isUncertain: !!session };
        run.completion = completion;
        await run.stopLock();
        if (!run.isLockLost) {
            const complete = () => this.finalizeTask(run, completion.durationMs, undefined, session);
            try {
                if (!session && wasSkipped && (await this.settleSkip(run))) return;
                if (!(await (session ? complete() : this.repeatUntilStored(run, complete)))) this.loseLock(run);
            } catch (error) {
                completion.isUncertain = true;
                throw error;
            }
        }
        if (run.isLockLost && session) {
            // The new owner of the task repeats the work, so this transaction must not commit it as well.
            throw new Error(`Reactive task '${run.taskRecord.task}' lost its lock. The transaction has to be aborted.`);
        }
    }

    private async callHandler(run: TaskRun, context: ReactiveTaskContext<Document>): Promise<void> {
        const { task } = run.taskRecord;
        let hasCallerEnded = false;
        const caller = async (runTask: () => Promise<void>) => {
            try {
                await this.taskCaller(runTask);
            } finally {
                hasCallerEnded = true;
            }
        };
        const runTask = async () => {
            if (!hasCallerEnded) return this.runHandler(run, context);
            // The outcome of the run is already decided. Nobody waits for this call, so its rejection could end the process.
            onError(new Error(`The task caller called the reactive task '${task}' after it had ended, so the handler did not start.`));
        };
        await callTask(caller, runTask, task);
    }

    private async runHandler(run: TaskRun, context: ReactiveTaskContext<Document>): Promise<void> {
        const { taskRecord, taskDef } = run;
        const { task } = taskRecord;
        // A caller can repeat the task, and only its last call counts.
        this.announceFailures(run, 'pending');
        run.wasSkipped = false;
        run.deferredTo = undefined;
        // Without the time that the `reactiveTaskCaller` needs before it calls the handler.
        const getDurationMs = measureDuration();
        onInfo({ message: `Reactive task '${task}' started.`, ...identify(taskRecord), code: CODE_REACTIVE_TASK_STARTED });

        let note = '';
        try {
            await runReactiveHandler(() => taskDef.handler(context));
        } catch (rejection) {
            const error = toFailure(rejection);
            if (!(error instanceof TaskConditionFailedError)) {
                this.noteFailure(run, error, getDurationMs());
                throw error;
            }
            debug(`[Scheduler ${this.instanceId}] Source document ${taskRecord.sourceDocId} not found or does not match filter for task ${taskRecord._id}.`);
            note = ' (skipped - filter mismatch)';
        }
        const duration = getDurationMs();
        onInfo({ message: `Reactive task '${task}' finished in ${duration}ms${note}.`, ...identify(taskRecord), code: CODE_REACTIVE_TASK_FINISHED, duration });
    }

    /** Its event needs the outcome of the run. Only a handler that its caller did not wait for can fail after that. */
    private noteFailure(run: TaskRun, error: Error, durationMs: number): void {
        onError(error);
        run.failures.push({ error, durationMs });
        if (run.hasEnded) this.announceFailures(run, run.outcome);
    }

    private announceFailures({ taskRecord, failures }: TaskRun, status?: ReactiveTaskStatus): void {
        for (const { error, durationMs } of failures.splice(0)) {
            onInfo({
                message: `Reactive task '${taskRecord.task}' failed in ${durationMs}ms.`,
                ...identify(taskRecord),
                code: CODE_REACTIVE_TASK_FAILED,
                ...(status && { status }),
                reason: getErrorText(error),
                duration: durationMs,
            });
        }
    }

    private async endRun(run: TaskRun, durationMs: number, error?: Error): Promise<void> {
        try {
            // The new owner of the task stores its own outcome.
            if (!run.isLockLost) await this.storeOutcome(run, durationMs, error);
        } catch (reason) {
            // The lock ends without an outcome then. A failure would be wrong: the handler may have done its work.
            const message = `The outcome of ${describeTask(run.taskRecord)} could not be stored, so the run counts as lost: ${getErrorText(reason)}`;
            throw Object.assign(new Error(message), { cause: reason });
        } finally {
            run.hasEnded = true;
            this.announceFailures(run, run.outcome);
        }
    }

    private async storeOutcome(run: TaskRun, durationMs: number, handlerError?: Error): Promise<void> {
        const { taskRecord, taskDef, completion, deferredTo } = run;

        const status = completion?.isUncertain ? await this.repeatWhileLocked(() => this.readOwnStatus(run)) : 'completed';
        if (completion && !isOpen(status)) {
            // Without a status, another run has already begun, so nobody knows whether the completion was rolled back.
            run.outcome = status && 'completed';
            this.reportCompletion(run, completion, handlerError);
            // Not before: a write next to the transaction would conflict with it.
            if (completion.isInTransaction && completion.wasSkipped) await this.settleSkip(run, true);
            return;
        }

        let store: () => Promise<ReactiveTaskStatus | undefined>;
        if (deferredTo && !handlerError) {
            store = async () => ((await taskDef.repository.deferTask(taskRecord, deferredTo)) ? 'pending' : undefined);
        } else {
            const error = handlerError ?? this.reportRollback(run, durationMs);
            // Before the write, so that a scrape in between sees the run.
            this.metricsCollector?.recordTaskExecution(taskRecord.task, error ? 'failed' : 'success', durationMs);
            if (!error && run.wasSkipped && (await this.settleSkip(run))) return;
            store = () => this.finalizeTask(run, durationMs, error);
        }
        run.outcome = await this.repeatUntilStored(run, store);
        if (!run.outcome) this.loseLock(run);
    }

    /** Returns the reported error when the work of the handler was rolled back together with its completion. */
    private reportRollback(run: TaskRun, durationMs: number): Error | undefined {
        const { taskRecord, completion, wasSkipped } = run;
        if (!completion?.isInTransaction || wasSkipped) return undefined;
        const error = new Error(
            `Reactive task '${taskRecord.task}': markCompleted() was called in a transaction that was rolled back, but the handler ended without an error.`,
        );
        this.noteFailure(run, error, durationMs);
        return error;
    }

    private reportCompletion({ taskRecord, deferredTo }: TaskRun, { durationMs }: Completion, error?: Error): void {
        const { task, _id } = taskRecord;
        this.metricsCollector?.recordTaskExecution(task, 'success', durationMs);

        if (error) {
            onInfo({
                message: `Reactive task '${task}' threw after markCompleted(); the task stays completed and is not retried.`,
                ...identify(taskRecord),
                code: CODE_REACTIVE_TASK_THREW_AFTER_COMPLETION,
                reason: getErrorText(error),
            });
        } else if (deferredTo) {
            onInfo({
                message: `[ReactiveTask] Task '${task}' (ID: ${_id}) was manually marked as completed, but deferCurrent() was also called. Ignoring defer request.`,
                code: CODE_REACTIVE_TASK_DEFER_IGNORED,
                ...identify(taskRecord),
            });
        }
    }

    private finalizeTask(run: TaskRun, durationMs: number, error?: Error, session?: ClientSession): Promise<ReactiveTaskStatus | undefined> {
        const { repository, retryStrategy, executionHistoryLimit } = run.taskDef;
        const wasSkipped = run.wasSkipped && !error;
        const options = { session, wasSkipped, handlerVersion: getHandlerVersion(run.taskDef) };
        return repository.finalizeTask(run.taskRecord, retryStrategy, error, { durationMs }, executionHistoryLimit, options);
    }

    /** Undefined when another worker has taken the task. */
    private repeatUntilStored(run: TaskRun, store: () => Promise<ReactiveTaskStatus | undefined>): Promise<ReactiveTaskStatus | undefined> {
        let isRepeated = false;
        return this.repeatWhileLocked(async () => {
            // The write that failed can still have been stored.
            const stored = isRepeated && (await this.readStoredOutcome(run));
            if (stored) return stored;
            isRepeated = true;
            return store();
        });
    }

    /**
     * Safe also for a write that comes too late: it changes only a record that still belongs to its run. A stop does not wait until
     * the database is back, but a short fault during a deploy must not repeat finished work.
     */
    private limitRepeats(): () => boolean {
        const getElapsedMs = startStopwatch();
        const { visibilityTimeoutMs } = this.internalOptions;
        return () => getElapsedMs() < (this.isRefusingTasks ? STOP_WAIT_MS : visibilityTimeoutMs);
    }

    private repeatWhileLocked<T>(request: () => Promise<T>): Promise<T> {
        return repeatWrite(request, this.limitRepeats());
    }

    private async readStoredOutcome(run: TaskRun, session?: ClientSession): Promise<ReactiveTaskStatus | undefined> {
        const status = await this.readOwnStatus(run, session);
        return isOpen(status) ? undefined : status;
    }

    /** Undefined when another worker has taken the task meanwhile. */
    private async readOwnStatus({ taskRecord, taskDef }: TaskRun, session?: ClientSession): Promise<ReactiveTaskStatus | undefined> {
        const { _id, startedAt } = taskRecord;
        const options = { session, projection: { status: 1 }, readPreference: 'primary' as const, ...replyWithin() };
        return (await taskDef.tasksCollection.findOne({ _id, startedAt }, options))?.status;
    }

    private loseLock(run: TaskRun): void {
        const { task } = run.taskRecord;
        run.isLockLost = true;
        this.metricsCollector?.recordLockLost(task);
        onInfo({
            message: `Reactive task '${task}' lost its lock. The task does not belong to this run any more, so its outcome is not stored.`,
            ...identify(run.taskRecord),
            code: CODE_REACTIVE_TASK_LOCK_LOST,
        });
    }
}
