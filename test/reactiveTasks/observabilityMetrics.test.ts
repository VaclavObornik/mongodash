import { noop } from 'lodash';
import { Document } from 'mongodb';
import { createSandbox } from 'sinon';
import { getNewInstance, waitUntil } from '../testHelpers';
import { getMetric, getMetricValue } from '../testHelpersReactive';

const GLOBAL_COLLECTION_NAME = '_mongodash_globals';

async function waitUntilLeader(scheduler: any): Promise<void> {
    await waitUntil(() => scheduler.leaderElector?.isLeader, { timeoutMs: 10000, message: 'this instance became the leader' });
}

/**
 * Iter 3: Integration coverage for the four event counters added in iter 4.
 *
 * Each test exercises a specific recording path end-to-end:
 *   leader_elections_total   – onBecomeLeader fires on startup
 *   stream_errors_total      – the change stream closes unexpectedly
 *   flush_failures_total     – batch planning throws and flushTaskBatch catches it
 *   lock_lost_total          – CAS renewal detects nextRunAt was changed by another actor
 */
describe('Reactive Task Observability Metrics', () => {
    let instance: ReturnType<typeof getNewInstance>;

    beforeEach(async () => {
        instance = getNewInstance();
    }, 10000);

    afterEach(async () => {
        await instance.cleanUpInstance();
    });

    const sandbox = createSandbox();
    afterEach(() => sandbox.verifyAndRestore());

    async function waitForCounter(name: string, labels: Record<string, string> = {}): Promise<void> {
        await waitUntil(
            async () => {
                const registry = await instance.mongodash.getPrometheusMetrics();
                const metric = getMetric(await registry!.getMetricsAsJSON(), name);
                return (getMetricValue(metric, labels, false)?.value ?? 0) >= 1;
            },
            { message: `${name} was incremented` },
        );
    }

    it('leader_elections_total increments when this instance becomes leader', async () => {
        await instance.initInstance({
            globalsCollection: GLOBAL_COLLECTION_NAME,
            onInfo: noop,
            monitoring: { enabled: true, scrapeMode: 'local' },
        });
        await instance.mongodash.reactiveTask({ collection: 'leads', task: 'leads', handler: async () => undefined });

        await instance.mongodash.startReactiveTasks();
        const scheduler = (instance.mongodash as any)._scheduler;

        try {
            await waitUntilLeader(scheduler);

            const registry = await instance.mongodash.getPrometheusMetrics();
            expect(registry).not.toBeNull();
            const json = await registry!.getMetricsAsJSON();

            const metric = getMetric(json, 'reactive_tasks_leader_elections_total');
            expect(getMetricValue(metric, {}).value).toBeGreaterThanOrEqual(1);
        } finally {
            await instance.mongodash.stopReactiveTasks();
        }
    }, 15000);

    it('stream_errors_total increments when the change stream closes unexpectedly', async () => {
        await instance.initInstance({
            globalsCollection: GLOBAL_COLLECTION_NAME,
            onInfo: noop,
            monitoring: { enabled: true, scrapeMode: 'local' },
        });

        const collection = instance.mongodash.getCollection('streamErrObsTask');
        await instance.mongodash.reactiveTask({
            collection,
            task: 'streamErrObsTask',
            handler: async () => {},
        });

        await instance.mongodash.startReactiveTasks();
        const scheduler = (instance.mongodash as any)._scheduler;

        try {
            await waitUntilLeader(scheduler);

            const planner = scheduler.taskPlannerInstance;
            expect(planner).toBeDefined();
            const stream = (planner as any).changeStream;
            expect(stream).not.toBeNull();

            await stream.close();

            await waitForCounter('reactive_tasks_stream_errors_total');
        } finally {
            await instance.mongodash.stopReactiveTasks();
        }
    }, 15000);

    it('flush_failures_total increments when executePlanningPipeline throws during a batch flush', async () => {
        instance.setOnError(noop);
        await instance.initInstance({
            globalsCollection: GLOBAL_COLLECTION_NAME,
            onInfo: noop,
            monitoring: { enabled: true, scrapeMode: 'local' },
        });

        const collection = instance.mongodash.getCollection('flushFailObsTask');
        await instance.mongodash.reactiveTask({
            collection,
            task: 'flushFailObsTask',
            handler: async () => {},
        });

        await instance.mongodash.startReactiveTasks();
        const scheduler = (instance.mongodash as any)._scheduler;

        try {
            await waitUntilLeader(scheduler);

            const planner = scheduler.taskPlannerInstance;
            expect(planner).toBeDefined();
            const ops = (planner as any).ops;

            // Fail the first planning call only; subsequent calls pass through so
            // the planner can recover after the forced stream restart.
            const origExecute: (...args: unknown[]) => Promise<unknown> = ops.executePlanningPipeline.bind(ops);
            let hasFailed = false;
            sandbox.stub(ops, 'executePlanningPipeline').callsFake(async (...args: unknown[]) => {
                if (!hasFailed) {
                    hasFailed = true;
                    throw new Error('Simulated flush failure');
                }
                return origExecute(...args);
            });

            // Insert a document so a change event arrives and triggers a batch flush
            await collection.insertOne({ _id: 'flush-fail-trigger' } as Document);

            await waitForCounter('reactive_tasks_flush_failures_total');
        } finally {
            await instance.mongodash.stopReactiveTasks();
        }
    }, 15000);

    it('queue-gauge refresh is scoped per collection - one collection cannot erase another collection series', async () => {
        instance.setOnError(noop);
        await instance.initInstance({
            globalsCollection: GLOBAL_COLLECTION_NAME,
            onInfo: noop,
            monitoring: { enabled: true, scrapeMode: 'local' },
        });

        const colA = instance.mongodash.getCollection('queueGaugeColA');
        const colB = instance.mongodash.getCollection('queueGaugeColB');
        await instance.mongodash.reactiveTask({ collection: colA, task: 'queueGaugeTaskA', handler: async () => {} });
        await instance.mongodash.reactiveTask({ collection: colB, task: 'queueGaugeTaskB', handler: async () => {} });

        await instance.mongodash.startReactiveTasks();
        const scheduler = (instance.mongodash as any)._scheduler;

        try {
            await waitUntilLeader(scheduler);

            await colA.insertOne({ _id: 'a1' } as Document);
            await colB.insertOne({ _id: 'b1' } as Document);

            // Both task records must exist before the stats query can emit rows.
            const tasksA = instance.mongodash.getCollection('queueGaugeColA_tasks');
            const tasksB = instance.mongodash.getCollection('queueGaugeColB_tasks');
            await waitUntil(async () => (await tasksA.countDocuments()) >= 1 && (await tasksB.countDocuments()) >= 1, { timeoutMs: 10000 });

            const scrapeQueueDepth = async () => {
                const registry = await instance.mongodash.getPrometheusMetrics();
                expect(registry).not.toBeNull();
                const json = await registry!.getMetricsAsJSON();
                return getMetric(json, 'reactive_tasks_queue_depth');
            };

            // Baseline scrape: both collections' series are present.
            await waitUntil(
                async () => {
                    const metric = await scrapeQueueDepth();
                    return (
                        getMetricValue(metric, { task_name: 'queueGaugeTaskA' }, false) !== undefined &&
                        getMetricValue(metric, { task_name: 'queueGaugeTaskB' }, false) !== undefined
                    );
                },
                { timeoutMs: 10000, message: 'both queue_depth series should appear' },
            );

            // Make collection B's stats refresh fail from now on.
            const entries = scheduler.getRegistry().getAllEntries();
            const entryB = entries.find((e: any) => e.tasksCollection.collectionName === 'queueGaugeColB_tasks');
            expect(entryB).toBeDefined();
            sandbox.stub(entryB.repository, 'getStatistics').rejects(new Error('Simulated stats failure'));

            // A's refresh succeeds and rewrites A; B's failure must leave B's
            // previous (stale) series in place instead of erasing it.
            const metric = await scrapeQueueDepth();
            expect(getMetricValue(metric, { task_name: 'queueGaugeTaskA' }, false)).toBeDefined();
            expect(getMetricValue(metric, { task_name: 'queueGaugeTaskB' }, false)).toBeDefined();
        } finally {
            await instance.mongodash.stopReactiveTasks();
        }
    }, 30000);

    describe('queue depth and lag of records that this instance did not write', () => {
        const createRecords = (count: number, task: string, status: string, ageMs = 0) =>
            Array.from({ length: count }, (_, i) => ({
                task,
                sourceDocId: `${status}${i}`,
                status,
                dueAt: new Date(Date.now() - ageMs),
                nextRunAt: new Date(Date.now() + 3600_000),
            }));

        async function scrapeQueue(taskName: string) {
            const registry = await instance.mongodash.getPrometheusMetrics();
            const json = await registry!.getMetricsAsJSON();
            const valuesOf = (name: string) => getMetric(json, name).values.filter(({ labels }) => labels.task_name === taskName);
            return {
                depth: Object.fromEntries(valuesOf('reactive_tasks_queue_depth').map(({ labels, value }) => [labels.status, value])),
                lag: valuesOf('reactive_tasks_global_lag_seconds').map(({ value }) => Math.floor(value / 60)),
            };
        }

        beforeEach(async () => {
            await instance.initInstance({ onInfo: noop, monitoring: { enabled: true, scrapeMode: 'local' } });
            await instance.mongodash.reactiveTask({ collection: 'orders', task: 'sendOrder', handler: async () => {} });
            await instance.mongodash.reactiveTask({ collection: 'invoices', task: 'sendInvoice', handler: async () => {} });
            await instance.mongodash.startReactiveTasks();
            await waitUntilLeader(instance.mongodash._scheduler);
        });

        it('are never older than the records of a task that is not registered any more', async () => {
            const records = instance.mongodash.getCollection('orders_tasks');
            await records.insertMany(createRecords(5, 'removedTask', 'pending', 2 * 60_000));
            expect(await scrapeQueue('removedTask')).toEqual({ depth: { pending: 5 }, lag: [2] });

            await records.updateMany({ task: 'removedTask' }, { $set: { status: 'completed' } });
            expect(await scrapeQueue('removedTask')).toEqual({ depth: { completed: 5 }, lag: [] });

            await records.deleteMany({ task: 'removedTask' });
            expect(await scrapeQueue('removedTask')).toEqual({ depth: {}, lag: [] });
        });

        it('count the records of a moved task in both collections, and the oldest one gives the lag', async () => {
            const [older, newer] = [7 * 60_000, 3 * 60_000];
            await instance.mongodash
                .getCollection('orders_tasks')
                .insertMany([
                    ...createRecords(2, 'sendInvoice', 'pending', older),
                    ...createRecords(4, 'sendInvoice', 'completed'),
                    ...createRecords(1, 'sendOrder', 'pending', newer),
                ]);
            await instance.mongodash
                .getCollection('invoices_tasks')
                .insertMany([...createRecords(3, 'sendInvoice', 'pending', newer), ...createRecords(1, 'sendOrder', 'pending', older)]);

            expect(await scrapeQueue('sendInvoice')).toEqual({ depth: { pending: 5, completed: 4 }, lag: [7] });
            expect(await scrapeQueue('sendOrder')).toEqual({ depth: { pending: 2 }, lag: [7] });
        });
    });

    it('lock_lost_total{task_name} increments when CAS renewal detects the visibility lock was stolen', async () => {
        await instance.initInstance({
            globalsCollection: GLOBAL_COLLECTION_NAME,
            onInfo: noop,
            monitoring: { enabled: true, scrapeMode: 'local' },
            // Renewal fires every visibilityTimeoutMs / 5.
            visibilityTimeoutMs: 1000,
        });

        let taskStarted = false;
        let releaseHandler: () => void = noop;
        const handlerGate = new Promise<void>((r) => {
            releaseHandler = r;
        });

        const collection = instance.mongodash.getCollection('lockLostObsTask');
        await instance.mongodash.reactiveTask({
            collection,
            task: 'lockLostObsTask',
            handler: async () => {
                taskStarted = true;
                await handlerGate;
            },
        });

        await instance.mongodash.startReactiveTasks();

        try {
            // Trigger task creation
            await collection.insertOne({ _id: 'lock-lost-trigger' } as Document);

            // Wait for the handler to begin executing
            await waitUntil(() => taskStarted, { message: 'the handler started' });

            // Overwrite nextRunAt in the tasks document so the CAS renewal sees
            // a value different from the one it wrote and fires onLockLost.
            const tasksCol = instance.mongodash.getCollection('lockLostObsTask_tasks');
            await tasksCol.updateOne({ sourceDocId: 'lock-lost-trigger' }, { $set: { nextRunAt: new Date(Date.now() + 99999) } });

            await waitForCounter('reactive_tasks_lock_lost_total', { task_name: 'lockLostObsTask' });
        } finally {
            releaseHandler();
            await instance.mongodash.stopReactiveTasks();
        }
    }, 20000);
});
