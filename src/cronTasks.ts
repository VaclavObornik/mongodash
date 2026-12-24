// import * as _debug from 'debug';
import { CronExpressionOptions } from 'cron-parser';
import { Collection, Document, Filter } from 'mongodb';
import { clientError } from './clientError';
import { ConcurrentRunner, PollContext } from './ConcurrentRunner';
import { createContinuousLock } from './createContinuousLock';
import { getCollection } from './getCollection';
import { initPromise } from './initPromise';
import { isLockExpired, isWrittenByOldVersion, lockExpirationFields, serverFieldOf } from './lockExpiration';
import { CompatibleFindOneAndUpdateOptions, CompatibleModifyResult } from './mongoCompatibility';
import { reportNestedCall, runCronHandler } from './nestedCronCalls';
import { onError } from './OnError';
import { onInfo } from './OnInfo';
import { createIntervalFunction } from './parseInterval';
import { isClientClosedError } from './reactiveTasks/ReactiveTaskTypes';
import { waitForInFlight } from './reactiveTasks/waitForInFlight';

export interface InitOptions {
    runCronTasks: boolean;
    /**
     * Maximum number of cron tasks this instance will execute in parallel.
     *
     * The default of `1` preserves the historical behaviour: one task is
     * processed at a time per instance. Raise it when you have many
     * independent cron tasks and want to avoid head-of-line blocking (a
     * long-running task delaying unrelated ones).
     *
     * Tasks with the same id are always serialised via the per-task lock
     * (`lockedTill`), so raising this does not cause a single task to run
     * twice in parallel.
     */
    cronTaskConcurrency: number;
    cronExpressionParserOptions: CronExpressionOptions;
    cronTaskCaller: CronTaskCaller;
    cronTaskFilter: CronTaskFilter;
}

/** Runs before init() connects to the database, so that init() below can tell a stopCronTasks() called meanwhile. */
export function beginInit(): void {
    state.runCronTasks = true;
}

export function init(options: InitOptions): void {
    if (state.runner) {
        throw new Error('Cron tasks are already running');
    }

    state.runCronTasks = state.runCronTasks && options.runCronTasks;
    // endDate is rejected earlier by init()'s validatePureOptions.
    state.cronExpressionParserOptions = options.cronExpressionParserOptions;
    state.cronTaskCaller = options.cronTaskCaller;
    state.cronTaskFilter = options.cronTaskFilter;

    // Floor to a safe integer rather than bitwise truncation (which wraps at 32 bits).
    const requested = Number(options.cronTaskConcurrency);
    const concurrency = Math.max(1, Number.isFinite(requested) ? Math.floor(requested) : 1);
    state.runner = new ConcurrentRunner({ concurrency }, (error) => onError(error));

    if (state.runCronTasks) {
        onInfo({ message: 'Cron tasks processing started', code: CODE_CRON_TASK_STARTED });
        if (state.tasks.size) {
            ensureStarted();
        }
    }
}

export const CODE_CRON_TASK_STARTED = 'cronTaskStarted';
export const CODE_CRON_TASK_FINISHED = 'cronTaskFinished';
export const CODE_CRON_TASK_SCHEDULED = 'cronTaskScheduled';
export const CODE_CRON_TASK_FAILED = 'cronTaskFailed';
export const CODE_CRON_TASK_LOCK_LOST = 'cronTaskLockLost';

// const debug = _debug('mongodash:cronTasks');
const debug = (..._args: unknown[]) => {};

export type TaskFunction = () => Promise<unknown> | void;
export type ScalarInterval = number | string;
export type StaticInterval = ScalarInterval | Date;
export type IntervalFunction = () => StaticInterval | Promise<StaticInterval>;
export type Interval = ScalarInterval | IntervalFunction;
export type TaskId = string;
export type CronTaskStatus = 'locked' | 'running' | 'idle' | 'failed' | 'scheduled';

export interface CronTaskRecord {
    _id: TaskId;
    status: CronTaskStatus;
    nextRunAt: Date;
    runImmediately: boolean;
    lockedTill: Date | null;
    lastRun: {
        startedAt: Date;
        finishedAt: Date | null;
        error: string | null;
        durationMs?: number;
    } | null;
    isRegistered: boolean; // True if the task is registered in this instance
}

