import { noop } from 'lodash';
import { Collection } from 'mongodb';
import { createSandbox, SinonStub } from 'sinon';
import { PLANNER_STATE_DOC_ID } from '../../src/reactiveTasks/ReactiveTaskTypes';
import { getNewInstance, waitUntil } from '../testHelpers';

jest.setTimeout(30_000);

const SOURCE = 'backpressure';
const BATCH_SIZE = 10;
const MAX_WAITING = 10 * BATCH_SIZE;
const BACKLOG = 1000;

describe('Reactive Tasks - reading faster than planning', () => {
    const sandbox = createSandbox();
    let instance: ReturnType<typeof getNewInstance>;
    let scheduler: any;
    let source: Collection<any>;
    let tasks: Collection<any>;
    let planStub: SinonStub;
    let planned: Set<unknown>;
    let savedTokens: { token: string; planned: number }[];
    let settleFirstPlanning: (error?: Error) => void;
    let firstPlanning: { started: boolean; settled: Promise<void> };
    let pendingReads: number;

    const planner = () => scheduler.taskPlannerInstance;
    const insertMany = (from: number, count: number) => source.insertMany(Array.from({ length: count }, (_, i) => ({ _id: from + i })));

    beforeEach(async () => {
        instance = getNewInstance();
        await instance.initInstance({ runCronTasks: false, onInfo: () => undefined });
        scheduler = instance.mongodash._scheduler;
        scheduler.updateInternalOptions({
            lockHeartbeatMs: 200,
            minPollMs: 10,
            maxPollMs: 50,
            jitterMs: 1,
            minBatchIntervalMs: 10,
            batchIntervalMs: 20,
            batchSize: BATCH_SIZE,
        });
        source = instance.mongodash.getCollection(SOURCE);
        tasks = instance.mongodash.getCollection(`${SOURCE}_tasks`);
        await instance.mongodash.reactiveTask({ collection: SOURCE, task: 'backpressureTask', debounce: '1h', handler: async () => undefined });
        await instance.mongodash.startReactiveTasks();

        planned = new Set();
        savedTokens = [];
        const settled = new Promise<void>((resolve, reject) => {
            settleFirstPlanning = (error) => (error ? reject(error) : resolve());
        });
        firstPlanning = { started: false, settled };
        const { ops } = planner();
        const plan = ops.executePlanningPipeline.bind(ops);
        planStub = sandbox.stub(ops, 'executePlanningPipeline').callsFake(async (...args: unknown[]) => {
            if (!firstPlanning.started) {
                firstPlanning.started = true;
                await firstPlanning.settled;
            }
            const failures = await plan(...args);
            (args[1] as unknown[]).forEach((id) => planned.add(id));
            return failures;
        });
        pendingReads = 0;
        const stream = planner().changeStream;
        const next = stream.next.bind(stream);
        stream.next = async (...callback: unknown[]) => {
            if (callback.length) return next(...callback);
            pendingReads++;
            return next().finally(() => pendingReads--);
        };
        const save = planner().saveResumeToken.bind(planner());
        sandbox.stub(planner(), 'saveResumeToken').callsFake(async (...args: any[]) => {
            savedTokens.push({ token: args[0]._data, planned: planned.size });
            await save(...args);
        });
    });

    afterEach(async () => {
        await instance.cleanUpInstance();
        sandbox.restore();
    });

    async function fillWaitingBatch() {
        await waitUntil(() => planner().taskBatch.size >= MAX_WAITING && pendingReads === 0, {
            message: 'the batch is full and the planner has stopped reading',
        });
    }

    it('stops reading while too many changes wait, and then plans all of them in bounded batches', async () => {
        await insertMany(0, BACKLOG);
        await fillWaitingBatch();

        expect(planner().taskBatch.size).toBe(MAX_WAITING);

        settleFirstPlanning();
        await waitUntil(() => planned.size === BACKLOG, { timeoutMs: 15000, message: 'the backlog was planned' });
        expect(await tasks.countDocuments()).toBe(BACKLOG);
        expect(Math.max(...planStub.getCalls().map(({ args }) => args[1].length))).toBeLessThanOrEqual(MAX_WAITING);
    });

    it('moves the saved position after every batch', async () => {
        await insertMany(0, BACKLOG);
        await fillWaitingBatch();
        settleFirstPlanning();
        await waitUntil(() => planned.size === BACKLOG && planner().isEmpty, { timeoutMs: 15000, message: 'the backlog was planned' });

        const progress = [...new Set(savedTokens.filter(({ planned: count }) => count > 0).map(({ token }) => token))];
        expect(progress.length).toBeGreaterThanOrEqual(BACKLOG / MAX_WAITING - 1);
        expect(progress).toEqual([...progress].sort());
    });

    it('does not save the position of a change that still waits behind the running planning', async () => {
        await insertMany(0, 1);
        await waitUntil(() => firstPlanning.started, { message: 'the first change is being planned' });
        await insertMany(1, 1);
        await waitUntil(() => planner().taskBatch.size === 1, { message: 'the second change waits' });
        const waitingToken = planner().streamProgress.lastToken._data;

        settleFirstPlanning();
        await waitUntil(() => planned.size === 2, { message: 'both changes are planned' });

        const tokensAfterTheFirst = savedTokens.filter((saved) => saved.planned === 1).map(({ token }) => token);
        expect(tokensAfterTheFirst).toHaveLength(1);
        expect(tokensAfterTheFirst[0] < waitingToken).toBe(true);
    });

    it('does not save a position past a failed batch while others are waiting', async () => {
        instance.setOnError(noop);
        await insertMany(0, BACKLOG);
        await fillWaitingBatch();
        const firstIds = planStub.firstCall.args[1] as number[];
        const { streamState } = await instance.mongodash.getCollection<any>('_mongodash_globals').findOne({ _id: PLANNER_STATE_DOC_ID });

        settleFirstPlanning(new Error('planning failed'));
        await waitUntil(() => planned.size === BACKLOG, { timeoutMs: 15000, message: 'the backlog was planned' });

        const laterBatches = planStub
            .getCalls()
            .slice(1)
            .map(({ args }) => args[1] as number[]);
        const replay = laterBatches.findIndex((ids) => ids.includes(firstIds[0]));
        const plannedBeforeReplay = new Set(laterBatches.slice(0, replay).flat()).size;
        expect(plannedBeforeReplay).toBeGreaterThan(0);
        const newPositions = savedTokens.filter(({ token }) => token > streamState.resumeToken._data);
        expect(newPositions.filter((saved) => saved.planned <= plannedBeforeReplay)).toEqual([]);
        expect(await tasks.countDocuments()).toBe(BACKLOG);
    });

    it('keeps one entry per document and the order of its changes', async () => {
        await source.insertOne({ _id: 'deleted' });
        await waitUntil(() => firstPlanning.started, { message: 'the planning has started' });
        for (let i = 0; i < 5; i++) await source.updateOne({ _id: 'deleted' }, { $set: { i } });
        await source.insertOne({ _id: 'kept' });
        await source.deleteOne({ _id: 'deleted' });
        await waitUntil(() => [...planner().taskBatch.values()].some((change: any) => change.operationType === 'delete'), {
            intervalMs: 5,
            message: 'the deletion was read',
        });

        expect(planner().taskBatch.size).toBe(2);

        settleFirstPlanning();
        await waitUntil(() => planned.has('kept') && planner().isEmpty, { message: 'the changes were planned' });
        expect(planStub.getCalls().map(({ args }) => args[1])).toEqual([['deleted'], ['kept']]);
    });
});
