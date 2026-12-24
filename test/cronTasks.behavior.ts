import * as assert from 'assert';
import { noop, times } from 'lodash';
import { Collection } from 'mongodb';
import * as sinon from 'sinon';
import { getNewInstance, wait, waitUntil } from './testHelpers';

// This suite uses real-time polling via waitUntil / waitForNextRun with
// budgets that can equal or slightly exceed Jest's default 5s per-test
// timeout. Raise the Jest timeout once so a genuine failure surfaces the
// informative waitUntil/waitForNextRun message rather than a generic
// Jest timeout.
jest.setTimeout(15_000);

/**
 * Behavior-level cron task tests.
 *
 * Rules:
 *   - NO sinon stubs on Mongo driver methods (findOneAndUpdate/updateOne/…);
 *     the implementation is observed only through the public API and the
 *     persisted document.
 *   - NO sandbox.useFakeTimers + sandbox.clock.tick(Xms); we let real time run
 *     and poll via waitUntil(). Tests stay below a few seconds.
 *   - No assertions on specific internal call counts (e.g. "findOne was called
 *     twice"). Tests assert only observable outcomes (task ran N times,
 *     document state, onInfo/onError events, getCronTasksList output).
 *
 * Scheduling-semantics tests live in cronTasks.scheduling.ts. Internal race
 * regressions (lock prolong, runImmediately revert, DB crash recovery) live
 * in cronTasks.races.regression.ts.
 */
interface TaskDocument {
    _id: string;
    runSince: Date;
    runImmediately: boolean;
    lockedTill: null | Date;
    runLog: { startedAt: Date; finishedAt: Date | null; error: string | null }[];
}