export interface CronTaskQuery {
    filter?: string; // Search by task ID
    limit?: number;
    skip?: number;
    sort?: { field: keyof CronTaskRecord; direction: 1 | -1 };
}

export interface CronPagedResult<T> {
    items: T[];
    total: number;
    limit: number;
    offset: number;
}

type Task = { taskId: TaskId; task: TaskFunction; intervalFunction: IntervalFunction };

type RunLogEntry = {
    startedAt: Date;
    finishedAt: Date | null;
    error: string | null;
};

class TaskDocument implements Document {
    public runImmediately = false;

    public runLog = <RunLogEntry[]>[];

    public lockedTill: Date | null = null;

    constructor(
        public _id: TaskId,
        public runSince: Date,
    ) {}
}

type LockedRun = { task: Task; startedAt: Date };

/** One start of the runner. The database can answer a poll long after the stop, when nobody waits for it any more. */
type Polling = { isGivenUp: boolean };

type EnforcedTask = {
    taskId: TaskId;
    resolve: () => void;
    reject: (reason: Error) => void;
};

const noTaskWaitTime = 5 * 1000;

const state = {
    tasks: new Map<string, Task>(),

    // Runner state. `runner` is created in init() and reused across
    // start/stop cycles. `runnerStarted` tracks whether workers are
    // currently looping. `runnerStopPromise` is non-null while a previous
    // stop is still draining; ensureStarted chains on it so a rapid
    // stop + start sequence waits for the previous teardown before firing
    // a new start - otherwise ConcurrentRunner.start() is a no-op
    // (isRunning still true) and the scheduler would stall with
    // runnerStarted=true but no live workers.
    runner: <ConcurrentRunner | null>null,
    runnerStarted: false,
    polling: <Polling>{ isGivenUp: false },
    runningTasks: new Set<Promise<void>>(),
    runnerStopPromise: <Promise<void> | null>null,
    // A start requested during the drain; a later stopCronTasks() cancels it.
    restartAfterStop: false,

    _collection: <Collection<TaskDocument> | null>null,

    get collection(): Collection<TaskDocument> {
        if (!this._collection) {
            this._collection = getCollection<TaskDocument>('cronTasks');
        }
        return this._collection;
    },

    enforcedTasks: <Array<EnforcedTask>>[],

    ensureIndexPromise: <Promise<unknown> | null>null,

    // Config
    runCronTasks: false,
    cronExpressionParserOptions: <CronExpressionOptions>{},
    cronTaskCaller: <CronTaskCaller | null>null,
    cronTaskFilter: <CronTaskFilter | null>null,
};

const CRON_SOURCE_NAME = '_cron_tasks';

export interface CronTaskCaller {
    <T>(task: () => Promise<T>): Promise<T> | T;
}

export interface CronTaskFilter {
    ({ taskId }: { taskId: TaskId }): boolean;
}

// Removed module-level vars that are now in state or imported
// let taskCaller: CronTaskCaller;
// let taskFilter: CronTaskFilter;
// let onError: OnError;
// let onInfo: OnInfo;

function createIntervalFunctionFromScalar(interval: ScalarInterval): () => Date {
    return createIntervalFunction(interval, { cronOptions: state.cronExpressionParserOptions });
}

// Gap applied when a computed next run is not in the future. Such a date would
// be perpetually due and, together with the post-run speedUp(), busy-loop a
// worker. Only the non-future case is adjusted: a legitimately near occurrence
// (e.g. a per-second CRON finishing late in the second) must not be pushed out,
// which would make it drift.
const minNextRunMs = 200;

/**
 * @param recoverFromInvalid When the interval function throws or returns an
 * unusable value (including an Invalid Date), report it and back off instead of
 * throwing. Used for the RESCHEDULE after a run: a throw there would skip the
 * write that follows, leaving a past `runSince` that re-runs the task on every
 * lock expiry. At registration the default (throw) applies, failing fast.
 */
