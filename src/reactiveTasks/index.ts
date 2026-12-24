import * as _debug from 'debug';
import { Document } from 'mongodb';
import { ConcurrentRunner } from '../ConcurrentRunner';
import { getMongoClient } from '../getMongoClient';
import { getRealTime } from '../getRealTime';
import { GlobalsCollection } from '../globalsCollection';
import { initPromise } from '../initPromise';
import { omitUndefined } from '../omitUndefined';
import { commandReplyWithin } from '../mongoCompatibility';
import { createIntervalFunction } from '../parseInterval';
import { TaskFilter } from '../taskFilter';
import { LeaderElector } from './LeaderElector';
import { loadLeaderState, noteYieldedRun } from './leaderState';
import { MetricsCollector } from './MetricsCollector';
import { isCalledByReactiveHandler } from './nestedReactiveCalls';
import { ReactiveTaskManager, refuseUnknownStatus } from './ReactiveTaskManager';
import { ReactiveTaskPlanner } from './ReactiveTaskPlanner';
import { ReactiveTaskRegistry } from './ReactiveTaskRegistry';
import {
    CODE_REACTIVE_TASK_LEADER_LOCK_LOST,
    CODE_REACTIVE_TASK_PLANNER_STREAM_ERROR,
    PagedResult,
    PaginationOptions,
    PrometheusRegistry,
    ReactiveTask,
    ReactiveTaskQuery,
    ReactiveTaskRecord,
    ReactiveTaskSchedulerOptions,
} from './ReactiveTaskTypes';
import { ReactiveTaskWorker } from './ReactiveTaskWorker';
import { UnplannedTasks } from './UnplannedTasks';
import { SpeedUpTimers } from './SpeedUpTimers';
import { StopLimit, waitForInFlight } from './waitForInFlight';

const debug = _debug('mongodash:reactiveTasks');

/** A leader that lasted this many hang limits had other trouble than the one before it. */
const LONG_LEAD = 10;

// Re-export types for backward compatibility
export {
    AnyIdDocumentFilter,
    CleanupDeleteWhen,
    CleanupPolicy,
    CODE_MANUAL_TRIGGER,
    CODE_REACTIVE_TASK_CLEANUP,
    CODE_REACTIVE_TASK_CLEANUP_SCHEDULED,
    CODE_REACTIVE_TASK_DEFER_IGNORED,
    CODE_REACTIVE_TASK_FAILED,
    CODE_REACTIVE_TASK_FINISHED,
    CODE_REACTIVE_TASK_INITIALIZED,
    CODE_REACTIVE_TASK_LEADER_LOCK_LOST,
    CODE_REACTIVE_TASK_LEGACY_MIGRATION,
    CODE_REACTIVE_TASK_LOCK_LOST,
    CODE_REACTIVE_TASK_PLANNER_RECONCILIATION_FINISHED,
    CODE_REACTIVE_TASK_PLANNER_RECONCILIATION_STARTED,
    CODE_REACTIVE_TASK_PLANNER_STARTED,
    CODE_REACTIVE_TASK_PLANNER_STOPPED,
    CODE_REACTIVE_TASK_PLANNER_STREAM_ERROR,
    CODE_REACTIVE_TASK_RUN_LOST,
    CODE_REACTIVE_TASK_STARTED,
    CODE_REACTIVE_TASK_THREW_AFTER_COMPLETION,
    CODE_REACTIVE_TASK_YIELDED,
    DocumentFilter,
    EvolutionConfig,
    PagedResult,
    PaginationOptions,
    PLANNER_STATE_DOC_ID,
    PrometheusClient,
    PrometheusRegistry,
    REACTIVE_TASK_META_DOC_ID,
    ReactiveTask,
    ReactiveTaskCaller,
    ReactiveTaskContext,
    ReactiveTaskFilter,
    ReactiveTaskHandler,
    ReactiveTaskQuery,
    ReactiveTaskRecord,
    ReactiveTaskSchedulerOptions,
    ReactiveTaskStatus,
    RetryPolicy,
    TaskConditionFailedError,
    UntypedDocumentFilter,
} from './ReactiveTaskTypes';
export { scheduler as _scheduler };

import { onError } from '../OnError';
import { onInfo } from '../OnInfo';