describe('cronTasks - behavior', () => {
    const { mongodash, setOnError, initInstance, cleanUpInstance } = getNewInstance();
    const { cronTask, getCollection, startCronTasks, stopCronTasks } = mongodash;

    let collection: Collection<TaskDocument>;
    let onError: sinon.SinonSpy;
    let taskSeq = 0;
    const nextTaskId = () => `behav-task-${++taskSeq}`;

    const SHORT = 150; // ms – short schedule offset for "eventually runs" tests
    const idlePollMs = 5000; // how long the scheduler sleeps when nothing is due
    const promptMs = 3000; // must stay below idlePollMs, which picks up a missed wake-up
    const DISTANT_FUTURE_MS = 24 * 60 * 60 * 1000;
    const distantFuture = () => new Date(Date.now() + DISTANT_FUTURE_MS);

    beforeAll(async () => {
        await initInstance();
        collection = getCollection<TaskDocument>('cronTasks');
    });

    afterAll(() => cleanUpInstance());

    beforeEach(async () => {
        await collection.deleteMany({});
        onError = sinon.spy();
        setOnError(onError);
        startCronTasks();
    });

    afterEach(() => stopCronTasks());

    async function getDocument(taskId: string): Promise<TaskDocument> {
        const doc = await collection.findOne({ _id: taskId });
        if (!doc) throw new Error(`task ${taskId} not persisted`);
        return doc;
    }

    /**
     * Create a tracked task handler whose run-count, start/finish timestamps
     * and `waitForNextRun()` are observable. The handler optionally delegates
     * to a user callback.
     */
    function makeTask(cb: () => unknown | Promise<unknown> = noop) {
        const taskId = nextTaskId();
        const callTimes: { startedAt: Date; finishedAt: Date }[] = [];
        // Runs that completed without an active waiter. `waitForNextRun()`
        // consumes one of these immediately if present, so callers can
        // register+await in either order without racing. Without this buffer
        // an immediate-schedule task could finish before the waiter is
        // installed, causing a spurious timeout.
        let unconsumedRuns = 0;
        let nextRunResolve: ((value: null) => void) | null = null;
        let nextRunTimer: NodeJS.Timeout | null = null;

        const clearNextRunTimer = () => {
            if (nextRunTimer) {
                clearTimeout(nextRunTimer);
                nextRunTimer = null;
            }
        };

        const handler = sinon.spy(async () => {
            const startedAt = new Date();
            try {
                await cb();
            } finally {
                callTimes.push({ startedAt, finishedAt: new Date() });
                const resolve = nextRunResolve;
                nextRunResolve = null;
                clearNextRunTimer();
                if (resolve) resolve(null);
                else unconsumedRuns += 1;
            }
        });

        const waitForNextRun = (timeoutMs = 5000): Promise<null> => {
            if (unconsumedRuns > 0) {
                unconsumedRuns -= 1;
                return Promise.resolve(null);
            }
            return new Promise((resolve, reject) => {
                nextRunResolve = resolve;
                nextRunTimer = setTimeout(() => {
                    nextRunTimer = null;
                    if (nextRunResolve) {
                        nextRunResolve = null;
                        reject(new Error(`waitForNextRun timed out after ${timeoutMs}ms for ${taskId}`));
                    }
                }, timeoutMs);
            });
        };

        return { taskId, handler, waitForNextRun, callTimes };
    }

    /** Schedule a task to its first run 'afterMs' from now, then the distant future. */
    function runOnceIn(afterMs = 0) {
        let call = 0;
        return () => (call++ === 0 ? new Date(Date.now() + afterMs) : distantFuture());
    }

    /** Schedule to a list of exact dates, then distant future. */
    function scheduleAt(...dates: Date[]) {
        let call = 0;
        return () => (call < dates.length ? dates[call++] : distantFuture());
    }

    /**
     * Proves that the scheduler leaves the other tasks alone: it has just polled
     * with all of them registered, because a due task registered last has run.
     */
    async function waitForSchedulerRound(): Promise<void> {
        const { taskId, handler, waitForNextRun } = makeTask();
        await cronTask(taskId, runOnceIn(), handler);
        await waitForNextRun();
        await waitUntil(async () => (await getDocument(taskId)).lockedTill === null, { message: 'the run is recorded' });
    }

    async function getRunOrderOfWaitingTasks(specs: { name: string; dueForMs?: number; runImmediately?: boolean }[]): Promise<string[]> {
        const order: string[] = [];
        const now = Date.now();
        stopCronTasks();

        const tasks = specs.map(({ name }) => makeTask(() => order.push(name)));
        for (const [i, { dueForMs, runImmediately = false }] of specs.entries()) {
            const { taskId, handler } = tasks[i];
            await cronTask(taskId, distantFuture, handler);
            const runSince = dueForMs === undefined ? distantFuture() : new Date(now - dueForMs);
            await collection.updateOne({ _id: taskId }, { $set: { runSince, runImmediately } });
        }

        startCronTasks();
        await Promise.all(tasks.map((task) => task.waitForNextRun()));
        return order;
    }

    describe('registration', () => {
        it('runs a registered task automatically', async () => {
            const { taskId, handler, waitForNextRun } = makeTask();

            await cronTask(taskId, runOnceIn(), handler);
            await waitForNextRun();

            assert.strictEqual(handler.callCount, 1);
            assert(onError.notCalled);
        });

        it('persists the task document with the expected shape', async () => {
            const { taskId, handler } = makeTask();
            const runAt = new Date('2050-01-01T00:00:00Z');

            await cronTask(taskId, () => runAt, handler);

            assert.deepStrictEqual(await getDocument(taskId), {
                _id: taskId,
                runImmediately: false,
                lockedTill: null,
                runLog: [],
                runSince: runAt,
            });
        });

        it('rejects re-registering the same taskId twice', async () => {
            const { taskId, handler } = makeTask();
            await cronTask(taskId, distantFuture, handler);

            await assert.rejects(() => cronTask(taskId, distantFuture, handler), new RegExp(`The taskId '${taskId}' is already used\\.`));
        });

        it('accepts a task whose document already exists in the DB (another process)', async () => {
            const first = makeTask();
            const second = makeTask();

            await cronTask(first.taskId, distantFuture, first.handler);
            const firstDoc = await getDocument(first.taskId);
            await collection.insertOne({ ...firstDoc, _id: second.taskId });

            // must not throw - another process owns it; we just attach a handler.
            await cronTask(second.taskId, distantFuture, second.handler);
        });

        it('allows registering tasks before init() - they run once init resolves', async () => {
            const instance = getNewInstance();
            try {
                const { taskId, handler } = makeTask();

                const registrationPromise = instance.mongodash.cronTask(taskId, runOnceIn(), handler);

                await wait(150);
                assert.strictEqual(handler.callCount, 0, 'task must not run before init');

                // skipClean=true: outer suite's instance shares the testing
                // DB; we must not drop it mid-run.
                await instance.initInstance({}, true);
                await registrationPromise;
                await waitUntil(() => handler.callCount >= 1, { message: 'task runs once init resolves' });

                assert.strictEqual(handler.callCount, 1);
            } finally {
                await instance.cleanUpInstance();
            }
        });

        it('a newly registered task starts promptly after the current one finishes', async () => {
            let second: ReturnType<typeof makeTask>;

            const first = makeTask(async () => {
                second = makeTask();
                await cronTask(second.taskId, runOnceIn(), second.handler);
                await wait(50);
            });

            await cronTask(first.taskId, runOnceIn(), first.handler);
            await first.waitForNextRun();
            await second!.waitForNextRun();

            const gap = second!.callTimes[0].startedAt.getTime() - first.callTimes[0].finishedAt.getTime();
            assert(gap >= 0, `second must start after first finished (gap: ${gap}ms)`);
            assert(gap < idlePollMs / 2, `second must not wait for the idle poll (gap: ${gap}ms)`);
        });

        it.each(times(3, String))('a newly registered task starts promptly when idle [%i]', async () => {
            const first = makeTask(() => wait(50));
            const firstRun = first.waitForNextRun();
            await cronTask(first.taskId, runOnceIn(), first.handler);
            await firstRun;

            // let the loop settle into idle
            await waitUntil(async () => (await getDocument(first.taskId)).lockedTill === null, { message: 'the first run is recorded' });
            await wait(100);

            const second = makeTask(() => wait(50));
            const secondRun = second.waitForNextRun(promptMs);
            await cronTask(second.taskId, runOnceIn(), second.handler);
            await secondRun;

            assert.strictEqual(first.handler.callCount, 1);
            assert.strictEqual(second.handler.callCount, 1);
        });
    });

    describe('runImmediately flag', () => {
        // The preferred public way to set runImmediately is scheduleCronTaskImmediately(),
        // which both flips the flag and wakes the scheduler. The raw-flag flow
        // (another process writes runImmediately:true directly to the DB) is
        // exercised by the precedence test below.
        it('runImmediately tasks take precedence over runSince-scheduled ones', async () => {
            const order = await getRunOrderOfWaitingTasks([
                { name: 'late', dueForMs: 1000 },
                { name: 'immediate', runImmediately: true },
                { name: 'early', dueForMs: 2000 },
            ]);

            assert.deepStrictEqual(order, ['immediate', 'early', 'late']);
        });
    });

    describe('task processing', () => {
        it('starts a task close to its scheduled time', async () => {
            const { taskId, handler, callTimes } = makeTask();
            const dueDates: Date[] = [];
            const threeTimes = () => {
                if (dueDates.length === 3) return distantFuture();
                dueDates.push(new Date(Date.now() + 400));
                return dueDates[dueDates.length - 1];
            };

            await cronTask(taskId, threeTimes, handler);
            await waitUntil(() => callTimes.length === 3, { timeoutMs: 14_000, message: 'three runs' });

            const drifts = dueDates.map((dueDate, i) => callTimes[i].startedAt.getTime() - dueDate.getTime());
            // A scheduler that misses the due time is late in every run, a busy machine only in some.
            const smallestDrift = Math.min(...drifts);
            assert(smallestDrift >= 0, `task started too early (drifts ${drifts}ms)`);
            assert(smallestDrift < idlePollMs / 2, `task must not wait for the idle poll (drifts ${drifts}ms)`);
        });

        it('persists a runLog with up to 5 entries in most-recent-first order', async () => {
            const dates = [0, 100, 200, 300, 400, 500, 600].map((offset) => new Date(Date.now() + offset));
            const { taskId, handler, callTimes } = makeTask(() => wait(20));

            await cronTask(taskId, scheduleAt(...dates), handler);
            await waitUntil(() => callTimes.length >= dates.length, { timeoutMs: 5000, message: 'all runs executed' });
            await waitUntil(async () => (await getDocument(taskId)).lockedTill === null, { message: 'the last run is recorded' });

            const doc = await getDocument(taskId);
            assert.strictEqual(doc.runLog.length, 5, 'runLog keeps only last 5 entries');
            const startedAts = doc.runLog.map((e) => e.startedAt.getTime());
            for (let i = 1; i < startedAts.length; i++) {
                assert(startedAts[i - 1] >= startedAts[i], 'runLog sorted most-recent-first');
            }
            doc.runLog.forEach((entry) => {
                assert(entry.finishedAt, 'every entry has finishedAt');
                assert(entry.startedAt.getTime() <= entry.finishedAt!.getTime());
            });
        });

        it('prefers tasks with earlier runSince', async () => {
            const order = await getRunOrderOfWaitingTasks([
                { name: 'mid', dueForMs: 2000 },
                { name: 'early', dueForMs: 3000 },
                { name: 'late', dueForMs: 1000 },
            ]);

            assert.deepStrictEqual(order, ['early', 'mid', 'late']);
        });

        it('locks a processed task for a reasonable duration (~5 minutes)', async () => {
            const lockTaskTime = 5 * 60 * 1000;
            let docDuringRun: TaskDocument;
            const { taskId, handler, callTimes, waitForNextRun } = makeTask(async () => {
                docDuringRun = await getDocument(taskId);
            });

            const registeredAt = Date.now();
            await cronTask(taskId, runOnceIn(), handler);
            await waitForNextRun();

            const lockedTill = docDuringRun!.lockedTill!.getTime();
            assert(lockedTill >= registeredAt + lockTaskTime);
            assert(lockedTill <= callTimes[0].startedAt.getTime() + lockTaskTime);
        });

        it('records a thrown error in runLog and invokes onError', async () => {
            const errMsg = 'boom';
            const { taskId, handler, waitForNextRun } = makeTask(() => {
                throw new Error(errMsg);
            });

            await cronTask(taskId, runOnceIn(), handler);
            await waitForNextRun();
            await waitUntil(() => onError.callCount >= 1, { message: 'onError fired' });

            const doc = await getDocument(taskId);
            assert.strictEqual(doc.runLog.length, 1);
            assert(new RegExp(errMsg).test(doc.runLog[0].error!));
            assert.strictEqual(onError.callCount, 1);
            assert.strictEqual((onError.firstCall.args[0] as Error).message, errMsg);
        });

        it('ignores task documents that exist in the DB but are not registered in this instance', async () => {
            const registered = makeTask();
            await cronTask(registered.taskId, runOnceIn(SHORT), registered.handler);
            await registered.waitForNextRun();

            // insert a sibling "legacy" doc that no handler in this process owns
            const orphanId = 'orphan-task-id';
            const regDoc = await waitUntil(() => collection.findOne({ _id: registered.taskId, lockedTill: null }), { message: 'the run is recorded' });
            const orphanDoc = { ...regDoc, _id: orphanId, runSince: new Date(Date.now() - 1000) };
            await collection.insertOne(orphanDoc);

            await waitForSchedulerRound(); // the orphan is due longer, it would run first
            const orphanAfter = await collection.findOne({ _id: orphanId });
            assert.deepStrictEqual(orphanAfter, orphanDoc, 'orphan document must not be touched');
        }, 25000);
    });

    describe('stopCronTasks / startCronTasks lifecycle', () => {
        const waitUntilDueAndUnlocked = (taskId: string) =>
            waitUntil(() => collection.findOne({ _id: taskId, lockedTill: null, runSince: { $lte: new Date() } }), { message: 'the task is due' });

        it('stops executing tasks after stopCronTasks()', async () => {
            const { taskId, handler, waitForNextRun } = makeTask();
            await cronTask(taskId, () => new Date(Date.now() + 50), handler);
            await waitForNextRun();
            await waitForNextRun();

            stopCronTasks();
            await waitUntilDueAndUnlocked(taskId); // a run that was in flight is over
            const runsBeforeStop = handler.callCount;
            await wait(500); // would normally allow several more runs

            assert.strictEqual(handler.callCount, runsBeforeStop, 'no new runs after stopCronTasks');
        }, 20000);

        it('does not run tasks registered while stopped', async () => {
            stopCronTasks();
            const { taskId, handler } = makeTask();

            await cronTask(taskId, runOnceIn(), handler);
            await waitUntilDueAndUnlocked(taskId);
            await wait(200);

            assert.strictEqual(handler.callCount, 0);
        });

        it('can be restarted with startCronTasks() after a stop', async () => {
            stopCronTasks();
            const { taskId, handler, waitForNextRun } = makeTask();
            await cronTask(taskId, runOnceIn(), handler);
            await waitUntilDueAndUnlocked(taskId);
            assert.strictEqual(handler.callCount, 0);

            startCronTasks();
            await waitForNextRun();
            assert.strictEqual(handler.callCount, 1);
        });
    });

    describe('runCronTask (explicit on-demand execution)', () => {
        it('runs the task now and awaits its completion', async () => {
            const { taskId, handler } = makeTask(() => wait(50));
            await cronTask(taskId, distantFuture, handler);
            await waitForSchedulerRound();
            assert.strictEqual(handler.callCount, 0);

            await mongodash.runCronTask(taskId);
            assert.strictEqual(handler.callCount, 1);

            await mongodash.runCronTask(taskId);
            assert.strictEqual(handler.callCount, 2);
        });

        it('propagates handler errors to the caller', async () => {
            let shouldThrow = false;
            const { taskId, handler } = makeTask(() => {
                if (shouldThrow) throw new Error('some error');
            });
            await cronTask(taskId, distantFuture, handler);

            await mongodash.runCronTask(taskId);

            shouldThrow = true;
            await assert.rejects(() => mongodash.runCronTask(taskId), /some error/);
            assert.strictEqual(handler.callCount, 2);
        });

        it('rejects an unknown taskId', async () => {
            await assert.rejects(() => mongodash.runCronTask('does-not-exist'), /Cannot run unknown task 'does-not-exist'\./);
        });

        it('rejects being called from inside a running task (use scheduleCronTaskImmediately instead)', async () => {
            const outer = makeTask();
            const caller = makeTask(async () => {
                await mongodash.runCronTask(outer.taskId);
            });

            await cronTask(outer.taskId, distantFuture, outer.handler);
            await cronTask(caller.taskId, runOnceIn(), caller.handler);
            await caller.waitForNextRun();
            await waitUntil(() => onError.callCount >= 1, { message: 'runCronTask-in-task rejected' });

            const thrown = onError.firstCall.args[0] as Error;
            assert.strictEqual(
                thrown.message,
                'It is not possible to call runCronTask inside another running task. Use the scheduleCronTaskImmediately() function instead.',
            );
            assert.strictEqual(outer.handler.callCount, 0, 'inner run was prevented');
        });

        it('works even after stopCronTasks()', async () => {
            const { taskId, handler } = makeTask();
            await cronTask(taskId, distantFuture, handler);
            stopCronTasks();

            await mongodash.runCronTask(taskId);

            assert.strictEqual(handler.callCount, 1);
        });

        it('rejects if the task document does not exist in the DB', async () => {
            const { taskId, handler } = makeTask();
            await cronTask(taskId, distantFuture, handler);

            await collection.deleteOne({ _id: taskId });

            await assert.rejects(() => mongodash.runCronTask(taskId), /The task document not found or is locked right now\./);
            assert.strictEqual(handler.callCount, 0);
        });

        it('rejects if the task is currently locked by another instance', async () => {
            const other = getNewInstance();
            try {
                await other.initInstance({}, true);
                const { taskId, handler } = makeTask(async () => {
                    // Detach the sync stack so runCronTask's stack-trace-based
                    // nested-call guard (src/cronTasks.ts:209) does not fire.
                    // We want the DB-lock error, not the nested-call error.
                    await wait(0);
                    await assert.rejects(() => other.mongodash.runCronTask(taskId), /The task document not found or is locked right now\./);
                });

                await mongodash.cronTask(taskId, distantFuture, handler);
                await other.mongodash.cronTask(taskId, distantFuture, handler);

                await mongodash.runCronTask(taskId);
            } finally {
                await other.cleanUpInstance();
            }
        });
    });

    describe('scheduleCronTaskImmediately', () => {
        it('wakes the scheduler and runs the task promptly', async () => {
            const { taskId, handler, waitForNextRun } = makeTask();
            await cronTask(taskId, distantFuture, handler);
            await waitForSchedulerRound();
            assert.strictEqual(handler.callCount, 0);

            await mongodash.scheduleCronTaskImmediately(taskId);
            await waitForNextRun(promptMs);

            assert.strictEqual(handler.callCount, 1);
            assert.strictEqual((await getDocument(taskId)).runImmediately, false, 'flag cleared after execution');

            // does not re-fire
            await waitForSchedulerRound();
            assert.strictEqual(handler.callCount, 1);
        }, 28000);

        it('flips runImmediately for a task whose DB document was created by another instance', async () => {
            const owned1 = makeTask();
            const remote = makeTask();
            const owned2 = makeTask();

            await cronTask(owned1.taskId, distantFuture, owned1.handler);
            await cronTask(owned2.taskId, distantFuture, owned2.handler);
            await collection.insertOne({
                ...(await getDocument(owned1.taskId)),
                _id: remote.taskId,
            });

            await mongodash.scheduleCronTaskImmediately(remote.taskId);

            assert.strictEqual((await getDocument(owned1.taskId)).runImmediately, false);
            assert.strictEqual((await getDocument(owned2.taskId)).runImmediately, false);
            assert.strictEqual((await getDocument(remote.taskId)).runImmediately, true);
        });

        it('rejects when no document exists for the taskId', async () => {
            const unknownId = nextTaskId();
            await assert.rejects(() => mongodash.scheduleCronTaskImmediately(unknownId), new RegExp(`No task with id "${unknownId}" is registered\\.`));
        });
    });

    describe('onInfo + cronTaskCaller correlation', () => {
        it('emits lifecycle events and runs each execution inside the configured wrapper', async () => {
            const instance = getNewInstance();
            try {
                const correlator = await import('correlation-id');
                const dates = times(3, (i) => new Date(Date.now() + 50 + i * 50));
                const events: { kind: 'info' | 'task'; taskId?: string; code?: string; correlationId?: string }[] = [];
                const onInfo = sinon.spy((info: { taskId?: string; code?: string }) => {
                    events.push({ kind: 'info', taskId: info.taskId, code: info.code, correlationId: correlator.getId() });
                });

                await instance.initInstance(
                    {
                        cronTaskCaller: correlator.withId,
                        onInfo,
                    },
                    true, // skipClean: outer suite shares the testing DB
                );

                const taskId = `corr-${++taskSeq}`;
                let call = 0;
                const handler = sinon.spy(async () => {
                    events.push({ kind: 'task', taskId, correlationId: correlator.getId() });
                });

                await instance.mongodash.cronTask(taskId, () => (call < dates.length ? dates[call++] : new Date(Date.now() + DISTANT_FUTURE_MS)), handler);
                await waitUntil(() => handler.callCount >= dates.length, { timeoutMs: 5000, message: 'all scheduled runs completed' });
                await waitUntil(() => events.filter((e) => e.code === 'cronTaskScheduled').length >= dates.length, { message: 'all runs rescheduled' });

                // Each of the 3 runs must carry a distinct correlation id,
                // and the handler event for a run shares that id with the
                // preceding 'started'/'finished'/'scheduled' info events.
                const taskLifecycleEvents = events.filter((e) => e.taskId === taskId);
                const runGroups: string[][] = [];
                let current: string[] = [];
                taskLifecycleEvents.forEach((e) => {
                    if (e.code === 'cronTaskStarted') {
                        if (current.length) runGroups.push(current);
                        current = [];
                    }
                    if (e.correlationId) current.push(e.correlationId);
                });
                if (current.length) runGroups.push(current);

                assert.strictEqual(runGroups.length, 3, 'one lifecycle group per run');
                runGroups.forEach((group, i) => {
                    const uniqueInGroup = new Set(group);
                    assert.strictEqual(uniqueInGroup.size, 1, `run ${i} lifecycle share a single correlation id`);
                });
                const runIds = runGroups.map((g) => g[0]);
                assert.strictEqual(new Set(runIds).size, 3, 'correlation ids differ between runs');
            } finally {
                await instance.cleanUpInstance();
            }
        });
    });

    it.each([
        ['back', -60 * 60 * 1000, 'cronTaskFinished'],
        ['forward', 60 * 60 * 1000, 'cronTaskFailed'],
    ])('reports the real duration of a run when the clock is set %s meanwhile', async (_name, correction, expectedCode) => {
        const instance = getNewInstance();
        const durations: unknown[] = [];
        await instance.initInstance({
            runCronTasks: false,
            onInfo: ({ code, duration }) => void (code === expectedCode && durations.push(duration)),
        });
        const { now } = Date;
        try {
            await instance.mongodash.cronTask('task', '30d', async () => {
                Date.now = () => now() + correction;
                if (expectedCode === 'cronTaskFailed') throw new Error('failed');
            });
            await instance.mongodash.runCronTask('task').catch(noop);

            expect(durations).toEqual([expect.any(Number)]);
            expect(durations[0]).toBeGreaterThanOrEqual(0);
            expect(durations[0]).toBeLessThan(10_000);
        } finally {
            Date.now = now;
            await instance.cleanUpInstance();
        }
    });

    it('reads the tasks only from the primary when the client prefers secondaries', async () => {
        const instance = getNewInstance();
        const modes: string[] = [];
        try {
            const clientOptions = { readPreference: 'secondaryPreferred', monitorCommands: true } as const;
            await instance.initInstance({ clientOptions, collectionFactory: null }, true);
            instance.mongodash.getMongoClient().on('commandStarted', ({ command }) => {
                if ([command.find, command.aggregate].includes('cronTasks')) modes.push(command.$readPreference?.mode ?? 'primary');
            });

            await instance.mongodash.cronTask(nextTaskId(), distantFuture, noop);
            await waitUntil(() => modes.length > 0, { message: 'the scheduler looked for the next task' });
            await instance.mongodash.getCronTasksList();

            assert.deepStrictEqual([...new Set(modes)], ['primary']);
        } finally {
            await instance.cleanUpInstance();
        }
    });
});
