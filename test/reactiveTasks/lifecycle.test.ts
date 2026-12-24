import { ChangeStream, Collection, Document } from 'mongodb';
import { createSandbox } from 'sinon';
import { CODE_REACTIVE_TASK_LEADER_LOCK_LOST, REACTIVE_TASK_META_DOC_ID } from '../../src/reactiveTasks/ReactiveTaskTypes';
import { createReusableWaitableStub, getNewInstance, waitUntil } from '../testHelpers';
import { isLeaderRunNumbering } from '../testHelpersReactive';

jest.setTimeout(20_000);

const CONCURRENCY = 3;
const SOURCE = 'lifecycleSource';
const FAST_OPTIONS = { minPollMs: 10, maxPollMs: 50, jitterMs: 1, minBatchIntervalMs: 10, batchIntervalMs: 20 };

const IDLE = {
    isRunning: false,
    workers: 0,
    electionTimer: false,
    isLeader: false,
    metricsPushTimer: false,
    flushTimer: false,
    speedUpTimers: 0,
    openStreams: 0,
    lockOwner: null as string | null,
};

const openGates = new Set<() => void>();

function createGate() {
    let isReached = false;
    let open!: () => void;
    let fail!: (error: Error) => void;
    const opened = new Promise<void>((resolve, reject) => {
        open = resolve;
        fail = reject;
    });
    const pass = async () => {
        isReached = true;
        await opened;
    };
    const waitUntilReached = () => waitUntil(() => isReached, { intervalMs: 5, message: 'the gate was reached' });
    openGates.add(open);
    return { waitUntilReached, open, fail, pass };
}

type Gate = ReturnType<typeof createGate>;

