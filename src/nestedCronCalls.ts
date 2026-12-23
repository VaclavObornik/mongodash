import { AsyncLocalStorage } from 'async_hooks';
import { onError } from './OnError';

// A handler can start code that outlives it, so the store also says whether the handler is still running.
const currentRun = new AsyncLocalStorage<{ taskId: string; isRunning: boolean }>();
const reportedTaskIds = new Set<string>();

export async function runCronHandler(taskId: string, handler: () => unknown): Promise<void> {
    const run = { taskId, isRunning: true };
    try {
        await currentRun.run(run, handler);
    } finally {
        run.isRunning = false;
    }
}

/** Reports a call of runCronTask() made by a running cron handler, once per task of the handler. */
export function reportNestedCall(calledTaskId: string): void {
    const run = currentRun.getStore();
    if (!run?.isRunning || reportedTaskIds.has(run.taskId)) {
        return;
    }
    reportedTaskIds.add(run.taskId);
    onError(
        new Error(
            `The cron task '${run.taskId}' called runCronTask('${calledTaskId}') while it was running. ` +
                'If it waits for that call and no other worker is free, no cron task runs any more. ' +
                'Use scheduleCronTaskImmediately() instead: version 3.0 rejects such calls.',
        ),
    );
}
