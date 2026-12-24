import { range } from 'lodash';
import { Collection, Document } from 'mongodb';
import { ReactiveTask } from '../../src';
import { getNewInstance, waitUntil } from '../testHelpers';

type Policy = NonNullable<ReactiveTask<Document>['evolution']>['onHandlerVersionChange'];

interface Options {
    policy?: Policy;
    concurrency?: number;
    collections?: string[];
    onRun?: (docId: number) => unknown;
    beforeStart?: (instance: ReturnType<typeof getNewInstance>['mongodash']) => void;
}

describe('Reactive tasks - a new version of the handler', () => {
    jest.setTimeout(60000);

    const instances: ReturnType<typeof getNewInstance>[] = [];
    let isDatabaseClean = false;
    let getCollection: (name: string) => Collection<any>;

    afterEach(async () => {
        await Promise.all(instances.splice(0).map((instance) => instance.cleanUpInstance()));
        isDatabaseClean = false;
    });

    /** `runs` are the documents that this instance has handled, by the collection. */
    async function startInstance(handlerVersion: number, options: Options = {}) {
        const { policy = 'reprocess_all', concurrency = 5, collections = ['items'], onRun, beforeStart } = options;
        const instance = getNewInstance();
        const errors: string[] = [];
        const runs: Record<string, number[]> = {};
        instance.setOnError((error) => errors.push(error.message));
        await instance.initInstance({ runCronTasks: false, reactiveTaskConcurrency: concurrency, onInfo: () => {} } as any, { keepDatabase: isDatabaseClean });
        isDatabaseClean = true;
        instances.push(instance);
        const { mongodash } = instance;
        getCollection = (name) => mongodash.getCollection(name);
        mongodash._scheduler.updateInternalOptions({ minPollMs: 10, maxPollMs: 50, jitterMs: 1, minBatchIntervalMs: 10, lockHeartbeatMs: 100 });
        for (const collection of collections) {
            runs[collection] = [];
            await mongodash.reactiveTask({
                task: collection,
                collection,
                debounce: 0,
                retryPolicy: { type: 'fixed', interval: '10ms', maxAttempts: 1 },
                evolution: { handlerVersion, onHandlerVersionChange: policy },
                handler: async ({ docId }) => {
                    runs[collection].push(docId as any);
                    await onRun?.(docId as any);
                },
            });
        }
        beforeStart?.(mongodash);
        await mongodash.startReactiveTasks();
        const stop = async () => {
            instances.splice(instances.indexOf(instance), 1);
            await instance.cleanUpInstance();
        };
        return { mongodash, errors, runs, stop };
    }

    const waitForCount = (collection: string, count: number, filter: Document) =>
        waitUntil(async () => (await getCollection(`${collection}_tasks`).countDocuments(filter)) === count, {
            timeoutMs: 30000,
            message: `${count} records in ${collection}_tasks with ${JSON.stringify(filter)}`,
        });

    async function runWithFirstVersion(count: number, options: Options = {}): Promise<void> {
        const { collections = ['items'], policy } = options;
        const instance = await startInstance(1, options);
        for (const collection of collections) {
            await getCollection(collection).insertMany(range(count).map((_id) => ({ _id })));
            await waitForCount(collection, count, { status: policy === 'reprocess_failed' ? 'failed' : 'completed' });
        }
        await instance.stop();
    }

    it.each([1, 2])('runs every task once although each start fails from step %i of the reset on', async (steps) => {
        const collections = ['invoices', 'orders'];
        await runWithFirstVersion(3, { collections });

        const interrupted = await startInstance(2, {
            collections,
            beforeStart: ({ _scheduler }) => {
                let count = 0;
                for (const { repository } of _scheduler.getRegistry().getAllEntries()) {
                    const reset = repository.resetTasksForUpgrade.bind(repository);
                    repository.resetTasksForUpgrade = async (...args) => {
                        const lastId = await reset(...args);
                        if (++count >= steps) throw new Error('The leader stops');
                        return lastId;
                    };
                }
            },
        });
        await waitUntil(() => interrupted.errors.length >= 2 && interrupted.runs.invoices.length >= 3, { timeoutMs: 20000 });
        await interrupted.stop();
        const next = await startInstance(2, { collections });
        for (const collection of collections) await waitForCount(collection, 3, { status: 'completed', 'handlerUpgrade.ranAt': { $exists: true } });

        expect(new Set(interrupted.errors)).toEqual(new Set(['The leader stops']));
        for (const collection of collections) {
            expect([...interrupted.runs[collection], ...next.runs[collection]].sort()).toEqual([0, 1, 2]);
        }
    });

    describe('while instances with the old handler still run', () => {
        const IDS = range(20);
        /** Resets the tasks and runs none. */
        const startNewLeader = (options: Options = {}) => startInstance(2, { ...options, concurrency: 0 });
        const waitUntilLeftToOthers = (count: number) => waitForCount('items', count, { status: 'pending', yieldedSince: { $exists: true } });

        it.each<Policy>(['reprocess_all', 'reprocess_failed'])('only the new handler runs the tasks of %s', async (policy) => {
            const onRun = () => {
                if (policy === 'reprocess_failed') throw new Error('The bug of version 1');
            };
            await runWithFirstVersion(IDS.length, { policy, onRun });
            await startNewLeader({ policy });
            const oldWorker = await startInstance(1, { policy, onRun });
            await waitUntilLeftToOthers(IDS.length);

            const newWorker = await startInstance(2, { policy });
            await waitForCount('items', IDS.length, { status: 'completed' });

            expect(newWorker.runs.items.sort((a, b) => a - b)).toEqual(IDS);
            expect(oldWorker.runs.items).toEqual([]);
            expect([...oldWorker.errors, ...newWorker.errors]).toEqual([]);
        });

        it('leaves the tasks alone already before the end of the reset, and also when it cannot ask who leads', async () => {
            await runWithFirstVersion(2);
            let finishReset = () => {};
            const starting = startInstance(2, {
                beforeStart: ({ _scheduler }) => {
                    const [{ repository }] = _scheduler.getRegistry().getAllEntries();
                    const reset = repository.resetTasksForUpgrade.bind(repository);
                    repository.resetTasksForUpgrade = async (...args) => {
                        const lastId = await reset(...args);
                        await new Promise<void>((resolve) => (finishReset = resolve));
                        return lastId;
                    };
                },
            });
            await waitUntil(async () => instances.length === 1 && (await getCollection('items_tasks').countDocuments({ status: 'pending' })) === 2);

            const oldWorker = await startInstance(1);
            await waitUntilLeftToOthers(2);
            const { callbacks } = (oldWorker.mongodash._scheduler as any).worker;
            callbacks.loadLeaderState = () => Promise.reject(new Error('No answer'));
            (oldWorker.mongodash._scheduler as any).worker.skipsYieldedUntil = 0;
            await waitUntil(() => oldWorker.errors.length > 0);
            await waitUntilLeftToOthers(2);

            finishReset();
            const next = await starting;
            await waitForCount('items', 2, { status: 'completed' });
            expect(next.runs.items.sort()).toEqual([0, 1]);
            expect(oldWorker.runs.items).toEqual([]);
        });

        it('runs them with the old handler after a rollback, and with the new one when it comes back', async () => {
            await runWithFirstVersion(3);
            await (await startNewLeader()).stop();

            const rolledBack = await startInstance(1);
            await waitForCount('items', 3, { status: 'completed' });
            expect(rolledBack.runs.items.sort()).toEqual([0, 1, 2]);
            await rolledBack.stop();

            const again = await startInstance(2);
            await waitForCount('items', 3, { status: 'completed', 'handlerUpgrade.ranAt': { $exists: true } });
            expect(again.runs.items.sort()).toEqual([0, 1, 2]);
        });

        it('does not repeat a change that the old handler has run after a rollback', async () => {
            await runWithFirstVersion(3);
            const first = await startInstance(2);
            await waitForCount('items', 3, { status: 'completed', 'handlerUpgrade.ranAt': { $exists: true } });
            await first.stop();
            const rolledBack = await startInstance(1);
            await getCollection('items').updateOne({ _id: 1 }, { $set: { a: 1 } });
            await waitUntil(() => rolledBack.runs.items.length === 1);
            await waitForCount('items', 3, { status: 'completed' });
            await rolledBack.stop();

            const again = await startNewLeader();

            expect(await getCollection('items_tasks').countDocuments({ status: 'pending' })).toBe(0);
            expect(again.errors).toEqual([]);
        });

        it('runs a task with the old handler when no instance with the new one works for an hour', async () => {
            await runWithFirstVersion(1);
            await startNewLeader();
            await getCollection('items_tasks').updateOne({}, { $set: { yieldedSince: new Date(Date.now() - 61 * 60 * 1000) } });

            const oldWorker = await startInstance(1);
            await waitForCount('items', 1, { status: 'completed' });

            expect(oldWorker.runs.items).toEqual([0]);
            expect(oldWorker.errors).toEqual([expect.stringMatching(/^Reactive task 'items' needs handlerVersion 2, and no instance with it has started/)]);
        });

        it('resets nothing when another instance has become the leader', async () => {
            await runWithFirstVersion(1);
            const steps: string[] = [];
            await startNewLeader({
                beforeStart: ({ _scheduler }) => {
                    const [{ repository }] = _scheduler.getRegistry().getAllEntries();
                    const reset = repository.resetTasksForUpgrade.bind(repository);
                    repository.resetTasksForUpgrade = (...args) => {
                        steps.push('reset');
                        return reset(...args);
                    };
                    const globals = getCollection('_mongodash_globals');
                    const updateOne = globals.updateOne.bind(globals);
                    globals.updateOne = (async (filter: Document, update: Document, options: any) => {
                        const isQuestion = Object.keys(update.$set ?? {}).some((path) => path.startsWith('neededVersions.'));
                        if (isQuestion) steps.push('ask');
                        return isQuestion && steps.length === 1 ? { matchedCount: 0 } : updateOne(filter, update, options);
                    }) as any;
                },
            });
            await waitForCount('items', 1, { status: 'pending' });

            expect(steps).toEqual(['ask', 'ask', 'reset']);
        });
    });
});
