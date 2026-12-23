import { Collection } from 'mongodb';
import { createSandbox } from 'sinon';
import { getNewInstance, waitUntil } from '../testHelpers';
import { FaultyProxy } from '../testHelpersProxy';

jest.setTimeout(60_000);

const SOURCE = 'boundedStop';
const CONCURRENCY = 3;
const STOP_LIMIT_MS = 10_000;

describe('Reactive Tasks - a stop while the server does not answer', () => {
    const sandbox = createSandbox();
    let instance: ReturnType<typeof getNewInstance>;
    let scheduler: any;
    let proxy: FaultyProxy;
    let source: Collection<any>;
    let tasks: Collection<any>;
    let handled: string[];
    let errors: Error[];
    let handlerBody: () => Promise<void>;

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
            handler: async ({ docId }) => {
                await handlerBody();
                handled.push(String(docId));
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
        await waitUntil(() => handled.includes(id), { timeoutMs: 15000, message: `${id} was handled` });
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

        expect(await measureStop()).toBeLessThan(STOP_LIMIT_MS);

        proxy.resume();
        await instance.mongodash.startReactiveTasks();
        await expectHandles('after');
        const polls = sandbox.spy(tasks, 'findOneAndUpdate');
        await waitUntil(() => polls.callCount > 5);
        expect(scheduler.concurrentRunner.workers).toHaveLength(CONCURRENCY);
        expect(scheduler.concurrentRunner.activeWorkers).toBeLessThanOrEqual(CONCURRENCY);
    });

    it('stays quiet when the client is closed after that', async () => {
        proxy.pause();
        await measureStop();

        proxy.resume();
        await instance.mongodash.getMongoClient().close();

        expect(errors).toEqual([]);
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

        let stopped = false;
        const stopping = instance.mongodash.stopReactiveTasks().then(() => (stopped = true));
        await waitUntil(() => scheduler.worker.isRefusingTasks, { timeoutMs: 15000, message: 'the limit for the database has passed' });
        const limitPassedAgain = Date.now() + 3000;
        await waitUntil(() => stopped || Date.now() > limitPassedAgain);
        expect(stopped).toBe(false);

        finishHandler();
        await stopping;
        expect(handled).toContain('slow');
        expect((await tasks.findOne({ sourceDocId: 'slow' })).status).toBe('completed');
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

        await instance.mongodash.stopReactiveTasks();
        await instance.mongodash.startReactiveTasks();
        lateAnswers.forEach((answer) => answer());

        await waitUntilAllPoll();
        for (let i = 0; i < 20; i++) await source.findOne({});
        expect(answers).toHaveLength(CONCURRENCY);
        sandbox.restore();
        answers.forEach((answer) => answer());
    });

    it('gives back a task that a late poll has claimed', async () => {
        let release!: () => void;
        const released = new Promise<void>((resolve) => (release = resolve));
        const { findOneAndUpdate } = tasks;
        let claimed: any = null;
        sandbox.stub(tasks, 'findOneAndUpdate').callsFake((async (...args: any[]) => {
            const result: any = await (findOneAndUpdate as any).apply(tasks, args);
            if (!claimed && result.value) {
                claimed = result.value;
                await released;
            }
            return result;
        }) as any);
        await source.insertOne({ _id: 'claimed' });
        await waitUntil(() => claimed, { message: 'a poll has claimed the task' });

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
