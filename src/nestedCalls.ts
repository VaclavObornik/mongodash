import { AsyncLocalStorage } from 'async_hooks';

/** Tells whether a function is called by a handler of the app, which would wait for itself if it had to wait for all handlers. */
export function createHandlerScope() {
    // A handler can start code that outlives it, so the store says whether the handler is still running.
    const currentRun = new AsyncLocalStorage<{ isRunning: boolean } | undefined>();

    /** For everything of the app that a run waits for: its handler, its interval function and the task caller. */
    async function runHandler<T>(handler: () => T | Promise<T>): Promise<T> {
        const run = { isRunning: true };
        try {
            return await currentRun.run(run, handler);
        } finally {
            run.isRunning = false;
        }
    }

    /** For the steps of a run between them, because the run does not wait for what `onInfo` and `onError` start. */
    function runOutsideOfHandler<T>(step: () => T): T {
        return currentRun.run(undefined, step);
    }

    function isCalledByHandler(): boolean {
        return currentRun.getStore()?.isRunning ?? false;
    }

    return { runHandler, runOutsideOfHandler, isCalledByHandler };
}
