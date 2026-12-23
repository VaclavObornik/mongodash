/** Milliseconds that nobody can set back. Fake timers of an application's tests replace `Date` and `performance`, but not this clock. */
export function getRealTime(): number {
    return process.uptime() * 1000;
}

/** The returned function tells how many milliseconds have passed since this call. */
export function startStopwatch(): () => number {
    const date = Date.now();
    const realTime = getRealTime();
    // Somebody can set the date back, and the other clock stands still while a Linux machine is suspended.
    return () => Math.max(Date.now() - date, getRealTime() - realTime);
}
