const YEAR_MS = 365 * 24 * 60 * 60 * 1000;
const SHIFT_MS = 50 * YEAR_MS;

/**
 * A yielded task gets a `nextRunAt` far in the past. So the polling index keeps it apart from the other tasks:
 * instances that cannot run it start behind it, and the others take it first.
 */
export function toYieldedTime(time: Date): Date {
    return new Date(time.getTime() - SHIFT_MS);
}

/** Every yielded task is due before this time, and every other task after it. */
export function getEndOfYieldedTimes(now: Date): Date {
    return new Date(now.getTime() - SHIFT_MS / 2);
}

export function toRealTime(time: Date, now: Date): Date {
    return time < getEndOfYieldedTimes(now) ? new Date(time.getTime() + SHIFT_MS) : time;
}
