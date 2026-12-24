import { Collection } from 'mongodb';
import { getNewInstance, waitUntil } from '../testHelpers';
import { assertMetricValue } from '../testHelpersReactive';

const NO_ERROR_TEXT = 'The handler rejected without an error.';

describe('Reactive tasks - handlers that reject with something else than an error', () => {
    let instance: ReturnType<typeof getNewInstance>;
    let mongodash: typeof instance.mongodash;
    let tasks: Collection;
    let errors: Error[];
    let failures: { code: string; reason?: string }[];

    beforeEach(async () => {
        errors = [];
        failures = [];
        instance = getNewInstance();
        mongodash = instance.mongodash;
        instance.setOnError((error) => errors.push(error));
    });
    afterEach(() => instance.cleanUpInstance());

    async function start(handler: () => Promise<void>, options: Parameters<typeof instance.initInstance>[0] = {}) {
        await instance.initInstance({
            runCronTasks: false,
            monitoring: { enabled: true },
            onInfo: (info) => {
                if (info.code === mongodash.CODE_REACTIVE_TASK_FAILED) failures.push(info as any);
            },
            ...options,
        });
        mongodash._scheduler.updateInternalOptions({ minPollMs: 10, maxPollMs: 50, jitterMs: 1, minBatchIntervalMs: 10, batchIntervalMs: 20 });
        tasks = mongodash.getCollection('rejecting_tasks');
        await mongodash.reactiveTask({
            task: 'rejecting',
            collection: 'rejecting',
            debounce: 0,
            retryPolicy: { type: 'fixed', interval: '1ms', maxAttempts: 2 },
            handler,
        });
        await mongodash.getCollection<{ _id: string }>('rejecting').insertOne({ _id: 'doc' });
        await mongodash.startReactiveTasks();
    }

    const waitForEnd = () => waitUntil(() => tasks.findOne({ status: { $in: ['completed', 'failed'] } }), { intervalMs: 10 });

    it.each([[undefined], [null], [''], [0], [false]])('retries and then fails the task when the handler rejects with %p', async (value) => {
        let runs = 0;
        await start(() => {
            runs++;
            return Promise.reject(value);
        });

        const record = await waitForEnd();

        expect(runs).toBe(2);
        expect(record).toMatchObject({ status: 'failed', attempts: 2, lastError: NO_ERROR_TEXT, firstErrorAt: expect.any(Date) });
        expect(record.executionHistory.map(({ status, error }: any) => [status, error])).toEqual([
            ['failed', NO_ERROR_TEXT],
            ['failed', NO_ERROR_TEXT],
        ]);
        expect(errors.map((error) => error.message)).toEqual([NO_ERROR_TEXT, NO_ERROR_TEXT]);
        await waitUntil(() => failures.length === 2, { message: 'both failures are reported' });
        expect(failures.map(({ reason }) => reason)).toEqual([NO_ERROR_TEXT, NO_ERROR_TEXT]);
        const metrics = await (await mongodash.getPrometheusMetrics())!.getMetricsAsJSON();
        assertMetricValue(metrics as any, 'reactive_tasks_duration_seconds', { task_name: 'rejecting', status: 'failed', le: '+Inf' }, 2);
    });

    it.each([
        ['a text', 'boom', 'boom'],
        ['an object', { code: 5 }, '{ code: 5 }'],
    ])('gives onError an error with the original value as its cause when the handler rejects with %s', async (_name, value, text) => {
        await start(() => Promise.reject(value));

        expect(await waitForEnd()).toMatchObject({ status: 'failed', lastError: text });

        expect(errors).toEqual([expect.any(Error), expect.any(Error)]);
        expect(errors[0]).toMatchObject({ message: text, cause: value });
    });

    it('fails the task when reactiveTaskCaller rejects with undefined', async () => {
        await start(async () => {}, { reactiveTaskCaller: () => Promise.reject(undefined) });

        expect(await waitForEnd()).toMatchObject({ status: 'failed', attempts: 2, lastError: NO_ERROR_TEXT });
    });
});
