import { Collection, Document } from 'mongodb';
import { ReactiveTaskOps } from '../../src/reactiveTasks/ReactiveTaskOps';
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

    it.each<[string, Document, Document | null, Document, boolean]>([
        ['another order', { a: 1, b: 1 }, { b: 2, a: 1 }, { a: 1, b: 2 }, false],
        ['another order of nested fields', { 'a.b': 1, 'a.c': 1 }, { a: { c: 2, b: 1 } }, { a: { b: 1, c: 2 } }, false],
        ['another order and a missing field', { a: 1, b: 1, c: 1 }, { b: 2, a: 1 }, { a: 1, b: 2 }, false],
        ['another value', { a: 1, b: 1 }, { b: 2, a: 1 }, { a: 1, b: 3 }, true],
        ['another nested value', { 'a.b': 1, 'a.c': 1 }, { a: { c: 2, b: 1 } }, { a: { b: 1, c: 3 } }, true],
        ['a field that was not watched', { a: 1, b: 1 }, { a: 1 }, { a: 1, b: 2 }, true],
        ['a field that is no longer watched', { a: 1, b: 1 }, { a: 1, b: 2, c: 3 }, { a: 1, b: 2 }, true],
        ['a nested field that is no longer watched', { 'a.b': 1, d: 1 }, { a: { b: 1, c: 2 } }, { a: { b: 1 } }, true],
        ['null instead of a missing field', { a: 1, b: 1 }, { a: 1 }, { a: 1, b: null }, true],
        ['a value instead of nested fields', { 'a.b': 1, d: 1 }, { a: 5 }, {}, true],
        ['another order inside a watched value', { a: 1, b: 1 }, { a: { x: 1, y: 2 }, b: 1 }, { a: { y: 2, x: 1 }, b: 1 }, true],
        ['no run so far', { a: 1, b: 1 }, null, {}, true],
        ['equal values', { a: 1, b: 1 }, { a: 1, b: 2 }, { a: 1, b: 2 }, false],
    ])('plans a finished task again only for a change: %s', async (_, watchProjection, lastObservedValues, fields, isPlannedAgain) => {
        const mongodash = await registerTask(watchProjection);
        await source.insertOne({ _id: 1, ...fields });
        await tasks.insertOne({ task: 'task', sourceDocId: 1, status: 'completed', nextRunAt: null, lastObservedValues });

        await new ReactiveTaskOps(mongodash._scheduler.getRegistry(), () => {}).executePlanningPipeline('items', [1]);

        expect((await tasks.findOne({}))!.status).toBe(isPlannedAgain ? 'pending' : 'completed');
    });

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

        await source.updateMany({}, { $set: { unwatched: 1 } });
        await source.insertOne({ _id: 4, n: 4, a: { b: 1, c: 2 } });
        await waitForRecords(4, { status: 'completed' });

        expect(runs.sort()).toEqual([1, 2, 4]);
    });
});