async function getNextRunDate(intervalFunction: IntervalFunction, { recoverFromInvalid = false } = {}): Promise<Date> {
    const computeNext = async (): Promise<Date> => {
        const maybeDate: StaticInterval = await intervalFunction();
        const next = maybeDate instanceof Date ? maybeDate : createIntervalFunctionFromScalar(maybeDate)();
        // An Invalid Date would pass the non-future clamp below (NaN <= now is
        // false) and bson serializes it as epoch 0 - a perpetually-due hot loop.
        if (Number.isNaN(next.getTime())) {
            throw new Error('The interval function returned an Invalid Date.');
        }
        return next;
    };

    let next: Date;
    if (!recoverFromInvalid) {
        next = await computeNext();
    } else {
        try {
            next = await computeNext();
        } catch (err) {
            onError(err as Error);
            next = new Date(Date.now() + noTaskWaitTime);
        }
    }

    const now = Date.now();
    return next.getTime() <= now ? new Date(now + minNextRunMs) : next;
}

export async function runCronTask(taskId: TaskId): Promise<void> {
    if (new Error().stack?.includes('mongoDashRunTaskNotCyclic')) {
        throw new Error('It is not possible to call runCronTask inside another running task. Use the scheduleCronTaskImmediately() function instead.');
    }

    debug(`runCronTask called for ${taskId}`);
    if (!state.tasks.has(taskId)) {
        throw new Error(`Cannot run unknown task '${taskId}'.`);
    }
    reportNestedCall(taskId);
    return new Promise((resolve, reject) => {
        state.enforcedTasks.push({ taskId, resolve, reject });
        ensureStarted();
    });
}

function ensureIndex() {
    if (!state.ensureIndexPromise) {
        state.ensureIndexPromise = Promise.all([
            state.collection.createIndex({ runSince: 1, _id: 1, lockedTill: 1 }, { name: 'runSinceIndex' }),
            state.collection.createIndex(
                { runImmediately: 1, _id: 1, lockedTill: 1 },
                { name: 'runImmediatelyIndex', partialFilterExpression: { runImmediately: { $eq: true } } },
            ),
        ]).catch((err) => {
            // Do not cache the rejection: a transient failure (e.g. a primary
            // election during a rolling deploy) would otherwise permanently
            // reject and stop the scheduler from ever starting. Clearing the
            // memo lets the next registration retry once the DB recovers.
            state.ensureIndexPromise = null;
            throw err;
        });
    }
    return state.ensureIndexPromise;
}

const lockTime = 5 * 60 * 1000;

function getUnlockedFilter() {
    return { $expr: isLockExpired('lockedTill') };
}

/**
 * Matches only until another run takes the task over: every run puts its log entry first. Older versions sort the
 * entries by their time instead, so with a wrong clock their entry can come second.
 */
function getOwnRunFilter({ task, startedAt }: LockedRun) {
    return { _id: task.taskId, 'runLog.0.startedAt': startedAt, $expr: { $not: [isWrittenByOldVersion('lockedTill')] } };
}

function getTasksToProcessFilter() {
    return {
        $and: [{ _id: { $in: Array.from(state.tasks.keys()).filter((taskId) => state.cronTaskFilter!({ taskId })) } }, getUnlockedFilter()],
    };
}

