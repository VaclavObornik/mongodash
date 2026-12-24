import { Collection, Document, MongoClient, Timestamp } from 'mongodb';
import { createSandbox } from 'sinon';
import { ReactiveTask } from '../../src';
import { getTokenTime } from '../../src/reactiveTasks/getTokenTime';
import { PLANNER_STATE_DOC_ID } from '../../src/reactiveTasks/ReactiveTaskTypes';
import { getNewInstance, Instance, waitUntil } from '../testHelpers';
import { insertInvalidText } from '../testHelpersReactive';
const { getConnectionString } = require('../../tools/testingDatabase');

jest.setTimeout(60_000);

type Classes = { planner: any; ops: any };
type TestTask = Pick<ReactiveTask<Document>, 'filter' | 'evolution'> & { task: string };

const NO_SCAN = { reconcileOnTriggerChange: false };
// Every task watches the collection of the same name.
const WIDE: TestTask = { task: 'items', filter: { n: { $gte: 0 } }, evolution: NO_SCAN };
const NARROW: TestTask = { ...WIDE, filter: { n: { $gte: 100 } } };
const OTHERS: TestTask = { task: 'others' };
const KEPT: TestTask = { task: 'kept' };

describe('Reactive Tasks - a deploy after which MongoDB does not accept the saved token', () => {
    const sandbox = createSandbox();
    let client: MongoClient;
    let globals: Collection<Document & { _id: string }>;
    let instances: Instance[];

    beforeAll(async () => {
        client = await new MongoClient(getConnectionString()).connect();
        globals = client.db().collection('_mongodash_globals');
    });
    afterAll(() => client.close());

    beforeEach(async () => {
        instances = [];
        await client.db().dropDatabase();
    });

    afterEach(async () => {
        await Promise.all(instances.map((instance) => instance.cleanUpInstance()));
        sandbox.restore();
    });

    const insert = (collection: string, _id: string, n = 200) => client.db().collection<Document & { _id: string }>(collection).insertOne({ _id, n });
    const readStreamState = async () => (await globals.findOne({ _id: PLANNER_STATE_DOC_ID }))?.streamState;
    const saveStreamState = (streamState: Document) => globals.updateOne({ _id: PLANNER_STATE_DOC_ID }, { $set: { streamState } });

    /** The planner of an idle stream would replace the token of the last event with one that every pipeline accepts. */
    const keepTokenOfLastEvent = ({ planner }: Classes) => void sandbox.stub(planner, 'saveIdlePosition').resolves();

    async function deploy(definitions: TestTask[], prepare: (classes: Classes) => void = () => {}) {
        const instance = getNewInstance();
        const handled: string[] = [];
        const errors: string[] = [];
        const infos: string[] = [];
        const scans: string[] = [];
        instance.setOnError((error) => errors.push(error.message));
        await instance.initInstance({ runCronTasks: false, onInfo: ({ message }) => infos.push(message) }, true);
        instances.push(instance);
        const { mongodash } = instance;
        const scheduler = mongodash._scheduler as any;
        scheduler.updateInternalOptions({ lockHeartbeatMs: 200, minPollMs: 10, maxPollMs: 50, jitterMs: 1, minBatchIntervalMs: 10, batchIntervalMs: 20 });
        for (const { task, ...definition } of definitions) {
            const source = mongodash.getCollection(task);
            const aggregate = source.aggregate.bind(source) as any;
            sandbox.stub(source, 'aggregate').callsFake((pipeline: any, options: any) => {
                if (pipeline.some((stage: Document) => stage.$sort)) scans.push(task);
                return aggregate(pipeline, options);
            });
            const handler = async ({ docId }: { docId: unknown }) => void handled.push(`${task}:${docId}`);
            await mongodash.reactiveTask({ task, collection: task, debounce: 0, handler, ...definition });
        }
        // Every instance has its own copy of the modules.
        const classes: Classes = {
            planner: require('../../src/reactiveTasks/ReactiveTaskPlanner').ReactiveTaskPlanner.prototype,
            ops: require('../../src/reactiveTasks/ReactiveTaskOps').ReactiveTaskOps.prototype,
        };
        prepare(classes);
        await mongodash.startReactiveTasks();
        return {
            classes,
            scheduler,
            handled,
            errors,
            scans,
            stop: mongodash.stopReactiveTasks,
            goesOnFromTime: () => infos.some((message) => message.includes('goes on from the time of that position')),
            waitUntilHandled: (...ids: string[]) =>
                waitUntil(() => ids.every((id) => handled.includes(id)), { timeoutMs: 20_000, message: `${ids.join(', ')} were handled` }),
        };
    }

    async function leaveTokenOf(collection: string, definitions: TestTask[], n?: number) {
        await Promise.all(definitions.map(({ task }) => insert(task, 'old')));
        const first = await deploy(definitions, keepTokenOfLastEvent);
        await first.waitUntilHandled(...definitions.map(({ task }) => `${task}:old`));
        await insert(collection, 'last', n);
        await first.waitUntilHandled(`${collection}:last`);
        await first.stop();
        expect(first.errors).toEqual([]);
        const { resumeToken } = await readStreamState();
        return resumeToken as { _data: string };
    }

    describe('finds the changes written meanwhile without a scan and without an error', () => {
        it.each<[string, TestTask[], string, TestTask[], boolean]>([
            ['a narrower filter', [WIDE, KEPT], 'items', [NARROW, KEPT], true],
            ['a removed task', [WIDE, KEPT, OTHERS], 'others', [WIDE, KEPT], true],
            ['no change at all', [WIDE, KEPT], 'items', [WIDE, KEPT], false],
        ])('after a deploy with %s', async (_name, before, last, after, isRefused) => {
            await leaveTokenOf(last, before, 5);
            await insert('items', 'missed');
            await insert('kept', 'missed');

            const second = await deploy(after);
            await second.waitUntilHandled('items:missed', 'kept:missed');
            await insert('kept', 'after');
            await second.waitUntilHandled('kept:after');

            expect(second.errors).toEqual([]);
            expect(second.scans).toEqual([]);
            expect(second.goesOnFromTime()).toBe(isRefused);
            expect(second.handled.sort()).toEqual(['items:missed', 'kept:after', 'kept:missed']);
        });

        it('after a deploy with an added task, where only the documents of that task are scanned', async () => {
            await leaveTokenOf('kept', [KEPT]);
            await insert('others', 'old');
            await insert('kept', 'missed');

            const second = await deploy([KEPT, OTHERS]);
            await second.waitUntilHandled('kept:missed', 'others:old');

            expect(second.errors).toEqual([]);
            expect(second.scans).toEqual(['others']);
        });

        it('when the token is refused only at the next change of an idle database', async () => {
            await leaveTokenOf('others', [KEPT, OTHERS]);
            const second = await deploy([KEPT]);
            await waitUntil(() => second.scheduler.taskPlanner.streamProgress.hasWorked, { timeoutMs: 20_000, message: 'the server answered to a read' });
            expect(second.goesOnFromTime()).toBe(false);

            await insert('kept', 'after');
            await second.waitUntilHandled('kept:after');

            expect([second.errors, second.scans, second.goesOnFromTime()]).toEqual([[], [], true]);
        });

        it('when a collection without a task has got a text that is not valid UTF-8', async () => {
            await leaveTokenOf('others', [KEPT, OTHERS]);
            await insertInvalidText(client.db().collection('unrelated'), { _id: 1, name: '#' });
            await insert('kept', 'missed');

            const second = await deploy([KEPT]);
            await second.waitUntilHandled('kept:missed');

            expect([second.errors, second.scans, second.goesOnFromTime()]).toEqual([[], [], true]);
        });

        it('when an instance of 2.11.1 with a wrong clock has saved the position', async () => {
            const resumeToken = await leaveTokenOf('others', [KEPT, OTHERS]);
            await saveStreamState({ resumeToken, lastClusterTime: new Date(Date.now() + 60 * 60 * 1000) });
            await insert('kept', 'missed');

            const second = await deploy([KEPT]);
            await second.waitUntilHandled('kept:missed');

            expect([second.errors, second.scans, second.goesOnFromTime()]).toEqual([[], [], true]);
        });

        it('when the last changes of the old leader could not be planned', async () => {
            const { _data } = await leaveTokenOf('others', [KEPT, OTHERS]);
            const first = await deploy([KEPT, OTHERS], keepTokenOfLastEvent);
            sandbox.stub(first.classes.ops, 'executePlanningPipeline').rejects(new Error('planning failed'));
            await insert('kept', 'not planned');
            await waitUntil(() => first.errors.length > 0, { timeoutMs: 20_000, message: 'the planning failed' });
            await first.stop();
            expect((await readStreamState()).resumeToken._data).toBe(_data);

            const second = await deploy([KEPT]);
            await second.waitUntilHandled('kept:not planned');

            expect([second.errors, second.scans, second.goesOnFromTime()]).toEqual([[], [], true]);
        });

        it('when the server does not answer at first whether it knows the time', async () => {
            const resumeToken = await leaveTokenOf('others', [KEPT, OTHERS]);
            await insert('kept', 'missed');
            const tokens: unknown[] = [];

            const second = await deploy([KEPT], ({ planner }) => {
                const askForRefusal = sandbox.stub(planner, 'askForRefusal').callsFake(async () => {
                    tokens.push((await readStreamState()).resumeToken);
                    askForRefusal.callThrough();
                    return undefined;
                });
            });
            await second.waitUntilHandled('kept:missed');

            expect(tokens).toEqual([resumeToken]);
            expect([second.errors, second.scans, second.goesOnFromTime()]).toEqual([[], [], true]);
        });
    });

    it('scans everything and reports it once when the time of the token is no longer in the oplog', async () => {
        await leaveTokenOf('others', [WIDE, KEPT, OTHERS]);
        await insert('kept', 'missed');

        // A server whose oplog has never been full accepts every time.
        const second = await deploy([WIDE, KEPT], ({ planner }) => void sandbox.stub(planner, 'askForRefusal').resolves(286));
        await second.waitUntilHandled('kept:missed');

        expect(second.errors).toEqual([expect.stringContaining('Oplog history lost')]);
        expect(second.scans.sort()).toEqual(['items', 'kept']);
        expect(second.goesOnFromTime()).toBe(false);
    });

    describe('getTokenTime', () => {
        const read = (time: Timestamp | null) => BigInt(String(time));

        it('is the time of the event', async () => {
            const { operationTime } = await client.db().command({ insert: 'tokens', documents: [{}] });
            const stream = client.db().watch([], { startAtOperationTime: operationTime });
            const { _id, clusterTime } = (await stream.next()) as Document;
            await stream.close();

            expect(read(getTokenTime(_id))).toBe(read(clusterTime));
        });

        it('is never later than the next change when the stream is idle', async () => {
            const { operationTime } = await client.db().command({ hello: 1 });
            const stream = client.db().collection('tokens').watch([], { startAtOperationTime: operationTime });
            const next = stream.next();
            await client.db().collection('unrelated').insertOne({});
            await waitUntil(() => read(getTokenTime(stream.resumeToken)) > read(operationTime), { timeoutMs: 20_000, message: 'the token moved' });
            const idleTime = getTokenTime(stream.resumeToken);
            await client.db().collection('tokens').insertOne({});
            const { clusterTime } = (await next) as Document;
            await stream.close();

            expect(read(idleTime)).toBeLessThan(read(clusterTime));
        });

        it.each([[null], [undefined], [{}], [{ _data: 5 }], [{ _data: 'not a token' }], [{ _data: '826B2B827F0000' }], [{ _data: '7F6B2B827F0000001F' }]])(
            'is unknown for %j',
            (token) => {
                expect(getTokenTime(token as any)).toBeNull();
            },
        );
    });
});
