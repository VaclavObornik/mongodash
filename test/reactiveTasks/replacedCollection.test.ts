import { Collection, Db } from 'mongodb';
import { PLANNER_STATE_DOC_ID } from '../../src/reactiveTasks/ReactiveTaskTypes';
import { getNewInstance, waitUntil } from '../testHelpers';
import { createPlanningProbe } from '../testHelpersReactive';

type Price = { _id: number; price: number };

describe('Reactive tasks - a source collection that is replaced at once', () => {
    let instance: ReturnType<typeof getNewInstance>;
    let db: Db;
    let prices: Collection<Price>;
    let staging: Collection<Price>;
    let runs: string[];
    let waitUntilSettled: () => Promise<void>;

    beforeEach(async () => {
        await startApp({ isFirst: true, setUp: () => prices.insertMany([1, 2, 3].map((_id) => ({ _id, price: 10 }))) });
        await waitUntilSettled();
        runs = [];
        await staging.insertMany([
            { _id: 1, price: 10 },
            { _id: 2, price: 20 },
            { _id: 4, price: 20 },
        ]);
    });

    afterEach(() => instance.cleanUpInstance());

    async function startApp({ isFirst = false, lockHeartbeatMs = 100, setUp = async (): Promise<unknown> => undefined } = {}): Promise<void> {
        runs = [];
        instance = getNewInstance();
        await instance.initInstance({ runCronTasks: false, onInfo: () => {} }, { keepDatabase: !isFirst });
        const { mongodash } = instance;
        db = mongodash.getMongoClient().db();
        prices = db.collection('prices');
        staging = db.collection('staging');
        await mongodash.reactiveTask({ task: 'all', collection: 'prices', debounce: 0, watchProjection: { price: 1 }, handler: handler('all') });
        await mongodash.reactiveTask<Price>({ task: 'high', collection: 'prices', debounce: 0, filter: { price: { $gte: 20 } }, handler: handler('high') });
        mongodash._scheduler.updateInternalOptions({ lockHeartbeatMs });
        ({ waitUntilSettled } = await createPlanningProbe(mongodash));
        await setUp();
        await mongodash.startReactiveTasks();
    }

    const handler =
        (task: string) =>
        async ({ docId }: { docId: unknown }) =>
            void runs.push(`${task} ${docId}`);
    const replaceWithOut = () => staging.aggregate([{ $out: 'prices' }]).toArray();
    const replaceWithRename = () => staging.rename('prices', { dropTarget: true });
    const CHANGED = ['all 2', 'all 4', 'high 2', 'high 4'];
    const waitUntilHandled = () => waitUntil(() => runs.length >= CHANGED.length, { timeoutMs: 15000, message: 'the changed documents were handled' });

    it.each([
        ['$out', replaceWithOut],
        ['a rename', replaceWithRename],
    ])('with %s runs the tasks of exactly the new and the changed documents', async (_, replace) => {
        await replace();

        await waitUntilHandled();
        await waitUntilSettled();
        expect(runs.sort()).toEqual(CHANGED);
    });

    it('is noticed for each of two collections that are replaced one right after the other', async () => {
        await instance.cleanUpInstance();
        await startApp({
            setUp: async () => {
                const { _scheduler, reactiveTask } = instance.mongodash;
                await reactiveTask({ task: 'discount', collection: 'discounts', debounce: 0, handler: handler('discount') });
                _scheduler.updateInternalOptions({ minBatchIntervalMs: 1000, batchIntervalMs: 10_000 });
            },
        });

        await replaceWithOut();
        await staging.aggregate([{ $out: 'discounts' }]).toArray();

        const expected = [...CHANGED, 'discount 1', 'discount 2', 'discount 4'].sort();
        await waitUntil(() => runs.length >= expected.length, { timeoutMs: 15000, message: 'the documents of both collections were handled' });
        expect(runs.sort()).toEqual(expected);
    });

    it('is noticed when it happened while no instance was running', async () => {
        await instance.cleanUpInstance();
        await startApp({ isFirst: false, setUp: replaceWithOut });

        await waitUntilHandled();
        await waitUntilSettled();
        expect(runs.sort()).toEqual(CHANGED);
    });

    it('is noticed by the next leader when the first one ends before its scan', async () => {
        await instance.cleanUpInstance();
        await startApp({ lockHeartbeatMs: 60_000 });
        await replaceWithOut();
        await waitUntilSettled();
        expect(runs).toEqual([]);

        await instance.cleanUpInstance();
        await startApp();

        await waitUntilHandled();
        expect(runs.sort()).toEqual(CHANGED);
    });

    it('causes no scan when another collection is renamed, or the source collection gets another name', async () => {
        await instance.cleanUpInstance();
        await startApp({ lockHeartbeatMs: 60_000 });

        await staging.rename('other');
        await db.collection('prices_tasks').rename('oldTasks');
        await prices.rename('oldPrices');
        await waitUntilSettled();

        const state = await db.collection<{ _id: string }>('_mongodash_globals').findOne({ _id: PLANNER_STATE_DOC_ID });
        expect(state).toMatchObject({ reconciliation: { all: true, high: true } });
    });
});
