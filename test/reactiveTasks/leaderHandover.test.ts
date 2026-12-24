import { times } from 'lodash';
import { ChangeStream } from 'mongodb';
import { createSandbox } from 'sinon';
import { REACTIVE_TASK_META_DOC_ID } from '../../src/reactiveTasks/ReactiveTaskTypes';
import { getNewInstance, wait, waitUntil } from '../testHelpers';

jest.setTimeout(60_000);

const BROKEN = 'handover';
const HEALTHY = 'handoverOther';

describe('Reactive Tasks - the lead goes to an instance that can plan', () => {
    const sandbox = createSandbox();
    let instances: ReturnType<typeof getNewInstance>[];
    let handled: Set<string>;

    beforeEach(() => {
        instances = [];
        handled = new Set();
    });

    afterEach(async () => {
        await Promise.all(instances.map((instance) => instance.cleanUpInstance()));
        sandbox.restore();
    });

    async function createInstance(collections = [BROKEN, HEALTHY]) {
        const instance = getNewInstance();
        const isFirst = instances.push(instance) === 1;
        const { mongodash, initInstance } = instance;
        const errors: string[] = [];
        await initInstance({ runCronTasks: false, onInfo: () => undefined, onError: ({ message }) => errors.push(message) }, { keepDatabase: !isFirst });
        const scheduler = mongodash._scheduler as any;
        // Longer than any stall of the machine, so that only a release can end the lead.
        const lock = { lockTtlMs: 60_000, lockHeartbeatMs: 200 };
        scheduler.updateInternalOptions({ ...lock, minPollMs: 10, maxPollMs: 50, jitterMs: 1, minBatchIntervalMs: 10, batchIntervalMs: 20 });
        for (const collection of collections) {
            const handler = async ({ docId }: { docId: unknown }) => void handled.add(String(docId));
            await mongodash.reactiveTask({ task: `${collection}Task`, collection, debounce: 0, handler });
        }
        return { mongodash, scheduler, errors, start: mongodash.startReactiveTasks };
    }
    type Leader = Awaited<ReturnType<typeof createInstance>>;

    async function expectHandles({ mongodash }: Leader, _id: string) {
        await mongodash.getCollection<{ _id: string }>(BROKEN).insertOne({ _id });
        await waitUntil(() => handled.has(_id), { timeoutMs: 15_000, message: `${_id} was handled` });
    }

    async function expectLeads(leader: Leader) {
        await expectHandles(leader, 'doc');
        expect(leader.scheduler.leaderElector.isLeader).toBe(true);
    }

    /** @param open Gets the original watch() with its options, and takes further stages. */
    function replaceWatch({ mongodash }: Leader, open: (watch: (...stages: object[]) => ChangeStream) => ChangeStream) {
        const client = mongodash.getMongoClient();
        const openDb = client.db.bind(client);
        sandbox.stub(client, 'db').callsFake((...args) => {
            const db = openDb(...args);
            const watch = db.watch.bind(db);
            return Object.assign(db, { watch: (pipeline: object[], options: object) => open((...stages) => watch([...pipeline, ...stages], options)) });
        });
    }

    /** The planning fails once after each call of the returned function. */
    function preparePlanningFailures({ scheduler }: Leader) {
        const { ops } = scheduler.taskPlanner;
        const plan = ops.executePlanningPipeline.bind(ops);
        let isNextRefused = false;
        sandbox.stub(ops, 'executePlanningPipeline').callsFake(async (...args) => {
            if (!isNextRefused) return plan(...args);
            isNextRefused = false;
            throw new Error('refused');
        });
        return () => void (isNextRefused = true);
    }

    it.each<[string, (leader: Leader) => void]>([
        ['its change stream always fails', (leader) => replaceWatch(leader, (watch) => watch({ $noSuchStage: {} }))],
        [
            'it cannot open a change stream',
            (leader) =>
                replaceWatch(leader, () => {
                    throw new Error('refused');
                }),
        ],
        [
            'its change stream is interrupted all the time',
            (leader) =>
                replaceWatch(leader, (watch) => {
                    const stream = watch();
                    setImmediate(() => times(20, () => stream.emit('close')));
                    return stream;
                }),
        ],
        [
            'it can never store the tasks',
            ({ scheduler }) => void sandbox.stub(scheduler.taskPlanner.ops, 'executePlanningPipeline').rejects(new Error('refused')),
        ],
        [
            'it can never store the tasks of one collection',
            ({ mongodash, scheduler }) => {
                const { taskPlanner } = scheduler;
                const plan = taskPlanner.ops.executePlanningPipeline.bind(taskPlanner.ops);
                sandbox.stub(taskPlanner.ops, 'executePlanningPipeline').callsFake(async (collection: unknown, ...args: unknown[]) => {
                    if (collection !== BROKEN) return plan(collection, ...args);
                    await mongodash.getCollection(HEALTHY).insertOne({});
                    await waitUntil(() => taskPlanner.taskBatch.size > 0, { intervalMs: 5, message: 'the last flush has a change of the other collection' });
                    throw new Error('refused');
                });
            },
        ],
    ])('hands over when %s', async (_name, breakLeader) => {
        const leader = await createInstance();
        const other = await createInstance();
        await leader.start();
        breakLeader(leader);
        const { leaderElector } = leader.scheduler;
        const onBecomeLeader = sandbox.spy(leaderElector.callbacks, 'onBecomeLeader');
        leaderElector.forceLoseLeader();
        await waitUntil(() => onBecomeLeader.called, { message: 'the broken instance leads' });
        await other.start();

        await expectLeads(other);
    });

    it.each<[string, (leader: Leader) => Promise<void>]>([
        [
            'a single failure of its change stream',
            async (leader) => {
                let failuresLeft = 1;
                replaceWatch(leader, (watch) => (failuresLeft-- > 0 ? watch({ $noSuchStage: {} }) : watch()));
                leader.scheduler.leaderElector.forceLoseLeader();
                await waitUntil(() => failuresLeft < 0, { timeoutMs: 15_000, message: 'a new stream after the failed one' });
            },
        ],
        [
            'two failures to store the tasks with a success in between',
            async (leader) => {
                const refuseNextPlanning = preparePlanningFailures(leader);
                for (const _id of ['first', 'second']) {
                    refuseNextPlanning();
                    await expectHandles(leader, _id);
                }
                expect(leader.errors).toEqual([expect.stringContaining('refused'), expect.stringContaining('refused')]);
            },
        ],
    ])('keeps the lead after %s', async (_name, disturb) => {
        const leader = await createInstance();
        const other = await createInstance();
        await leader.start();
        await other.start();
        const readLock = async () => {
            const metaDoc = await other.mongodash.getCollection<any>('_mongodash_globals').findOne({ _id: REACTIVE_TASK_META_DOC_ID });
            return { instanceId: metaDoc?.lock?.instanceId, runId: metaDoc?.lock?.runId };
        };
        const lock = await readLock();

        await disturb(leader);

        await expectLeads(leader);
        // Every release is followed by a new run number.
        expect(await readLock()).toEqual(lock);
    });

    it('does not lead without a task', async () => {
        const instanceWithoutTasks = await createInstance([]);
        const other = await createInstance();

        await instanceWithoutTasks.start();
        await other.start();

        await expectLeads(other);
    });

    it('reports the tasks that only a follower has registered', async () => {
        const [leader, sameTasks, otherTasks] = [await createInstance([BROKEN]), await createInstance([BROKEN]), await createInstance()];
        for (const { scheduler, start } of [leader, sameTasks, otherTasks]) {
            scheduler.updateInternalOptions({ unplannedLimitMs: 500 });
            await start();
        }

        await waitUntil(() => otherTasks.errors.length > 0, { message: 'the report' });
        const rounds = sandbox.spy(sameTasks.scheduler.leaderElector, 'runElectionRound');
        await waitUntil(() => rounds.callCount > 4, { message: 'more rounds of the other follower' });

        expect(otherTasks.errors).toEqual([expect.stringContaining(`Nobody plans these reactive tasks: '${HEALTHY}Task'.`)]);
        expect([leader.errors, sameTasks.errors]).toEqual([[], []]);
    });

    it.each<[string, (follower: Leader, leader: Leader, passLimit: () => Promise<void>) => Promise<void>]>([
        [
            'has led',
            async (follower, leader, passLimit) => {
                await leader.mongodash.stopReactiveTasks();
                await waitUntil(() => follower.scheduler.leaderElector.isLeader, { message: 'the follower leads' });
                await passLimit();
                // Its next round comes before the one of the follower.
                leader.scheduler.updateInternalOptions({ lockHeartbeatMs: 20 });
                await leader.start();
                await follower.scheduler.leaderElector.resign();
            },
        ],
        [
            'was stopped',
            async (follower, _leader, passLimit) => {
                await follower.mongodash.stopReactiveTasks();
                await passLimit();
                await follower.start();
            },
        ],
    ])('gives the leader the whole time again after the follower %s', async (_name, interrupt) => {
        const unplannedLimitMs = 1000;
        const leader = await createInstance([BROKEN]);
        const follower = await createInstance();
        follower.scheduler.updateInternalOptions({ unplannedLimitMs });
        const check = sandbox.spy(follower.scheduler.unplannedTasks, 'check');
        await leader.start();
        await follower.start();
        expect(check.callCount).toBe(1);

        await interrupt(follower, leader, async () => {
            await wait(unplannedLimitMs);
            check.resetHistory();
        });
        await waitUntil(() => check.called, { message: 'it follows again' });

        expect(follower.errors).toEqual([]);
    });
});
