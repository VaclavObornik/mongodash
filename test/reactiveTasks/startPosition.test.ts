import { ChangeStream, Collection, Db, MongoClient, Timestamp } from 'mongodb';
import { createSandbox } from 'sinon';
import { getTimestampSeconds } from '../../src/mongoCompatibility';
import { PLANNER_STATE_DOC_ID } from '../../src/reactiveTasks/ReactiveTaskTypes';
import { getNewInstance, Instance, waitUntil } from '../testHelpers';
const { getConnectionString } = require('../../tools/testingDatabase');

jest.setTimeout(30_000);

const SOURCE = 'startPosition';
const TASK = 'startPositionTask';

describe('Reactive Tasks - the position of the first change stream', () => {
    const sandbox = createSandbox();
    let instances: Instance[];
    let handled: Set<string>;
    let runs: string[];
    let errors: Error[];
    let readChange: (next: () => Promise<any>) => Promise<any>;

    beforeEach(() => {
        instances = [];
        handled = new Set();
        runs = [];
        errors = [];
        readChange = (next) => next();
    });

    afterEach(async () => {
        await Promise.all(instances.map((instance) => instance.cleanUpInstance()));
        sandbox.restore();
    });

    async function createInstance(globalsCollection?: Collection<any>) {
        const instance = getNewInstance();
        instance.setOnError((error) => errors.push(error));
        await instance.initInstance({ runCronTasks: false, onInfo: () => undefined, globalsCollection }, { keepDatabase: instances.length > 0 });
        instances.push(instance);
        const scheduler = instance.mongodash._scheduler as any;
        scheduler.updateInternalOptions({ lockHeartbeatMs: 200, minPollMs: 10, maxPollMs: 50, jitterMs: 1, minBatchIntervalMs: 10, batchIntervalMs: 20 });
        await instance.mongodash.reactiveTask({
            collection: SOURCE,
            task: TASK,
            debounce: 0,
            handler: async ({ docId }) => {
                handled.add(String(docId));
                runs.push(String(docId));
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
        const globals = globalsCollection ?? (instance.mongodash.getCollection('_mongodash_globals') as Collection<any>);
        return {
            scheduler,
            streams,
            globals,
            db,
            source: instance.mongodash.getCollection(SOURCE) as Collection<any>,
            start: instance.mongodash.startReactiveTasks,
            stop: instance.mongodash.stopReactiveTasks,
            readStreamState: async () => (await globals.findOne({ _id: PLANNER_STATE_DOC_ID }))?.streamState,
        };
    }

    async function finishScanAndLeave(
        { start, stop, globals }: Awaited<ReturnType<typeof createInstance>>,
        createStreamState: () => Promise<object>,
    ): Promise<void> {
        await start();
        await stop();
        await globals.updateOne({ _id: PLANNER_STATE_DOC_ID }, { $set: { streamState: await createStreamState() } });
        expect((await globals.findOne({ _id: PLANNER_STATE_DOC_ID })).reconciliation).toEqual({ [TASK]: true });
    }

    const waitUntilHandled = (id: string) => waitUntil(() => handled.has(id), { timeoutMs: 15000, message: `${id} was handled` });

    it('handles a change made while the stream has been failing since the first start', async () => {
        const { source, streams, globals, start, readStreamState } = await createInstance();
        readChange = async () => {
            await waitUntil(async () => (await globals.findOne({ _id: PLANNER_STATE_DOC_ID })).reconciliation?.[TASK], { intervalMs: 10 });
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

    it('runs the task once for a document that was written at the start time itself', async () => {
        const { db, source, globals, start } = await createInstance();
        const plan = sandbox.spy(require('../../src/reactiveTasks/ReactiveTaskOps').ReactiveTaskOps.prototype, 'executePlanningPipeline');
        const { operationTime } = await db.command({ insert: SOURCE, documents: [{ _id: 'same time' }] });
        await globals.updateOne({ _id: PLANNER_STATE_DOC_ID }, { $set: { 'streamState.startOperationTime': operationTime } }, { upsert: true });

        await start();
        await waitUntilHandled('same time');
        await source.insertOne({ _id: 'after' });
        await waitUntilHandled('after');

        expect(plan.args.filter(([, ids]) => (ids as unknown[]).includes('same time'))).toHaveLength(2);
        const records = db.collection(`${SOURCE}_tasks`);
        await waitUntil(async () => (await records.countDocuments({ status: 'completed' })) === 2, { message: 'both tasks were completed' });
        expect(runs).toEqual(['same time', 'after']);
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

    type Context = Awaited<ReturnType<typeof createInstance>>;

    const readTime = async ({ db }: Context): Promise<Timestamp> => (await db.command({ hello: 1 })).operationTime;

    async function readToken(context: Context): Promise<{ _data: string }> {
        const startAtOperationTime = await readTime(context);
        await context.source.insertOne({});
        const stream = context.source.watch([], { startAtOperationTime });
        const { _id } = await stream.next();
        await stream.close();
        return _id as { _data: string };
    }

    describe('when the database comes from another cluster', () => {
        const HOUR_S = 60 * 60;
        const createTimeInAnHour = () => new Timestamp({ t: Math.floor(Date.now() / 1000) + HOUR_S, i: 1 });
        const REPORT = expect.stringContaining('does not seem to belong to this oplog');

        it.each<[string, (context: Context) => Promise<object>]>([
            ['a token', async (context) => ({ resumeToken: { _data: moveByAnHour((await readToken(context))._data) } })],
            ['a start time', async () => ({ startOperationTime: createTimeInAnHour() })],
        ])('whose time was ahead, plans everything again instead of waiting for %s', async (_, createStreamState) => {
            const instance = await createInstance();
            const { db, source, start, stop } = instance;
            await start();
            await source.insertOne({ _id: 'changed' });
            await waitUntilHandled('changed');
            await stop();
            await finishScanAndLeave(instance, () => createStreamState(instance));
            await db.collection(`${SOURCE}_tasks`).updateMany({}, { $set: { planning: createTimeInAnHour() } });
            await source.updateOne({ _id: 'changed' }, { $set: { isPaid: true } });

            await start();
            await waitUntil(() => runs.filter((id) => id === 'changed').length === 2, { message: 'the change was handled' });
            await source.insertOne({ _id: 'after' });
            await waitUntilHandled('after');

            expect(errors.map(({ message }) => message)).toEqual([REPORT]);
        });

        const moveByAnHour = (data: string) => `82${(parseInt(data.slice(2, 10), 16) + HOUR_S).toString(16).toUpperCase()}${data.slice(10)}`;

        /**
         * The oplog of a new replica set begins with its creation. The one of a test server is older or has lost its beginning.
         * @param getBeginning Gets the time from which the planner wants to read, and gives the one from which it can.
         */
        function stubOplog({ db }: Context, getBeginning: (from: Timestamp) => Promise<Timestamp>) {
            const { command } = Object.getPrototypeOf(db);
            const questions: { from: Timestamp; maxTimeMS: number }[] = [];
            let openCursors = 0;
            sandbox.stub(Object.getPrototypeOf(db), 'command').callsFake(async function (this: unknown, ...args: any[]) {
                const [{ aggregate, pipeline, maxTimeMS, killCursors }] = args;
                if (killCursors === '_mongodash_globals') openCursors--;
                if (aggregate !== '_mongodash_globals' || !pipeline[0].$changeStream) return command.apply(this, args);

                const from = pipeline[0].$changeStream.startAtOperationTime;
                questions.push({ from, maxTimeMS });
                pipeline[0] = { $changeStream: { startAtOperationTime: await getBeginning(from) } };
                const answer = await command.apply(this, args);
                openCursors++;
                return answer;
            });
            return { questions, getOpenCursors: () => openCursors };
        }
        const isWholeOplog = (from: Timestamp) => getTimestampSeconds(from) === 1;
        const failWith = (error: object) => Promise.reject(Object.assign(new Error('no answer'), error));

        it.each<[string, (context: Context) => Promise<object>]>([
            ['a token', async (context) => ({ resumeToken: await readToken(context) })],
            ['a start time', async (context) => ({ startOperationTime: await readTime(context) })],
        ])('as a copy of its files, plans everything again instead of trusting %s', async (_, createStreamState) => {
            const instance = await createInstance();
            await finishScanAndLeave(instance, () => createStreamState(instance));
            await instance.source.insertOne({ _id: 'missed' });
            const beginning = await readTime(instance);
            stubOplog(instance, async () => beginning);

            await instance.start();

            await waitUntilHandled('missed');
            expect(errors.map(({ message }) => message)).toEqual([REPORT]);
        });

        it('notices it also when the server refuses the token of a running stream', async () => {
            const instance = await createInstance();
            let beginning = await readTime(instance);
            stubOplog(instance, async () => beginning);
            await finishScanAndLeave(instance, async () => ({ resumeToken: await readToken(instance) }));
            const { length } = instance.streams;
            readChange = async (next) => {
                if (instance.streams.length > length + 1) return next();
                beginning = await readTime(instance);
                await instance.source.insertOne({ _id: 'missed' });
                await instance.globals.updateOne({ _id: 'other' }, { $set: { write: 1 } }, { upsert: true });
                throw Object.assign(new Error('the resume token was not found'), { code: 280 });
            };

            await instance.start();

            await waitUntilHandled('missed');
            expect(errors.map(({ message }) => message)).toEqual([expect.stringContaining('Oplog history lost')]);
        });

        it.each<[string, (from: Timestamp, beginning: Timestamp, context: Context) => Promise<Timestamp>]>([
            ['its own history', async (_, beginning) => beginning],
            [
                'its own history, where nobody had written shortly before',
                async (from, beginning, context) => (isWholeOplog(from) ? beginning : readTime(context)),
            ],
            ['an oplog that has lost its beginning', async (from, _, context) => (isWholeOplog(from) ? failWith({ code: 286 }) : readTime(context))],
            ['an oplog that it may not read', () => failWith({ code: 13 })],
        ])('goes on from the saved position after a look at %s', async (_, getBeginning) => {
            const instance = await createInstance();
            const beginning = await readTime(instance);
            stubOplog(instance, (from) => getBeginning(from, beginning, instance));
            await finishScanAndLeave(instance, async () => ({ resumeToken: await readToken(instance) }));
            await instance.source.insertOne({ _id: 'missed' });

            await instance.start();

            await waitUntilHandled('missed');
            expect(errors).toEqual([]);
        });

        it.each<[string, () => Promise<Timestamp>]>([
            ['shows no write', async () => createTimeInAnHour()],
            ['takes too long to read', () => failWith({ code: 50 })],
            ['takes too long to read for a client with timeoutMS', () => failWith({ name: 'MongoOperationTimeoutError' })],
            ['takes too long to read for a client with socketTimeoutMS', () => failWith({ name: 'MongoNetworkTimeoutError' })],
        ])('plans everything again when the oplog %s', async (_, getBeginning) => {
            const instance = await createInstance();
            await finishScanAndLeave(instance, async () => ({ resumeToken: await readToken(instance) }));
            await instance.source.insertOne({ _id: 'missed' });
            stubOplog(instance, getBeginning);

            await instance.start();

            await waitUntilHandled('missed');
            expect(errors.map(({ message }) => message)).toEqual([REPORT]);
        });

        it('reads only the last minute of its own history before the position, for a limited time', async () => {
            const instance = await createInstance();
            const startOperationTime = await readTime(instance);
            await finishScanAndLeave(instance, async () => ({ startOperationTime }));
            const { questions, getOpenCursors } = stubOplog(instance, async (from) => from);

            await instance.start();

            expect(questions).toEqual([{ from: new Timestamp({ t: getTimestampSeconds(startOperationTime) - 60, i: 1 }), maxTimeMS: 2000 }]);
            expect(getOpenCursors()).toBe(0);
        });

        it('looks again after a temporary error, which says nothing about the position', async () => {
            const instance = await createInstance();
            const beginning = await readTime(instance);
            await finishScanAndLeave(instance, async () => ({ resumeToken: await readToken(instance) }));
            await instance.source.insertOne({ _id: 'missed' });
            const { questions } = stubOplog(instance, async () => (questions.length <= 2 ? failWith({ code: 91 }) : beginning));

            await instance.start();

            await waitUntilHandled('missed');
            expect(questions).toHaveLength(3);
            expect(errors.map(({ message }) => message)).toEqual([expect.stringContaining('keeps failing')]);
        });
    });

    describe('when the server refuses the saved position', () => {
        async function readInvalidateToken({ db }: Context): Promise<unknown> {
            const dropped = db.collection('startPositionDropped');
            await dropped.insertOne({});
            const { operationTime } = await db.command({ hello: 1 });
            await dropped.drop();
            const stream = dropped.watch([], { startAtOperationTime: operationTime });
            for (;;) {
                const event = await stream.next();
                if (event.operationType === 'invalidate') {
                    await stream.close();
                    return event._id;
                }
            }
        }

        it.each<[number, string, (context: Context) => Promise<unknown>]>([
            [260, 'of an invalidated stream', readInvalidateToken],
            [15, 'without its end', async (context) => ({ _data: (await readToken(context))._data.slice(0, 20) })],
        ])('goes on from the time of the token after error %i, for a token %s', async (_code, _name, createToken) => {
            const instance = await createInstance();
            await finishScanAndLeave(instance, async () => ({ resumeToken: await createToken(instance) }));
            await instance.source.insertOne({ _id: 'missed' });

            await instance.start();

            await waitUntilHandled('missed');
            expect(errors).toEqual([]);
        });

        it.each<[number, string, (context: Context) => Promise<unknown>]>([
            [9, 'that is not hexadecimal', async () => ({ _data: 'not a token' })],
            [15, 'that is cut within its time', async (context) => ({ _data: (await readToken(context))._data.slice(0, 10) })],
            [14, 'of a wrong type', async () => ({ _data: 5 })],
            [40647, 'that is empty', async () => ({})],
        ])('starts again and scans everything after error %i, for a token %s', async (_code, _name, createToken) => {
            const instance = await createInstance();
            await finishScanAndLeave(instance, async () => ({ resumeToken: await createToken(instance) }));
            await instance.source.insertOne({ _id: 'missed' });

            await instance.start();

            await waitUntilHandled('missed');
            await instance.source.insertOne({ _id: 'after' });
            await waitUntilHandled('after');
            expect(errors.map(({ message }) => message)).toEqual([expect.stringContaining('cannot continue from the saved position')]);
        });

        it('starts again after a drop of the database, when the position is stored in another one', async () => {
            const client = await new MongoClient(getConnectionString()).connect();
            const globalsDb = client.db(`${client.db().databaseName}Globals`);
            const instance = await createInstance(globalsDb.collection('globals'));
            const { source, db } = instance;
            await source.insertOne({ _id: 'before the drop' });
            await finishScanAndLeave(instance, async () => ({ startOperationTime: (await db.command({ hello: 1 })).operationTime }));
            // Too many changes for the first reply of the server, so that the drop is not in it.
            await db.collection('unrelated').insertMany(Array.from({ length: 150 }, (_, i) => ({ i })));
            await db.dropDatabase();
            await source.insertOne({ _id: 'missed' });
            // Otherwise the position can move on to the end of the stream, which the server refuses with an error code.
            const { ReactiveTaskPlanner } = require('../../src/reactiveTasks/ReactiveTaskPlanner');
            sandbox.stub(ReactiveTaskPlanner.prototype, 'saveIdlePosition').resolves();

            await instance.start();

            await waitUntilHandled('missed');
            await source.insertOne({ _id: 'after' });
            await waitUntilHandled('after');
            expect(errors.filter(({ message }) => message.includes('cannot continue from the saved position'))).toHaveLength(1);
            await instance.stop();
            await globalsDb.dropDatabase();
            await client.close();
        });
    });

    describe('when another reason stops the stream', () => {
        const failures = [1000, 1001, 1002, 1003, 1004, 1005, 1006, 1007, 1008, 1009];
        const refuse = () => Promise.reject(Object.assign(new Error('refused'), { code: 13 }));

        function stubPlainStreamCommand({ db }: { db: Db }, answer: (position: any, send: () => Promise<any>) => Promise<any>) {
            const { command } = Object.getPrototypeOf(db);
            sandbox.stub(Object.getPrototypeOf(db), 'command').callsFake(function (this: unknown, ...args: any[]) {
                const send = () => command.apply(this, args);
                const position = args[0].aggregate === 1 && args[0].pipeline[0].$changeStream;
                return position ? answer(position, send) : send();
            });
        }

        it('keeps the position after one failure', async () => {
            const instance = await createInstance();
            await finishScanAndLeave(instance, async () => ({ startOperationTime: (await instance.db.command({ hello: 1 })).operationTime }));
            const { length } = instance.streams;
            const plan = sandbox.spy(require('../../src/reactiveTasks/ReactiveTaskOps').ReactiveTaskOps.prototype, 'executePlanningPipeline');
            await instance.source.insertOne({ _id: 'missed' });
            readChange = (next) => (instance.streams.length === length + 1 ? refuse() : next());

            await instance.start();

            await waitUntilHandled('missed');
            expect(plan.callCount).toBe(1);
            expect(errors).toEqual([]);
        });

        it.each([
            ['different errors follow each other', () => failures.shift() ?? 'none'],
            ['the server is in a temporary state', () => 91],
        ])('keeps the position when %s', async (_name, nextCode) => {
            const instance = await createInstance();
            await finishScanAndLeave(instance, async () => ({ startOperationTime: (await instance.db.command({ hello: 1 })).operationTime }));
            const { startOperationTime } = (await instance.readStreamState())!;
            const { length } = instance.streams;
            let code: unknown;
            const failWithCode = () => Promise.reject(Object.assign(new Error('temporary'), { code }));
            readChange = () => {
                code = nextCode();
                return failWithCode();
            };
            // Only a stream with a position fails, as for a refused one.
            stubPlainStreamCommand(instance, (position, send) => (position.startAtOperationTime ? failWithCode() : send()));

            await instance.start();
            await waitUntil(() => instance.streams.length >= length + 4, { timeoutMs: 15000, message: 'the stream failed repeatedly' });

            expect(errors.map(({ message }) => message).filter((message) => message.includes('saved position'))).toEqual([]);
            expect((await instance.readStreamState())!.startOperationTime).toEqual(startOperationTime);
        });

        it('keeps the position when the driver hides why the stream cannot be resumed', async () => {
            const instance = await createInstance();
            await finishScanAndLeave(instance, async () => ({ startOperationTime: (await instance.db.command({ hello: 1 })).operationTime }));
            const { startOperationTime } = (await instance.readStreamState())!;
            const { length } = instance.streams;
            readChange = () => Promise.reject(new Error('ChangeStream is closed'));

            await instance.start();
            await waitUntil(() => instance.streams.length >= length + 4, { timeoutMs: 15000, message: 'the stream failed repeatedly' });

            expect(errors.map(({ message }) => message)).toEqual([expect.stringContaining('keeps failing')]);
            expect((await instance.readStreamState())!.startOperationTime).toEqual(startOperationTime);
        });

        it.each<[string, (attempt: number) => number | string | null]>([
            ['answers with a temporary error', () => 91],
            ['cannot be reached', () => 'ECONNRESET'],
            ['does not refuse it every time', (attempt) => (attempt % 2 ? 9 : null)],
        ])('keeps the position when the server %s', async (_name, getCode) => {
            const instance = await createInstance();
            await finishScanAndLeave(instance, async () => ({ startOperationTime: (await instance.db.command({ hello: 1 })).operationTime }));
            const { startOperationTime } = (await instance.readStreamState())!;
            const { length } = instance.streams;
            let attempts = 0;
            stubPlainStreamCommand(instance, (position, send) => {
                const code = position.startAtOperationTime ? getCode(++attempts) : null;
                return code ? Promise.reject(Object.assign(new Error('refused'), { code })) : send();
            });
            readChange = () => Promise.reject(new Error('ChangeStream is closed'));

            await instance.start();
            await waitUntil(() => instance.streams.length >= length + 4, { timeoutMs: 15000, message: 'the stream failed repeatedly' });

            expect(attempts).toBeGreaterThan(1);
            expect((await instance.readStreamState())!.startOperationTime).toEqual(startOperationTime);
        });

        it('asks the server nothing more after a stop', async () => {
            const instance = await createInstance();
            await finishScanAndLeave(instance, async () => ({ startOperationTime: (await instance.db.command({ hello: 1 })).operationTime }));
            const { ReactiveTaskPlanner } = require('../../src/reactiveTasks/ReactiveTaskPlanner');
            const handleStreamError = sandbox.spy(ReactiveTaskPlanner.prototype, 'handleStreamError');
            let commands = 0;
            let answer!: () => void;
            stubPlainStreamCommand(instance, async () => {
                commands++;
                await new Promise<void>((resolve) => (answer = resolve));
                return refuse();
            });
            readChange = refuse;
            await instance.start();
            await waitUntil(() => commands === 1, { timeoutMs: 15000, message: 'the server was asked' });

            await instance.stop();
            answer();
            await handleStreamError.lastCall.returnValue;

            expect(commands).toBe(1);
        });

        it('keeps the position when no stream can be opened at all', async () => {
            const instance = await createInstance();
            await finishScanAndLeave(instance, async () => ({ startOperationTime: (await instance.db.command({ hello: 1 })).operationTime }));
            const { startOperationTime } = (await instance.readStreamState())!;
            const { length } = instance.streams;
            stubPlainStreamCommand(instance, refuse);
            readChange = refuse;

            await instance.start();
            await waitUntil(() => instance.streams.length >= length + 6, { timeoutMs: 15000, message: 'the stream failed repeatedly' });

            expect(errors.map(({ message }) => message)).toEqual([expect.stringContaining('keeps failing')]);
            expect((await instance.readStreamState())!.startOperationTime).toEqual(startOperationTime);
        });
    });
});
