import { ReactiveTaskReconciler } from '../../src/reactiveTasks/ReactiveTaskReconciler';
import { CODE_REACTIVE_TASK_PLANNER_RECONCILIATION_FINISHED } from '../../src/reactiveTasks/ReactiveTaskTypes';
import { getNewInstance, Instance } from '../testHelpers';

/**
 * Deterministic unit tests: the reconciler is instantiated directly with stub
 * dependencies, so every branch is driven by plain function calls (no change
 * streams, no timing). Only the performPeriodicCleanup block needs a real DB,
 * because it goes through the real withLock.
 */

type AnyFn = jest.Mock;

function makeEntry(aggregateImpl?: () => unknown, taskNames = ['t1']) {
    return {
        sourceCollection: {
            collectionName: 'sourceColl',
            aggregate: jest.fn(aggregateImpl as any),
        },
        tasksCollection: { collectionName: 'tasksColl' },
        tasks: new Map(taskNames.map((task) => [task, { task, filter: { [task]: 1 }, storedConfig: { filter: task, watchProjection: '{}' } }])),
    };
}

function buildReconciler(options: {
    entries?: ReturnType<typeof makeEntry>[];
    findOne?: AnyFn;
    updateState?: AnyFn;
    getNextCleanupDate?: (date?: Date) => Date;
    ReconcilerClass?: typeof ReactiveTaskReconciler;
}) {
    const findOne = options.findOne ?? jest.fn().mockResolvedValue(null);
    const updateState = options.updateState ?? jest.fn().mockResolvedValue(undefined);
    const entries = options.entries ?? [];
    const registry = {
        getAllTasks: () => [],
        getAllEntries: jest.fn(() => entries),
    };
    const ops = { executePlanningPipeline: jest.fn().mockResolvedValue({ refusedDocuments: [], unfinishedTasks: [], unreadableIds: [] }) };
    const onInfo = jest.fn();
    const onError = jest.fn();
    const ReconcilerClass = options.ReconcilerClass ?? ReactiveTaskReconciler;
    const reconciler = new ReconcilerClass(
        'unit-instance',
        { findOne } as any,
        registry as any,
        ops as any,
        onInfo,
        {
            batchSize: 5,
            batchIntervalMs: 10,
            minBatchIntervalMs: 10,
            getNextCleanupDate: options.getNextCleanupDate ?? ((date?: Date) => new Date((date?.getTime() ?? 0) + 1)),
        },
        updateState,
        onError,
    );
    return { reconciler, registry, ops, onInfo, onError, findOne, updateState };
}

const finishedEmitted = (onInfo: AnyFn) => onInfo.mock.calls.some((call) => call[0]?.code === CODE_REACTIVE_TASK_PLANNER_RECONCILIATION_FINISHED);

