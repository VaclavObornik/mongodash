import { noop } from 'lodash';
import { REACTIVE_TASK_META_DOC_ID } from '../../src/reactiveTasks/ReactiveTaskTypes';
import { createReusableWaitableStub, getNewInstance, Instance, waitUntil } from '../testHelpers';

describe('Reactive Tasks Reconciliation', () => {
    let instance: Instance;

    beforeEach(async () => {
        instance = getNewInstance();
        await instance.initInstance({
            globalsCollection: '_mongodash_globals',
            onError: noop,
            onInfo: noop,
        });
    });

    afterEach(async () => {
        await instance.cleanUpInstance();
    });

    it('should reconcile existing documents on startup', async () => {
        const collection = instance.mongodash.getCollection('recon_startup');

        // 1. Insert documents BEFORE starting the scheduler
        await collection.insertMany([
            { _id: 'doc1', type: 'A' },
            { _id: 'doc2', type: 'B' },
            { _id: 'doc3', type: 'A' },
        ] as any);

        const { stub: handler, waitForNextCall } = createReusableWaitableStub(noop);

        // 2. Register task with filter
        await instance.mongodash.reactiveTask({
            collection,
            task: 'startupTask',
            handler,
            filter: { $eq: ['$type', 'A'] },
            debounce: 0,
        });

        // 3. Start scheduler -> Should trigger reconciliation
        await instance.mongodash.startReactiveTasks();

        // 4. Verify tasks are processed
        // We expect doc1 and doc3 to be processed
        await waitForNextCall(); // Wait for first
        await waitForNextCall(); // Wait for second

        const tasksCollection = instance.mongodash.getCollection('recon_startup_tasks');
        const tasks = await tasksCollection.find().toArray();

        expect(tasks).toHaveLength(2);
        expect(tasks.map((t) => t.sourceDocId).sort()).toEqual(['doc1', 'doc3']);

        // Verify meta document status
        const globalsCollection = instance.mongodash.getCollection('_mongodash_globals');
        const metaDoc = await globalsCollection.findOne({ _id: REACTIVE_TASK_META_DOC_ID } as any);
        expect(metaDoc?.reconciliation?.startupTask).toBe(true);

        await instance.mongodash.stopReactiveTasks();
    }, 10000);

    it('should resume reconciliation from checkpoint', async () => {
        // This tests that we skip documents <= checkpoint.lastId
        const collection = instance.mongodash.getCollection('recon_resume');
        const tasksCollection = instance.mongodash.getCollection('recon_resume_tasks');
        const globalsCollection = instance.mongodash.getCollection('_mongodash_globals');

        const taskName = 'resumeTask';

        // 1. Insert 50 documents (0..49)
        const docs = Array.from({ length: 50 }).map((_, i) => ({ _id: i, status: 'A' }));
        await collection.insertMany(docs as any);

        // 2. Create CHECKPOINT saying we finished up to ID 24 (processed 0..24, so 25 docs)
        // We expect resuming to process 25..49 (25 docs)
        // The stream also delivers what was written at the start time itself, so that must not be the documents.
        await globalsCollection.insertOne({ _id: 'a later write' as any });
        const { operationTime } = await instance.mongodash.getMongoClient().db().command({ hello: 1 });
        await globalsCollection.updateOne(
            { _id: REACTIVE_TASK_META_DOC_ID as any },
            {
                $set: {
                    'streamState.startOperationTime': operationTime,
                    [`tasks.${taskName}`]: { triggerConfig: { filter: {}, watchProjection: {} }, handlerVersion: 1 },
                    [`reconciliationState.${collection.collectionName}`]: {
                        lastId: 24,
                        taskNames: [taskName],
                        updatedAt: new Date(),
                    },
                },
            },
            { upsert: true },
        );

        // 3. Register task
        await instance.mongodash.reactiveTask({
            collection,
            task: taskName,
            handler: async () => noop(),
            debounce: 0,
        });

        // 4. Start scheduler, which reconciles before it resolves
        await instance.mongodash.startReactiveTasks();

        const createdTasks = await tasksCollection.find().toArray();
        expect(createdTasks.length).toBe(25);

        const sourceIds = createdTasks.map((t) => t.sourceDocId).sort((a, b) => (a as number) - (b as number));
        // Should be 25..49
        expect(sourceIds[0]).toBe(25);
        expect(sourceIds[24]).toBe(49);

        // 5. Verify checkpoint cleared
        const metaDoc = await globalsCollection.findOne({ _id: REACTIVE_TASK_META_DOC_ID } as any);
        expect(metaDoc?.reconciliation?.[taskName]).toBe(true);
        expect(metaDoc?.reconciliationState?.[collection.collectionName]).toBeUndefined();

        await instance.mongodash.stopReactiveTasks();
    });

    it('should resume from a checkpoint also over ids of another type', async () => {
        const collection = instance.mongodash.getCollection('recon_id_types');
        const tasksCollection = instance.mongodash.getCollection('recon_id_types_tasks');
        const globalsCollection = instance.mongodash.getCollection('_mongodash_globals');
        const taskName = 'idTypesTask';
        await collection.insertMany([{ _id: 1 }, { _id: 2 }, { _id: 'text' }, { _id: { a: 1 } }] as any);
        await globalsCollection.insertOne({ _id: 'a later write' as any });
        const { operationTime } = await instance.mongodash.getMongoClient().db().command({ hello: 1 });
        await globalsCollection.updateOne(
            { _id: REACTIVE_TASK_META_DOC_ID as any },
            {
                $set: {
                    'streamState.startOperationTime': operationTime,
                    [`tasks.${taskName}`]: { triggerConfig: { filter: {}, watchProjection: {} }, handlerVersion: 1 },
                    [`reconciliationState.${collection.collectionName}`]: { lastId: 1, taskNames: [taskName], updatedAt: new Date() },
                },
            },
            { upsert: true },
        );
        await instance.mongodash.reactiveTask({ collection, task: taskName, handler: async () => noop(), debounce: 0 });

        await instance.mongodash.startReactiveTasks();

        const tasks = await tasksCollection.find().sort({ sourceDocId: 1 }).toArray();
        expect(tasks.map(({ sourceDocId }) => sourceDocId)).toEqual([2, 'text', { a: 1 }]);
    });

    it('should create checkpoints during execution', async () => {
        const collection = instance.mongodash.getCollection('recon_ckpt');
        const tasksCollection = instance.mongodash.getCollection('recon_ckpt_tasks');
        const globalsCollection = instance.mongodash.getCollection('_mongodash_globals');
        const taskName = 'ckptTask';
        const batchSize = 5;
        (instance.mongodash as any)._scheduler.internalOptions.batchSize = batchSize;

        await collection.insertMany(Array.from({ length: 4 * batchSize }).map((_, i) => ({ _id: i })) as any);

        await instance.mongodash.reactiveTask({
            collection,
            task: taskName,
            handler: async () => noop(),
            debounce: 0,
        });

        // Interrupt the reconciliation in the third batch.
        const { ReactiveTaskOps } = require('../../src/reactiveTasks/ReactiveTaskOps');
        const executePlanningPipeline = ReactiveTaskOps.prototype.executePlanningPipeline;
        let batches = 0;
        const planningSpy = jest.spyOn(ReactiveTaskOps.prototype, 'executePlanningPipeline').mockImplementation(async function (this: unknown, ...args) {
            batches += 1;
            if (batches === 3) throw new Error('Simulated planning failure');
            return executePlanningPipeline.apply(this, args);
        });

        try {
            await instance.mongodash.startReactiveTasks();
        } finally {
            planningSpy.mockRestore();
        }

        const metaDoc = await globalsCollection.findOne({ _id: REACTIVE_TASK_META_DOC_ID } as any);
        expect(metaDoc?.reconciliationState?.[collection.collectionName]).toMatchObject({ taskNames: [taskName], lastId: 2 * batchSize - 1 });
        expect(metaDoc?.reconciliation?.[taskName]).toBeUndefined();
        expect(await tasksCollection.countDocuments()).toBe(2 * batchSize);
    });

    it('should restart (ignore checkpoint) if task definitions change', async () => {
        const collection = instance.mongodash.getCollection('recon_restart');
        const tasksCollection = instance.mongodash.getCollection('recon_restart_tasks');
        const globalsCollection = instance.mongodash.getCollection('_mongodash_globals');
        const taskName = 'restartTask';

        // 1. Insert 20 docs
        await collection.insertMany(Array.from({ length: 20 }).map((_, i) => ({ _id: i })) as any);

        // 2. Create INVALID checkpoint (different taskName)
        await globalsCollection.updateOne(
            { _id: REACTIVE_TASK_META_DOC_ID as any },
            {
                $set: {
                    [`reconciliationState.${collection.collectionName}`]: {
                        lastId: 10,
                        taskNames: ['otherTask'], // Mismatch
                        updatedAt: new Date(),
                    },
                },
            },
            { upsert: true },
        );

        // 3. Register task
        await instance.mongodash.reactiveTask({
            collection,
            task: taskName,
            handler: async () => noop(),
            debounce: 0,
        });

        // 4. Start scheduler, which reconciles before it resolves
        await instance.mongodash.startReactiveTasks();

        // 5. Verify ALL docs processed (ignoring lastId: 10)
        const count = await tasksCollection.countDocuments();
        expect(count).toBe(20);

        // 6. Verify checkpoint cleared
        const metaDoc = await globalsCollection.findOne({ _id: REACTIVE_TASK_META_DOC_ID } as any);
        expect(metaDoc?.reconciliationState?.[collection.collectionName]).toBeUndefined();

        await instance.mongodash.stopReactiveTasks();
    });

    it('should trigger reconciliation on Error 280 (History Lost)', async () => {
        const collection = instance.mongodash.getCollection('recon_error280');
        const tasksCollection = instance.mongodash.getCollection('recon_error280_tasks');

        // 1. Start scheduler
        await instance.mongodash.reactiveTask({
            collection,
            task: 'error280Task',
            handler: async () => noop(),
            debounce: 0,
        });
        await instance.mongodash.startReactiveTasks();

        // 2. Insert a document and wait for it to be processed
        await collection.insertOne({ _id: 'doc1' } as any);
        await waitUntil(() => tasksCollection.findOne({ sourceDocId: 'doc1', status: 'completed' }));

        // 3. Simulate Error 280
        const ingestor = (instance.mongodash as any)._scheduler.taskPlanner;
        const error280 = new Error('History Lost') as any;
        error280.code = 280;
        await ingestor.handleStreamError(error280);

        // 4. Verify reconciliation is triggered
        const globalsCollection = instance.mongodash.getCollection('_mongodash_globals');
        const metaDoc = await globalsCollection.findOne({ _id: REACTIVE_TASK_META_DOC_ID } as any);

        expect(metaDoc?.reconciliation?.error280Task).toBe(true);

        await instance.mongodash.stopReactiveTasks();
    });

    it('should delete task when source document is deleted', async () => {
        const collection = instance.mongodash.getCollection('recon_delete');
        const tasksCollection = instance.mongodash.getCollection('recon_delete_tasks');

        // 1. Start scheduler
        await instance.mongodash.reactiveTask({
            collection,
            task: 'deleteTask',
            handler: async () => noop(),
            debounce: 0,
            cleanupPolicy: { keepFor: 0 },
        });
        await instance.mongodash.startReactiveTasks();

        // 2. Insert document and wait for task creation
        const { insertedId } = await collection.insertOne({ _id: 'doc1', type: 'A' } as any);
        await waitUntil(() => tasksCollection.findOne({ sourceDocId: insertedId, status: 'completed' }));

        // 3. Delete document
        await collection.deleteOne({ _id: insertedId });

        // 4. Verify task is deleted
        await waitUntil(async () => !(await tasksCollection.findOne({ sourceDocId: insertedId })), { message: 'the task was deleted' });

        await instance.mongodash.stopReactiveTasks();
    });

    it('should delete orphaned tasks during reconciliation', async () => {
        const collection = instance.mongodash.getCollection('recon_orphan');
        const tasksCollection = instance.mongodash.getCollection('recon_orphan_tasks') as any;

        // 1. Insert document
        const { insertedId } = await collection.insertOne({ _id: 'doc1', type: 'A' } as any);

        // 2. Start scheduler to create task
        await instance.mongodash.reactiveTask({
            collection,
            task: 'orphanTask',
            handler: async () => noop(),
            debounce: 0,
            cleanupPolicy: { keepFor: 0 },
        });
        await instance.mongodash.startReactiveTasks();

        await waitUntil(() => tasksCollection.findOne({ sourceDocId: insertedId, status: 'completed' }));

        // 3. Stop scheduler (to bypass change stream deletion)
        await instance.mongodash.stopReactiveTasks();

        // 4. Delete document directly
        await collection.deleteOne({ _id: insertedId });

        // 5. Restart scheduler -> Should trigger reconciliation and delete orphaned task
        // Clear reconciliation status to force run, and the resume token so that the delete event is not replayed
        const globalsCollection = instance.mongodash.getCollection('_mongodash_globals');
        await globalsCollection.updateOne(
            { _id: REACTIVE_TASK_META_DOC_ID as any },
            { $unset: { 'reconciliation.orphanTask': '', 'streamState.resumeToken': '' } },
        );

        await instance.mongodash.startReactiveTasks();

        // 6. Verify task is deleted
        const taskAfter = await tasksCollection.findOne({ sourceDocId: insertedId });
        expect(taskAfter).toBeNull();

        await instance.mongodash.stopReactiveTasks();
    });

    it('should NOT delete tasks if source document exists but no longer matches filter', async () => {
        const collection = instance.mongodash.getCollection('recon_history');
        const tasksCollection = instance.mongodash.getCollection('recon_history_tasks') as any;

        // 1. Insert matching document
        const { insertedId } = await collection.insertOne({ _id: 'doc1', status: 'A' } as any);

        // 2. Start scheduler -> Create Task
        await instance.mongodash.reactiveTask({
            collection,
            task: 'historyTask',
            handler: async () => noop(),
            filter: { status: 'A' },
            debounce: 0,
            cleanupPolicy: { keepFor: 0 },
        });
        await instance.mongodash.startReactiveTasks();

        const taskBefore = await waitUntil(() => tasksCollection.findOne({ sourceDocId: insertedId, status: 'completed' }));

        // 3. Update document so it NO LONGER matches filter
        await collection.updateOne({ _id: insertedId }, { $set: { status: 'B' } });

        // 4. Trigger reconciliation (restart scheduler to be sure)
        await instance.mongodash.stopReactiveTasks();

        // Clear reconciliation status to force run
        const globalsCollection = instance.mongodash.getCollection('_mongodash_globals');
        await globalsCollection.updateOne({ _id: REACTIVE_TASK_META_DOC_ID as any }, { $unset: { 'reconciliation.historyTask': '' } });

        await instance.mongodash.startReactiveTasks();

        const metaDoc = await globalsCollection.findOne({ _id: REACTIVE_TASK_META_DOC_ID } as any);
        expect(metaDoc?.reconciliation?.historyTask).toBe(true);

        // 5. Verify task STILL EXISTS (History preserved)
        const taskAfter = await tasksCollection.findOne({ sourceDocId: insertedId });
        expect(taskAfter?._id).toEqual((taskBefore as any)._id);

        await instance.mongodash.stopReactiveTasks();
    });
});
