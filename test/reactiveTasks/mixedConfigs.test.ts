import { range } from 'lodash';
import { Binary, BSONRegExp, Collection, Document, MongoClient, MongoClientOptions } from 'mongodb';
import * as Mongodash from '../../src';
import { CODE_REACTIVE_TASK_YIELDED, PLANNER_STATE_DOC_ID, REACTIVE_TASK_META_DOC_ID, ReactiveTask } from '../../src/reactiveTasks';
import { ReactiveTaskOps } from '../../src/reactiveTasks/ReactiveTaskOps';
import { createTriggerSignature } from '../../src/reactiveTasks/triggerSignature';
import { getEndOfYieldedTimes, toYieldedTime } from '../../src/reactiveTasks/yieldedTime';
import { getNewInstance, wait, waitUntil } from '../testHelpers';

const { getConnectionString } = require('../../tools/testingDatabase');

type Config = Pick<ReactiveTask<Document>, 'filter' | 'watchProjection' | 'retryPolicy' | 'evolution'> & {
    onRun?: (docId: number) => unknown;
    otherTasks?: string[];
    clientOptions?: MongoClientOptions;
    beforeStart?: (globals: Collection<any>) => void;
};

const MINUTE = 60 * 1000;
const WIDE: Config = { filter: { n: { $gte: 0 } } };
const NARROW: Config = { filter: { n: { $gte: 100 } } };

