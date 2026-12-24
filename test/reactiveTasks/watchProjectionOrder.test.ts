import { Collection, Document } from 'mongodb';
import { compileWatchProjection, orderFields } from '../../src/reactiveTasks/compileWatchProjection';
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

    async function registerTask(watchProjection: Document, { concurrency = 1, keepDatabase = false } = {}) {
        instance = getNewInstance();
        await instance.initInstance({ runCronTasks: false, reactiveTaskConcurrency: concurrency, onInfo: () => {} }, { keepDatabase });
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

        const mongodash = await registerTask({ 'a.c': 1, 'a.b': 1, n: 1 }, { keepDatabase: true });
        await mongodash.startReactiveTasks();
        await waitForRecords(3, { status: 'completed' });
        expect(runs.sort()).toEqual([1, 2]);
    });

    it.each<[string, Document, Document, Document]>([
        ['fields', { b: 1, a: 1 }, { a: 1, b: { y: 1, x: 2 } }, { b: { y: 1, x: 2 }, a: 1 }],
        ['nested fields', { 'a.c': 1, 'a.b.y': 1, 'a.b.x': 1 }, { a: { b: { x: 1, y: 2 }, c: 3 } }, { a: { c: 3, b: { y: 2, x: 1 } } }],
        ['a computed value', { b: { $literal: 1 }, a: 1 }, { a: 1, b: { y: 1, x: 2 } }, { b: { y: 1, x: 2 }, a: 1 }],
        ['missing fields and fields of another config', { b: 1, 'c.d': 1, a: 1 }, { x: 0, a: null }, { a: null, x: 0 }],
        ['a value in the place of nested fields', { 'a.b': 1, c: 1 }, { c: 1, a: [{ b: 1 }] }, { a: [{ b: 1 }], c: 1 }],
    ])('brings stored values with %s into the order of the projection', async (_, projection, stored, expected) => {
        await registerTask({ a: 1 });
        await source.insertOne({ _id: 1, stored });

        const [{ ordered }] = await source.aggregate([{ $project: { ordered: orderFields('$stored', compileWatchProjection(projection)) } }]).toArray();

        expect(JSON.stringify(ordered)).toBe(JSON.stringify(expected));
    });
});
