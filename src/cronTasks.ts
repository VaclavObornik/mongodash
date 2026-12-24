import { CronExpressionOptions } from 'cron-parser';
import { Collection, Document, Filter, IndexDescription, UpdateFilter } from 'mongodb';
import { callTask } from './callTask';
import { clientError } from './clientError';
import { ConcurrentRunner, PollContext } from './ConcurrentRunner';
import { createClaim } from './createClaim';
import { createContinuousLock } from './createContinuousLock';
import { getOwnCollection } from './getCollection';
import { getRealTime } from './getRealTime';
import { initPromise } from './initPromise';
import { isLockExpired, isWrittenByOldVersion, serverFieldOf } from './lockExpiration';
import { CompatibleFindOneAndUpdateOptions, CompatibleModifyResult, replyWithin } from './mongoCompatibility';
import { isCalledByCronHandler, runCronHandler, runOutsideOfCronHandler } from './nestedCronCalls';
import { onError } from './OnError';
import { onInfo } from './OnInfo';
import { createIntervalFunction, isCronExpression } from './parseInterval';
import { getErrorText, getNamedErrorText } from './reactiveTasks/getErrorText';
import { isClientClosedError } from './reactiveTasks/ReactiveTaskTypes';
import { RepeatedFailures } from './reactiveTasks/RepeatedFailures';
import { waitForInFlight } from './reactiveTasks/waitForInFlight';
import { repeatWrite } from './repeatWrite';
import { TaskFilter } from './taskFilter';
import { toFailure } from './toFailure';
import { refuseUnknownValues } from './unknownValues';

export interface InitOptions {
    /** With `false`, no cron task starts on its own until `startCronTasks()` is called. Default: `true`. */
    runCronTasks: boolean;
    /**
     * How many different cron tasks this instance runs at the same time, from 1 up. Default: 1, so one long task holds up the others.
     * For an instance that should run no cron tasks, use `runCronTasks: false`.
     */
    cronTaskConcurrency: number;
    /**
     * Options of `cron-parser` for all CRON expressions, e.g. `{ tz: 'Europe/Prague' }`.
     * `tz` also counts for `reactiveTaskCleanupInterval` and for the retry policy of the type `cron`.
     */
    cronExpressionParserOptions: CronExpressionOptions;
    /** Wraps every run of a cron task. */
    cronTaskCaller: CronTaskCaller;
    /** Returns `false` for a task that must not run on this instance. `runCronTask()` ignores it. */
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
    state.cronExpressionParserOptions = options.cronExpressionParserOptions;
    state.cronTaskCaller = options.cronTaskCaller;
    state.taskFilter = new TaskFilter('cronTaskFilter', (taskId) => options.cronTaskFilter({ taskId }));
    state.runner = new ConcurrentRunner({ concurrency: options.cronTaskConcurrency }, (error) => onError(error));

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

const debug = (..._args: unknown[]) => {};

export type TaskFunction = () => Promise<unknown> | void;
export type ScalarInterval = number | string;
export type StaticInterval = ScalarInterval | Date;
/**
 * Called at the registration and after every run. When it fails, or gives the same past date again after a successful run, the task does
 * not run: `onError` gets the reason, and the function is called again after 5 seconds, then less often, at most every 5 minutes.
 */
export type IntervalFunction = () => StaticInterval | Promise<StaticInterval>;
export type Interval = ScalarInterval | IntervalFunction;
export type TaskId = string;
export type CronTaskStatus = 'locked' | 'running' | 'idle' | 'failed' | 'scheduled';

export interface CronTaskRun {
    startedAt: Date;
    /** `null` while the task runs, and also when the process ended before the run did. */
    finishedAt: Date | null;
    error: string | null;
    durationMs?: number;
}

export interface CronTaskRecord {
    _id: TaskId;
    status: CronTaskStatus;
    nextRunAt: Date;
    runImmediately: boolean;
    lockedTill: Date | null;
    lastRun: CronTaskRun | null;
    /** At most 5 runs, the newest one first. */
    lastRuns: CronTaskRun[];
    isRegistered: boolean; // True if the task is registered in this instance
}

export interface CronTaskQuery {
    /** A regular expression for the task id. It ignores upper and lower case. */
    filter?: string;
    /** Default: 50. */
    limit?: number;
    skip?: number;
    /** `lastRun` means the start of the last run. Tasks with equal values are sorted by `_id`. */
    sort?: { field: '_id' | 'nextRunAt' | 'lastRun' | 'lockedTill' | 'runImmediately'; direction: 1 | -1 };
}

export interface CronPagedResult<T> {
    items: T[];
    total: number;
    limit: number;
    offset: number;
}

type Task = { taskId: TaskId; task: TaskFunction; intervalFunction: IntervalFunction; intervalFailures: RepeatedFailures };

/** What the next time is counted from. */
type EndedRun = {
    /** The time that the run was planned for, or its start when it was started earlier. */
    dueAt: Date;
    finishedAt: Date;
    hasFailed: boolean;
};

/** A date that was over when the interval function gave it. `since` is the end of the first run after which it came. */
type PastDate = { value: Date; since: Date };

type RunLogEntry = {
    startedAt: Date;
    finishedAt: Date | null;
    error: string | null;
};

class TaskDocument implements Document {
    public runImmediately = false;