async function findATaskToRun(enforcedTask: EnforcedTask | null, polling: Polling): Promise<LockedRun | null> {
    let filter: Filter<TaskDocument>;

    if (enforcedTask) {
        filter = { $and: [{ _id: enforcedTask.taskId }, getUnlockedFilter()] };
    } else {
        filter = {
            $and: [{ $or: [{ runSince: { $lte: new Date() } }, { runImmediately: true }] }, getTasksToProcessFilter()],
        };
    }

    debug('finding a task', JSON.stringify(filter, null, 2));

    const startedAt = new Date();
    const result = await state.collection.findOneAndUpdate(
        filter,
        [
            {
                $set: {
                    ...lockExpirationFields('lockedTill', lockTime),
                    runImmediately: false,
                    runLog: {
                        $slice: [{ $concatArrays: [[{ startedAt, finishedAt: null, error: null }], { $ifNull: ['$runLog', []] }] }, 5],
                    },
                },
            },
        ],
        {
            sort: {
                runImmediately: -1, // prefer manual triggering
                runSince: 1, // prefer more delayed tasks
                'runLog.0.finishedAt': 1, // prefer tasks waiting longer
            },
            projection: { _id: true, runImmediately: true },
            includeResultMetadata: true,
        } as CompatibleFindOneAndUpdateOptions,
    );

    // Handle v4/v5+ compatibility
    const document = (result as unknown as CompatibleModifyResult).value;

    if (!document) {
        if (enforcedTask) {
            enforcedTask.reject(new Error('The task document not found or is locked right now.'));
        }
        return null;
    }

    const task = state.tasks.get(document._id);
    if (!task) {
        // An id such as an ObjectId comes back from the database as another object, so its task never runs.
        enforcedTask?.reject(new Error(`The cron task '${document._id}' cannot run, because its id is not a string.`));
        return null;
    }
    const run: LockedRun = { task, startedAt };

    if (polling.isGivenUp || (!enforcedTask && !state.runCronTasks)) {
        // the stopCronTasks has been called during finding a task, rollback the lock
        // we update runImmediately back only if it was truthy before
        const runImmediatelyUpdate = document.runImmediately ? { runImmediately: true } : null;
        await state.collection.updateOne(getOwnRunFilter(run), {
            $set: {
                lockedTill: null,
                ...runImmediatelyUpdate,
            },
            $unset: { [serverFieldOf('lockedTill')]: '' },
            $pop: { runLog: -1 }, // remove last runLog entry (0 index)
        });
        enforcedTask?.reject(new Error(`The cron tasks were stopped before the task '${run.task.taskId}' could start.`));
        return null;
    }

    return run;
}

/** An empty value means "no error" further on, so a rejection with one needs a real error. */
function toFailure(reason: unknown): Error {
    return (reason || new Error('The handler rejected without an error.')) as Error;
}

async function processTask(run: LockedRun, enforcedTask: EnforcedTask | null) {
    const { task } = run;
    const ownerFilter = getOwnRunFilter(run);
    let isLockLost = false;
    const onLockLost = () => {
        if (isLockLost) return;
        isLockLost = true;
        onInfo({
            message: `Cron task '${task.taskId}' lost its lock. Another run may have started, so the result of this one is not stored.`,
            taskId: task.taskId,
            code: CODE_CRON_TASK_LOCK_LOST,
        });
    };
    const stopContinuousLock = createContinuousLock(state.collection, task.taskId, 'lockedTill', lockTime, { ownerFilter, onLockLost });

    let isStarted = false;

    const processTheTask = async () => {
        isStarted = true;
        debug(`processing task ${task.taskId} `);
        let taskError: Error | null = null;
        let nextRunDate: Date;
        let nextRunScheduled = false;

        const start = new Date();
        try {
            // runCronTask() refuses a call with this name in its stack. Every frame between them counts, the stack holds only ten.
            function mongoDashRunTaskNotCyclic(startInfo?: Parameters<typeof onInfo>[0]) {
                return startInfo ? onInfo(startInfo) : task.task();
            }
            mongoDashRunTaskNotCyclic({ message: `Cron task '${task.taskId}' started.`, taskId: task.taskId, code: CODE_CRON_TASK_STARTED });
            await runCronHandler(task.taskId, () => mongoDashRunTaskNotCyclic());
            const duration = Date.now() - start.getTime();
            onInfo({ message: `Cron task '${task.taskId}' finished in ${duration} ms.`, taskId: task.taskId, code: CODE_CRON_TASK_FINISHED, duration });
        } catch (rejection) {
            const err = toFailure(rejection);
            const duration = Date.now() - start.getTime();
            const reason = err instanceof Error ? err.message : `${err} `;
            onInfo({ message: `Cron task '${task.taskId}' failed in ${duration} ms.`, taskId: task.taskId, code: CODE_CRON_TASK_FAILED, reason, duration });
            taskError = err;
        }

        try {
            await stopContinuousLock(); // to avoid possibility of lock after the following document update

            // Reschedule path: never throw here (see getNextRunDate) - the write
            // below must happen or the task re-runs on every lock expiry.
            nextRunDate = await getNextRunDate(task.intervalFunction, { recoverFromInvalid: true });
            debug(`scheduling task ${task.taskId} to run in ${nextRunDate.getTime() - Date.now()} ms`);

            const { matchedCount } = await state.collection.updateOne(ownerFilter, {
                $set: {
                    runSince: nextRunDate,
                    lockedTill: null,
                    'runLog.0.error': taskError ? `${taskError} ` : null,
                    'runLog.0.finishedAt': new Date(),
                },
                $unset: { [serverFieldOf('lockedTill')]: '' },
            });

            nextRunScheduled = matchedCount > 0;
            if (!nextRunScheduled) onLockLost();
        } finally {
            if (enforcedTask) {
                if (taskError) {
                    enforcedTask.reject(taskError);
                } else {
                    enforcedTask.resolve();
                }
            } else if (taskError) {
                onError(taskError);
            }

            // we want to inform about the scheduling after the
            if (nextRunScheduled) {
                onInfo({
                    message: `Cron task '${task.taskId}' scheduled to ${nextRunDate!.toISOString()}.`,
                    taskId: task.taskId,
                    code: CODE_CRON_TASK_SCHEDULED,
                    nextRunDate: new Date(nextRunDate!.toISOString()),
                });
            }
        }
    };

    try {
        await state.cronTaskCaller!(processTheTask);
    } catch (err) {
        // A task that has not started keeps its due time, so it runs again once this lock expires.
        await stopContinuousLock();
        const callerError = toFailure(err);
        onError(callerError);
        if (!isStarted) enforcedTask?.reject(callerError);
    }
}