export type InitOptions = {
    globalsCollection: GlobalsCollection;
} & Partial<ReactiveTaskSchedulerOptions>;

let globalsCollection: GlobalsCollection;

/** One start() call; `launching` is pending until that call has finished. */
type SchedulerRun = { stopped: boolean; launching: Promise<void> | null; checkTimer?: NodeJS.Timeout; checking: Promise<void> | null };

/**
 * Main entry point for the Reactive Tasks system.
 *
 * Responsibilities:
 * - Orchestrates the initialization and configuration of the system.
 * - Manages the lifecycle of `LeaderElector`, `ReactiveTaskPlanner`, and `ReactiveTaskWorker`.
 * - Provides the public API for registering tasks and starting/stopping the system.
 * - Configures the `ConcurrentRunner` for worker execution.
 */
export class ReactiveTaskScheduler {
    private options: ReactiveTaskSchedulerOptions = {
        reactiveTaskConcurrency: 5,
    };

    // Registry for consumers and collections
    private registry = new ReactiveTaskRegistry();

    // Instance ID for this scheduler
    private _instanceId?: string;

    // Internal state
    private currentRun: SchedulerRun = { stopped: true, launching: null, checking: null };
    // Settles when the last stop() has finished; never rejects.
    private stopPromise: Promise<void> = Promise.resolve();

    private plannedSpeedUpTimers = new SpeedUpTimers((tasksCollectionName) => this.concurrentRunner?.speedUp(tasksCollectionName));

    private taskFilter: TaskFilter | undefined;
    private concurrentRunner: ConcurrentRunner | undefined;
    private leaderElector: LeaderElector | undefined;
    private taskPlanner: ReactiveTaskPlanner | undefined;
    private worker: ReactiveTaskWorker | undefined;
    private metricsCollector: MetricsCollector | undefined;
    private unplannedTasks = new UnplannedTasks(onError);
    private taskManager: ReactiveTaskManager;

    /** The defaults. Users can change only the visibility timeout and the cleanup interval, tests can change everything. */
    private internalOptions = {
        lockTtlMs: 30000,
        lockHeartbeatMs: 10000,
        /** Much longer than any reply should take, because nobody can tell a slow operation from a lost reply. */
        hangLimitMs: 5 * 60 * 1000,
        /** Longer than an ordinary rolling deploy, in which the leader does not know the new tasks yet. */
        unplannedLimitMs: 15 * 60 * 1000,
        minPollMs: 200,
        maxPollMs: 10000,
        jitterMs: 100,
        visibilityTimeoutMs: 60000,
        batchSize: 1000,
        batchIntervalMs: 500,
        minBatchIntervalMs: 50,
        getNextCleanupDate: (d?: Date) => new Date((d?.getTime() ?? Date.now()) + 24 * 60 * 60 * 1000), // 24h default
    };

    private get isRunning(): boolean {
        return !this.currentRun.stopped;
    }

    constructor() {
        // Registry is created, instanceId is lazy-generated or configured later
        this.taskManager = new ReactiveTaskManager(this.registry);
    }

    /**
     * Get the instanceId, generating one if not configured.
     */
    private get instanceId(): string {
        if (!this._instanceId) {
            const { ObjectId } = require('mongodb');
            this._instanceId = new ObjectId().toHexString();
        }
        return this._instanceId!;
    }

    public configure(options: Partial<ReactiveTaskSchedulerOptions>): void {
        if (this.concurrentRunner) {
            throw new Error(
                'Cannot configure reactive task scheduler after it has already been configured. Call configure() (or init()) only once, before startReactiveTasks().',
            );
        }
        // Configure instanceId if provided
        if (options.instanceId) {
            this._instanceId = options.instanceId;
        }

        if (options.reactiveTaskCleanupInterval !== undefined) {
            this.internalOptions.getNextCleanupDate = createIntervalFunction(options.reactiveTaskCleanupInterval);
        }

        if (options.visibilityTimeoutMs !== undefined) {
            this.internalOptions.visibilityTimeoutMs = options.visibilityTimeoutMs;
        }

        const { reactiveTaskFilter } = options;
        if (reactiveTaskFilter) {
            this.taskFilter = new TaskFilter('reactiveTaskFilter', (task) => reactiveTaskFilter({ task }));
        }

        this.options = { ...this.options, ...omitUndefined(options) };
        this.concurrentRunner = new ConcurrentRunner({ concurrency: this.options.reactiveTaskConcurrency }, onError);
        this.registry.setCallbacks(onInfo, onError);
        debug(`[Scheduler ${this.instanceId}] Configured.`);
    }

