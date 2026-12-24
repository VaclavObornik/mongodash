import _debug from 'debug';
import { find, noop, some, times } from 'lodash';
import { Document } from 'mongodb';
import type { Registry } from 'prom-client';
import * as sinon from 'sinon';
import { createSandbox } from 'sinon';
import { MetricsCollector } from '../../src/reactiveTasks/MetricsCollector';
import { createReusableWaitableStub, getNewInstance, waitUntil } from '../testHelpers';
import { shiftClientClock } from '../testHelpersClock';
import { assertMetricValue, getMetric, getMetricValue, GlobalsRegistryDoc } from '../testHelpersReactive';

const debug = _debug('mongodash:reactiveTasks:monitoring:test');
const GLOBAL_COLLECTION_NAME = '_mongodash_globals';

describe('Reactive Task Monitoring', () => {
    let instance: ReturnType<typeof getNewInstance>;
    let otherInstances: ReturnType<typeof getNewInstance>[] = [];

    beforeEach(async () => {
        instance = getNewInstance();
        otherInstances = [];
    }, 10000);

    afterEach(async () => {
        await instance.cleanUpInstance();
        for (const inst of otherInstances) {
            await inst.cleanUpInstance();
        }
    });

    const sandbox = createSandbox();
    afterEach(() => sandbox.verifyAndRestore());

    async function scrape(scraped = instance) {
        const registry = await scraped.mongodash.getPrometheusMetrics();
        return (await registry?.getMetricsAsJSON()) ?? [];
    }

    /** Scrapes until the metric has a value for the labels, returns that value and the whole scrape. */
    async function waitForMetricValue(name: string, labels: Record<string, string>, minValue = 0) {
        return waitUntil(
            async () => {
                const json = await scrape();
                const metric = find(json, { name });
                const value = metric && getMetricValue(metric, labels, false)?.value;
                return value !== undefined && value >= minValue && { json, value };
            },
            { message: `${name} ${JSON.stringify(labels)} >= ${minValue}` },
        );
    }

    it('should collect execution metrics', async () => {
        instance.setOnError(noop);
        // ... (setup code unchanged)
        // Enable monitoring with fast push interval
        await instance.initInstance({
            globalsCollection: GLOBAL_COLLECTION_NAME,
            onInfo: noop,
            monitoring: {
                enabled: true,
                pushIntervalMs: 100, // fast push
                scrapeMode: 'local',
            },
        });
        const collection = instance.mongodash.getCollection('monitoringTasks');

        const { stub: handler, waitForNextCall } = createReusableWaitableStub(async (context: any) => {
            const doc = await context.getDocument();
            debug('Processing task ', JSON.stringify(doc, null, 2));
            if (doc.shouldFail) {
                throw new Error('Task failed');
            }
        });

        await instance.mongodash.reactiveTask({
            collection,
            task: 'monitoringTask',
            handler,
            debounce: 0,
            retryPolicy: { type: 'linear', interval: '100ms' },
        });

        await instance.mongodash.startReactiveTasks();

        try {
            // 1. Success Task
            await collection.insertOne({ _id: 'docSuccess' } as Document);
            await waitForNextCall();

            // 2. Failure Task
            await collection.insertOne({ _id: 'docFail', shouldFail: true } as Document);
            await waitForNextCall();

            await waitForMetricValue('reactive_tasks_duration_seconds', { task_name: 'monitoringTask', status: 'failed', le: '+Inf' }, 1);
            const { json } = await waitForMetricValue('reactive_tasks_retries_total', { task_name: 'monitoringTask' }, 1);

            // Histogram buckets are cumulative. '+Inf' bucket contains the total count.
            assertMetricValue(json, 'reactive_tasks_duration_seconds', { task_name: 'monitoringTask', status: 'success', le: '+Inf' }, 1);

            // Check Queue Depth/Lag presence
            expect(find(json, { name: 'reactive_tasks_queue_depth' })).toBeDefined();
            expect(find(json, { name: 'reactive_tasks_global_lag_seconds' })).toBeDefined();
            expect(find(json, { name: 'reactive_tasks_change_stream_lag_seconds' })).toBeDefined();
        } finally {
            await instance.mongodash.stopReactiveTasks();
        }
    }, 25000);

    it('should report queue depth and global lag', async () => {
        await instance.initInstance({
            globalsCollection: GLOBAL_COLLECTION_NAME,
            onInfo: noop,
            monitoring: {
                enabled: true,
                pushIntervalMs: 100,
                scrapeMode: 'local',
            },
        });
        const collection = instance.mongodash.getCollection('lagTasks');

        // Handler that blocks to build up lag/queue
        const { stub: handler, waitForNextCall: _waitForNextCall } = createReusableWaitableStub(async (_context: any) => {
            // Processing...
        });

        await instance.mongodash.reactiveTask({
            collection,
            task: 'lagTask',
            handler,
            debounce: 5000, // Debounce to keep it pending for a while? Or just don't process?
            // If we want to simulate lag, we can just insert and NOT start the scheduler immediately,
            // or start it but the task is scheduled in the future?
            // But monitoring lag is "Now - ScheduledAt".
            // If I insert now, ScheduledAt is Now + debounce.
            // If debounce is 0, ScheduledAt is Now.
            // If handler is slow or concurrency is full, we get lag.
        });

        // Strategy: Create task directly in DB with past ScheduledAt.
        await instance.mongodash.startReactiveTasks();

        const tasksCollection = instance.mongodash.getCollection<{
            task: string;
            sourceDocId: string;
            status: string;
            // nextRunAt/dueAt are standard fields now
            nextRunAt: Date | null;
            dueAt: Date;
            // But here we are defining a generic type for collection.
            createdAt: Date;
            updatedAt: Date;
            attempts: number;
        }>('lagTasks_tasks');
        await tasksCollection.insertOne({
            task: 'lagTask',
            sourceDocId: 'stuck_doc',
            status: 'pending',
            nextRunAt: new Date(Date.now() + 10000), // Locked in future (simulating processing lock expiration or future run)
            // For lag calculation, we need dueAt. Use 5s ago.
            dueAt: new Date(Date.now() - 5000),
            createdAt: new Date(),
            updatedAt: new Date(),
            attempts: 0,
        });

        const { json } = await waitForMetricValue('reactive_tasks_queue_depth', { task_name: 'lagTask', status: 'pending' });
        assertMetricValue(json, 'reactive_tasks_queue_depth', { task_name: 'lagTask', status: 'pending' }, 1);

        // Global Lag - should be at least 5s
        const lagValue = getMetricValue(getMetric(json, 'reactive_tasks_global_lag_seconds'), { task_name: 'lagTask' });
        expect(lagValue.value).toBeGreaterThanOrEqual(5);
        await instance.mongodash.stopReactiveTasks();
    });

    it('should return null when monitoring is disabled', async () => {
        await instance.initInstance({ globalsCollection: GLOBAL_COLLECTION_NAME, monitoring: { enabled: false } });
        // Even if we try to scrape
        const registry = await instance.mongodash.getPrometheusMetrics();
        expect(registry).toBeNull();
    });

    // --- SCENARIO: K8s / Pod Monitor (Local Metrics) ---
    it('should return the metrics of the scraped instance in local mode', async () => {
        await instance.initInstance({ globalsCollection: GLOBAL_COLLECTION_NAME, monitoring: { enabled: true, scrapeMode: 'local' } });

        const { stub: handler, waitForNextCall } = createReusableWaitableStub(async (_context: any) => {});

        await instance.mongodash.reactiveTask({
            collection: instance.mongodash.getCollection('instanceTask'),
            task: 'localInstanceTask',
            debounce: 0,
            handler,
        });
        await instance.mongodash.getCollection<GlobalsRegistryDoc>(GLOBAL_COLLECTION_NAME).insertOne({
            _id: 'reactive_tasks_metrics_registry',
            instances: [
                { id: 'other', lastSeen: new Date(), metrics: [{ name: 'other_metric', type: 'counter', help: 'h', aggregator: 'sum', values: [] }] as any },
            ],
        });
        await instance.mongodash.startReactiveTasks();
        await instance.mongodash.getCollection('instanceTask').insertOne({});

        await waitForNextCall(5000);

        const { json } = await waitForMetricValue('reactive_tasks_duration_seconds', { task_name: 'localInstanceTask', le: '+Inf' }, 1);
        expect(find(json, { name: 'other_metric' })).toBeUndefined();

        await instance.mongodash.stopReactiveTasks();
    });

    // --- SCENARIO: K8s / Leader Global Stats ---
    it('should include Global Stats for Leader in local mode', async () => {
        await instance.initInstance({ globalsCollection: GLOBAL_COLLECTION_NAME, monitoring: { enabled: true, pushIntervalMs: 100, scrapeMode: 'local' } });
        await instance.mongodash.reactiveTask({
            collection: 'k8sTask',
            task: 'k8sTask',
            handler: async (_context: any) => {},
        });

        await instance.mongodash.startReactiveTasks();

        const scheduler = (instance.mongodash as any)._scheduler;
        expect(scheduler.leaderElector.isLeader).toBe(true);

        const registry = await instance.mongodash.getPrometheusMetrics();
        expect(registry).not.toBeNull();
        const metrics = await registry!.metrics();

        // Expectation: Should contain Global Metrics
        expect(metrics).toContain('reactive_tasks_queue_depth');
        expect(metrics).toContain('reactive_tasks_global_lag_seconds');
    });

    it('reads the queue only once for a scrape of the leader in local mode', async () => {
        await instance.initInstance({ globalsCollection: GLOBAL_COLLECTION_NAME, monitoring: { enabled: true, scrapeMode: 'local' } });
        await instance.mongodash.reactiveTask({ collection: 'k8sTask', task: 'k8sTask', handler: async () => {} });
        await instance.mongodash.startReactiveTasks();
        const [{ repository }] = (instance.mongodash as any)._scheduler.getRegistry().getAllEntries();
        const readQueue = sandbox.spy(repository, 'getStatistics');

        const registry = await instance.mongodash.getPrometheusMetrics();
        expect(await registry!.metrics()).toContain('reactive_tasks_queue_depth');

        expect(readQueue.callCount).toBe(1);
    });

    // --- SCENARIO: K8s / Follower Local Stats ---
    it('should NOT include Global Stats for Follower in local mode', async () => {
        await instance.initInstance({ globalsCollection: GLOBAL_COLLECTION_NAME, monitoring: { enabled: true, pushIntervalMs: 100, scrapeMode: 'local' } });
        await instance.mongodash.startReactiveTasks();

        const scheduler = (instance.mongodash as any)._scheduler;
        // Mock Not-Leader
        sinon.stub(scheduler.leaderElector, 'isLeader').get(() => false);

        const registry = await instance.mongodash.getPrometheusMetrics();
        const metrics = await registry!.metrics();

        expect(metrics).not.toContain('reactive_tasks_queue_depth');
    });

    it('should track reconciliation timestamp', async () => {
        await instance.initInstance({
            globalsCollection: GLOBAL_COLLECTION_NAME,
            monitoring: { enabled: true, pushIntervalMs: 100, scrapeMode: 'local', readPreference: 'primary' },
        });

        // Register a dummy task so planner starts (optimization prevents start with 0 tasks)
        await instance.mongodash.reactiveTask({
            collection: 'dummy',
            task: 'dummy',
            handler: async (_context: any) => {},
        });

        const startedAt = Date.now();
        await instance.mongodash.startReactiveTasks(); // the first reconciliation is over once it resolves
        const reconciledBefore = Date.now();

        const json = await scrape();
        const timestampMetric = getMetric(json, 'reactive_tasks_last_reconciliation_timestamp_seconds');
        const val = getMetricValue(timestampMetric, {});
        expect(val.value).toBeGreaterThanOrEqual(startedAt / 1000);
        expect(val.value).toBeLessThanOrEqual(reconciledBefore / 1000);

        await instance.mongodash.stopReactiveTasks();
    });

    it('does not report the last reconciliation and the change stream lag while they are not known', async () => {
        let readPlannerState: () => Promise<object | null> = () => Promise.reject(new Error('no primary'));
        const collector = new MetricsCollector(
            'leader',
            { getAllEntries: () => [] } as any,
            { findOne: () => readPlannerState() } as any,
            { isLeader: true } as any,
            { enabled: true, scrapeMode: 'local' },
            noop,
        );
        const readGauges = async () => {
            const registry = (await collector.getPrometheusMetrics()) as Registry;
            const json = await registry.getMetricsAsJSON();
            const names = ['reactive_tasks_last_reconciliation_timestamp_seconds', 'reactive_tasks_change_stream_lag_seconds'];
            return names.map((name) => getMetric(json, name).values.map(({ value }) => value));
        };

        expect(await readGauges()).toEqual([[], []]);

        readPlannerState = async () => null;
        expect(await readGauges()).toEqual([[], []]);

        readPlannerState = async () => ({ lastReconciledAt: new Date(5000), streamState: { lastClusterTime: new Date(Date.now() + 60_000) } });
        expect(await readGauges()).toEqual([[5], [0]]);

        readPlannerState = async () => ({});
        expect(await readGauges()).toEqual([[], []]);
    });

    it('should handle mixed task statuses correctly', async () => {
        instance.setOnError(noop);
        await instance.initInstance({ globalsCollection: GLOBAL_COLLECTION_NAME, monitoring: { enabled: true, pushIntervalMs: 100, scrapeMode: 'local' } });
        const collection = instance.mongodash.getCollection('mixedTask');

        await instance.mongodash.reactiveTask({
            collection,
            task: 'mixedTask',
            debounce: 0,
            handler: async (context: any) => {
                const doc = await context.getDocument();
                if (doc._id === 'f1') throw new Error('fail');
            },
            retryPolicy: { type: 'linear', interval: '10ms' }, // fast retry
        });
        await instance.mongodash.startReactiveTasks();

        // 1 Success
        await collection.insertOne({ _id: 's1' } as Document);

        // 1 Fail
        await collection.insertOne({ _id: 'f1' } as Document);

        for (const status of ['success', 'failed']) {
            await waitForMetricValue('reactive_tasks_duration_seconds', { task_name: 'mixedTask', status, le: '+Inf' }, 1);
        }

        await instance.mongodash.stopReactiveTasks();
    });

    // --- Deep Edge Case Tests ---

    it('the leader removes the old entries of version 2.x and adds none', async () => {
        await instance.initInstance({ globalsCollection: GLOBAL_COLLECTION_NAME, monitoring: { enabled: true, pushIntervalMs: 500 } });
        const globals = instance.mongodash.getCollection<GlobalsRegistryDoc>(GLOBAL_COLLECTION_NAME);
        await globals.insertOne({
            _id: 'reactive_tasks_metrics_registry',
            instances: [
                { id: 'stopped', lastSeen: new Date(Date.now() - 12000), metrics: [] },
                { id: 'running', lastSeen: new Date(Date.now() - 5000), metrics: [] },
            ],
        });

        await instance.mongodash.startReactiveTasks();

        const { instances } = await waitUntil(async () => {
            const doc = await globals.findOne({ _id: 'reactive_tasks_metrics_registry' });
            return doc?.globalStats && doc;
        });
        expect(instances.map(({ id }) => id)).toEqual(['running']);
    });

    it('should answer every one of several concurrent scrapes in cluster mode', async () => {
        await instance.initInstance({ globalsCollection: GLOBAL_COLLECTION_NAME, monitoring: { enabled: true } });
        await instance.mongodash.startReactiveTasks();

        const answers = await Promise.all(times(10, () => scrape()));
        answers.forEach((metrics) => expect(getMetric(metrics, 'reactive_tasks_queue_depth')).toBeDefined());
    });

    it('should return the queue in cluster mode when the registry document is missing', async () => {
        await instance.initInstance({ globalsCollection: GLOBAL_COLLECTION_NAME, monitoring: { enabled: true, scrapeMode: 'cluster' } });
        await instance.mongodash.startReactiveTasks();

        const globalsCollection = instance.mongodash.getCollection<GlobalsRegistryDoc>(GLOBAL_COLLECTION_NAME);

        // The first push would create the document again.
        await waitUntil(() => globalsCollection.findOne({ _id: 'reactive_tasks_metrics_registry' }), { message: 'the first push' });
        await globalsCollection.deleteOne({ _id: 'reactive_tasks_metrics_registry' });

        expect(getMetric(await scrape(), 'reactive_tasks_queue_depth')).toBeDefined();
    });

    // --- Metric Accuracy Tests ---

    it('should report exact metric values for retries', async () => {
        instance.setOnError(noop);
        await instance.initInstance({
            globalsCollection: GLOBAL_COLLECTION_NAME,
            monitoring: { enabled: true, scrapeMode: 'local' },
        });
        const collection = instance.mongodash.getCollection('retryAccuracyTask');

        let failureCount = 0;
        const handler = async (_context: any) => {
            if (failureCount < 2) {
                failureCount++;
                throw new Error('Retry me');
            }
        };

        await instance.mongodash.reactiveTask({
            collection,
            task: 'retryAccuracyTask',
            debounce: 0,
            handler,
            retryPolicy: { type: 'linear', interval: '10ms' },
        });

        await instance.mongodash.startReactiveTasks();

        await collection.insertOne({ _id: 'r1' } as any);

        const { value } = await waitForMetricValue('reactive_tasks_retries_total', { task_name: 'retryAccuracyTask' }, 2);
        expect(value).toBe(2);

        await instance.mongodash.stopReactiveTasks();
    });

    // --- E2E Cluster Monitoring Test ---

    it('should correctly aggregate metrics and handle Global Stats in a multi-instance cluster', async () => {
        // 1. Initialize Instance 1 with explicit instanceId
        await instance.initInstance({
            globalsCollection: GLOBAL_COLLECTION_NAME,
            monitoring: { enabled: true, scrapeMode: 'cluster', pushIntervalMs: 100 },
            instanceId: 'instance-1',
        });

        // 2. Initialize Instance 2 with explicit instanceId
        const instance2 = getNewInstance();
        otherInstances.push(instance2);
        await instance2.initInstance(
            {
                globalsCollection: GLOBAL_COLLECTION_NAME,
                monitoring: { enabled: true, scrapeMode: 'cluster', pushIntervalMs: 100 },
                instanceId: 'instance-2',
            },
            true, // skipClean = true
        );

        // 3. Define tasks for both
        const collection = instance.mongodash.getCollection('e2eTask');

        await instance.mongodash.reactiveTask({ collection, task: 'e2eTask', handler: async () => {} });
        await instance2.mongodash.reactiveTask({ collection: 'e2eTask', task: 'e2eTask', handler: async () => {} });

        // 4. Start both
        await instance.mongodash.startReactiveTasks();
        await instance2.mongodash.startReactiveTasks();

        // 5. The first instance won the election, both took part in it
        const sched1 = (instance.mongodash as any)._scheduler;
        const sched2 = (instance2.mongodash as any)._scheduler;

        const leader1 = sched1.leaderElector.isLeader;
        const leader2 = sched2.leaderElector.isLeader;

        expect(leader1 || leader2).toBe(true);
        expect(leader1 && leader2).toBe(false); // Only one leader

        const leaderInstance = leader1 ? instance : instance2;
        const followerInstance = leader1 ? instance2 : instance;

        // 6. Generate Load - insert 2 docs
        await collection.insertOne({ _id: 'doc1' } as any);
        await collection.insertOne({ _id: 'doc2' } as any);

        // Wait for processing (poll for completion)
        const tasksCol = instance.mongodash.getCollection('e2eTask_tasks');
        await waitUntil(async () => (await tasksCol.countDocuments({ status: 'completed' })) >= 2, { timeoutMs: 15000, message: 'both tasks completed' });

        // 8. Scrape Leader and verify VALUES
        // The tasks may have run on the follower, which pushes its metrics every 100ms.
        const leaderJson = await waitUntil(
            async () => {
                const json = await scrape(leaderInstance);
                const duration = find(json, { name: 'reactive_tasks_duration_seconds' });
                return some(duration?.values, (v) => v.value > 0) && json;
            },
            { message: 'the leader serves the durations of the tasks' },
        );

        // Leader should have Global Stats
        const queueDepth = find(leaderJson, { name: 'reactive_tasks_queue_depth' });
        expect(queueDepth).toBeDefined();

        const globalLag = find(leaderJson, { name: 'reactive_tasks_global_lag_seconds' });
        expect(globalLag).toBeDefined();

        // 9. Scrape Follower and verify
        const followerJson = await waitUntil(
            async () => {
                const followerRegistry = await followerInstance.mongodash.getPrometheusMetrics();
                const json = await followerRegistry!.getMetricsAsJSON();
                return find(json, { name: 'reactive_tasks_queue_depth' }) ? json : null;
            },
            { message: 'the follower serves the global stats' },
        );

        // Follower should now include Global Stats too: the leader pushes them
        // to the registry doc on each interval, and the follower reads them
        // there. Freshness is bounded by GLOBAL_STATS_STALE_MULTIPLIER *
        // pushIntervalMs (2 * 100ms = 200ms in this test).
        expect(find(followerJson, { name: 'reactive_tasks_queue_depth' })).toBeDefined();
        expect(find(followerJson, { name: 'reactive_tasks_global_lag_seconds' })).toBeDefined();

        // Follower should have Duration metrics (aggregated from all instances including itself)
        const followerDuration = find(followerJson, { name: 'reactive_tasks_duration_seconds' });
        expect(followerDuration).toBeDefined();

        await instance.mongodash.stopReactiveTasks();
        await instance2.mongodash.stopReactiveTasks();
    }, 30000);

    // --- Cluster Mode Tests (Explicit Roles) ---

    it('should return aggregated metrics + computed Global Stats when in Cluster Mode as Leader', async () => {
        // Cluster mode is default
        await instance.initInstance({
            globalsCollection: GLOBAL_COLLECTION_NAME,
            monitoring: { enabled: true, scrapeMode: 'cluster' },
        });

        // We need to be Leader to generate Global Stats
        // And we are the only instance, so we are Leader.

        await instance.mongodash.startReactiveTasks();

        const scheduler = (instance.mongodash as any)._scheduler;
        expect(scheduler.leaderElector.isLeader).toBe(true);

        const registry = await instance.mongodash.getPrometheusMetrics();
        expect(registry).toBeDefined();

        const json = await registry!.getMetricsAsJSON();

        // Should include Global Stats because we are Leader
        expect(find(json, { name: 'reactive_tasks_queue_depth' })).toBeDefined();
        expect(find(json, { name: 'reactive_tasks_global_lag_seconds' })).toBeDefined();

        // Should also include Local metrics (even if empty/zero)
        expect(find(json, { name: 'reactive_tasks_duration_seconds' })).toBeDefined();

        await instance.mongodash.stopReactiveTasks();
    });

    it('should return aggregated metrics (including external Global Stats) when in Cluster Mode as Follower', async () => {
        // Single-instance cluster: the instance becomes Leader on start
        // and MetricsCollector.start() pushes both local metrics and the
        // fresh global stats to the registry doc immediately. A follower
        // scrape (simulated by stubbing `isLeader` to false afterwards)
        // must return the previously-pushed global stats from the DB -
        // the whole point of the "cluster" mode contract documented in
        // docs/reactive-tasks/monitoring.md.
        // The default push interval keeps the pushed stats fresh for two minutes.
        await instance.initInstance({
            globalsCollection: GLOBAL_COLLECTION_NAME,
            monitoring: { enabled: true, scrapeMode: 'cluster' },
        });

        await instance.mongodash.startReactiveTasks();

        // Poll the registry doc for the leader's pushed globalStats rather
        // than relying on a fixed sleep (flaky on slow CI).
        const globalsCollection = instance.mongodash.getCollection<GlobalsRegistryDoc>(GLOBAL_COLLECTION_NAME);
        await waitUntil(
            async () => {
                const doc = await globalsCollection.findOne({ _id: 'reactive_tasks_metrics_registry' });
                return !!doc?.globalStats;
            },
            { timeoutMs: 5000, message: 'leader pushed globalStats to the registry doc' },
        );

        const scheduler = (instance.mongodash as any)._scheduler;
        sinon.stub(scheduler.leaderElector, 'isLeader').get(() => false);

        const registry = await instance.mongodash.getPrometheusMetrics();
        const json = await registry!.getMetricsAsJSON();

        // Queue depth was pushed by the (pre-stub) leader; follower
        // now reads it from the DB registry doc.
        expect(find(json, { name: 'reactive_tasks_queue_depth' })).toBeDefined();
        expect(find(json, { name: 'reactive_tasks_global_lag_seconds' })).toBeDefined();

        // Local metrics still present.
        expect(find(json, { name: 'reactive_tasks_duration_seconds' })).toBeDefined();

        await instance.mongodash.stopReactiveTasks();
    });

    it('a follower with a fast clock reports what the leader and the other instances saved', async () => {
        const pushIntervalMs = 5000;
        await instance.initInstance({ globalsCollection: GLOBAL_COLLECTION_NAME, monitoring: { enabled: true, pushIntervalMs } });
        await instance.mongodash.startReactiveTasks();
        const globals = instance.mongodash.getCollection<GlobalsRegistryDoc>(GLOBAL_COLLECTION_NAME);
        await waitUntil(async () => (await globals.findOne({ _id: 'reactive_tasks_metrics_registry' }))?.globalStats, { message: 'the leader saved' });

        const follower = getNewInstance();
        otherInstances.push(follower);
        await follower.initInstance({ globalsCollection: GLOBAL_COLLECTION_NAME, monitoring: { enabled: true, pushIntervalMs } }, true);
        await follower.mongodash.startReactiveTasks();
        shiftClientClock(sandbox, 21 * pushIntervalMs);

        const json = await scrape(follower);
        expect(find(json, { name: 'reactive_tasks_queue_depth' })).toBeDefined();
        assertMetricValue(json, 'reactive_tasks_leader_elections_total', {}, 1);
    });

    it('should calculate global lag based on initialScheduledAt for deferred tasks', async () => {
        // This test verifies that the global lag metric uses dueAt (if present)
        // rather than nextRunAt, to correctly measure lag for deferred tasks.
        await instance.initInstance({
            globalsCollection: GLOBAL_COLLECTION_NAME,
            monitoring: {
                enabled: true,
                pushIntervalMs: 100,
                scrapeMode: 'cluster',
                readPreference: 'primary',
            },
        });

        await instance.mongodash.reactiveTask({
            collection: 'lag_test_collection',
            task: 'lag_test_task',
            handler: async () => {},
        });

        await instance.mongodash.startReactiveTasks();

        const tasksCollection = instance.mongodash.getCollection('lag_test_collection_tasks');

        const now = Date.now();
        const initialTime = new Date(now - 10000); // 10 seconds ago
        const deferredTime = new Date(now + 60000); // 1 minute in future

        // Insert a deferred task with initialScheduledAt in the past
        await tasksCollection.insertOne({
            _id: 'lag-test-task-1',
            task: 'lag_test_task',
            status: 'pending',
            sourceDocId: 'doc1',
            attempts: 0,
            nextRunAt: deferredTime,
            dueAt: initialTime,
            createdAt: initialTime,
            updatedAt: initialTime,
            scheduledAt: deferredTime,
            initialScheduledAt: initialTime,
        } as Document);

        // Lag should be at least 10 seconds (from dueAt), not 0 (from future nextRunAt).
        // A collection that started before the insert may still report slightly less.
        await waitForMetricValue('reactive_tasks_global_lag_seconds', { task_name: 'lag_test_task' }, 10);

        await instance.mongodash.stopReactiveTasks();
    });
});
