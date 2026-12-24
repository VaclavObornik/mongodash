import { times } from 'lodash';
import { ChangeStream, Collection, Int32 } from 'mongodb';
import { createSandbox } from 'sinon';
import { CODE_REACTIVE_TASK_PLANNER_STOPPED, CODE_REACTIVE_TASK_PLANNER_STREAM_ERROR, PLANNER_STATE_DOC_ID } from '../../src/reactiveTasks/ReactiveTaskTypes';
import { createGate, getNewInstance, waitUntil } from '../testHelpers';
import { FaultyProxy } from '../testHelpersProxy';

jest.setTimeout(30_000);

const SOURCE = 'streamFailures';
const FAST = { lockHeartbeatMs: 200, minPollMs: 10, maxPollMs: 50, jitterMs: 1, minBatchIntervalMs: 10, batchIntervalMs: 20 };

describe('Reactive Tasks - failures of the change stream', () => {
    const sandbox = createSandbox();
    let instance: ReturnType<typeof getNewInstance>;
    let scheduler: any;
    let source: Collection<any>;
    let globals: Collection<any>;
    let proxy: FaultyProxy;
    let handled: Set<string>;
    let infos: { code: string; message: string }[];
    let errors: Error[];
    let streams: ChangeStream[];
    let addedStages: object[];
    let wrapNext: (next: ChangeStream['next']) => Promise<any>;

    beforeEach(async () => {
        proxy = new FaultyProxy();
        instance = getNewInstance();
        handled = new Set();
        infos = [];
        errors = [];
        streams = [];
        addedStages = [];
        wrapNext = (next) => next();
        instance.setOnError((error) => errors.push(error));
        await instance.initInstance({
            uri: await proxy.start(),
            runCronTasks: false,
            onInfo: (info: any) => infos.push(info),
        });
        scheduler = instance.mongodash._scheduler;
        scheduler.updateInternalOptions(FAST);
        source = instance.mongodash.getCollection(SOURCE);
        globals = instance.mongodash.getCollection('_mongodash_globals');
        await instance.mongodash.reactiveTask({
            collection: SOURCE,
            task: 'streamFailuresTask',
            debounce: 0,
            handler: async ({ docId }) => {
                handled.add(String(docId));
            },
        });

        const { watch } = dbPrototype();
        sandbox.stub(dbPrototype(), 'watch').callsFake(function (this: unknown, pipeline: any, options: any) {
            const stream = watch.call(this, [...pipeline, ...addedStages], options);
            const next = stream.next.bind(stream);
            stream.next = (...callback: unknown[]) => (callback.length ? next(...callback) : wrapNext(next));
            streams.push(stream);
            return stream;
        });
    });

    afterEach(async () => {
        await instance.cleanUpInstance();
        sandbox.restore();
        proxy.stop();
    });

    const dbPrototype = () => Object.getPrototypeOf(instance.mongodash.getMongoClient().db());
    const planner = () => scheduler.taskPlannerInstance;
    const loseHistory = () => planner().handleStreamError(Object.assign(new Error('history lost'), { code: 286 }));
    const openStreams = () => streams.filter((stream) => !stream.closed);
    const readSavedToken = async () => (await globals.findOne({ _id: PLANNER_STATE_DOC_ID }))?.streamState?.resumeToken;
    const countMessage = (message: string) => infos.filter((info) => info.message === message).length;
    const countCode = (code: string) => infos.filter((info) => info.code === code).length;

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

    it('goes on after a dropped connection', async () => {
        await startAndHandleOne();

        await proxy.cutNext('getMore');
        await expectHandles('after');

        expect(countCode(CODE_REACTIVE_TASK_PLANNER_STREAM_ERROR)).toBe(1);
        expect(countCode(CODE_REACTIVE_TASK_PLANNER_STOPPED)).toBe(0);
        expect(errors).toEqual([]);
    });

    it('restarts when the stream is over', async () => {
        await startAndHandleOne();

        await streams[0].close();
        await expectHandles('after');

        expect(streams).toHaveLength(2);
        expect(countCode(CODE_REACTIVE_TASK_PLANNER_STREAM_ERROR)).toBe(1);
        expect(errors).toEqual([]);
    });

    describe('when the stream keeps failing', () => {
        const UNKNOWN_STAGE = [{ $noSuchStage: {} }];
        const UNKNOWN_OPERATOR = [{ $match: { $expr: { $noSuchOperator: 1 } } }];

        const errorMessages = () => errors.map(({ message }) => message);
        const waitForRestarts = (count: number) => {
            const target = streams.length + count;
            return waitUntil(() => streams.length >= target, { timeoutMs: 15000, message: `the planner restarted ${count} times` });
        };

        it('reports each cause once, and again after the stream has worked', async () => {
            addedStages = UNKNOWN_STAGE;
            await instance.mongodash.startReactiveTasks();
            await waitForRestarts(4);
            expect(errorMessages()).toEqual([expect.stringContaining('$noSuchStage')]);
            expect((errors[0] as any).cause.code).toBeDefined();

            addedStages = UNKNOWN_OPERATOR;
            await waitForRestarts(4);
            expect(errorMessages()).toEqual([expect.stringContaining('$noSuchStage'), expect.stringContaining('$noSuchOperator')]);

            addedStages = [];
            await waitForRestarts(1);
            await expectHandles('recovered');
            addedStages = UNKNOWN_STAGE;
            await streams[streams.length - 1].close();
            await waitForRestarts(4);
            expect(errorMessages().slice(2)).toEqual([expect.stringContaining('$noSuchStage')]);
        });

        it('still handles the documents that exist at the start', async () => {
            await source.insertOne({ _id: 'existing' });
            wrapNext = () => Promise.reject(new Error('not authorized'));

            await instance.mongodash.startReactiveTasks();

            await waitUntil(() => handled.has('existing'), { timeoutMs: 15000, message: 'the existing document was handled' });
            await waitUntil(() => errors.length > 0, { timeoutMs: 15000, message: 'the failure was reported' });
            expect(errorMessages()).toEqual([expect.stringContaining('not authorized')]);
            expect(countCode(CODE_REACTIVE_TASK_PLANNER_STREAM_ERROR)).toBeGreaterThanOrEqual(1);
        });

        it('reports a stream that cannot even be created', async () => {
            dbPrototype().watch.restore();
            const watch = sandbox.stub(dbPrototype(), 'watch').throws(new Error('cannot create'));

            await instance.mongodash.startReactiveTasks();

            await waitUntil(() => errors.length > 0, { timeoutMs: 15000, message: 'the failure was reported' });
            expect(errorMessages()).toEqual([expect.stringMatching(/keeps failing.*cannot create/)]);
            expect(countCode(CODE_REACTIVE_TASK_PLANNER_STREAM_ERROR)).toBe(watch.callCount);
        });

        it('reports a change that cannot be processed, and handles it as soon as that works', async () => {
            await startAndHandleOne();
            // An event that comes after a pause, as in a cluster whose shards are idle.
            wrapNext = async (next) => {
                const change = await next();
                times(3, () => streams[streams.length - 1].emit('resumeTokenChanged', {}));
                return change;
            };
            const enqueue = sandbox.stub(planner(), 'enqueueTaskChange').throws(new Error('cannot be processed'));

            await source.insertOne({ _id: 'unprocessed' });
            await waitUntil(() => enqueue.callCount >= 4, { timeoutMs: 15000, message: 'the change was read 4 times' });
            enqueue.restore();

            await waitUntil(() => handled.has('unprocessed'), { timeoutMs: 15000, message: 'the change was handled' });
            expect(errorMessages()).toEqual([expect.stringMatching(/keeps failing.*cannot be processed/)]);
        });

        it('does not wait long for a running scan before it restarts', async () => {
            const gate = createGate();
            const { ReactiveTaskReconciler } = require('../../src/reactiveTasks/ReactiveTaskReconciler');
            sandbox.stub(ReactiveTaskReconciler.prototype, 'reconcile').callsFake(() => gate.pass());
            wrapNext = () => Promise.reject(new Error('read failed'));

            const starting = instance.mongodash.startReactiveTasks();
            await gate.reached;
            await waitUntil(() => countMessage('Reactive task planner started.') >= 2, { timeoutMs: 15000, message: 'the planner started again' });

            gate.open();
            await starting;
        });

        it('stops resuming a stream that is interrupted every time', async () => {
            await startAndHandleOne();

            proxy.cutEvery('getMore');
            await waitUntil(() => errorMessages().some((message) => message.includes('keeps failing')), {
                timeoutMs: 15000,
                message: 'the interruptions were reported',
            });
            expect(streams.length).toBeGreaterThan(1);
            const interruptions = infos.filter(({ code }) => code === CODE_REACTIVE_TASK_PLANNER_STREAM_ERROR).map(({ message }) => message);
            // Driver 4.x gives up the first attempt to resume by itself.
            const report = expect.stringMatching(
                /^The change stream is interrupted every time it is resumed\.$|^Change Stream error: connection \d+ to .* closed$/,
            );
            expect(interruptions.slice(0, 2)).toEqual([report, report]);
            // The newest stream may still try to resume.
            expect([streams.length - 1, streams.length]).toContain(interruptions.length);
            expect(proxy.cuts).toBeLessThanOrEqual(12 * streams.length);

            proxy.cutEvery(null);
            await expectHandles('after');
        });

        it('waits between the attempts when every position is reported as lost', async () => {
            wrapNext = () => Promise.reject(Object.assign(new Error('history lost'), { code: 286 }));

            await instance.mongodash.startReactiveTasks();
            await waitUntil(() => countMessage('Reactive task planner started.') >= 5, { timeoutMs: 15000, message: 'the planner restarted 4 times' });

            expect(streams.length).toBeLessThanOrEqual(2 * countMessage('Reactive task planner started.'));
            expect(errorMessages()).toEqual([expect.stringContaining('Oplog history lost'), expect.stringContaining('keeps failing')]);
        });
    });

    it('does not report an error for a normal stop', async () => {
        await startAndHandleOne();

        await instance.mongodash.stopReactiveTasks();

        expect(countCode(CODE_REACTIVE_TASK_PLANNER_STREAM_ERROR)).toBe(0);
        expect(countCode(CODE_REACTIVE_TASK_PLANNER_STOPPED)).toBe(1);
        expect(errors).toEqual([]);
    });

    it('keeps the saved resume token when the stream has none', async () => {
        await startAndHandleOne();
        await waitUntil(readSavedToken, { message: 'a token was saved' });

        Object.defineProperty(streams[0], 'resumeToken', { get: () => undefined });
        await planner().onHeartbeat();

        expect(await readSavedToken()).toBeTruthy();
    });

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

    describe('late failures of the previous run', () => {
        async function expectUndisturbed(openedStreams: number) {
            expect(scheduler.leaderElector.isLeader).toBe(true);
            await expectHandles('after the late failure');
            expect(streams).toHaveLength(openedStreams);
        }

        beforeEach(() => {
            scheduler.updateInternalOptions({ ...FAST, lockHeartbeatMs: 60_000, lockTtlMs: 180_000 });
        });

        it('keeps the new run when the old one fails to open its stream', async () => {
            const gate = createGate();
            const { command } = dbPrototype();
            let helloCalls = 0;
            sandbox.stub(dbPrototype(), 'command').callsFake(async function (this: unknown, ...args: any[]) {
                if (args[0].hello === 1 && ++helloCalls === 2) await gate.pass();
                return command.apply(this, args);
            });
            const starting = instance.mongodash.startReactiveTasks();
            await gate.reached;
            await instance.mongodash.stopReactiveTasks();
            await startAndHandleOne();

            gate.fail(new Error('late failure'));
            await starting;

            await expectUndisturbed(1);
            expect(countCode(CODE_REACTIVE_TASK_PLANNER_STREAM_ERROR)).toBe(0);
        });

        it('keeps the new run when the recovery of the old one fails', async () => {
            await startAndHandleOne();
            const gate = createGate();
            const updateOne = globals.updateOne.bind(globals);
            sandbox.stub(globals, 'updateOne').callsFake((async (...args: any[]) => {
                if (JSON.stringify(args[1]).includes('"streamState.resumeToken":""')) await gate.pass();
                return (updateOne as any)(...args);
            }) as any);
            const recovering = loseHistory();
            await gate.reached;
            await instance.mongodash.stopReactiveTasks();
            await instance.mongodash.startReactiveTasks();

            gate.fail(new Error('late failure'));
            await recovering;

            await expectUndisturbed(2);
            expect(errors.map(({ message }) => message)).toContain('late failure');
        });

        it('keeps the new run when the last flush of the old one fails', async () => {
            await startAndHandleOne();
            const gate = createGate();
            const previous = planner();
            sandbox.stub(previous.ops, 'executePlanningPipeline').callsFake(() => gate.pass());
            await source.insertOne({ _id: 'unplanned' });
            await gate.reached;
            await instance.mongodash.stopReactiveTasks();
            await instance.mongodash.startReactiveTasks();

            gate.fail(new Error('late failure'));
            await previous.runningFlush;

            await waitUntil(() => handled.has('unplanned'), { message: 'the unplanned change was handled' });
            await expectUndisturbed(2);
            expect(errors).toEqual([]);
        });
    });

    describe('when the oplog no longer contains the saved position', () => {
        const COLLECTION_ID_IN_TOKEN = /(5A1004)(..)/;
        const isReset = (update: object) => JSON.stringify(update).includes('"streamState.resumeToken":""');
        const placeOfInterruptedScan = { 'reconciliationState.streamFailuresTask.lastId': 'z' };

        async function forgetSavedPosition() {
            const db = instance.mongodash.getMongoClient().db();
            const { operationTime } = await db.command({ hello: 1 });
            const probe = db.collection('tokenProbe');
            await probe.insertOne({});
            const stream = probe.watch([], { startAtOperationTime: operationTime });
            const { _data } = (await stream.next())._id as { _data: string };
            await stream.close();
            const forgotten = { _data: _data.replace(COLLECTION_ID_IN_TOKEN, (_, prefix, byte) => prefix + (byte === 'FF' ? '00' : 'FF')) };
            expect(forgotten._data).not.toBe(_data);
            await globals.updateOne({ _id: PLANNER_STATE_DOC_ID }, { $set: { 'streamState.resumeToken': forgotten } });

            // A server whose oplog has never been full accepts every time.
            const { command } = dbPrototype();
            sandbox.stub(dbPrototype(), 'command').callsFake(function (this: unknown, ...args: any[]) {
                const isAskedForTime = args[0].pipeline?.[0].$changeStream?.startAtOperationTime;
                return isAskedForTime ? Promise.reject(Object.assign(new Error('too old'), { code: 286 })) : command.apply(this, args);
            });
        }

        it.each([
            ['280', 280],
            ['286', 286],
            ['286 of a client with promoteValues: false', new Int32(286)],
        ])('scans everything and goes on after error %s', async (_, code) => {
            await startAndHandleOne();
            await instance.mongodash.stopReactiveTasks();
            await forgetSavedPosition();
            await source.insertOne({ _id: 'missed' });
            // A new server answers with 280, a server that already dropped old oplog entries with 286.
            wrapNext = async (next) => {
                try {
                    return await next();
                } catch (error: any) {
                    if ([280, 286].includes(error.code)) Object.defineProperty(error, 'code', { value: code });
                    throw error;
                }
            };

            await instance.mongodash.startReactiveTasks();

            await waitUntil(() => handled.has('missed'), { message: 'the missed change was handled' });
            await expectHandles('after');
            expect(errors.map(({ message }) => message)).toEqual([expect.stringContaining('Oplog history lost')]);
        });

        it('does not reset the position after a stop', async () => {
            await startAndHandleOne();
            await waitUntil(readSavedToken, { message: 'a token was saved' });
            const gate = createGate();
            planner().runInBackground(planner().currentRun, gate.pass);
            const recovering = loseHistory();
            await gate.reached;

            await instance.mongodash.stopReactiveTasks();
            gate.open();
            await recovering;

            expect(await readSavedToken()).toBeTruthy();
            expect(streams).toHaveLength(1);
        });

        it('does not start again from a token saved by the last flush', async () => {
            await startAndHandleOne();
            scheduler.updateInternalOptions({ ...FAST, minBatchIntervalMs: 10_000, batchIntervalMs: 10_000 });
            await source.insertOne({ _id: 'waiting' });
            await waitUntil(() => planner().taskBatch.size === 1, { message: 'the change is waiting in the batch' });

            await loseHistory();

            const [, options] = dbPrototype().watch.lastCall.args;
            expect(streams).toHaveLength(2);
            expect(options.resumeAfter).toBeUndefined();
            await waitUntil(() => handled.has('waiting'), { message: 'the waiting change was handled' });
        });

        it('reports the next loss again when the stream has worked in between', async () => {
            await startAndHandleOne();

            await loseHistory();
            await expectHandles('between');
            await loseHistory();

            expect(errors.map(({ message }) => message)).toEqual([expect.stringContaining('history lost'), expect.stringContaining('history lost')]);
        });

        it('removes the position and everything about earlier scans in one update', async () => {
            await startAndHandleOne();
            await waitUntil(readSavedToken, { message: 'a token was saved' });
            await globals.updateOne({ _id: PLANNER_STATE_DOC_ID }, { $set: placeOfInterruptedScan });
            const updateOne = globals.updateOne.bind(globals);
            const metaAfterReset: any[] = [];
            sandbox.stub(globals, 'updateOne').callsFake((async (...args: any[]) => {
                const result = await (updateOne as any)(...args);
                if (isReset(args[1])) metaAfterReset.push(await globals.findOne(args[0]));
                return result;
            }) as any);

            await loseHistory();

            expect(metaAfterReset).toHaveLength(1);
            expect(metaAfterReset[0].streamState.resumeToken).toBeUndefined();
            expect(metaAfterReset[0].reconciliation).toBeUndefined();
            expect(metaAfterReset[0].reconciliationState).toBeUndefined();
        });

        it('scans from the beginning, although an interrupted scan has left its place', async () => {
            await startAndHandleOne();
            await globals.updateOne({ _id: PLANNER_STATE_DOC_ID }, { $set: placeOfInterruptedScan });
            await instance.mongodash.getCollection(`${SOURCE}_tasks`).deleteMany({});
            handled.clear();

            await loseHistory();

            await waitUntil(() => handled.has('before'), { message: 'the document before that place was handled again' });
        });

        it('handles later changes also when the reset of the position fails at first', async () => {
            await startAndHandleOne();
            const reset = sandbox.stub(globals, 'updateOne').callThrough().withArgs(sandbox.match.any, sandbox.match(isReset));
            reset.callThrough().onFirstCall().rejects(new Error('no connection'));

            await loseHistory();
            await expectHandles('after');

            expect(errors.map(({ message }) => message)).toEqual([expect.stringContaining('history lost'), 'no connection']);
        });

        it('resets the scan progress only after the running scan has ended', async () => {
            await instance.mongodash.startReactiveTasks();
            await instance.mongodash.stopReactiveTasks();
            await forgetSavedPosition();
            await globals.updateOne({ _id: PLANNER_STATE_DOC_ID }, { $unset: { reconciliation: '' } });
            await source.insertOne({ _id: 'existing' });
            const gate = createGate();
            const metaWrites: string[] = [];
            const updateOne = globals.updateOne.bind(globals);
            sandbox.stub(globals, 'updateOne').callsFake((async (...args: any[]) => {
                const update = JSON.stringify(args[1]);
                const isCheckpoint = update.includes('.lastId');
                if (isReset(args[1])) metaWrites.push('reset');
                if (isCheckpoint && !metaWrites.length) await gate.pass();
                const result = await (updateOne as any)(...args);
                if (isCheckpoint) metaWrites.push('checkpoint');
                return result;
            }) as any);

            wrapNext = async (next) => {
                await gate.reached;
                return next();
            };

            const { ReactiveTaskPlanner } = require('../../src/reactiveTasks/ReactiveTaskPlanner');
            const work = sandbox.spy(ReactiveTaskPlanner.prototype, 'runInBackground');
            const starting = instance.mongodash.startReactiveTasks();
            await gate.reached;
            await waitUntil(() => work.callCount === 2, { message: 'the recovery waits for the scan' });
            gate.open();
            await starting;
            await waitUntil(() => metaWrites.includes('reset'), { message: 'the progress was reset' });

            expect(metaWrites.slice(0, 2)).toEqual(['checkpoint', 'reset']);
            await waitUntil(() => handled.has('existing'), { message: 'the existing document was handled' });
        });
    });

    it.each<[string, (flush: ReturnType<typeof createGate>) => void]>([
        ['succeeds', (flush) => flush.open()],
        ['fails', (flush) => flush.fail(new Error('planning failed late'))],
    ])('replays an unplanned change when a flush outlives its stream and %s', async (_result, endLateFlush) => {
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
            const failures = await plan(...args);
            (args[1] as unknown[]).forEach((id) => planned.add(id));
            return failures;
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
        endLateFlush(late);

        await waitUntil(() => handled.has('unplanned') && handled.has('next'), { message: 'both changes were handled' });
        expect(savedWhileUnplanned.filter((token) => token >= unplannedToken)).toEqual([]);
        await expectHandles('after');
        expect(streams).toHaveLength(2);
        await waitUntil(async () => (await readSavedToken())._data > unplannedToken, { message: 'the new stream saves its position' });
    });

    it('drops a change that a replaced stream delivers late', async () => {
        await startAndHandleOne();
        const gate = createGate();
        let isDelivered = false;
        wrapNext = async (next) => {
            const change = await next();
            await gate.pass();
            isDelivered = true;
            return change;
        };
        await expectHandles('read before');
        await source.insertOne({ _id: 'late' });
        await gate.reached;

        wrapNext = () => new Promise(() => undefined);
        scheduler.leaderElector.forceLoseLeader();
        await waitUntil(() => streams.length === 2, { message: 'a new stream was opened' });
        gate.open();
        await waitUntil(() => isDelivered, { message: 'the late change was delivered' });

        expect(planner().streamProgress.lastToken).toBeNull();
    });

    it('does not save the position in a heartbeat after a failed flush', async () => {
        await startAndHandleOne();
        sandbox.stub(scheduler.leaderElector, 'forceLoseLeader');
        sandbox.stub(planner().ops, 'executePlanningPipeline').rejects(new Error('planning failed'));
        await source.insertOne({ _id: 'unplanned' });
        await waitUntil(() => errors.length > 0, { message: 'the flush failed' });
        const { _data: unplannedToken } = planner().streamProgress.lastToken;
        await waitUntil(() => planner().isEmpty);

        await planner().onHeartbeat();

        expect((await readSavedToken())._data < unplannedToken).toBe(true);
    });
});