/** Can never throw. */
async function getWaitTimeByNextTask(): Promise<number> {
    try {
        const nextTask = await state.collection.findOne(getTasksToProcessFilter(), {
            projection: { runSince: 1 },
            sort: { runSince: 1 },
        });

        if (!nextTask) {
            return noTaskWaitTime;
        }

        const timeToNext = nextTask.runSince.getTime() - Date.now();
        return Math.min(Math.max(timeToNext, 0), noTaskWaitTime);
    } catch (error) {
        onError(error as Error);
        return noTaskWaitTime;
    }
}

// --- Scheduler ---------------------------------------------------------
// One ConcurrentRunner-driven loop for all concurrencies. Each worker
// polls the cron collection; `findATaskToRun` uses an atomic
// findOneAndUpdate on `lockedTill` so a task is serialised against itself
// regardless of how many workers are running. speedUp after a successful
// run skips the runner's back-off so a burst of pending tasks drains
// quickly; setNextRunAt on an empty poll defers the next tick to the
// known runSince of the soonest task.

async function runATask(poll: PollContext, polling: Polling): Promise<void> {
    await initPromise;
    const enforcedTask = state.enforcedTasks.shift() || null;
    let run: LockedRun | null = null;

    try {
        run = await findATaskToRun(enforcedTask, polling);
        if (!run) {
            debug('no pending task found');
            return;
        }

        const processing = processTask(run, enforcedTask);
        state.runningTasks.add(processing);
        await processing.finally(() => state.runningTasks.delete(processing));
        // A task just completed - there may be another ready right now, so
        // poll again immediately instead of applying back-off.
        state.runner?.speedUp(CRON_SOURCE_NAME);
    } catch (error) {
        debug(`Catch error ${error}`);
        if (enforcedTask) {
            enforcedTask.reject(error as Error);
        } else if (!(polling.isGivenUp && isClientClosedError(error))) {
            onError(error as Error);
        }
    } finally {
        if (!run && !polling.isGivenUp && state.runner && state.runnerStarted && state.enforcedTasks.length === 0) {
            if (state.runCronTasks) {
                const waitMs = await getWaitTimeByNextTask();
                poll.setNextRunAt(Date.now() + waitMs);
            } else {
                // Once runCronTasks has been turned off and there is no
                // enforced task to run we stop polling entirely. A later
                // runCronTask() / startCronTasks() will re-enter
                // ensureStarted which restarts the runner.
                // The stop promise is tracked here too, so a rapid runCronTask()
                // call that arrives mid-drain chains on it in ensureStarted
                // (see the same race covered by stopCronTasks).
                stopRunner(state.runner);
            }
        }
    }
}

