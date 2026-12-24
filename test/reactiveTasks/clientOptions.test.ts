import { randomBytes } from 'crypto';
import { Binary, Collection, Document, Long, MongoClient, MongoClientOptions, ObjectId } from 'mongodb';
import { getNewInstance, waitUntil } from '../testHelpers';

const { version: driverVersion } = require('mongodb/package.json');
const { getConnectionString } = require('../../tools/testingDatabase');

describe('Reactive tasks - options of the client that change how values are read', () => {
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

    async function init(clientOptions: MongoClientOptions) {
        await instance.initInstance({ runCronTasks: false, onInfo: () => {}, clientOptions, reactiveTaskCleanupInterval: '1s' } as any);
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

    it.each<[string, MongoClientOptions & Document]>([
        ['none', {}],
        // Older drivers do not know it.
        ...(parseInt(driverVersion) >= 6 ? ([['useBigInt64', { useBigInt64: true }]] as [string, Document][]) : []),
        ['promoteBuffers', { promoteBuffers: true }],
        ['promoteValues', { promoteValues: false }],
        ['promoteLongs', { promoteLongs: false }],
    ])('plans, runs and cleans up with %s', async (_, clientOptions) => {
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

    it('gives the handler values in the form in which the client reads them', async () => {
        const mongodash = await init({ promoteBuffers: true });
        await mongodash.startReactiveTasks();
        const [document]: Document[] = createDocuments('inserted');
        await source.insertOne(document);
        await waitForRuns(1);

        expect(runs[0]).toEqual({
            ...document,
            _id: document._id.buffer,
            docId: document._id.buffer,
            key: document.key.buffer,
            watchedValues: { key: document.key.buffer },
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
