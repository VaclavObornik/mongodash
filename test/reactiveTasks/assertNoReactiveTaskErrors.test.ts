import { noop } from 'lodash';
import { getNewInstance, waitUntil } from '../testHelpers';

describe('assertNoReactiveTaskErrors', () => {
    let instance: ReturnType<typeof getNewInstance>;
    let testDB: any;

    // Dynamic references
    let reactiveTask: any;
    let waitUntilReactiveTasksIdle: any;
    let assertNoReactiveTaskErrors: any;
    let startReactiveTasks: any;
    let stopReactiveTasks: any;

    beforeEach(async () => {
        instance = getNewInstance();
        instance.setOnError(noop);
        await instance.initInstance({
            globalsCollection: 'globals',
            reactiveTaskConcurrency: 2,
            minBatchIntervalMs: 10,
            minPollMs: 10,
        } as any);

        const mongodash = instance.mongodash;
        reactiveTask = mongodash.reactiveTask;
        startReactiveTasks = mongodash.startReactiveTasks;
        stopReactiveTasks = mongodash.stopReactiveTasks;

        // Load helpers after resetModules to bind to same instance
        waitUntilReactiveTasksIdle = require('../../src/testing/waitUntilReactiveTasksIdle').waitUntilReactiveTasksIdle;
        assertNoReactiveTaskErrors = require('../../src/testing/assertNoReactiveTaskErrors').assertNoReactiveTaskErrors;

        testDB = mongodash.getCollection('test_assert_errors');
        await testDB.deleteMany({});
    });

    afterEach(async () => {
        await stopReactiveTasks();
        await instance.cleanUpInstance();
    });

    async function waitUntilFinished(...sourceDocIds: unknown[]): Promise<void> {
        const tasks = instance.mongodash.getCollection('test_assert_errors_tasks');
        await waitUntil(async () => (await tasks.countDocuments({ sourceDocId: { $in: sourceDocIds } })) === sourceDocIds.length, {
            message: 'all documents were planned',
        });
        await waitUntilReactiveTasksIdle();
    }

    it('should pass if no errors occurred', async () => {
        // Register a simple task before starting
        await reactiveTask({
            task: 'simple_task',
            collection: 'test_assert_errors',
            debounce: 0,
            handler: async () => {
                // no-op
            },
        });
        await startReactiveTasks();

        const since = new Date();
        await assertNoReactiveTaskErrors({ since });
    });

    it('should detect errors (global)', async () => {
        await reactiveTask({
            task: 'failing_task',
            collection: 'test_assert_errors',
            debounce: 0,
            handler: async () => {
                throw new Error('Planned Failure');
            },
            retryPolicy: { type: 'fixed', interval: '1ms', maxAttempts: 1 },
        });
        await startReactiveTasks();

        const since = new Date();
        const { insertedId } = await testDB.insertOne({ status: 'new' });

        await waitUntilFinished(insertedId);

        let error;
        try {
            await assertNoReactiveTaskErrors({ since });
        } catch (e: any) {
            error = e;
        }

        expect(error).toBeDefined();
        expect(error.message).toContain('Planned Failure');
    });

    it('should ignore errors outside whitelist scope', async () => {
        await reactiveTask({
            task: 'failing_task',
            collection: 'test_assert_errors',
            debounce: 0,
            handler: async () => {
                throw new Error('Should Be Ignored');
            },
            retryPolicy: { type: 'fixed', interval: '1ms', maxAttempts: 1 },
        });
        await startReactiveTasks();

        const since = new Date();
        const { insertedId } = await testDB.insertOne({ status: 'new' });
        await waitUntilFinished(insertedId);

        // Check ONLY another collection (where no errors exist)
        await assertNoReactiveTaskErrors({
            since,
            whitelist: [{ collection: 'other_collection' }],
        });
    });

    it('should detect errors matching whitelist scope', async () => {
        await reactiveTask({
            task: 'target_task',
            collection: 'test_assert_errors',
            debounce: 0,
            handler: async () => {
                throw new Error('Should Be Detected');
            },
            retryPolicy: { type: 'fixed', interval: '1ms', maxAttempts: 1 },
        });
        await startReactiveTasks();

        const since = new Date();
        const res = await testDB.insertOne({ status: 'new' });
        await waitUntilFinished(res.insertedId);

        let error;
        try {
            await assertNoReactiveTaskErrors({
                since,
                whitelist: [{ collection: 'test_assert_errors', filter: { _id: res.insertedId } }],
            });
        } catch (e: any) {
            error = e;
        }

        expect(error).toBeDefined();
        expect(error.message).toContain('Should Be Detected');
    });

    it('ignores errors matching excludeErrors (string exact + RegExp)', async () => {
        await reactiveTask({
            task: 'multi_failing_task',
            collection: 'test_assert_errors',
            debounce: 0,
            retryPolicy: { type: 'fixed', interval: '10s', maxAttempts: 1 },
            handler: async (ctx: any) => {
                const doc = await testDB.findOne({ _id: ctx.docId });
                if (doc?.kind === 'auth') throw new Error('Expected Failure');
                if (doc?.kind === 'authz') throw new Error('Authorization Error: forbidden');
                if (doc?.kind === 'real') throw new Error('real unexpected issue');
            },
        });

        await startReactiveTasks();
        const since = new Date();
        const a = await testDB.insertOne({ kind: 'auth' });
        const b = await testDB.insertOne({ kind: 'authz' });
        await waitUntilFinished(a.insertedId, b.insertedId);

        // Both errors are whitelisted (one as string exact, one via RegExp).
        await assertNoReactiveTaskErrors({
            since,
            excludeErrors: ['Expected Failure', /Authorization Error/],
            whitelist: [{ collection: 'test_assert_errors', filter: { _id: { $in: [a.insertedId, b.insertedId] } } }],
        });

        // A non-whitelisted error still fails the assertion.
        const c = await testDB.insertOne({ kind: 'real' });
        await waitUntilFinished(c.insertedId);
        await expect(
            assertNoReactiveTaskErrors({
                since,
                excludeErrors: ['Expected Failure', /Authorization Error/],
                whitelist: [{ collection: 'test_assert_errors', filter: { _id: c.insertedId } }],
            }),
        ).rejects.toThrow(/real unexpected issue/);
    }, 60000);

    it('should ignore errors matching whitelist collection but NOT filter', async () => {
        await reactiveTask({
            task: 'target_task',
            collection: 'test_assert_errors',
            debounce: 0,
            handler: async (ctx: any) => {
                // Only fail for docs with status 'new'
                const doc = await ctx.getDocument();
                if (doc.status === 'new') {
                    throw new Error('Should Be Ignored');
                }
            },
            retryPolicy: { type: 'fixed', interval: '1ms', maxAttempts: 1 },
        });
        await startReactiveTasks();

        const since = new Date();
        const failingDoc = await testDB.insertOne({ status: 'new' }); // Fails
        const otherDoc = await testDB.insertOne({ status: 'new_ok' }); // Succeeds

        await waitUntilFinished(failingDoc.insertedId, otherDoc.insertedId);

        // Whitelist a DIFFERENT doc (using filter)
        // The first doc has errors but isn't in the whitelist, so should be ignored
        await assertNoReactiveTaskErrors({
            since,
            whitelist: [{ collection: 'test_assert_errors', filter: { _id: otherDoc.insertedId } }],
        });
    });

    it('reports a failed task that keeps no history', async () => {
        await reactiveTask({
            task: 'without_history',
            collection: 'test_assert_errors',
            debounce: 0,
            executionHistoryLimit: 0,
            retryPolicy: { type: 'fixed', interval: '1s', maxAttempts: 1 },
            handler: async () => {
                throw new Error('Not in the history');
            },
        });
        await startReactiveTasks();
        const since = new Date();
        const { insertedId } = await testDB.insertOne({});
        await waitUntilFinished(insertedId);

        await expect(assertNoReactiveTaskErrors({ since })).rejects.toThrow(/^Found 1 unexpected reactive task errors:\n.*Not in the history$/);
    });

    describe('with stored records', () => {
        const since = new Date('2026-01-01T00:00:00Z');
        const before = new Date('2025-12-31T00:00:00Z');
        const after = new Date('2026-01-02T00:00:00Z');
        const oldFailure = { at: before, status: 'failed', error: 'old error' };

        const store = (records: object[]) =>
            instance.mongodash
                .getCollection('test_assert_errors_tasks')
                .insertMany(records.map((record, index) => ({ task: 'charge', sourceDocId: index + 1, lastFinalizedAt: after, ...record })));

        beforeEach(async () => {
            await reactiveTask({ task: 'charge', collection: 'test_assert_errors', handler: async () => {} });
        });

        describe('of two tasks that failed with the same error', () => {
            beforeEach(async () => {
                const error = 'payment timeout';
                const failed = { status: 'failed', lastError: error, executionHistory: [{ at: after, status: 'failed', error }] };
                await store([failed, failed]);
            });

            it.each([
                ['the whole text', 'payment timeout'],
                ['a pattern that has the flag g', /timeout/g],
            ])('excludes both with %s', async (_name, pattern) => {
                await assertNoReactiveTaskErrors({ since, excludeErrors: [pattern] });
            });

            it.each([
                ['a part of the text in excludeErrors', { since, excludeErrors: ['timeout'] }],
                ['undefined in excludeErrors', { since, excludeErrors: [undefined] }],
                ['a number as `since`', { since: since.getTime() }],
            ])('reports each of them once with %s', async (_name, options) => {
                await expect(assertNoReactiveTaskErrors(options)).rejects.toThrow('Found 2 unexpected reactive task errors');
            });
        });

        it('reports only the failed runs since the given time', async () => {
            await store([
                {
                    status: 'completed',
                    executionHistory: [oldFailure, { at: after, status: 'failed', error: 'new error' }, { at: after, status: 'completed' }],
                },
            ]);

            await expect(assertNoReactiveTaskErrors({ since })).rejects.toThrow(
                /^Found 1 unexpected reactive task errors:\n\[2026-01-02T00:00:00.000Z\] Task 'charge' \(Doc: 1\): new error$/,
            );
        });

        const failedBefore = { status: 'failed', lastError: 'old error', lastFinalizedAt: before };

        it.each([
            ['has succeeded since', { status: 'completed', executionHistory: [oldFailure, { at: after, status: 'completed' }] }],
            ['has not run since', { ...failedBefore, executionHistory: [oldFailure] }],
            ['has not run since and keeps no history', { ...failedBefore, executionHistory: [] }],
        ])('passes when a task failed before the given time and %s', async (_name, record) => {
            await store([record]);

            await assertNoReactiveTaskErrors({ since });
        });
    });

    it.each([undefined, 'yesterday'])('refuses %p as `since`', async (since) => {
        await expect(assertNoReactiveTaskErrors({ since })).rejects.toThrow("'since' must be a Date, but it is ");
    });
});
