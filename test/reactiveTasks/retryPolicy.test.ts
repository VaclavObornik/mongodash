import * as _debug from 'debug';
import { noop } from 'lodash';
import { ObjectId } from 'mongodb';
import { createReusableWaitableStub, getNewInstance, waitUntil } from '../testHelpers';

const debug = _debug('mongodash:tests:retryPolicy');

describe('reactiveTasks - Retry Policy', () => {
    let instance: ReturnType<typeof getNewInstance>;

    beforeEach(async () => {
        instance = getNewInstance();
        instance.setOnError(noop);
        await instance.initInstance();
        instance.mongodash._scheduler.updateInternalOptions({ minPollMs: 20, maxPollMs: 100 });
    });

    afterEach(async () => {
        await instance.mongodash.stopReactiveTasks();
        await instance.cleanUpInstance();
    });

    const setupTestTask = async (testId: string, policy: any) => {
        const collection = instance.mongodash.getCollection(`retryTask_${testId}`);
        const runTimes: number[] = [];
        const { stub: handler, waitForNextCall } = createReusableWaitableStub(async (context: any) => {
            runTimes.push(Date.now());
            const doc = await context.getDocument();
            debug(`Processing task ${testId}`, doc._id);
            throw new Error('Forced failure');
        }, 10000); // Higher timeout for retries

        await instance.mongodash.reactiveTask({
            collection,
            task: `${testId}Task`,
            handler,
            retryPolicy: policy,
            debounce: 50, // fast debounce
        });
        await instance.mongodash.startReactiveTasks();

        return { collection, handler, waitForNextCall, runTimes };
    };

    const waitForFailedTask = (tasksCollectionName: string) =>
        waitUntil(() => instance.mongodash.getCollection(tasksCollectionName).findOne({ status: 'failed' }));

    const getDelays = (runTimes: number[]) => runTimes.slice(1).map((time, i) => time - runTimes[i]);

    it('should respect linear retry policy', async () => {
        const policy = { type: 'linear', interval: '200ms' };
        const { collection, waitForNextCall, runTimes } = await setupTestTask('linear', policy);

        await collection.insertOne({ status: 'pending' });

        await waitForNextCall(); // 1
        await waitForNextCall(); // 2
        await waitForNextCall(); // 3

        const [delay1, delay2] = getDelays(runTimes);
        expect(delay1).toBeGreaterThanOrEqual(200);
        expect(delay2).toBeGreaterThanOrEqual(400);
    });

    it('should stop after maxAttempts', async () => {
        const policy = { type: 'fixed', interval: '10ms', maxAttempts: 3 };
        const { collection, waitForNextCall } = await setupTestTask('maxAttempts', policy);

        await collection.insertOne({ status: 'pending' });

        await waitForNextCall(); // 1
        await waitForNextCall(); // 2
        await waitForNextCall(); // 3

        const task = await waitForFailedTask('retryTask_maxAttempts_tasks');
        expect(task.attempts).toEqual(3);
    });

    it('should stop after maxDuration', async () => {
        // This is hard to test with real time without waiting too long.
        // We can simulate it by providing a very short maxDuration.
        const policy = { type: 'fixed', interval: '100ms', maxDuration: '50ms' };
        // 1st attempt at T0. Fails. next retry at T0+100ms.
        // at T0+100ms, elapsed is 100ms > 50ms. Should fail immediately?
        // Wait. determineNextRetry is called at T0.
        // At T0, firstErrorAt is T0. Elapsed = 0.
        // It schedules retry at T0+100ms.
        // At T0+100ms, worker picks it up. attempts=2. Fails.
        // finalizeTask called. firstErrorAt is T0. Now is T0+100+. Elapsed > 50ms.
        // Should mark as failed.

        const { collection, waitForNextCall } = await setupTestTask('maxDuration', policy);

        await collection.insertOne({ status: 'pending' });

        await waitForNextCall(); // 1st attempt

        // 2nd attempt invocation
        await waitForNextCall();

        const task = await waitForFailedTask('retryTask_maxDuration_tasks');
        // Depending on timing, it might fail at attempt 2.
        expect(task.attempts).toBeGreaterThan(1);
    });

    it('should use default exponential policy when no policy is defined', async () => {
        // Create task WITHOUT retryPolicy or retryBackoffMs
        const taskId = 'defaultPolicy';
        const collection = instance.mongodash.getCollection(`retryTask_${taskId}`);
        const { stub: handler, waitForNextCall } = createReusableWaitableStub(async (_context: any) => {
            throw new Error('Failure');
        }, 10000);

        await instance.mongodash.reactiveTask({
            collection,
            task: `${taskId}Task`,
            handler,
            debounce: 50,
            // No policy defined
        });
        await instance.mongodash.startReactiveTasks();

        await collection.insertOne({ status: 'pending' });

        // Attempt 1 -> Fails.
        // Default policy: Exponential, min 10s.
        // Should wait at least 8s (allow some margin) before next retry.

        await waitForNextCall();

        // Warning: Waiting 10s in test is slow.
        // We can inspect the nextRunAt in DB instead of waiting.
        const tasksCollection = instance.mongodash.getCollection(`retryTask_${taskId}_tasks`);
        const task = await waitUntil(() => tasksCollection.findOne({ status: 'pending', attempts: 1 }), { message: 'the failure was recorded' });

        // Both dates are computed together when the failed run is finalized
        const scheduledDelay = task.nextRunAt.getTime() - task.lastFinalizedAt.getTime();
        expect(scheduledDelay).toBeGreaterThan(9000);
        expect(scheduledDelay).toBeLessThanOrEqual(10000);
    });

    it('should respect resetRetriesOnDataChange flag', async () => {
        // 1. Define task with resetRetriesOnDataChange: false
        const uniqueSuffix = Math.random().toString(36).substring(7);
        const taskId = `reset_retries_${uniqueSuffix}`;
        const sourceCollection = instance.mongodash.getCollection(`retryTask_${taskId}`);

        const { stub: handler, waitForNextCall } = createReusableWaitableStub(async (_context: any) => {
            throw new Error('Fail');
        }, 10000);

        await instance.mongodash.reactiveTask({
            task: `${taskId}Task`,
            collection: sourceCollection,
            handler,
            retryPolicy: {
                type: 'fixed',
                interval: '100ms',
                resetRetriesOnDataChange: false, // Should NOT reset firstErrorAt
            },
            debounce: 50,
        });
        await instance.mongodash.startReactiveTasks();

        // 2. Insert doc -> Fail
        const docId = new ObjectId();
        await sourceCollection.insertOne({ _id: docId, val: 1 });
        await waitForNextCall();

        // Poll for the finalize write rather than assuming a fixed delay: on a
        // loaded runner the write can land well after an arbitrary sleep.
        const tasksCollection = instance.mongodash.getCollection(`retryTask_${taskId}_tasks`);
        await waitUntil(async () => !!(await tasksCollection.findOne({}))?.firstErrorAt, { timeoutMs: 10000, intervalMs: 25 });
        const task1 = await tasksCollection.findOne({});
        expect(task1!.firstErrorAt).toBeTruthy();
        const firstErrorAt1 = task1!.firstErrorAt!;

        // 3. Update doc -> Fail again
        await sourceCollection.updateOne({ _id: docId }, { $set: { val: 2 } });

        // Wait for reconciliation and next failure
        // We need to wait for the task to be re-processed.
        await waitForNextCall();
        // Wait for a run that started after the data change was planned (that resets
        // attempts), not for a retry of the first failure.
        const task2 = await waitUntil(() => tasksCollection.findOne({ updatedAt: { $gt: task1!.updatedAt }, attempts: { $gt: 0 } }), {
            timeoutMs: 10000,
            intervalMs: 25,
        });

        // Should be the SAME firstErrorAt because resetRetriesOnDataChange is false
        expect(task2.firstErrorAt).toEqual(firstErrorAt1);
    });

    it('should respect series retry policy with increasing intervals', async () => {
        // 1st retry after 100ms, 2nd after 300ms
        const policy = { type: 'series', intervals: ['100ms', '300ms'], maxAttempts: 3 };
        const { collection, runTimes } = await setupTestTask('series', policy);

        await collection.insertOne({ status: 'pending' });

        // Verify task failed after maxAttempts
        const task = await waitForFailedTask('retryTask_series_tasks');
        expect(task.attempts).toEqual(3);

        const [delay1, delay2] = getDelays(runTimes);
        expect(delay1).toBeGreaterThanOrEqual(100);
        expect(delay2).toBeGreaterThanOrEqual(300);
    });

    it('should reuse last interval in series retry policy if attempts exceed intervals length', async () => {
        // Series policy: [100ms, 300ms]
        // 1st retry: 100ms
        // 2nd retry: 300ms
        // 3rd retry: 300ms (reused)
        const policy = { type: 'series', intervals: ['100ms', '300ms'], maxAttempts: 4 };
        const { collection, runTimes } = await setupTestTask('series_reuse', policy);

        await collection.insertOne({ status: 'pending' });

        // Verify fail after 4 attempts
        const task = await waitForFailedTask('retryTask_series_reuse_tasks');
        expect(task.attempts).toEqual(4);

        const [delay1, delay2, delay3] = getDelays(runTimes);
        expect(delay1).toBeGreaterThanOrEqual(100);
        expect(delay2).toBeGreaterThanOrEqual(300);
        expect(delay3).toBeGreaterThanOrEqual(300);
    });

    it('should use cron retry policy for scheduled retries', async () => {
        // Use a cron expression that triggers every second
        const policy = { type: 'cron', expression: '* * * * * *', maxAttempts: 2 };
        const { collection, runTimes } = await setupTestTask('cron', policy);

        await collection.insertOne({ status: 'pending' });

        // Verify task failed after maxAttempts
        const task = await waitForFailedTask('retryTask_cron_tasks');
        expect(task.attempts).toEqual(2);

        const toSecond = (time: number) => Math.floor(time / 1000);
        expect(toSecond(runTimes[1])).toBeGreaterThan(toSecond(runTimes[0]));
        const defaultPolicyDelay = 10000;
        expect(runTimes[1] - runTimes[0]).toBeLessThan(defaultPolicyDelay / 2);
    });
});
