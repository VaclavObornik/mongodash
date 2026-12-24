import type { configureForTesting as ConfigureForTesting } from '../../src/testing';
import { getNewInstance, waitUntil } from '../testHelpers';

describe('configureForTesting', () => {
    let instance: ReturnType<typeof getNewInstance>;
    let configureForTesting: typeof ConfigureForTesting;

    beforeEach(async () => {
        instance = getNewInstance();
        ({ configureForTesting } = require('../../src/testing'));
        await instance.initInstance();
    });

    afterEach(() => instance.cleanUpInstance());

    it.each(['before', 'after'])('changes the polling, the batching and the debounce %s the start', async (time) => {
        const { mongodash } = instance;
        const configure = () => configureForTesting({ minPollMs: 123, minBatchIntervalMs: 45, debounce: 67 });
        await mongodash.reactiveTask({ task: 'polled', collection: 'configured', handler: async () => {} });

        if (time === 'before') configure();
        await mongodash.startReactiveTasks();
        if (time === 'after') configure();

        const { concurrentRunner, taskPlanner } = mongodash._scheduler as any;
        expect(concurrentRunner.sources.get('configured_tasks').options.minPollMs).toBe(123);
        expect(taskPlanner.internalOptions.minBatchIntervalMs).toBe(45);
        expect(taskPlanner.ops.forceDebounceMs).toBe(67);
    });

    it('replaces the debounce of every task, but leaves its definition alone', async () => {
        const { mongodash } = instance;
        const handled: string[] = [];
        const register = (task: string, debounce?: number) =>
            mongodash.reactiveTask({ task, collection: 'configured', debounce, handler: async () => void handled.push(task) });
        const hour = 3600000;

        await register('before', hour);
        configureForTesting({ debounce: 20 });
        await register('after', hour);
        await register('without', undefined);
        await mongodash.startReactiveTasks();
        await mongodash.getCollection('configured').insertOne({});
        await waitUntil(() => handled.length === 3, { message: 'every task ran' });

        const records = await mongodash.getCollection('configured_tasks').find().toArray();
        expect(records.map(({ dueAt, createdAt }) => dueAt - createdAt)).toEqual([20, 20, 20]);
        const registry = mongodash._scheduler.getRegistry();
        expect(['before', 'after', 'without'].map((name) => registry.getTask(name)!.debounce)).toEqual([hour, hour, undefined]);
    });
});
