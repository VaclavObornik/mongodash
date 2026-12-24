import { ObjectId } from 'mongodb';
import { getNewInstance, waitUntil } from '../testHelpers';

describe('Reactive tasks - a task that has moved to another collection', () => {
    let instance: ReturnType<typeof getNewInstance>;
    let errors: Error[];

    beforeEach(async () => {
        errors = [];
        instance = getNewInstance();
        instance.setOnError((error) => errors.push(error));
        await instance.initInstance({ runCronTasks: false, onInfo: () => undefined });
        instance.mongodash._scheduler.updateInternalOptions({ minPollMs: 10, maxPollMs: 50, jitterMs: 1, minBatchIntervalMs: 10, batchIntervalMs: 20 });
    });
    afterEach(() => instance.cleanUpInstance());

    it('does not get its open records of the old collection', async () => {
        const { mongodash } = instance;
        const handled: unknown[] = [];
        await mongodash.reactiveTask({ task: 'moved', collection: 'invoices', debounce: 0, handler: async ({ docId }) => void handled.push(docId) });
        await mongodash.reactiveTask({ task: 'other', collection: 'orders', debounce: 0, handler: async () => undefined });
        const records = mongodash.getCollection('orders_tasks');
        const oldRecord = {
            _id: new ObjectId(),
            task: 'moved',
            sourceDocId: 'order',
            status: 'pending',
            attempts: 0,
            nextRunAt: new Date(0),
            dueAt: new Date(0),
        };
        await records.insertOne(oldRecord);

        await mongodash.startReactiveTasks();
        for (const _id of ['first', 'second']) {
            await mongodash.getCollection<{ _id: string }>('orders').insertOne({ _id });
            await waitUntil(() => records.findOne({ sourceDocId: _id, status: 'completed' }));
        }

        expect(await records.findOne({ task: 'moved' })).toEqual(oldRecord);
        expect(handled).toEqual([]);
        expect(errors).toEqual([]);
    });
});
