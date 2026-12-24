import { createSandbox } from 'sinon';
import { CODE_CRON_TASK_SCHEDULED, CODE_CRON_TASK_STARTED } from '../src';
import { createGate, getNewInstance, Instance, wait, waitUntil } from './testHelpers';

const LOCK_RENEWAL_MS = 60 * 1000;
const distantFuture = () => new Date('2100-01-01');

describe('cronTasks - a cronTaskCaller that does not wait for its task', () => {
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

    const init = (cronTaskCaller: (task: () => Promise<unknown>) => unknown, runCronTasks = false, options: Parameters<Instance['initInstance']>[0] = {}) =>
        instance.initInstance({ ...options, runCronTasks, cronTaskCaller: cronTaskCaller as any, onInfo: (info: any) => infoCodes.push(info.code) });
    const register = (interval: () => Date) => mongodash.cronTask('task', interval, async () => void handlerRuns++);
    const renewLocksFaster = () => {
        const setTimeout = globalThis.setTimeout;
        const fasterRenewals = (callback: () => void, ms?: number) => setTimeout(callback, ms === LOCK_RENEWAL_MS ? 10 : ms);
        sandbox.stub(globalThis, 'setTimeout').callsFake(fasterRenewals as typeof setTimeout);
    };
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
        renewLocksFaster();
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

    it('without calling the task: runCronTask rejects, and the lock is not renewed any more', async () => {
        renewLocksFaster();
        await init(async () => undefined);
        await register(distantFuture);

        await expect(mongodash.runCronTask('task')).rejects.toThrow("ended without calling the task 'task'");

        const { lockedTill } = await readTask();
        await wait(100);
        expect((await readTask()).lockedTill).toEqual(lockedTill);
        expect(errors.map((error) => error.message)).toEqual([expect.stringContaining('ended without calling the task')]);
        expect(handlerRuns).toBe(0);
    });

    it('and calls the task later: the result of the task is stored', async () => {
        const later = createGate();
        await init(async (task) => void later.pass().then(task));
        await register(distantFuture);
        await expect(mongodash.runCronTask('task')).rejects.toThrow('ended without calling');

        later.open();

        await waitUntil(async () => (await readTask()).lockedTill === null, { message: 'the late run has ended' });
        expect((await readTask()).runLog).toMatchObject([{ error: null, finishedAt: expect.any(Date) }]);
        expect(handlerRuns).toBe(1);
    });

    it('without returning its promise: it still counts for cronTaskConcurrency and for a stop', async () => {
        await init((task) => void task(), true);
        const gates = [createGate(), createGate()];
        let running = 0;
        for (const [index, gate] of gates.entries()) {
            await mongodash.cronTask(`task-${index}`, distantFuture, async () => {
                running++;
                await gate.pass();
                running--;
            });
            await mongodash.scheduleCronTaskImmediately(`task-${index}`);
        }
        await waitUntil(() => running > 0, { message: 'a task runs' });
        await wait(300);
        expect(running).toBe(1);

        let isStopped = false;
        const stopped = mongodash.stopCronTasks().then(() => (isStopped = true));
        await wait(100);
        expect(isStopped).toBe(false);
        gates.forEach(({ open }) => open());
        await stopped;
        expect(running).toBe(0);
    });

    it('because of a time limit: a task that hangs keeps neither other tasks nor a stop waiting', async () => {
        const rejectSoon = () => new Promise((_resolve, reject) => setTimeout(() => reject(new Error('time limit')), 50));
        await init((task) => Promise.race([task(), rejectSoon()]), true);
        await mongodash.cronTask('hanging', distantFuture, () => new Promise(() => undefined));
        await register(distantFuture);

        await mongodash.scheduleCronTaskImmediately('hanging');
        await waitUntil(() => errors.length > 0, { message: 'the caller has given up' });
        await mongodash.scheduleCronTaskImmediately('task');
        await waitUntil(() => handlerRuns === 1, { message: 'the other task runs' });
        await mongodash.stopCronTasks();

        expect(errors.map((error) => error.message)).toEqual(['time limit']);
    });

    it('reports an outcome that cannot be stored after a time limit', async () => {
        const task = createGate();
        await init(async (run) => {
            void run();
            throw new Error('time limit');
        });
        await mongodash.cronTask('task', distantFuture, task.pass);
        const run = mongodash.runCronTask('task');
        await waitUntil(() => errors.length > 0, { message: 'the caller has given up' });

        const refused = Object.assign(new Error('refused'), { code: 121 });
        sandbox.stub(mongodash.getCollection('cronTasks'), 'updateOne').rejects(refused);
        task.open();
        await run;

        expect(errors.map((error) => error.message)).toEqual(['time limit', 'refused']);
    });
});
