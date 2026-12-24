import { range } from 'lodash';
import { Collection, Document } from 'mongodb';
import { ReactiveTask } from '../../src';
import { PLANNER_STATE_DOC_ID, REACTIVE_TASK_META_DOC_ID } from '../../src/reactiveTasks/ReactiveTaskTypes';
import { getNewInstance, waitUntil } from '../testHelpers';

type Options = Partial<Pick<ReactiveTask<Document>, 'filter' | 'watchProjection' | 'evolution'>> & { task?: string };

describe('Planner state', () => {
    jest.setTimeout(60000);

    const TASK = 'task';
    const LAST_CLEANUP = new Date();
    let instance: ReturnType<typeof getNewInstance>;
    let source: Collection<Document & { _id: number }>;
    let tasks: Collection;
    let globals: Collection<Document & { _id: string }>;
    let errors: string[];

    beforeEach(() => init(false));
    afterEach(() => instance.cleanUpInstance());

    async function init(skipClean: boolean): Promise<string[]> {
        const infos: string[] = [];
        errors = [];
        instance = getNewInstance();
        instance.setOnError((error) => errors.push(error.message));
        await instance.initInstance({ runCronTasks: false, reactiveTaskConcurrency: 0, onInfo: ({ message }) => infos.push(message) }, skipClean);
        instance.mongodash._scheduler.updateInternalOptions({ minBatchIntervalMs: 10, lockHeartbeatMs: 100 });
        source = instance.mongodash.getCollection('items') as any;
        tasks = instance.mongodash.getCollection('items_tasks');
        globals = instance.mongodash.getCollection('_mongodash_globals') as any;
        return infos;
    }

    /** Starts a new process on the same database and returns the number of its scans. */
    async function deploy({ task = TASK, ...options }: Options): Promise<number> {
        await instance.cleanUpInstance();
        const infos = await init(true);
        const aggregate = jest.spyOn(source, 'aggregate');
        await instance.mongodash.reactiveTask({ task, collection: 'items', debounce: 0, handler: async () => {}, ...options } as any);
        await instance.mongodash.startReactiveTasks();
        await waitUntil(() => infos.includes('Reconciliation complete.'), { timeoutMs: 30000, message: 'the start is complete' });
        return aggregate.mock.calls.filter(([pipeline]) => pipeline!.some((stage) => stage.$sort)).length;
    }

    const readState = () => globals.findOne({ _id: PLANNER_STATE_DOC_ID });
    const readStateOf2x = async () => ({ ...(await globals.findOne({ _id: REACTIVE_TASK_META_DOC_ID })), lock: undefined });
    const getPlannedIds = async () => (await tasks.find().toArray()).map(({ sourceDocId }) => sourceDocId).sort();

    async function getCurrentPosition() {
        // The position includes the last operation, which can be the drop of the database before the test.
        await instance.mongodash.getCollection('other').insertOne({});
        const { operationTime } = await instance.mongodash.getMongoClient().db().command({ hello: 1 });
        return operationTime;
    }

    /** What a leader of 2.x leaves behind after a complete scan. */
    async function writeStateOf2x(expression: unknown, { task = TASK, watchProjection = {}, streamState = undefined as Document | undefined } = {}) {
        const startOperationTime = await getCurrentPosition();
        await globals.insertOne({
            _id: REACTIVE_TASK_META_DOC_ID,
            streamState: streamState ?? { startOperationTime },
            reconciliation: { [task]: true },
            tasks: { [task]: { triggerConfig: { filter: expression, watchProjection }, handlerVersion: 3 } },
            lastCleanupAt: LAST_CLEANUP,
            legacyMigratedCollections: ['items_tasks'],
        });
    }

    it('adopts the state of 2.x, and only reads it', async () => {
        await writeStateOf2x({ $eq: [{ $ifNull: ['$status', null] }, 'paid'] });
        const stateOf2x = await readStateOf2x();
        const { mongodash } = instance;
        await mongodash.reactiveTask({ task: 'other', collection: 'items', handler: async () => {} });
        await mongodash.startReactiveTasks();

        const state = await waitUntil(async () => {
            const current = await readState();
            return current?.reconciliation?.other && current;
        });
        expect(state).toMatchObject({
            reconciliation: { [TASK]: true },
            tasks: {
                [TASK]: { triggerConfig: { filter: { $expr: { $eq: [{ $ifNull: ['$status', null] }, 'paid'] } }, watchProjection: {} }, handlerVersion: 3 },
            },
            lastCleanupAt: LAST_CLEANUP,
            legacyMigratedCollections: ['items_tasks'],
        });
        expect(state).not.toHaveProperty('lock');
        await instance.cleanUpInstance();
        await init(true);
        expect(await readStateOf2x()).toEqual(stateOf2x);
    });

    it('plans the changes made since 2.x stopped, without a scan', async () => {
        await source.insertOne({ _id: 1, status: 'paid' });
        await writeStateOf2x({ $eq: ['$status', 'paid'] });
        await source.insertOne({ _id: 2, status: 'paid' });

        expect(await deploy({ filter: { status: 'paid' } })).toBe(0);
        await waitUntil(async () => (await tasks.countDocuments()) > 0, { timeoutMs: 20000 });
        expect(await getPlannedIds()).toEqual([2]);
    });

    it('does not adopt a second time', async () => {
        await writeStateOf2x({ $eq: ['$status', 'paid'] });
        expect(await deploy({ filter: { status: 'paid' } })).toBe(0);
        await globals.updateOne({ _id: REACTIVE_TASK_META_DOC_ID }, { $set: { reconciliation: {}, tasks: {} } });

        expect(await deploy({ filter: { status: 'paid' } })).toBe(0);
    });

    it.each(['a.b', 'a.triggerConfig', '$name'])('adopts what versions up to 2.10.5 stored about the task %j', async (task) => {
        const state = { triggerConfig: { filter: { $eq: ['$status', 'paid'] }, watchProjection: {} }, handlerVersion: 1 };
        const nest = (value: unknown) => task.split('.').reduceRight<unknown>((inner, name) => ({ [name]: inner }), value) as Document;
        const startOperationTime = await getCurrentPosition();
        await globals.insertOne({
            _id: REACTIVE_TASK_META_DOC_ID,
            streamState: { startOperationTime },
            reconciliation: nest(true),
            tasks: nest(state),
        });
        await source.insertOne({ _id: 1, status: 'new' });

        expect(await deploy({ task, filter: { status: 'paid' } })).toBe(0);
        expect(errors).toEqual([]);
    });

    describe('scans after a change of the filter', () => {
        const DOCUMENTS = [
            { _id: 1, status: 'paid', tags: 'a', n: 1 },
            { _id: 2, status: 'new', tags: ['b', 'a'] },
            { _id: 3, status: 'new', n: 9 },
        ];

        it.each<[string, unknown, Options, number]>([
            ['the same expression', { $eq: ['$status', 'paid'] }, { filter: { $expr: { $eq: ['$status', 'paid'] } } }, 0],
            ['a query that selects the same documents', { $eq: [{ $ifNull: ['$status', null] }, 'paid'] }, { filter: { status: 'paid' } }, 0],
            ['a query that selects fewer documents', { $lt: [{ $ifNull: ['$n', null] }, 5] }, { filter: { n: { $lt: 5 } } }, 0],
            ['a query that selects more documents', { $eq: [{ $ifNull: ['$tags', null] }, 'a'] }, { filter: { tags: 'a' } }, 1],
            ['no filter before and now', {}, {}, 0],
            ['no filter any more', { $eq: ['$status', 'paid'] }, {}, 1],
            ['an expression that fails on a document', { $in: ['a', '$tags'] }, { filter: { status: 'paid' } }, 1],
            ['another watchProjection too', { $eq: ['$status', 'paid'] }, { filter: { status: 'paid' }, watchProjection: { n: 1 } }, 1],
            ['reconcileOnTriggerChange: false', { $eq: ['$tags', 'a'] }, { filter: { tags: 'a' }, evolution: { reconcileOnTriggerChange: false } }, 0],
        ])('%s', async (_, expression, options, expectedScans) => {
            await source.insertMany(DOCUMENTS);
            await writeStateOf2x(expression);

            expect(await deploy(options)).toBe(expectedScans);
            expect(await deploy(options)).toBe(0);
            expect(errors).toEqual([]);
        });

        it.each<[string, Options, Options, number]>([
            ['of a value', { filter: { size: { w: 1, h: 2 } } }, { filter: { size: { h: 2, w: 1 } } }, 1],
            ['of a query', { filter: { n: 9, status: 'new' } }, { filter: { status: 'new', n: 9 } }, 0],
            ['of a watchProjection', { watchProjection: { n: 1, status: 1 } }, { watchProjection: { status: 1, n: 1 } }, 0],
        ])('another order of the fields %s', async (_, before, after, expectedScans) => {
            await deploy(before);
            await source.insertMany([...DOCUMENTS, { _id: 4, size: { h: 2, w: 1 } }]);

            expect(await deploy(after)).toBe(expectedScans);
            if (expectedScans > 0) expect(await getPlannedIds()).toEqual([4]);
        });

        it('plans what the new filter selects in addition, and nothing twice', async () => {
            const evolution = { handlerVersion: 1 };
            expect(await deploy({ filter: { status: 'paid' }, evolution })).toBe(1);
            await source.insertMany(DOCUMENTS);
            await waitUntil(async () => (await tasks.countDocuments()) === 1);
            await tasks.updateMany({}, { $set: { status: 'completed', nextRunAt: null } });

            expect(await deploy({ filter: { tags: 'a' }, evolution })).toBe(1);
            expect(await tasks.find({ status: 'pending' }).toArray()).toEqual([expect.objectContaining({ sourceDocId: 2 })]);
            expect(await deploy({ filter: { status: 'paid' }, evolution })).toBe(0);
            expect(await tasks.countDocuments({ status: 'pending' })).toBe(1);
        });
    });

    it('scans everything when the position of 2.x is lost', async () => {
        await source.insertMany(range(3).map((_id) => ({ _id, status: 'paid' })));
        await writeStateOf2x({ $eq: ['$status', 'paid'] }, { streamState: { resumeToken: { _data: '8200' } } });

        await instance.cleanUpInstance();
        await init(true);
        await instance.mongodash.reactiveTask({ task: TASK, collection: 'items', debounce: 0, filter: { status: 'paid' }, handler: async () => {} });
        await instance.mongodash.startReactiveTasks();

        await waitUntil(async () => (await tasks.countDocuments()) === 3, { timeoutMs: 40000, message: 'everything is planned' });
    });
});
