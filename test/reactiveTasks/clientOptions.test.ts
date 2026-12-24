import { randomBytes } from 'crypto';
import { Binary, Collection, Document, Long, MongoClient, MongoClientOptions, ObjectId } from 'mongodb';
import { PLANNER_STATE_DOC_ID } from '../../src/reactiveTasks/ReactiveTaskTypes';
import { getNewInstance, waitUntil } from '../testHelpers';

const { version: driverVersion } = require('mongodb/package.json');
const { getConnectionString } = require('../../tools/testingDatabase');

describe('Options of the client that change what is read, or how', () => {
    jest.setTimeout(60_000);

    const LONG_AGO = new Date(0);
    let instance: ReturnType<typeof getNewInstance>;
    let client: MongoClient;
    let source: Collection<any>;
    let tasks: Collection;
    let errors: string[];
    let runs: Document[];
    let idCount = 0;

    beforeAll(async () => {
        client = await new MongoClient(getConnectionString()).connect();
        source = client.db().collection('items');
        tasks = client.db().collection('items_tasks');
    });
    afterAll(() => client.close());
    beforeEach(() => {
        errors = [];
        runs = [];
        instance = getNewInstance();
        instance.setOnError((error) => errors.push(error.message));
    });
    afterEach(() => instance.cleanUpInstance());

    const createUuid = () => new Binary(randomBytes(16), Binary.SUBTYPE_UUID);
    const createIds = () => [
        createUuid(),
        new Binary(randomBytes(8), 0),
        new Binary(randomBytes(16), Binary.SUBTYPE_MD5),
        { tenant: createUuid(), n: 1 },
        Long.fromString('9007199254740993').add(2 * ++idCount),
        new ObjectId(),
    ];
    const createDocuments = (batch: string) => createIds().map((_id, index) => ({ _id, active: true, name: `${batch} ${index}`, key: createUuid() }));

    async function init(clientOptions: MongoClientOptions, initOptions = {}) {
        // The factory of the helper opens the collections without the options that mongodash gives them.
        const options = { runCronTasks: false, onInfo: () => {}, collectionFactory: null, reactiveTaskCleanupInterval: '1s', ...initOptions };
        await instance.initInstance({ ...options, clientOptions } as any);
        const { mongodash } = instance;
        mongodash._scheduler.updateInternalOptions({ minPollMs: 10, maxPollMs: 50, jitterMs: 1, minBatchIntervalMs: 10, lockHeartbeatMs: 100 });
        await mongodash.reactiveTask({
            task: 'task',
            collection: 'items',
            debounce: 0,
            filter: { active: true },
            watchProjection: { key: 1 },
            handler: async ({ docId, watchedValues, getDocument }) => {
                runs.push({ docId, watchedValues, ...(await getDocument()) });
            },
        });
        return mongodash;
    }
    const waitForRuns = (count: number) => waitUntil(() => runs.length === count, { timeoutMs: 20_000, message: `${count} runs, not ${runs.length}` });

    const hasBigInt64 = parseInt(driverVersion) >= 6;
    const VALUE_OPTIONS: MongoClientOptions[] = [
        {},
        ...(hasBigInt64 ? [{ useBigInt64: true }] : []),
        { promoteBuffers: true },
        { promoteValues: false },
        { promoteLongs: false },
        { promoteBuffers: true, promoteValues: false },
    ];
    const READ_CONCERNS = (['local', 'available', 'majority', 'linearizable'] as const).map((readConcernLevel) => ({ readConcernLevel }));

    it.each([...VALUE_OPTIONS, ...READ_CONCERNS])('plans, runs and cleans up with %j', async (clientOptions) => {
        const mongodash = await init(clientOptions);
        const scanned = createDocuments('scanned');
        await source.insertMany(scanned);
        const createRecord = (sourceDocId: unknown) => {
            const lastRun = { status: 'completed', nextRunAt: null, updatedAt: LONG_AGO, lastFinalizedAt: LONG_AGO };
            return { task: 'task', sourceDocId, lastObservedValues: { key: 0 }, ...lastRun };
        };
        await tasks.insertMany([...createIds(), scanned[0]._id].map(createRecord));
        await mongodash.startReactiveTasks();
        await waitForRuns(6);
        await source.insertMany(createDocuments('inserted'));
        await waitForRuns(12);
        await waitUntil(async () => (await tasks.countDocuments({ status: 'completed' })) === 12, {
            timeoutMs: 20_000,
            message: 'the orphaned records are deleted',
        });

        expect(runs.map(({ name }) => name).sort()).toEqual([...createDocuments('inserted'), ...createDocuments('scanned')].map(({ name }) => name));
        expect(errors).toEqual([]);
    });

    it.each(VALUE_OPTIONS)('gives the handler and the lists values in the form in which the client reads them with %j', async (clientOptions) => {
        const mongodash = await init(clientOptions);
        await mongodash.reactiveTask({ task: 'of another collection', collection: 'others', handler: async () => {} });
        await mongodash.startReactiveTasks();
        const id = { uuid: createUuid(), long: Long.fromNumber(5), int: 5 };
        await source.insertOne({ _id: id, active: true, key: { ...id } });
        await waitForRuns(1);

        const [document] = await mongodash.getCollection('items').find().toArray();
        const lists = [await mongodash.getReactiveTasks({ task: 'task' }), await mongodash.getReactiveTasks({})];

        expect(runs).toEqual([{ ...document, docId: document._id, watchedValues: { key: document.key } }]);
        for (const { items } of lists) {
            expect(items).toEqual([expect.objectContaining({ sourceDocId: document._id, lastObservedValues: { key: document.key } })]);
        }
    });

    (hasBigInt64 ? it : it.skip)('handles changes with a BigInt while the debug log is on', async () => {
        const debug = require('debug');
        debug.log = jest.fn();
        debug.enable('mongodash:*');
        try {
            const mongodash = await init({ useBigInt64: true });
            await mongodash.reactiveTask({ task: 'with a BigInt', collection: 'items', filter: { n: BigInt(5) }, handler: async () => {} });
            await mongodash.startReactiveTasks();

            await source.insertOne({ _id: Long.fromNumber(7), active: true });

            await waitForRuns(1);
            expect(errors).toEqual([]);
            expect(debug.log).toHaveBeenCalledWith(expect.stringContaining('Change detected'));
            const lines = debug.log.mock.calls.map((args: unknown[]) => args.join(' '));
            expect(lines.find((line: string) => line.includes('Change Stream Pipeline'))).toContain('5n');
        } finally {
            debug.disable();
        }
    });

    it('opens the change stream without the timeout of the client', async () => {
        const mongodash = await init({});
        const openDatabase = jest.spyOn(mongodash.getMongoClient(), 'db');
        const watch = jest.spyOn(Object.getPrototypeOf(mongodash.getMongoClient().db()), 'watch');
        await mongodash.startReactiveTasks();
        await waitUntil(() => watch.mock.calls.length > 0, { timeoutMs: 20_000, message: 'the change stream was opened' });

        const opening = openDatabase.mock.results.findIndex(({ value }) => value === watch.mock.contexts[0]);
        expect(openDatabase.mock.calls[opening][1]).toStrictEqual({ timeoutMS: undefined });
        expect(watch.mock.calls[0][1]).not.toHaveProperty('timeoutMS');
    });

    describe('promoteValues: false, which turns counts and error codes into objects', () => {
        const clientOptions = { promoteValues: false };

        it('refuses the key of a lock document that is not a lock', async () => {
            const mongodash = await init(clientOptions);
            await client.db().collection<any>('locks').insertOne({ _id: 'foreign' });

            const outcome = await mongodash.withLock('foreign', async () => 'entered', { maxWaitForLock: 0 }).catch((error) => error);

            expect(mongodash.isLockAlreadyAcquiredError(outcome, 'foreign')).toBe(true);
        });

        it('refuses to schedule an unknown cron task', async () => {
            const mongodash = await init(clientOptions);

            await expect(mongodash.scheduleCronTaskImmediately('unknown')).rejects.toThrow('No task with id "unknown" is registered.');
        });

        it('goes on after the collection with the tasks was dropped', async () => {
            const mongodash = await init(clientOptions);
            await mongodash.startReactiveTasks();
            await tasks.drop();

            await source.insertMany(createDocuments('after the drop'));

            await waitForRuns(6);
            expect(errors).toEqual([]);
        });

        it.each(['its own', 'a given'])('begins again when the state was deleted, with %s globalsCollection', async (kind) => {
            const globals = client.db().collection<any>('_mongodash_globals', clientOptions);
            const mongodash = await init(clientOptions, kind === 'a given' ? { globalsCollection: globals } : {});
            const waitForState = () => waitUntil(() => globals.findOne({ _id: PLANNER_STATE_DOC_ID, 'reconciliation.task': true }), { timeoutMs: 20_000 });
            await mongodash.startReactiveTasks();
            await waitForState();

            await globals.deleteOne({ _id: PLANNER_STATE_DOC_ID });
            await source.insertMany(createDocuments('inserted'));

            await waitForState();
            expect(errors).toEqual([]);
        });

        it.each(['its own', 'a given'])('serves the metrics of all instances, with %s globalsCollection', async (kind) => {
            const globals = client.db().collection<any>('_mongodash_globals', clientOptions);
            const givenCollection = kind === 'a given' ? { globalsCollection: globals } : {};
            const mongodash = await init(clientOptions, { monitoring: { enabled: true }, ...givenCollection });
            const retries = { name: 'reactive_tasks_retries_total', help: 'Retries', type: 'counter', aggregator: 'sum' };
            const metrics = [{ ...retries, values: [{ value: 7, labels: { task_name: 'task' } }] }];
            await globals.insertOne({ _id: 'reactive_tasks_metrics_registry', instances: [{ id: 'other', lastSeen: new Date(), metrics }] });
            await source.insertMany(createDocuments('scanned'));
            await mongodash.startReactiveTasks();
            await waitForRuns(6);
            await waitUntil(async () => (await tasks.countDocuments({ status: 'completed' })) === 6, { message: 'the runs have ended' });

            const text = await (await mongodash.getPrometheusMetrics())!.metrics();

            expect(text).toContain('reactive_tasks_retries_total{task_name="task"} 7');
            expect(text).toContain('reactive_tasks_queue_depth{task_name="task",status="completed"} 6');
            expect(errors).toEqual([]);
        });
    });

    it.each<[boolean, string[]]>([
        [true, ['any: 1', 'any: 2', 'no tag: 2']],
        [false, ['any: 2', 'no tag: 2']],
    ])('plans tasks by filters with undefined like find() when ignoreUndefined is %s', async (ignoreUndefined, expected) => {
        await instance.initInstance({ runCronTasks: false, onInfo: () => {}, clientOptions: { ignoreUndefined } });
        const { mongodash } = instance;
        const handled: string[] = [];
        for (const [task, tag] of Object.entries({ 'no tag': null, any: undefined })) {
            await mongodash.reactiveTask({
                task,
                collection: 'items',
                debounce: 0,
                filter: { tag },
                handler: async ({ docId }) => void handled.push(`${task}: ${docId}`),
            });
        }
        await source.insertMany([{ _id: 1, tag: 'x' }, { _id: 2 }]);
        await mongodash.startReactiveTasks();

        await waitUntil(async () => handled.length >= expected.length, { timeoutMs: 20_000, message: 'the documents were handled' });
        await waitUntil(async () => (await tasks.countDocuments({ status: 'completed' })) === expected.length, { message: 'the runs have ended' });
        expect(handled.sort()).toEqual(expected);
    });

    it('retries a task by a condition on the document with promoteBuffers', async () => {
        const mongodash = await init({ promoteBuffers: true });
        await mongodash.startReactiveTasks();
        await source.insertMany(createDocuments('inserted'));
        await waitForRuns(6);
        await waitUntil(async () => (await tasks.countDocuments({ status: 'completed' })) === 6, { message: 'the runs have ended' });

        await mongodash.retryReactiveTasks({ task: 'task', sourceDocFilter: { active: true } });

        await waitForRuns(12);
    });
});
