import { noop } from 'lodash';
import type { configureForTesting as ConfigureForTesting } from '../../src/testing';
import { getNewInstance, waitUntil } from '../testHelpers';

jest.setTimeout(20_000);

describe('configureForTesting - options that were not passed', () => {
    let instance: ReturnType<typeof getNewInstance>;
    let configureForTesting: typeof ConfigureForTesting;
    let scheduler: any;
    let attempts: number;

    beforeEach(async () => {
        instance = getNewInstance();
        ({ configureForTesting } = require('../../src/testing'));
        await instance.initInstance({ runCronTasks: false });
        scheduler = instance.mongodash._scheduler;
        attempts = 0;
        await instance.mongodash.reactiveTask({
            collection: 'partialOptions',
            task: 'failsOnce',
            debounce: 0,
            retryPolicy: { type: 'fixed', interval: '300ms', maxAttempts: 3 },
            handler: async () => {
                attempts++;
                if (attempts === 1) throw new Error('first attempt fails');
            },
        });
    });

    afterEach(() => instance.cleanUpInstance());

    const getSource = () => scheduler.concurrentRunner.sources.get('partialOptions_tasks');

    async function expectRegularPolling() {
        const { worker } = scheduler;
        const poll = worker.tryRunATask.bind(worker);
        let polls = 0;
        worker.tryRunATask = (collectionName: string) => {
            polls++;
            return poll(collectionName);
        };
        await waitUntil(() => polls >= 4);
        expect(Number.isFinite(getSource().nextRunAt)).toBe(true);
    }

    it('keeps polling when called on a running scheduler', async () => {
        await instance.mongodash.startReactiveTasks();
        const { maxPollMs, jitterMs } = getSource().options;

        configureForTesting();

        expect(getSource().options).toEqual({ minPollMs: 10, maxPollMs, jitterMs });
        await expectRegularPolling();
    });

    it('still runs retries when called on a running scheduler', async () => {
        instance.setOnError(noop);
        await instance.mongodash.startReactiveTasks();
        configureForTesting();

        await instance.mongodash.getCollection('partialOptions').insertOne({});

        await waitUntil(() => attempts === 2);
    });

    it('keeps the remaining batch options of a running planner', async () => {
        await instance.mongodash.startReactiveTasks();
        const { batchSize, batchIntervalMs, getNextCleanupDate } = scheduler.taskPlanner.internalOptions;

        configureForTesting();

        expect(scheduler.taskPlanner.internalOptions).toEqual({ batchSize, batchIntervalMs, minBatchIntervalMs: 10, getNextCleanupDate });
    });

    it('keeps polling after a restart', async () => {
        await instance.mongodash.startReactiveTasks();
        await instance.mongodash.stopReactiveTasks();
        configureForTesting();
        await instance.mongodash.startReactiveTasks();

        await expectRegularPolling();
    });

    it('treats an undefined option like one that was not passed', async () => {
        configureForTesting({ minPollMs: undefined, minBatchIntervalMs: undefined, debounce: undefined });
        await instance.mongodash.startReactiveTasks();

        expect(getSource().options.minPollMs).toBe(10);
        expect(scheduler.taskPlanner.internalOptions.minBatchIntervalMs).toBe(10);
        expect(scheduler.getRegistry().getTask('failsOnce').debounceMs).toBe(10);
        await expectRegularPolling();
    });
});
