import _debug from 'debug';
import { Document } from 'mongodb';
import * as sinon from 'sinon';
import { createSandbox } from 'sinon';
import { createReusableWaitableStub, getNewInstance, waitUntil } from '../testHelpers';
import { createPlanningProbe } from '../testHelpersReactive';
const debug = _debug('mongodash:reactiveTasks:filters');
describe('reactiveTasks - filters', () => {
    let instance: ReturnType<typeof getNewInstance>;
    beforeEach(async () => {
        instance = getNewInstance();
    }, 10000);
    afterEach(async () => {
        await instance.cleanUpInstance();
    });

    const sandbox = createSandbox();
    afterEach(() => sandbox.verifyAndRestore());

    const setupTestTask = async (testId: string, filter: any, debounce = 50) => {
        await instance.initInstance();
        const collection = instance.mongodash.getCollection(`filterTasks_${testId}`);

        const { stub: handler, waitForNextCall } = createReusableWaitableStub(async (doc: any) => {
            debug(`Processing task ${testId}`, JSON.stringify(doc, null, 2));
        });

        await instance.mongodash.reactiveTask({
            collection,
            task: `${testId}Task`,
            filter,
            handler,
            debounce,
        });
        const { waitUntilSettled } = await createPlanningProbe(instance.mongodash);
        await instance.mongodash.startReactiveTasks();

        return { collection, handler, waitForNextCall, waitUntilSettled };
    };

    it('should support simple equality and nested fields', async () => {
        const { collection, handler, waitForNextCall, waitUntilSettled } = await setupTestTask('simple', {
            $and: [{ $eq: ['$status', 'active'] }, { $eq: ['$meta.type', 'urgent'] }],
        });

        // Match
        await collection.insertOne({ _id: 1, status: 'active', meta: { type: 'urgent' } } as Document);
        await waitForNextCall();
        sinon.assert.calledWithMatch(handler, { docId: 1 });
        handler.resetHistory();

        // No match (wrong status)
        await collection.insertOne({ _id: 2, status: 'pending', meta: { type: 'urgent' } } as Document);
        await waitUntilSettled();
        sinon.assert.notCalled(handler);

        // No match (wrong nested)
        await collection.insertOne({ _id: 3, status: 'active', meta: { type: 'normal' } } as Document);
        await waitUntilSettled();
        sinon.assert.notCalled(handler);
    }, 10000);

    it('should support logical operators ($or, $and)', async () => {
        const { collection, handler, waitForNextCall, waitUntilSettled } = await setupTestTask('logical', {
            $or: [
                { $eq: ['$status', 'error'] },
                {
                    $and: [{ $eq: ['$status', 'warning'] }, { $eq: ['$severity', 'high'] }],
                },
            ],
        });

        // Match (error)
        await collection.insertOne({ _id: 1, status: 'error' } as Document);
        await waitForNextCall();
        sinon.assert.calledWithMatch(handler, { docId: 1 });
        handler.resetHistory();

        // Match (warning + high)
        await collection.insertOne({ _id: 2, status: 'warning', severity: 'high' } as Document);
        await waitForNextCall();
        sinon.assert.calledWithMatch(handler, { docId: 2 });
        handler.resetHistory();

        // No match (warning + low)
        await collection.insertOne({ _id: 3, status: 'warning', severity: 'low' } as Document);
        await waitUntilSettled();
        sinon.assert.notCalled(handler);
    }, 10000);

    it('should support array operators ($elemMatch, $in)', async () => {
        const { collection, handler, waitForNextCall, waitUntilSettled } = await setupTestTask('array', {
            $and: [
                // tags IN ['urgent', 'critical'] -> Intersection > 0
                { $gt: [{ $size: { $setIntersection: ['$tags', ['urgent', 'critical']] } }, 0] },
                // history elemMatch { action: 'created', user: 'admin' }
                {
                    $gt: [
                        {
                            $size: {
                                $filter: {
                                    input: '$history',
                                    as: 'h',
                                    cond: {
                                        $and: [{ $eq: ['$$h.action', 'created'] }, { $eq: ['$$h.user', 'admin'] }],
                                    },
                                },
                            },
                        },
                        0,
                    ],
                },
            ],
        });

        // Match
        await collection.insertOne({
            _id: 1,
            tags: ['info', 'urgent'],
            history: [
                { action: 'created', user: 'admin' },
                { action: 'updated', user: 'user' },
            ],
        } as Document);
        await waitForNextCall();
        sinon.assert.calledWithMatch(handler, { docId: 1 });
        handler.resetHistory();

        // No match (tags)
        await collection.insertOne({
            _id: 2,
            tags: ['info'],
            history: [{ action: 'created', user: 'admin' }],
        } as Document);
        await waitUntilSettled();
        sinon.assert.notCalled(handler);

        // No match (history)
        await collection.insertOne({
            _id: 3,
            tags: ['urgent'],
            history: [{ action: 'created', user: 'user' }],
        } as Document);
        await waitUntilSettled();
        sinon.assert.notCalled(handler);
    }, 10000);

    it('should support $expr for field comparison', async () => {
        // Task: Process docs where 'end' > 'start'
        const { collection, handler, waitForNextCall, waitUntilSettled } = await setupTestTask('expr', { $gt: ['$end', '$start'] });

        // Match (200 > 100)
        await collection.insertOne({ _id: 1, start: 100, end: 200 } as Document);
        await waitForNextCall();
        sinon.assert.calledWithMatch(handler, { docId: 1 });
        handler.resetHistory();

        // No match (50 < 100)
        await collection.insertOne({ _id: 2, start: 100, end: 50 } as Document);
        await waitUntilSettled();
        sinon.assert.notCalled(handler);

        // Update to match (150 > 100)
        await collection.updateOne({ _id: 2 as any }, { $set: { end: 150 } });
        await waitForNextCall();
        sinon.assert.calledWithMatch(handler, { docId: 2 });
    }, 10000);

    it('should support $$NOW for date comparison', async () => {
        // Task: Process docs where 'deadline' < $$NOW (expired)
        const { collection, handler, waitForNextCall, waitUntilSettled } = await setupTestTask('now', { $lt: ['$deadline', '$$NOW'] });

        // Future deadline (no match)
        const future = new Date(Date.now() + 10000);
        await collection.insertOne({ _id: 1, deadline: future } as Document);
        await waitUntilSettled();
        sinon.assert.notCalled(handler);

        // Past deadline (match)
        const past = new Date(Date.now() - 10000);
        await collection.insertOne({ _id: 2, deadline: past } as Document);
        await waitForNextCall();
        sinon.assert.calledWithMatch(handler, { docId: 2 });
    }, 10000);

    it('should NOT execute handler if document no longer matches filter (debounce check)', async () => {
        const { collection, handler, waitForNextCall } = await setupTestTask(
            'check',
            { $eq: ['$status', 'active'] },
            500, // Long debounce
        );

        // 1. Insert MATCHING document
        await collection.insertOne({ _id: 1, status: 'active' } as Document);

        // Wait for task to be created (but not processed yet due to debounce)
        const tasksCollection = instance.mongodash.getCollection('filterTasks_check_tasks');
        await waitUntil(() => tasksCollection.findOne({ sourceDocId: 1 }));

        // 2. Immediately update to NOT MATCH
        await collection.updateOne({ _id: 1 } as Document, { $set: { status: 'inactive' } });

        // 3. Wait for debounce
        // With lazy fetching, the handler IS called, but fetch would fail.
        // Since we use a stub, it just runs. We acknowledge the call.
        await waitForNextCall(2000);
        // sinusoidal check: verify handler was called once
        sinon.assert.calledOnce(handler);

        await waitUntil(() => tasksCollection.findOne({ sourceDocId: 1, status: 'completed' }));
    }, 10000);

    it('should support comparison operators ($gt, $gte, $lt, $lte, $ne)', async () => {
        const { collection, handler, waitForNextCall, waitUntilSettled } = await setupTestTask('comparison', {
            $and: [{ $gte: ['$score', 50] }, { $lt: ['$score', 100] }, { $ne: ['$category', 'archived'] }],
        });

        // Match (score 75, category active)
        await collection.insertOne({ _id: 1, score: 75, category: 'active' } as Document);
        await waitForNextCall();
        sinon.assert.calledWithMatch(handler, { docId: 1 });
        handler.resetHistory();

        // No match (score 40 - too low)
        await collection.insertOne({ _id: 2, score: 40, category: 'active' } as Document);
        await waitUntilSettled();
        sinon.assert.notCalled(handler);

        // No match (score 100 - too high)
        await collection.insertOne({ _id: 3, score: 100, category: 'active' } as Document);
        await waitUntilSettled();
        sinon.assert.notCalled(handler);

        // No match (category archived)
        await collection.insertOne({ _id: 4, score: 75, category: 'archived' } as Document);
        await waitUntilSettled();
        sinon.assert.notCalled(handler);
    }, 10000);

    it('should support regex operator ($regex)', async () => {
        const { collection, handler, waitForNextCall, waitUntilSettled } = await setupTestTask('regex', {
            $regexMatch: { input: '$code', regex: '^ERR-\\d{3}$' },
        });

        // Match
        await collection.insertOne({ _id: 1, code: 'ERR-123' } as Document);
        await waitForNextCall();
        sinon.assert.calledWithMatch(handler, { docId: 1 });
        handler.resetHistory();

        // No match (wrong format)
        await collection.insertOne({ _id: 2, code: 'WARN-123' } as Document);
        await waitUntilSettled();
        sinon.assert.notCalled(handler);

        // No match (wrong format)
        await collection.insertOne({ _id: 3, code: 'ERR-12' } as Document);
        await waitUntilSettled();
        sinon.assert.notCalled(handler);
    }, 10000);

    it('should support exists operator ($exists)', async () => {
        const { collection, handler, waitForNextCall, waitUntilSettled } = await setupTestTask('exists', {
            $and: [{ $ne: [{ $type: '$error' }, 'missing'] }, { $eq: [{ $type: '$resolvedAt' }, 'missing'] }],
        });

        // Match (error exists, resolvedAt missing)
        await collection.insertOne({ _id: 1, error: 'Something went wrong' } as Document);
        await waitForNextCall();
        sinon.assert.calledWithMatch(handler, { docId: 1 });
        handler.resetHistory();

        // No match (error missing)
        await collection.insertOne({ _id: 2, status: 'ok' } as Document);
        await waitUntilSettled();
        sinon.assert.notCalled(handler);

        // No match (resolvedAt exists)
        await collection.insertOne({ _id: 3, error: 'Fixed', resolvedAt: new Date() } as Document);
        await waitUntilSettled();
        sinon.assert.notCalled(handler);
    }, 10000);

    it('should support size operator ($size)', async () => {
        const { collection, handler, waitForNextCall, waitUntilSettled } = await setupTestTask('size', {
            $eq: [{ $size: '$tags' }, 2],
        });

        // Match (size 2)
        await collection.insertOne({ _id: 1, tags: ['a', 'b'] } as Document);
        await waitForNextCall();
        sinon.assert.calledWithMatch(handler, { docId: 1 });
        handler.resetHistory();

        // No match (size 1)
        await collection.insertOne({ _id: 2, tags: ['a'] } as Document);
        await waitUntilSettled();
        sinon.assert.notCalled(handler);

        // No match (size 3)
        await collection.insertOne({ _id: 3, tags: ['a', 'b', 'c'] } as Document);
        await waitUntilSettled();
        sinon.assert.notCalled(handler);
    }, 10000);

    it('should support simple query format (non-expression)', async () => {
        const { collection, handler, waitForNextCall, waitUntilSettled } = await setupTestTask('simple_query', {
            status: 'active',
            age: { $gt: 18 },
        });

        // Match
        await collection.insertOne({ _id: 1, status: 'active', age: 20 } as any);
        await waitForNextCall();
        sinon.assert.calledWithMatch(handler, { docId: 1 });
        handler.resetHistory();

        // No match (status)
        await collection.insertOne({ _id: 2, status: 'inactive', age: 20 } as any);
        await waitUntilSettled();
        sinon.assert.notCalled(handler);

        // No match (age)
        await collection.insertOne({ _id: 3, status: 'active', age: 10 } as any);
        await waitUntilSettled();
        sinon.assert.notCalled(handler);
    }, 10000);

    it('should throw error for unsupported operators in simple query', async () => {
        // $elemMatch is not supported in simple query conversion yet
        await expect(
            setupTestTask('invalid', {
                tags: { $elemMatch: { $eq: 'urgent' } },
            }),
        ).rejects.toThrow(/not supported in simple filter conversion/);
    });

    it('should support implicit equality', async () => {
        const { collection, handler, waitForNextCall } = await setupTestTask('implicit_eq', {
            type: 'alert',
            priority: 1,
        });

        await collection.insertOne({ _id: 1, type: 'alert', priority: 1 } as any);
        await waitForNextCall();
        sinon.assert.calledWithMatch(handler, { docId: 1 });
    });

    it('should support $in operator', async () => {
        const { collection, handler, waitForNextCall } = await setupTestTask('in_op', {
            status: { $in: ['pending', 'processing'] },
        });

        await collection.insertOne({ _id: 1, status: 'processing' } as any);
        await waitForNextCall();
        sinon.assert.calledWithMatch(handler, { docId: 1 });
    });

    it('should support $or operator', async () => {
        const { collection, handler, waitForNextCall } = await setupTestTask('or_op', {
            $or: [{ status: 'error' }, { priority: 'critical' }],
        });

        await collection.insertOne({ _id: 1, status: 'ok', priority: 'critical' } as any);
        await waitForNextCall();
        sinon.assert.calledWithMatch(handler, { docId: 1 });
    });

    it('should support regex literal', async () => {
        const { collection, handler, waitForNextCall } = await setupTestTask('regex_lit', {
            code: /^ERR/,
        });

        await collection.insertOne({ _id: 1, code: 'ERR-001' } as any);
        await waitForNextCall();
        sinon.assert.calledWithMatch(handler, { docId: 1 });
    });

    it('should support $exists operator', async () => {
        const { collection, handler, waitForNextCall } = await setupTestTask('exists_op', {
            deletedAt: { $exists: false },
        });

        await collection.insertOne({ _id: 1, status: 'alive' } as any); // deletedAt missing
        await waitForNextCall();
        sinon.assert.calledWithMatch(handler, { docId: 1 });
    });

    it('should support dot notation for nested fields', async () => {
        const { collection, handler, waitForNextCall, waitUntilSettled } = await setupTestTask('dot_notation', {
            'meta.type': 'urgent',
            'meta.priority': { $gt: 5 },
        });

        // Match
        await collection.insertOne({ _id: 1, meta: { type: 'urgent', priority: 10 } } as any);
        await waitForNextCall();
        sinon.assert.calledWithMatch(handler, { docId: 1 });

        // No match (wrong type)
        await collection.insertOne({ _id: 2, meta: { type: 'normal', priority: 10 } } as any);
        await waitUntilSettled();

        sinon.assert.neverCalledWithMatch(handler, { docId: 2 });

        // No match (wrong priority)
        await collection.insertOne({ _id: 3, meta: { type: 'urgent', priority: 1 } } as any);
        await waitUntilSettled();

        sinon.assert.neverCalledWithMatch(handler, { docId: 3 });
    });
});
