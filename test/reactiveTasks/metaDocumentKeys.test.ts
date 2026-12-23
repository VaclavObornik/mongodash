import { Collection, Db, Document, MongoClient } from 'mongodb';
import * as sinon from 'sinon';
import { ReactiveTask } from '../../src';
import { toMetaKey } from '../../src/reactiveTasks/metaDocumentKeys';
import { getConnectionString } from '../../tools/testingDatabase';
import { getNewInstance, waitUntil } from '../testHelpers';
import { createPlanningProbe, GlobalsRegistryDoc } from '../testHelpersReactive';

jest.setTimeout(60_000);

const GLOBALS_COLLECTION = '_mongodash_globals';
const META_DOC_ID = '_mongodash_planner_meta';

type TestTask = Partial<ReactiveTask<Document>> & { task: string; collection?: string };

describe('toMetaKey', () => {
    it.each(['orders', 'orders-sync', 'orders sync', 'a$b', 'a%b', '100%', 'žluť'])('keeps %j as it is', (name) => {
        expect(toMetaKey(name)).toBe(name);
    });

    it.each([
        ['orders.sync', 'orders%2Esync'],
        ['a..b', 'a%2E%2Eb'],
        ['.a', '%2Ea'],
        ['a.', 'a%2E'],
        ['$a', '%24a'],
        ['$', '%24'],
        ['a.$b', 'a%2E$b'],
        ['a%2E.b', 'a%252E%2Eb'],
        ['', '%'],
    ])('turns %j into %j', (name, key) => {
        expect(toMetaKey(name)).toBe(key);
    });
});

