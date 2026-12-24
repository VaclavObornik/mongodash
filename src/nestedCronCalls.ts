import { AsyncLocalStorage } from 'async_hooks';

// A handler can start code that outlives it, so the store says whether the handler is still running.
const currentRun = new AsyncLocalStorage<{ isRunning: boolean } | undefined>();

/** For everything of the app that a run of a cron task waits for: its handler, its interval function and `cronTaskCaller`. */
export async function runCronHandler<T>(handler: () => T | Promise<T>): Promise<T> {
    const run = { isRunning: true };
    try {
        return await currentRun.run(run, handler);
    } finally {
        run.isRunning = false;
    }
}

/** For the steps of a run between them, because the run does not wait for what `onInfo` and `onError` start. */
export function runOutsideOfCronHandler<T>(step: () => T): T {
    return currentRun.run(undefined, step);
}

export function isCalledByCronHandler(): boolean {
    return currentRun.getStore()?.isRunning ?? false;
}
