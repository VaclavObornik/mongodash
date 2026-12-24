import { Filter } from 'mongodb';
import { omitUndefined } from '../omitUndefined';
import { _scheduler, ReactiveTaskRecord } from '../reactiveTasks';
import { narrowToWhitelist } from './narrowToWhitelist';
import { WhitelistRule } from './resolveWhitelistFilter';
import { waitUntil, WaitUntilOptions } from './waitUntil';

/** Keeps the look-ahead a valid date with `timeoutMs: Infinity`. */
const MAX_LOOK_AHEAD_MS = 1e13;

export interface WaitUntilReactiveTasksIdleOptions extends Partial<WaitUntilOptions> {
    /**
     * Waits only for the tasks that these rules select. The workers may be busy with tasks of other tests, but the planner must have
     * planned all its changes. Default: all tasks.
     */
    whitelist?: WhitelistRule[];
    /** How long everything must stay idle (ms). Default: 200. */
    stabilityDurationMs?: number;
}

/**
 * Waits until every change is planned and no task runs or waits for its run, also a task that another one has caused. A task that is due
 * later than the timeout, such as a retry with a long pause, does not count. When a test sets `Date` to the past, planned tasks do not run,
 * and the wait ends with a timeout.
 */
export async function waitUntilReactiveTasksIdle(customOptions: WaitUntilReactiveTasksIdleOptions = {}): Promise<void> {
    const { whitelist, ...waitOptions } = customOptions;
    const options = {
        timeoutMs: 10000,
        pollIntervalMs: 50,
        stabilityDurationMs: 200, // the event of the last write can still be on its way
        ...omitUndefined(waitOptions),
    };
    const lookAheadMs = Math.min(options.timeoutMs + options.stabilityDurationMs + 100, MAX_LOOK_AHEAD_MS);

    await waitUntil(async () => {
        await assertIdle(lookAheadMs, whitelist);
        return true;
    }, options);
}

/** Its error tells the user what the wait was still waiting for. */
async function assertIdle(lookAheadMs: number, whitelist?: WhitelistRule[]): Promise<void> {
    if (_scheduler.taskPlannerInstance?.isEmpty === false) {
        throw new Error('The planner has changes that are not planned yet.');
    }
    // Read at the same moment as the planner, because a run that ends later can still cause a change.
    // With a whitelist, the workers of other tests must not block the wait.
    const busyWorkers = whitelist?.length ? 0 : (_scheduler.concurrentRunnerInstance?.activeWorkers ?? 0);

    const unfinished: Filter<ReactiveTaskRecord> = {
        $or: [
            { status: { $in: ['processing', 'processing_dirty'] } },
            { status: 'pending', nextRunAt: { $lte: new Date(Date.now() + lookAheadMs) } },
            // The planner uses the clock of the server, which is ahead when a test sets the date back. Also matches a missing nextRunAt.
            { status: 'pending', $expr: { $lte: ['$nextRunAt', { $add: ['$$NOW', lookAheadMs] }] } },
        ],
    };
    for (const entry of _scheduler.getRegistry().getAllEntries()) {
        const query = await narrowToWhitelist(unfinished, whitelist, entry);
        const count = query ? await entry.tasksCollection.countDocuments(query) : 0;
        if (count > 0) throw new Error(`Unfinished tasks in '${entry.tasksCollection.collectionName}': ${count}.`);
    }

    if (busyWorkers > 0) {
        throw new Error('A worker runs a task or looks for one.');
    }
}
