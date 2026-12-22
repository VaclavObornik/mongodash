import { noop } from 'lodash';
import { Collection, Document } from 'mongodb';
import { getNewInstance, waitUntil } from '../testHelpers';
import { createPlanningProbe } from '../testHelpersReactive';

describe('Reactive Tasks Clearing', () => {
    let instance: ReturnType<typeof getNewInstance>;
    let sourceCollection: Collection<Document>;
    let tasksCollection: Collection<Document>;

    beforeEach(async () => {
        instance = getNewInstance();
        await instance.initInstance({
            onError: noop,
            onInfo: noop,
        });
        sourceCollection = instance.mongodash.getCollection('clearing_source');
        tasksCollection = instance.mongodash.getCollection('clearing_source_tasks');
    });

    afterEach(async () => {
        await instance.cleanUpInstance();
    });

    const findTask = (task: string, sourceDocId: string) => tasksCollection.findOne({ task, sourceDocId });

    // Planning writes the records one by one, and a record that does not exist yet looks like a deleted one.
    const waitForTasks = (sourceDocId: string, ...tasks: string[]) =>
        waitUntil(async () => (await tasksCollection.countDocuments({ sourceDocId, task: { $in: tasks } })) === tasks.length, {
            message: `${tasks.join(' and ')} planned`,
        });

    async function runPeriodicCleanup(): Promise<void> {
        const reconciler = (instance.mongodash as any)._scheduler.taskPlanner.reconciler;
        reconciler.nextCleanupTime = 0;
        reconciler.internalOptions.getNextCleanupDate = () => new Date(0);
        await reconciler.performPeriodicCleanup(() => false);
    }

    async function cleanUpUntilDeleted(task: string, sourceDocId: string): Promise<void> {
        await waitUntil(
            async () => {
                await runPeriodicCleanup();
                return !(await findTask(task, sourceDocId));
            },
            { message: `the cleanup deleted the record of ${task}` },
        );
    }

    /** Adds a task on the same collection that loses its record in the first possible cleanup. */
    async function registerQuicklyClearedTask(): Promise<string> {
        const task = 'quicklyClearedTask';
        await instance.mongodash.reactiveTask({
            task,
            collection: sourceCollection,
            filter: { active: true },
            cleanupPolicy: { deleteWhen: 'sourceDocumentDeletedOrNoLongerMatching', keepFor: '100ms' },
            debounce: 10000,
            handler: async () => {},
        });
        return task;
    }

    it('should clear tasks that no longer match the filter after grace period', async () => {
        const taskName = 'clearingTask';

        await instance.mongodash.reactiveTask({
            task: taskName,
            collection: sourceCollection,
            filter: { active: true },
            cleanupPolicy: {
                deleteWhen: 'sourceDocumentDeletedOrNoLongerMatching',
                keepFor: '100ms',
            },
            debounce: 10000, // Stay pending
            handler: async () => {},
        });

        await instance.mongodash.startReactiveTasks();

        await sourceCollection.insertOne({ _id: 'doc1' as any, active: true });
        await waitForTasks('doc1', taskName);

        await sourceCollection.updateOne({ _id: 'doc1' as any }, { $set: { active: false } });

        await cleanUpUntilDeleted(taskName, 'doc1');
    });

    it('should NOT clear tasks if grace period has not passed', async () => {
        const taskName = 'noClearingTask';

        await instance.mongodash.reactiveTask({
            task: taskName,
            collection: sourceCollection,
            filter: { active: true },
            cleanupPolicy: {
                deleteWhen: 'sourceDocumentDeletedOrNoLongerMatching',
                keepFor: '1h',
            },
            handler: async () => {},
        });
        const clearedTask = await registerQuicklyClearedTask();

        await instance.mongodash.startReactiveTasks();

        await sourceCollection.insertOne({ _id: 'doc2' as any, active: true });
        await waitForTasks('doc2', taskName, clearedTask);

        await sourceCollection.updateOne({ _id: 'doc2' as any }, { $set: { active: false } });

        await cleanUpUntilDeleted(clearedTask, 'doc2');

        expect(await findTask(taskName, 'doc2')).not.toBeNull();
    }, 10000);

    it('should clear tasks when document fails filter due to $$NOW', async () => {
        const taskName = 'nowClearingTask';

        await instance.mongodash.reactiveTask({
            task: taskName,
            collection: sourceCollection,
            // Only match if expiresAt is in the future
            filter: { $expr: { $gt: ['$expiresAt', '$$NOW'] } },
            cleanupPolicy: {
                deleteWhen: 'sourceDocumentDeletedOrNoLongerMatching',
                keepFor: '100ms',
            },
            debounce: 10000, // Stay pending
            handler: async () => {},
        });

        await instance.mongodash.startReactiveTasks();

        // The document has to be planned before it expires.
        const expiresAt = new Date(Date.now() + 3000);
        await sourceCollection.insertOne({ _id: 'doc3' as any, expiresAt });
        await waitForTasks('doc3', taskName);

        await waitUntil(() => new Date() > expiresAt, { message: 'the document expired' });
        await cleanUpUntilDeleted(taskName, 'doc3');
    }, 20000);

    describe('deleteWhen strategies', () => {
        it('should delete task when source document is deleted (sourceDocumentDeleted)', async () => {
            const taskName = 'sourceDeletedTask';

            await instance.mongodash.reactiveTask({
                task: taskName,
                collection: sourceCollection,
                filter: { active: true },
                cleanupPolicy: {
                    deleteWhen: 'sourceDocumentDeleted',
                    keepFor: '100ms',
                },
                debounce: 10000,
                handler: async () => {},
            });

            await instance.mongodash.startReactiveTasks();

            await sourceCollection.insertOne({ _id: 'srcDel1' as any, active: true });
            await waitForTasks('srcDel1', taskName);

            await sourceCollection.deleteOne({ _id: 'srcDel1' as any });

            await cleanUpUntilDeleted(taskName, 'srcDel1');
        });

        it('should NOT delete task when filter no longer matches with sourceDocumentDeleted strategy', async () => {
            const taskName = 'noFilterDeleteTask';

            await instance.mongodash.reactiveTask({
                task: taskName,
                collection: sourceCollection,
                filter: { active: true },
                cleanupPolicy: {
                    deleteWhen: 'sourceDocumentDeleted', // Only delete when source is deleted
                    keepFor: '100ms',
                },
                debounce: 10000,
                handler: async () => {},
            });
            const clearedTask = await registerQuicklyClearedTask();

            await instance.mongodash.startReactiveTasks();

            await sourceCollection.insertOne({ _id: 'noFiltDel1' as any, active: true });
            await waitForTasks('noFiltDel1', taskName, clearedTask);

            await sourceCollection.updateOne({ _id: 'noFiltDel1' as any }, { $set: { active: false } });

            await cleanUpUntilDeleted(clearedTask, 'noFiltDel1');

            // Should still exist (only deletes when source is deleted)
            expect(await findTask(taskName, 'noFiltDel1')).not.toBeNull();
        });

        it('should never delete task with never strategy', async () => {
            const taskName = 'neverDeleteTask';

            await instance.mongodash.reactiveTask({
                task: taskName,
                collection: sourceCollection,
                filter: { active: true },
                cleanupPolicy: {
                    deleteWhen: 'never',
                },
                debounce: 10000,
                handler: async () => {},
            });
            const clearedTask = await registerQuicklyClearedTask();

            await instance.mongodash.startReactiveTasks();

            await sourceCollection.insertOne({ _id: 'neverDel1' as any, active: true });
            await waitForTasks('neverDel1', taskName, clearedTask);

            await sourceCollection.deleteOne({ _id: 'neverDel1' as any });

            await cleanUpUntilDeleted(clearedTask, 'neverDel1');

            // Should still exist with 'never' strategy
            expect(await findTask(taskName, 'neverDel1')).not.toBeNull();
        });
    });

    describe('grace period calculation', () => {
        it('should respect grace period based on updatedAt', async () => {
            const taskName = 'graceUpdatedAt';

            await instance.mongodash.reactiveTask({
                task: taskName,
                collection: sourceCollection,
                filter: { active: true },
                cleanupPolicy: {
                    deleteWhen: 'sourceDocumentDeletedOrNoLongerMatching',
                    keepFor: '1h',
                },
                debounce: 10000,
                handler: async () => {},
            });
            const clearedTask = await registerQuicklyClearedTask();

            await instance.mongodash.startReactiveTasks();

            await sourceCollection.insertOne({ _id: 'graceUp1' as any, active: true });
            await waitForTasks('graceUp1', taskName, clearedTask);

            // An old creation date must not count: the grace period starts with the last update.
            await tasksCollection.updateOne({ task: taskName }, { $set: { createdAt: new Date(0) } });
            await sourceCollection.updateOne({ _id: 'graceUp1' as any }, { $set: { active: false } });

            await cleanUpUntilDeleted(clearedTask, 'graceUp1');

            // Should still exist (within grace period)
            expect(await findTask(taskName, 'graceUp1')).not.toBeNull();
        });
    });

    describe('default behavior', () => {
        it('should use sourceDocumentDeleted as default when cleanupPolicy not specified', async () => {
            const taskName = 'defaultBehavior';

            await instance.mongodash.reactiveTask({
                task: taskName,
                collection: sourceCollection,
                filter: { active: true },
                // No cleanupPolicy specified - should use defaults
                debounce: 10000,
                handler: async () => {},
            });
            const clearedTask = await registerQuicklyClearedTask();

            await instance.mongodash.startReactiveTasks();

            await sourceCollection.insertOne({ _id: 'defBeh1' as any, active: true });
            await waitForTasks('defBeh1', taskName, clearedTask);

            // Older than the default grace period, so only the strategy can keep the record.
            await tasksCollection.updateOne({ task: taskName }, { $set: { createdAt: new Date(0), updatedAt: new Date(0) } });
            await sourceCollection.updateOne({ _id: 'defBeh1' as any }, { $set: { active: false } });

            await cleanUpUntilDeleted(clearedTask, 'defBeh1');

            // Task should still exist - filter mismatch doesn't trigger cleanup with default sourceDocumentDeleted
            expect(await findTask(taskName, 'defBeh1')).not.toBeNull();
        });
    });

    describe('Real-time deletion protection', () => {
        it('should NOT delete completed tasks instantly (preserved by grace period)', async () => {
            const taskName = 'historyPreservedTask';

            await instance.mongodash.reactiveTask({
                task: taskName,
                collection: sourceCollection,
                cleanupPolicy: {
                    deleteWhen: 'sourceDocumentDeleted',
                    keepFor: '1h',
                },
                handler: async () => {},
            });
            const { waitUntilPlanned } = await createPlanningProbe(instance.mongodash);

            await instance.mongodash.startReactiveTasks();

            await sourceCollection.insertOne({ _id: 'docReal2' as any });
            await waitUntil(async () => (await findTask(taskName, 'docReal2'))?.status === 'completed');

            await sourceCollection.deleteOne({ _id: 'docReal2' as any });
            await waitUntilPlanned();

            expect((await findTask(taskName, 'docReal2'))?.status).toBe('completed');
        }, 20000);

        it('should protect tasks with "never" strategy from instant deletion', async () => {
            const taskName = 'neverDelTask';

            await instance.mongodash.reactiveTask({
                task: taskName,
                collection: sourceCollection,
                cleanupPolicy: {
                    deleteWhen: 'never',
                },
                debounce: 10000,
                handler: async () => {},
            });
            const { waitUntilPlanned } = await createPlanningProbe(instance.mongodash);

            await instance.mongodash.startReactiveTasks();

            await sourceCollection.insertOne({ _id: 'docReal3' as any });
            await waitForTasks('docReal3', taskName);

            await sourceCollection.deleteOne({ _id: 'docReal3' as any });
            await waitUntilPlanned();

            expect(await findTask(taskName, 'docReal3')).not.toBeNull();
        }, 20000);
    });

    describe('reactiveTaskCleanupInterval configuration', () => {
        it('should parse duration string for cleanup interval', () => {
            const { ReactiveTaskScheduler } = require('../../src/reactiveTasks/index');
            const scheduler = new ReactiveTaskScheduler();
            scheduler.configure({
                reactiveTaskCleanupInterval: '12h',
            });

            expect(scheduler.internalOptions.getNextCleanupDate).toBeDefined();
            // Check calling it
            const next = scheduler.internalOptions.getNextCleanupDate();
            expect(next.getTime()).toBeGreaterThan(Date.now());
        });

        it('should parse milliseconds for cleanup interval', () => {
            const { ReactiveTaskScheduler } = require('../../src/reactiveTasks/index');
            const scheduler = new ReactiveTaskScheduler();
            scheduler.configure({
                reactiveTaskCleanupInterval: 3600000, // 1 hour
            });

            expect(scheduler.internalOptions.getNextCleanupDate).toBeDefined();
        });

        it('should parse cron expression for cleanup interval', () => {
            const { ReactiveTaskScheduler } = require('../../src/reactiveTasks/index');
            const scheduler = new ReactiveTaskScheduler();
            scheduler.configure({
                reactiveTaskCleanupInterval: 'CRON 0 3 * * *', // Daily at 3 AM
            });

            expect(scheduler.internalOptions.getNextCleanupDate).toBeDefined();
        });

        it('should throw error for invalid cron expression', () => {
            jest.resetModules();

            const { ReactiveTaskScheduler } = require('../../src/reactiveTasks/index');
            const scheduler = new ReactiveTaskScheduler();

            expect(() => {
                scheduler.configure({
                    reactiveTaskCleanupInterval: 'CRON invalid',
                });
            }).toThrow(/Invalid interval/);
        });

        it('should throw error for invalid duration string', () => {
            jest.resetModules();

            const { ReactiveTaskScheduler } = require('../../src/reactiveTasks/index');
            const scheduler = new ReactiveTaskScheduler();

            expect(() => {
                scheduler.configure({
                    reactiveTaskCleanupInterval: 'invalid',
                });
            }).toThrow(/Invalid interval/);
        });
    });
});
