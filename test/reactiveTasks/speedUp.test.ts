import { noop } from 'lodash';
import { Collection, Document } from 'mongodb';
import { createSandbox } from 'sinon';
import { ReactiveTaskScheduler } from '../../src/reactiveTasks/index';
import { getNewInstance, waitUntil } from '../testHelpers';

describe('Reactive Tasks SpeedUp', () => {
    let instance: ReturnType<typeof getNewInstance>;
    let scheduler: ReactiveTaskScheduler;
    let sourceCollection: Collection<Document>;

    beforeEach(async () => {
        instance = getNewInstance();
        await instance.initInstance({
            onInfo: noop,
        });
        sourceCollection = instance.mongodash.getCollection('speedup_source');

        // Access the scheduler instance (it's a singleton in index.ts, but we want a fresh one if possible,
        // or we use the exported class to create a new one for testing if exported)
        // We need to require it here to get the version that uses the initialized mongo client from getNewInstance
        const { ReactiveTaskScheduler } = require('../../src/reactiveTasks/index');
        scheduler = new ReactiveTaskScheduler();
        scheduler.configure({ reactiveTaskConcurrency: 2 });
        // Regular polling never gets to the task during the test, only speedUp can.
        (scheduler as any).internalOptions.minPollMs = 60000;
        (scheduler as any).internalOptions.maxPollMs = 60000;

        // Mock globals collection for the new scheduler instance
        (scheduler as any).globalsCollection = instance.mongodash.getCollection('globals');
        // We need to init the scheduler with the globals collection manually or via init()
        // But init() sets the singleton.
        // Let's just set the private property as we did above.
    }, 10000);

    afterEach(async () => {
        await scheduler.stop();
        await instance.cleanUpInstance();
    });

    const sandbox = createSandbox();
    afterEach(() => sandbox.verifyAndRestore());

    it('should trigger speedUp when a task is planned', async () => {
        const taskName = 'speedUpTask';
        const debounce = 200;

        await scheduler.addTask({
            task: taskName,
            collection: sourceCollection,
            debounce: debounce,
            handler: async () => {
                // noop
            },
        });

        await scheduler.start();

        // Spy on speedUp
        // We need to wait for start() to initialize concurrentRunner
        const concurrentRunner = (scheduler as any).concurrentRunner;
        const speedUpSpy = sandbox.spy(concurrentRunner, 'speedUp');

        // Insert a document to trigger planning
        await sourceCollection.insertOne({ value: 1 });

        await waitUntil(() => speedUpSpy.called, { message: 'speedUp was called' });
        expect(speedUpSpy.firstCall.args[0]).toBe('speedup_source_tasks');
    });

    it.each([{ status: 'completed' as const }, { sourceDocFilter: { value: 1 } }])('starts the tasks that a retry of %j has reset', async (query) => {
        // The clock of the server can be a bit ahead. Then the first poll after a retry comes too early, and the next one finds the task.
        (scheduler as any).internalOptions.minPollMs = 1000;
        let runs = 0;
        await scheduler.addTask({ task: 'retried', collection: sourceCollection, debounce: 0, handler: async () => void runs++ });
        await scheduler.start();
        await sourceCollection.insertOne({ value: 1 });
        const runner = (scheduler as any).concurrentRunner;
        await waitUntil(() => runs === 1 && runner.activeWorkers === 0, { message: 'the workers have nothing to do' });
        runner.sources.get('speedup_source_tasks').nextRunAt = Date.now() + 60_000;

        await scheduler.getTaskManager().retryTasks(query);

        await waitUntil(() => runs === 2, { message: 'the task ran again' });
    });
});
