import { ChangeStream, Collection } from 'mongodb';
import { createSandbox } from 'sinon';
import { getNewInstance, waitUntil } from '../testHelpers';

jest.setTimeout(30_000);

const SOURCE = 'streamFailures';

function createGate() {
    let markReached!: () => void;
    let open!: () => void;
    let fail!: (error: Error) => void;
    const reached = new Promise<void>((resolve) => (markReached = resolve));
    const opened = new Promise<void>((resolve, reject) => {
        open = resolve;
        fail = reject;
    });
    const pass = async () => {
        markReached();
        await opened;
    };
    return { reached, open, fail, pass };
}

describe('Reactive Tasks - failures of the change stream', () => {
    const sandbox = createSandbox();
    let instance: ReturnType<typeof getNewInstance>;
    let scheduler: any;
    let source: Collection<any>;
    let handled: Set<string>;
    let infos: { code: string; message: string }[];
    let errors: Error[];
    let streams: ChangeStream[];

    beforeEach(async () => {
        instance = getNewInstance();
        handled = new Set();
        infos = [];
        errors = [];
        streams = [];
        instance.setOnError((error) => errors.push(error));
        await instance.initInstance({
            runCronTasks: false,
            onInfo: (info: any) => infos.push(info),
        });
        scheduler = instance.mongodash._scheduler;
        scheduler.updateInternalOptions({
            lockHeartbeatMs: 200,
            minPollMs: 10,
            maxPollMs: 50,
            jitterMs: 1,
            minBatchIntervalMs: 10,
            batchIntervalMs: 20,
        });
        source = instance.mongodash.getCollection(SOURCE);
        await instance.mongodash.reactiveTask({
            collection: SOURCE,
            task: 'streamFailuresTask',
            debounce: 0,
            handler: async ({ docId }) => {
                handled.add(String(docId));
            },
        });

        const dbPrototype = Object.getPrototypeOf(instance.mongodash.getMongoClient().db());
        const { watch } = dbPrototype;
        sandbox.stub(dbPrototype, 'watch').callsFake(function (this: unknown, ...args: unknown[]) {
            const stream = watch.apply(this, args);
            streams.push(stream);
            return stream;
        });
    });

    afterEach(async () => {
        await instance.cleanUpInstance();
        sandbox.restore();
    });

    const planner = () => scheduler.taskPlannerInstance;
    const openStreams = () => streams.filter((stream) => !stream.closed);
    const countMessage = (message: string) => infos.filter((info) => info.message === message).length;

    async function expectHandles(id: string) {
        await source.insertOne({ _id: id });
        await waitUntil(() => handled.has(id), { timeoutMs: 15000, message: `${id} was handled` });
    }

    async function startAndHandleOne() {
        await instance.mongodash.startReactiveTasks();
        await expectHandles('before');
        await waitUntil(() => planner().isEmpty);
        infos = [];
    }

    it('keeps the new stream when the previous one closes late', async () => {
        await startAndHandleOne();
        const [first] = streams;
        const gate = createGate();
        const close = first.close.bind(first);
        sandbox
            .stub(first, 'close')
            .callThrough()
            .onFirstCall()
            .callsFake(async () => {
                await gate.pass();
                await close();
            });

        scheduler.leaderElector.forceLoseLeader();
        await gate.reached;
        await waitUntil(() => streams.length === 2, { message: 'a new stream was opened' });
        gate.open();
        await waitUntil(() => countMessage('Reactive task planner stopped.') === 1, { message: 'the previous stop has finished' });

        expect(planner().changeStream).toBe(streams[1]);
        await expectHandles('after');
        await instance.mongodash.stopReactiveTasks();
        expect(openStreams()).toEqual([]);
    });

    it('does not save a token past an unplanned change when a flush outlives its stream', async () => {
        await startAndHandleOne();
        const failing = createGate();
        const late = createGate();
        const planned = new Set<unknown>();
        const savedWhileUnplanned: string[] = [];
        const { ops } = planner();
        const plan = ops.executePlanningPipeline.bind(ops);
        const planStub = sandbox.stub(ops, 'executePlanningPipeline');
        planStub.callsFake(async (...args: unknown[]) => {
            if (planStub.callCount === 1) await failing.pass();
            if (planStub.callCount === 2) await late.pass();
            await plan(...args);
            (args[1] as unknown[]).forEach((id) => planned.add(id));
        });
        const save = planner().saveResumeToken.bind(planner());
        sandbox.stub(planner(), 'saveResumeToken').callsFake(async (...args: any[]) => {
            if (!planned.has('unplanned')) savedWhileUnplanned.push(args[0]._data);
            await save(...args);
        });

        await source.insertOne({ _id: 'unplanned' });
        await failing.reached;
        const { _data: unplannedToken } = planner().streamProgress.lastToken;
        await source.insertOne({ _id: 'next' });
        await waitUntil(() => planner().taskBatch.size === 1, { intervalMs: 10, message: 'the next change was read' });
        failing.fail(new Error('planning failed'));
        await late.reached;
        await waitUntil(() => streams.length === 2, { message: 'a new stream was opened' });
        late.open();

        await waitUntil(() => handled.has('unplanned') && handled.has('next'), { message: 'both changes were handled' });
        expect(savedWhileUnplanned.filter((token) => token >= unplannedToken)).toEqual([]);
    });
});
