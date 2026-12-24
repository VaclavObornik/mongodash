import { Collection, Document, MongoClient } from 'mongodb';
import { ReactiveTask, ReactiveTaskContext } from '../../src';
import { getNewInstance, waitUntil } from '../testHelpers';

const { getConnectionString } = require('../../tools/testingDatabase');

describe('Reactive tasks - a document that does not match when its task runs', () => {
    jest.setTimeout(60000);

    const instances: ReturnType<typeof getNewInstance>[] = [];
    let client: MongoClient;
    let source: Collection<Document & { _id: number }>;
    let tasks: Collection;
    let calls: string[];

    beforeAll(async () => {
        client = await new MongoClient(getConnectionString()).connect();
        source = client.db().collection('items');
        tasks = client.db().collection('items_tasks');
    });
    afterAll(() => client.close());
    beforeEach(() => {
        calls = [];
    });
    afterEach(() => Promise.all(instances.splice(0).map((instance) => instance.cleanUpInstance())));

    async function startInstance(reactiveTaskConcurrency: number, options: Partial<ReactiveTask<Document>> = {}) {
        const instance = getNewInstance();
        await instance.initInstance({ runCronTasks: false, reactiveTaskConcurrency, onInfo: () => {} }, { keepDatabase: instances.length > 0 });
        instances.push(instance);
        const { mongodash } = instance;
        mongodash._scheduler.updateInternalOptions({ minPollMs: 10, maxPollMs: 50, jitterMs: 1, minBatchIntervalMs: 10 });
        await mongodash.reactiveTask({
            task: 'task',
            collection: 'items',
            debounce: 0,
            filter: { active: true },
            watchProjection: { version: 1 },
            handler: async ({ getDocument }) => {
                calls.push('called');
                const { version } = await getDocument();
                calls.push(`version ${version}`);
            },
            ...options,
        });
        await mongodash.startReactiveTasks();
        return instance;
    }
    const waitForRecord = (filter: Document) =>
        waitUntil(() => tasks.findOne({ sourceDocId: 1, ...filter }), { timeoutMs: 30000, message: `a record ${JSON.stringify(filter)}` });
    const setActive = (active: boolean) => source.updateOne({ _id: 1 }, { $set: { active } });

    /** The planner alone plans the task, so that the document can leave the filter before the run. */
    async function skipTask(options: Partial<ReactiveTask<Document>> = {}, plannedFields: Document = {}) {
        await startInstance(0, options);
        await source.insertOne({ _id: 1, active: true, version: 1 });
        await waitForRecord({ status: 'pending' });
        await tasks.updateOne({}, { $set: plannedFields });
        await setActive(false);
        await startInstance(1, options);
        await waitForRecord({ status: 'completed', lastObservedValues: null });
        expect(calls.splice(0)).toEqual(['called']);
    }

    it('runs when the document matches again with the same watched values', async () => {
        await skipTask();

        await setActive(true);
        await waitForRecord({ status: 'completed', lastObservedValues: { version: 1 } });

        expect(calls).toEqual(['called', 'version 1']);
    });

    it('does not run again when the document leaves the filter after the run and matches again with the same watched values', async () => {
        await startInstance(1);
        await source.insertOne({ _id: 1, active: true, version: 1 });
        await waitForRecord({ status: 'completed' });

        await setActive(false);
        await setActive(true);
        await source.insertOne({ _id: 2, active: true, version: 2 });
        await waitForRecord({ sourceDocId: 2, status: 'completed' });

        expect(calls).toEqual(['called', 'version 1', 'called', 'version 2']);
    });

    it('starts to count the attempts again, also when the policy keeps them on a change', async () => {
        await skipTask(
            { retryPolicy: { type: 'fixed', interval: '1s', resetRetriesOnDataChange: false } },
            { attempts: 3, firstErrorAt: new Date(), lastError: 'failure' },
        );

        await setActive(true);

        expect(await waitForRecord({ status: 'completed', lastObservedValues: { version: 1 } })).toMatchObject({
            attempts: 1,
            firstErrorAt: null,
            lastError: null,
        });
    });

    it('counts as a run when a later read finds the document', async () => {
        await startInstance(0);
        await source.insertOne({ _id: 1, active: true, version: 1 });
        await waitForRecord({ status: 'pending' });
        await setActive(false);

        await startInstance(1, {
            handler: async ({ getDocument }) => {
                await getDocument().catch(() => setActive(true));
                await getDocument();
                calls.push('read');
            },
        });
        await waitForRecord({ status: 'completed', lastObservedValues: { version: 1 } });

        expect(calls).toEqual(['read']);
    });

    it('counts as a failed run when the handler then throws another error', async () => {
        await startInstance(1, {
            retryPolicy: { type: 'fixed', interval: '1ms', maxAttempts: 1 },
            handler: async ({ getDocument }) => {
                await setActive(false);
                await getDocument().catch(() => Promise.reject(new Error('order is gone')));
            },
        });
        instances[0].setOnError(({ message }) => calls.push(message));
        await source.insertOne({ _id: 1, active: true, version: 1 });

        await waitForRecord({ status: 'failed', lastObservedValues: { version: 1 } });

        expect(calls).toEqual(['order is gone']);
    });

    describe('comes back before the run ends', () => {
        type EndOfRun = (context: ReactiveTaskContext<Document>, refusal: Error) => Promise<unknown>;
        const rethrow: EndOfRun = (_, refusal) => Promise.reject(refusal);

        it.each<[string, Partial<ReactiveTask<Document>>, EndOfRun]>([
            ['with the only attempt used up', { retryPolicy: { type: 'fixed', interval: '1s', maxAttempts: 1 } }, rethrow],
            ['when a watched value was different for a while', { filter: undefined, watchProjection: { active: 1 } }, rethrow],
            ['after the handler has completed the task', {}, ({ markCompleted }) => markCompleted()],
            [
                'after the handler has completed the task in a transaction',
                {},
                ({ markCompleted }) => instances[0].mongodash.withTransaction((session) => markCompleted({ session })),
            ],
        ])('and gets one more run, %s', async (_, options, endRun) => {
            const handler = async (context: ReactiveTaskContext<Document>) => {
                calls.push('called');
                if (calls.length > 1) {
                    calls.push(`active ${(await context.getDocument()).active}`);
                    return;
                }
                await setActive(false);
                const refusal = await context.getDocument().then(
                    () => new Error('the document was read'),
                    (error) => error,
                );
                await setActive(true);
                await source.insertOne({ _id: 2, active: true });
                await waitForRecord({ sourceDocId: 2 });
                await tasks.deleteOne({ sourceDocId: 2 });
                await endRun(context, refusal);
            };
            await startInstance(1, { ...options, handler });

            await source.insertOne({ _id: 1, active: true });
            await waitForRecord({ status: 'completed', lastObservedValues: { $ne: null } });
            await source.updateOne({ _id: 1 }, { $set: { other: 1 } });
            await source.insertOne({ _id: 3, active: true });
            await waitForRecord({ sourceDocId: 3, status: 'completed' });

            expect(calls).toEqual(['called', 'called', 'active true', 'called', 'active true']);
            expect(await waitForRecord({})).toMatchObject({ attempts: 1 });
        });
    });

    it('ends after a second run, and is reported once, when the watched values are different at every read', async () => {
        const watchProjection = { value: { $function: { body: 'function (version) { return Math.random(); }', args: ['$version'], lang: 'js' } } };
        const instance = await startInstance(1, { watchProjection });
        const errors: string[] = [];
        instance.setOnError((error) => errors.push(error.message));

        await source.insertOne({ _id: 1, active: true, version: 1 });
        await waitForRecord({ status: 'completed' });
        await source.insertOne({ _id: 2, active: true, version: 1 });
        await waitForRecord({ sourceDocId: 2, status: 'completed' });

        expect(calls).toEqual(Array(4).fill('called'));
        expect(errors).toEqual([expect.stringMatching(/^Reactive task 'task' was planned and skipped twice, although the document 1 looks unchanged\. /)]);
    });

    it('gives the next run the watched values when the process stopped before the end of a skipped run', async () => {
        await startInstance(0);
        await source.insertOne({ _id: 1, active: true, version: 1 });
        await waitForRecord({ status: 'pending' });
        const longAgo = new Date(0);
        await tasks.updateOne({}, [
            { $set: { status: 'processing', startedAt: longAgo, nextRunAt: longAgo, skippedValues: '$lastObservedValues', lastObservedValues: null } },
        ]);

        const watched: unknown[] = [];
        await startInstance(1, { handler: async ({ watchedValues }) => void watched.push(watchedValues) });
        const record = await waitForRecord({ status: 'completed', lastObservedValues: { version: 1 } });

        expect(watched).toEqual([{ version: 1 }]);
        expect(record).not.toHaveProperty('skippedValues');
    });

    it('keeps the new version when the document changed during the run', async () => {
        await startInstance(1, {
            handler: async ({ getDocument, docId }) => {
                calls.push('called');
                if (calls.length === 1) {
                    await source.updateOne({ _id: docId as any }, { $set: { version: 2 } });
                    await waitForRecord({ status: 'processing_dirty' });
                }
                const { version } = await getDocument();
                calls.push(`version ${version}`);
            },
        });
        await source.insertOne({ _id: 1, active: true, version: 1 });
        await waitForRecord({ status: 'completed' });

        expect(calls).toEqual(['called', 'called', 'version 2']);
        expect((await waitForRecord({})).lastObservedValues).toEqual({ version: 2 });
    });
});
