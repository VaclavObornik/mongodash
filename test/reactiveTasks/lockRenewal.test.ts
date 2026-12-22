import { getNewInstance, waitUntil } from '../testHelpers';

describe('Reactive Task - Lock Renewal', () => {
    let instance: ReturnType<typeof getNewInstance>;

    beforeEach(async () => {
        instance = getNewInstance();
        instance.setOnError((err) => {
            console.error('Captured error in test:', err);
            throw err;
        });
        await instance.initInstance({
            globalsCollection: '_mongodash_lock_test',
            visibilityTimeoutMs: 3000, // Renewed every 600ms, but a slow renewal must not let the lock expire
        });
    });

    afterEach(async () => {
        await instance.cleanUpInstance();
    });

    it('should prolong the lock by updating nextRunAt on the task document', async () => {
        let inHandler = false;
        let releaseHandler!: () => void;
        const handlerGate = new Promise<void>((resolve) => (releaseHandler = resolve));

        const collectionName = 'lock_renewal_test';
        await instance.mongodash.reactiveTask({
            task: 'lock_task',
            collection: collectionName,
            debounce: 0,
            handler: async () => {
                inHandler = true;
                await handlerGate;
            },
        });

        const collection = instance.mongodash.getCollection(collectionName);
        await collection.insertOne({ _id: 'doc1' as any });

        await instance.mongodash.startReactiveTasks();

        try {
            await waitUntil(() => inHandler, { message: 'the handler started' });

            const tasksCol = instance.mongodash.getCollection(`${collectionName}_tasks`);
            const claimed = (await tasksCol.findOne({ sourceDocId: 'doc1' }))!;

            const renewed = await waitUntil(() => tasksCol.findOne({ sourceDocId: 'doc1', nextRunAt: { $gt: claimed.nextRunAt } }), {
                timeoutMs: 10000,
                message: 'nextRunAt moved forward',
            });

            // The same claim, so it was a renewal and not another worker taking over an expired lock.
            expect(renewed.startedAt).toEqual(claimed.startedAt);
            expect(renewed.attempts).toBe(1);
        } finally {
            releaseHandler();
        }
    }, 30000);
});
