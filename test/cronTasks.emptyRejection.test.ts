import { CODE_CRON_TASK_FAILED, CODE_CRON_TASK_FINISHED } from '../src';
import { getNewInstance, Instance, waitUntil } from './testHelpers';

const NO_ERROR_TEXT = 'The handler rejected without an error.';
const distantFuture = () => new Date('2100-01-01');

describe('cronTasks - handlers that reject with something else than an error', () => {
    let instance: Instance;
    let mongodash: Instance['mongodash'];
    let errors: Error[];
    let infos: { code: string; reason?: string }[];

    async function init(options: Parameters<Instance['initInstance']>[0] = {}) {
        await instance.initInstance({ runCronTasks: false, onInfo: (info: any) => infos.push(info), ...options });
    }

    beforeEach(() => {
        errors = [];
        infos = [];
        instance = getNewInstance();
        mongodash = instance.mongodash;
        instance.setOnError((error) => errors.push(error));
    });

    afterEach(() => instance.cleanUpInstance());

    async function runOnceBySchedule(handler: () => Promise<void>) {
        let runs = 0;
        await mongodash.cronTask(
            'task',
            () => (runs ? distantFuture() : new Date()),
            () => {
                runs++;
                return handler();
            },
        );
        await waitUntil(() => errors.length > 0, { intervalMs: 10, message: 'onError is called' });
    }

    async function expectRecordedFailure() {
        const { runLog } = (await mongodash.getCollection<any>('cronTasks').findOne({ _id: 'task' }))!;
        expect(runLog).toEqual([{ startedAt: expect.any(Date), finishedAt: expect.any(Date), error: expect.stringContaining(NO_ERROR_TEXT) }]);
        const { items } = await mongodash.getCronTasksList();
        expect(items).toMatchObject([{ _id: 'task', status: 'failed' }]);
        expect(infos.filter(({ code }) => code === CODE_CRON_TASK_FAILED)).toMatchObject([{ reason: NO_ERROR_TEXT }]);
        expect(infos.filter(({ code }) => code === CODE_CRON_TASK_FINISHED)).toEqual([]);
    }

    describe.each([[undefined], [null], [''], [0], [false]])('rejecting with %p', (value) => {
        it('rejects runCronTask and records the failure', async () => {
            await init();
            await mongodash.cronTask('task', distantFuture, () => Promise.reject(value));

            await expect(mongodash.runCronTask('task')).rejects.toThrow(NO_ERROR_TEXT);

            await expectRecordedFailure();
            expect(errors).toEqual([]);
        });

        it('reports a scheduled run to onError', async () => {
            await init({ runCronTasks: true });
            await runOnceBySchedule(() => Promise.reject(value));

            expect(errors.map((error) => error?.message)).toEqual([NO_ERROR_TEXT]);
            await expectRecordedFailure();
        });
    });

    describe.each([
        ['a text', 'boom', 'boom'],
        ['an object', { code: 5 }, '{ code: 5 }'],
    ])('rejecting with %s', (_name, value, message) => {
        it('rejects runCronTask with the original value', async () => {
            await init();
            await mongodash.cronTask('task', distantFuture, () => Promise.reject(value));

            await expect(mongodash.runCronTask('task')).rejects.toBe(value);
        });

        it('gives onError an error with the original value as its cause', async () => {
            await init({ runCronTasks: true });
            await runOnceBySchedule(() => Promise.reject(value));

            expect(errors).toEqual([expect.any(Error)]);
            expect(errors[0]).toMatchObject({ message, cause: value });
        });
    });

    it('reports a cronTaskCaller that rejects with undefined', async () => {
        await init({ runCronTasks: true, cronTaskCaller: () => Promise.reject(undefined) });
        await mongodash.cronTask(
            'task',
            () => new Date(),
            async () => undefined,
        );

        await waitUntil(() => errors.length > 0, { intervalMs: 10, message: 'onError is called' });

        expect(errors[0]?.message).toBe(NO_ERROR_TEXT);
    });
});