    /**
     * Updates internal options (for testing purposes).
     */
    public updateInternalOptions(options: Partial<typeof this.internalOptions>): void {
        this.internalOptions = { ...this.internalOptions, ...omitUndefined(options) };
        // If runner exists, update its config
        if (this.concurrentRunner) {
            this.concurrentRunner.updateAllSources({
                minPollMs: options.minPollMs,
                maxPollMs: options.maxPollMs,
                jitterMs: options.jitterMs,
            });
        }
        if (this.taskPlanner) {
            this.taskPlanner.updateOptions({
                batchSize: options.batchSize,
                batchIntervalMs: options.batchIntervalMs,
                minBatchIntervalMs: options.minBatchIntervalMs,
                getNextCleanupDate: options.getNextCleanupDate,
            });
        }
    }

    private _forceDebounce?: number | string;

    /**
     * Overrides default configuration for tasks.
     * Useful for testing to force low debounce on all tasks.
     */
    public overrideDefaults(defaults: { debounce?: number }): void {
        if (defaults.debounce !== undefined) {
            this._forceDebounce = defaults.debounce;
            // Force update planner to use this debounce for FUTURE planning
            if (this.taskPlanner) {
                this.taskPlanner.setForceDebounce(defaults.debounce);
            }
        }
    }

    public get forceDebounce(): number | string | undefined {
        return this._forceDebounce;
    }

    public async addTask<T extends Document>(taskDef: ReactiveTask<T>): Promise<void> {
        if (this.isRunning) {
            throw new Error(`Task '${taskDef.task}': register all reactive tasks before startReactiveTasks().`);
        }

        if (this.registry.getTask(taskDef.task)) {
            throw new Error(`Task with name '${taskDef.task}' already exists.`);
        }

        this.taskFilter?.refusePromise(taskDef.task);

        // The registry stores tasks type-erased to Document; each task's handler
        // was captured with its concrete T so it stays type-safe at invocation time.
        await this.registry.addTask(taskDef as unknown as ReactiveTask<Document>);
    }

    /**
     * Starts the entire system - leader election and workers.
     */
    public async start(): Promise<void> {
        if (this.isRunning) {
            debug(`[Scheduler ${this.instanceId}] Attempt to start already running scheduler.`);
            return;
        }

        if (!this.concurrentRunner) {
            throw new Error('The mongodash.init() has to be called first.');
        }

        const run: SchedulerRun = { stopped: false, launching: null, checking: null };
        this.currentRun = run;
        run.launching = this.launch(run, this.concurrentRunner);
        try {
            await run.launching;
        } catch (error) {
            // A stopped run is already torn down: its abandoned work may fail late, and stop() could hit a newer run.
            if (run.stopped) return;

            await this.stop().catch((stopError) => onError(stopError as Error));
            throw error;
        } finally {
            run.launching = null;
        }
    }

