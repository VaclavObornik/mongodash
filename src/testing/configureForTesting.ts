import { omitUndefined } from '../omitUndefined';
import { _scheduler } from '../reactiveTasks';

export interface ConfigureForTestingOptions {
    /**
     * The `debounce` of all tasks (ms), also of the ones that are registered already.
     * Default: 10ms
     */
    debounce?: number;
    /**
     * The shortest pause between two looks of a worker for tasks (ms). An idle worker waits longer and longer.
     * Default: 10ms
     */
    minPollMs?: number;
    /**
     * The shortest time that the leader collects changes before it plans them (ms).
     * Default: 10ms
     */
    minBatchIntervalMs?: number;
}

/** Makes the waiting times of all reactive tasks short (10 ms), so that tests run fast. Call it before or after the registration of the tasks. */
export function configureForTesting(options: ConfigureForTestingOptions = {}): void {
    const config = {
        debounce: 10,
        minPollMs: 10,
        minBatchIntervalMs: 10,
        ...omitUndefined(options),
    };

    // Update internal scheduler options (affecting polling and batching)
    _scheduler.updateInternalOptions({
        minPollMs: config.minPollMs,
        minBatchIntervalMs: config.minBatchIntervalMs,
    });

    // Override task defaults (affecting debounce)
    _scheduler.overrideDefaults({
        debounce: config.debounce,
    });
}
