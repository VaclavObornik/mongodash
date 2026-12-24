import { range } from 'lodash';
import { Collection, Document } from 'mongodb';
import { ReactiveTask } from '../../src';
import { getRealTime } from '../../src/getRealTime';
import { PLANNER_STATE_DOC_ID, REACTIVE_TASK_META_DOC_ID } from '../../src/reactiveTasks/ReactiveTaskTypes';
import { getNewInstance, waitUntil } from '../testHelpers';
import { isScan, waitForScan } from '../testHelpersReactive';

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

    beforeEach(() => init());
    afterEach(() => instance.cleanUpInstance());

    async function init({ keepDatabase = false } = {}): Promise<string[]> {
        const infos: string[] = [];
        errors = [];
        instance = getNewInstance();
        instance.setOnError((error) => errors.push(error.message));
        await instance.initInstance({ runCronTasks: false, reactiveTaskConcurrency: 0, onInfo: ({ message }) => infos.push(message) }, { keepDatabase });
        instance.mongodash._scheduler.updateInternalOptions({ minBatchIntervalMs: 10, lockHeartbeatMs: 100 });
        source = instance.mongodash.getCollection('items') as any;
        tasks = instance.mongodash.getCollection('items_tasks');
        globals = instance.mongodash.getCollection('_mongodash_globals') as any;
        return infos;
    }

    const isProbe = (pipeline: Document[]) => pipeline.some((stage) => stage.$limit === 1);
    const getProbes = () => jest.mocked(source.aggregate).mock.calls.filter(([pipeline]) => isProbe(pipeline!));

    /** Starts a new process on the same database and returns the number of its scans. */
    async function deploy({ task = TASK, ...options }: Options, probeError?: Error): Promise<number> {
        await instance.cleanUpInstance();
        const infos = await init({ keepDatabase: true });
        const original = source.aggregate.bind(source) as any;
        const aggregate = jest.spyOn(source, 'aggregate').mockImplementation((pipeline: any, aggregateOptions: any) => {
            const cursor = original(pipeline, aggregateOptions);
            return probeError && isProbe(pipeline) ? { toArray: () => Promise.reject(probeError) } : cursor;
        });
        await instance.mongodash.reactiveTask({ task, collection: 'items', debounce: 0, handler: async () => {}, ...options } as any);
        await instance.mongodash.startReactiveTasks();
        await waitForScan(infos);
        return aggregate.mock.calls.filter(([pipeline]) => isScan(pipeline)).length;
    }

    const readState = () => globals.findOne({ _id: PLANNER_STATE_DOC_ID });
    const readStateOf2x = () => globals.findOne({ _id: REACTIVE_TASK_META_DOC_ID });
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

    it('adopts the state of 2.x, and leaves it to 2.x except for the config of the leader and the version of the handler', async () => {
        const filter = { $eq: [{ $ifNull: ['$status', null] }, 'paid'] };
        await writeStateOf2x(filter);
        const stateOf2x = await readStateOf2x();

        expect(await deploy({ filter: { status: 'paid' }, evolution: { handlerVersion: 3 } })).toBe(0);
        expect(await deploy({ filter: { status: 'paid' }, task: 'other' })).toBe(1);

        const state = (await readState())!;
        expect(state).toMatchObject({
            reconciliation: { [TASK]: true, other: true },
            tasks: { [TASK]: { handlerVersion: 3 } },
            lastCleanupAt: LAST_CLEANUP,
            legacyMigratedCollections: ['items_tasks'],
        });
        expect(state).not.toHaveProperty('lock');
        await instance.cleanUpInstance();
        await init({ keepDatabase: true });
        const { signature } = (await readStateOf2x())!.tasks[TASK].triggerConfig;
        const configOf = (sign: string, handlerVersion: number) => ({
            triggerConfig: { filter: sign, watchProjection: {}, signature: sign, handlerVersion },
            handlerVersion,
        });
        expect(await readStateOf2x()).toEqual({
            ...stateOf2x,
            leaderRunCounter: expect.anything(),
            tasks: { [TASK]: configOf(signature, 3), other: configOf(expect.any(String) as any, 1) },
        });
    });

    it('leaves the config of the leader untouched for a task without a filter', async () => {
        await writeStateOf2x({}, { watchProjection: { a: 1, b: 1 } });

        expect(await deploy({ watchProjection: { b: 1, a: 1 } })).toBe(0);

        expect((await readStateOf2x())!.tasks[TASK].triggerConfig).toEqual({ filter: {}, watchProjection: { a: 1, b: 1 } });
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

    it('starts an interrupted scan of 2.x again, because 2.x has scanned with another filter', async () => {
        await source.insertMany([
            { _id: 1, tags: ['a'] },
            { _id: 2, tags: ['a'] },
        ]);
        // 2.x keeps the checkpoint by the name of the collection, which can also be the name of a task.
        await writeStateOf2x({ $eq: ['$tags', 'a'] }, { task: 'items' });
        const reconciliationState = { items: { lastId: 1, taskNames: ['items'], updatedAt: new Date() } };
        await globals.updateOne({ _id: REACTIVE_TASK_META_DOC_ID }, { $set: { reconciliationState }, $unset: { reconciliation: '' } });

        expect(await deploy({ task: 'items', filter: { tags: 'a' }, evolution: { reconcileOnTriggerChange: false } })).toBe(1);

        expect(await getPlannedIds()).toEqual([1, 2]);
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

    describe('after a leader of 2.x in between', () => {
        const OPTIONS: Options = { filter: { tags: 'a' } };
        const setConfigOf2x = (filter: Document) =>
            globals.updateOne({ _id: REACTIVE_TASK_META_DOC_ID }, { $set: { [`tasks.${TASK}.triggerConfig`]: { filter, watchProjection: {} } } });

        beforeEach(async () => {
            await source.insertMany([
                { _id: 1, tags: 'a' },
                { _id: 2, tags: ['b', 'a'] },
                { _id: 3, tags: ['a'] },
            ]);
            expect(await deploy(OPTIONS)).toBe(1);
            await tasks.updateMany({}, { $set: { status: 'completed', nextRunAt: null } });
        });

        it('plans again what 2.x has finished without a run or removed', async () => {
            await setConfigOf2x({ $eq: ['$tags', 'a'] });
            await tasks.updateOne({ sourceDocId: 2 }, { $set: { lastObservedValues: null } });
            await tasks.deleteOne({ sourceDocId: 3 });

            expect(await deploy(OPTIONS)).toBe(1);
            expect((await tasks.find({ status: 'pending' }).toArray()).map(({ sourceDocId }) => sourceDocId).sort()).toEqual([2, 3]);
            expect(await deploy(OPTIONS)).toBe(0);
            expect(errors).toEqual([]);
        });

        it('does not scan when 2.x has selected the same documents', async () => {
            await setConfigOf2x({ $gt: ['$tags', null] });
            expect(await deploy(OPTIONS)).toBe(0);
        });
    });

    describe('after a leader without the task in between', () => {
        const WITHOUT_SCAN: Options = { evolution: { reconcileOnTriggerChange: false } };

        it.each<[string, () => Promise<unknown>]>([
            [
                '3.x',
                async () => {
                    await deploy(WITHOUT_SCAN);
                    await deploy({ task: 'other' });
                    await source.insertOne({ _id: 1 });
                    await waitUntil(() => tasks.findOne({ task: 'other' }), { message: 'the leader has seen the change' });
                },
            ],
            [
                '2.x',
                async () => {
                    await source.insertOne({ _id: 1 });
                    await writeStateOf2x({});
                    await globals.updateOne({ _id: REACTIVE_TASK_META_DOC_ID }, { $unset: { [`tasks.${TASK}.triggerConfig`]: '' } });
                },
            ],
        ])('of %s, plans the changes of that time also with reconcileOnTriggerChange: false', async (_, leadWithoutTask) => {
            await leadWithoutTask();

            expect(await deploy(WITHOUT_SCAN)).toBe(1);
            expect(await tasks.distinct('sourceDocId', { task: TASK })).toEqual([1]);
            expect(await deploy(WITHOUT_SCAN)).toBe(0);
            expect(await deploy({ filter: { _id: 1 } })).toBe(0);
        });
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
            ['a config with a pattern that the driver cannot write', { $regexMatch: { input: '$status', regex: /^p/g } }, { filter: { status: /^p/g } }, 0],
            ['a time, because a document can start to match without a change', { $lt: ['$n', '$$NOW'] }, { filter: { status: 'paid' } }, 1],
            ['a time in the new filter', { $eq: ['$status', 'paid'] }, { filter: { status: 'paid', $expr: { $lt: ['$n', '$$NOW'] } } }, 1],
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

        it('never joins the old and the new filter in one query, because MongoDB 7 can crash on both together', async () => {
            const filter = { $jsonSchema: { maxProperties: 3 } };
            await deploy({ filter });
            await deploy({ filter: { $nor: [filter] } });

            const [[probe]] = getProbes();
            expect(probe!.map((stage) => Object.keys(stage)[0])).toEqual(['$match', '$limit', '$match', '$limit', '$match', '$limit', '$project']);
        });

        it('asks the database only once and for a short time, because the change stream is not open yet', async () => {
            await source.insertMany(DOCUMENTS);
            await writeStateOf2x({ $eq: ['$status', 'paid'] });

            expect(await deploy({ filter: { status: 'paid' } })).toBe(0);

            expect(getProbes().map(([, options]) => options!.maxTimeMS)).toEqual([2000]);
        });

        it('scans when the time for the answer is over', async () => {
            await source.insertMany(DOCUMENTS);
            await writeStateOf2x({ $eq: ['$status', 'paid'] });

            expect(await deploy({ filter: { status: 'paid' } }, Object.assign(new Error('operation exceeded time limit'), { code: 50 }))).toBe(1);
            expect(errors).toEqual([]);
        });

        it.each([
            ['asks in the rest of the time', 1500.5, 1],
            ['asks nothing more', 0, 0],
        ])('%s when all the questions together have taken long', async (_, restMs, expectedProbes) => {
            await deploy({ filter: { status: 'paid' } });
            const { taskPlannerInstance: planner } = instance.mongodash._scheduler as any;
            const taskDef = instance.mongodash._scheduler.getRegistry().getTask(TASK)!;
            planner.probesEndAt = getRealTime() + restMs;

            const needsScan = expectedProbes === 0;
            expect(await planner.selectsUnplannedDocuments(taskDef, taskDef.storedConfig)).toBe(needsScan);
            expect(getProbes()).toHaveLength(expectedProbes);
        });

        it('remembers a scan that reconcileOnTriggerChange: false has skipped, until a later change scans', async () => {
            await source.insertMany(DOCUMENTS);
            expect(await deploy({ filter: { status: 'paid' } })).toBe(1);
            const withoutScan = { evolution: { reconcileOnTriggerChange: false } };
            expect(await deploy({ filter: { status: { $in: ['paid', 'new'] } }, ...withoutScan })).toBe(0);
            expect(await deploy({ filter: { status: { $in: ['paid', 'new', 'old'] } }, ...withoutScan })).toBe(0);

            expect(await deploy({ filter: { status: 'new' } })).toBe(1);
            expect(await getPlannedIds()).toEqual([1, 2, 3]);
            expect(await deploy({ filter: { status: 'new', n: 9 } })).toBe(0);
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

    describe('with reprocess_all', () => {
        const withVersion = (handlerVersion: number): Options => ({ evolution: { handlerVersion, onHandlerVersionChange: 'reprocess_all' } });
        const getSharedVersion = async () => (await readStateOf2x())!.tasks[TASK].handlerVersion;

        beforeEach(async () => {
            await source.insertOne({ _id: 1 });
            await deploy(withVersion(1));
            await tasks.updateMany({}, { $set: { status: 'completed', nextRunAt: null } });
        });

        it.each([
            { own: 1, shared: 2, deployed: 2, resets: 0, sharedLater: 2 },
            { own: 2, shared: 1, deployed: 2, resets: 0, sharedLater: 2 },
            { own: 1, shared: 2, deployed: 3, resets: 1, sharedLater: 3 },
            { own: 2, shared: 3, deployed: 2, resets: 0, sharedLater: 3 },
        ])('version $deployed after $own on 3.x and $shared on 2.x resets $resets tasks', async ({ own, shared, deployed, resets, sharedLater }) => {
            const setVersion = (_id: string, version: number) => globals.updateOne({ _id }, { $set: { [`tasks.${TASK}.handlerVersion`]: version } });
            await setVersion(PLANNER_STATE_DOC_ID, own);
            await setVersion(REACTIVE_TASK_META_DOC_ID, shared);

            await deploy(withVersion(deployed));

            expect(await tasks.countDocuments({ status: 'pending' })).toBe(resets);
            expect(await getSharedVersion()).toBe(sharedLater);
        });

        it('stores the version of a new task for 2.x, which would run all its tasks again otherwise', async () => {
            expect(await getSharedVersion()).toBe(1);
        });
    });

    it('scans everything when the position of 2.x is lost', async () => {
        await source.insertMany(range(3).map((_id) => ({ _id, status: 'paid' })));
        await writeStateOf2x({ $eq: ['$status', 'paid'] }, { streamState: { resumeToken: { _data: '8200' } } });

        await instance.cleanUpInstance();
        await init({ keepDatabase: true });
        await instance.mongodash.reactiveTask({ task: TASK, collection: 'items', debounce: 0, filter: { status: 'paid' }, handler: async () => {} });
        await instance.mongodash.startReactiveTasks();

        await waitUntil(async () => (await tasks.countDocuments()) === 3, { timeoutMs: 40000, message: 'everything is planned' });
    });
});