    /** stop() can arrive during any await here: check `run.stopped` again before starting anything. */
    private async launch(run: SchedulerRun, concurrentRunner: ConcurrentRunner): Promise<void> {
        await this.stopPromise;
        debug(`[Scheduler ${this.instanceId}] Starting...`);
        await initPromise; // Ensure init is complete
        if (run.stopped) return;

        // For the tasks that were registered before init() had set the filter.
        this.registry.getAllTasks().forEach(({ task }) => this.taskFilter?.refusePromise(task));

        const client = getMongoClient();
        const helloResult = await client.db().command({ hello: 1 }, commandReplyWithin(client));
        if (!helloResult.setName) {
            throw new Error('Reactive tasks can only be started when connected to a MongoDB Replica Set.');
        }
        if (run.stopped) return;

        await this.registry.finishExpressionChecks();
        if (run.stopped) return;

        // Reading initPromise creates the indexes again when the registration failed to.
        await Promise.all(this.registry.getAllEntries().map(({ repository }) => repository.initPromise));
        if (run.stopped) return;

        for (const { tasksCollection } of this.registry.getAllEntries()) {
            if (concurrentRunner.hasSource(tasksCollection.collectionName)) {
                continue;
            }
            concurrentRunner.registerSource(tasksCollection.collectionName, {
                minPollMs: this.internalOptions.minPollMs,
                maxPollMs: this.internalOptions.maxPollMs,
                jitterMs: this.internalOptions.jitterMs,
            });
        }

        this.unplannedTasks.reset();
        this.taskPlanner = this.createPlanner();
        this.leaderElector = this.createLeaderElector(run, this.taskPlanner);
        this.metricsCollector = new MetricsCollector(this.instanceId, this.registry, globalsCollection, this.leaderElector, this.options.monitoring, onError);

        this.worker = new ReactiveTaskWorker(
            this.instanceId,
            this.registry,
            {
                onTaskFound: (collectionName) => {
                    this.concurrentRunner!.speedUp(collectionName);
                },
                loadLeaderState: (taskName) => loadLeaderState(globalsCollection, taskName),
                noteYieldedRun: (taskName) => noteYieldedRun(globalsCollection, taskName),
            },
            {
                visibilityTimeoutMs: this.internalOptions.visibilityTimeoutMs,
            },
            this.options.reactiveTaskCaller,
            this.taskFilter && (({ task }) => this.taskFilter!.allows(task)),
            this.metricsCollector,
        );

        // Start Leader Election
        await this.leaderElector.start();
        if (run.stopped) return;

        // Before the first scan, which can take long: other instances report only what the leader has saved.
        this.metricsCollector.start();

        // The first reconciliation is part of the start.
        await this.taskPlanner.waitForBackgroundWork();
        if (run.stopped) return;

        // Start Workers
        concurrentRunner.start((collectionName) => this.worker!.tryRunATask(collectionName));

        this.scheduleSkippedChecks(run);

        debug(`[Scheduler ${this.instanceId}] Started with ${this.options.reactiveTaskConcurrency} workers.`);
    }

    private createLeaderElector(run: SchedulerRun, firstPlanner: ReactiveTaskPlanner): LeaderElector {
        // An election round can outlive stop(), so its callbacks must not touch the planner of a later run.
        let taskPlanner = firstPlanner;
        let { hangLimitMs } = this.internalOptions;
        let leadsSince = 0;
        const getTaskNames = () => this.registry.getAllTasks().map(({ task }) => task);

        const leaderElector = new LeaderElector(
            globalsCollection,
            this.instanceId,
            {
                lockTtlMs: this.internalOptions.lockTtlMs,
                lockHeartbeatMs: this.internalOptions.lockHeartbeatMs,
                getTaskNames,
            },
            {
                onBecomeLeader: async () => {
                    // Counted also when the start fails: the metric shows how often the lead changes.
                    this.metricsCollector?.recordLeaderElection();
                    this.unplannedTasks.reset();
                    debug(`[Scheduler ${this.instanceId}] Became leader, starting planner.`);
                    if (taskPlanner.isAbandoned) {
                        taskPlanner = this.createPlanner();
                        this.taskPlanner = taskPlanner;
                    }
                    leadsSince = getRealTime();
                    taskPlanner.start(leaderElector.runId);
                },
                onLoseLeader: async () => {
                    debug(`[Scheduler ${this.instanceId}] Lost leader, stopping planner.`);
                    await taskPlanner.stop();
                },
                onHeartbeat: async () => {
                    await taskPlanner.onHeartbeat();
                    if (taskPlanner.silentMs < hangLimitMs || run.stopped) return;

                    onInfo({
                        message: `The leader has been waiting for a reply of MongoDB for too long. It gives up the lead and does not wait for that reply any more.`,
                        code: CODE_REACTIVE_TASK_LEADER_LOCK_LOST,
                    });
                    // It can have been a slow operation. Then the next planner needs more time for it, or this would repeat for ever.
                    const hasLedLong = getRealTime() - leadsSince > LONG_LEAD * hangLimitMs;
                    hangLimitMs = 2 * (hasLedLong ? this.internalOptions.hangLimitMs : hangLimitMs);
                    taskPlanner.abandon();
                    void leaderElector.resign();
                },
                onFollow: (plannedTasks) => this.unplannedTasks.check(getTaskNames(), plannedTasks, this.internalOptions.unplannedLimitMs),
            },
            onInfo,
            onError,
        );
        return leaderElector;
    }

