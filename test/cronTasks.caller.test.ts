import { createSandbox } from 'sinon';
import { CODE_CRON_TASK_SCHEDULED, CODE_CRON_TASK_STARTED } from '../src';
import { getNewInstance, Instance, waitUntil } from './testHelpers';

const LOCK_RENEWAL_MS = 60 * 1000;
const distantFuture = () => new Date('2100-01-01');

describe('cronTasks - a cronTaskCaller that rejects', () => {
    const sandbox = createSandbox();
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

    afterEach(async () => {
        sandbox.restore();
        await instance.cleanUpInstance();
    });

    const init = (cronTaskCaller: (task: () => Promise<unknown>) => unknown, runCronTasks = false) =>
        instance.initInstance({ runCronTasks, cronTaskCaller: cronTaskCaller as any, onInfo: (info: any) => infoCodes.push(info.code) });
    const register = (interval: () => Date) => mongodash.cronTask('task', interval, async () => void handlerRuns++);
    const readTask = async () => (await mongodash.getCollection<any>('cronTasks').findOne({ _id: 'task' }))!;

    it.each([
        ['an error', new Error('caller failed'), 'caller failed'],
        ['undefined', undefined, 'The handler rejected without an error.'],
    ])('before the task starts: runCronTask rejects and the run stays unfinished (%s)', async (_name, reason, message) => {
        await init(() => Promise.reject(reason));
        await register(distantFuture);

        await expect(mongodash.runCronTask('task')).rejects.toThrow(message);

        const { lockedTill, runLog } = await readTask();
        expect(lockedTill.getTime()).toBeGreaterThan(Date.now());
        expect(runLog).toEqual([{ startedAt: expect.any(Date), finishedAt: null, error: null }]);
        expect(errors.map((error) => error.message)).toEqual([message]);
        expect(handlerRuns).toBe(0);
        expect(infoCodes).not.toContain(CODE_CRON_TASK_STARTED);
        expect(infoCodes).not.toContain(CODE_CRON_TASK_SCHEDULED);
    });

    it.each([
        [
            'a due',
            async () => {
                let intervals = 0;
                await register(() => (intervals++ ? distantFuture() : new Date()));
            },
        ],
        [
            'an ordered',
            async () => {
                await register(distantFuture);
                await mongodash.scheduleCronTaskImmediately('task');
            },
        ],
    ])('before %s run starts: the task runs again when the lock expires, not at the next interval', async (_name, startRun) => {
        const setTimeout = globalThis.setTimeout;
        const fasterRenewals = (callback: () => void, ms?: number) => setTimeout(callback, ms === LOCK_RENEWAL_MS ? 10 : ms);
        sandbox.stub(globalThis, 'setTimeout').callsFake(fasterRenewals as typeof setTimeout);
        let calls = 0;
        let startedAt = 0;
        await init(async (task) => {
            if (++calls === 1) throw new Error('caller failed');
            startedAt = Date.now();
            await task();
        }, true);
        await startRun();
        await waitUntil(() => errors.length > 0, { intervalMs: 5, message: 'the caller has failed' });

        const { runSince, lockedTill } = await readTask();
        expect(runSince.getTime()).toBeLessThanOrEqual(Date.now());
        expect(lockedTill.getTime()).toBeGreaterThan(Date.now());
        const shortLock = new Date(Date.now() + 300);
        await mongodash.getCollection<any>('cronTasks').updateOne({ _id: 'task' }, { $set: { lockedTill: shortLock } });
        const wakeScheduler = () => mongodash.startCronTasks();
        await waitUntil(() => (wakeScheduler(), handlerRuns === 1), { intervalMs: 20, message: 'the task runs again' });

        expect(startedAt).toBeGreaterThan(shortLock.getTime());
        expect(errors.map((error) => error.message)).toEqual(['caller failed']);
        await waitUntil(() => infoCodes.includes(CODE_CRON_TASK_SCHEDULED), { intervalMs: 10, message: 'the second run is recorded' });
        expect((await readTask()).runLog).toMatchObject([
            { error: null, finishedAt: expect.any(Date) },
            { error: null, finishedAt: null },
        ]);
        expect((await readTask()).runSince).toEqual(distantFuture());
    });

    it('while the task runs: runCronTask settles with the result of the task', async () => {
        let failTask!: (error: Error) => void;
        await init(async (task) => {
            void task();
            throw new Error('caller failed');
        });
        await mongodash.cronTask('task', distantFuture, () => new Promise<void>((_resolve, reject) => (failTask = reject)));

        const outcome = mongodash.runCronTask('task').catch((error) => error.message);
        await waitUntil(() => errors.length > 0, { intervalMs: 5, message: 'the caller has failed' });
        failTask(new Error('task failed'));

        expect(await outcome).toBe('task failed');
        expect(errors.map((error) => error.message)).toEqual(['caller failed']);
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
