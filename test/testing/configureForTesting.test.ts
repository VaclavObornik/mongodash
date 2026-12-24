import type * as Testing from '../../src/testing';
import { getNewInstance, waitUntil } from '../testHelpers';

describe('configureForTesting', () => {
    let instance: ReturnType<typeof getNewInstance>;
    let configureForTesting: typeof Testing.configureForTesting;
    let waitUntilReactiveTasksIdle: typeof Testing.waitUntilReactiveTasksIdle;

    beforeEach(async () => {
        instance = getNewInstance();
        ({ configureForTesting, waitUntilReactiveTasksIdle } = require('../../src/testing'));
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
        expect(mongodash._scheduler.getRegistry().getTask('polled')!.debounceMs).toBe(67);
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

    it('waits for a document that changes while its task runs', async () => {
        const { mongodash } = instance;
        const source = mongodash.getCollection<any>('configured');
        const handled: number[] = [];
        configureForTesting();
        await mongodash.reactiveTask<any>({
            task: 'slow',
            collection: source,
            debounce: '1m',
            handler: async ({ docId, getDocument }) => {
                const { version } = await getDocument();
                if (version === 1) await source.updateOne({ _id: docId }, { $set: { version: 2 } });
                await waitUntil(() => mongodash.getCollection('configured_tasks').findOne({ 'lastObservedValues.version': 2 }));
                handled.push(version);
            },
        });
        await mongodash.startReactiveTasks();
        await source.insertOne({ _id: 1, version: 1 });
        await waitUntil(() => handled.length > 0, { message: 'the first version was handled' });

        await waitUntilReactiveTasksIdle();

        expect(handled).toEqual([1, 2]);
    });

    it.each([NaN, -1])('refuses a debounce of %s', (debounce) => {
        expect(() => configureForTesting({ debounce })).toThrow(/^configureForTesting\(\): Invalid duration format for 'debounce'/);
    });
});
