/** Milliseconds that nobody can set back. Fake timers of an application's tests replace `Date` and `performance`, but not this clock. */
export function getRealTime(): number {
    return process.uptime() * 1000;
}
