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
     * If provided, the function will only wait for tasks related to these specific entities.
     * The workers may be busy with tasks of other tests, but the planner must have planned all its changes.
     */
    whitelist?: WhitelistRule[];
    /** How long everything must stay idle (ms). Default: 200. */
    stabilityDurationMs?: number;
}

/**
 * Waits until the reactive task system is idle.
 * "Idle" means:
 * 1. No changes are buffered in the Planner.
 * 2. No workers are currently executing tasks (active count is 0).
 * 3. No tasks in the database are in a pending or processing state.
 *
 * This enables robust E2E testing by ensuring that all side effects and cascading tasks have finished.
 *
 * @remarks
 * Pending tasks scheduled far in the future (beyond `timeoutMs + stabilityDurationMs + 100ms`)
 * are treated as "future work" and ignored. This prevents long-running retries (e.g. exponential backoff
 * pushing `nextRunAt` hours ahead) from blocking the idle check forever.
 *
 * A task is due by the clock of the app or of the database. When a test sets `Date` to the past, planned tasks
 * do not run, and the wait ends with a timeout.
 */
export async function waitUntilReactiveTasksIdle(customOptions: WaitUntilReactiveTasksIdleOptions = {}): Promise<void> {
    const { whitelist, ...waitOptions } = customOptions;
    const options = {
        timeoutMs: 10000,
        pollIntervalMs: 50,
        stabilityDurationMs: 200, // Wait for silence to catch "in-flight" events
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
