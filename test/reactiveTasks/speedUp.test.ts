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

        // Loaded after getNewInstance(), which resets the modules, so that it uses the client of this instance.
        const { ReactiveTaskScheduler } = require('../../src/reactiveTasks/index');
        scheduler = new ReactiveTaskScheduler();
        scheduler.configure({ reactiveTaskConcurrency: 2 });
        // Regular polling never gets to the task during the test, only speedUp can.
        (scheduler as any).internalOptions.minPollMs = 60000;
        (scheduler as any).internalOptions.maxPollMs = 60000;
        // init() would set it only for the scheduler that the library exports.
        (scheduler as any).globalsCollection = instance.mongodash.getCollection('globals');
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

        const concurrentRunner = (scheduler as any).concurrentRunner;
        const speedUpSpy = sandbox.spy(concurrentRunner, 'speedUp');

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
