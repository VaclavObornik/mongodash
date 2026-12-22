import { getNewInstance } from '../testHelpers';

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
