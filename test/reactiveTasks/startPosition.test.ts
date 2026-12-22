import { ChangeStream, Collection } from 'mongodb';
import { createSandbox } from 'sinon';
import { REACTIVE_TASK_META_DOC_ID } from '../../src/reactiveTasks/ReactiveTaskTypes';
import { getNewInstance, Instance, waitUntil } from '../testHelpers';

jest.setTimeout(30_000);

const SOURCE = 'startPosition';
const TASK = 'startPositionTask';

describe('Reactive Tasks - the position of the first change stream', () => {
    const sandbox = createSandbox();
    let instances: Instance[];
    let handled: Set<string>;
    let errors: Error[];
    let readChange: (next: () => Promise<any>) => Promise<any>;

    beforeEach(() => {
        instances = [];
        handled = new Set();
        errors = [];
        readChange = (next) => next();
    });

    afterEach(async () => {
        await Promise.all(instances.map((instance) => instance.cleanUpInstance()));
        sandbox.restore();
    });

    async function createInstance() {
        const instance = getNewInstance();
        instance.setOnError((error) => errors.push(error));
        await instance.initInstance({ runCronTasks: false, onInfo: () => undefined }, instances.length > 0);
        instances.push(instance);
        const scheduler = instance.mongodash._scheduler as any;
        scheduler.updateInternalOptions({ lockHeartbeatMs: 200, minPollMs: 10, maxPollMs: 50, jitterMs: 1, minBatchIntervalMs: 10, batchIntervalMs: 20 });
        await instance.mongodash.reactiveTask({
            collection: SOURCE,
            task: TASK,
            debounce: 0,
            handler: async ({ docId }) => {
                handled.add(String(docId));
            },
        });

        const db = instance.mongodash.getMongoClient().db();
        const streams: ChangeStream[] = [];
        const { watch } = Object.getPrototypeOf(db);
        sandbox.stub(Object.getPrototypeOf(db), 'watch').callsFake(function (this: unknown, ...args: any[]) {
            const stream = watch.apply(this, args);
            const next = stream.next.bind(stream);
            stream.next = (...callback: unknown[]) => (callback.length ? next(...callback) : readChange(next));
            streams.push(stream);
            return stream;
        });
        const globals = instance.mongodash.getCollection('_mongodash_globals') as Collection<any>;
        return {
            scheduler,
            streams,
            globals,
            db,
            source: instance.mongodash.getCollection(SOURCE) as Collection<any>,
            start: instance.mongodash.startReactiveTasks,
            stop: instance.mongodash.stopReactiveTasks,
            readStreamState: async () => (await globals.findOne({ _id: REACTIVE_TASK_META_DOC_ID }))?.streamState,
        };
    }

    async function finishScanAndLeave(
        { start, stop, globals }: Awaited<ReturnType<typeof createInstance>>,
        createStreamState: () => Promise<object>,
    ): Promise<void> {
        await start();
        await stop();
        await globals.updateOne({ _id: REACTIVE_TASK_META_DOC_ID }, { $set: { streamState: await createStreamState() } });
        expect((await globals.findOne({ _id: REACTIVE_TASK_META_DOC_ID })).reconciliation).toEqual({ [TASK]: true });
    }

    const waitUntilHandled = (id: string) => waitUntil(() => handled.has(id), { timeoutMs: 15000, message: `${id} was handled` });

    it('handles a change made while the stream has been failing since the first start', async () => {
        const { source, streams, globals, start, readStreamState } = await createInstance();
        readChange = async () => {
            await waitUntil(async () => (await globals.findOne({ _id: REACTIVE_TASK_META_DOC_ID })).reconciliation?.[TASK], { intervalMs: 10 });
            throw new Error('read failed');
        };
        await start();
        await waitUntil(() => streams.length >= 3, { timeoutMs: 15000, message: 'the stream failed repeatedly' });
        await source.insertOne({ _id: 'during the failure' });
        const { length } = streams;
        await waitUntil(() => streams.length > length, { timeoutMs: 15000, message: 'the stream failed again' });

        readChange = (next) => next();

        await waitUntilHandled('during the failure');
        await waitUntil(async () => (await readStreamState()).resumeToken, { message: 'a token was saved' });
        expect((await readStreamState()).startOperationTime).toBeUndefined();
    });

    it('handles a change made after a crash before the first token was saved', async () => {
        const { ReactiveTaskPlanner } = (await createInstance(), require('../../src/reactiveTasks/ReactiveTaskPlanner'));
        const [first] = instances;
        sandbox.stub(ReactiveTaskPlanner.prototype, 'saveResumeToken').resolves();
        await first.mongodash.startReactiveTasks();
        await first.mongodash.stopReactiveTasks();

        const second = await createInstance();
        await second.source.insertOne({ _id: 'after the crash' });
        await second.start();

        await waitUntilHandled('after the crash');
        expect(errors).toEqual([]);
    });

    describe('in a fleet with instances of version 2.10.8', () => {
        it('scans again when they left a finished scan and no position', async () => {
            const instance = await createInstance();
            await finishScanAndLeave(instance, async () => ({ resumeToken: null }));
            await instance.source.insertOne({ _id: 'unknown' });

            await instance.start();

            await waitUntilHandled('unknown');
        });

        it('reads from the start time when they saved a token without it', async () => {
            const instance = await createInstance();
            const { source, db, start, readStreamState } = instance;
            await finishScanAndLeave(instance, async () => {
                const { operationTime: startOperationTime } = await db.command({ hello: 1 });
                await source.insertOne({ _id: 'missed by the old leader' });
                const stream = source.watch([], { startAtOperationTime: startOperationTime });
                const { _id: resumeToken } = await stream.next();
                await stream.close();
                return { startOperationTime, resumeToken };
            });

            await start();

            await waitUntilHandled('missed by the old leader');
            await waitUntil(async () => !(await readStreamState()).startOperationTime, { message: 'the start time was removed' });
            expect((await readStreamState()).resumeToken).toBeTruthy();
        });
    });

    it('scans everything once when the start time is no longer in the oplog', async () => {
        const instance = await createInstance();
        const { source, db, streams, start, readStreamState } = instance;
        await finishScanAndLeave(instance, async () => ({ startOperationTime: (await db.command({ hello: 1 })).operationTime }));
        await source.insertOne({ _id: 'missed' });
        readChange = () => {
            readChange = (next) => next();
            return Promise.reject(Object.assign(new Error('the resume point may no longer be in the oplog'), { code: 286 }));
        };

        await start();

        await waitUntilHandled('missed');
        await waitUntil(async () => (await readStreamState()).resumeToken, { message: 'a token was saved' });
        expect(streams).toHaveLength(3);
        expect(errors.map(({ message }) => message)).toEqual([expect.stringContaining('Oplog history lost')]);
    });
});
