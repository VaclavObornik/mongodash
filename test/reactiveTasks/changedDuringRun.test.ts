import { Document } from 'mongodb';
import type { ReactiveTask, ReactiveTaskContext } from '../../src';
import { createGate, getNewInstance, Instance, waitUntil } from '../testHelpers';

jest.setTimeout(30_000);

const HOUR = 60 * 60 * 1000;

describe('Reactive tasks - a document that changes, or a retry, during a run', () => {
    let instance: Instance;
    let runs: { version: number; at: number }[];

    beforeEach(async () => {
        runs = [];
        instance = getNewInstance();
        await instance.initInstance({ runCronTasks: false, monitoring: { enabled: false }, onInfo: () => {} });
        instance.mongodash._scheduler.updateInternalOptions({ minPollMs: 10, maxPollMs: 50, jitterMs: 1, minBatchIntervalMs: 10 });
    });
    afterEach(() => instance.cleanUpInstance());

    const source = () => instance.mongodash.getCollection<Document & { _id: number }>('orders');
    const tasks = () => instance.mongodash.getCollection('orders_tasks');
    const waitForRuns = (count: number) => waitUntil(() => runs.length >= count, { timeoutMs: 10_000, message: `${count} runs` });

    async function start(options: Partial<ReactiveTask<Document>>, endRun: (context: ReactiveTaskContext<Document>) => unknown = () => undefined) {
        await instance.mongodash.reactiveTask({
            task: 'task',
            collection: 'orders',
            debounce: 0,
            ...options,
            handler: async (context) => {
                const { version } = await context.getDocument();
                runs.push({ version, at: Date.now() });
                await endRun(context);
            },
        });
        await instance.mongodash.startReactiveTasks();
        await source().insertOne({ _id: 1, version: 1 });
    }

    const changeDocument = async () => {
        await source().updateOne({ _id: 1 }, { $inc: { version: 1 } });
        await waitUntil(() => tasks().findOne({ status: 'processing_dirty' }), { intervalMs: 10 });
    };

    it('handles the new version at once, although the run has deferred the task for an hour', async () => {
        await start({}, async ({ deferCurrent }) => {
            if (runs.length > 1) return;
            deferCurrent(HOUR);
            await changeDocument();
        });

        await waitForRuns(2);

        expect(runs[1].version).toBe(2);
    });

    it('keeps the lock during a run in which the document changes twice, and then handles only the last version', async () => {
        const gate = createGate();
        await start({ watchProjection: { version: 1 } }, gate.pass);
        await gate.reached;
        const { nextRunAt } = (await tasks().findOne({}))!;

        for (const version of [2, 3]) {
            await source().updateOne({ _id: 1 }, { $set: { version } });
            const record = await waitUntil(() => tasks().findOne({ 'lastObservedValues.version': version }), { intervalMs: 10 });
            expect(record).toMatchObject({ status: 'processing_dirty', nextRunAt });
        }
        gate.open();

        await waitUntil(() => tasks().findOne({ status: 'completed' }), { message: 'the last version was handled' });
        expect(runs.map(({ version }) => version)).toEqual([1, 3]);
    });

    it('runs again right after a run in which somebody retried the task, whatever its debounce', async () => {
        const gate = createGate();
        await start({ debounce: '1h' }, gate.pass);
        await waitUntil(() => tasks().findOne({ status: 'pending' }));
        await instance.mongodash.retryReactiveTasks({ task: 'task' });
        await gate.reached;

        await instance.mongodash.retryReactiveTasks({ task: 'task' });
        gate.open();

        await waitForRuns(2);
    });

    it('starts at most once per debounce when the handler changes its own document and then defers', async () => {
        const debounce = 300;
        await start({ debounce }, async ({ deferCurrent }) => {
            if (runs.length < 4) await changeDocument();
            deferCurrent(HOUR);
        });

        await waitForRuns(4);

        const pauses = runs.slice(1).map(({ at }, index) => at - runs[index].at);
        // Half of it, because the server measures the debounce, and its clock can be behind the one of this process.
        expect(Math.min(...pauses)).toBeGreaterThan(debounce / 2);
    });

    it('does not wait for a production debounce after configureForTesting()', async () => {
        require('../../src/testing').configureForTesting();
        await start({ debounce: '1m' }, () => runs.length === 1 && changeDocument());

        await waitForRuns(2);
    });
});
