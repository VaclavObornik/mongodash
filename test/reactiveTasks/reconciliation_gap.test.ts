import { MongoClient } from 'mongodb';
import { init } from '../../src/index';
import { ReactiveTaskPlanner } from '../../src/reactiveTasks/ReactiveTaskPlanner';
import { ReactiveTaskRegistry } from '../../src/reactiveTasks/ReactiveTaskRegistry';
import { getConnectionString } from '../../tools/testingDatabase';
import { wait, waitUntil } from '../testHelpers';

describe('ReactiveTaskPlanner - Reconciliation Gap Race Condition', () => {
    let client: MongoClient;
    let dbName: string;

    beforeAll(async () => {
        dbName = `mongodash_test_gap_${Date.now()}`;
        client = new MongoClient(getConnectionString());
        await client.connect();

        await init({
            mongoClient: client,
            globalsCollection: client.db(dbName).collection('_mongodash_globals'),
            collectionFactory: (name) => client.db(dbName).collection(name),
            cronTaskCaller: (task) => task(),
            reactiveTaskCaller: (task) => task(),
        });
    });

    afterAll(async () => {
        if (client) {
            await client.db(dbName).dropDatabase();
            await client.close();
        }
    });

    it('should reconcile ALL documents even when inserted concurrently with startup (No Gap)', async () => {
        const db = client.db(dbName);
        const globalsColl = db.collection('_mongodash_globals');
        const sourceColl = db.collection('gap_source');
        const tasksColl = db.collection('gap_source_tasks');

        const registry = new ReactiveTaskRegistry();
        await registry.addTask({
            task: 'gap_test_task',
            filter: {},
            collection: sourceColl,
            handler: async () => {},
            cleanupPolicy: { deleteWhen: 'never' },
            evolution: {},
        } as any);

        const planner = new ReactiveTaskPlanner(
            globalsColl as any,
            'test-instance',
            registry,
            { onStreamError: () => console.error('Stream Error'), onTaskPlanned: () => {} },
            { batchSize: 100, batchIntervalMs: 50, minBatchIntervalMs: 10, getNextCleanupDate: () => new Date() },
        );

        // Enough to take some time to reconcile.
        const initialCount = 1000;
        const initialDocs = Array.from({ length: initialCount }).map(() => ({ created: new Date(), type: 'initial' }));
        await sourceColl.insertMany(initialDocs);

        const concurrentCount = 500;
        const insertConcurrentDocs = async () => {
            const chunkSize = 50;
            for (let i = 0; i < concurrentCount / chunkSize; i++) {
                const docs = Array.from({ length: chunkSize }).map(() => ({ created: new Date(), type: 'concurrent' }));
                await sourceColl.insertMany(docs);
                await wait(10); // so that the inserts last as long as the scan
            }
        };

        await Promise.all([planner.start(), insertConcurrentDocs()]);

        const totalDocs = initialCount + concurrentCount;
        await waitUntil(async () => (await tasksColl.countDocuments()) >= totalDocs, { timeoutMs: 25000, message: `${totalDocs} tasks planned` });

        await planner.stop();

        expect(await tasksColl.countDocuments()).toEqual(totalDocs);
    }, 60000);
});
