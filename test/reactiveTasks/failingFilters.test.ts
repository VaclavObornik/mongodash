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

    it('does not touch the change stream and the other tasks, and plans the missing documents when it is repaired', async () => {
        await register('failing', { filter: NEEDS_TAGS });
        await register('neighbour', { filter: { n: 1 } });
        await register('elsewhere', { collection: 'others' });
        await start();
        await source.insertOne({ _id: 'before', ...GOOD, n: 1 });
        await waitForRun('failing before', 'neighbour before');
        const { resumeToken } = (await readState()).streamState;

        await source.insertMany([
            { _id: 'good', ...GOOD, n: 1 },
            { _id: 'bad', n: 1 },
        ]);
        await waitForRun('neighbour good', 'neighbour bad');
        await other.insertOne({ _id: 'other' });
        await waitForRun('elsewhere other');

        await waitUntil(async () => (await readState()).streamState.resumeToken._data > resumeToken._data, { message: 'the position moves on' });
        expect((await readState()).reconciliation).toEqual({ neighbour: true, elsewhere: true });
        expect(errors).toEqual([expect.stringMatching(/^MongoDB fails on these reactive tasks: 'failing' \(\$in requires an array[^)]*\)\. /)]);
        expect(watch.callCount).toBe(1);
        expect(handled).not.toContain('failing good');

        await source.updateOne({ _id: 'bad' }, { $set: GOOD });
        await waitForRun('failing good', 'failing bad');
        await waitUntil(async () => (await readState()).reconciliation.failing, { message: 'the scan of the failing task is complete' });

        expect(handled.filter((run) => run.startsWith('failing')).sort()).toEqual(['failing bad', 'failing before', 'failing good']);
        expect(errors).toHaveLength(1);
        expect(watch.callCount).toBe(1);
    });

    it('plans the missing documents also when the next leader finds them repaired', async () => {
        await register('failing', { filter: NEEDS_TAGS });
        await start();
        await source.insertMany([
            { _id: 'good', ...GOOD },
            { _id: 'bad', n: 1 },
        ]);
        await waitUntil(() => errors.length > 0, { timeoutMs: 20000, message: 'the failure was reported' });
        await waitUntil(async () => !(await readState()).reconciliation?.failing);
        await instance.cleanUpInstance();
        sandbox.restore();
        await init(true);
        // The position is past both documents, so only a scan can find them.
        await globals.updateOne({ _id: PLANNER_STATE_DOC_ID }, { $set: { 'streamState.startOperationTime': await getServerTime() } });
        await source.deleteOne({ _id: 'bad' });

        await register('failing', { filter: NEEDS_TAGS });
        await start();

        await waitForRun('failing good');
        expect(errors).toEqual([]);
    });

    async function getServerTime() {
        const { operationTime } = await instance.mongodash.getMongoClient().db().command({ hello: 1 });
        return operationTime;
    }

    it('plans the other tasks with the same filter when a watchProjection fails', async () => {
        await register('failing', { filter: { n: 1 }, watchProjection: { first: { $divide: [1, '$divisor'] } } });
        await register('sameFilter', { filter: { n: 1 } });
        await start();

        await source.insertMany([{ _id: 'bad', n: 1, divisor: 0 }]);
        await waitForRun('sameFilter bad');
        await waitUntil(() => errors.length > 0, { message: 'the failure was reported' });
        expect(errors).toEqual([expect.stringContaining("'failing' (can't $divide by zero)")]);

        await source.updateOne({ _id: 'bad' }, { $set: { divisor: 2 } });
        await waitForRun('failing bad');
    });

    it('completes the startup scan of the other tasks, and repeats its own until it succeeds', async () => {
        await source.insertMany([
            { _id: 'bad', n: 1 },
            { _id: 'good', ...GOOD, n: 1 },
        ]);
        await register('failing', { filter: NEEDS_TAGS });
        await register('sameFilter', { filter: { n: 1 } });
        await instance.mongodash.startReactiveTasks();

        await waitForRun('sameFilter bad', 'sameFilter good');
        await waitUntil(() => infos.filter((message) => message === 'Reconciliation started.').length > 2, {
            timeoutMs: 20000,
            message: 'the scan is repeated',
        });
        expect(infos).not.toContain('Reconciliation complete.');
        expect((await readState()).reconciliation).toEqual({ sameFilter: true });
        expect(errors).toEqual([expect.stringContaining("'failing' ($in requires an array")]);

        await source.deleteOne({ _id: 'bad' });
        await waitForRun('failing good');
        await waitUntil(() => infos.includes('Reconciliation complete.'), { timeoutMs: 20000, message: 'the reconciliation is complete' });
        expect(errors).toHaveLength(1);
    });

    it('scans again when a document fails after a running scan has passed it', async () => {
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

        await source.insertMany([{ _id: 'good', ...GOOD }, { _id: 'bad' }]);
        await waitUntil(() => errors.length > 0, { timeoutMs: 20000, message: 'the failure was reported' });
        planning.restore();
        await source.deleteOne({ _id: 'bad' });
        letScanGoOn();
        await starting;

        await waitForRun('failing scanned', 'failing good');
        await waitUntil(async () => (await readState()).reconciliation?.failing, { message: 'the second scan is complete' });
        expect((await readState()).reconciliationState ?? {}).toEqual({});
    });

    describe('a condition next to the expression', () => {
        const GUARDED = [{ ...NEEDS_TAGS, tags: { $type: 'array' } }, { $and: [NEEDS_TAGS, { tags: { $type: 'array' } }] }];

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

            const tasks = instance.mongodash.getCollection('items_tasks');
            await waitUntil(() => tasks.findOne({ sourceDocId: 'changing', status: 'completed' }), { message: 'the run was skipped' });
            await instance.mongodash.stopReactiveTasks();
            await globals.updateOne({ _id: PLANNER_STATE_DOC_ID }, { $set: { lastCleanupAt: new Date(0) } });
            await instance.mongodash.startReactiveTasks();
            await waitUntil(async () => !(await tasks.findOne({ sourceDocId: 'changing' })), { timeoutMs: 20000, message: 'the cleanup removed the record' });

            expect(await tasks.distinct('sourceDocId')).toEqual(['new good', 'old good']);
            expect(errors).toEqual([]);
        });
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
        await waitUntil(async () => !(await readState()).reconciliation?.failing, { message: 'the task waits for a scan' });
        expect(errors).toEqual([expect.stringContaining("'failing' ($in requires an array")]);
        expect(watch.callCount).toBe(1);
    });

    it('does not keep the periodic cleanup from the other tasks', async () => {
        const cleanupPolicy = { deleteWhen: 'sourceDocumentDeletedOrNoLongerMatching', keepFor: 0 } as const;
        await register('failing', { filter: NEEDS_TAGS, cleanupPolicy });
        await register('other', { filter: { n: 1 }, cleanupPolicy });
        await source.insertOne({ _id: 'doc', ...GOOD, n: 1 });
        await start();
        await waitForRun('failing doc', 'other doc');
        await instance.mongodash.stopReactiveTasks();
        await source.replaceOne({ _id: 'doc' }, { n: 2 });
        await globals.updateOne(
            { _id: PLANNER_STATE_DOC_ID },
            { $set: { lastCleanupAt: new Date(0), 'streamState.startOperationTime': await getServerTime(), reconciliation: { failing: true, other: true } } },
        );

        await instance.mongodash.startReactiveTasks();

        const tasks = instance.mongodash.getCollection('items_tasks');
        await waitUntil(async () => !(await tasks.findOne({ task: 'other' })), { timeoutMs: 20000, message: 'the other record was removed' });
        await waitUntil(async () => (await readState()).lastCleanupAt.getTime() > 0, { message: 'the cleanup is complete' });
        expect(await tasks.distinct('task')).toEqual(['failing']);
        expect(errors).toEqual([expect.stringContaining("'failing' ($in requires an array")]);
    });
});