function stopRunner(runner: ConcurrentRunner): void {
    state.runnerStarted = false;
    // ensureStarted chains on this promise if cron is restarted before the teardown completes.
    state.runnerStopPromise = drainRunner(runner, state.polling).catch((err) => onError(err as Error));
}

/** Waits for running tasks without a limit, but for a poll that the database does not answer only for a short time. */
async function drainRunner(runner: ConcurrentRunner, polling: Polling): Promise<void> {
    const stopping = runner.stop();
    do {
        await Promise.allSettled(state.runningTasks);
        await waitForInFlight(stopping);
    } while (state.runningTasks.size > 0);
    polling.isGivenUp = true;
}

function ensureStarted(): void {
    // If a previous stopCronTasks() is still draining the runner, wait
    // for it before (re)starting. Without this the inner start() call
    // would no-op (isRunning still true) and we would end up with
    // runnerStarted=true but no actual workers.
    if (state.runnerStopPromise) {
        state.restartAfterStop = true;
        const pending = state.runnerStopPromise;
        pending
            .then(() => {
                if (state.runnerStopPromise === pending) {
                    state.runnerStopPromise = null;
                }
                if (state.restartAfterStop) {
                    state.restartAfterStop = false;
                    ensureStarted();
                }
            })
            .catch((err) => onError(err as Error));
        return;
    }

    if (!state.runner!.hasSource(CRON_SOURCE_NAME)) {
        state.runner!.registerSource(CRON_SOURCE_NAME, {
            minPollMs: 200,
            maxPollMs: noTaskWaitTime,
            jitterMs: 100,
        });
    }
    if (!state.runnerStarted) {
        debug('STARTING RUNNER');
        state.runnerStarted = true;
        const polling = { isGivenUp: false };
        state.polling = polling;
        state.runner!.start((_sourceName, poll) => runATask(poll, polling));
    } else {
        state.runner!.speedUp(CRON_SOURCE_NAME);
    }
}

/**
 * Stops starting cron tasks. The returned promise resolves when the running ones have finished; it never rejects.
 * Do not await it inside a cron task: the task would wait for itself.
 */
export function stopCronTasks(): Promise<void> {
    debug('STOPPING CRON TASKS');
    state.runCronTasks = false;
    state.restartAfterStop = false;
    if (state.runner && state.runnerStarted) {
        stopRunner(state.runner);
    }
    return state.runnerStopPromise ?? Promise.resolve();
}

export function startCronTasks(): void {
    state.runCronTasks = true;
    if (state.tasks.size) {
        ensureStarted();
    }
}

export async function scheduleCronTaskImmediately(taskId: TaskId): Promise<void> {
    // An object would act as a query operator. Numbers pass: untyped callers may have registered numeric ids.
    if (typeof taskId !== 'string' && typeof taskId !== 'number') {
        throw clientError(400, 'taskId must be a string');
    }
    const { matchedCount } = await state.collection.updateOne({ _id: taskId }, { $set: { runImmediately: true } });
    if (!matchedCount) {
        throw clientError(404, `No task with id "${taskId}" is registered.`);
    }
    if (state.runCronTasks && state.tasks.has(taskId)) {
        ensureStarted();
    }
}

/** Says why a registered task can never work. */
function getRegistrationMistake(taskId: unknown, task: unknown): string | null {
    // Numbers, booleans and null pass: they work for untyped callers. Other ids come back from the database changed.
    if (taskId !== null && !['string', 'number', 'boolean'].includes(typeof taskId)) {
        return `The id of a cron task must be a string, not a value of the type ${typeof taskId}. The task will never run. Version 3.0 refuses such an id.`;
    }
    if (typeof task !== 'function') {
        return `The cron task '${taskId}' must be a function, not a value of the type ${typeof task}. Every run will fail. Version 3.0 refuses such a task.`;
    }
    return null;
}