describe('ReactiveTaskReconciler (unit)', () => {
    describe('reconcile', () => {
        it('stops before touching a collection when shouldStop is already true', async () => {
            const entry = makeEntry();
            const { reconciler, onInfo, onError } = buildReconciler({ entries: [entry] });

            await reconciler.reconcile(() => true);

            expect(entry.sourceCollection.aggregate).not.toHaveBeenCalled();
            expect(finishedEmitted(onInfo)).toBe(false);
            expect(onError).not.toHaveBeenCalled();
        });

        it('suppresses a client-closed error when a stop was requested (shutdown race)', async () => {
            let stopRequested = false;
            const entry = makeEntry(() => {
                stopRequested = true;
                const err = new Error('client was closed');
                err.name = 'MongoClientClosedError';
                throw err;
            });
            const { reconciler, onInfo, onError, updateState } = buildReconciler({ entries: [entry] });

            await reconciler.reconcile(() => stopRequested);

            expect(onError).not.toHaveBeenCalled();
            expect(finishedEmitted(onInfo)).toBe(false);
            expect(updateState).not.toHaveBeenCalled();
        });

        it('surfaces a scan error once and does not say that the run is complete', async () => {
            const scanError = new Error('aggregate blew up');
            const entry = makeEntry(() => {
                throw scanError;
            });
            const { reconciler, onInfo, onError } = buildReconciler({ entries: [entry] });

            await expect(reconciler.reconcile(() => false)).resolves.toBe(false);
            await expect(reconciler.reconcile(() => false)).resolves.toBe(false);

            expect(onError.mock.calls).toEqual([[scanError]]);
            expect(finishedEmitted(onInfo)).toBe(false);
        });

        it('keeps the scan due when the state cannot be read', async () => {
            const { reconciler } = buildReconciler({ findOne: jest.fn().mockRejectedValue(new Error('no connection')) });

            await expect(reconciler.reconcile(() => false)).rejects.toThrow('no connection');

            expect(reconciler.isScanDue).toBe(true);
        });

        it('surfaces a non-client-closed error even when a stop was requested', async () => {
            let stopRequested = false;
            const scanError = new Error('genuine failure');
            const entry = makeEntry(() => {
                stopRequested = true;
                throw scanError;
            });
            const { reconciler, onError } = buildReconciler({ entries: [entry] });

            await reconciler.reconcile(() => stopRequested);

            expect(onError).toHaveBeenCalledWith(scanError);
        });

        it('preserves the checkpoint when a stop arrives during batch processing', async () => {
            let stopRequested = false;
            const entry = makeEntry(() => ({
                // The cursor completes empty, but requesting a stop while it was
                // open must skip the "mark reconciled" phase entirely.
                hasNext: jest.fn(async () => {
                    stopRequested = true;
                    return false;
                }),
            }));
            const { reconciler, onInfo, onError, updateState } = buildReconciler({ entries: [entry] });

            await reconciler.reconcile(() => stopRequested);

            expect(updateState).not.toHaveBeenCalled();
            expect(finishedEmitted(onInfo)).toBe(false);
            expect(onError).not.toHaveBeenCalled();
        });

        describe('when the first reply takes longer than the client waits', () => {
            const timeout = Object.assign(new Error('connection 5 to 127.0.0.1:27017 timed out'), { name: 'MongoNetworkTimeoutError' });
            const createCursor = (...results: (number | Error)[]) => ({
                hasNext: async () => {
                    if (results[0] instanceof Error) throw results[0];
                    return results.length > 0;
                },
                next: async () => ({ _id: results.shift() }),
                close: async () => {},
            });
            const getStages = (entry: ReturnType<typeof makeEntry>) =>
                entry.sourceCollection.aggregate.mock.calls.map(([pipeline]) => pipeline.map((stage: object) => Object.keys(stage)[0]).join());

            it('reads the ids of all the documents, and planning checks the filter', async () => {
                const entry = makeEntry();
                entry.sourceCollection.aggregate.mockReturnValueOnce(createCursor(timeout)).mockReturnValueOnce(createCursor(1, 2));
                const { reconciler, ops, onError } = buildReconciler({ entries: [entry] });

                await expect(reconciler.reconcile(() => false)).resolves.toBe(true);

                expect(getStages(entry)).toEqual(['$match,$sort,$project', '$sort,$project']);
                expect(ops.executePlanningPipeline.mock.calls.map(([, ids]) => ids)).toEqual([[1, 2]]);
                expect(onError).not.toHaveBeenCalled();
            });

            it('goes on later from the checkpoint when some documents were planned already', async () => {
                const entry = makeEntry();
                entry.sourceCollection.aggregate.mockReturnValueOnce(createCursor(1, 2, 3, 4, 5, timeout));
                const { reconciler, onError } = buildReconciler({ entries: [entry] });

                await expect(reconciler.reconcile(() => false)).resolves.toBe(false);

                expect(getStages(entry)).toEqual(['$match,$sort,$project']);
                expect(onError.mock.calls).toEqual([[timeout]]);
            });

            it('tries it once per scan', async () => {
                const entry = makeEntry(() => createCursor(timeout));
                const { reconciler, onError } = buildReconciler({ entries: [entry] });

                await expect(reconciler.reconcile(() => false)).resolves.toBe(false);

                expect(getStages(entry)).toEqual(['$match,$sort,$project', '$sort,$project']);
                expect(onError.mock.calls).toEqual([[timeout]]);
            });
        });

        it('still reports completion when the lastReconciledAt write fails (best effort)', async () => {
            const updateState = jest.fn().mockRejectedValue(new Error('meta write failed'));
            const { reconciler, onInfo, onError } = buildReconciler({ entries: [], updateState });

            await expect(reconciler.reconcile(() => false)).resolves.toBe(true);

            expect(finishedEmitted(onInfo)).toBe(true);
            expect(onError).not.toHaveBeenCalled();
        });
    });

    describe('markAsUnreconciled', () => {
        it('is a no-op for an empty task list', async () => {
            const { reconciler, updateState } = buildReconciler({});
            await reconciler.markAsUnreconciled([]);
            expect(updateState).not.toHaveBeenCalled();
        });

        it('unsets the reconciliation flag and the checkpoint of each task', async () => {
            const { reconciler, updateState } = buildReconciler({});
            await reconciler.markAsUnreconciled(['a', 'b']);
            const $unset = { 'reconciliation.a': '', 'reconciliation.b': '', 'reconciliationState.a': '', 'reconciliationState.b': '' };
            expect(updateState).toHaveBeenCalledWith({ $unset }, undefined);
        });
    });

    describe('with a task that MongoDB refuses for many documents', () => {
        const FAILURE = { task: 't1', error: Object.assign(new Error('refused'), { code: 2 }) };
        const SECOND = 1000;
        const createCursor = () => {
            const documents = [{ _id: 1 }];
            return { hasNext: async () => documents.length > 0, next: async () => documents.shift(), close: async () => {} };
        };
        let realTime: number;

        beforeEach(() => {
            realTime = 0;
            jest.spyOn(process, 'uptime').mockImplementation(() => realTime / 1000);
        });
        afterEach(() => jest.restoreAllMocks());

        function build(durationMs: number) {
            const entries = [makeEntry(createCursor, ['t1', 't2'])];
            const reconciled: Record<string, boolean> = {};
            const updateState = jest.fn(async ({ $set = {}, $unset = {} }: Record<string, object>) => {
                Object.keys($set).forEach((key) => key.startsWith('reconciliation.') && (reconciled[key.split('.')[1]] = true));
                Object.keys($unset).forEach((key) => delete reconciled[key.replace('reconciliation.', '')]);
            });
            const built = buildReconciler({ entries, updateState, findOne: jest.fn(async () => ({ reconciliation: reconciled })) });
            const scans: string[] = [];
            built.ops.executePlanningPipeline.mockImplementation(async (_: string, __: unknown[], { allowedTaskNames, isPatient }: any) => {
                const [task] = allowedTaskNames;
                scans.push(`${task}${isPatient ? ' patiently' : ''}`);
                if (isPatient) realTime += durationMs;
                return { refusedDocuments: [], unfinishedTasks: task === 't1' && !isPatient ? [FAILURE] : [], unreadableIds: [] };
            });
            return { ...built, scans, reconcile: () => built.reconciler.reconcile(() => false), reconciled };
        }

        it('scans for the other tasks first, and then patiently for this one', async () => {
            const { reconciler, reconcile, scans, reconciled } = build(SECOND);

            expect(await reconcile()).toBe(false);
            expect(scans).toEqual(['t1', 't2']);
            expect(reconciled).toEqual({ t2: true });
            expect(reconciler.isScanDue).toBe(true);

            await reconciler.markAsUnreconciled(['t2']);
            expect(await reconcile()).toBe(true);
            expect(scans.slice(2)).toEqual(['t2', 't1 patiently']);
            expect(reconciler.isScanDue).toBe(false);
        });

        it.each([
            [SECOND, 10 * SECOND],
            [600 * SECOND, 600 * SECOND],
        ])('rests after a scan of %i ms for %i ms, and scans for the other tasks meanwhile', async (durationMs, restMs) => {
            const { reconciler, reconcile, scans, reconciled } = build(durationMs);
            await reconcile();
            await reconcile();
            const scannedAt = realTime;

            await reconciler.requireScan([FAILURE]);
            await reconciler.markAsUnreconciled(['t2']);
            expect(reconciler.isScanDue).toBe(false);
            scans.length = 0;
            expect(await reconcile()).toBe(false);
            expect(scans).toEqual(['t2']);
            expect(reconciled).toEqual({ t2: true });

            realTime = scannedAt + restMs - 1;
            expect(reconciler.isScanDue).toBe(false);
            realTime = scannedAt + restMs;
            expect(reconciler.isScanDue).toBe(true);
            expect(await reconcile()).toBe(true);
            expect(scans).toEqual(['t2', 't1 patiently']);
        });

        it('reports each cause once an hour until a scan meets no such document', async () => {
            const { reconciler, reconcile, onError, ops } = build(SECOND);
            await reconcile();
            await reconciler.requireScan([FAILURE]);
            await reconciler.noteRefusedDocuments([{ ...FAILURE, docId: 5 }]);
            expect(onError.mock.calls.map(([error]) => error.message)).toEqual([expect.stringMatching(/^MongoDB refuses many documents .* 't1' \(refused\)/)]);

            realTime = 3600 * SECOND;
            await reconciler.noteRefusedDocuments([{ ...FAILURE, docId: { a: 5 } }]);
            expect(onError.mock.calls[1][0].message).toMatch(/^MongoDB refuses some documents .* 't1' \(document { a: 5 }: refused\)/);

            ops.executePlanningPipeline.mockResolvedValue({ refusedDocuments: [], unfinishedTasks: [], unreadableIds: [] });
            await reconciler.markAsUnreconciled(['t1']);
            realTime = 3700 * SECOND;
            await reconcile();
            await reconciler.noteRefusedDocuments([{ ...FAILURE, docId: 5 }]);
            expect(onError).toHaveBeenCalledTimes(3);
        });

        it('removes the mark of the scan only after the progress of a running scan is stored', async () => {
            const writes: string[] = [];
            let finishProgress = () => {};
            const { reconciler, reconcile, updateState } = build(SECOND);
            updateState.mockImplementation((update: any) => {
                writes.push(Object.keys(update)[0]);
                return writes.length === 1 ? new Promise<any>((resolve) => (finishProgress = () => resolve({}))) : Promise.resolve({});
            });
            const scanning = reconcile();
            while (writes.length === 0) await new Promise(setImmediate);

            const marking = reconciler.requireScan([{ ...FAILURE, task: 't2' }]);
            await new Promise(setImmediate);
            expect(writes).toEqual(['$set']);
            finishProgress();
            await marking;
            expect(writes[1]).toBe('$unset');
            await scanning;
        });

        it('does not use a checkpoint that was read before the scan became missing again', async () => {
            const { reconciler, findOne } = build(SECOND);
            const entry = makeEntry(createCursor);
            const { reconciler: single } = buildReconciler({ entries: [entry], findOne });
            findOne.mockResolvedValue({ reconciliationState: { t1: { lastId: 5, updatedAt: new Date() } } } as any);
            const getFirstStage = () => (entry.sourceCollection.aggregate.mock.lastCall as any)[0][0];

            await single.reconcile(() => false);
            expect(getFirstStage()).toEqual({ $match: { $expr: { $gt: ['$_id', { $literal: 5 }] } } });
            await single.markAsUnreconciled(['t1']);
            await single.reconcile(() => false);
            expect(getFirstStage()).toEqual({ $match: { t1: 1 } });
            expect(reconciler.isScanDue).toBe(false);
        });
    });

    describe('performPeriodicCleanup (uses real withLock)', () => {
        let instance: Instance;
        let ReconcilerClass: typeof ReactiveTaskReconciler;

        beforeEach(async () => {
            instance = getNewInstance();
            // Re-required after the module reset so it shares the freshly
            // initialized getMongoClient/withLock module instances.
            ReconcilerClass = require('../../src/reactiveTasks/ReactiveTaskReconciler').ReactiveTaskReconciler;
            await instance.initInstance();
        });

        afterEach(async () => {
            await instance.cleanUpInstance();
        });

        it('skips the cleanup when the fresh lastCleanupAt read under the lock says it already ran', async () => {
            const findOne = jest
                .fn()
                // Pre-lock read: the first cleanup is due -> proceed into the lock.
                .mockResolvedValueOnce({ cleanupPlannedAt: new Date(0) })
                // Fresh read under the lock: cleaned up moments ago.
                .mockResolvedValueOnce({ lastCleanupAt: new Date() });
            const getNextCleanupDate = (date?: Date) => new Date(date!.getTime() + 3_600_000);
            const { reconciler, registry, updateState } = buildReconciler({ findOne, getNextCleanupDate, ReconcilerClass });

            await reconciler.performPeriodicCleanup(() => false);

            expect(registry.getAllEntries).not.toHaveBeenCalled();
            expect(updateState).not.toHaveBeenCalled();

            // The fresh next-run time must be cached: an immediate second call
            // takes the fast path without another DB read.
            await reconciler.performPeriodicCleanup(() => false);
            expect(findOne).toHaveBeenCalledTimes(2);
        });

        it('reports an error thrown inside the locked section', async () => {
            const findOne = jest
                .fn()
                .mockResolvedValueOnce({ cleanupPlannedAt: new Date(0) })
                .mockRejectedValueOnce(new Error('fresh read failed'));
            const getNextCleanupDate = () => new Date(0);
            const { reconciler, registry, updateState, onError } = buildReconciler({ findOne, getNextCleanupDate, ReconcilerClass });

            await expect(reconciler.performPeriodicCleanup(() => false)).resolves.toBeUndefined();

            expect(onError.mock.calls.map(([error]) => error.message)).toEqual(['fresh read failed']);
            expect(registry.getAllEntries).not.toHaveBeenCalled();
            expect(updateState).not.toHaveBeenCalled();
        });
    });
});
