import { noop } from 'lodash';
import { ObjectId } from 'mongodb';
import { getNewInstance, waitUntil } from '../testHelpers';
import { createPlanningProbe } from '../testHelpersReactive';

jest.setTimeout(20_000);

describe('Reactive tasks - names that would share their stored state', () => {
    let instance: ReturnType<typeof getNewInstance>;

    beforeEach(async () => {
        instance = getNewInstance();
        await instance.initInstance({ runCronTasks: false, onInfo: () => {} });
    });
    afterEach(() => instance.cleanUpInstance());

    const register = (task: string, collection: string) => instance.mongodash.reactiveTask({ task, collection, handler: async () => {} });

    const collisions = [
        ['orders.sync', 'orders%2Esync'],
        ['$orders', '%24orders'],
        ['', '%'],
        ['a.b%c', 'a%2Eb%25c'],
    ];

    it.each([...collisions, ...collisions.map(([first, second]) => [second, first])])('refuses the task %j next to %j', async (second, first) => {
        await register(first, 'documents');

        await expect(register(second, 'otherDocuments')).rejects.toThrow(`Task name '${second}' cannot be used together with '${first}'`);

        expect(instance.mongodash._scheduler.getRegistry().getAllTasks()).toHaveLength(1);
        expect(instance.mongodash._scheduler.getRegistry().getAllEntries()).toHaveLength(1);
    });

    it.each([
        ['shop.orders', 'shop%2Eorders'],
        ['shop%2Eorders', 'shop.orders'],
    ])('refuses the collection %j next to %j', async (second, first) => {
        await register('first', first);

        await expect(register('second', second)).rejects.toThrow(`Collection name '${second}' cannot be used together with '${first}'`);

        expect(instance.mongodash._scheduler.getRegistry().getAllTasks()).toHaveLength(1);
        expect(instance.mongodash._scheduler.getRegistry().getAllEntries()).toHaveLength(1);
    });

    it('accepts similar names that are stored separately', async () => {
        for (const name of ['orders', 'orders.sync', 'orders-sync', 'orders%sync', 'orders%25sync', 'orders%.sync']) {
            await register(name, 'documents');
            await register(`${name} of the other collection`, name);
        }
        await register('orders..sync', 'documents');
        await register('Orders.sync', 'documents');
        await register('Orders.sync of the other collection', 'Orders.sync');
        await register('orders%2Esync of the same collection', 'orders.sync');

        expect(instance.mongodash._scheduler.getRegistry().getAllTasks()).toHaveLength(16);
    });
});

describe('Reactive tasks - a task that watches the records of another task', () => {
    let instance: ReturnType<typeof getNewInstance>;
    let mongodash: typeof instance.mongodash;
    let alerts: unknown[];

    beforeEach(async () => {
        alerts = [];
        instance = getNewInstance();
        mongodash = instance.mongodash;
        await instance.initInstance({ runCronTasks: false, onInfo: () => {} });
        mongodash._scheduler.updateInternalOptions({ minPollMs: 10, maxPollMs: 50, jitterMs: 1, minBatchIntervalMs: 10, batchIntervalMs: 20 });
    });
    afterEach(() => instance.cleanUpInstance());

    const registrations = {
        pay: () =>
            mongodash.reactiveTask<{ _id: string }>({
                task: 'pay',
                collection: 'orders',
                debounce: 0,
                retryPolicy: { type: 'fixed', interval: '1ms', maxAttempts: 1 },
                handler: async ({ docId }) => {
                    if (docId === 'bad') throw new Error('refused');
                },
            }),
        alert: () =>
            mongodash.reactiveTask({
                task: 'alert',
                collection: 'orders_tasks',
                debounce: 0,
                filter: { status: 'failed' },
                handler: async ({ getDocument }) => void alerts.push((await getDocument()).sourceDocId),
            }),
    };

    it.each<(keyof typeof registrations)[]>([
        ['pay', 'alert'],
        ['alert', 'pay'],
    ])('works when %s is registered before %s', async (first, second) => {
        instance.setOnError(noop);
        await registrations[first]();
        await registrations[second]();
        const { waitUntilPlanned } = await createPlanningProbe(mongodash);
        const records = mongodash.getCollection('orders_tasks');
        // An older version has planned the alert for the orders.
        const oldRecord = {
            _id: new ObjectId(),
            task: 'alert',
            sourceDocId: 'old',
            status: 'pending',
            attempts: 0,
            nextRunAt: new Date(0),
            dueAt: new Date(0),
        };
        await records.insertOne(oldRecord);
        await mongodash.startReactiveTasks();

        await mongodash.getCollection<{ _id: string; status?: string }>('orders').insertMany([{ _id: 'bad' }, { _id: 'good', status: 'failed' }]);

        await waitUntil(() => alerts.length > 0);
        await waitUntil(() => records.findOne({ sourceDocId: 'good', status: 'completed' }));
        await waitUntilPlanned();
        expect(alerts).toEqual(['bad']);
        expect(await records.findOne({ sourceDocId: 'old' })).toEqual(oldRecord);
    });
});