export async function cronTask(taskId: TaskId, interval: Interval, task: TaskFunction): Promise<void> {
    await initPromise;

    if (state.tasks.has(taskId)) {
        throw new Error(`The taskId '${taskId}' is already used.`);
    }

    const intervalFunction = typeof interval === 'function' ? interval : createIntervalFunctionFromScalar(interval);
    const nextRun = await getNextRunDate(intervalFunction);

    const document = new TaskDocument(taskId, nextRun);
    const { _id, ...documentWithoutId } = document;
    await state.collection.updateOne({ _id: document._id }, { $setOnInsert: documentWithoutId }, { upsert: true });

    state.tasks.set(taskId, {
        taskId,
        task,
        intervalFunction,
    });
    debug(`task ${taskId} has been registered`);
    const mistake = getRegistrationMistake(taskId, task);
    if (mistake) onError(new TypeError(mistake));

    // Start the scheduler before (and independently of) index creation. The
    // per-task `lockedTill` lock makes polling correct without the indexes -
    // they only speed up the query - so a transient index-creation failure
    // must never keep the scheduler from running (see ensureIndex reset).
    if (state.runCronTasks) {
        ensureStarted();
    }

    // Report an index failure rather than rejecting: by this point the task is
    // registered and already being polled, so rejecting would tell the caller
    // registration failed for a task that actually runs - and their retry would
    // then fail with "taskId is already used". The memo reset means the next
    // registration retries the index creation.
    await ensureIndex().catch((err) => onError(err as Error));
}

/**
 * Lists cron tasks with pagination and sorting.
 */
export async function getCronTasksList(query: CronTaskQuery = {}): Promise<CronPagedResult<CronTaskRecord>> {
    const limit = query.limit ?? 50;
    const skip = query.skip ?? 0;

    let sortField = query.sort?.field || 'runSince';
    if (sortField === 'nextRunAt') sortField = 'runSince';
    const sort = { [sortField]: query.sort?.direction ?? 1 } as Record<string, 1 | -1>;

    let localTaskIds = Array.from(state.tasks.keys());

    if (query.filter) {
        const regex = new RegExp(query.filter, 'i');
        localTaskIds = localTaskIds.filter((id) => regex.test(id));
    }

    const filter: Filter<TaskDocument> = {
        _id: { $in: localTaskIds },
    };

    const [docs, total] = await Promise.all([
        state.collection.find(filter).sort(sort).skip(skip).limit(limit).toArray(),
        state.collection.countDocuments(filter),
    ]);

    const items: CronTaskRecord[] = docs.map((doc) => {
        const lastRun = doc.runLog[0] || null;
        let lastRunData = null;

        if (lastRun) {
            lastRunData = {
                startedAt: lastRun.startedAt,
                finishedAt: lastRun.finishedAt,
                error: lastRun.error,
                durationMs: lastRun.finishedAt ? lastRun.finishedAt.getTime() - lastRun.startedAt.getTime() : undefined,
            };
        }

        let status: CronTaskStatus = 'idle';
        if (doc.lockedTill && doc.lockedTill > new Date()) {
            status = 'locked';
            // We can assume 'running' if locked, unless just failed/finished and lock not released yet?
            // Actually 'lockedTill' is set during processing.
            // If we want to distinguish 'running' from just 'locked', it's hard without another field.
            // But 'locked' usually means running or zombie.
            status = 'running';
        } else if (doc.runImmediately) {
            status = 'scheduled';
        } else if (lastRun?.error) {
            // Only if the LATEST run failed and we are not currently running
            status = 'failed';
        }

        return {
            _id: doc._id,
            status,
            nextRunAt: doc.runSince,
            runImmediately: doc.runImmediately,
            lockedTill: doc.lockedTill,
            lastRun: lastRunData,
            isRegistered: state.tasks.has(doc._id),
        };
    });

    return {
        items,
        total,
        limit,
        offset: skip,
    };
}

/**
 * @deprecated Alias for {@link scheduleCronTaskImmediately}. Prefer that name for
 * clarity - it describes exactly what happens (the task is scheduled to run on
 * the next polling tick, not necessarily this very millisecond). This alias will
 * be removed in a future major version.
 */
export async function triggerCronTask(taskId: TaskId): Promise<void> {
    return scheduleCronTaskImmediately(taskId);
}
/**
 * Returns IDs of all registered cron tasks in this instance.
 */
export function getRegisteredCronTaskIds(): string[] {
    return Array.from(state.tasks.keys()).sort();
}
