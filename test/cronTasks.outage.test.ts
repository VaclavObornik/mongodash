import { Collection } from 'mongodb';
import { createSandbox } from 'sinon';
import { CODE_CRON_TASK_LOCK_LOST, CODE_CRON_TASK_SCHEDULED } from '../src';
import { createGate, getNewInstance, Instance, waitUntil } from './testHelpers';
import { shiftClientClock } from './testHelpersClock';
import { FaultyProxy } from './testHelpersProxy';

jest.setTimeout(60_000);

const LOCK_TIME_MS = 5 * 60 * 1000;
const FINISH = 'runLog.0.error';
const GIVE_BACK = '$lockedTillByServer.claim.runSince';

describe('cronTasks - when a request to the database fails', () => {
    const sandbox = createSandbox();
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
        sandbox.restore();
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

    it.each<[string, () => unknown]>([
        ['when cron is stopped', () => instance.mongodash.stopCronTasks()],
        ['when the time of its lock is over', () => shiftClientClock(sandbox, LOCK_TIME_MS)],
    ])('does not store the outcome any more %s', async (_name, endRepeats) => {
        await registerTask();
        const run = instance.mongodash.runCronTask('task');
        proxy.cutEvery(FINISH);
        await waitUntil(() => errors.length > 0, { timeoutMs: 20_000, message: 'the outcome could not be stored' });

        await endRepeats();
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

    it('gives a task back when the claim was answered so late that the lock could expire before its first renewal', async () => {
        await registerTask();
        const before = await readTask();
        const { findOneAndUpdate } = tasks;
        tasks.findOneAndUpdate = (async (...args: Parameters<typeof findOneAndUpdate>) => {
            const result = await findOneAndUpdate.apply(tasks, args);
            if ((result as any).value !== null) shiftClientClock(sandbox, 0.8 * LOCK_TIME_MS);
            return result;
        }) as any;

        await expect(instance.mongodash.runCronTask('task')).rejects.toThrow('locked right now');

        expect(await readTask()).toEqual(before);
        expect(runs).toBe(0);
    });

    it('waits longer and longer while the server refuses the claim of a due task', async () => {
        await registerTask();
        const claimedAt: number[] = [];
        const { findOneAndUpdate } = tasks;
        tasks.findOneAndUpdate = async () => {
            claimedAt.push(Date.now());
            throw new Error('user writes are blocked');
        };
        await instance.mongodash.scheduleCronTaskImmediately('task');

        await waitUntil(() => claimedAt.length >= 5, { timeoutMs: 10_000, intervalMs: 1, message: 'the claim is repeated' });
        tasks.findOneAndUpdate = findOneAndUpdate;

        expect(claimedAt[4] - claimedAt[0]).toBeGreaterThan(1000);
        await waitUntil(() => runs === 1, { timeoutMs: 10_000, message: 'the task runs' });
        await expectFinishedRun();
    });

    describe('and the claim was stored although it ended with an error', () => {
        const loseNextReplyToClaim = () => {
            const { findOneAndUpdate } = tasks;
            tasks.findOneAndUpdate = (async (...args: Parameters<typeof findOneAndUpdate>) => {
                const result = await findOneAndUpdate.apply(tasks, args);
                if (result === null || (result as any).value === null) return result;
                tasks.findOneAndUpdate = findOneAndUpdate;
                throw Object.assign(new Error('waiting for replication timed out'), { code: 64 });
            }) as any;
        };

        it('lets the next runCronTask() start at once', async () => {
            await registerTask();
            const before = await readTask();
            loseNextReplyToClaim();

            await expect(instance.mongodash.runCronTask('task')).rejects.toThrow('timed out');
            await waitUntil(async () => (await readTask()).lockedTill === null, { message: 'the task is given back' });
            expect(await readTask()).toEqual(before);

            await instance.mongodash.runCronTask('task');
            await expectFinishedRun();
        });

        it.each([
            ['an ordered', () => instance.mongodash.scheduleCronTaskImmediately('task')],
            ['a due', () => tasks.updateOne({ _id: 'task' }, { $set: { runSince: new Date() } })],
        ])('starts %s run again at once', async (_name, makeDue) => {
            await registerTask();
            loseNextReplyToClaim();
            await makeDue();
            instance.mongodash.startCronTasks();

            await waitUntil(() => runs === 1, { timeoutMs: 10_000, message: 'the task runs' });

            await expectFinishedRun();
            expect(errors).toEqual(['waiting for replication timed out']);
        });

        it('keeps an order that comes before the task is given back', async () => {
            await registerTask();
            const { updateOne } = tasks;
            tasks.updateOne = async (...args) => {
                if (!JSON.stringify(args[1]).includes(GIVE_BACK)) return updateOne.apply(tasks, args);
                tasks.updateOne = updateOne;
                await instance.mongodash.scheduleCronTaskImmediately('task');
                return updateOne.apply(tasks, args);
            };
            loseNextReplyToClaim();

            await expect(instance.mongodash.runCronTask('task')).rejects.toThrow('timed out');

            await waitUntil(() => runs === 1, { timeoutMs: 10_000, message: 'the ordered run starts' });
        });
    });

    describe('because a connection was cut without a word', () => {
        const COMPATIBILITY = '../src/mongoCompatibility';
        beforeAll(() => {
            jest.doMock(COMPATIBILITY, () => ({ ...jest.requireActual(COMPATIBILITY), replyWithin: () => ({ socketTimeoutMS: 2000 }) }));
        });
        afterAll(() => {
            jest.dontMock(COMPATIBILITY);
        });

        const isList = (data: Buffer) => data.includes('\x02find\x00') && data.includes('limit');

        it.each<[string, string | ((data: Buffer) => boolean)]>([
            ['the list', isList],
            ['the number of tasks', 'aggregate'],
        ])('lists the tasks when the reply with %s never comes', async (_name, request) => {
            await registerTask();
            const silence = proxy.silenceNext(request);

            const { items, total } = await instance.mongodash.getCronTasksList();

            await silence;
            expect({ ids: items.map(({ _id }) => _id), total }).toEqual({ ids: ['task'], total: 1 });
        });

        const isDueTimeQuery = (data: Buffer) => data.includes('\x02find\x00') && data.includes('sort');

        it.each<[string, string | ((data: Buffer) => boolean)]>([
            ['the claim', 'findAndModify'],
            ['the outcome', FINISH],
            ['the question for the next due time', isDueTimeQuery],
        ])('goes on when the reply to %s never comes', async (_name, request) => {
            await registerTask();
            await waitUntil(async () => (await tasks.indexes()).length === 3, { message: 'the registration has ended' });
            const silence = proxy.silenceNext(request);
            instance.mongodash.startCronTasks();
            await instance.mongodash.scheduleCronTaskImmediately('task');
            await silence;

            await waitUntil(() => runs === 1, { timeoutMs: 20_000, message: 'the task runs' });

            await expectFinishedRun();
            expect(errors).toEqual([]);
        });
    });
});
