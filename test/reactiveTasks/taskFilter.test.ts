import _debug from 'debug';
import { noop } from 'lodash';
import { Document } from 'mongodb';
import * as sinon from 'sinon';
import { createSandbox } from 'sinon';
import { createReusableWaitableStub, getNewInstance, waitUntil } from '../testHelpers';

const debug = _debug('mongodash:reactiveTasks:filterTest');

describe('reactiveTasks filtering', () => {
    let instance: ReturnType<typeof getNewInstance>;
    beforeEach(async () => {
        instance = getNewInstance();
    }, 10000);
    afterEach(async () => {
        await instance.cleanUpInstance();
    });

    const sandbox = createSandbox();
    afterEach(() => sandbox.verifyAndRestore());

    const noActiveWorker = () => instance.mongodash._scheduler.concurrentRunnerInstance!.activeWorkers === 0;

    it('should only process tasks allowed by the filter', async () => {
        // Initialize with filter that only allows 'allowedTask'
        await instance.initInstance({
            onInfo: noop,
            reactiveTaskFilter: ({ task }: { task: string }) => task === 'allowedTask',
        } as any);

        const collection = instance.mongodash.getCollection('filterTestTasks');

        // Handler for allowed task
        const { stub: allowedHandler, waitForNextCall: waitForAllowed } = createReusableWaitableStub(async (context: any) => {
            debug('Processing allowed task', context.docId);
        });

        // Handler for ignored task
        const { stub: ignoredHandler } = createReusableWaitableStub(async (context: any) => {
            debug('Processing ignored task', context.docId);
        });

        // Register allowed task
        await instance.mongodash.reactiveTask({
            collection,
            task: 'allowedTask',
            handler: allowedHandler,
            debounce: 0,
        });

        // Register ignored task
        await instance.mongodash.reactiveTask({
            collection,
            task: 'ignoredTask',
            handler: ignoredHandler,
            debounce: 0,
        });

        await instance.mongodash.startReactiveTasks();

        try {
            // Both tasks are planned for the document, but the worker may only take one of them.
            await collection.insertOne({ _id: 'doc1' } as Document);
            await waitForAllowed();
            sinon.assert.calledOnce(allowedHandler);

            // Workers claim the lowest nextRunAt first, so 'ignoredTask' of doc1 would be claimed before 'allowedTask' of doc2.
            await collection.insertOne({ _id: 'doc2' } as Document);
            await waitForAllowed();
            await waitUntil(noActiveWorker, { intervalMs: 10 });
            sinon.assert.notCalled(ignoredHandler);

            // Verify that the ignored task is actually in the DB (planned) but not processed
            const tasksCollection = instance.mongodash.getCollection('filterTestTasks_tasks');
            const ignoredTaskRecord = await tasksCollection.findOne({ task: 'ignoredTask', sourceDocId: 'doc1' });

            if (!ignoredTaskRecord) throw new Error('Ignored task record should exist (planned)');
            // Status should be 'pending' (or 'processing_dirty' if it was somehow picked up but it shouldn't be)
            // It should be 'pending' because the worker never picked it up.
            expect(ignoredTaskRecord.status).toBe('pending');

            await waitUntil(() => tasksCollection.findOne({ task: 'allowedTask', sourceDocId: 'doc1', status: 'completed' }));
        } finally {
            await instance.mongodash.stopReactiveTasks();
        }
    }, 25000);

    it('should not process any task if filter rejects all', async () => {
        // Initialize with filter that rejects everything
        const reactiveTaskFilter = sinon.spy(() => false);
        await instance.initInstance({
            onInfo: noop,
            reactiveTaskFilter,
        } as any);

        const collection = instance.mongodash.getCollection('filterRejectAllTasks');

        const { stub: handler } = createReusableWaitableStub(async (context: any) => {
            debug('Processing task', context.docId);
        });

        await instance.mongodash.reactiveTask({
            collection,
            task: 'rejectedTask',
            handler,
            debounce: 0,
        });

        await instance.mongodash.startReactiveTasks();

        try {
            await collection.insertOne({ _id: 'doc1' } as Document);

            const tasksCollection = instance.mongodash.getCollection('filterRejectAllTasks_tasks');
            await waitUntil(() => tasksCollection.findOne({ task: 'rejectedTask', sourceDocId: 'doc1' }));

            // Every poll asks the filter
            const pollsBefore = reactiveTaskFilter.callCount;
            await waitUntil(() => reactiveTaskFilter.callCount >= pollsBefore + 2, { message: 'the workers polled after the task was planned' });
            await waitUntil(noActiveWorker, { intervalMs: 10 });

            sinon.assert.notCalled(handler);
            const taskRecord = await tasksCollection.findOne({ task: 'rejectedTask', sourceDocId: 'doc1' });
            expect(taskRecord?.status).toBe('pending');
        } finally {
            await instance.mongodash.stopReactiveTasks();
        }
    }, 10000);
});
