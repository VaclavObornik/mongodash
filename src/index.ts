import { Collection } from 'mongodb';
import { beginInit as beginCronTasksInit, InitOptions as CronTasksInitOptions, init as initCronTasks } from './cronTasks';
import { InitOptions as GetCollectionInitOptions, reset as getCollectionReset, getOwnCollection, init as initGetCollection } from './getCollection';
import { InitOptions as GetMongoClientInitOptions, init as initMongoClient } from './getMongoClient';
import { GlobalsCollection } from './globalsCollection';
import { rejectInitPromise, resolveInitPromise } from './initPromise';
import { defaultOnError, OnError, setGlobalOnError } from './OnError';
import { defaultOnInfo, OnInfo, setGlobalOnInfo } from './OnInfo';
import { setCronTimeZone } from './parseInterval';
import { readInitOptions } from './readInitOptions';
import { init as initReactiveTasks, InitOptions as ReactiveTasksInitOptions } from './reactiveTasks';
import { reset as withLockReset } from './withLock';
export {
    CODE_CRON_TASK_FAILED,
    CODE_CRON_TASK_FINISHED,
    CODE_CRON_TASK_LOCK_LOST,
    CODE_CRON_TASK_SCHEDULED,
    CODE_CRON_TASK_STARTED,
    CronPagedResult,
    cronTask,
    CronTaskCaller,
    CronTaskFilter,
    CronTaskQuery,
    CronTaskRecord,
    CronTaskRun,
    CronTaskStatus,
    getCronTasksList,
    getRegisteredCronTaskIds,
    Interval,
    IntervalFunction,
    runCronTask,
    ScalarInterval,
    scheduleCronTaskImmediately,
    startCronTasks,
    StaticInterval,
    stopCronTasks,
    TaskFunction,
    TaskId,
} from './cronTasks';
export { CollectionFactory, getCollection } from './getCollection';
export { getMongoClient } from './getMongoClient';
export { OnError } from './OnError';
export { OnInfo } from './OnInfo';
export { processInBatches, ProcessInBatchesOptions, ProcessInBatchesResult } from './processInBatches';
export {
    _scheduler,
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
    countReactiveTasks,
    DocumentFilter,
    EvolutionConfig,
    getPrometheusMetrics,
    getReactiveTasks,
    PagedResult,
    PaginationOptions,
    PrometheusClient,
    PrometheusRegistry,
    reactiveTask,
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
    retryReactiveTasks,
    startReactiveTasks,
    stopReactiveTasks,
    TaskConditionFailedError,
    UntypedDocumentFilter,
} from './reactiveTasks';
/** @internal Only for declaration files, which must be able to name the type of the `scheduler` options. */
export type { ReactiveTaskScheduler } from './reactiveTasks';
export { OperationalTaskController, serveDashboard, ServeDashboardOptions } from './task-management';
export { isLockAlreadyAcquiredError, LockAlreadyAcquiredError, LockCallback, LockKey, withLock, WithLockOptions } from './withLock';
export { PostCommitHook, registerPostCommitHook, withTransaction } from './withTransaction';

let initCalled = false;
/**
 * Set once init() has started configuring the one-shot sub-systems (cron,
 * reactive tasks). Past this point a failed init() cannot be retried cleanly.
 */
let subsystemsConfigured = false;

type PackageOptions = {
    /** Gets the errors that no call of yours can throw, such as a failed task. Default: `console.error`. */
    onError?: OnError;
    /** Gets events such as a started task. Their `code` is one of the `CODE_*` constants. Default: prints the message with `console.log`. */
    onInfo?: OnInfo;
    /** Wraps every run of a task. `cronTaskCaller` and `reactiveTaskCaller` replace it for their tasks. */
    taskCaller?: TaskCaller;
};

/** Must call the task and return its promise. */
export interface TaskCaller {
    <T>(task: () => Promise<T>): Promise<T> | T;
}

export type InitOptions = PackageOptions &
    GetMongoClientInitOptions &
    Partial<CronTasksInitOptions> &
    Partial<GetCollectionInitOptions> &
    Partial<Omit<ReactiveTasksInitOptions, 'globalsCollection'>> & {
        /** Where the instances elect the leader of reactive tasks. Different apps in one database need different ones. Default: `_mongodash_globals`. */
        globalsCollection?: string | Collection;
    };

/** Connects to MongoDB and sets the options. Call it once, before everything else. After a failed connection you can call it again. */
export async function init(options: InitOptions): Promise<void> {
    if (initCalled) {
        throw new Error('init method can be called only once.');
    }
    initCalled = true;
    beginCronTasksInit();

    try {
        await initInternal(options);
        resolveInitPromise();
    } catch (err) {
        // Until the sub-systems are configured, the app can call init() again, e.g. when MongoDB was not reachable yet.
        // After that it cannot, so the waiting registrations get the error.
        if (!subsystemsConfigured) {
            initCalled = false;
        } else {
            rejectInitPromise(err as Error);
        }
        throw err;
    }
}

async function initInternal(givenOptions: InitOptions): Promise<void> {
    const options = readInitOptions(givenOptions);

    setCronTimeZone(options.cronExpressionParserOptions?.tz);
    setGlobalOnError(options.onError || defaultOnError);
    setGlobalOnInfo(options.onInfo || defaultOnInfo);

    const taskCaller = options.taskCaller || ((task) => task());

    await initMongoClient(options);

    getCollectionReset(); // Ensure clean state
    initGetCollection({ collectionFactory: options.collectionFactory ?? null });

    let globalsCollection: GlobalsCollection;
    if (!options.globalsCollection || typeof options.globalsCollection === 'string') {
        globalsCollection = getOwnCollection(options.globalsCollection || '_mongodash_globals') as unknown as GlobalsCollection;
    } else {
        globalsCollection = options.globalsCollection as unknown as GlobalsCollection;
    }

    withLockReset();

    subsystemsConfigured = true;
    initCronTasks({
        runCronTasks: options.runCronTasks ?? true,
        cronTaskConcurrency: options.cronTaskConcurrency ?? 1,
        cronExpressionParserOptions: options.cronExpressionParserOptions ?? {},
        cronTaskCaller: options.cronTaskCaller ?? taskCaller,
        cronTaskFilter: options.cronTaskFilter ?? (() => true),
    });
    initReactiveTasks({
        ...options,
        globalsCollection: globalsCollection,
        reactiveTaskCaller: options.reactiveTaskCaller ?? taskCaller,
    });
}

/** The whole module, for `import mongodash from 'mongodash'`. Named imports are the recommended style. */
const mongodash: typeof import('.') = module.exports;
export default mongodash;

// Changes nothing at runtime. Static tools need the assignment to see that `module.exports` is the default export, too.
module.exports = Object.assign(mongodash);