    private createPlanner(): ReactiveTaskPlanner {
        const taskPlanner = new ReactiveTaskPlanner(
            globalsCollection,
            this.instanceId,
            this.registry,
            {
                onStreamError: () => {
                    onInfo({
                        message: `Change Stream error.`,
                        code: CODE_REACTIVE_TASK_PLANNER_STREAM_ERROR,
                    });
                    this.metricsCollector?.recordStreamError();
                },
                onTaskPlanned: (tasksCollectionName, debounceMs) => this.plannedSpeedUpTimers.add(tasksCollectionName, debounceMs),
                onFlushFailure: () => {
                    this.metricsCollector?.recordFlushFailure();
                },
                onRequestRestart: () => {
                    this.leaderElector?.forceLoseLeader();
                },
                onCannotPlan: () => {
                    void this.leaderElector?.resign();
                },
            },
            {
                batchSize: this.internalOptions.batchSize,
                batchIntervalMs: this.internalOptions.batchIntervalMs,
                minBatchIntervalMs: this.internalOptions.minBatchIntervalMs,
                getNextCleanupDate: this.internalOptions.getNextCleanupDate,
            },
            onInfo,
            onError,
        );
        if (typeof this._forceDebounce === 'number') {
            taskPlanner.setForceDebounce(this._forceDebounce);
        }
        return taskPlanner;
    }

    /** A wrong filter stops the change stream of all tasks, so a check that the database could not run is repeated until it has run. */
    private scheduleSkippedChecks(run: SchedulerRun): void {
        if (run.stopped || !this.registry.hasSkippedChecks) return;

        run.checkTimer = setTimeout(() => {
            run.checking = this.repeatSkippedChecks(run);
        }, this.internalOptions.lockHeartbeatMs);
        run.checkTimer.unref?.();
    }

    private async repeatSkippedChecks(run: SchedulerRun): Promise<void> {
        const hasChanged = await this.registry.finishExpressionChecks();
        if (hasChanged && !run.stopped) {
            // The change stream was opened with the old filters.
            await this.leaderElector?.restart();
        }
        this.scheduleSkippedChecks(run);
    }

    /**
     * Stops the entire system.
     */
    public async stop(): Promise<void> {
        if (!this.isRunning) {
            await this.stopPromise;
            return;
        }
        const run = this.currentRun;
        run.stopped = true;
        clearTimeout(run.checkTimer);
        const shutdown = this.shutDown(run);
        this.stopPromise = shutdown.catch(() => undefined);
        await shutdown;
    }

    private async shutDown(run: SchedulerRun): Promise<void> {
        debug(`[Scheduler ${this.instanceId}] Stopping...`);
        this.registry.getAllEntries().forEach(({ repository }) => repository.stopIndexCreation());

        const limit = new StopLimit();
        const workersDone = Promise.all([
            this.stopPromise, // still pending when this run was started during the previous stop
            this.stopWorkers(limit),
        ]);
        await Promise.all([
            workersDone,
            this.leaderElector?.stop(limit),
            this.taskPlanner?.stop(limit),
            this.metricsCollector?.stop(workersDone, limit),
            waitForInFlight(run.launching, limit),
            waitForInFlight(run.checking, limit),
        ]);
        // A cleanup that hangs would renew its lock for ever.
        this.taskPlanner?.abandon();

        // After the last flush of the planner, which can set new timers.
        this.plannedSpeedUpTimers.clear();

        debug(`[Scheduler ${this.instanceId}] Stopped.`);
    }

    /** Waits without a limit until the running tasks have stored their outcome, but for a hanging poll only for a bounded time. */
    private async stopWorkers(limit: StopLimit): Promise<void> {
        const worker = this.worker;
        worker?.refuseNewTasks();
        const workersEnd = this.concurrentRunner!.stop();
        await waitForInFlight(workersEnd, limit);
        if (!worker) return;
        await worker.waitForTasks();
        limit.extendFrom(worker.lastTaskEndedAt);
        await waitForInFlight(workersEnd, limit);
    }

