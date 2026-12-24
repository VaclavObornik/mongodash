/**
 * Runs a task through `cronTaskCaller` or `reactiveTaskCaller`. A caller that rejects ends the run at once: with a time limit in it,
 * nobody may wait for a handler that hangs. One that resolves ends the run together with the last call of the task.
 */
export async function callTask(caller: (task: () => Promise<void>) => unknown, task: () => Promise<void>, taskName: string): Promise<void> {
    let lastCall: Promise<void> | null = null;
    await caller(() => {
        lastCall = task();
        // A caller without `return` would leave a rejection that nobody handles, which ends the process.
        lastCall.catch(() => undefined);
        return lastCall;
    });
    if (!lastCall) {
        throw new Error(`The task caller ended without calling the task '${taskName}'. To leave tasks out, use a task filter.`);
    }
    await lastCall;
}