describe('Reactive Tasks - start/stop lifecycle', () => {
    const sandbox = createSandbox();
    let instance: ReturnType<typeof getNewInstance>;
    let scheduler: any;
    let globals: Collection<any>;
    let source: Collection<any>;
    let handler: ReturnType<typeof createReusableWaitableStub>;
    let handlerBody: () => Promise<void>;
    let openStreams: Set<ChangeStream>;
    let errors: Error[];
    let infoCodes: string[];

    beforeEach(async () => {
        instance = getNewInstance();
        const instanceErrors: Error[] = [];
        const instanceStreams = new Set<ChangeStream>();
        errors = instanceErrors;
        openStreams = instanceStreams;
        infoCodes = [];
        handlerBody = async () => undefined;
        instance.setOnError((error) => instanceErrors.push(error));
        await instance.initInstance({
            runCronTasks: false,
            reactiveTaskConcurrency: CONCURRENCY,
            monitoring: { enabled: true },
            onInfo: (info: any) => infoCodes.push(info.code),
        });

        scheduler = instance.mongodash._scheduler;
        scheduler.updateInternalOptions(FAST_OPTIONS);
        globals = instance.mongodash.getCollection('_mongodash_globals');
        source = instance.mongodash.getCollection(SOURCE);
        handler = createReusableWaitableStub(() => handlerBody());

        const { watch } = dbPrototype();
        sandbox.stub(dbPrototype(), 'watch').callsFake(function (this: unknown, ...args: unknown[]) {
            const stream: ChangeStream = watch.apply(this, args);
            instanceStreams.add(stream);
            stream.on('close', () => instanceStreams.delete(stream));
            return stream;
        });

        await instance.mongodash.reactiveTask({ collection: SOURCE, task: 'lifecycleTask', debounce: 0, handler: handler.stub });
        await source.insertOne({ _id: 'existing' });
    });

    afterEach(async () => {
        openGates.forEach((open) => open()); // a failed test leaves its gate closed, and stop waits for what is held there
        openGates.clear();
        await instance.cleanUpInstance();
        sandbox.restore();
    });

    function dbPrototype() {
        return Object.getPrototypeOf(instance.mongodash.getMongoClient().db());
    }

    function openedStreamCount(): number {
        return dbPrototype().watch.callCount;
    }

    async function getState(): Promise<typeof IDLE> {
        const { isRunning, concurrentRunner, leaderElector, metricsCollector, taskPlanner, plannedSpeedUpTimers } = scheduler;
        const metaDoc = await globals.findOne({ _id: REACTIVE_TASK_META_DOC_ID });
        return {
            isRunning,
            workers: concurrentRunner.workers.length,
            electionTimer: Boolean(leaderElector?.leaderTimer),
            isLeader: Boolean(leaderElector?.isLeader),
            metricsPushTimer: Boolean(metricsCollector?.pushInterval),
            flushTimer: Boolean(taskPlanner?.batchFlushTimer),
            speedUpTimers: plannedSpeedUpTimers.size,
            openStreams: openStreams.size,
            lockOwner: metaDoc?.lock?.instanceId ?? null,
        };
    }

    async function expectRunningOnce() {
        expect(await getState()).toMatchObject({
            isRunning: true,
            workers: CONCURRENCY,
            electionTimer: true,
            isLeader: true,
            metricsPushTimer: true,
            openStreams: 1,
            lockOwner: scheduler.instanceId,
        });
    }

    async function expectHandles(id: string) {
        await source.insertOne({ _id: id });
        let handled: string | undefined;
        while (handled !== id) {
            const [context] = await handler.waitForNextCall(10000);
            handled = context.docId;
        }
    }

    function holdFirst(
        target: any,
        method: string,
        gate: Gate,
        matches: (...args: any[]) => boolean = () => true,
        onFinished: () => unknown = () => undefined,
    ) {
        const original = target[method];
        let held = false;
        sandbox.stub(target, method).callsFake(async function (this: unknown, ...args: any[]) {
            if (held || !matches(...args)) return original.apply(this, args);
            held = true;
            await gate.pass();
            const result = await original.apply(this, args);
            onFinished();
            return result;
        });
    }

    const holdPoints: Record<string, (gate: Gate) => void> = {
        'the replica set check': (gate) => {
            holdFirst(dbPrototype(), 'command', gate, (command) => command.hello === 1);
        },
        'the task index creation': (gate) => {
            const [{ repository }] = scheduler.getRegistry().getAllEntries();
            Object.defineProperty(repository, 'initPromise', { get: () => gate.pass(), configurable: true });
        },
        'the numbering of the leader runs': (gate) => {
            holdFirst(globals, 'findOneAndUpdate', gate, (_filter, update) => isLeaderRunNumbering(update));
        },
        'the leader election': (gate) => {
            holdFirst(globals, 'findOneAndUpdate', gate, (_filter, update) => !isLeaderRunNumbering(update));
        },
        'the opening of the change stream': (gate) => {
            let helloCalls = 0;
            holdFirst(dbPrototype(), 'command', gate, (command: Document) => command.hello === 1 && ++helloCalls === 2);
        },
        'the initial reconciliation': (gate) => {
            holdFirst(globals, 'updateOne', gate, (_filter, update) => JSON.stringify(update).includes('.lastId'));
        },
    };

    describe.each(Object.keys(holdPoints))('stop during %s', (holdPoint) => {
        it('leaves nothing running once stop has resolved', async () => {
            const gate = createGate();
            holdPoints[holdPoint](gate);

            const starting = instance.mongodash.startReactiveTasks();
            await gate.waitUntilReached();
            const stopping = instance.mongodash.stopReactiveTasks();
            gate.open();
            await stopping;

            expect(await getState()).toEqual(IDLE);
            await expect(starting).resolves.toBeUndefined();
            expect(await getState()).toEqual(IDLE);
            expect(errors).toEqual([]);
        });

        it('starts nothing when the step ends after stop has resolved', async () => {
            const gate = createGate();
            holdPoints[holdPoint](gate);

            const starting = instance.mongodash.startReactiveTasks();
            await gate.waitUntilReached();
            await instance.mongodash.stopReactiveTasks();
            const streamsOpenedBeforeStop = openedStreamCount();

            gate.open();
            await expect(starting).resolves.toBeUndefined();

            expect(await getState()).toEqual(IDLE);
            expect(openedStreamCount()).toBe(streamsOpenedBeforeStop);
            expect(errors).toEqual([]);
        });

        it('allows a later start', async () => {
            const gate = createGate();
            holdPoints[holdPoint](gate);

            const starting = instance.mongodash.startReactiveTasks();
            await gate.waitUntilReached();
            const stopping = instance.mongodash.stopReactiveTasks();
            const restarting = instance.mongodash.startReactiveTasks();
            gate.open();
            await Promise.all([starting, stopping, restarting]);

            await expectRunningOnce();
            await expectHandles('after restart');

            await instance.mongodash.stopReactiveTasks();
            expect(await getState()).toEqual(IDLE);
        });
    });

    it('closes the client cleanly right after start and stop', async () => {
        const starting = instance.mongodash.startReactiveTasks();
        await instance.mongodash.stopReactiveTasks();
        await instance.mongodash.getMongoClient().close();

        await expect(starting).resolves.toBeUndefined();
        expect(errors).toEqual([]);
    });

    it('starts one set of workers when start is called twice', async () => {
        await Promise.all([instance.mongodash.startReactiveTasks(), instance.mongodash.startReactiveTasks()]);

        await expectRunningOnce();
        expect(openedStreamCount()).toBe(1);
    });

    it('resolves every concurrent stop only after the workers have finished', async () => {
        const gate = createGate();
        const events: string[] = [];
        handlerBody = async () => {
            await gate.pass();
            events.push('handler finished');
        };
        await instance.mongodash.startReactiveTasks();
        await gate.waitUntilReached();

        const stops = ['first', 'second'].map((name) => instance.mongodash.stopReactiveTasks().then(() => events.push(`${name} stop resolved`)));
        await source.findOne({});
        gate.open();
        await Promise.all(stops);

        expect(events[0]).toBe('handler finished');
        expect(events).toHaveLength(3);
        expect(await getState()).toEqual(IDLE);
    });

    it('finishes a stop in progress before the next start', async () => {
        const gate = createGate();
        handlerBody = () => gate.pass();
        await instance.mongodash.startReactiveTasks();
        await gate.waitUntilReached();

        const command = sandbox.spy(dbPrototype(), 'command');
        const stopping = instance.mongodash.stopReactiveTasks();
        const restarting = instance.mongodash.startReactiveTasks();
        await source.findOne({});
        expect(command.callCount).toBe(0);

        gate.open();
        await Promise.all([stopping, restarting]);

        await expectRunningOnce();
        await expectHandles('after restart');
    });

    it('stays stopped after start, stop, start and stop in quick succession', async () => {
        const { startReactiveTasks, stopReactiveTasks } = instance.mongodash;

        await Promise.all([startReactiveTasks(), stopReactiveTasks(), startReactiveTasks(), stopReactiveTasks()]);

        expect(await getState()).toEqual(IDLE);
        expect(errors).toEqual([]);
    });

    it('waits for running handlers when stopped again during a restart', async () => {
        const gate = createGate();
        const events: string[] = [];
        handlerBody = async () => {
            await gate.pass();
            events.push('handler finished');
        };
        const { startReactiveTasks, stopReactiveTasks } = instance.mongodash;
        await startReactiveTasks();
        await gate.waitUntilReached();

        const pending = [stopReactiveTasks(), startReactiveTasks()];
        const lastStop = stopReactiveTasks().then(() => events.push('last stop resolved'));
        await source.findOne({});
        gate.open();
        await Promise.all([...pending, lastStop]);

        expect(events).toEqual(['handler finished', 'last stop resolved']);
        expect(await getState()).toEqual(IDLE);
    });

    it('releases the leader lock when stopped between a forced leadership loss and the next election', async () => {
        await instance.mongodash.startReactiveTasks();
        await expectRunningOnce();

        scheduler.leaderElector.forceLoseLeader();
        await instance.mongodash.stopReactiveTasks();

        expect(await getState()).toEqual(IDLE);
    });

    describe('stop during a re-election', () => {
        const holdReElection = async () => {
            scheduler.updateInternalOptions({ ...FAST_OPTIONS, lockHeartbeatMs: 10 });
            await instance.mongodash.startReactiveTasks();
            const gate = createGate();
            holdFirst(scheduler.taskPlanner, 'checkEvolutionStrategies', gate);
            scheduler.leaderElector.forceLoseLeader();
            await gate.waitUntilReached();
            return gate;
        };

        it('leaves nothing running once stop has resolved', async () => {
            const gate = await holdReElection();

            const stopping = instance.mongodash.stopReactiveTasks();
            gate.open();
            await stopping;

            expect(await getState()).toEqual(IDLE);
            expect(errors).toEqual([]);
        });

        it('does not disturb a later run when the old election round fails late', async () => {
            const gate = await holdReElection();
            await instance.mongodash.stopReactiveTasks();
            scheduler.updateInternalOptions({ ...FAST_OPTIONS, lockHeartbeatMs: 10000 });
            await instance.mongodash.startReactiveTasks();
            await expectRunningOnce();

            gate.fail(new Error('late failure'));
            await waitUntil(() => errors.some((error) => error.message === 'late failure'));

            await expectRunningOnce();
            await expectHandles('after the late failure');
        });
    });

    it('starts also when the numbering of the leader run fails at first, and leads later', async () => {
        scheduler.updateInternalOptions({ ...FAST_OPTIONS, lockHeartbeatMs: 50 });
        const findOneAndUpdate = globals.findOneAndUpdate.bind(globals);
        let failures = 0;
        sandbox.stub(globals, 'findOneAndUpdate').callsFake((async (...args: Parameters<typeof findOneAndUpdate>) => {
            if (isLeaderRunNumbering(args[1]) && failures < 2) throw new Error(`no primary ${++failures}`);
            return findOneAndUpdate(...args);
        }) as any);

        await instance.mongodash.startReactiveTasks();
        expect(errors.map(({ message }) => message)).toEqual(['no primary 1']);
        expect(scheduler.leaderElector.isLeader).toBe(false);

        await waitUntil(() => scheduler.leaderElector.isLeader && openStreams.size === 1, { intervalMs: 5, message: 'the instance leads' });
        expect(errors.map(({ message }) => message)).toEqual(['no primary 1', 'no primary 2']);
        await expectRunningOnce();
        await expectHandles('after the failures');
    });

    describe('retry after a failed start', () => {
        it('starts once the database answers again', async () => {
            const command = sandbox.stub(dbPrototype(), 'command').rejects(new Error('database down'));
            await expect(instance.mongodash.startReactiveTasks()).rejects.toThrow('database down');
            await expect(instance.mongodash.startReactiveTasks()).rejects.toThrow('database down');
            expect(await getState()).toEqual(IDLE);

            command.restore();
            await instance.mongodash.startReactiveTasks();

            await expectRunningOnce();
            await expectHandles('after the retry');
        });

        it('starts once the task indexes can be created', async () => {
            const tasks = instance.mongodash.getCollection('lifecycleOther_tasks');
            const createIndex = sandbox.stub(tasks, 'createIndex').rejects(new Error('no primary'));
            const other = createReusableWaitableStub();
            const registration = instance.mongodash.reactiveTask({ collection: 'lifecycleOther', task: 'otherTask', debounce: 0, handler: other.stub });
            await expect(registration).rejects.toThrow('no primary');
            await expect(instance.mongodash.startReactiveTasks()).rejects.toThrow('no primary');
            expect(await getState()).toEqual(IDLE);

            createIndex.restore();
            await instance.mongodash.startReactiveTasks();

            await expectRunningOnce();
            await instance.mongodash.getCollection<any>('lifecycleOther').insertOne({ _id: 'other' });
            await other.waitForNextCall(10000);
            const indexes = await tasks.indexes();
            expect(indexes.map(({ name }) => name)).toEqual(expect.arrayContaining(['polling_idx', 'sourceDocId_1_task_1']));
        });

        it('creates no indexes when the replica set check ends after stop', async () => {
            const tasks = instance.mongodash.getCollection('lifecycleOther_tasks');
            const failing = sandbox.stub(tasks, 'createIndex').rejects(new Error('no primary'));
            const registration = instance.mongodash.reactiveTask({ collection: 'lifecycleOther', task: 'otherTask', handler: async () => undefined });
            await expect(registration).rejects.toThrow('no primary');
            failing.restore();
            const retried = sandbox.spy(tasks, 'createIndex');
            const { command } = dbPrototype();
            const gate = createGate();
            let checked = false;
            sandbox.stub(dbPrototype(), 'command').callsFake(async function (this: unknown, ...args: any[]) {
                const result = await command.apply(this, args);
                if (args[0].hello) {
                    checked = true;
                    await gate.pass();
                }
                return result;
            });

            const starting = instance.mongodash.startReactiveTasks();
            await waitUntil(() => checked);
            await instance.mongodash.stopReactiveTasks();
            await instance.mongodash.getMongoClient().close();
            gate.open();

            await expect(starting).resolves.toBeUndefined();
            expect(retried.callCount).toBe(0);
            expect(errors).toEqual([]);
        });

        it('does not reject a stopped start when its replica set check fails on the closed client', async () => {
            const gate = createGate();
            holdPoints['the replica set check'](gate);
            const starting = instance.mongodash.startReactiveTasks();
            await waitUntil(() => dbPrototype().command.called);

            await instance.mongodash.stopReactiveTasks();
            await instance.mongodash.getMongoClient().close();
            gate.open();

            await expect(starting).resolves.toBeUndefined();
            expect(errors).toEqual([]);
        });

        it('leaves nothing running when the last step fails', async () => {
            sandbox.stub(scheduler.concurrentRunner, 'start').onFirstCall().throws(new Error('workers failed')).callThrough();

            await expect(instance.mongodash.startReactiveTasks()).rejects.toThrow('workers failed');
            expect(await getState()).toEqual(IDLE);

            await instance.mongodash.startReactiveTasks();
            await expectRunningOnce();
        });

        it('does not stop a later run when a stopped start fails late', async () => {
            const gate = createGate();
            holdPoints['the replica set check'](gate);
            const starting = instance.mongodash.startReactiveTasks();
            await gate.waitUntilReached();
            await instance.mongodash.stopReactiveTasks();
            await instance.mongodash.startReactiveTasks();

            gate.fail(new Error('late failure'));
            await expect(starting).resolves.toBeUndefined();

            await expectRunningOnce();
            await expectHandles('after the late failure');
        });
    });

    it('waits for a metrics push in flight', async () => {
        const gate = createGate();
        const events: string[] = [];
        holdFirst(
            globals,
            'updateOne',
            gate,
            (filter) => filter._id === 'reactive_tasks_metrics_registry',
            () => events.push('push finished'),
        );
        await instance.mongodash.startReactiveTasks();
        await gate.waitUntilReached();

        const stopping = instance.mongodash.stopReactiveTasks().then(() => events.push('stop resolved'));
        await waitUntil(async () => (await getState()).lockOwner === null, { intervalMs: 10 });
        gate.open();
        await stopping;

        expect(events).toEqual(['push finished', 'stop resolved']);
    });

    it('keeps the lock of another leader when a follower stops', async () => {
        const lock = { instanceId: 'another instance', expiresAt: new Date(Date.now() + 60000) };
        await globals.updateOne({ _id: REACTIVE_TASK_META_DOC_ID }, { $set: { lock } }, { upsert: true });

        await instance.mongodash.startReactiveTasks();
        await instance.mongodash.stopReactiveTasks();

        expect(await getState()).toEqual({ ...IDLE, lockOwner: 'another instance' });
        expect(infoCodes).not.toContain(CODE_REACTIVE_TASK_LEADER_LOCK_LOST);
    });
});
