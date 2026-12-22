import { CODE_CRON_TASK_SCHEDULED, CODE_CRON_TASK_STARTED } from '../src';
import { getNewInstance, Instance, waitUntil } from './testHelpers';

const distantFuture = () => new Date('2100-01-01');

describe('cronTasks - a cronTaskCaller that rejects', () => {
    let instance: Instance;
    let mongodash: Instance['mongodash'];
    let errors: Error[];
    let infoCodes: string[];
    let handlerRuns: number;

    beforeEach(() => {
        errors = [];
        infoCodes = [];
        handlerRuns = 0;
        instance = getNewInstance();
        mongodash = instance.mongodash;
        instance.setOnError((error) => errors.push(error));
    });

    afterEach(() => instance.cleanUpInstance());

    const init = (cronTaskCaller: (task: () => Promise<unknown>) => unknown, runCronTasks = false) =>
        instance.initInstance({ runCronTasks, cronTaskCaller: cronTaskCaller as any, onInfo: (info: any) => infoCodes.push(info.code) });
    const register = (interval: () => Date) => mongodash.cronTask('task', interval, async () => void handlerRuns++);
    const readTask = async () => (await mongodash.getCollection<any>('cronTasks').findOne({ _id: 'task' }))!;

    it.each([
        ['an error', new Error('caller failed'), 'caller failed'],
        ['undefined', undefined, 'The handler rejected without an error.'],
    ])('before the task starts: runCronTask rejects and the lock is released (%s)', async (_name, reason, message) => {
        await init(() => Promise.reject(reason));
        await register(distantFuture);

        await expect(mongodash.runCronTask('task')).rejects.toThrow(message);

        const { lockedTill, runLog, runSince } = await readTask();
        expect(lockedTill).toBeNull();
        expect(runLog).toEqual([{ startedAt: expect.any(Date), finishedAt: expect.any(Date), error: expect.stringContaining(message) }]);
        expect(runSince).toEqual(distantFuture());
        expect(errors.map((error) => error.message)).toEqual([message]);
        expect(handlerRuns).toBe(0);
        expect(infoCodes).not.toContain(CODE_CRON_TASK_STARTED);
    });

    it('before a scheduled task starts: the next run is scheduled and the error is reported once', async () => {
        let calls = 0;
        await init(async (task) => {
            if (++calls === 1) throw new Error('caller failed');
            await task();
        }, true);
        await register(() => (handlerRuns ? distantFuture() : new Date()));

        await waitUntil(() => handlerRuns === 1, { intervalMs: 10, message: 'the next run' });

        expect(errors.map((error) => error.message)).toEqual(['caller failed']);
        await waitUntil(() => infoCodes.filter((code) => code === CODE_CRON_TASK_SCHEDULED).length === 2, {
            intervalMs: 10,
            message: 'both runs are recorded',
        });
        expect((await readTask()).runLog).toMatchObject([{ error: null }, { error: expect.stringContaining('caller failed') }]);
    });

    it('after the task has ended: the result of the task stays', async () => {
        await init(async (task) => {
            await task();
            throw new Error('caller failed');
        });
        await register(distantFuture);

        await expect(mongodash.runCronTask('task')).resolves.toBeUndefined();

        await waitUntil(() => errors.length > 0, { intervalMs: 10, message: 'onError is called' });
        expect(errors.map((error) => error.message)).toEqual(['caller failed']);
        expect((await readTask()).runLog).toMatchObject([{ error: null }]);
    });
});
