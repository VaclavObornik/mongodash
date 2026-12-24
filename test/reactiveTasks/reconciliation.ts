import { noop } from 'lodash';
import { PLANNER_STATE_DOC_ID } from '../../src/reactiveTasks/ReactiveTaskTypes';
import { createReusableWaitableStub, getNewInstance, Instance, waitUntil } from '../testHelpers';

describe('Reactive Tasks Reconciliation', () => {
    let instance: Instance;

    beforeEach(async () => {
        instance = getNewInstance();
        await instance.initInstance({
            globalsCollection: '_mongodash_globals',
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
            filter: { type: 'A' },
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
        const metaDoc = await globalsCollection.findOne({ _id: PLANNER_STATE_DOC_ID } as any);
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
            { _id: PLANNER_STATE_DOC_ID as any },
            {
                $set: {
                    'streamState.startOperationTime': operationTime,
                    [`tasks.${taskName}`]: { triggerConfig: { filter: '', watchProjection: '{}' }, handlerVersion: 1 },
                    [`reconciliationState.${taskName}`]: { lastId: 24, updatedAt: new Date() },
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
        const metaDoc = await globalsCollection.findOne({ _id: PLANNER_STATE_DOC_ID } as any);
        expect(metaDoc?.reconciliation?.[taskName]).toBe(true);
        expect(metaDoc?.reconciliationState).toEqual({});

        await instance.mongodash.stopReactiveTasks();
    });

    it('should create checkpoints during execution', async () => {
        instance.setOnError(noop);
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

        const metaDoc = await globalsCollection.findOne({ _id: PLANNER_STATE_DOC_ID } as any);
        expect(metaDoc?.reconciliationState?.[taskName]).toMatchObject({ lastId: 2 * batchSize - 1 });
        expect(metaDoc?.reconciliation?.[taskName]).toBeUndefined();
        expect(await tasksCollection.countDocuments()).toBe(2 * batchSize);
    });

    it('should start from the beginning when a task with the same filter has no checkpoint', async () => {
        const collection = instance.mongodash.getCollection('recon_restart');
        const tasksCollection = instance.mongodash.getCollection('recon_restart_tasks');
        const globalsCollection = instance.mongodash.getCollection('_mongodash_globals');
        const taskName = 'restartTask';

        // 1. Insert 20 docs
        await collection.insertMany(Array.from({ length: 20 }).map((_, i) => ({ _id: i })) as any);

        // 2. Only one of the two tasks has a checkpoint
        const { operationTime } = await instance.mongodash.getMongoClient().db().command({ hello: 1 });
        const knownTask = { triggerConfig: { filter: '', watchProjection: '{}' }, handlerVersion: 1 };
        await globalsCollection.updateOne(
            { _id: PLANNER_STATE_DOC_ID as any },
            {
                $set: {
                    'streamState.startOperationTime': operationTime,
                    tasks: { [taskName]: knownTask, otherTask: knownTask },
                    [`reconciliationState.${taskName}`]: { lastId: 10, updatedAt: new Date() },
                },
            },
            { upsert: true },
        );

        // 3. Register the tasks
        for (const task of [taskName, 'otherTask']) {
            await instance.mongodash.reactiveTask({ collection, task, handler: async () => noop(), debounce: 0 });
        }

        // 4. Start scheduler, which reconciles before it resolves
        await instance.mongodash.startReactiveTasks();

        // 5. Verify ALL docs processed (ignoring lastId: 10)
        expect(await tasksCollection.countDocuments({ task: 'otherTask' })).toBe(20);
        expect(await tasksCollection.countDocuments({ task: taskName })).toBe(20);

        // 6. Verify checkpoint cleared
        const metaDoc = await globalsCollection.findOne({ _id: PLANNER_STATE_DOC_ID } as any);
        expect(metaDoc?.reconciliationState).toEqual({});

        await instance.mongodash.stopReactiveTasks();
    });

    it('should find the changes that were written while no change stream had a position yet', async () => {
        const collection = instance.mongodash.getCollection<any>('recon_gap');
        const tasksCollection = instance.mongodash.getCollection('recon_gap_tasks');
        const globalsCollection = instance.mongodash.getCollection<any>('_mongodash_globals');
        await instance.mongodash.reactiveTask({ collection, task: 'gapTask', handler: async () => noop(), debounce: 0 });

        // A first stream that never worked can leave this: the scan is done, but there is no position to go on from.
        await instance.mongodash.startReactiveTasks();
        await instance.mongodash.stopReactiveTasks();
        await globalsCollection.updateOne({ _id: PLANNER_STATE_DOC_ID }, { $unset: { streamState: '' } });
        expect((await globalsCollection.findOne({ _id: PLANNER_STATE_DOC_ID })).reconciliation.gapTask).toBe(true);
        await collection.insertOne({ _id: 'missed' });
        await instance.mongodash.startReactiveTasks();

        await waitUntil(() => tasksCollection.findOne({ sourceDocId: 'missed', status: 'completed' }), { message: 'the task ran' });
    });

    it('should trigger reconciliation on Error 280 (History Lost)', async () => {
        instance.setOnError(noop);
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
        const metaDoc = await globalsCollection.findOne({ _id: PLANNER_STATE_DOC_ID } as any);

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

    it('leaves the records of deleted documents to the regular cleanup', async () => {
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

        // 5. Restart scheduler -> Should trigger reconciliation
        // Clear reconciliation status to force run, and the resume token so that the delete event is not replayed
        const globalsCollection = instance.mongodash.getCollection('_mongodash_globals');
        await globalsCollection.updateOne({ _id: PLANNER_STATE_DOC_ID as any }, { $unset: { 'reconciliation.orphanTask': '', 'streamState.resumeToken': '' } });

        await instance.mongodash.startReactiveTasks();

        expect(await globalsCollection.findOne({ 'reconciliation.orphanTask': true })).not.toBeNull();
        expect(await tasksCollection.countDocuments({ sourceDocId: insertedId })).toBe(1);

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
        await globalsCollection.updateOne({ _id: PLANNER_STATE_DOC_ID as any }, { $unset: { 'reconciliation.historyTask': '' } });

        await instance.mongodash.startReactiveTasks();

        const metaDoc = await globalsCollection.findOne({ _id: PLANNER_STATE_DOC_ID } as any);
        expect(metaDoc?.reconciliation?.historyTask).toBe(true);

        // 5. Verify task STILL EXISTS (History preserved)
        const taskAfter = await tasksCollection.findOne({ sourceDocId: insertedId });
        expect(taskAfter?._id).toEqual((taskBefore as any)._id);

        await instance.mongodash.stopReactiveTasks();
    });
});
