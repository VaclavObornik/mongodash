import { readFileSync } from 'fs';
import { Collection, Document, ObjectId } from 'mongodb';
import { join } from 'path';
import * as sinon from 'sinon';
import { ReactiveTask } from '../../src';
import { createIntervalFunction } from '../../src/parseInterval';
import type { ReactiveTaskReconciler } from '../../src/reactiveTasks/ReactiveTaskReconciler';
import { PLANNER_STATE_DOC_ID } from '../../src/reactiveTasks/ReactiveTaskTypes';
import { getNewInstance, waitUntil } from '../testHelpers';

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const SOURCE = 'cleaned';

describe('Reactive tasks - periodic cleanup', () => {
    let instance: ReturnType<typeof getNewInstance>;
    let mongodash: typeof instance.mongodash;
    let source: Collection<any>;
    let records: Collection<any>;
    let globals: Collection<any>;
    let errors: Error[];
    let infos: Document[];

    beforeEach(async () => {
        errors = [];
        infos = [];
        instance = getNewInstance();
        mongodash = instance.mongodash;
        instance.setOnError((error) => errors.push(error));
        await instance.initInstance({ runCronTasks: false, onInfo: (info) => infos.push(info) });
        source = mongodash.getCollection(SOURCE);
        records = mongodash.getCollection(`${SOURCE}_tasks`);
        globals = mongodash.getCollection('_mongodash_globals');
        // The first cleanup is due.
        await writeState({ cleanupPlannedAt: new Date(0) });
    });
    afterEach(async () => {
        sinon.restore();
        await instance.cleanUpInstance();
    });

    const register = (task: string, definition: Partial<ReactiveTask<Document>> = {}) =>
        mongodash.reactiveTask({ task, collection: SOURCE, handler: async () => {}, ...definition });

    function createRecord(task: string, sourceDocId: unknown, ageMs = 2 * DAY, overrides: Document = {}): Document {
        const at = new Date(Date.now() - ageMs);
        const common = { task, sourceDocId, status: 'completed', attempts: 1, nextRunAt: null, dueAt: at, createdAt: at, updatedAt: at };
        return { _id: new ObjectId(), ...common, ...overrides };
    }

    /** A new one stands for another process that became the leader. */
    function createReconciler(interval: string | number = '24h', registry = mongodash._scheduler.getRegistry()): ReactiveTaskReconciler {
        const { ReactiveTaskReconciler: Reconciler } = require('../../src/reactiveTasks/ReactiveTaskReconciler');
        const options = { batchSize: 1000, batchIntervalMs: 10, minBatchIntervalMs: 10, getNextCleanupDate: createIntervalFunction(interval) };
        return new Reconciler(
            'instance',
            globals,
            registry,
            {},
            (info: Document) => infos.push(info),
            options,
            (update: Document) => globals.updateOne({ _id: PLANNER_STATE_DOC_ID }, update, { upsert: true }),
            (error: Error) => errors.push(error),
        );
    }

    const cleanUp = (reconciler = createReconciler(), shouldStop = () => false) => reconciler.performPeriodicCleanup(shouldStop);
    const readState = async () => (await globals.findOne({ _id: PLANNER_STATE_DOC_ID })) ?? {};
    const writeState = ($set: Document) => globals.updateOne({ _id: PLANNER_STATE_DOC_ID }, { $set }, { upsert: true });

    it('deletes the record of a deleted document when the time of the first cleanup has come', async () => {
        await register('task');
        await records.insertOne(createRecord('task', 'deleted'));
        await mongodash.startReactiveTasks();

        await waitUntil(async () => (await records.countDocuments()) === 0, { message: 'the record was deleted' });
        const { lastCleanupAt } = await waitUntil(async () => {
            const state = await readState();
            return state.lastCleanupAt && state;
        });
        expect(Date.now() - lastCleanupAt.getTime()).toBeLessThan(HOUR);
        expect(errors).toEqual([]);
    });

    describe('schedule', () => {
        beforeEach(async () => {
            await register('task');
            await records.insertOne(createRecord('task', 'deleted'));
        });

        it.each([
            ['is over', 2 * HOUR, 0],
            ['is not over', HOUR / 2, 1],
        ])('with an interval that %s', async (_, sinceLastCleanup, left) => {
            const lastCleanupAt = new Date(Date.now() - sinceLastCleanup);
            await writeState({ lastCleanupAt });

            await cleanUp(createReconciler('1h'));

            expect(await records.countDocuments()).toBe(left);
            expect((await readState()).lastCleanupAt.getTime() > lastCleanupAt.getTime()).toBe(left === 0);
        });

        it('gives the user one interval before the first cleanup, whatever is restarted meanwhile', async () => {
            const start = Date.now();
            const clock = sinon.useFakeTimers({ now: start, toFake: ['Date'] });
            await globals.deleteMany({});
            infos.length = 0;

            for (const hours of [0, 1, 23]) {
                clock.setSystemTime(start + hours * HOUR);
                await cleanUp();
                expect(await records.countDocuments()).toBe(1);
            }
            expect(infos).toEqual([
                {
                    code: mongodash.CODE_REACTIVE_TASK_CLEANUP_SCHEDULED,
                    message: expect.stringMatching(/^The first cleanup of reactive task records runs at .*\/reactive-tasks\/policy-cleanup\.$/),
                    nextRunDate: new Date(start + DAY),
                },
            ]);
            expect(infos[0].message).toContain(new Date(start + DAY).toISOString());

            clock.setSystemTime(start + DAY);
            await cleanUp();
            expect(await records.countDocuments()).toBe(0);

            await records.insertOne(createRecord('task', 'deleted'));
            await cleanUp();
            expect(await records.countDocuments()).toBe(1);
            clock.setSystemTime(start + 2 * DAY);
            await cleanUp();
            expect(await records.countDocuments()).toBe(0);
        });

        it('deletes nothing at the first start, also when it scans the documents', async () => {
            await globals.deleteMany({});
            await source.insertOne({ _id: 'existing' });

            await mongodash.startReactiveTasks();
            await waitUntil(async () => (await readState()).cleanupPlannedAt, { message: 'the first cleanup is planned' });
            await waitUntil(() => records.findOne({ sourceDocId: 'existing', status: 'completed' }), { message: 'the document was planned' });

            expect(await records.countDocuments({ sourceDocId: 'deleted' })).toBe(1);
        });

        it('respects an interval that was changed before the first cleanup', async () => {
            await writeState({ cleanupPlannedAt: new Date(Date.now() - 2 * HOUR) });

            await cleanUp(createReconciler('1d'));
            expect(await records.countDocuments()).toBe(1);
            await cleanUp(createReconciler('1h'));
            expect(await records.countDocuments()).toBe(0);
        });

        it('waits for the time of a cron expression, also for the first cleanup', async () => {
            const clock = sinon.useFakeTimers({ now: new Date(2031, 0, 1, 10), toFake: ['Date'] });
            await globals.deleteMany({});
            const reconciler = createReconciler('CRON 0 3 * * *');

            await cleanUp(reconciler);
            clock.setSystemTime(new Date(2031, 0, 2, 2, 59));
            await cleanUp(reconciler);
            expect(await records.countDocuments()).toBe(1);

            clock.setSystemTime(new Date(2031, 0, 2, 3, 0, 5));
            await cleanUp(reconciler);
            expect(await records.countDocuments()).toBe(0);

            await records.insertOne(createRecord('task', 'deleted'));
            clock.setSystemTime(new Date(2031, 0, 2, 4));
            await cleanUp(reconciler);
            expect(await records.countDocuments()).toBe(1);
        });
    });

    describe('selection of the records', () => {
        const documents = [
            { _id: 'matching', active: true },
            { _id: 'notMatching', active: false },
        ];
        const statuses = ['pending', 'processing', 'processing_dirty', 'completed', 'failed'];
        const getRecordIds = (task: string) => records.distinct('sourceDocId', { task }).then((ids) => ids.sort());

        async function seed(task: string) {
            await source.insertMany(documents);
            await records.insertMany([
                createRecord(task, 'matching'),
                createRecord(task, 'notMatching'),
                ...statuses.map((status) => createRecord(task, `deleted-${status}`, 2 * DAY, { status, nextRunAt: new Date(Date.now() - HOUR) })),
                createRecord(task, 'deleted-running', 2 * DAY, { status: 'processing', nextRunAt: new Date(Date.now() + HOUR) }),
                createRecord(task, 'deleted-changedRecently', HOUR),
                createRecord(task, 'deleted-finishedRecently', 2 * DAY, { lastFinalizedAt: new Date(Date.now() - HOUR) }),
            ]);
        }
        const alwaysKept = ['deleted-running', 'deleted-changedRecently', 'deleted-finishedRecently'];

        it.each([
            ['sourceDocumentDeleted', undefined, [...alwaysKept, 'matching', 'notMatching']],
            ['sourceDocumentDeletedOrNoLongerMatching', { deleteWhen: 'sourceDocumentDeletedOrNoLongerMatching' }, [...alwaysKept, 'matching']],
            ['never', { deleteWhen: 'never' }, [...alwaysKept, ...statuses.map((status) => `deleted-${status}`), 'matching', 'notMatching']],
        ] as const)('keeps the right records with "%s"', async (_, cleanupPolicy, kept) => {
            await register('task', { filter: { active: true }, cleanupPolicy });
            await register('other', { cleanupPolicy: { deleteWhen: 'never' } });
            await seed('task');
            await records.insertOne(createRecord('other', 'deleted-pending'));

            await cleanUp();

            expect(await getRecordIds('task')).toEqual([...kept].sort());
            expect(await getRecordIds('other')).toEqual(['deleted-pending']);
            expect(errors).toEqual([]);
        });

        describe('counted by the query in the documentation', () => {
            const documentation = readFileSync(join(__dirname, '../../docs/reactive-tasks/policy-cleanup.md'), 'utf8');
            const query = documentation.split('```').find((part) => part.startsWith('javascript') && part.includes("$count: 'records'"))!;

            async function countRecords(task: string, filter: Document): Promise<number> {
                const body = [
                    ['javascript', ''],
                    ['db.getCollection', 'return db.getCollection'],
                    ["'orders_tasks'", 'tasksCollection'],
                    ["'my-task'", 'task'],
                    ["'orders'", 'collection'],
                    ['{ $match: {} }', '{ $match: filter }'],
                ].reduce((text, [from, to]) => {
                    expect(text).toContain(from);
                    return text.replace(from, to);
                }, query);
                const run = new Function('db', 'tasksCollection', 'task', 'collection', 'filter', body);
                const [result] = await run({ getCollection: () => records }, `${SOURCE}_tasks`, task, SOURCE, filter).toArray();
                return result?.records ?? 0;
            }

            async function expectDeletesWhatIsCounted(filters: Record<string, Document>, deleteWhen: 'sourceDocumentDeleted' | undefined) {
                const expected: Record<string, number> = {};
                for (const [task, filter] of Object.entries(filters)) {
                    expected[task] = await countRecords(task, deleteWhen ? {} : filter);
                }

                await cleanUp();

                const deleted = infos.filter(({ code }) => code === mongodash.CODE_REACTIVE_TASK_CLEANUP);
                expect(Object.fromEntries(deleted.map(({ message, meta }) => [message.match(/'(.*)'/)[1], meta.count]))).toEqual(expected);
                expect(errors).toEqual([]);
                return expected;
            }

            it('for the default policy', async () => {
                await register('byDeletion', { filter: { active: true } });
                await seed('byDeletion');

                expect(await expectDeletesWhatIsCounted({ byDeletion: { active: true } }, 'sourceDocumentDeleted')).toEqual({ byDeletion: 5 });
            });

            it('for a policy with the filter of the task', async () => {
                const filters: Record<string, Document> = {
                    'a value': { status: 'paid' },
                    'an array': { tags: 'a' },
                    'a path through an array': { 'items.sku': 'x' },
                    'a range and other types': { total: { $gte: 5 } },
                    'a missing field': { note: { $exists: false } },
                    null: { note: null },
                    $elemMatch: { items: { $elemMatch: { sku: 'x', count: { $gt: 1 } } } },
                    'an expression': { $expr: { $gt: ['$total', '$paid'] } },
                    'a query next to an expression': { total: { $type: 'number' }, $expr: { $gt: ['$total', 5] } },
                };
                await source.insertMany([
                    { _id: 'paid', status: 'paid', total: 5, paid: 1, note: null },
                    { _id: 'array', status: ['new', 'paid'], tags: ['a', 'b'], items: [{ sku: 'x', count: 1 }, { sku: 'y' }], total: [1, 9], note: 'n' },
                    { _id: 'match', tags: 'a', items: [{ sku: 'x', count: 2 }], total: '7', paid: '1' },
                    { _id: 'empty' },
                ]);
                for (const [task, filter] of Object.entries(filters)) {
                    await register(task, { filter, cleanupPolicy: { deleteWhen: 'sourceDocumentDeletedOrNoLongerMatching' } });
                    await records.insertMany(['paid', 'array', 'match', 'empty', 'deleted'].map((id) => createRecord(task, id)));
                }

                const counts = await expectDeletesWhatIsCounted(filters, undefined);

                expect(counts).toEqual({
                    'a value': 3,
                    'an array': 3,
                    'a path through an array': 3,
                    'a range and other types': 3,
                    'a missing field': 3,
                    null: 2,
                    $elemMatch: 4,
                    'an expression': 2,
                    'a query next to an expression': 4,
                });
            });
        });

        it.each(['processing', 'processing_dirty'])('keeps the record of a task that runs now (%s), until its lock expires', async (status) => {
            await register('task');
            await records.insertOne(createRecord('task', 'deleted', 2 * DAY, { status, nextRunAt: new Date(Date.now() + HOUR) }));

            await cleanUp();
            expect(await records.countDocuments()).toBe(1);

            await records.updateOne({}, { $set: { nextRunAt: new Date(Date.now() - 1) } });
            await globals.updateOne({ _id: PLANNER_STATE_DOC_ID }, { $unset: { lastCleanupAt: '' } });
            await cleanUp();
            expect(await records.countDocuments()).toBe(0);
        });

        it.each([
            ['the record is cleared', 'updateMany'],
            ['the second check', 'aggregate'],
            ['the deletion', 'deleteMany'],
        ] as const)('keeps the record of a document that comes back unchanged just before %s', async (_, method) => {
            const document = { _id: 'returned' as any, value: 1 };
            await register('task', { debounce: 0 });
            mongodash._scheduler.updateInternalOptions({ minBatchIntervalMs: 10, batchIntervalMs: 20 });
            await mongodash.startReactiveTasks();
            await records.insertOne(createRecord('task', 'returned', 2 * DAY, { lastObservedValues: document }));
            await globals.updateOne({ _id: PLANNER_STATE_DOC_ID }, { $unset: { lastCleanupAt: '' } });

            async function comeBack() {
                await source.insertMany([document, { _id: 'later' as any }]);
                await waitUntil(() => records.findOne({ sourceDocId: 'later' }), { message: 'both documents were planned' });
            }
            let isBack = false;
            const comeBackOnce = async () => {
                if (isBack) return;
                isBack = true;
                await comeBack();
            };
            if (method === 'aggregate') {
                let checks = 0;
                const aggregate = source.aggregate.bind(source);
                sinon.stub(source, 'aggregate').callsFake(((pipeline: Document[], options: Document) => {
                    const isCheck = !pipeline.some((stage) => stage.$merge) && JSON.stringify(pipeline).includes('returned');
                    if (!isCheck || ++checks !== 2) return aggregate(pipeline, options);
                    return { toArray: () => comeBackOnce().then(() => aggregate(pipeline, options).toArray()) };
                }) as any);
            } else {
                const original = (records[method] as any).bind(records);
                sinon.stub(records, method).callsFake((async (...args: unknown[]) => {
                    await comeBackOnce();
                    return original(...args);
                }) as any);
            }

            await cleanUp();

            expect(isBack).toBe(true);
            expect(await records.countDocuments({ sourceDocId: 'returned' })).toBe(1);
            expect(errors).toEqual([]);
        });

        it('keeps a record that was planned again after it was selected', async () => {
            await register('task');
            await records.insertOne(createRecord('task', 'deleted'));
            const deleteMany = records.deleteMany.bind(records);
            sinon.stub(records, 'deleteMany').callsFake((async (filter: any) => {
                await records.updateOne({}, { $set: { updatedAt: new Date(), status: 'pending' } });
                return deleteMany(filter);
            }) as any);

            await cleanUp();

            expect(await records.countDocuments({ status: 'pending' })).toBe(1);
        });
    });

    describe('large collections', () => {
        const PAGE = 1000;

        /** Every step takes longer than a round may last. */
        function makeStepsSlow() {
            let uptimeS = 0;
            sinon.stub(process, 'uptime').callsFake(() => uptimeS);
            const { repository } = mongodash._scheduler.getRegistry().getEntry(SOURCE);
            const step = repository.cleanUpNextRecords.bind(repository);
            return sinon.stub(repository, 'cleanUpNextRecords').callsFake(async (...args) => {
                const result = await step(...args);
                uptimeS += 5;
                return result;
            });
        }

        it('works in short rounds, and another leader continues where the last one ended', async () => {
            await register('task');
            await source.insertMany(Array.from({ length: PAGE / 2 }, (_, i) => ({ _id: `kept${i}` })));
            const all = Array.from({ length: 2.5 * PAGE }, (_, i) => createRecord('task', i % 5 === 0 ? `kept${i / 5}` : `deleted${i}`));
            await records.insertMany(all);
            const steps = makeStepsSlow();

            await cleanUp();
            const { cleanupProgress } = await readState();
            expect(cleanupProgress.tasksCollection).toBe(`${SOURCE}_tasks`);
            expect(String(cleanupProgress.lastId)).toBe(String(all[PAGE - 1]._id));
            expect((await readState()).lastCleanupAt).toBeUndefined();
            expect(await records.countDocuments()).toBe(1.7 * PAGE);

            await cleanUp();
            await cleanUp();

            expect(steps.args.map(([, afterId]) => String(afterId))).toEqual(['null', String(all[PAGE - 1]._id), String(all[2 * PAGE - 1]._id)]);
            expect(await records.countDocuments()).toBe(PAGE / 2);
            const state = await readState();
            expect(state.lastCleanupAt).toEqual(expect.any(Date));
            expect(state.cleanupProgress).toBeUndefined();
        });

        it('needs no more queries per task when many tasks share the collection', async () => {
            const tasks = Array.from({ length: 10 }, (_, i) => `task${i}`);
            for (const task of tasks) await register(task);
            await records.insertMany(Array.from({ length: 3 * PAGE }, (_, i) => createRecord(tasks[i % tasks.length], `deleted${i}`)));
            const deleteMany = sinon.spy(records, 'deleteMany');

            await cleanUp();

            expect(await records.countDocuments()).toBe(0);
            expect(deleteMany.callCount).toBe(tasks.length);
        });

        it('deletes nothing more after a stop, and leaves the place to the next leader', async () => {
            await register('task');
            await records.insertMany(Array.from({ length: 1.5 * PAGE }, (_, i) => createRecord('task', `deleted${i}`)));
            let isStopped = false;
            const deleteMany = records.deleteMany.bind(records);
            sinon.stub(records, 'deleteMany').callsFake((async (...args: Parameters<typeof deleteMany>) => {
                isStopped = true;
                return deleteMany(...args);
            }) as any);

            await cleanUp(createReconciler(), () => isStopped);
            expect(await records.countDocuments()).toBe(PAGE / 2);
            expect(await readState()).not.toHaveProperty('lastCleanupAt');

            isStopped = false;
            await cleanUp();
            expect(await records.countDocuments()).toBe(0);
        });

        it('deletes nothing when a stop was requested before the first step', async () => {
            await register('task');
            await records.insertOne(createRecord('task', 'deleted'));

            await cleanUp(createReconciler(), () => true);

            expect(await records.countDocuments()).toBe(1);
        });

        it('goes through ids of different types', async () => {
            await register('task');
            await records.insertMany(Array.from({ length: PAGE }, (_, i) => createRecord('unregistered', i, 0, { _id: `legacy${i}` })));
            await records.insertOne(createRecord('task', 'deleted'));

            await cleanUp();

            expect(await records.countDocuments({ task: 'task' })).toBe(0);
        });

        it('leaves no collection out when the next leader has registered them in another order', async () => {
            await register('task');
            await register('task of another collection', { collection: 'other' });
            await records.insertMany(Array.from({ length: 1.5 * PAGE }, (_, i) => createRecord('task', `deleted${i}`)));
            const otherRecords = mongodash.getCollection('other_tasks');
            await otherRecords.insertOne(createRecord('task of another collection', 'deleted'));
            const registry = mongodash._scheduler.getRegistry();
            const nextRegistry = Object.assign(Object.create(registry), { getAllEntries: () => registry.getAllEntries().reverse() });
            makeStepsSlow();

            await cleanUp();
            expect((await readState()).cleanupProgress.tasksCollection).toBe(`${SOURCE}_tasks`);
            const nextLeader = createReconciler('24h', nextRegistry);
            for (let round = 0; round < 3; round++) await cleanUp(nextLeader);

            expect((await readState()).lastCleanupAt).toEqual(expect.any(Date));
            expect(await records.countDocuments()).toBe(0);
            expect(await otherRecords.countDocuments()).toBe(0);
        });

        it('starts from the beginning when the collection of the saved position is not registered any more', async () => {
            await register('task');
            await records.insertOne(createRecord('task', 'deleted'));
            await writeState({ cleanupProgress: { tasksCollection: 'removed_tasks', lastId: new ObjectId('ffffffffffffffffffffffff') } });

            await cleanUp();

            expect(await records.countDocuments()).toBe(0);
        });
    });

    it('reports a failure and tries again after five minutes', async () => {
        await register('task');
        await records.insertOne(createRecord('task', 'deleted'));
        const uptime = sinon.stub(process, 'uptime').returns(0);
        const find = sinon.stub(records, 'find').throws(new Error('no primary'));
        const reconciler = createReconciler();

        await cleanUp(reconciler);
        await cleanUp(reconciler);
        expect(errors.map((error) => error.message)).toEqual(['no primary']);

        find.restore();
        uptime.returns(5 * 60);
        await cleanUp(reconciler);
        expect(await records.countDocuments()).toBe(0);
        expect(errors).toHaveLength(1);
    });

    it('does nothing while another process holds the cleanup lock', async () => {
        await register('task');
        await records.insertOne(createRecord('task', 'deleted'));

        await mongodash.withLock('_mongodash_planner_meta:cleanup', () => cleanUp());

        expect(await records.countDocuments()).toBe(1);
        expect(errors).toEqual([]);
    });
});