describe('Reactive tasks - instances with different filters at the same time', () => {
    jest.setTimeout(60000);

    const instances: ReturnType<typeof getNewInstance>[] = [];
    let client: MongoClient;
    let source: Collection<Document & { _id: number }>;
    let tasks: Collection;
    let globals: Collection<Document & { _id: string }>;
    let isDatabaseClean = false;

    beforeAll(async () => {
        client = await new MongoClient(getConnectionString()).connect();
        source = client.db().collection('items');
        tasks = client.db().collection('items_tasks');
        globals = client.db().collection('_mongodash_globals');
    });
    afterAll(() => client.close());

    afterEach(async () => {
        await Promise.all(instances.splice(0).map((instance) => instance.cleanUpInstance()));
        isDatabaseClean = false;
    });

    async function startInstance(
        { filter, watchProjection, retryPolicy, evolution, onRun, otherTasks = [], clientOptions, beforeStart }: Config,
        reactiveTaskConcurrency = 5,
    ) {
        const instance = getNewInstance();
        const errors: string[] = [];
        const started: number[] = [];
        const finished: number[] = [];
        const yielded: string[] = [];
        instance.setOnError((error) => errors.push(error.message));
        const onInfo = ({ code, taskId }: Document) => code === CODE_REACTIVE_TASK_YIELDED && yielded.push(taskId);
        await instance.initInstance({ runCronTasks: false, reactiveTaskConcurrency, onInfo, clientOptions } as any, isDatabaseClean);
        isDatabaseClean = true;
        instances.push(instance);
        const { mongodash } = instance;
        mongodash._scheduler.updateInternalOptions({ minPollMs: 10, maxPollMs: 50, jitterMs: 1, minBatchIntervalMs: 10 });
        for (const task of ['task', ...otherTasks]) {
            await mongodash.reactiveTask({
                task,
                collection: 'items',
                debounce: 0,
                filter: filter as any,
                watchProjection: watchProjection as any,
                retryPolicy,
                evolution,
                handler: async ({ docId, getDocument }) => {
                    started.push(docId as any);
                    await onRun?.(docId as any);
                    await getDocument();
                    finished.push(docId as any);
                },
            });
        }
        beforeStart?.(mongodash.getCollection('_mongodash_globals'));
        await mongodash.startReactiveTasks();
        const stop = async () => {
            instances.splice(instances.indexOf(instance), 1);
            await instance.cleanUpInstance();
        };
        return { mongodash, errors, started, finished, yielded, stop };
    }
    const signatureOf = ({ filter, watchProjection }: Config) => createTriggerSignature({ filter, watchProjection } as Document);
    const setConfigOfLeader = (config: Config) =>
        globals.updateOne({ _id: REACTIVE_TASK_META_DOC_ID }, { $set: { 'tasks.task.triggerConfig': { filter: '', signature: signatureOf(config) } } });
    async function skipChangesSoFar() {
        await globals.updateOne({ _id: PLANNER_STATE_DOC_ID }, { $unset: { streamState: '' } });
        const { operationTime } = await client.db().command({ hello: 1 });
        await globals.updateOne({ _id: PLANNER_STATE_DOC_ID }, { $set: { 'streamState.startOperationTime': operationTime } });
    }
    const waitForReconciliation = () =>
        waitUntil(async () => (await globals.findOne({ 'reconciliation.task': true })) !== null, { message: 'the task is reconciled' });
    const waitForCount = (count: number, filter: Document) =>
        waitUntil(async () => (await tasks.countDocuments(filter)) === count, { timeoutMs: 30000, message: `${count} records ${JSON.stringify(filter)}` });

    it.each<[string, Config, Config]>([
        ['filter', { filter: { n: { $gte: 0 } } }, { filter: { n: { $gte: 100 } } }],
        ['watchProjection', { watchProjection: { n: 1, m: 1 } }, { watchProjection: { n: 1 } }],
    ])('leaves a task that was planned with another %s to an instance that has it', async (_, newConfig, oldConfig) => {
        const ids = range(20);
        await startInstance(newConfig, 0);
        const oldWorker = await startInstance(oldConfig);
        await source.insertMany(ids.map((_id) => ({ _id, n: _id, m: _id })));

        await waitForCount(ids.length, { yieldedSince: { $exists: true } });
        const newWorker = await startInstance(newConfig);
        await waitUntil(() => newWorker.finished.length > 0, { timeoutMs: 30000, message: 'both workers run' });
        await oldWorker.stop();
        await waitForCount(ids.length, { status: 'completed', attempts: 1 });

        expect(newWorker.finished.sort((a, b) => a - b)).toEqual(ids);
        expect(oldWorker.started).toEqual([]);
        expect([...oldWorker.errors, ...newWorker.errors]).toEqual([]);
    });

    it('runs a task of another config when the document matches here too, and finishes one whose document is deleted', async () => {
        await startInstance({ filter: { n: { $gte: 0 } } }, 0);
        await source.insertMany([
            { _id: 1, n: 100 },
            { _id: 2, n: 1 },
        ]);
        await waitForCount(2, {});
        await source.deleteOne({ _id: 2 });

        const worker = await startInstance({ filter: { n: { $gte: 100 } } });
        await waitForCount(2, { status: 'completed' });

        expect(worker.finished).toEqual([1]);
        expect(await tasks.countDocuments({ yieldedSince: { $exists: true } })).toBe(0);
    });

    it('stops waiting after an hour and reports it once', async () => {
        await startInstance(WIDE, 0);
        await source.insertMany(range(6).map((_id) => ({ _id, n: 1 })));
        await waitForCount(6, {});
        await tasks.updateMany({}, { $set: { yieldedSince: new Date(Date.now() - 61 * MINUTE) } });
        await tasks.updateOne({ sourceDocId: 5 }, { $set: { yieldedSince: new Date(Date.now() - 55 * MINUTE) } });

        const worker = await startInstance(NARROW);
        await waitForCount(5, { status: 'completed', yieldedSince: { $exists: false }, lastObservedValues: null });
        await waitForCount(1, { sourceDocId: 5, status: 'pending', nextRunAt: { $lt: getEndOfYieldedTimes(new Date()) } });

        expect(worker.started.sort()).toEqual(range(5));
        expect(worker.finished).toEqual([]);
        expect(worker.errors).toEqual([
            expect.stringMatching(/^Reactive task 'task' is planned with another filter or watchProjection than this instance has/),
        ]);
        expect(await globals.findOne({ yieldedRuns: { $exists: true } })).toBeNull();
    });

    it.each([
        ['planned with that config', WIDE],
        ['planned with a third config', { filter: { n: { $gte: -1 } } }],
    ])('waits longer than an hour while an instance with the config of the leader works on such tasks, here one %s', async (_, plannedWith) => {
        await startInstance(WIDE, 0);
        await source.insertOne({ _id: 1, n: 1 });
        await waitForCount(1, { status: 'pending' });
        await tasks.updateOne({}, { $set: { yieldedSince: new Date(), triggerSignature: signatureOf(plannedWith) } });
        const rightWorker = await startInstance(WIDE);
        await waitForCount(1, { status: 'completed' });
        await rightWorker.stop();
        await source.insertOne({ _id: 2, n: 1 });
        await waitForCount(1, { status: 'pending' });
        await tasks.updateOne({ status: 'pending' }, { $set: { yieldedSince: new Date(Date.now() - 90 * MINUTE) } });

        const worker = await startInstance(NARROW);
        await waitUntil(() => worker.yielded.length > 0, { message: 'the task is left to others' });
        const longAgo = new Date(Date.now() - 61 * MINUTE);
        await globals.updateOne({ yieldedRuns: { $exists: true } }, { $set: { 'yieldedRuns.task': longAgo } });
        await waitForCount(2, { status: 'completed' });

        expect(rightWorker.finished).toEqual([1]);
        expect(worker.started).toEqual([2]);
        expect(worker.errors).toHaveLength(1);
    });

    it('takes a task that it left to others only once in a while, and takes other tasks in the meantime', async () => {
        await startInstance(WIDE, 0);
        const worker = await startInstance(NARROW);
        await source.insertMany(range(20).map((_id) => ({ _id, n: 1 })));
        await waitForCount(20, { yieldedSince: { $exists: true } });

        for (const _id of range(100, 110)) {
            await source.insertOne({ _id, n: 100 });
            await waitForCount(1, { sourceDocId: _id, status: 'completed' });
        }

        expect(worker.finished).toEqual(range(100, 110));
        expect(new Set(worker.yielded).size).toBe(20);
        expect(worker.yielded.length).toBeLessThan(40);
    });

    it('finishes the tasks that it left to others when the leader has its config later', async () => {
        await startInstance(WIDE, 0);
        const worker = await startInstance(NARROW);
        await source.insertMany(range(20).map((_id) => ({ _id, n: 1 })));
        await waitForCount(20, { yieldedSince: { $exists: true } });

        await setConfigOfLeader(NARROW);
        await waitForCount(20, { status: 'completed' });

        expect(worker.started.sort((a, b) => a - b)).toEqual(range(20));
    });

    it('shows when a task that was left to others was due', async () => {
        await startInstance(WIDE, 0);
        const { mongodash } = await startInstance(NARROW);
        await source.insertOne({ _id: 1, n: 1 });
        await waitForCount(1, { yieldedSince: { $exists: true } });

        const { items } = await mongodash.getReactiveTasks({ task: 'task' });

        expect(items).toEqual([expect.objectContaining({ status: 'pending', nextRunAt: items[0].yieldedSince })]);
        const dashboardList = await new mongodash.OperationalTaskController(mongodash._scheduler).getReactiveTasks({ task: 'task' });
        expect(dashboardList.items).toEqual([expect.objectContaining({ status: 'pending', nextRunAt: items[0].yieldedSince })]);
    });

    it('notes at most once a minute that an instance with the config of the leader works on such tasks', async () => {
        await startInstance(WIDE, 0);
        await source.insertMany([1, 2].map((_id) => ({ _id, n: 100 })));
        await waitForCount(2, { status: 'pending' });
        await tasks.updateMany({}, { $set: { yieldedSince: new Date() } });
        const firstNote = new Date(0);

        const replaceNote = () => globals.updateOne({ 'yieldedRuns.task': { $exists: true } }, { $set: { 'yieldedRuns.task': firstNote } });
        const onRun = jest.fn().mockImplementationOnce(replaceNote);
        await startInstance({ ...WIDE, onRun }, 1);
        await waitForCount(2, { status: 'completed' });

        expect(await globals.findOne({ yieldedRuns: { $exists: true } })).toMatchObject({ yieldedRuns: { task: firstNote } });
    });

    it('takes a task that others have just left when its document matches here', async () => {
        await startInstance(WIDE, 0);
        await source.insertOne({ _id: 1, n: 1 });
        await waitForCount(1, { status: 'pending' });
        await tasks.updateOne({}, { $set: { yieldedSince: new Date(), nextRunAt: toYieldedTime(new Date()) } });

        const worker = await startInstance({ filter: { n: { $gte: -1 } } });
        await waitForCount(1, { status: 'completed' });

        expect(worker.finished).toEqual([1]);
        expect(await globals.findOne({ yieldedRuns: { $exists: true } })).toBeNull();
    });

    it('finishes waiting tasks at once when the leader has another filter than before', async () => {
        const oldLeader = await startInstance(WIDE, 0);
        await source.insertMany([
            { _id: 1, n: 100 },
            { _id: 2, n: 1 },
        ]);
        await waitForCount(2, {});
        await oldLeader.stop();

        const instance = await startInstance(NARROW);
        await waitForCount(2, { status: 'completed' });

        expect(instance.started.sort()).toEqual([1, 2]);
        expect(instance.finished).toEqual([1]);
        expect(instance.errors).toEqual([]);
        expect(instance.yielded).toEqual([]);
    });

    it('finishes a task when no leader has stored a config', async () => {
        await startInstance(WIDE, 0);
        await source.insertOne({ _id: 1, n: 1 });
        await waitForCount(1, { status: 'pending' });
        await globals.updateOne({ _id: REACTIVE_TASK_META_DOC_ID }, { $unset: { 'tasks.task.triggerConfig': '' } });

        const worker = await startInstance(NARROW);
        await waitForCount(1, { status: 'completed' });

        expect(worker.started).toEqual([1]);
        expect(worker.yielded).toEqual([]);
    });

    it('runs a task that an instance with another filter finished without a run, when the leader has the right filter again', async () => {
        const firstNew = await startInstance(WIDE, 0);
        await source.insertOne({ _id: 1, n: 1 });
        await waitForCount(1, { status: 'pending' });
        await firstNew.stop();
        const old = await startInstance(NARROW);
        await waitForCount(1, { status: 'completed' });
        await old.stop();

        const secondNew = await startInstance(WIDE);
        await waitUntil(() => secondNew.finished.length > 0, { message: 'the task ran' });
        await secondNew.stop();
        const thirdNew = await startInstance({ filter: { n: { $gte: -1 } } });
        await waitForReconciliation();
        await waitForCount(1, { status: 'completed' });

        expect(old.finished).toEqual([]);
        expect(secondNew.finished).toEqual([1]);
        expect(thirdNew.started).toEqual([]);
    });

    describe('when a leader with another config starts during the run', () => {
        const OLD: Config = { filter: { active: true }, watchProjection: { n: 1 } };
        const NEW: Config = { filter: { n: { $gte: 0 } }, watchProjection: { n: 1 } };

        /** What a new leader does: it stores its config and scans the documents. */
        async function scanAsLeader(config: Config, { mongodash }: { mongodash: typeof Mongodash }) {
            await setConfigOfLeader(config);
            await new ReactiveTaskOps(mongodash._scheduler.getRegistry(), () => {}).executePlanningPipeline('items', [1]);
        }

        it.each<[string, Config]>([
            ['its own config', OLD],
            ['the config of the new leader', NEW],
        ])('does not finish a task planned with %s as skipped', async (_, plannedWith) => {
            const planners = { old: await startInstance(OLD, 0), new: await startInstance(NEW, 0) };
            await source.insertOne({ _id: 1, n: 1, active: true });
            await waitForCount(1, { status: 'pending' });
            await scanAsLeader(plannedWith, plannedWith === OLD ? planners.old : planners.new);
            await setConfigOfLeader(OLD);

            const onRun = async () => {
                await source.updateOne({ _id: 1 }, { $set: { active: false } });
                await scanAsLeader(NEW, planners.new);
            };
            const worker = await startInstance({ ...OLD, onRun });
            await waitForCount(1, { status: 'pending', yieldedSince: { $exists: true } });

            expect(worker.started).toEqual([1]);
            expect(await tasks.findOne({})).toMatchObject({ lastObservedValues: { n: 1 }, attempts: 0, triggerSignature: signatureOf(NEW) });
            const newWorker = await startInstance(NEW);
            await waitForCount(1, { status: 'completed' });
            expect(newWorker.finished).toEqual([1]);
        });

        it('keeps the watched values of a skipped task as they are stored', async () => {
            const n = new Map([105, 23].map((key) => [String(key), 1])) as any;
            const WITH_NUMBER: Config = { ...NEW, filter: { n: { $exists: true } } };
            await startInstance(OLD, 0);
            const newPlanner = await startInstance(WITH_NUMBER, 0);
            const onRun = async () => {
                await source.updateOne({ _id: 1 }, { $set: { active: false } });
                await scanAsLeader(WITH_NUMBER, newPlanner);
            };
            const worker = await startInstance({ ...OLD, onRun });
            await source.insertOne({ _id: 1, n, active: true });
            await waitForCount(1, { status: 'pending', yieldedSince: { $exists: true } });

            const newWorker = await startInstance(WITH_NUMBER);
            await waitForCount(1, { status: 'completed' });

            expect(worker.started).toEqual([1]);
            expect(newWorker.finished).toEqual([1]);
            expect(await tasks.findOne({})).not.toHaveProperty('skippedValues');
        });

        it.each<[string, Document | null]>([
            ['of a deleted document', null],
            ['that the new leader does not select either', { _id: 1, n: -1 }],
        ])('finishes a task %s', async (_, newDocument) => {
            await startInstance(OLD, 0);
            const newPlanner = await startInstance(NEW, 0);
            const onRun = async (docId: number) => {
                if (docId !== 1) return;
                if (newDocument) await source.replaceOne({ _id: 1 }, newDocument);
                await scanAsLeader(NEW, newPlanner);
                if (!newDocument) await source.deleteOne({ _id: 1 });
            };
            const worker = await startInstance({ ...OLD, onRun });
            await source.insertOne({ _id: 1, n: 1, active: true });
            await waitForCount(1, { sourceDocId: 1, status: 'completed' });
            await source.insertOne({ _id: 2, n: 2, active: true });
            await waitForCount(1, { sourceDocId: 2, status: 'completed' });

            expect(worker.started).toEqual([1, 2]);
        });

        it('stops only after a skipped task is open again', async () => {
            const LONGER_THAN_THE_STOP_LIMIT_MS = 3000;
            await startInstance(OLD, 0);
            const newPlanner = await startInstance(NEW, 0);
            const onRun = async () => {
                await source.updateOne({ _id: 1 }, { $set: { active: false } });
                await scanAsLeader(NEW, newPlanner);
            };
            const worker = await startInstance({ ...OLD, onRun });
            const { callbacks } = (worker.mongodash._scheduler as any).worker;
            const { loadLeaderState } = callbacks;
            let isAsking = false;
            callbacks.loadLeaderState = async (task: string) => {
                isAsking = true;
                await wait(LONGER_THAN_THE_STOP_LIMIT_MS);
                return loadLeaderState(task);
            };
            await source.insertOne({ _id: 1, n: 1, active: true });
            await waitUntil(() => isAsking, { message: 'the skipped task is stored, and the worker asks for the config of the leader' });

            await worker.mongodash.stopReactiveTasks();

            expect(await tasks.findOne({})).toMatchObject({ status: 'pending', attempts: 0, lastObservedValues: { n: 1 } });
        });
    });

    it('starts no handler once a stop has begun', async () => {
        await startInstance(WIDE, 0);
        const worker = await startInstance(NARROW);
        const { callbacks } = (worker.mongodash._scheduler as any).worker;
        const { loadLeaderState } = callbacks;
        let stopping: Promise<void> | undefined;
        callbacks.loadLeaderState = async (task: string) => {
            stopping ??= worker.mongodash.stopReactiveTasks();
            return loadLeaderState(task);
        };

        await source.insertOne({ _id: 1, n: 100 });
        await waitUntil(() => stopping !== undefined, { message: 'the worker asks for the config of the leader' });
        await stopping;

        expect(worker.started).toEqual([]);
        expect(await tasks.findOne({})).toMatchObject({ status: 'pending', attempts: 0 });
    });

    it.each<[string, Config, number, number, boolean]>([
        ['gives a task back when the question about the leader took nearly as long as the lock', NARROW, 0, 900, true],
        ['counts the time of the claim too', NARROW, 500, 400, true],
        ['runs a task at once when there was nothing to ask', WIDE, 900, 0, false],
    ])('%s', async (_, config, claimMs, questionMs, isGivenBack) => {
        await startInstance(WIDE, 0);
        const worker = await startInstance(config, 1);
        const { callbacks, internalOptions } = (worker.mongodash._scheduler as any).worker;
        internalOptions.visibilityTimeoutMs = 1000;
        const { repository } = (worker.mongodash._scheduler as any).registry.getEntry('items');
        const findAndLockNextTask = repository.findAndLockNextTask.bind(repository);
        const startedBeforeClaim: number[] = [];
        repository.findAndLockNextTask = async (...args: unknown[]) => {
            const record = await findAndLockNextTask(...args);
            if (record && startedBeforeClaim.push(worker.started.length) === 1) await wait(claimMs);
            return record;
        };
        const { loadLeaderState } = callbacks;
        callbacks.loadLeaderState = async (task: string) => {
            if (startedBeforeClaim.length === 1) await wait(questionMs);
            return loadLeaderState(task);
        };

        await source.insertOne({ _id: 1, n: 100 });
        await waitForCount(1, { status: 'completed', attempts: 1 });

        expect(startedBeforeClaim).toEqual(isGivenBack ? [0, 0] : [0]);
        expect(worker.finished).toEqual([1]);
    });

    it('looks at the older tasks that it left to others also while new ones keep coming', async () => {
        await startInstance(WIDE, 0);
        const worker = await startInstance(NARROW);
        await source.insertOne({ _id: 1, n: 1 });
        await waitForCount(1, { yieldedSince: { $exists: true } });
        const { skipsYieldedUntil } = (worker.mongodash._scheduler as any).worker;

        await source.insertOne({ _id: 2, n: 1 });
        await waitForCount(2, { yieldedSince: { $exists: true } });

        expect((worker.mongodash._scheduler as any).worker.skipsYieldedUntil).toBe(skipsYieldedUntil);
    });

    it('runs a claimed task whose definition was removed by a late check meanwhile', async () => {
        const worker = await startInstance({});
        const { registry } = worker.mongodash._scheduler as any;
        const { repository, tasks: definitions } = registry.getEntry('items');
        const findAndLockNextTask = repository.findAndLockNextTask.bind(repository);
        repository.findAndLockNextTask = async (...args: unknown[]) => {
            const record = await findAndLockNextTask(...args);
            if (record) [definitions, registry.tasksByIdentifiers].forEach((map) => map.delete('task'));
            return record;
        };

        await source.insertOne({ _id: 1 });

        await waitForCount(1, { status: 'completed' });
        expect(worker.finished).toEqual([1]);
        expect(worker.errors).toEqual([]);
    });

    it.each<[string, Document]>([
        ['of its own config', {}],
        ['without a signature', { $unset: { triggerSignature: '' } }],
    ])('does not check a task %s before the run', async (_, update) => {
        await startInstance(NARROW, 0);
        await source.insertOne({ _id: 1, n: 100 });
        await waitForCount(1, { status: 'pending' });
        await tasks.updateOne({}, { $set: { 'lastObservedValues.n': 101 }, ...update });
        await setConfigOfLeader(WIDE);

        const worker = await startInstance(NARROW);
        await waitForCount(1, { status: 'completed' });

        expect(worker.started).toEqual([1]);
        expect(worker.yielded).toEqual([]);
    });

    it('plans unfinished tasks again in a scan with a new config, and leaves finished ones as they are', async () => {
        const oldLeader = await startInstance(NARROW, 0);
        await source.insertMany(range(2).map((_id) => ({ _id, n: 100 })));
        await source.insertOne({ _id: 2, n: 1 });
        await waitForCount(2, { status: 'pending', triggerSignature: signatureOf(NARROW) });
        await oldLeader.stop();
        const yieldFields = { yieldedSince: new Date(), nextRunAt: toYieldedTime(new Date()) };
        await tasks.updateOne({ sourceDocId: 0 }, { $set: yieldFields });
        await tasks.updateOne({ sourceDocId: 1 }, { $set: { status: 'completed', nextRunAt: null } });
        const [unfinished, finished] = await tasks.find().sort({ sourceDocId: 1 }).toArray();

        await startInstance(WIDE, 0);
        await waitForCount(1, { sourceDocId: 2 });

        const { yieldedSince, ...others } = unfinished;
        expect(yieldedSince).toBeInstanceOf(Date);
        expect(
            await tasks
                .find({ sourceDocId: { $lt: 2 } })
                .sort({ sourceDocId: 1 })
                .toArray(),
        ).toEqual([{ ...others, triggerSignature: signatureOf(WIDE), nextRunAt: unfinished.dueAt }, finished]);
    });

    it.each<[string, () => unknown]>([
        ['succeeds', () => undefined],
        ['fails', () => Promise.reject(new Error('failure'))],
    ])('forgets how long the task waited when a run %s', async (_, onRun) => {
        await startInstance(WIDE, 0);
        await source.insertOne({ _id: 1, n: 1 });
        await waitForCount(1, { status: 'pending' });
        await tasks.updateOne({}, { $set: { yieldedSince: new Date() } });

        await startInstance({ ...WIDE, onRun, retryPolicy: { type: 'fixed', interval: '1h' } });
        await waitForCount(1, { lastFinalizedAt: { $exists: true }, attempts: 1 });

        await waitForCount(1, { yieldedSince: { $exists: false } });
    });

    it('scans the documents of a task again after a leader that did not have the task', async () => {
        const config = { ...WIDE, watchProjection: { n: 1 } };
        const firstNew = await startInstance({ ...config, otherTasks: ['added'] });
        await source.insertOne({ _id: 1, n: 1 });
        await waitForCount(2, { status: 'completed' });
        await firstNew.stop();
        const old = await startInstance(config);
        await source.insertOne({ _id: 2, n: 1 });
        await waitForCount(3, { status: 'completed' });
        await old.stop();

        const secondNew = await startInstance({ ...config, otherTasks: ['added'] });
        await waitForCount(1, { task: 'added', sourceDocId: 2, status: 'completed' });

        expect(secondNew.finished).toEqual([2]);
    });

    it.each<[string, Config]>([
        ['with a pattern that BSON stores with another flag', { filter: { s: /^A/gi } }],
        ['with a pattern that JavaScript does not have', { filter: { s: new BSONRegExp('(?i)^a', 's') } }],
        ['with a pattern next to other conditions of a field', { filter: { s: { $regex: '^A', $options: 'i', $ne: 'x' } } }],
        ['with an undefined value', { filter: { s: 'abc' }, watchProjection: { s: 1, other: undefined } as any }],
        [
            'with a UUID, when the client reads bytes as buffers',
            { filter: { id: { $ne: new Binary(Buffer.alloc(16), Binary.SUBTYPE_UUID) } }, clientOptions: { promoteBuffers: true } },
        ],
    ])('starts again and does not scan the documents for the same config %s', async (_, config) => {
        const first = await startInstance(config, 0);
        await waitForReconciliation();
        await first.stop();
        await source.insertOne({ _id: 1, s: 'abc' });
        await skipChangesSoFar();

        const second = await startInstance(config);
        await source.insertOne({ _id: 2, s: 'abc' });
        await waitForCount(1, { sourceDocId: 2, status: 'completed' });

        expect(second.finished).toEqual([2]);
        expect(await tasks.countDocuments({})).toBe(1);
    });

    it('runs nothing after a stop that did not wait for the config of the leader', async () => {
        await startInstance(WIDE, 0);
        const worker = await startInstance(NARROW);
        const { callbacks } = (worker.mongodash._scheduler as any).worker;
        const { loadLeaderState } = callbacks;
        let answer: (() => void) | undefined;
        callbacks.loadLeaderState = async (task: string) => {
            await new Promise<void>((resolve) => (answer = resolve));
            return loadLeaderState(task);
        };
        await source.insertOne({ _id: 1, n: 100 });
        await waitUntil(() => answer !== undefined, { message: 'the worker asks for the config of the leader' });

        await worker.mongodash.stopReactiveTasks();
        answer!();

        await waitForCount(1, { status: 'pending', attempts: 0, nextRunAtByServer: { $exists: false } });
        expect(worker.started).toEqual([]);
    });

    it.each<[string, number, Document, number[]]>([
        ['runs a task whose document matches here', 100, { status: 'completed', attempts: 1 }, [1]],
        ['leaves another task to others', 5, { status: 'pending', attempts: 0, yieldedSince: { $exists: true } }, []],
    ])('%s when it cannot ask for the config of the leader', async (_name, n, expected, started) => {
        await startInstance(WIDE, 0);
        const worker = await startInstance(NARROW);
        const { callbacks } = (worker.mongodash._scheduler as any).worker;
        callbacks.loadLeaderState = async () => {
            throw new Error('no answer');
        };

        await source.insertOne({ _id: 1, n });

        await waitForCount(1, { ...expected, nextRunAtByServer: { $exists: false } });
        expect(worker.started).toEqual(started);
        expect(worker.errors[0]).toBe('no answer');
    });

    it('lets any instance finish a task that was retried by hand', async () => {
        const oldLeader = await startInstance({ filter: { n: { $gte: 0 } } });
        await source.insertOne({ _id: 1, n: 1 });
        await waitForCount(1, { status: 'completed' });
        await oldLeader.stop();

        const instance = await startInstance({ filter: { n: { $gte: 100 } } });
        await instance.mongodash.retryReactiveTasks({ task: 'task' });
        await waitUntil(() => instance.started.length === 1, { message: 'the task ran again' });
        await waitForCount(1, { status: 'completed', yieldedSince: { $exists: false } });

        expect(instance.finished).toEqual([]);
    });

    it('leaves a task to an instance of 2.x only while a leader of 2.x is at work', async () => {
        await startInstance(WIDE, 0);
        await source.insertOne({ _id: 1, n: 1 });
        await waitForCount(1, { status: 'pending' });
        await tasks.updateOne({}, { $set: { triggerSignature: 'of 2.x' } });
        const configOf2x = { filter: { $gte: ['$n', 0] }, watchProjection: {} };
        await globals.updateOne({ _id: REACTIVE_TASK_META_DOC_ID }, { $set: { 'tasks.task.triggerConfig': configOf2x } });

        const worker = await startInstance(NARROW);
        await waitForCount(1, { status: 'pending', yieldedSince: { $exists: true } });
        expect(worker.started).toEqual([]);

        await setConfigOfLeader(NARROW);
        await waitForCount(1, { status: 'completed' });
        expect(worker.started).toEqual([1]);
    });

    it('counts a failed check of the document as a run, never as a reason to finish the task', async () => {
        await startInstance(WIDE, 0);
        await source.insertOne({ _id: 1, n: 0 });
        await waitForCount(1, { status: 'pending' });

        const worker = await startInstance({ filter: { $expr: { $gt: [{ $divide: [1, '$n'] }, 0] } }, retryPolicy: { type: 'fixed', interval: '1h' } });

        await waitForCount(1, { status: 'pending', attempts: 1, firstErrorAt: { $ne: null } });
        expect(worker.started).toEqual([1]);
    });

    it('starts the hour again when the document changes', async () => {
        await startInstance({ filter: { n: { $gte: 0 } } }, 0);
        const worker = await startInstance({ filter: { n: { $gte: 100 } } });
        await source.insertOne({ _id: 1, n: 1 });
        const { yieldedSince } = await waitUntil(() => tasks.findOne({ yieldedSince: { $exists: true } }), { message: 'the task is left to others' });

        await source.updateOne({ _id: 1 }, { $set: { n: 2 } });

        await waitForCount(1, { yieldedSince: { $gt: yieldedSince } });
        expect(worker.started).toEqual([]);
    });
});
