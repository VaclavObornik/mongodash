import { range } from 'lodash';
import { Collection, Document } from 'mongodb';
import { createSandbox, SinonSpy } from 'sinon';
import { ReactiveTask } from '../../src';
import { PLANNER_STATE_DOC_ID } from '../../src/reactiveTasks/ReactiveTaskTypes';
import { getNewInstance, waitUntil } from '../testHelpers';

type Source = Document & { _id: string };
type Options = Partial<ReactiveTask<Document>>;

const NEEDS_TAGS = { $expr: { $in: ['a', '$tags'] } };
const GOOD = { tags: ['a'] };

describe('Reactive Tasks - an expression that fails on a document', () => {
    jest.setTimeout(60000);

    const sandbox = createSandbox();
    let instance: ReturnType<typeof getNewInstance>;
    let source: Collection<Source>;
    let other: Collection<Source>;
    let globals: Collection<Document & { _id: string }>;
    let watch: SinonSpy;
    let errors: string[];
    let infos: string[];
    let handled: string[];

    beforeEach(async () => {
        handled = [];
        await init(false);
    });
    afterEach(async () => {
        sandbox.restore();
        await instance.cleanUpInstance();
    });

    async function init(skipClean: boolean) {
        errors = [];
        infos = [];
        instance = getNewInstance();
        instance.setOnError((error) => errors.push(error.message));
        await instance.initInstance({ runCronTasks: false, onInfo: ({ message }) => infos.push(message) }, skipClean);
        instance.mongodash._scheduler.updateInternalOptions({ minBatchIntervalMs: 50, lockHeartbeatMs: 100, minPollMs: 10, maxPollMs: 50, jitterMs: 1 });
        source = instance.mongodash.getCollection('items') as any;
        other = instance.mongodash.getCollection('others') as any;
        globals = instance.mongodash.getCollection('_mongodash_globals') as any;
        watch = sandbox.spy(Object.getPrototypeOf(instance.mongodash.getMongoClient().db()), 'watch');
    }

    const register = (task: string, options: Options = {}) =>
        instance.mongodash.reactiveTask({
            task,
            collection: 'items',
            debounce: 0,
            handler: async ({ docId, getDocument }) => {
                await getDocument();
                handled.push(`${task} ${docId}`);
            },
            ...options,
        } as ReactiveTask<Document>);
    const start = async () => {
        await instance.mongodash.startReactiveTasks();
        await waitUntil(() => infos.includes('Reconciliation complete.'), { timeoutMs: 20000, message: 'the startup scan is complete' });
    };
    const waitForRun = (...runs: string[]) =>
        waitUntil(() => runs.every((run) => handled.includes(run)), { timeoutMs: 20000, message: `${runs} were handled, not only ${handled}` });
    const readState = async () => (await globals.findOne({ _id: PLANNER_STATE_DOC_ID }))!;
    const tasks = () => instance.mongodash.getCollection('items_tasks');

    const createBadDocuments = () => range(15).map((n): Source => ({ _id: `bad ${n}`, n }));
    const getScanCount = () => infos.filter((message) => message === 'Reconciliation started.').length;
    /** Lets writes of the planner state fail as long as the test says so. */
    function failWrites(isFailing: (update: Document) => boolean) {
        const prototype = Object.getPrototypeOf(globals);
        const { updateOne } = prototype;
        const failures: Document[] = [];
        sandbox.stub(prototype, 'updateOne').callsFake(async function (this: unknown, ...args: any[]) {
            if (args[0]._id === PLANNER_STATE_DOC_ID && isFailing(args[1])) {
                failures.push(args[1]);
                throw new Error('write failed');
            }
            return updateOne.apply(this, args);
        });
        return failures;
    }

    it('leaves out only this document, until it changes', async () => {
        await register('failing', { filter: NEEDS_TAGS });
        await register('neighbour', { filter: { n: 1 } });
        await register('elsewhere', { collection: 'others' });
        await start();
        const { resumeToken } = (await readState()).streamState;

        await source.insertMany([
            { _id: 'good', ...GOOD, n: 1 },
            { _id: 'bad', n: 1 },
            { _id: 'good too', ...GOOD },
        ]);
        await waitForRun('failing good', 'failing good too', 'neighbour good', 'neighbour bad');
        await other.insertOne({ _id: 'other' });
        await waitForRun('elsewhere other');

        await waitUntil(async () => (await readState()).streamState.resumeToken._data > resumeToken._data, { message: 'the position moves on' });
        expect((await readState()).reconciliation).toEqual({ failing: true, neighbour: true, elsewhere: true });
        expect(errors).toEqual([
            expect.stringMatching(/^MongoDB refuses some documents for these reactive tasks: 'failing' \(document 'bad': \$in requires an array[^)]*\)\. /),
        ]);

        await source.updateOne({ _id: 'bad' }, { $set: GOOD });
        await waitForRun('failing bad');

        expect(errors).toHaveLength(1);
        expect(watch.callCount).toBe(1);
        expect(getScanCount()).toBe(1);
    });

    it('scans after a later change of the filter also when the previous one selects the same documents', async () => {
        const watchProjection = { first: { $divide: [1, '$divisor'] } };
        await register('failing', { filter: { n: { $gte: 0 } }, watchProjection });
        await start();
        await source.insertOne({ _id: 'bad', n: 1, divisor: 0 });
        await waitUntil(async () => (await readState()).tasks.failing.hasRefusedDocuments, { timeoutMs: 20000, message: 'the document was left out' });
        const getScansAfterChange = async (filter: Document) => {
            await instance.cleanUpInstance();
            sandbox.restore();
            await init(true);
            const aggregate = sandbox.spy(source, 'aggregate');
            await register('failing', { filter, watchProjection });
            await start();
            return aggregate.args.filter(([pipeline]) => pipeline!.some((stage) => stage.$sort)).length;
        };

        expect(await getScansAfterChange({ n: { $gte: 1 } })).toBe(1);
        expect((await readState()).tasks.failing.hasRefusedDocuments).toBe(true);
        await source.deleteOne({ _id: 'bad' });
        expect(await getScansAfterChange({ n: { $gte: 2 } })).toBe(1);
        expect((await readState()).tasks.failing).not.toHaveProperty('hasRefusedDocuments');
        expect(await getScansAfterChange({ n: { $gte: 3 } })).toBe(0);
    });

    it('plans the good documents of a startup scan, and does not repeat it', async () => {
        await source.insertMany([...createBadDocuments().slice(0, 3), ...range(30).map((n) => ({ _id: `good ${n}`, ...GOOD })), { _id: 'zzz' }]);
        instance.mongodash._scheduler.updateInternalOptions({ batchSize: 7 } as any);
        await register('failing', { filter: NEEDS_TAGS });
        await register('sameFilter', { filter: NEEDS_TAGS, watchProjection: { n: 1 } });
        await start();

        await waitForRun(...range(30).flatMap((n) => [`failing good ${n}`, `sameFilter good ${n}`]));
        expect((await readState()).reconciliation).toEqual({ failing: true, sameFilter: true });
        expect(errors).toEqual([expect.stringContaining("'failing' (document 'bad 0': $in requires an array")]);
        expect(getScanCount()).toBe(1);
    });

    it('leaves a batch with many of them to a scan, which plans all the good documents', async () => {
        await register('failing', { filter: NEEDS_TAGS });
        await register('neighbour', { filter: { n: 1 } });
        await start();

        await source.insertMany([{ _id: 'good', ...GOOD, n: 1 }, ...createBadDocuments(), { _id: 'good too', ...GOOD }]);
        await waitForRun('neighbour good', 'neighbour bad 1', 'failing good', 'failing good too');
        await waitUntil(async () => (await readState()).reconciliation.failing, { timeoutMs: 20000, message: 'the scan is complete' });

        expect(errors).toEqual([expect.stringMatching(/^MongoDB refuses many documents for these reactive tasks: 'failing' \(\$in requires an array/)]);
        expect(watch.callCount).toBe(1);

        await source.updateOne({ _id: 'bad 7' }, { $set: GOOD });
        await waitForRun('failing bad 7');
    });

    it('plans the good documents of such a batch also when the next leader has to scan', async () => {
        instance.mongodash._scheduler.updateInternalOptions({ lockHeartbeatMs: 20000 });
        await register('failing', { filter: NEEDS_TAGS });
        await start();
        await source.insertMany([...createBadDocuments(), { _id: 'good', ...GOOD }]);
        await waitUntil(async () => !(await readState()).reconciliation?.failing, { timeoutMs: 20000, message: 'the task waits for a scan' });
        await instance.cleanUpInstance();
        sandbox.restore();
        await init(true);
        // The position is past the documents, so only a scan can find them.
        await globals.updateOne({ _id: PLANNER_STATE_DOC_ID }, { $set: { 'streamState.startOperationTime': await getServerTime() } });

        await register('failing', { filter: NEEDS_TAGS });
        await instance.mongodash.startReactiveTasks();

        await waitForRun('failing good');
    });

    it.each<[string, () => Source[], (update: Document) => boolean]>([
        ['the scan is missing', createBadDocuments, ({ $unset }) => !!$unset && 'reconciliation.failing' in $unset],
        ['a document was left out', () => [{ _id: 'bad' }], ({ $set }) => !!$set && 'tasks.failing.hasRefusedDocuments' in $set],
    ])('does not move the position before it is stored that %s', async (_, createDocuments, isThisWrite) => {
        await register('failing', { filter: NEEDS_TAGS });
        await start();
        await waitUntil(async () => (await readState()).streamState.resumeToken, { message: 'the position is stored' });
        let isBroken = true;
        const failures = failWrites((update) => isBroken && isThisWrite(update));

        await source.insertMany([{ _id: 'good', ...GOOD }, ...createDocuments()]);
        await waitUntil(() => failures.length > 0, { timeoutMs: 20000, message: 'the write failed' });
        await instance.mongodash.stopReactiveTasks();
        await tasks().deleteMany({});
        handled = [];

        isBroken = false;
        await instance.mongodash.startReactiveTasks();
        await waitForRun('failing good');
    });

    async function getServerTime() {
        const { operationTime } = await instance.mongodash.getMongoClient().db().command({ hello: 1 });
        return operationTime;
    }

    it('leaves out the document of a watchProjection that fails, and plans it for the other tasks with the same filter', async () => {
        await register('failing', { filter: { n: 1 }, watchProjection: { first: { $divide: [1, '$divisor'] } } });
        await register('sameFilter', { filter: { n: 1 } });
        await start();

        await source.insertMany([
            { _id: 'bad', n: 1, divisor: 0 },
            { _id: 'good', n: 1, divisor: 1 },
        ]);
        await waitForRun('sameFilter bad', 'sameFilter good', 'failing good');
        await waitUntil(() => errors.length > 0, { message: 'the failure was reported' });
        expect(errors).toEqual([expect.stringContaining("'failing' (document 'bad': can't $divide by zero)")]);

        await source.updateOne({ _id: 'bad' }, { $set: { divisor: 2 } });
        await waitForRun('failing bad');
    });

    it('scans again when documents fail after a running scan has passed them', async () => {
        await source.insertOne({ _id: 'scanned', ...GOOD });
        await register('failing', { filter: NEEDS_TAGS, watchProjection: { n: 1 } });
        const { ReactiveTaskOps } = require('../../src/reactiveTasks/ReactiveTaskOps');
        const plan = ReactiveTaskOps.prototype.executePlanningPipeline;
        let letScanGoOn!: () => void;
        const gate = new Promise<void>((resolve) => (letScanGoOn = resolve));
        let isScanWaiting = false;
        const planning = sandbox.stub(ReactiveTaskOps.prototype, 'executePlanningPipeline').callsFake(async function (this: unknown, ...args: any[]) {
            if (args[1].includes('scanned')) {
                isScanWaiting = true;
                await gate;
            }
            return plan.apply(this, args);
        });
        const starting = instance.mongodash.startReactiveTasks();
        await waitUntil(() => isScanWaiting, { message: 'the scan has read the documents' });

        await source.insertMany([...createBadDocuments(), { _id: 'good', ...GOOD }]);
        await waitUntil(() => errors.length > 0, { timeoutMs: 20000, message: 'the failure was reported' });
        planning.restore();
        letScanGoOn();
        await starting;

        await waitForRun('failing scanned', 'failing good');
        await waitUntil(async () => (await readState()).reconciliation?.failing, { message: 'the second scan is complete' });
        expect((await readState()).reconciliationState ?? {}).toEqual({});
    });

    describe('a condition next to the expression', () => {
        const GUARDED: Document[] = [
            { ...NEEDS_TAGS, tags: { $type: 'array' } },
            { $and: [NEEDS_TAGS, { tags: { $type: 'array' } }] },
            { $and: [NEEDS_TAGS, { tags: { $type: 'array', $not: { $size: 0 } } }] },
            { $or: [{ ...NEEDS_TAGS, tags: { $type: 'array' } }, { admin: true }] },
            { $nor: [{ $nor: [{ ...NEEDS_TAGS, tags: { $type: 'array' } }] }] },
            { ...NEEDS_TAGS, $jsonSchema: { required: ['tags'], properties: { tags: { bsonType: 'array' } } } },
        ];

        it.each(GUARDED)('protects %j in every place', async (filter) => {
            await source.insertMany([{ _id: 'old good', ...GOOD }, { _id: 'old bad' }]);
            let changeBeforeRun = async () => {};
            const failures: string[] = [];
            await register('guarded', {
                filter,
                watchProjection: { n: 1 },
                cleanupPolicy: { deleteWhen: 'sourceDocumentDeletedOrNoLongerMatching', keepFor: 0 },
                handler: async ({ docId, getDocument }) => {
                    if (String(docId) === 'changing') await changeBeforeRun();
                    await getDocument().catch((error) => {
                        failures.push(`${docId} ${error.name}`);
                        throw error;
                    });
                    handled.push(`guarded ${docId}`);
                },
            });
            await start();
            await waitForRun('guarded old good');

            await source.insertMany([{ _id: 'new good', ...GOOD }, { _id: 'new bad' }]);
            await waitForRun('guarded new good');

            changeBeforeRun = async () => {
                await source.updateOne({ _id: 'changing' }, { $unset: { tags: '' } });
            };
            await source.insertOne({ _id: 'changing', ...GOOD });
            await waitUntil(() => failures.length > 0, { message: 'the changed document was refused' });
            expect(failures).toEqual(['changing TaskConditionFailedError']);

            await waitUntil(() => tasks().findOne({ sourceDocId: 'changing', status: 'completed' }), { message: 'the run was skipped' });
            await instance.mongodash.stopReactiveTasks();
            await globals.updateOne({ _id: PLANNER_STATE_DOC_ID }, { $set: { lastCleanupAt: new Date(0) } });
            await instance.mongodash.startReactiveTasks();
            await waitUntil(async () => !(await tasks().findOne({ sourceDocId: 'changing' })), { timeoutMs: 20000, message: 'the cleanup removed the record' });

            expect(await tasks().distinct('sourceDocId')).toEqual(['new good', 'old good']);
            expect(errors).toEqual([]);
        });
    });

    it('skips a run whose document no longer meets the filter that the watchProjection relies on', async () => {
        let changeBeforeRun = async () => {};
        await register('guarded', {
            filter: { tags: { $type: 'array', $not: { $size: 5 } } },
            watchProjection: { count: { $size: '$tags' } },
            handler: async ({ docId, getDocument }) => {
                await changeBeforeRun();
                await getDocument();
                handled.push(`guarded ${docId}`);
            },
        });
        await start();
        await source.insertOne({ _id: 'good', ...GOOD });
        await waitForRun('guarded good');

        changeBeforeRun = async () => {
            await source.updateOne({ _id: 'changing' }, { $unset: { tags: '' } });
        };
        await source.insertOne({ _id: 'changing', ...GOOD });

        await waitUntil(() => tasks().findOne({ sourceDocId: 'changing', status: 'completed', lastObservedValues: null }), { message: 'the run was skipped' });
        expect(errors).toEqual([]);
    });

    it('goes on after a deletion when the document exists again and makes the cleanup fail', async () => {
        await register('failing', { filter: NEEDS_TAGS, cleanupPolicy: { deleteWhen: 'sourceDocumentDeletedOrNoLongerMatching', keepFor: 0 } });
        await register('neighbour', { filter: { n: 1 } });
        await start();
        await source.insertOne({ _id: 'doc', ...GOOD });
        await waitForRun('failing doc');
        await instance.mongodash.stopReactiveTasks();
        await source.deleteOne({ _id: 'doc' });
        await source.insertOne({ _id: 'doc', n: 1 });
        instance.mongodash._scheduler.updateInternalOptions({ batchSize: 1 } as any);
        watch.resetHistory();

        await instance.mongodash.startReactiveTasks();

        await waitForRun('neighbour doc');
        await waitUntil(() => errors.length > 0, { message: 'the failure was reported' });
        expect(errors).toEqual([expect.stringContaining("'failing' (document 'doc': $in requires an array")]);
        expect(await tasks().countDocuments({ task: 'failing' })).toBe(1);
        expect(watch.callCount).toBe(1);
    });

    it('does not keep the periodic cleanup from the other documents and tasks', async () => {
        const cleanupPolicy = { deleteWhen: 'sourceDocumentDeletedOrNoLongerMatching', keepFor: 0 } as const;
        await register('failing', { filter: NEEDS_TAGS, cleanupPolicy });
        await register('other', { filter: { n: 1 }, cleanupPolicy });
        await source.insertMany(['bad', 'gone', 'good'].map((_id) => ({ _id, ...GOOD, n: 1 })));
        await start();
        await waitForRun(...['bad', 'gone', 'good'].flatMap((id) => [`failing ${id}`, `other ${id}`]));
        await instance.mongodash.stopReactiveTasks();
        await source.replaceOne({ _id: 'bad' }, { n: 2 });
        await source.replaceOne({ _id: 'gone' }, { tags: [] });
        await globals.updateOne(
            { _id: PLANNER_STATE_DOC_ID },
            { $set: { lastCleanupAt: new Date(0), 'streamState.startOperationTime': await getServerTime(), reconciliation: { failing: true, other: true } } },
        );

        await instance.mongodash.startReactiveTasks();

        await waitUntil(async () => (await readState()).lastCleanupAt.getTime() > 0, { timeoutMs: 20000, message: 'the cleanup is complete' });
        const records = (await tasks().find().toArray()).map(({ task, sourceDocId }) => `${task} ${sourceDocId}`);
        expect(records.sort()).toEqual(['failing bad', 'failing good', 'other good']);
    });
});