    public async getPrometheusMetrics(): Promise<PrometheusRegistry | null> {
        return (await this.metricsCollector?.getPrometheusMetrics()) ?? null;
    }

    public getTaskManager(): ReactiveTaskManager {
        return this.taskManager;
    }

    public getRegistry(): ReactiveTaskRegistry {
        return this.registry;
    }

    // --- INTERNAL GETTERS FOR TESTING ---
    public get concurrentRunnerInstance(): ConcurrentRunner | undefined {
        return this.concurrentRunner;
    }

    public get taskPlannerInstance(): ReactiveTaskPlanner | undefined {
        return this.taskPlanner;
    }
}

// --- SINGLETON INSTANCE ---
/** @internal Only for the dashboard and for the tests of mongodash. It can change in any version. */
const scheduler = new ReactiveTaskScheduler();

// --- PUBLIC INITIALIZATION FUNCTION ---

export function init(initOptions: InitOptions): void {
    const { globalsCollection: _globalsCollection, ...schedulerOptions } = initOptions;
    globalsCollection = _globalsCollection;

    scheduler.configure(schedulerOptions);
}

/**
 * Registers a task. Call it before `startReactiveTasks()`. A new task also runs for all documents that already exist and match its
 * `filter`.
 */
export async function reactiveTask<T extends Document = Document>(taskDef: ReactiveTask<T>): Promise<void> {
    await scheduler.addTask(taskDef);
}

/** A handler would wait for itself: the stop waits for all handlers, and a start waits for the stop before it. */
async function waitOutsideOfHandlers(work: Promise<void>): Promise<void> {
    if (!isCalledByReactiveHandler()) return work;
    work.catch((error) => onError(error as Error));
}

/**
 * Resolves when the running handlers have ended and their outcomes are stored, however long that takes.
 * Everything else that waits for the database gets 2 seconds together.
 *
 * Inside a handler or `reactiveTaskCaller`, it only begins the stop and resolves at once.
 */
export async function stopReactiveTasks(): Promise<void> {
    await waitOutsideOfHandlers(scheduler.stop());
}

/**
 * Starts the tasks. Call it once, after all of them are registered. On the instance that becomes the leader it resolves after the first
 * scan of the collections, which can take long. Inside a handler or `reactiveTaskCaller`, it only begins the start and resolves at once.
 */
export async function startReactiveTasks(): Promise<void> {
    await waitOutsideOfHandlers(scheduler.start());
}

/**
 * Returns the Prometheus metrics for the Reactive Tasks system, or `null` when monitoring is off
 * or reactive tasks have not been started yet.
 * Respects the 'scrapeMode' configuration. In the cluster mode, the registry is empty when the database cannot be read.
 *
 * Pass the `Registry` type of the installed client to use the rest of its API:
 * `getPrometheusMetrics<Registry>()`. The type is not checked against the package that is loaded at runtime.
 */
export async function getPrometheusMetrics<TRegistry extends PrometheusRegistry = PrometheusRegistry>(): Promise<TRegistry | null> {
    return scheduler.getPrometheusMetrics() as Promise<TRegistry | null>;
}

/** Lists the records of the tasks that are registered in this process, 50 at a time by default. */
export async function getReactiveTasks(query: ReactiveTaskQuery = {}, pagination: PaginationOptions = {}): Promise<PagedResult<ReactiveTaskRecord>> {
    if (query.status) refuseUnknownStatus(query.status);
    return scheduler.getTaskManager().getTasks(query, pagination);
}

/** Counts the records of the tasks that are registered in this process. */
export async function countReactiveTasks(query: ReactiveTaskQuery = {}): Promise<number> {
    if (query.status) refuseUnknownStatus(query.status);
    return scheduler.getTaskManager().countTasks(query);
}

/**
 * Runs the selected tasks again. `{}` selects all tasks, also the completed ones.
 * When it rejects because of the connection, it may have reached a part of the tasks. Call it again then.
 */
export async function retryReactiveTasks(query: ReactiveTaskQuery): Promise<{ modifiedCount: number }> {
    return scheduler.getTaskManager().retryTasks(query);
}
