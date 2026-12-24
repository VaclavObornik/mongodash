import { Filter } from 'mongodb';
import { inspect } from 'util';
import { ReactiveTaskRecord, ReactiveTaskScheduler, _scheduler } from '../reactiveTasks';
import { narrowToWhitelist } from './narrowToWhitelist';
import { WhitelistRule } from './resolveWhitelistFilter';

export interface AssertNoReactiveTaskErrorsOptions {
    /**
     * Check for errors occurring after this time.
     * Essential to isolate the current test run.
     */
    since: Date;

    /**
     * Optional: Check only tasks related to specific entities.
     * If provided, errors in collections/tasks not matching the whitelist are ignored.
     */
    whitelist?: WhitelistRule[];

    /**
     * Optional: Whitelist specific errors.
     * If a string is provided, exact match is required.
     * If a RegExp is provided, it must match a part of the error message.
     */
    excludeErrors?: (string | RegExp)[];

    /**
     * Optional: ReactiveTaskScheduler instance to use.
     * Essential for isolated testing where multiple schedulers might exist.
     */
    scheduler?: ReactiveTaskScheduler;
}

/**
 * Asserts that no run of a reactive task has failed since the given time.
 *
 * It reads the `executionHistory` of the task records, which contains the last `executionHistoryLimit` runs, and
 * the `lastError` when the history shows no failure. It cannot see an error that a handler throws after `markCompleted()`.
 */
export async function assertNoReactiveTaskErrors(options: AssertNoReactiveTaskErrorsOptions): Promise<void> {
    const { whitelist, excludeErrors = [], scheduler = _scheduler } = options;
    const since = toValidDate(options.since);

    // search() ignores the position that a pattern with the flag "g" keeps between two calls of test().
    const isExcluded = (error: string) => excludeErrors.some((item) => (item instanceof RegExp ? error.search(item) !== -1 : item === error));

    const hasFailed: Filter<ReactiveTaskRecord> = {
        $or: [{ executionHistory: { $elemMatch: { status: 'failed', at: { $gte: since } } } }, { lastError: { $ne: null }, lastFinalizedAt: { $gte: since } }],
    };
    const errorsFound: Array<{ at: Date; text: string }> = [];

    for (const entry of scheduler.getRegistry().getAllEntries()) {
        const query = await narrowToWhitelist(hasFailed, whitelist, entry);
        if (!query) continue;

        for (const record of await entry.tasksCollection.find(query).toArray()) {
            for (const { at, error } of getFailedRuns(record, since)) {
                if (isExcluded(error)) continue;
                errorsFound.push({ at, text: `[${at.toISOString()}] Task '${record.task}' (Doc: ${record.sourceDocId}): ${error}` });
            }
        }
    }

    if (errorsFound.length > 0) {
        errorsFound.sort((a, b) => a.at.getTime() - b.at.getTime());
        throw new Error(`Found ${errorsFound.length} unexpected reactive task errors:\n${errorsFound.map(({ text }) => text).join('\n')}`);
    }
}

function toValidDate(value: Date): Date {
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) {
        throw new Error(`'since' must be a Date, but it is ${inspect(value)}. Pass the time when the test started.`);
    }
    return date;
}

/** Only for a record that matches `hasFailed`: when its history shows no failed run, `lastError` was the match. */
function getFailedRuns({ executionHistory = [], lastError, lastFinalizedAt }: ReactiveTaskRecord, since: Date): Array<{ at: Date; error: string }> {
    const failedRuns = executionHistory.filter(({ status, at }) => status === 'failed' && at >= since);
    const runs = failedRuns.length > 0 ? failedRuns : [{ at: lastFinalizedAt!, error: lastError }];
    return runs.map(({ at, error }) => ({ at, error: error || 'Unknown error' }));
}
