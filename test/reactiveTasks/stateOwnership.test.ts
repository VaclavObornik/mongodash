import { Collection, Document } from 'mongodb';
import { adoptStateOf2x } from '../../src/reactiveTasks/adoptStateOf2x';
import { PLANNER_STATE_DOC_ID, REACTIVE_TASK_META_DOC_ID } from '../../src/reactiveTasks/ReactiveTaskTypes';
import { getNewInstance, Instance, waitUntil } from '../testHelpers';

type Globals = Collection<Document & { _id: string }>;

describe('Reactive tasks - who may write the state of the planner', () => {
    jest.setTimeout(60000);

    const TASK = 'task';
    const NEXT_LEADER = { instanceId: 'next', runId: Number.MAX_SAFE_INTEGER };
    let instance: Instance;
    let globals: Globals;
    let source: Collection<Document & { _id: number }>;
    let errors: string[];
    let infos: string[];

    beforeEach(() => init());
    afterEach(() => instance.cleanUpInstance());

    async function init({ keepDatabase = false } = {}) {
        errors = [];
        infos = [];
        instance = getNewInstance();
        instance.setOnError((error) => errors.push(error.message));
        await instance.initInstance({ runCronTasks: false, reactiveTaskConcurrency: 0, onInfo: ({ message }) => infos.push(message) }, { keepDatabase });
        instance.mongodash._scheduler.updateInternalOptions({ minBatchIntervalMs: 10, lockHeartbeatMs: 100 });
        globals = instance.mongodash.getCollection('_mongodash_globals') as any;
        source = instance.mongodash.getCollection('items') as any;
        await instance.mongodash.reactiveTask({ task: TASK, collection: 'items', debounce: 0, handler: async () => {} });
    }

    const { start, getElector, getPlanner } = {
        start: () => instance.mongodash.startReactiveTasks(),
        getElector: () => (instance.mongodash._scheduler as any).leaderElector,
        getPlanner: () => (instance.mongodash._scheduler as any).taskPlanner,
    };
    const count = (message: string) => infos.filter((info) => info === message).length;
    const isScanned = () => count('Reconciliation complete.') > 0;
    const readState = () => globals.findOne({ _id: PLANNER_STATE_DOC_ID });
    const waitForRecord = (sourceDocId: number) =>
        waitUntil(() => instance.mongodash.getCollection('items_tasks').findOne({ sourceDocId }), { timeoutMs: 20000, message: `record of ${sourceDocId}` });

    /** Runs `callback` when the instance has sent the first such write, but before it lands. */
    function beforeWrite(text: string, callback: () => Promise<unknown>, id = PLANNER_STATE_DOC_ID) {
        const updateOne = globals.updateOne.bind(globals);
        let isDone = false;
        jest.spyOn(globals, 'updateOne').mockImplementation(async (...args) => {
            if (!isDone && (args[0] as Document)._id === id && JSON.stringify(args[1]).includes(text)) {
                isDone = true;
                await callback();
            }
            return updateOne(...args);
        });
    }

    it.each<[string, string, Document?]>([
        ['the migrated collections', '"legacyMigratedCollections"'],
        ['the config', '"tasks.task.triggerConfig"'],
        ['the start position', '"streamState.startOperationTime":{'],
        ['the checkpoint of a scan', '"reconciliationState.'],
        ['the mark of a finished scan', '"reconciliation.task":true'],
        ['the position', '"streamState.resumeToken":{'],
        ['the plan of the first cleanup', '"cleanupPlannedAt"'],
        ['the time of the cleanup', '"lastCleanupAt"', { cleanupPlannedAt: new Date(0) }],
    ])('does not replace %s of the next leader when its own write comes late', async (_, text, previousState = {}) => {
        await globals.insertOne({ _id: PLANNER_STATE_DOC_ID, ...previousState });
        const stateOfNextLeader = { _id: PLANNER_STATE_DOC_ID, leader: NEXT_LEADER, reconciliation: { other: true } };
        await source.insertOne({ _id: 1 });
        beforeWrite(text, async () => {
            const lock = { ...NEXT_LEADER, expiresAt: new Date(Date.now() + 60_000) };
            await globals.updateOne({ _id: REACTIVE_TASK_META_DOC_ID }, { $set: { lock } });
            await globals.replaceOne({ _id: PLANNER_STATE_DOC_ID }, stateOfNextLeader);
        });

        await start();
        await waitUntil(() => count('Reactive task planner stopped.') === 1, { timeoutMs: 20000, message: 'the instance noticed the next leader' });
        await getPlanner().waitForBackgroundWork();

        expect(await readState()).toEqual(stateOfNextLeader);
        expect(getElector().isLeader).toBe(false);
        expect(errors).toEqual([]);
    });

    it('does not replace the state of the next leader when the state of 2.x is adopted late', async () => {
        await globals.insertOne({ _id: REACTIVE_TASK_META_DOC_ID, reconciliation: { [TASK]: true } });
        const stateOfNextLeader = { _id: PLANNER_STATE_DOC_ID, leader: NEXT_LEADER };
        beforeWrite('"reconciliation"', () => globals.insertOne(stateOfNextLeader));

        await adoptStateOf2x(globals as never, () => false);

        expect(await readState()).toEqual(stateOfNextLeader);
    });

    it('does not replace the config that the next leader shares with the workers of 2.12', async () => {
        const configOf212 = { filter: { $eq: ['$n', 1] }, watchProjection: {} };
        const lock = { ...NEXT_LEADER, expiresAt: new Date(Date.now() + 60_000) };
        const takeOver = () => globals.updateOne({ _id: REACTIVE_TASK_META_DOC_ID }, { $set: { lock, 'tasks.task.triggerConfig': configOf212 } });
        beforeWrite('"signature"', takeOver, REACTIVE_TASK_META_DOC_ID);

        await start();
        await waitUntil(() => count('Reactive task planner stopped.') === 1, { timeoutMs: 20000, message: 'the instance noticed the next leader' });
        await getPlanner().waitForBackgroundWork();

        expect((await globals.findOne({ _id: REACTIVE_TASK_META_DOC_ID }))!.tasks.task.triggerConfig).toEqual(configOf212);
        expect(errors).toEqual([]);
    });

    it('sees everything that the previous leader has written until the claim', async () => {
        await start();
        await waitUntil(isScanned, { timeoutMs: 20000, message: 'the first scan' });
        const { leader, ...state } = (await readState())!;
        await instance.cleanUpInstance();
        await init({ keepDatabase: true });
        const aggregate = jest.spyOn(source, 'aggregate');
        await globals.replaceOne({ _id: PLANNER_STATE_DOC_ID }, { leader });
        beforeWrite('"leader"', () => globals.updateOne({ _id: PLANNER_STATE_DOC_ID, 'leader.runId': leader.runId }, { $set: state }));

        await start();
        await waitUntil(isScanned, { timeoutMs: 20000, message: 'the second start' });

        expect(aggregate).not.toHaveBeenCalled();
        const { instanceId } = instance.mongodash._scheduler as any;
        const { tasks, reconciliation } = state;
        expect(await readState()).toMatchObject({ tasks, reconciliation, leader: { instanceId, runId: getElector().runId } });
    });

    it('begins again when the state was deleted', async () => {
        await start();
        await waitUntil(isScanned, { timeoutMs: 20000, message: 'the first scan' });

        await globals.deleteOne({ _id: PLANNER_STATE_DOC_ID });
        await source.insertOne({ _id: 1 });
        await waitForRecord(1);

        await waitUntil(async () => (await readState())?.reconciliation?.[TASK], { timeoutMs: 20000, message: 'a new state' });
        expect(errors).toEqual([]);
    });

    it('does not replace the state of a newer run of the same instance', async () => {
        await start();
        await waitUntil(isScanned, { timeoutMs: 20000, message: 'the scan' });
        const planner = getPlanner();
        const { runId } = getElector();
        await instance.mongodash.stopReactiveTasks();
        await globals.updateOne({ _id: PLANNER_STATE_DOC_ID }, { $set: { 'leader.runId': runId + 1 } });

        await planner.saveResumeToken({ _data: 'late' });

        expect((await readState())!.streamState?.resumeToken).not.toEqual({ _data: 'late' });
    });

    it('starts no election when the last write of an ended run finds the next leader', async () => {
        await start();
        await waitUntil(isScanned, { timeoutMs: 20000, message: 'the scan' });
        await globals.updateOne({ _id: PLANNER_STATE_DOC_ID }, { $set: { leader: NEXT_LEADER } });
        const forceLoseLeader = jest.spyOn(getElector(), 'forceLoseLeader');
        const planner = getPlanner();

        await instance.mongodash.stopReactiveTasks();
        forceLoseLeader.mockClear();
        await planner.saveResumeToken({ _data: 'late' });

        expect(forceLoseLeader).not.toHaveBeenCalled();
        expect((await readState())!.streamState?.resumeToken).not.toEqual({ _data: 'late' });
    });
});
