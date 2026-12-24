import { Collection } from 'mongodb';
import { createSandbox } from 'sinon';
import { PLANNER_STATE_DOC_ID, REACTIVE_TASK_META_DOC_ID } from '../../src/reactiveTasks/ReactiveTaskTypes';
import { createGate, getNewInstance, Instance, waitUntil } from '../testHelpers';

jest.setTimeout(30_000);

const SOURCE = 'leaderDuringScan';
// Longer than any stall of the machine, so that only a release can end the leadership.
const LOCK_TTL_MS = 60_000;

describe('Reactive Tasks - leadership during a long scan', () => {
    const sandbox = createSandbox();
    const instances: Instance[] = [];
    let handled: string[];
    let errors: Error[];

    async function createInstance({ keepDatabase = false } = {}) {
        const instance = getNewInstance();
        instances.push(instance);
        instance.setOnError((error) => errors.push(error));
        await instance.initInstance({ runCronTasks: false, monitoring: { enabled: true }, onInfo: () => undefined }, { keepDatabase });
        const scheduler = instance.mongodash._scheduler as any;
        scheduler.updateInternalOptions({
            lockHeartbeatMs: 150,
            lockTtlMs: LOCK_TTL_MS,
            minPollMs: 10,
            maxPollMs: 50,
            jitterMs: 1,
            minBatchIntervalMs: 10,
            batchIntervalMs: 20,
        });
        await instance.mongodash.reactiveTask({
            collection: SOURCE,
            task: 'leaderDuringScanTask',
            debounce: 0,
            evolution: { handlerVersion: 2, onHandlerVersionChange: 'reprocess_all' },
            handler: async ({ docId }) => {
                handled.push(String(docId));
            },
        });
        const watch = sandbox.spy(Object.getPrototypeOf(instance.mongodash.getMongoClient().db()), 'watch');
        return {
            scheduler,
            watch,
            start: instance.mongodash.startReactiveTasks,
            stop: instance.mongodash.stopReactiveTasks,
            scrape: async () => (await instance.mongodash.getPrometheusMetrics())!.metrics(),
            source: instance.mongodash.getCollection(SOURCE) as Collection<any>,
            records: instance.mongodash.getCollection(`${SOURCE}_tasks`) as Collection<any>,
            globals: instance.mongodash.getCollection('_mongodash_globals') as Collection<any>,
        };
    }

    const readMeta = (globals: Collection<any>) => globals.findOne({ _id: REACTIVE_TASK_META_DOC_ID });

    async function waitForLockRenewals(globals: Collection<any>) {
        const expirations = new Set<number>();
        await waitUntil(async () => expirations.add((await readMeta(globals)).lock.expiresAt.getTime()).size > 3, {
            timeoutMs: 15000,
            message: 'the lock was renewed several times',
        });
    }

    beforeEach(() => {
        handled = [];
        errors = [];
    });

    afterEach(async () => {
        await Promise.all(instances.splice(0).map((instance) => instance.cleanUpInstance()));
        sandbox.restore();
    });

    it('stays the only leader while it reconciles, and starts only after that', async () => {
        const leader = await createInstance();
        const followers = [await createInstance({ keepDatabase: true }), await createInstance({ keepDatabase: true })];
        await leader.source.insertOne({ _id: 'existing' });
        const gate = createGate();
        const updateOne = leader.globals.updateOne.bind(leader.globals);
        sandbox.stub(leader.globals, 'updateOne').callsFake((async (...args: any[]) => {
            if (JSON.stringify(args[1]).includes('.lastId')) await gate.pass();
            return (updateOne as any)(...args);
        }) as any);

        let started = false;
        const starting = leader.start().then(() => (started = true));
        await gate.reached;
        await Promise.all(followers.map(({ start }) => start()));
        await waitForLockRenewals(followers[0].globals);

        expect([leader, ...followers].map(({ scheduler }) => scheduler.leaderElector.isLeader)).toEqual([true, false, false]);
        expect([leader, ...followers].map(({ watch }) => watch.callCount)).toEqual([1, 0, 0]);
        expect(started).toBe(false);

        gate.open();
        await starting;
        await waitUntil(() => handled.includes('existing'), { message: 'the existing document was handled' });
        expect(errors).toEqual([]);
    });

    it('shows the queue in the metrics of all instances while it reconciles', async () => {
        const follower = await createInstance();
        const leader = await createInstance({ keepDatabase: true });
        const nextRunAt = new Date(Date.now() + 3600_000);
        await leader.records.insertOne({ task: 'leaderDuringScanTask', sourceDocId: 'waiting', status: 'pending', dueAt: new Date(), nextRunAt });
        const gate = createGate();
        const { ReactiveTaskReconciler } = require('../../src/reactiveTasks/ReactiveTaskReconciler');
        sandbox.stub(ReactiveTaskReconciler.prototype, 'reconcile').callsFake(() => gate.pass());

        const starting = leader.start();
        await gate.reached;
        await follower.start();
        await waitUntil(async () => (await follower.scrape()).includes('reactive_tasks_queue_depth{task_name="leaderDuringScanTask",status="pending"} 1'), {
            message: 'the follower showed the queue',
        });

        gate.open();
        await starting;
    });

    it.each(['migrateLegacyScheduledFields', 'resetTasksForUpgrade'])('stays the only leader during a long %s', async (method) => {
        const leader = await createInstance();
        const followers = [await createInstance({ keepDatabase: true }), await createInstance({ keepDatabase: true })];
        await leader.source.insertOne({ _id: 'existing' });
        const gate = createGate();
        const [{ repository }] = leader.scheduler.getRegistry().getAllEntries();
        const original = repository[method].bind(repository);
        sandbox.stub(repository, method).callsFake(async (...args: unknown[]) => {
            await gate.pass();
            return original(...args);
        });

        const starting = leader.start();
        await gate.reached;
        await Promise.all(followers.map(({ start }) => start()));
        await waitForLockRenewals(followers[0].globals);

        expect([leader, ...followers].map(({ scheduler }) => scheduler.leaderElector.isLeader)).toEqual([true, false, false]);

        gate.open();
        await starting;
        await waitUntil(() => handled.includes('existing'), { message: 'the existing document was handled' });
        expect([leader, ...followers].map(({ watch }) => watch.callCount)).toEqual([1, 0, 0]);
        expect(errors).toEqual([]);
    });

    it('lets another instance take over when it cannot start the planner', async () => {
        const failing = await createInstance();
        const healthy = await createInstance({ keepDatabase: true });
        const [{ repository }] = failing.scheduler.getRegistry().getAllEntries();
        sandbox.stub(repository, 'resetTasksForUpgrade').rejects(new Error('cannot start'));

        await failing.start();
        await healthy.source.insertOne({ _id: 'existing' });
        await healthy.start();

        await waitUntil(() => healthy.scheduler.leaderElector.isLeader, { timeoutMs: 15000, message: 'the healthy instance became the leader' });
        await waitUntil(() => handled.includes('existing'), { message: 'the existing document was handled' });
        expect(new Set(errors.map(({ message }) => message))).toEqual(new Set(['cannot start']));
    });

    it('only reports a failed cleanup', async () => {
        const { scheduler, start, watch, source } = await createInstance();
        const { ReactiveTaskReconciler } = require('../../src/reactiveTasks/ReactiveTaskReconciler');
        sandbox.stub(ReactiveTaskReconciler.prototype, 'performPeriodicCleanup').onFirstCall().rejects(new Error('cleanup failed')).callThrough();

        await start();
        await waitUntil(() => errors.length > 0);
        await source.insertOne({ _id: 'after' });
        await waitUntil(() => handled.includes('after'));

        expect(errors.map(({ message }) => message)).toEqual(['cleanup failed']);
        expect(scheduler.leaderElector.isLeader).toBe(true);
        expect(watch.callCount).toBe(1);
    });

    it('renews the lock while it cleans up, and does not clean up twice at once', async () => {
        const { scheduler, start, globals, source } = await createInstance();
        await start();
        const gate = createGate();
        const { reconciler } = scheduler.taskPlanner;
        const cleanUp = sandbox.stub(reconciler, 'performPeriodicCleanup').callsFake(() => gate.pass());
        await gate.reached;

        await waitForLockRenewals(globals);

        expect(cleanUp.callCount).toBe(1);
        await source.insertOne({ _id: 'during the cleanup' });
        await waitUntil(() => handled.includes('during the cleanup'), { message: 'the change was handled during the cleanup' });

        gate.open();
        await waitUntil(() => cleanUp.callCount > 1, { message: 'the next cleanup check ran' });
        expect(cleanUp.callCount).toBeLessThan(5);
    });

    it('never runs two scans at once', async () => {
        const { scheduler, start, watch } = await createInstance();
        const { ReactiveTaskReconciler } = require('../../src/reactiveTasks/ReactiveTaskReconciler');
        const { ReactiveTaskPlanner } = require('../../src/reactiveTasks/ReactiveTaskPlanner');
        const firstStep = sandbox.spy(ReactiveTaskPlanner.prototype, 'migrateLegacyTaskRecords');
        const gate = createGate();
        const reconcile = sandbox.stub(ReactiveTaskReconciler.prototype, 'reconcile').callsFake(async () => {
            await gate.pass();
            return true;
        });
        const starting = start();
        await gate.reached;

        scheduler.leaderElector.forceLoseLeader();
        await waitUntil(() => scheduler.leaderElector.isLeader, { timeoutMs: 15000, message: 'this instance is the leader again' });
        expect(scheduler.taskPlanner.currentRun.stopped).toBe(false);
        expect(firstStep.callCount).toBe(1);

        gate.open();
        await starting;
        await waitUntil(() => reconcile.callCount === 2, { message: 'the new scan began' });
        expect(watch.callCount).toBe(2);
    });

    it('waits for a running scan when it stops', async () => {
        const { scheduler, start, stop } = await createInstance();
        await start();
        const { StopLimit } = require('../../src/reactiveTasks/waitForInFlight');
        sandbox.stub(StopLimit.prototype, 'remainingMs').get(() => 60_000);
        const otherSteps = [
            sandbox.spy(scheduler.leaderElector, 'stop'),
            sandbox.spy(scheduler.taskPlanner, 'stopChangeStream'),
            sandbox.spy(scheduler.metricsCollector, 'stop'),
        ];
        const gate = createGate();
        const events: string[] = [];
        sandbox.stub(scheduler.taskPlanner.reconciler, 'performPeriodicCleanup').callsFake(async () => {
            await gate.pass();
            events.push('scan ended');
        });
        await gate.reached;

        const stopping = stop().then(() => events.push('stopped'));
        await waitUntil(() => otherSteps.every(({ called }) => called));
        await Promise.all(otherSteps.map((step) => step.firstCall.returnValue));
        await new Promise((resolve) => setImmediate(resolve));
        expect(events).toEqual([]);
        gate.open();
        await stopping;

        expect(events).toEqual(['scan ended', 'stopped']);
    });

    it('reports a failed reconciliation and tries again', async () => {
        const { scheduler, start, source } = await createInstance();
        await source.insertOne({ _id: 'existing' });
        const { ReactiveTaskReconciler } = require('../../src/reactiveTasks/ReactiveTaskReconciler');
        sandbox.stub(ReactiveTaskReconciler.prototype, 'reconcile').onFirstCall().rejects(new Error('scan failed')).callThrough();

        await start();

        await waitUntil(() => handled.includes('existing'), { message: 'the existing document was handled' });
        expect(errors.map(({ message }) => message)).toEqual(['scan failed']);
        expect(scheduler.leaderElector.isLeader).toBe(true);
    });

    it('saves a position right after the first reconciliation', async () => {
        const { scheduler, start, globals } = await createInstance();
        scheduler.updateInternalOptions({
            lockHeartbeatMs: 60_000,
            lockTtlMs: 180_000,
            minPollMs: 10,
            maxPollMs: 50,
            jitterMs: 1,
            minBatchIntervalMs: 10,
            batchIntervalMs: 20,
        });
        const gate = createGate();
        const { ReactiveTaskReconciler } = require('../../src/reactiveTasks/ReactiveTaskReconciler');
        sandbox.stub(ReactiveTaskReconciler.prototype, 'reconcile').callsFake(() => gate.pass());

        const starting = start();
        await gate.reached;
        await waitUntil(() => scheduler.taskPlanner.changeStream.resumeToken, { intervalMs: 5, message: 'the server returned a position' });
        gate.open();
        await starting;

        expect((await globals.findOne({ _id: PLANNER_STATE_DOC_ID } as any))?.streamState?.resumeToken).toBeTruthy();
    });
});
