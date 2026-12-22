import { ObjectId } from 'mongodb';
import { CODE_REACTIVE_TASK_LOCK_LOST } from '../../src';
import { getNewInstance, waitUntil } from '../testHelpers';

/**
 * Covers the worker's reaction to losing its task lock mid-handler, added in
 * Iter 2. When a slow handler runs past the visibility timeout and another
 * worker claims the task, the CAS renewal detects the steal and the original
 * worker must:
 *   - emit onInfo with CODE_REACTIVE_TASK_LOCK_LOST
 *   - NOT finalize the task record (the new claimant owns it now)
 */
describe('ReactiveTaskWorker - lock lost handling', () => {
    let instance: ReturnType<typeof getNewInstance>;
    const COLLECTION = 'lock_lost_source';

    beforeEach(async () => {
        instance = getNewInstance();
    });

    afterEach(async () => {
        await instance.cleanUpInstance();
    });

    it('emits CODE_REACTIVE_TASK_LOCK_LOST and skips finalize when the lock is stolen', async () => {
        const onInfoCalls: Array<{ code?: string }> = [];

        await instance.initInstance({
            globalsCollection: '_mongodash_locklost_globals',
            visibilityTimeoutMs: 1000,
            onInfo: (info) => {
                const rawCode = info !== null && typeof info === 'object' ? Reflect.get(info as object, 'code') : undefined;
                onInfoCalls.push({ code: typeof rawCode === 'string' ? rawCode : undefined });
            },
            monitoring: { enabled: false },
        });

        const source = instance.mongodash.getCollection(COLLECTION);
        const tasks = instance.mongodash.getCollection(`${COLLECTION}_tasks`);

        const docId = new ObjectId();

        let inHandler = false;
        let releaseHandler!: () => void;
        const handlerGate = new Promise<void>((resolve) => (releaseHandler = resolve));
        await instance.mongodash.reactiveTask({
            collection: COLLECTION,
            task: 'slow-task',
            debounce: 0,
            handler: async () => {
                inHandler = true;
                await handlerGate;
            },
        });

        await source.insertOne({ _id: docId as never });
        await instance.mongodash.startReactiveTasks();

        try {
            await waitUntil(() => inHandler, { message: 'the worker claimed the task' });

            // Simulate another worker stealing the lock by rewriting nextRunAt.
            // The original worker's CAS-based renewal should then fail.
            await tasks.updateOne({ sourceDocId: docId as never }, { $set: { nextRunAt: new Date(Date.now() + 60000) } });

            await waitUntil(() => onInfoCalls.some((c) => c.code === CODE_REACTIVE_TASK_LOCK_LOST), { message: 'the renewal detected the steal' });
        } finally {
            releaseHandler();
        }
        await waitUntil(() => instance.mongodash._scheduler.concurrentRunnerInstance!.activeWorkers === 0, {
            intervalMs: 10,
            message: 'the worker went through its post-handler branch',
        });

        const taskRecord = await tasks.findOne({ sourceDocId: docId as never });
        // The status must NOT be flipped to completed by the original worker,
        // which would clobber the new claimant's state.
        expect(taskRecord?.status).not.toBe('completed');
    }, 20000);
});
