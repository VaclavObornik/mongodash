import { Collection, Document, MongoClient } from 'mongodb';
import { createSandbox } from 'sinon';
import { PLANNER_STATE_DOC_ID, REACTIVE_TASK_META_DOC_ID } from '../../src/reactiveTasks/ReactiveTaskTypes';
import { getNewInstance, Instance, wait, waitUntil } from '../testHelpers';
import { FaultyProxy } from '../testHelpersProxy';
const { getConnectionString } = require('../../tools/testingDatabase');

jest.setTimeout(60_000);

const SOURCE = 'hungPlanner';
const TASK = 'hungPlannerTask';
const HANG_LIMIT_MS = 2200;
const LOCK = { lockTtlMs: 2500, lockHeartbeatMs: 300, hangLimitMs: HANG_LIMIT_MS };
const LONGER_THAN_THE_LIMIT_MS = 4000;
const GIVES_UP = 'gives up the lead';

describe('Reactive Tasks - a leader that gets no reply from MongoDB', () => {
    const sandbox = createSandbox();
    let client: MongoClient;
    let source: Collection<Document & { _id: string }>;
    let globals: Collection<Document & { _id: string }>;
    let proxy: FaultyProxy;
    let instances: Instance[];
    let handled: string[];

    beforeAll(async () => {
        client = await new MongoClient(getConnectionString()).connect();
        source = client.db().collection(SOURCE);
        globals = client.db().collection('_mongodash_globals');
    });
    afterAll(() => client.close());

    beforeEach(async () => {
        proxy = new FaultyProxy();
        instances = [];
        handled = [];
        await client.db().dropDatabase();
    });

    afterEach(async () => {
        proxy.wake();
        await Promise.all(instances.map((instance) => instance.cleanUpInstance()));
        proxy.stop();
        sandbox.restore();
    });

    async function createInstance({ isBehindProxy = false, onGivingUp = () => {}, ...internalOptions }: Document = {}) {
        const instance = getNewInstance();
        const infos: string[] = [];
        const errors: string[] = [];
        instance.setOnError((error) => errors.push(error.message));
        const onInfo = ({ message }: { message: string }) => {
            infos.push(message);
            if (message.includes(GIVES_UP)) onGivingUp();
        };
        const uri = isBehindProxy ? await proxy.start() : undefined;
        await instance.initInstance({ ...(uri && { uri }), runCronTasks: false, onInfo }, { keepDatabase: true });
        instances.push(instance);
        const { mongodash } = instance;
        const scheduler = mongodash._scheduler as any;
        scheduler.updateInternalOptions({
            ...LOCK,
            minPollMs: 10,
            maxPollMs: 50,
            jitterMs: 1,
            minBatchIntervalMs: 10,
            batchIntervalMs: 20,
            ...internalOptions,
        });
        await mongodash.reactiveTask({ collection: SOURCE, task: TASK, debounce: 0, handler: async ({ docId }) => void handled.push(String(docId)) });
        return {
            scheduler,
            errors,
            start: mongodash.startReactiveTasks,
            stop: mongodash.stopReactiveTasks,
            count: (text: string) => infos.filter((message) => message.includes(text)).length,
        };
    }

    async function expectHandles(id: string) {
        await source.insertOne({ _id: id });
        await waitUntil(() => handled.includes(id), { timeoutMs: 20_000, message: `${id} was handled` });
    }

    // Each text is in the first command of that step.
    it.each([
        ['the legacy migration', 'scheduledAt'],
        ['the check of the configs', 'triggerConfig'],
        ['the first scan', '$merge'],
        ['the plan of the first cleanup', 'cleanupPlannedAt'],
    ])('recovers on its own when %s hangs in the only instance, and ignores the late reply', async (_name, command) => {
        await source.insertOne({ _id: 'existing' });
        const { scheduler, errors, start, count } = await createInstance({ isBehindProxy: true });
        const silenced = proxy.silenceNext(command);

        const starting = start();
        await silenced;
        const hungPlanner = scheduler.taskPlanner;
        await expectHandles('after');
        await starting;
        await waitUntil(() => count('Reactive task planner started.') === 2, { message: 'the instance leads again' });
        await waitUntil(() => handled.includes('existing'), { message: 'the scan was finished' });

        expect(count(GIVES_UP)).toBe(1);
        expect(scheduler.taskPlanner).not.toBe(hungPlanner);
        const { backgroundWork } = hungPlanner;
        // The new planner has the same collection, so the old one gets its own.
        const updateOne = sandbox.stub().resolves({});
        hungPlanner.globalsCollection = hungPlanner.reconciler.globalsCollection = { updateOne };
        const executePlanningPipeline = sandbox.spy(hungPlanner.ops, 'executePlanningPipeline');
        proxy.wake();
        await backgroundWork;
        await expectHandles('after the late reply');

        expect([updateOne.callCount, executePlanningPipeline.callCount]).toEqual([0, 0]);
        expect(count('Reactive task planner started.')).toBe(2);
        expect(errors).toEqual([]);
    });

    it.each([
        ['the planning of a change', '$merge'],
        ['the change stream', 'getMore'],
    ])('recovers when %s hangs, and does not move the position back later', async (_name, command) => {
        const { scheduler, errors, start, count } = await createInstance({ isBehindProxy: true });
        await start();
        await expectHandles('before');

        const silenced = proxy.silenceNext(command);
        await source.insertOne({ _id: 'hanging' });
        await silenced;

        const hungPlanner = scheduler.taskPlanner;
        const saveResumeToken = sandbox.spy(hungPlanner, 'saveResumeToken');
        await waitUntil(() => count(GIVES_UP) === 1, { timeoutMs: 20_000, message: 'the leader gave up' });
        await waitUntil(() => handled.includes('hanging'), { timeoutMs: 20_000, message: 'the change was handled' });
        saveResumeToken.resetHistory();
        proxy.wake();
        await hungPlanner.runningFlush;
        await expectHandles('after');

        expect(saveResumeToken.callCount).toBe(0);
        expect(count(GIVES_UP)).toBe(1);
        expect(errors).toEqual([]);
    });

    it('recovers when the change stream gets no reply at all, not even to its first command', async () => {
        const { errors, start, count } = await createInstance({ isBehindProxy: true });
        const silenced = proxy.silenceNext('$changeStream');

        await start();
        await silenced;
        await expectHandles('after');

        expect(count(GIVES_UP)).toBe(1);
        expect(errors).toEqual([]);
    });

    it('does not plan with an old config when the reply to a deletion comes late', async () => {
        const { scheduler, start, count } = await createInstance({ isBehindProxy: true });
        await start();
        await expectHandles('before');
        const silenced = proxy.silenceNext('$lastFinalizedAt');
        await client
            .db()
            .collection(SOURCE)
            .bulkWrite([{ deleteOne: { filter: { _id: 'before' as any } } }, { insertOne: { document: { _id: 'new' as any } } }]);
        await silenced;
        const hungPlanner = scheduler.taskPlanner;
        await waitUntil(() => handled.includes('new'), { timeoutMs: 20_000, message: 'the next planner has planned the change' });
        const executePlanningPipeline = sandbox.spy(hungPlanner.ops, 'executePlanningPipeline');

        proxy.wake();
        await hungPlanner.runningFlush;

        expect(count(GIVES_UP)).toBe(1);
        expect(executePlanningPipeline.callCount).toBe(0);
    });

    it('lets another instance lead', async () => {
        // The first instance does not run for the leadership again.
        const onGivingUp = () => (first.scheduler.leaderElector.options.lockHeartbeatMs = 60_000);
        const first = await createInstance({ isBehindProxy: true, onGivingUp });
        const second = await createInstance();
        const silenced = proxy.silenceNext('scheduledAt');
        const starting = first.start();
        await silenced;
        await second.start();

        await expectHandles('after');
        await starting;

        expect(second.count('Reactive task planner started.')).toBe(1);
        expect((await globals.findOne({ _id: REACTIVE_TASK_META_DOC_ID }))!.lock.instanceId).toBe(second.scheduler.instanceId);
    });

    async function startWithHangingCleanup(options: Document = {}) {
        const getNextCleanupDate = (date?: Date) => new Date((date?.getTime() ?? 0) + 24 * 60 * 60 * 1000);
        await source.insertOne({ _id: 'existing' });
        const instance = await createInstance({ isBehindProxy: true, getNextCleanupDate, ...options });
        await globals.insertOne({ _id: PLANNER_STATE_DOC_ID, cleanupPlannedAt: new Date(0) });
        // Only its search for the next records needs these two fields.
        const isPeriodicCleanup = (data: Buffer) => /projection[^]{1,20}task[^]{1,20}sourceDocId/.test(data.toString('latin1'));
        const silenced = proxy.silenceNext(isPeriodicCleanup);
        const starting = instance.start();
        await silenced;
        return { ...instance, starting };
    }

    it('gives the lock of a hanging cleanup back when it stops', async () => {
        const locks = client.db().collection('locks');
        const { stop, starting, count } = await startWithHangingCleanup({ hangLimitMs: 60_000 });
        expect(await locks.countDocuments()).toBe(1);

        await stop();
        await starting;

        expect(count(GIVES_UP)).toBe(0);
        await waitUntil(async () => (await locks.countDocuments()) === 0, { message: 'the lock was released' });
    });

    it('gives the lock of a hanging cleanup back, so that the next planner can clean up', async () => {
        const { count, starting } = await startWithHangingCleanup();
        await starting;

        await waitUntil(async () => (await globals.findOne({ _id: PLANNER_STATE_DOC_ID }))!.lastCleanupAt, {
            timeoutMs: 20_000,
            message: 'the cleanup ran',
        });

        expect(count(GIVES_UP)).toBe(1);
        await expectHandles('after');
    });

    it('stops in a limited time while the start hangs, and the next start does not wait for it', async () => {
        const { errors, start, stop, count } = await createInstance({ isBehindProxy: true });
        const silenced = proxy.silenceNext('scheduledAt');
        const starting = start();
        await silenced;

        const stopBegan = Date.now();
        await stop();
        await starting;
        expect(Date.now() - stopBegan).toBeLessThan(4000);
        await start();
        await expectHandles('in the next run');
        proxy.wake();
        await expectHandles('after the late reply');

        expect(count('Reactive task planner started.')).toBe(2);
        expect(count(GIVES_UP)).toBe(0);
        expect(errors).toEqual([]);
    });

    it('gives a slow operation more time with every try', async () => {
        const { scheduler, start, count } = await createInstance();
        const [{ repository, tasksCollection }] = scheduler.registry.getAllEntries();
        await tasksCollection.insertOne({ sourceDocId: 'any', task: 'other', status: 'completed', nextRunAt: null });
        const migrate = sandbox.stub(repository, 'migrateLegacyScheduledFields').callsFake(async () => {
            const wait = { $function: { body: `function () { sleep(${1.5 * HANG_LIMIT_MS}); return true; }`, args: [], lang: 'js' } };
            await tasksCollection.findOne({ $expr: wait });
            return 0;
        });

        await start();
        await waitUntil(() => count('Reconciliation complete.') > 0, { timeoutMs: 30_000, message: 'the start was finished' });

        expect(count(GIVES_UP)).toBe(migrate.callCount - 1);
        expect(migrate.callCount).toBeGreaterThan(1);
        await expectHandles('after');
    });

    it('doubles the limit only for trouble that comes back soon', async () => {
        const { scheduler, start, count } = await createInstance();
        await start();
        let silentMs = 0;
        sandbox.stub(Object.getPrototypeOf(scheduler.taskPlanner), 'silentMs').get(() => silentMs);
        const now = process.uptime();
        const uptime = sandbox.stub(process, 'uptime').returns(now);
        const planners: unknown[] = [scheduler.taskPlanner];
        const waitForNextPlanner = async () => {
            await waitUntil(() => !planners.includes(scheduler.taskPlanner), { timeoutMs: 20_000, message: 'the next planner leads' });
            planners.push(scheduler.taskPlanner);
        };
        const beSilentFor = async (ms: number) => {
            silentMs = ms;
            await waitUntil(() => count(GIVES_UP) === planners.length, { timeoutMs: 20_000, message: `the leader gave up after ${ms} ms` });
            silentMs = 0;
            await waitForNextPlanner();
        };

        await beSilentFor(HANG_LIMIT_MS);
        silentMs = 2 * HANG_LIMIT_MS - 1;
        await wait(3 * LOCK.lockHeartbeatMs);
        expect(count(GIVES_UP)).toBe(1);

        uptime.returns(now + (21 * HANG_LIMIT_MS) / 1000);
        await beSilentFor(2 * HANG_LIMIT_MS);
        await beSilentFor(2 * HANG_LIMIT_MS);
    });

    it('keeps the lead during a long scan whose batches go on', async () => {
        const BATCH_MS = 500;
        await source.insertMany(Array.from({ length: LONGER_THAN_THE_LIMIT_MS / BATCH_MS }, (_, i) => ({ _id: `d${i}` })));
        const { scheduler, start, count } = await createInstance({ batchSize: 1 });
        const [{ sourceCollection }] = scheduler.registry.getAllEntries();
        const aggregate = sourceCollection.aggregate.bind(sourceCollection);
        sandbox.stub(sourceCollection, 'aggregate').callsFake((pipeline: any, options: any) => {
            const cursor = aggregate(pipeline, options);
            if (!pipeline.some((stage: Document) => stage.$merge)) return cursor;
            return { toArray: () => new Promise((resolve) => setTimeout(resolve, BATCH_MS)).then(() => cursor.toArray()) };
        });

        await start();

        expect(count(GIVES_UP)).toBe(0);
        expect(count('Reactive task planner started.')).toBe(1);
        await waitUntil(() => handled.length === LONGER_THAN_THE_LIMIT_MS / BATCH_MS, { message: 'all the tasks ran' });
    });
});