describe('Reactive tasks - names with special characters in the meta document', () => {
    let client: MongoClient;
    let db: Db;
    let globals: Collection<Document & { _id: string }>;
    let errors: Error[];
    let instances: ReturnType<typeof getNewInstance>[];

    beforeAll(async () => {
        client = new MongoClient(getConnectionString());
        await client.connect();
        db = client.db();
        globals = db.collection(GLOBALS_COLLECTION);
    });

    afterAll(() => client.close());

    beforeEach(async () => {
        errors = [];
        instances = [];
        await db.dropDatabase();
    });

    afterEach(async () => {
        for (const instance of instances) {
            await instance.cleanUpInstance();
        }
        sinon.restore();
    });

    async function boot(
        tasks: TestTask[],
        {
            prepare,
            batchSize,
            monitoring,
        }: { prepare?: (source: Collection) => Promise<void>; batchSize?: number; monitoring?: { pushIntervalMs: number } } = {},
    ) {
        const instance = getNewInstance();
        instances.push(instance);
        instance.setOnError((error) => errors.push(error));
        const { mongodash } = instance;
        const runs: string[] = [];
        await instance.initInstance({ globalsCollection: GLOBALS_COLLECTION, onInfo: () => {}, monitoring }, true);
        for (const definition of tasks) {
            await mongodash.reactiveTask({
                collection: 'documents',
                debounce: 0,
                handler: async ({ docId }) => {
                    runs.push(`${definition.task}:${docId}`);
                },
                ...definition,
            });
        }
        const { waitUntilSettled } = await createPlanningProbe(mongodash);
        mongodash._scheduler.updateInternalOptions({ minPollMs: 10, maxPollMs: 50, jitterMs: 1, ...(batchSize && { batchSize }) });

        const source = mongodash.getCollection(tasks[0].collection ?? 'documents');
        const aggregate = sinon.spy(source, 'aggregate');
        await prepare?.(source);
        await mongodash.startReactiveTasks();
        await waitUntilSettled();

        const scans = aggregate
            .getCalls()
            .map((call) => call.args[0] as Document[])
            .filter((pipeline) => pipeline.some((stage) => stage.$sort));
        return { instance, runs, scans };
    }

    async function deploy(...args: Parameters<typeof boot>) {
        const { instance, runs, scans } = await boot(...args);
        await instance.cleanUpInstance();
        return { runs: runs.sort(), scans };
    }

    const insertDocuments = (count: number, collection = 'documents') =>
        db.collection<{ _id: string }>(collection).insertMany(Array.from({ length: count }, (_, i) => ({ _id: `d${i + 1}` })));
    const readMetaDocument = () => globals.findOne({ _id: META_DOC_ID });
    const updateMetaDocument = (update: Document) => globals.updateOne({ _id: META_DOC_ID }, update, { upsert: true });

    const reprocessAll = (handlerVersion: number) => ({ handlerVersion, onHandlerVersionChange: 'reprocess_all' as const });

    it.each(['orders-sync', 'orders.sync', 'orders..sync', '.orders', 'orders.', '$orders', '$', 'orders.$[]', 'orders.0', ''])(
        'does not reprocess or reconcile again on a restart: %j',
        async (task) => {
            await insertDocuments(2);
            const definition = [{ task, evolution: reprocessAll(2) }];

            const first = await deploy(definition);
            expect(first.runs).toEqual([`${task}:d1`, `${task}:d2`]);

            const second = await deploy(definition);
            expect(second.runs).toEqual([]);
            expect(second.scans).toHaveLength(0);

            const upgraded = await deploy([{ task, evolution: reprocessAll(3) }]);
            expect(upgraded.runs).toEqual([`${task}:d1`, `${task}:d2`]);

            expect((await deploy([{ task, evolution: reprocessAll(3) }])).runs).toEqual([]);
            expect(errors).toEqual([]);
        },
    );

    it('keeps the state of tasks whose names are prefixes of each other apart', async () => {
        await insertDocuments(1);
        const definition = ['orders', 'orders.sync', 'orders.sync.eu'].map((task) => ({ task, evolution: reprocessAll(2) }));

        expect((await deploy(definition)).runs).toEqual(['orders.sync.eu:d1', 'orders.sync:d1', 'orders:d1']);
        expect((await deploy(definition)).runs).toEqual([]);

        definition[1].evolution = reprocessAll(3);
        expect((await deploy(definition)).runs).toEqual(['orders.sync:d1']);
        expect(errors).toEqual([]);
    });

    describe('documents written by 2.10.5', () => {
        const triggerConfig = { filter: {}, watchProjection: {} };

        async function getStreamPosition(): Promise<unknown> {
            const stream = db.watch([]);
            stream.on('change', () => {});
            const position = await new Promise((resolve) => stream.once('resumeTokenChanged', resolve));
            await stream.close();
            return position;
        }

        async function seedFinishedTask(task: string, handlerVersion: number, stored: Document = triggerConfig) {
            await insertDocuments(1);
            await db.collection('documents_tasks').insertOne({
                task,
                sourceDocId: 'd1',
                status: 'completed',
                attempts: 1,
                lastObservedValues: { _id: 'd1' },
                nextRunAt: null,
                createdAt: new Date(),
                updatedAt: new Date(),
            });
            await updateMetaDocument({
                $set: {
                    [`tasks.${task}.triggerConfig`]: stored,
                    [`tasks.${task}.handlerVersion`]: handlerVersion,
                    [`reconciliation.${task}`]: true,
                    'streamState.resumeToken': await getStreamPosition(),
                },
            });
        }

        it('leaves the stored state of an ordinary name untouched', async () => {
            await seedFinishedTask('orders-sync', 2);
            const before = await readMetaDocument();

            const { runs: handled, scans } = await deploy([{ task: 'orders-sync', evolution: reprocessAll(2) }]);

            expect(handled).toEqual([]);
            expect(scans).toHaveLength(0);
            const after = await readMetaDocument();
            expect(after!.tasks['orders-sync']).toEqual(before!.tasks['orders-sync']);
            expect(after!.reconciliation['orders-sync']).toBe(true);
        });

        it.each(['orders.sync', '$orders'])('takes over the state of %j without one more reprocessing', async (task) => {
            await seedFinishedTask(task, 2);

            const { runs: handled, scans } = await deploy([{ task, evolution: reprocessAll(2) }]);

            expect(handled).toEqual([]);
            expect(scans).toHaveLength(0);
            const { tasks, reconciliation } = (await readMetaDocument())!;
            expect(tasks[toMetaKey(task)]).toEqual({ triggerConfig, handlerVersion: 2 });
            expect(reconciliation[toMetaKey(task)]).toBe(true);
            expect(tasks.orders?.sync ?? tasks.$orders).toEqual({});
        });

        it('still reprocesses once when the upgrade also raises the handler version', async () => {
            await seedFinishedTask('orders.sync', 2);

            expect((await deploy([{ task: 'orders.sync', evolution: reprocessAll(3) }])).runs).toEqual(['orders.sync:d1']);
            expect((await deploy([{ task: 'orders.sync', evolution: reprocessAll(3) }])).runs).toEqual([]);
        });

        it('reconciles when the upgrade also changes the filter', async () => {
            await seedFinishedTask('orders.sync', 1, { filter: { $eq: ['$status', 'old'] }, watchProjection: {} });

            expect((await deploy([{ task: 'orders.sync' }])).scans).toHaveLength(1);
            expect((await deploy([{ task: 'orders.sync' }])).scans).toHaveLength(0);
        });

        it('does not take the state of "orders.sync" for the state of a new task "orders"', async () => {
            await seedFinishedTask('orders.sync', 1);
            const definition = [{ task: 'orders.sync' }, { task: 'orders', evolution: { reconcileOnTriggerChange: false } }];

            expect((await deploy(definition)).runs).toEqual(['orders:d1']);
            expect((await deploy(definition)).scans).toHaveLength(0);
        });

        it('does not repeat an upgrade after an old instance with the old handler version was the leader', async () => {
            await seedFinishedTask('orders.sync', 1);
            expect((await deploy([{ task: 'orders.sync', evolution: reprocessAll(2) }])).runs).toEqual(['orders.sync:d1']);

            await updateMetaDocument({
                $set: { 'tasks.orders.sync.triggerConfig': triggerConfig, 'tasks.orders.sync.handlerVersion': 1, 'reconciliation.orders.sync': true },
            });

            const { runs: handled, scans } = await deploy([{ task: 'orders.sync', evolution: reprocessAll(2) }]);
            expect(handled).toEqual([]);
            expect(scans).toHaveLength(0);
        });

        it('reconciles after an old instance with an old filter was the leader', async () => {
            await insertDocuments(1);
            await deploy([{ task: 'orders.sync' }]);

            await updateMetaDocument({
                $set: {
                    'tasks.orders.sync.triggerConfig': { filter: { $eq: ['$status', 'old'] }, watchProjection: {} },
                    'tasks.orders.sync.handlerVersion': 1,
                },
            });

            expect((await deploy([{ task: 'orders.sync' }])).scans).toHaveLength(1);
        });
    });

    describe.each(['shop-orders', 'shop.orders'])('reconciliation checkpoint of the collection "%s"', (collection) => {
        async function interruptScanAfterFirstDocument(definition: TestTask[]) {
            await insertDocuments(3, collection);
            await deploy(definition, {
                batchSize: 1,
                prepare: async (source) => {
                    (source.aggregate as sinon.SinonSpy).restore();
                    const aggregate = source.aggregate.bind(source);
                    sinon.stub(source, 'aggregate').callsFake((pipeline?: Document[], options?: Document) => {
                        if (pipeline?.[0].$match?._id?.$in?.includes('d2')) throw new Error('Simulated interruption');
                        return aggregate(pipeline, options);
                    });
                },
            });
            expect(errors.map((error) => error.message)).toEqual(['Simulated interruption']);
        }

        it('continues an interrupted scan', async () => {
            await interruptScanAfterFirstDocument([{ task: 'sync', collection }]);

            const { runs: handled, scans } = await deploy([{ task: 'sync', collection }]);

            expect(scans.map(([firstStage]) => firstStage)).toEqual([{ $match: { _id: { $gt: 'd1' } } }]);
            expect(handled).toEqual(['sync:d2', 'sync:d3']);
            expect((await readMetaDocument())!.reconciliationState).toEqual({});
        });

        it('starts from the beginning when the filter changed in the meantime', async () => {
            await interruptScanAfterFirstDocument([{ task: 'sync', collection, filter: { _id: { $ne: 'd1' } } as Document }]);

            expect((await deploy([{ task: 'sync', collection }])).runs).toEqual(['sync:d1', 'sync:d2', 'sync:d3']);
        });
    });

    it('stores metrics of tasks whose names start with "$"', async () => {
        await insertDocuments(1);
        await boot([{ task: '$orders' }], { monitoring: { pushIntervalMs: 50 } });
        const registries = db.collection<GlobalsRegistryDoc>(GLOBALS_COLLECTION);

        const labels = await waitUntil(async () => {
            const registry = await registries.findOne({ _id: 'reactive_tasks_metrics_registry' });
            const queueDepth = registry?.globalStats?.metrics.find(({ name }) => name === 'reactive_tasks_queue_depth');
            const duration = registry?.instances[0]?.metrics.find(({ name }) => name === 'reactive_tasks_duration_seconds');
            const names = [queueDepth, duration].map((metric) => new Set(metric?.values.map((value) => value.labels.task_name)));
            return names.every((set) => set.size > 0) && names.map((set) => [...set]);
        });

        expect(labels[0]).toEqual(expect.arrayContaining(['$orders']));
        expect(labels[1]).toEqual(expect.arrayContaining(['$orders']));
    });

    it('stores metrics of an instance whose id starts with "$"', async () => {
        const instance = getNewInstance();
        instances.push(instance);
        await instance.initInstance({ globalsCollection: GLOBALS_COLLECTION, runCronTasks: false }, true);
        const globals = instance.mongodash.getCollection<GlobalsRegistryDoc>(GLOBALS_COLLECTION);
        const { MetricsCollector } = require('../../src/reactiveTasks/MetricsCollector');
        const registry = instance.mongodash._scheduler.getRegistry();

        async function push(instanceId: string, isLeader: boolean) {
            const collector = new MetricsCollector(instanceId, registry, globals, { isLeader }, { enabled: true }, (error: Error) => errors.push(error));
            await collector.pushLocalMetrics();
        }
        await push('other', false);
        for (const isLeader of [false, true, true]) {
            await push('$pod', isLeader);
        }

        const stored = (await globals.findOne({ _id: 'reactive_tasks_metrics_registry' }))!;
        expect(stored.instances.map(({ id }) => id)).toEqual(['other', '$pod']);
        expect(stored.globalStats!.leaderId).toBe('$pod');
        expect(errors).toEqual([]);
    });
});