    public runLog = <RunLogEntry[]>[];

    public lockedTill: Date | null = null;

    /** The interval function gave no time after this run. While `at` equals `runSince`, only that function is due, not the task. */
    public intervalRetry?: EndedRun & { at: Date };

    /** Only while the last date of the interval function was a past one. Without it, that date is the time that the run was planned for. */
    public pastDate?: PastDate | null;

    constructor(
        public _id: TaskId,
        public runSince: Date,
    ) {}
}

type LockedRun = {
    task: Task;
    polling: Polling;
    startedAt: Date;
    dueAt: Date;
    /** The last run, when this one has to ask only for the next time after it. */
    missingNextTimeOf: EndedRun | null;
    pastDate?: PastDate | null;
};

type NextRun = Pick<TaskDocument, 'runSince' | 'intervalRetry' | 'pastDate'>;

/** One start of the runner. The database can answer a poll long after the stop, when nobody waits for it any more. */
type Polling = { isStopping: boolean };

type EnforcedTask = {
    taskId: TaskId;
    resolve: () => void;
    reject: (reason: Error) => void;
    ignoreRejection: () => void;
};

const noTaskWaitTime = 5 * 1000;

const state = {
    tasks: new Map<string, Task>(),
    idsInRegistration: new Set<TaskId>(),

    runner: <ConcurrentRunner | null>null,
    runnerStarted: false,
    polling: <Polling>{ isStopping: false },
    runningTasks: new Set<Promise<void>>(),
    // Not null while a stop is in progress. A new start waits for it, or more tasks than cronTaskConcurrency would run at once.
    runnerStopPromise: <Promise<void> | null>null,
    // A start requested during the drain; a later stopCronTasks() cancels it.
    restartAfterStop: false,

    _collection: <Collection<TaskDocument> | null>null,

    get collection(): Collection<TaskDocument> {
        if (!this._collection) {
            this._collection = getOwnCollection<TaskDocument>('cronTasks');
        }
        return this._collection;
    },

    enforcedTasks: <Array<EnforcedTask>>[],

    ensureIndexPromise: <Promise<unknown> | null>null,

    // Config
    runCronTasks: false,
    cronExpressionParserOptions: <CronExpressionOptions>{},
    cronTaskCaller: <CronTaskCaller | null>null,
    taskFilter: <TaskFilter | null>null,
};

const CRON_SOURCE_NAME = '_cron_tasks';

/**
 * Must call the task and return its promise. To leave tasks out, use `cronTaskFilter`. When it rejects while the task still runs, for
 * example because of a time limit, the run is given up, and the task can start again within 5 minutes.
 */
export interface CronTaskCaller {
    <T>(task: () => Promise<T>): Promise<T> | T;
}

/**
 * Called in every poll, so it must return true or false at once. When it throws, this instance does not run the task, and `onError` gets
 * a report.
 */
export interface CronTaskFilter {
    ({ taskId }: { taskId: TaskId }): boolean;
}

/** The pause before a run whose time is over already. Without one, a task that is always due would keep a worker busy. */
const minNextRunMs = 200;

function getNextTime(taskId: TaskId, interval: ScalarInterval, lastRun?: EndedRun): Date {
    const getNext = createIntervalFunction(interval, { cronOptions: state.cronExpressionParserOptions, hashSeed: `${taskId}` });
    if (lastRun && isCronExpression(interval)) {
        // When the clocks go back during a run, the time that it was planned for comes again after its end.
        const next = getNext(lastRun.dueAt);
        if (next > lastRun.finishedAt) return next;
    }
    return getNext(lastRun?.finishedAt);
}

async function getNextDate({ taskId, intervalFunction }: Task, lastRun?: EndedRun): Promise<Date> {
    const value: StaticInterval = await intervalFunction();
    const next = value instanceof Date ? value : getNextTime(taskId, value, lastRun);
    // The driver stores an Invalid Date as 1970.
    if (Number.isNaN(next.getTime())) throw new Error('The interval function returned an Invalid Date.');
    return next;
}

async function planFirstRun(task: Task): Promise<NextRun> {
    const date = await getNextDate(task);
    const now = new Date();
    return date > now ? { runSince: date } : { runSince: new Date(now.getTime() + minNextRunMs), pastDate: { value: date, since: now } };
}

const longestPauseMs = 5 * 60 * 1000;

/** The pause doubles with every try, because it is as long as the time that has passed. */
function getNextTryAfter(time: Date): Date {
    const now = Date.now();
    return new Date(now + Math.min(Math.max(now - time.getTime(), noTaskWaitTime), longestPauseMs));
}

/** Never throws, because the outcome of the run has to be stored in any case. */
async function planNextRun({ task, pastDate: lastPastDate }: LockedRun, lastRun: EndedRun): Promise<NextRun> {
    let pastDate: PastDate | undefined;
    try {
        const date = await runCronHandler(() => getNextDate(task, lastRun));
        if (date > new Date()) {
            task.intervalFailures.reset();
            return { runSince: date, ...(lastPastDate && { pastDate: null }) };
        }

        const isSameAgain = date.getTime() === (lastPastDate?.value ?? lastRun.dueAt).getTime();
        pastDate = isSameAgain && lastPastDate ? lastPastDate : { value: date, since: lastRun.finishedAt };
        if (isSameAgain && !lastRun.hasFailed) {
            throw new Error(
                `The interval function of the cron task '${task.taskId}' gave the same date again after a successful run: ${date.toISOString()}. ` +
                    `The task does not run until the function gives a later date.`,
            );
        }
        task.intervalFailures.reset();
        // The same date after a failed run means "try again": many functions read it from a record that only a successful run changes.
        return { runSince: isSameAgain ? getNextTryAfter(pastDate.since) : new Date(Date.now() + minNextRunMs), pastDate };
    } catch (reason) {
        const error = toFailure(reason, 'The interval function');
        if (task.intervalFailures.shouldReport({ message: getErrorText(error) })) onError(error);
        const at = getNextTryAfter(lastRun.finishedAt);
        return { runSince: at, intervalRetry: { ...lastRun, at }, ...(pastDate && { pastDate }) };
    }
}

/**
 * Runs the task as soon as a worker is free and waits for its end. Rejects when the task fails, when it runs already, when
 * `cronTaskCaller` gives the run up, or when `stopCronTasks()` is called before the task has started. A call after the stop works.
 */
export function runCronTask(taskId: TaskId): Promise<void> {
    const call = new Promise<void>((resolve, reject) => {
        if (isCalledByCronHandler()) {
            throw new Error('It is not possible to call runCronTask inside another running task. Use the scheduleCronTaskImmediately() function instead.');
        }

        debug(`runCronTask called for ${taskId}`);
        if (!state.tasks.has(taskId)) {
            throw new Error(`Cannot run unknown task '${taskId}'.`);
        }
        state.enforcedTasks.push({ taskId, resolve, reject, ignoreRejection: () => call.catch(() => undefined) });
        ensureStarted();
    });
    return call;
}

/** During a stop, a call that the app does not wait for must not end the process, because other tasks may still run. */
function rejectBeforeStart({ reject, ignoreRejection }: EnforcedTask, reason: Error, { isStopping }: Polling): void {
    if (isStopping) ignoreRejection();
    reject(reason);
}

function createStoppedError(taskId: TaskId): Error {
    return new Error(`The cron tasks were stopped before the task '${taskId}' could start.`);
}

function ensureIndex() {
    if (!state.ensureIndexPromise) {
        const indexes: IndexDescription[] = [
            { key: { runSince: 1, _id: 1, lockedTill: 1 }, name: 'runSinceIndex' },
            {
                key: { runImmediately: 1, _id: 1, lockedTill: 1 },
                name: 'runImmediatelyIndex',
                partialFilterExpression: { runImmediately: { $eq: true } },
            },
        ];
        state.ensureIndexPromise = state.collection.createIndexes(indexes, replyWithin()).catch((err) => {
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

const MAX_LOGGED_RUNS = 5;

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
        $and: [{ _id: { $in: Array.from(state.tasks.keys()).filter((taskId) => state.taskFilter!.allows(taskId)) } }, getUnlockedFilter()],
    };
}

/** Later, another run may have started. */
function untilLockExpires(): () => boolean {
    const end = Date.now() + lockTime;
    return () => Date.now() < end;
}

/** Leaves a claimed task as if nobody had claimed it. */
async function giveBack(claimFilter: Document): Promise<void> {
    const replaced = `$${serverFieldOf('lockedTill')}.claim`;
    const update = [
        {
            $set: {
                lockedTill: null,
                // A new order can have come meanwhile.
                runImmediately: { $or: ['$runImmediately', `${replaced}.runImmediately`] },
                runSince: `${replaced}.runSince`,
                runLog: { $slice: ['$runLog', 1, MAX_LOGGED_RUNS] },
            },
        },
        { $unset: serverFieldOf('lockedTill') },
    ];
    const filter = { _id: { $in: Array.from(state.tasks.keys()) }, ...claimFilter };
    await repeatWrite(() => state.collection.updateOne(filter, update, replyWithin()), untilLockExpires());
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
    const claim = createClaim('lockedTill', lockTime, { runImmediately: '$runImmediately', runSince: '$runSince' });
    const claiming = state.collection.findOneAndUpdate(
        filter,
        [
            {
                $set: {
                    ...claim.lockFields,
                    runImmediately: false,
                    // An ordered run stays due until its end is stored, or it would get lost with its process.
                    runSince: { $cond: ['$runImmediately', startedAt, '$runSince'] },
                    runLog: {
                        $slice: [{ $concatArrays: [[{ startedAt, finishedAt: null, error: null }], { $ifNull: ['$runLog', []] }] }, MAX_LOGGED_RUNS],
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
            projection: { _id: true, runImmediately: true, runSince: true, intervalRetry: true, pastDate: true },
            includeResultMetadata: true,
            ...claim.options,
        } as CompatibleFindOneAndUpdateOptions,
    );
    const result = await claiming.catch(async (error) => {
        if (enforcedTask) rejectBeforeStart(enforcedTask, error, polling);
        // The claim may have been stored all the same. When this fails too, it has the same reason.
        await giveBack(claim.filter).catch(() => undefined);
        throw error;
    });

    // Handle v4/v5+ compatibility
    const document = (result as unknown as CompatibleModifyResult).value;

    if (!document) {
        if (enforcedTask) {
            rejectBeforeStart(enforcedTask, new Error('The task document not found or is locked right now.'), polling);
        }
        return null;
    }

    const { runImmediately, runSince, intervalRetry, pastDate } = document;
    const isOnlyIntervalDue = !enforcedTask && !runImmediately && intervalRetry?.at.getTime() === runSince.getTime();
    const run: LockedRun = {
        task: state.tasks.get(document._id)!,
        polling,
        startedAt,
        dueAt: runSince < startedAt ? runSince : startedAt,
        missingNextTimeOf: isOnlyIntervalDue ? intervalRetry : null,
        pastDate,
    };

    if (polling.isStopping) {
        await giveBack(claim.filter);
        if (enforcedTask) rejectBeforeStart(enforcedTask, createStoppedError(enforcedTask.taskId), polling);
        return null;
    }

    return run;
}

function reportNextRun(taskId: TaskId, nextRunDate: Date): void {
    onInfo({
        message: `Cron task '${taskId}' scheduled to ${nextRunDate.toISOString()}.`,
        taskId,
        code: CODE_CRON_TASK_SCHEDULED,
        nextRunDate: new Date(nextRunDate),
    });
}

/** Stores the outcome of a run. A stop does not wait until the database is back. */
function finish(run: LockedRun, filter: Filter<TaskDocument>, update: UpdateFilter<TaskDocument>) {
    const isLockLeft = untilLockExpires();
    return repeatWrite(
        () => state.collection.updateOne(filter, update, replyWithin()),
        () => isLockLeft() && !run.polling.isStopping,
    );
}

async function askForNextRun(run: LockedRun, lastRun: EndedRun): Promise<void> {
    const ownerFilter = getOwnRunFilter(run);
    const stopContinuousLock = createContinuousLock(state.collection, run.task.taskId, 'lockedTill', lockTime, { ownerFilter });
    const nextRun = await planNextRun(run, lastRun);
    await stopContinuousLock();
    const { matchedCount } = await finish(run, ownerFilter, {
        $set: { ...nextRun, lockedTill: null },
        $unset: { [serverFieldOf('lockedTill')]: '', ...(!nextRun.intervalRetry && { intervalRetry: '' }) },
        $pop: { runLog: -1 }, // the task did not run
    });
    if (matchedCount > 0 && !nextRun.intervalRetry) reportNextRun(run.task.taskId, nextRun.runSince);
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

    const processTheTask = async () => {
        debug(`processing task ${task.taskId} `);
        let taskError: Error | null = null;
        let nextRunDate: Date | null = null;

        const start = getRealTime();
        const getDurationMs = () => Math.round(getRealTime() - start);
        try {
            onInfo({ message: `Cron task '${task.taskId}' started.`, taskId: task.taskId, code: CODE_CRON_TASK_STARTED });
            await runCronHandler<unknown>(() => task.task());
            const duration = getDurationMs();
            onInfo({ message: `Cron task '${task.taskId}' finished in ${duration} ms.`, taskId: task.taskId, code: CODE_CRON_TASK_FINISHED, duration });
        } catch (rejection) {
            const err = toFailure(rejection);
            const duration = getDurationMs();
            onInfo({
                message: `Cron task '${task.taskId}' failed in ${duration} ms.`,
                taskId: task.taskId,
                code: CODE_CRON_TASK_FAILED,
                reason: getErrorText(err),
                duration,
            });
            taskError = err;
        }

        try {
            const finishedAt = new Date();
            const nextRun = await planNextRun(run, { dueAt: run.dueAt, finishedAt, hasFailed: taskError !== null });
            await stopContinuousLock(); // to avoid possibility of lock after the following document update

            // The write may have been stored although its reply got lost.
            const alreadyFinished = { 'runLog.0.startedAt': run.startedAt, 'runLog.0.finishedAt': finishedAt, lockedTill: null };
            const { matchedCount } = await finish(
                run,
                { _id: task.taskId, $or: [ownerFilter, alreadyFinished] },
                {
                    $set: {
                        ...nextRun,
                        lockedTill: null,
                        'runLog.0.error': taskError ? getNamedErrorText(taskError) : null,
                        'runLog.0.finishedAt': finishedAt,
                    },
                    $unset: { [serverFieldOf('lockedTill')]: '' },
                },
            );

            if (matchedCount === 0) onLockLost();
            else if (!nextRun.intervalRetry) nextRunDate = nextRun.runSince;
        } catch (error) {
            // Reported here, because a caller that has rejected does not wait for the end.
            onError(error as Error);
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

            if (nextRunDate) reportNextRun(task.taskId, nextRunDate);
        }
    };

    try {
        await runCronHandler(() => callTask(state.cronTaskCaller!, () => runOutsideOfCronHandler(processTheTask), task.taskId));
    } catch (err) {
        // A task that has not started keeps its due time, so it runs again once this lock expires.
        await stopContinuousLock();
        const callerError = toFailure(err);
        onError(callerError);
        enforcedTask?.reject(callerError);
        enforcedTask = null; // a later error of the task goes to onError
    }
}

/** After a stop, the app can close the client while a poll still waits for its answer. */
function reportPollFailure(error: unknown, { isStopping }: Polling): void {
    if (isStopping && isClientClosedError(error)) return;
    onError(error as Error);
}

/** Can never throw. */
async function getWaitTimeByNextTask(polling: Polling): Promise<number> {
    try {
        const nextTask = await state.collection.findOne(getTasksToProcessFilter(), {
            projection: { runSince: 1 },
            sort: { runSince: 1 },
            ...replyWithin(),
        });

        if (!nextTask) {
            return noTaskWaitTime;
        }

        const timeToNext = nextTask.runSince.getTime() - Date.now();
        return Math.min(Math.max(timeToNext, 0), noTaskWaitTime);
    } catch (error) {
        reportPollFailure(error, polling);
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
    const enforcedTask = state.enforcedTasks.shift() || null;
    let run: LockedRun | null = null;

    try {
        if (enforcedTask || state.runCronTasks) run = await findATaskToRun(enforcedTask, polling);
        if (!run) {
            debug('no pending task found');
            return;
        }

        const processing = run.missingNextTimeOf ? askForNextRun(run, run.missingNextTimeOf) : processTask(run, enforcedTask);
        state.runningTasks.add(processing);
        await processing.finally(() => state.runningTasks.delete(processing));
        // A task just completed - there may be another ready right now, so
        // poll again immediately instead of applying back-off.
        state.runner?.speedUp(CRON_SOURCE_NAME);
    } catch (error) {
        debug(`Catch error ${error}`);
        if (enforcedTask) {
            rejectBeforeStart(enforcedTask, error as Error, polling);
        } else {
            reportPollFailure(error, polling);
        }
    } finally {
        if (!run && !polling.isStopping && state.runner && state.enforcedTasks.length === 0) {
            if (state.runCronTasks) {
                const waitMs = await getWaitTimeByNextTask(polling);
                poll.setNextRunAt(Date.now() + waitMs);
            } else if (state.runner.activeWorkers === 1) {
                // The next runCronTask() starts the runner again. While another worker is busy, it would have to wait for its end.
                stopRunner(state.runner);
            }
        }
    }
}

function stopRunner(runner: ConcurrentRunner): void {
    state.runnerStarted = false;
    state.polling.isStopping = true;
    // ensureStarted chains on this promise if cron is restarted before the teardown completes.
    state.runnerStopPromise = drainRunner(runner).catch((err) => onError(err as Error));
}

/** Waits for running tasks without a limit, but for a poll that the database does not answer only for a short time. */
async function drainRunner(runner: ConcurrentRunner): Promise<void> {
    const stopping = runner.stop();
    do {
        await Promise.allSettled(state.runningTasks);
        await waitForInFlight(stopping);
    } while (state.runningTasks.size > 0);
}

function ensureStarted(): void {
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
        const polling = { isStopping: false };
        state.polling = polling;
        state.runner!.start((_sourceName, poll) => runATask(poll, polling));
    } else {
        state.runner!.speedUp(CRON_SOURCE_NAME);
    }
}

/**
 * Stops starting cron tasks and rejects every `runCronTask()` that has not started. The returned promise resolves when the
 * running tasks have finished; it never rejects. Inside a cron task it resolves at once, because the task would wait for itself.
 */
export function stopCronTasks(): Promise<void> {
    debug('STOPPING CRON TASKS');
    state.runCronTasks = false;
    state.restartAfterStop = false;
    if (state.runner && state.runnerStarted) {
        stopRunner(state.runner);
    }
    state.enforcedTasks.splice(0).forEach((call) => rejectBeforeStart(call, createStoppedError(call.taskId), state.polling));
    return isCalledByCronHandler() ? Promise.resolve() : (state.runnerStopPromise ?? Promise.resolve());
}

/**
 * Lets the registered tasks run on their own, after `stopCronTasks()` or with `runCronTasks: false`. After a stop, new tasks start only
 * when the running ones have finished.
 */
export function startCronTasks(): void {
    state.runCronTasks = true;
    if (state.tasks.size) {
        ensureStarted();
    }
}

/** Runs a task as soon as possible, on any instance that has registered it, and does not wait for it. */
export async function scheduleCronTaskImmediately(taskId: TaskId): Promise<void> {
    // An object would act as a query operator. Numbers pass: untyped callers may have registered numeric ids.
    if (typeof taskId !== 'string' && typeof taskId !== 'number') {
        throw clientError(400, 'taskId must be a string');
    }
    const { matchedCount } = await state.collection.updateOne({ _id: taskId }, { $set: { runImmediately: true } }, replyWithin());
    if (!matchedCount) {
        throw clientError(404, `No task with id "${taskId}" is registered.`);
    }
    if (state.runCronTasks && state.tasks.has(taskId)) {
        ensureStarted();
    }
}

/** Changes nothing when the task is stored already. */
async function insertTask(task: Task): Promise<void> {
    const firstRun = await planFirstRun(task);
    const { _id, ...documentWithoutId } = new TaskDocument(task.taskId, firstRun.runSince);
    await state.collection.updateOne({ _id }, { $setOnInsert: { ...documentWithoutId, ...firstRun } }, { upsert: true, ...replyWithin() });
}

/**
 * Registers a cron task. `interval`: milliseconds, `'5m 20s'`, `'CRON 0 3 * * *'`, or a function that returns one of them or a `Date`.
 * It counts from the end of a run. When a process dies during a run, the run is repeated, so the task must be safe to run again.
 */
export async function cronTask(taskId: TaskId, interval: Interval, task: TaskFunction): Promise<void> {
    // Numbers and booleans pass: they work for untyped callers. Other ids come back from the database changed.
    if (!['string', 'number', 'boolean'].includes(typeof taskId)) {
        throw new TypeError(`The id of a cron task must be a string, not ${taskId === null ? 'null' : `a value of the type ${typeof taskId}`}.`);
    }
    if (typeof task !== 'function') {
        throw new TypeError(`The cron task '${taskId}' must be a function, not a value of the type ${typeof task}.`);
    }
    await initPromise;
    state.taskFilter!.refusePromise(taskId);

    if (state.tasks.has(taskId) || state.idsInRegistration.has(taskId)) {
        throw new Error(`The taskId '${taskId}' is already used.`);
    }
    state.idsInRegistration.add(taskId);
    try {
        const registeredTask: Task = {
            taskId,
            task,
            intervalFunction: typeof interval === 'function' ? interval : () => interval,
            intervalFailures: new RepeatedFailures(),
        };
        await insertTask(registeredTask);
        state.tasks.set(taskId, registeredTask);
    } finally {
        state.idsInRegistration.delete(taskId);
    }
    debug(`task ${taskId} has been registered`);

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

const sortPaths: Record<NonNullable<CronTaskQuery['sort']>['field'], string> = {
    _id: '_id',
    nextRunAt: 'runSince',
    lastRun: 'runLog.0.startedAt',
    lockedTill: 'lockedTill',
    runImmediately: 'runImmediately',
};

function toCronTaskRun({ startedAt, finishedAt, error }: RunLogEntry): CronTaskRun {
    // The clock can be set back during a run.
    const durationMs = finishedAt ? Math.max(finishedAt.getTime() - startedAt.getTime(), 0) : undefined;
    return { startedAt, finishedAt, error, durationMs };
}

/**
 * Lists cron tasks with pagination and sorting.
 */
export async function getCronTasksList(query: CronTaskQuery = {}): Promise<CronPagedResult<CronTaskRecord>> {
    const limit = query.limit ?? 50;
    const skip = query.skip ?? 0;

    const { field = 'nextRunAt', direction = 1 } = query.sort ?? {};
    refuseUnknownValues('sort field', [field], Object.keys(sortPaths));
    // Pages need a fixed order, also of equal values. An index fits only when both directions are the same.
    const sort = { [sortPaths[field]]: direction, _id: direction };

    let localTaskIds = Array.from(state.tasks.keys());

    if (query.filter) {
        const regex = new RegExp(query.filter, 'i');
        localTaskIds = localTaskIds.filter((id) => regex.test(id));
    }

    const filter: Filter<TaskDocument> = {
        _id: { $in: localTaskIds },
    };

    const [docs, total] = await Promise.all([
        state.collection.find(filter, replyWithin()).sort(sort).skip(skip).limit(limit).toArray(),
        state.collection.countDocuments(filter, replyWithin()),
    ]);

    const items: CronTaskRecord[] = docs.map((doc) => {
        const lastRuns = doc.runLog.map(toCronTaskRun);
        const lastRun = lastRuns[0] ?? null;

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
            lastRun,
            lastRuns,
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
 * Returns IDs of all registered cron tasks in this instance.
 */
export function getRegisteredCronTaskIds(): string[] {
    return Array.from(state.tasks.keys()).sort();
}
