import { Collection, MongoClient } from 'mongodb';
import { createSandbox } from 'sinon';
import { getRealTime } from '../../src/getRealTime';
import { getNewInstance, wait, waitUntil } from '../testHelpers';
import { FaultyProxy } from '../testHelpersProxy';
import { interceptWrites } from '../testHelpersReactive';
const { getConnectionString } = require('../../tools/testingDatabase');

jest.setTimeout(60_000);

const SOURCE = 'boundedStop';
const CONCURRENCY = 4;
// The steps share one limit of 2 s. Two waits in a row would take 4 s.
const STOP_LIMIT_MS = 4000;

describe('Reactive Tasks - a stop while the server does not answer', () => {
    const sandbox = createSandbox();
    let instance: ReturnType<typeof getNewInstance>;
    let scheduler: any;
    let proxy: FaultyProxy;
    let source: Collection<any>;
    let tasks: Collection<any>;
    let handled: string[];
    let errors: Error[];
    let handlerBody: (context: any) => Promise<void>;

    beforeEach(async () => {
        proxy = new FaultyProxy();
        instance = getNewInstance();
        handled = [];
        errors = [];
        handlerBody = async () => undefined;
        instance.setOnError((error) => errors.push(error));
        await instance.initInstance({ uri: await proxy.start(), runCronTasks: false, reactiveTaskConcurrency: CONCURRENCY, onInfo: () => undefined });
        scheduler = instance.mongodash._scheduler;
        scheduler.updateInternalOptions({ minPollMs: 10, maxPollMs: 50, jitterMs: 1, minBatchIntervalMs: 10, batchIntervalMs: 20 });
        source = instance.mongodash.getCollection(SOURCE);
        tasks = instance.mongodash.getCollection(`${SOURCE}_tasks`);
        await instance.mongodash.reactiveTask({
            collection: SOURCE,
            task: 'boundedStopTask',
            debounce: 0,
            handler: async (context) => {
                await handlerBody(context);
                handled.push(String(context.docId));
            },
        });
        await instance.mongodash.startReactiveTasks();
        await expectHandles('before');
    });

    afterEach(async () => {
        proxy.resume();
        await instance.cleanUpInstance();
        sandbox.restore();
        proxy.stop();
    });

    async function expectHandles(id: string) {
        await source.insertOne({ _id: id });
        const isOutcomeStored = async () => (await tasks.findOne({ sourceDocId: id }))?.status === 'completed';
        await waitUntil(isOutcomeStored, { timeoutMs: 15000, message: `${id} was handled` });
    }

    async function measureStop(): Promise<number> {
        const begin = Date.now();
        const unfreeze = setTimeout(() => proxy.resume(), 2 * STOP_LIMIT_MS);
        await instance.mongodash.stopReactiveTasks();
        clearTimeout(unfreeze);
        return Date.now() - begin;
    }

    it('ends in a limited time, and the next run has the right number of workers', async () => {
        proxy.pause();
        await waitUntil(() => scheduler.concurrentRunner.activeWorkers === CONCURRENCY, { message: 'every worker is polling' });

        expect(await measureStop()).toBeLessThan(STOP_LIMIT_MS);

        proxy.resume();
        await instance.mongodash.startReactiveTasks();
        await expectHandles('after');
        const polls = sandbox.spy(tasks, 'findOneAndUpdate');
        await waitUntil(() => polls.callCount > 5);
        expect(scheduler.concurrentRunner.workers).toHaveLength(CONCURRENCY);
        expect(scheduler.concurrentRunner.activeWorkers).toBeLessThanOrEqual(CONCURRENCY);
    });

    it('ends in a limited time also when the clock was set back after the last task', async () => {
        const { now } = Date;
        sandbox.stub(Date, 'now').callsFake(() => now() - 60 * 60 * 1000);
        proxy.pause();
        await waitUntil(() => scheduler.concurrentRunner.activeWorkers === CONCURRENCY, { message: 'every worker is polling' });

        expect(await measureStop()).toBeLessThan(STOP_LIMIT_MS);
    });

    it('stays quiet when the client is closed after that', async () => {
        proxy.pause();
        await measureStop();

        proxy.resume();
        await instance.mongodash.getMongoClient().close();

        // For drivers 4 and 5, the closed client is a lost connection.
        expect(errors.filter(({ message }) => !/^connection \d+ to .* closed$/.test(message))).toEqual([]);
    });

    it('still waits for a running handler, however long it runs', async () => {
        let finishHandler!: () => void;
        let started!: () => void;
        const isRunning = new Promise<void>((resolve) => (started = resolve));
        handlerBody = () => {
            started();
            return new Promise<void>((resolve) => (finishHandler = resolve));
        };
        await source.insertOne({ _id: 'slow' });
        await isRunning;
        const waitForTasks = sandbox.spy(scheduler.worker, 'waitForTasks');
        const { StopLimit } = require('../../src/reactiveTasks/waitForInFlight');
        const extendFrom = sandbox.spy(StopLimit.prototype, 'extendFrom');
        const events: string[] = [];

        const stopping = instance.mongodash.stopReactiveTasks().then(() => events.push('stopped'));
        await waitUntil(() => waitForTasks.called, { timeoutMs: 15000, message: 'the limit for the database has passed' });
        events.push('handler ends');
        const handlerEndsAt = getRealTime();
        finishHandler();
        await stopping;

        expect(events).toEqual(['handler ends', 'stopped']);
        expect(extendFrom.lastCall.args[0]).toBeGreaterThanOrEqual(handlerEndsAt);
        expect(extendFrom.lastCall.args[0]).toBeLessThanOrEqual(getRealTime());
        expect(handled).toContain('slow');
        expect((await tasks.findOne({ sourceDocId: 'slow' })).status).toBe('completed');
    });

    describe('while the server needs 4 s for every write of an outcome', () => {
        const WRITE_MS = 4000;
        let slowWrites: number;

        beforeEach(() => {
            slowWrites = 0;
            interceptWrites(tasks, async (write) => {
                slowWrites++;
                await wait(WRITE_MS);
                return write();
            });
        });

        it.each<[string, Record<string, string>]>([
            ['every handler that has ended', { succeeds: 'completed 1', fails: 'pending 1', 'is deferred': 'pending 0' }],
            // On its own: this handler runs until the write ends, which gives the others the time they need.
            ['a handler that completes in a transaction', { 'completes in a transaction': 'completed 1' }],
        ])('stores the outcome of %s', async (_name, outcomes) => {
            const { withTransaction } = instance.mongodash;
            handlerBody = async ({ docId, deferCurrent, markCompleted }) => {
                if (docId === 'fails') throw new Error('handler failed');
                if (docId === 'is deferred') deferCurrent(60 * 60 * 1000);
                if (docId === 'completes in a transaction') await withTransaction((session) => markCompleted({ session }));
            };
            const ids = Object.keys(outcomes);
            await source.insertMany(ids.map((_id) => ({ _id })));
            await waitUntil(() => slowWrites === ids.length, { timeoutMs: 15000, message: 'every outcome is being written' });

            await instance.mongodash.stopReactiveTasks();
            await instance.mongodash.getMongoClient().close();

            const client = await new MongoClient(getConnectionString()).connect();
            const records = await client.db().collection(`${SOURCE}_tasks`).find().toArray();
            await client.close();
            expect(Object.fromEntries(records.map(({ sourceDocId, status, attempts }) => [sourceDocId, `${status} ${attempts}`]))).toEqual({
                before: 'completed 1',
                ...outcomes,
            });
            expect(errors.filter(({ message }) => message !== 'handler failed')).toEqual([]);
        });

        it('waits for the outcome, but not for a poll that hangs next to it', async () => {
            const { findOneAndUpdate } = tasks;
            let hangingPolls = 0;
            sandbox.stub(tasks, 'findOneAndUpdate').callsFake((async (...args: any[]) => {
                const result: any = await (findOneAndUpdate as any).apply(tasks, args);
                if (result.value) return result;
                hangingPolls++;
                return new Promise(() => undefined);
            }) as any);
            await source.insertOne({ _id: 'succeeds' });
            await waitUntil(() => slowWrites === 1 && hangingPolls === CONCURRENCY - 1, { timeoutMs: 15000, message: 'one worker writes, the others poll' });

            expect(await measureStop()).toBeLessThan(WRITE_MS + STOP_LIMIT_MS);

            expect((await tasks.findOne({ sourceDocId: 'succeeds' })).status).toBe('completed');
        });
    });

    it('does not let a worker with a late poll join the next run', async () => {
        const { findOneAndUpdate } = tasks;
        const answers: (() => void)[] = [];
        sandbox.stub(tasks, 'findOneAndUpdate').callsFake((async (...args: any[]) => {
            const result = await (findOneAndUpdate as any).apply(tasks, args);
            await new Promise<void>((resolve) => answers.push(resolve));
            return result;
        }) as any);
        const waitUntilAllPoll = () => waitUntil(() => answers.length === CONCURRENCY, { timeoutMs: 15000, message: 'every worker is polling' });
        await waitUntilAllPoll();
        const lateAnswers = answers.splice(0);
        let hasPreviousRunEnded = false;
        Promise.all(scheduler.concurrentRunner.workers).then(() => (hasPreviousRunEnded = true));

        await instance.mongodash.stopReactiveTasks();
        await instance.mongodash.startReactiveTasks();
        lateAnswers.forEach((answer) => answer());

        await waitUntil(() => hasPreviousRunEnded, { timeoutMs: 15000, message: 'the workers of the previous run ended' });
        await waitUntilAllPoll();
        sandbox.restore();
        answers.forEach((answer) => answer());
    });

    /** The answer to the poll that claims the task arrives only after release(). */
    async function claimTaskWithLatePoll(): Promise<() => void> {
        let release!: () => void;
        const released = new Promise<void>((resolve) => (release = resolve));
        const { findOneAndUpdate } = tasks;
        let isClaimed = false;
        sandbox.stub(tasks, 'findOneAndUpdate').callsFake((async (...args: any[]) => {
            const result: any = await (findOneAndUpdate as any).apply(tasks, args);
            if (!isClaimed && result.value) {
                isClaimed = true;
                await released;
            }
            return result;
        }) as any);
        await source.insertOne({ _id: 'claimed' });
        await waitUntil(() => isClaimed, { message: 'a poll has claimed the task' });
        return release;
    }

    it.each([
        ['is running again on another instance', { startedAt: new Date(), attempts: 2 }],
        ['was completed meanwhile', { status: 'completed', nextRunAt: null }],
    ])('does not give back a task that %s', async (_state, change) => {
        const release = await claimTaskWithLatePoll();
        const [{ repository }] = scheduler.getRegistry().getAllEntries();
        const returnTask = sandbox.spy(repository, 'returnTask');
        await instance.mongodash.stopReactiveTasks();
        await tasks.updateOne({ sourceDocId: 'claimed' }, { $set: change });
        const record = await tasks.findOne({ sourceDocId: 'claimed' });

        release();
        await waitUntil(() => returnTask.called, { message: 'the late poll tried to give the task back' });
        await returnTask.firstCall.returnValue;

        expect(await tasks.findOne({ sourceDocId: 'claimed' })).toEqual(record);
        expect(handled).toEqual(['before']);
    });

    it('gives back a task that a late poll has claimed', async () => {
        const release = await claimTaskWithLatePoll();

        await instance.mongodash.stopReactiveTasks();
        release();

        const record = await waitUntil(() => tasks.findOne({ sourceDocId: 'claimed', status: 'pending' }), { message: 'the task was given back' });
        expect(record).toMatchObject({ attempts: 0 });
        expect(record).not.toHaveProperty('nextRunAtByServer');
        expect(handled).toEqual(['before']);

        await instance.mongodash.startReactiveTasks();
        await waitUntil(() => handled.includes('claimed'), { message: 'the next run handled the task' });
        expect(errors).toEqual([]);
    });
});
