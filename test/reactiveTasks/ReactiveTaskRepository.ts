import { noop, range } from 'lodash';
import { ClientSession, Collection, Document, MongoError, MongoNetworkError, ObjectId, Timestamp } from 'mongodb';
import { createSandbox } from 'sinon';
import { MAX_REFUSED_DOCUMENTS } from '../../src/reactiveTasks/idBatches';
import { calculateObjectSize } from '../../src/mongoCompatibility';
import { ReactiveTaskRepository } from '../../src/reactiveTasks/ReactiveTaskRepository';
import { ReactiveTaskRetryStrategy } from '../../src/reactiveTasks/ReactiveTaskRetryStrategy';
import { ReactiveTaskInternal, ReactiveTaskRecord } from '../../src/reactiveTasks/ReactiveTaskTypes';
import { toYieldedTime } from '../../src/reactiveTasks/yieldedTime';
import { getNewInstance, waitUntil } from '../testHelpers';

describe('ReactiveTaskRepository', () => {
    let instance: ReturnType<typeof getNewInstance>;
    let repository: ReactiveTaskRepository<any>;
    let tasksCollection: Collection<ReactiveTaskRecord<any>>;
    let sourceCollection: Collection<Document>;

    beforeEach(async () => {
        instance = getNewInstance();
        await instance.initInstance({
            onInfo: noop,
        });
        tasksCollection = instance.mongodash.getCollection('repository_tasks');
        sourceCollection = instance.mongodash.getCollection('repository_source');
        repository = new ReactiveTaskRepository(tasksCollection, noop, noop);
        await repository.initPromise;
    }, 10000);

    afterEach(async () => {
        await instance.cleanUpInstance();
    });

    const sandbox = createSandbox();
    beforeEach(() => sandbox.stub(console, 'error'));
    afterEach(() => sandbox.verifyAndRestore());

    function createTaskDef(overrides: Partial<ReactiveTaskInternal<Document>> = {}): ReactiveTaskInternal<Document> {
        return {
            task: 'test-task',
            sourceCollection: sourceCollection,
            tasksCollection: tasksCollection,
            initPromise: Promise.resolve(),
            debounce: 100,
            debounceMs: 100,
            retryStrategy: new ReactiveTaskRetryStrategy({ type: 'fixed', interval: '1s' }),
            executionHistoryLimit: 5,
            storedConfig: { filter: '', watchProjection: '{}' },
            triggerSignature: 'signature',
            handler: async () => {
                // noop
            },
            cleanupPolicyParsed: {
                deleteWhen: 'sourceDocumentDeleted',
                keepForMs: 86400000, // 24h
            },
            repository: repository,
            ...overrides,
        };
    }

    it('keeps the record of a document that was planned again during the cleanup', async () => {
        const old = new Date(0);
        await tasksCollection.insertMany(['gone', 'back'].map((sourceDocId) => ({ task: 'test-task', sourceDocId, createdAt: old, updatedAt: old }) as any));
        const aggregate = sourceCollection.aggregate.bind(sourceCollection);
        sandbox.stub(sourceCollection, 'aggregate').callsFake((...args: any[]) => {
            const cursor = (aggregate as any)(...args);
            const plan = () => tasksCollection.updateOne({ sourceDocId: 'back' }, { $set: { updatedAt: new Date() } });
            return { toArray: async () => cursor.toArray().finally(plan) } as any;
        });

        const policy = { deleteWhen: 'sourceDocumentDeleted', keepForMs: 1000 } as const;
        await repository.deleteOrphanedTasks('test-task', sourceCollection, undefined, policy, () => false, ['gone', 'back', 'unknown']);

        expect(await tasksCollection.distinct('sourceDocId')).toEqual(['back']);
    });

    it('deletes no record of a page with more documents than MongoDB may refuse, not even that of a deleted one', async () => {
        const refusedIds = Array.from({ length: MAX_REFUSED_DOCUMENTS + 1 }, (_, index) => `refused ${index}`);
        const ids = [...refusedIds, 'deleted'];
        const old = new Date(0);
        await sourceCollection.insertMany(refusedIds.map((_id) => ({ _id, tags: 'not a list' }) as any));
        await tasksCollection.insertMany(ids.map((sourceDocId) => ({ task: 'test-task', sourceDocId, createdAt: old, updatedAt: old }) as any));

        const hasTags = { $expr: { $gt: [{ $size: '$tags' }, 0] } };
        const policy = { deleteWhen: 'sourceDocumentDeletedOrNoLongerMatching', keepForMs: 1000 } as const;
        await repository.deleteOrphanedTasks('test-task', sourceCollection, hasTags, policy, () => false, ids);

        expect(await tasksCollection.countDocuments()).toBe(ids.length);
    });

    it('keeps the record of a document that is planned just before the deletion, also when the clock of this process is ahead', async () => {
        await tasksCollection.insertOne({ task: 'test-task', sourceDocId: 'back', createdAt: new Date(0), updatedAt: new Date(0) } as any);
        const deleteMany = tasksCollection.deleteMany.bind(tasksCollection);
        const plannedAt = new Date();
        sandbox.stub(tasksCollection, 'deleteMany').callsFake((async (...args: Parameters<typeof deleteMany>) => {
            await tasksCollection.updateOne({}, { $set: { updatedAt: plannedAt, lastObservedValues: { value: 1 } } });
            return deleteMany(...args);
        }) as any);
        sandbox.useFakeTimers({ now: plannedAt.getTime() + 60 * 60 * 1000, toFake: ['Date'] });

        const policy = { deleteWhen: 'sourceDocumentDeleted', keepForMs: 1000 } as const;
        await repository.deleteOrphanedTasks('test-task', sourceCollection, undefined, policy, () => false, ['back']);

        expect((tasksCollection.deleteMany as any).callCount).toBe(1);
        expect(await tasksCollection.countDocuments()).toBe(1);
    });

    describe('forgetPlanningsAfter', () => {
        const time = new Timestamp({ t: 1000, i: 1 });
        const later = new Timestamp({ t: 1000, i: 2 });

        beforeEach(async () => {
            const plannings = [later, ...Array(4999).fill(time), later];
            await tasksCollection.insertMany(plannings.map((planning, sourceDocId) => ({ task: 'test-task', sourceDocId, planning }) as any));
        });

        const getIdsWithoutPlanning = async () =>
            (await tasksCollection.find({ planning: { $exists: false } }).toArray()).map(({ sourceDocId }) => sourceDocId);

        it('changes a large collection with commands that do not grow with it', async () => {
            const find = sandbox.spy(tasksCollection, 'find');
            const updateMany = sandbox.spy(tasksCollection, 'updateMany');

            await repository.forgetPlanningsAfter(time, () => false);

            expect(find.args.map(([, options]) => options!.limit)).toEqual([5000, 5000]);
            expect(updateMany.args.map(([filter]) => filter)).toEqual([{}, {}].map(() => ({ _id: { $in: [expect.anything()] } })));
            expect(await getIdsWithoutPlanning()).toEqual([0, 5000]);
        });

        it('ends after the current step when the planner is stopped', async () => {
            await repository.forgetPlanningsAfter(time, () => true);

            expect(await getIdsWithoutPlanning()).toEqual([0]);
        });
    });

    describe('findAndLockNextTask', () => {
        it('finds the next task by the index, however many others are finished or wait', async () => {
            const createTasks = (count: number, status: string, nextRunAt: Date | null) =>
                Array.from({ length: count }, () => ({ task: 'test-task', sourceDocId: new ObjectId(), status, nextRunAt }) as any);
            await tasksCollection.insertMany([
                ...createTasks(1000, 'completed', null),
                ...createTasks(100, 'pending', new Date(Date.now() + 100_000)),
                ...createTasks(100, 'pending', new Date(Date.now() - 1000)),
            ]);
            const findOneAndUpdate = sandbox.spy(tasksCollection, 'findOneAndUpdate');
            await repository.findAndLockNextTask([createTaskDef()], { visibilityTimeoutMs: 5000 });
            const [filter, , { sort }] = findOneAndUpdate.firstCall.args as any;

            const { executionStats } = await tasksCollection.find(filter, { sort, limit: 1 }).explain('executionStats');

            expect(executionStats).toMatchObject({ nReturned: 1, totalKeysExamined: 1, totalDocsExamined: 1 });
        });

        it('should lock tasks exclusively among concurrent workers', async () => {
            const taskDef = createTaskDef();
            const docs = Array.from({ length: 10 }, () => ({ _id: new ObjectId() }));

            // Create 10 tasks directly
            const tasks = docs.map((doc) => ({
                _id: new ObjectId(),
                task: taskDef.task,
                sourceDocId: doc._id,
                status: 'pending',
                attempts: 0,
                nextRunAt: new Date(),
                dueAt: new Date(),
                createdAt: new Date(),
                updatedAt: new Date(),
                lastObservedValues: null,
                lastError: null,
            }));
            await tasksCollection.insertMany(tasks as any);

            // Verify created
            expect(await tasksCollection.countDocuments()).toBe(10);

            // Simulate 5 concurrent workers trying to lock tasks
            const workers = Array.from({ length: 5 }, () => repository.findAndLockNextTask([taskDef], { visibilityTimeoutMs: 5000 }));

            const lockedTasks = await Promise.all(workers);
            const validTasks = lockedTasks.filter((t: unknown) => t !== null);

            // Should have locked 5 distinct tasks
            expect(validTasks).toHaveLength(5);
            const ids = validTasks.map((t: any) => t._id.toString());
            const uniqueIds = new Set(ids);
            expect(uniqueIds.size).toBe(5);

            // Verify DB state
            const processingCount = await tasksCollection.countDocuments({ status: 'processing' });
            expect(processingCount).toBe(5);
        });
    });

    it('removes the records of more deleted documents than the ids of fit into one command', async () => {
        const ids = Array.from({ length: 4000 }, (_, i) => `${i}`.padEnd(5000, 'x'));
        const old = new Date(0);
        await tasksCollection.insertMany(
            ids.map((sourceDocId) => ({ sourceDocId, task: 'test-task', status: 'completed', updatedAt: old, lastFinalizedAt: old }) as any),
        );

        const policy = { deleteWhen: 'sourceDocumentDeleted', keepForMs: 0 } as const;
        await repository.deleteOrphanedTasks('test-task', sourceCollection, undefined, policy, () => false, ids);

        expect(await tasksCollection.countDocuments()).toBe(0);
    });

    describe('a lost run whose record is held by a transaction', () => {
        const PAST = new Date('2020-01-01');
        const claim = (visibilityTimeoutMs = 60_000) => repository.findAndLockNextTask([createTaskDef()], { visibilityTimeoutMs });
        let session: ClientSession;

        beforeEach(async () => {
            await tasksCollection.insertMany([
                { sourceDocId: 'held', task: 'test-task', status: 'processing', attempts: 1, nextRunAt: PAST },
                { sourceDocId: 'waiting', task: 'test-task', status: 'pending', attempts: 0, nextRunAt: new Date() },
            ] as any[]);
            session = instance.mongodash.getMongoClient().startSession();
            session.startTransaction();
            await tasksCollection.updateOne({ sourceDocId: 'held' }, { $set: { status: 'completed' } }, { session });
        });
        afterEach(() => session.endSession());

        it('lets only one claim wait', async () => {
            const claimOfLostRun = claim();
            expect(await claim()).toMatchObject({ sourceDocId: 'waiting' });
            expect(await claim()).toBeNull();
            await session.abortTransaction();

            expect(await claimOfLostRun).toMatchObject({ sourceDocId: 'held', attempts: 2 });
            await tasksCollection.updateOne({ sourceDocId: 'held' }, { $set: { nextRunAt: PAST } });
            expect(await claim()).toMatchObject({ sourceDocId: 'held', attempts: 3 });
        });

        it('is left out for a while when a claim has waited for it in vain', async () => {
            expect(await claim(1000)).toBeNull();
            expect(await claim()).toMatchObject({ sourceDocId: 'waiting' });
            await session.abortTransaction();

            expect(await waitUntil(claim)).toMatchObject({ sourceDocId: 'held', attempts: 2 });
        });
    });

    describe('a record that is almost too large', () => {
        const insertFull = async (fields: Document, freeBytes: number) => {
            const createRecord = (text: string) => ({ _id: new ObjectId(), sourceDocId: 'large', task: 'test-task', lastObservedValues: { text }, ...fields });
            const textBytes = 16 * 1024 * 1024 - freeBytes - calculateObjectSize(createRecord(''));
            await tasksCollection.insertOne(createRecord('x'.repeat(textBytes)) as any);
        };

        it('can be claimed, and does not stop the tasks behind it', async () => {
            const errors: Error[] = [];
            repository = new ReactiveTaskRepository(tasksCollection, noop, (error) => errors.push(error));
            await insertFull({ status: 'pending', attempts: 0, nextRunAt: new Date(0) }, 20);
            await tasksCollection.insertOne({ sourceDocId: 'small', task: 'test-task', status: 'pending', attempts: 0, nextRunAt: new Date(1) } as any);
            const claim = () => repository.findAndLockNextTask([createTaskDef()], { visibilityTimeoutMs: 60_000 });

            const claimed = await claim();

            expect(claimed).toMatchObject({ sourceDocId: 'large', attempts: 1, lastObservedValues: null, executionHistory: [] });
            expect(await tasksCollection.findOne({ sourceDocId: 'large' })).toMatchObject({ status: 'processing', startedAt: claimed!.startedAt });
            expect(await claim()).toMatchObject({ sourceDocId: 'small' });
            expect(errors).toEqual([]);
        });

        it('does not cost the next record its values when somebody else has claimed the large one', async () => {
            const small = { sourceDocId: 'small', task: 'test-task', status: 'pending', attempts: 0, nextRunAt: new Date(1), lastObservedValues: { n: 1 } };
            await tasksCollection.insertOne({ ...small } as any);
            sandbox
                .stub(tasksCollection, 'findOneAndUpdate')
                .callThrough()
                .onFirstCall()
                .rejects(Object.assign(new MongoError('too large'), { code: 10334 }));

            expect(await repository.findAndLockNextTask([createTaskDef()], { visibilityTimeoutMs: 60_000 })).toBeNull();

            expect(await tasksCollection.findOne()).toMatchObject(small);
        });

        it('is not the reason when the validator of the collection refuses a claim', async () => {
            const errors: Error[] = [];
            repository = new ReactiveTaskRepository(tasksCollection, noop, (error) => errors.push(error));
            await tasksCollection.insertOne({ sourceDocId: 'doc', task: 'test-task', status: 'pending', nextRunAt: new Date(0) } as any);
            const validator = { status: { $ne: 'processing' } };
            await instance.mongodash.getMongoClient().db().command({ collMod: tasksCollection.collectionName, validator });

            expect(await repository.findAndLockNextTask([createTaskDef()], { visibilityTimeoutMs: 60_000 })).toBeNull();

            expect(errors).toMatchObject([{ code: 121 }]);
        });

        it('has room for the outcome', async () => {
            const startedAt = new Date();
            await insertFull({ status: 'processing', attempts: 1, startedAt }, 20);
            const record = (await tasksCollection.findOne({}, { projection: { lastObservedValues: 0 } }))!;

            expect(await repository.finalizeTask(record, createTaskDef().retryStrategy)).toBe('completed');

            expect(await tasksCollection.findOne()).toMatchObject({ status: 'completed', lastObservedValues: null });
        });

        it('has room for the reset for a new handler version', async () => {
            await insertFull({ status: 'completed', nextRunAt: null }, 20);

            await repository.resetTasksForUpgrade({ task: 'test-task', mode: 'all', version: 2 }, null);

            expect(await tasksCollection.findOne()).toMatchObject({ status: 'pending', handlerUpgrade: { version: 2 }, lastObservedValues: null });
        });
    });

    describe('resetTasksForUpgrade', () => {
        const FIRST_RUN = new Date(1000);
        const LAST_RUN = new Date(2000);

        async function reset(mode: 'all' | 'failed', version = 2): Promise<number> {
            let steps = 0;
            let lastId = null;
            do {
                lastId = await repository.resetTasksForUpgrade({ task: 'test-task', mode, version }, lastId);
                steps++;
            } while (lastId !== null);
            return steps;
        }

        const LATER = new Date(Date.now() + 60_000);
        const RESET = { version: 2, resetAt: expect.any(Date) };

        it.each<[string, 'all' | 'failed', Document, Document]>([
            ['runs a completed task again', 'all', { status: 'completed', attempts: 3 }, { status: 'pending', attempts: 0 }],
            ['runs a failed task again', 'failed', { status: 'failed', attempts: 3 }, { status: 'pending', attempts: 0 }],
            ['runs a running task once more', 'all', { status: 'processing', nextRunAt: LATER }, { status: 'processing_dirty', nextRunAt: LATER }],
            [
                'repeats what an old handler has run after the reset',
                'all',
                { status: 'completed', lastFinalizedAt: LAST_RUN, handlerUpgrade: { version: 2 } },
                { status: 'pending' },
            ],
            [
                'repeats what an old handler has run after the new one',
                'all',
                { status: 'completed', lastFinalizedAt: LAST_RUN, handlerUpgrade: { version: 2, ranAt: FIRST_RUN } },
                { status: 'pending' },
            ],
            [
                'repeats what somebody runs at the moment, also after the new handler',
                'all',
                { status: 'processing', lastFinalizedAt: LAST_RUN, handlerUpgrade: { version: 2, ranAt: LAST_RUN } },
                { status: 'processing_dirty' },
            ],
            [
                'repeats what ran with the previous version',
                'all',
                { status: 'completed', lastFinalizedAt: LAST_RUN, handlerUpgrade: { version: 1, ranAt: LAST_RUN } },
                { status: 'pending' },
            ],
            ['only marks a task that waits for its retry', 'all', { status: 'pending', attempts: 3, nextRunAt: LATER }, { attempts: 3, nextRunAt: LATER }],
            ['only marks a running task that can still succeed', 'failed', { status: 'processing', attempts: 1 }, { status: 'processing', attempts: 1 }],
        ])('%s', async (_, mode, before, after) => {
            await tasksCollection.insertOne({ task: 'test-task', sourceDocId: 1, ...before } as any);
            await reset(mode);
            const record = (await tasksCollection.findOne())!;
            expect(record).toMatchObject(after);
            expect(record.handlerUpgrade).toEqual(RESET);
        });

        it.each<[string, 'all' | 'failed', Document]>([
            ['a completed task with reprocess_failed', 'failed', { status: 'completed' }],
            ['a task that the new handler has run', 'all', { status: 'completed', lastFinalizedAt: LAST_RUN, handlerUpgrade: { version: 2, ranAt: LAST_RUN } }],
            [
                'a task that has failed with the new handler',
                'failed',
                { status: 'failed', lastFinalizedAt: LAST_RUN, handlerUpgrade: { version: 3, ranAt: LAST_RUN } },
            ],
            ['a task of another name', 'all', { task: 'other', status: 'completed' }],
        ])('does not change %s', async (_, mode, fields) => {
            await tasksCollection.insertOne({ task: 'test-task', sourceDocId: 1, ...fields } as any);
            const before = await tasksCollection.findOne();
            await reset(mode);
            expect(await tasksCollection.findOne()).toEqual(before);
        });

        it('goes through the collection in bounded steps', async () => {
            const createIds = (count: number) => range(count).map((sourceDocId) => ({ task: 'test-task', sourceDocId, status: 'completed' }));
            await tasksCollection.insertMany([{ _id: 'text', task: 'test-task', sourceDocId: 'text', status: 'completed' }, ...createIds(2000)] as any);

            expect(await reset('all')).toBe(3);

            expect(await tasksCollection.countDocuments({ status: 'pending' })).toBe(2001);
        });

        const claim = async () => (await repository.findAndLockNextTask([createTaskDef()], { visibilityTimeoutMs: 60_000 }))!;
        const finalize = (record: ReactiveTaskRecord<any>, handlerVersion: number, { error, wasSkipped }: { error?: Error; wasSkipped?: boolean } = {}) => {
            const strategy = new ReactiveTaskRetryStrategy({ type: 'fixed', interval: '1s', maxAttempts: 1 });
            return repository.finalizeTask(record, strategy, error, undefined, undefined, { handlerVersion, wasSkipped });
        };

        it.each<[string, number, Parameters<typeof finalize>[2], boolean]>([
            ['the needed version', 2, {}, true],
            ['a newer version', 3, { error: new Error('failed') }, true],
            ['an older version', 1, {}, false],
            ['the needed version that found no matching document', 2, { wasSkipped: true }, false],
        ])('knows the end of a run with %s', async (_, handlerVersion, outcome, isNoted) => {
            await tasksCollection.insertOne({ task: 'test-task', sourceDocId: 1, status: 'completed' } as any);
            await reset('all');
            await finalize(await claim(), handlerVersion, outcome);

            const { lastFinalizedAt, handlerUpgrade } = (await tasksCollection.findOne())!;
            expect(handlerUpgrade).toEqual({ ...RESET, ...(isNoted && { ranAt: lastFinalizedAt }) });
        });

        it('does not count a run that has begun before a reset for a still newer handler', async () => {
            await tasksCollection.insertOne({ task: 'test-task', sourceDocId: 1, status: 'completed' } as any);
            await reset('all');
            const claimed = await claim();
            await reset('all', 3);
            await finalize(claimed, 2);

            expect((await tasksCollection.findOne())!).toMatchObject({ status: 'pending', handlerUpgrade: { version: 3 } });
            expect((await tasksCollection.findOne())!.handlerUpgrade).not.toHaveProperty('ranAt');
        });

        it('gives a task that fails for good after a reset during its run to the new handler, but only once', async () => {
            await tasksCollection.insertOne({ task: 'test-task', sourceDocId: 1, status: 'pending', nextRunAt: new Date(0) } as any);
            const error = new Error('failed');
            const claimed = await claim();
            await reset('failed');

            await finalize(claimed, 1, { error });
            expect(await tasksCollection.findOne()).toMatchObject({ status: 'pending', nextRunAt: expect.any(Date) });
            await finalize(await claim(), 2, { error });
            expect(await tasksCollection.findOne()).toMatchObject({ status: 'failed', nextRunAt: null });
        });
    });

    describe('a claim that is stored although it ends with an error', () => {
        const PAST = new Date('2020-01-01');
        const PENDING = { sourceDocId: 'doc', task: 'test-task', status: 'pending' as const, attempts: 2, nextRunAt: PAST, dueAt: PAST };
        const LOST_RUN = { ...PENDING, status: 'processing' as const, startedAt: new Date('2019-12-31') };
        const readRecord = () => tasksCollection.findOne({}, { projection: { _id: 0 } });
        const claim = (isStopped = false, visibilityTimeoutMs = 60_000) =>
            repository.findAndLockNextTask([createTaskDef()], { visibilityTimeoutMs, isStopped: () => isStopped });
        const loseReply = (afterClaim: () => Promise<unknown> = async () => undefined, error: Error = new MongoNetworkError('the reply is lost')) => {
            const findOneAndUpdate = tasksCollection.findOneAndUpdate.bind(tasksCollection) as any;
            return sandbox.stub(tasksCollection, 'findOneAndUpdate').callsFake((async (...args: any[]) => {
                await findOneAndUpdate(...args);
                await afterClaim();
                throw error;
            }) as any);
        };

        it.each([
            ['a waiting task', PENDING],
            ['a lost run', LOST_RUN],
            ['a lost run whose document has changed', { ...LOST_RUN, status: 'processing_dirty' as const }],
            ['a yielded task', { ...PENDING, nextRunAt: toYieldedTime(PAST), yieldedSince: PAST }],
        ])('leaves %s as it was', async (_, record) => {
            await tasksCollection.insertOne({ ...record } as any);
            loseReply();

            expect(await claim()).toBeNull();

            expect(await readRecord()).toEqual(record);
        });

        it.each([
            ['a waiting task', PENDING, { status: 'pending', nextRunAt: new Date(9000) }],
            ['a lost run', LOST_RUN, { status: 'processing_dirty', nextRunAt: PAST }],
        ])('leaves %s with the new version of its document', async (_, record, expected) => {
            await tasksCollection.insertOne({ ...record } as any);
            const newVersion = { status: 'processing_dirty' as const, attempts: 0, dueAt: new Date(9000), lastObservedValues: { n: 2 } };
            loseReply(() => tasksCollection.updateOne({}, { $set: newVersion }));

            await claim();

            expect(await readRecord()).toEqual({ ...record, ...newVersion, ...expected });
        });

        it('leaves the task alone that another worker has claimed in the meantime', async () => {
            await tasksCollection.insertOne({ ...PENDING } as any);
            const otherClaim = { startedAt: new Date(), nextRunAt: new Date(Date.now() + 90_000), attempts: 4 };
            loseReply(() => tasksCollection.updateOne({}, { $set: otherClaim }));

            await claim();

            expect(await readRecord()).toMatchObject({ ...otherClaim, status: 'processing' });
        });

        it.each([
            ['', false],
            [', also after a stop', true],
        ])('tries again when the first attempt to give the task back fails%s', async (_, isStopped) => {
            await tasksCollection.insertOne({ ...PENDING } as any);
            loseReply();
            sandbox.stub(tasksCollection, 'updateOne').callThrough().onFirstCall().rejects(new MongoNetworkError('no connection'));

            await claim(isStopped);

            expect(await readRecord()).toEqual(PENDING);
        });

        it('is given up after a stop when the lock is over', async () => {
            loseReply();
            const updateOne = sandbox.stub(tasksCollection, 'updateOne').rejects(new MongoNetworkError('no connection'));

            expect(await claim(true, 300)).toBeNull();

            expect(updateOne.callCount).toBeGreaterThan(1);
        });

        it('stays when its record cannot be read at all, so that the other tasks run', async () => {
            const errors: Error[] = [];
            repository = new ReactiveTaskRepository(tasksCollection, noop, (error) => errors.push(error));
            await tasksCollection.insertMany([{ ...PENDING }, { ...PENDING, sourceDocId: 'next', nextRunAt: new Date() }] as any[]);
            const unreadable = new TypeError('no form for this value');
            const firstClaim = loseReply(undefined, unreadable);
            sandbox.stub(tasksCollection, 'findOne').rejects(unreadable);

            expect(await claim()).toBeNull();
            firstClaim.restore();

            expect(await claim()).toMatchObject({ sourceDocId: 'next' });
            expect(errors).toEqual([unreadable]);
        });

        it('is found through the polling index', async () => {
            await tasksCollection.insertMany(
                Array.from({ length: 200 }, (_, i) => ({ ...PENDING, sourceDocId: i, nextRunAt: new Date(PAST.getTime() + i) }) as any),
            );
            loseReply();
            const updateOne = sandbox.spy(tasksCollection, 'updateOne');
            await claim();
            const [filter] = updateOne.firstCall.args;

            const { executionStats } = await tasksCollection.find(filter as any).explain('executionStats');

            expect(executionStats.totalDocsExamined).toBeLessThanOrEqual(1);
        });
    });

    describe.each(['returnTask', 'yieldTask'] as const)('%s', (method) => {
        const claim = async (visibilityTimeoutMs: number) => {
            await tasksCollection.insertOne({ sourceDocId: 'doc', task: 'test-task', status: 'pending', attempts: 0, nextRunAt: new Date(0) } as any);
            return (await repository.findAndLockNextTask([createTaskDef()], { visibilityTimeoutMs }))!;
        };

        it('tries again after a failure of the connection', async () => {
            const claimed = await claim(60_000);
            const updateOne = sandbox.stub(tasksCollection, 'updateOne').callThrough();
            updateOne.onFirstCall().rejects(new MongoNetworkError('no connection'));

            await repository[method](claimed);

            expect(await tasksCollection.findOne()).toMatchObject({ status: 'pending', attempts: 0 });
        });

        it('gives up when the lock is over', async () => {
            const claimed = await claim(300);
            const updateOne = sandbox.stub(tasksCollection, 'updateOne').rejects(new MongoNetworkError('no connection'));

            await expect(repository[method](claimed)).rejects.toThrow('no connection');

            expect(updateOne.callCount).toBeGreaterThan(1);
        });
    });

    describe('finalizeTask', () => {
        it('should handle "dirty" state correctly (concurrency between processing and new update)', async () => {
            const doc = { _id: new ObjectId(), value: 1 };
            const taskDef = createTaskDef();

            // 1. Create task
            const taskId = new ObjectId();
            await tasksCollection.insertOne({
                _id: taskId,
                task: taskDef.task,
                sourceDocId: doc._id,
                status: 'pending',
                attempts: 0,
                nextRunAt: new Date(),
                dueAt: new Date(),
                createdAt: new Date(),
                updatedAt: new Date(),
                lastObservedValues: null,
                lastError: null,
            } as any);

            // 2. Lock task (processing)
            const taskRecord = await repository.findAndLockNextTask([taskDef], { visibilityTimeoutMs: 5000 });
            expect(taskRecord).not.toBeNull();
            expect(taskRecord!.status).toBe('processing');

            // 3. Simulate new update arriving while processing (marks as processing_dirty)
            // We simulate what the aggregation pipeline would do: update status to processing_dirty
            await tasksCollection.updateOne({ _id: taskId }, { $set: { status: 'processing_dirty', updatedAt: new Date() } });

            const dirtyTask = await tasksCollection.findOne({ _id: taskId });
            expect(dirtyTask!.status).toBe('processing_dirty');

            // 4. Finalize task (worker finished)
            await repository.finalizeTask(taskRecord!, new ReactiveTaskRetryStrategy({ type: 'fixed', interval: '1s', maxAttempts: 5 }));

            // 5. Should be reset to pending, NOT completed
            const finalTask = await tasksCollection.findOne({ _id: taskId });
            expect(finalTask!.status).toBe('pending');
            // Whether a change resets the attempts is up to its planning, not to the end of the run.
            expect(finalTask!.attempts).toBe(1);
        });

        it.each<[string, (record: ReactiveTaskRecord<any>) => Promise<unknown>]>([
            ['a success', (record) => repository.finalizeTask(record, createTaskDef().retryStrategy)],
            ['an error', (record) => repository.finalizeTask(record, createTaskDef().retryStrategy, new Error('failure'))],
            ['a deferral', (record) => repository.deferTask(record, 60 * 60 * 1000)],
        ])('plans a task that changed during its run at its dueAt after %s', async (_, end) => {
            const dueAt = new Date(9000);
            const startedAt = new Date();
            const running = { task: 'test-task', sourceDocId: 'doc', attempts: 1, startedAt };
            await tasksCollection.insertOne({ ...running, status: 'processing_dirty', dueAt, updatedAt: startedAt } as any);

            await end({ ...running, ...(await tasksCollection.findOne()), status: 'processing' } as any);

            expect(await tasksCollection.findOne()).toMatchObject({ status: 'pending', nextRunAt: dueAt, dueAt });
        });

        it('does not take a task away from its new owner when the lost run defers it', async () => {
            const lostRun = { _id: 'record', startedAt: new Date(1000) } as any;
            const ownedByOther = { _id: lostRun._id, status: 'processing', startedAt: new Date(2000), attempts: 2, nextRunAt: new Date(3000) } as any;
            await tasksCollection.insertOne({ ...ownedByOther });

            expect(await repository.deferTask(lostRun, 5000)).toBe(false);

            expect(await tasksCollection.findOne()).toEqual(ownedByOther);
        });

        it('plans a changed task at once when its record has no dueAt', async () => {
            const record = { task: 'test-task', sourceDocId: 'doc', status: 'processing_dirty', attempts: 1, startedAt: new Date() } as any;
            await tasksCollection.insertOne(record);

            await repository.finalizeTask(record, createTaskDef().retryStrategy);

            expect(await waitUntil(() => repository.findAndLockNextTask([createTaskDef()], { visibilityTimeoutMs: 5000 }))).toMatchObject({ attempts: 2 });
        });
    });

    describe('yieldTask', () => {
        const PLANNED = {
            sourceDocId: 'doc',
            task: 'test-task',
            status: 'pending' as const,
            attempts: 3,
            nextRunAt: new Date('2020-01-01'),
            dueAt: new Date('2020-01-01'),
            createdAt: new Date(1000),
            updatedAt: new Date(1000),
            firstErrorAt: new Date(500),
            lastError: 'failure',
            lastObservedValues: { n: 1 },
            triggerSignature: 'other signature',
            executionHistory: [{ at: new Date(500), status: 'failed' as const, durationMs: 1, error: 'failure' }],
        };
        const claim = async (skipsYielded = false) => repository.findAndLockNextTask([createTaskDef()], { visibilityTimeoutMs: 5000, skipsYielded });
        const claimPlanned = async (fields: Document = {}) => {
            await tasksCollection.insertOne({ ...PLANNED, ...fields } as any);
            return (await claim())!;
        };
        const readRecord = async () => (await tasksCollection.findOne({}))!;

        it('leaves the record as it was before the claim', async () => {
            const record = await claimPlanned();

            expect(await repository.yieldTask(record)).toBe(true);

            const { _id, startedAt, nextRunAt, yieldedSince, ...others } = await readRecord();
            expect({ ...others, nextRunAt: PLANNED.nextRunAt }).toEqual(PLANNED);
            expect([_id, startedAt]).toEqual([record._id, record.startedAt]);
            expect(yieldedSince!.getTime()).toBeGreaterThanOrEqual(record.startedAt!.getTime());
            expect(nextRunAt).toEqual(toYieldedTime(yieldedSince!));
        });

        it('keeps the time of the first yield, unless the task was planned with another config in the meantime', async () => {
            const yieldedSince = new Date(2000);
            const record = await claimPlanned({ yieldedSince });
            await repository.yieldTask(record);
            expect((await readRecord()).yieldedSince).toEqual(yieldedSince);

            const secondClaim = (await claim())!;
            await tasksCollection.updateOne({}, { $unset: { yieldedSince: '' } });
            await repository.yieldTask(secondClaim);
            expect((await readRecord()).yieldedSince!.getTime()).toBeGreaterThan(yieldedSince.getTime());
        });

        it.each<['yieldTask' | 'returnTask', string, Document, number]>([
            ['yieldTask', 'resets the retries', { attempts: 0, firstErrorAt: null, lastError: null }, 0],
            ['yieldTask', 'keeps the retries', {}, 3],
            ['returnTask', 'resets the retries', { attempts: 0, firstErrorAt: null, lastError: null }, 0],
            ['returnTask', 'keeps the retries', {}, 3],
        ])('%s leaves a plain new version when the document changed after the claim and the policy %s', async (method, _, planned, attempts) => {
            const record = await claimPlanned({ yieldedSince: new Date(2000) });
            const newVersion = { ...planned, status: 'processing_dirty' as const, dueAt: new Date(9000), lastObservedValues: { n: 2 } };
            await tasksCollection.updateOne({}, { $set: newVersion, $unset: { yieldedSince: '' } });

            await repository[method](record);

            expect(await readRecord()).toEqual({
                ...PLANNED,
                ...newVersion,
                _id: record._id,
                startedAt: record.startedAt,
                status: 'pending',
                nextRunAt: newVersion.dueAt,
                attempts,
            });
        });

        it.each<[string, (startedAt: Date) => Document]>([
            ['claimed again', (startedAt) => ({ startedAt: new Date(startedAt.getTime() + 1) })],
            ['finished', () => ({ status: 'completed', nextRunAt: null })],
        ])('does not touch a record that was %s in the meantime', async (_, getFields) => {
            const record = await claimPlanned();
            await tasksCollection.updateOne({}, { $set: getFields(record.startedAt!) });
            const current = await readRecord();

            expect(await repository.yieldTask(record)).toBe(false);
            expect(await readRecord()).toEqual(current);
        });

        it('puts the task behind all others for an instance that yielded lately, and before them for the rest', async () => {
            const { insertedId } = await tasksCollection.insertOne({ ...PLANNED, sourceDocId: 'other' } as any);
            await tasksCollection.updateOne({ _id: insertedId }, { $set: { nextRunAt: new Date('2010-01-01') } });
            await tasksCollection.insertOne({ ...PLANNED, status: 'processing', startedAt: new Date(1000) } as any);
            await repository.yieldTask((await tasksCollection.findOne({ sourceDocId: 'doc' })) as any);

            expect(await claim(true)).toMatchObject({ sourceDocId: 'other' });
            expect(await claim(true)).toBeNull();
            expect(await claim()).toMatchObject({ sourceDocId: 'doc' });
        });

        it('keeps the claim of an instance that yielded lately on the index, however many tasks were yielded', async () => {
            const nextRunAt = toYieldedTime(new Date());
            await tasksCollection.insertMany(
                Array.from({ length: 1000 }, (_, i) => ({ ...PLANNED, sourceDocId: i, nextRunAt, yieldedSince: new Date() }) as any),
            );
            await tasksCollection.insertOne({ ...PLANNED } as any);
            const findOneAndUpdate = sandbox.spy(tasksCollection, 'findOneAndUpdate');
            await claim(true);
            const [filter, , { sort }] = findOneAndUpdate.firstCall.args as any;

            await tasksCollection.updateOne({ sourceDocId: 'doc' }, { $set: { status: 'pending', nextRunAt: PLANNED.nextRunAt } });
            const { executionStats } = await tasksCollection.find(filter, { sort, limit: 1 }).explain('executionStats');

            expect(executionStats).toMatchObject({ nReturned: 1, totalDocsExamined: 1 });
            expect(executionStats.totalKeysExamined).toBeLessThanOrEqual(2);
        });

        it.each([
            ['behind', -1],
            ['ahead', 1],
        ])('lets an instance claim the task at once when its clock is one hour %s', async (_, direction) => {
            await repository.yieldTask(await claimPlanned());
            const HOUR = 60 * 60 * 1000;
            sandbox.useFakeTimers({ now: Date.now() + direction * HOUR, toFake: ['Date'] });

            expect(await claim()).toMatchObject({ sourceDocId: 'doc' });
        });

        it('keeps its place when a stopped worker gives a claimed task back', async () => {
            const yieldedSince = new Date(2000);
            const record = await claimPlanned({ yieldedSince });

            await repository.returnTask(record);

            const { startedAt, nextRunAt, ...others } = await readRecord();
            expect(others).toEqual({ ...PLANNED, _id: record._id, yieldedSince, nextRunAt: undefined });
            expect(nextRunAt).toEqual(toYieldedTime(startedAt!));
        });

        it('is forgotten when the run defers the task', async () => {
            const record = await claimPlanned({ yieldedSince: new Date(2000) });

            await repository.deferTask(record, 1000);

            const { yieldedSince, attempts } = await readRecord();
            expect([yieldedSince, attempts]).toEqual([undefined, 0]);
        });
    });
});
