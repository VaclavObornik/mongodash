import { noop } from 'lodash';
import { Collection, Document, ObjectId } from 'mongodb';
import { createSandbox } from 'sinon';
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
            onError: noop,
            onInfo: noop,
        });
        tasksCollection = instance.mongodash.getCollection('repository_tasks');
        sourceCollection = instance.mongodash.getCollection('repository_source');
        repository = new ReactiveTaskRepository(tasksCollection);
        await repository.initPromise;
    }, 10000);

    afterEach(async () => {
        await instance.cleanUpInstance();
    });

    const sandbox = createSandbox();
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

    describe('findAndLockNextTask', () => {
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
            await repository.finalizeTask(taskRecord!, new ReactiveTaskRetryStrategy({ type: 'fixed', interval: '1s', maxAttempts: 5 }), undefined, 100);

            // 5. Should be reset to pending, NOT completed
            const finalTask = await tasksCollection.findOne({ _id: taskId });
            expect(finalTask!.status).toBe('pending');
            // Attempts should be reset because it's a "new" task effectively?
            // finalizeTask does NOT reset attempts if processing_dirty, it keeps them?
            // Wait, finalizeTask implementation:
            // if processing_dirty -> pending.
            // attempts: not touched in the $cond for processing_dirty?
            // Let's check finalizeTask implementation.
            // It sets status, nextRunAt, completedAt, lastError.
            // It does NOT set attempts in the update.
            // So attempts remain as they were (which was incremented by findAndLockNextTask).
            // So it should be 1.
            expect(finalTask!.attempts).toBe(1);
        });

        it('should reschedule task immediately if updated while processing', async () => {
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

            // 2. Lock task
            const taskRecord = await repository.findAndLockNextTask([taskDef], { visibilityTimeoutMs: 5000 });
            expect(taskRecord).not.toBeNull();

            // 3. Simulate update while processing
            await tasksCollection.updateOne({ _id: taskId }, { $set: { status: 'processing_dirty', updatedAt: new Date() } });

            // 4. Finalize
            const debounceMs = 100;
            await repository.finalizeTask(taskRecord!, new ReactiveTaskRetryStrategy({ type: 'fixed', interval: '1s', maxAttempts: 5 }), undefined, debounceMs);

            // 5. Verify it is pending and nextRunAt is updatedAt + debounce (not delayed by backoff)
            const finalTask = await tasksCollection.findOne({ _id: taskId });
            expect(finalTask!.status).toBe('pending');

            expect(finalTask!.nextRunAt!.getTime()).toBe(finalTask!.updatedAt.getTime() + debounceMs);

            // 6. Should be lockable again (after debounce)
            const nextTask = await waitUntil(() => repository.findAndLockNextTask([taskDef], { visibilityTimeoutMs: 5000 }));
            expect(nextTask._id.toString()).toBe(taskId.toString());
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
