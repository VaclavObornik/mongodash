import { getNewInstance, waitUntil } from './testHelpers';

describe('cronExpressionParserOptions.tz', () => {
    let instance: ReturnType<typeof getNewInstance>;

    beforeEach(() => {
        instance = getNewInstance();
    });

    afterEach(() => instance.cleanUpInstance());

    it('is the time zone of cron tasks, of the cleanup and of the retry policy', async () => {
        const { _scheduler, CODE_REACTIVE_TASK_CLEANUP_SCHEDULED, cronTask, getCronTasksList, reactiveTask, startReactiveTasks } = instance.mongodash;
        let nextCleanup: Date | undefined;
        await instance.initInstance({
            runCronTasks: false,
            cronExpressionParserOptions: { tz: 'Asia/Tokyo' },
            reactiveTaskCleanupInterval: 'CRON 0 3 * * *',
            onInfo: ({ code, nextRunDate }: any) => {
                if (code === CODE_REACTIVE_TASK_CLEANUP_SCHEDULED) nextCleanup = nextRunDate;
            },
        });

        await cronTask('nightly', 'CRON 0 3 * * *', async () => undefined);
        await reactiveTask({ task: 'nightly', collection: 'orders', handler: async () => {}, retryPolicy: { type: 'cron', expression: '0 3 * * *' } });
        await startReactiveTasks();

        const [nightly] = (await getCronTasksList()).items;
        const nextRetry = _scheduler.getRegistry().getTask('nightly')!.retryStrategy.calculateNextRetry(1);
        await waitUntil(() => nextCleanup);
        expect(nightly.nextRunAt.getUTCHours()).toBe(18);
        expect([nextRetry, nextCleanup]).toEqual([nightly.nextRunAt, nightly.nextRunAt]);
    });
});
