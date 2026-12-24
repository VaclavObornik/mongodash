import { Collection } from 'mongodb';
import { CODE_CRON_TASK_LOCK_LOST, CODE_CRON_TASK_SCHEDULED } from '../src';
import { createGate, getNewInstance, Instance, waitUntil } from './testHelpers';
import { FaultyProxy } from './testHelpersProxy';

jest.setTimeout(60_000);

const FINISH = 'runLog.0.error';
const GIVE_BACK = '$pop';

describe('cronTasks - when a request to the database fails', () => {
    let instance: Instance;
    let proxy: FaultyProxy;
    let tasks: Collection<any>;
    let errors: string[];
    let events: string[];
    let runs: number;

    beforeEach(async () => {
        // The instance of an earlier test can still report the end of its connection.
        const [ownErrors, ownEvents] = [[] as string[], [] as string[]];
        [errors, events, runs] = [ownErrors, ownEvents, 0];
        proxy = new FaultyProxy();
        instance = getNewInstance();
        await instance.initInstance({
            uri: await proxy.start(),
            onError: ({ message }) => ownErrors.push(message),
            onInfo: ({ code }) => ownEvents.push(code),
        });
        tasks = instance.mongodash.getCollection('cronTasks');
    });

    afterEach(async () => {
        proxy.cutEvery(null);
        await instance.cleanUpInstance();
        proxy.stop();
    });

    const registerTask = (handler: () => unknown = () => undefined) =>
        instance.mongodash.cronTask('task', '30d', async () => {
            runs++;
            await handler();
        });
    const readTask = () => tasks.findOne({ _id: 'task' });
    /** The driver sends each write twice. */
    const cutTimes = async (command: string, count: number) => {
        proxy.cutEvery(command);
        await waitUntil(() => proxy.cuts >= count, { timeoutMs: 20_000, intervalMs: 1, message: `${count} connections were cut` });
        proxy.cutEvery(null);
    };
    const expectFinishedRun = async () => {
        await waitUntil(async () => (await readTask()).lockedTill === null, { timeoutMs: 20_000, message: 'the outcome is stored' });
        const { runSince, runLog } = await readTask();
        expect(runLog).toEqual([{ startedAt: expect.any(Date), finishedAt: expect.any(Date), error: null }]);
        expect(runSince.getTime()).toBeGreaterThan(Date.now());
        expect(runs).toBe(1);
        expect(events).toContain(CODE_CRON_TASK_SCHEDULED);
        expect(events).not.toContain(CODE_CRON_TASK_LOCK_LOST);
    };

    it.each([2, 6])('stores the outcome of a run after %d lost connections', async (count) => {
        await registerTask();
        const run = instance.mongodash.runCronTask('task');

        await cutTimes(FINISH, count);
        await run;

        await expectFinishedRun();
        expect(errors).toHaveLength(count / 2);
    });

    it('does not report a lost lock when only the reply to the outcome got lost', async () => {
        await registerTask();
        const { updateOne } = tasks;
        tasks.updateOne = async (...args) => {
            const result = await updateOne.apply(tasks, args);
            if (!JSON.stringify(args[1]).includes(FINISH)) return result;
            tasks.updateOne = updateOne;
            throw new Error('connection closed');
        };

        await instance.mongodash.runCronTask('task');

        await expectFinishedRun();
        expect(errors).toEqual(['connection closed']);
    });

    it('does not keep a stop waiting until the database is back', async () => {
        await registerTask();
        const run = instance.mongodash.runCronTask('task');
        proxy.cutEvery(FINISH);
        await waitUntil(() => errors.length > 0, { timeoutMs: 20_000, message: 'the outcome could not be stored' });

        await instance.mongodash.stopCronTasks();
        await run;

        expect((await readTask()).runLog[0].finishedAt).toBeNull();
    });

    it('gives a task back that was claimed during a stop', async () => {
        await registerTask();
        const claim = createGate();
        const { findOneAndUpdate } = tasks;
        tasks.findOneAndUpdate = (async (...args: Parameters<typeof findOneAndUpdate>) => {
            const result = await findOneAndUpdate.apply(tasks, args);
            await claim.pass();
            return result;
        }) as any;
        await instance.mongodash.scheduleCronTaskImmediately('task');
        await claim.reached;

        await instance.mongodash.stopCronTasks();
        claim.open();
        await cutTimes(GIVE_BACK, 2);

        await waitUntil(async () => (await readTask()).lockedTill === null, { timeoutMs: 20_000, message: 'the task is given back' });
        expect(await readTask()).toMatchObject({ runImmediately: true, runLog: [] });
        expect(runs).toBe(0);
    });
});
