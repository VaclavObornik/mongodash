import { Collection, Document } from 'mongodb';
import { getNewInstance, waitUntil } from '../testHelpers';

describe('Reactive tasks - order of the fields in a watchProjection', () => {
    jest.setTimeout(30000);

    let instance: ReturnType<typeof getNewInstance>;
    let source: Collection<Document & { _id: number }>;
    let tasks: Collection;
    let runs: number[];

    beforeEach(() => {
        runs = [];
    });
    afterEach(() => instance.cleanUpInstance());

    async function registerTask(watchProjection: Document, { concurrency = 1, skipClean = false } = {}) {
        instance = getNewInstance();
        await instance.initInstance({ runCronTasks: false, reactiveTaskConcurrency: concurrency, onInfo: () => {} }, skipClean);
        const { mongodash } = instance;
        source = mongodash.getCollection('items') as any;
        tasks = mongodash.getCollection('items_tasks');
        mongodash._scheduler.updateInternalOptions({ minPollMs: 10, maxPollMs: 50, jitterMs: 1, minBatchIntervalMs: 10 });
        await mongodash.reactiveTask({
            task: 'task',
            collection: 'items',
            debounce: 0,
            watchProjection: watchProjection as any,
            handler: async ({ getDocument }) => {
                const { _id } = await getDocument();
                runs.push(_id as any);
            },
        });
        return mongodash;
    }
    const waitForRecords = (count: number, filter: Document) =>
        waitUntil(async () => (await tasks.countDocuments(filter)) === count, { timeoutMs: 15000, message: `${count} records ${JSON.stringify(filter)}` });

    it('runs waiting tasks and does not run finished ones after a deploy that only changes the order', async () => {
        const planner = await registerTask({ n: 1, 'a.b': 1, 'a.c': 1 }, { concurrency: 0 });
        await planner.startReactiveTasks();
        await source.insertMany([1, 2, 3].map((_id) => ({ _id, n: _id, a: { b: 1, c: 2 } })));
        await waitForRecords(3, { status: 'pending' });
        await tasks.updateOne({ sourceDocId: 3 }, { $set: { status: 'completed', nextRunAt: null } });
        await instance.cleanUpInstance();

        const mongodash = await registerTask({ 'a.c': 1, 'a.b': 1, n: 1 }, { skipClean: true });
        await mongodash.startReactiveTasks();
        await waitForRecords(3, { status: 'completed' });
        expect(runs.sort()).toEqual([1, 2]);
    });
});
