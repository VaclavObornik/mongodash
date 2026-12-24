import * as assert from 'assert';
import { noop, times } from 'lodash';
import { Collection } from 'mongodb';
import * as sinon from 'sinon';
import { getNewInstance, wait, waitUntil } from './testHelpers';
import { distantFuture, runOnceIn, TaskDocument } from './testHelpersCron';

// Longer than the limits of waitUntil(), so that a failure shows its message.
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

    function makeTask(callback: () => unknown = noop) {
        const taskId = nextTaskId();
        const callTimes: { startedAt: Date; finishedAt: Date }[] = [];
        const handler = sinon.spy(async () => {
            const startedAt = new Date();
            try {
                await callback();
            } finally {
                callTimes.push({ startedAt, finishedAt: new Date() });
            }
        });

        let awaitedRuns = 0;
        /** The first call waits for the first run, the second call for the second run, and so on. */
        const waitForNextRun = (timeoutMs = 5000) => {
            const run = ++awaitedRuns;
            return waitUntil(() => callTimes.length >= run, { timeoutMs, intervalMs: 10, message: `run ${run} of ${taskId} has ended` });
        };

        return { taskId, handler, waitForNextRun, callTimes };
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

        it('leaves the stored state of a task alone, for example when another process runs it', async () => {
            const { taskId, handler } = makeTask();
            const stored = {
                _id: taskId,
                runSince: new Date('2050-01-01'),
                runImmediately: true,
                lockedTill: new Date(Date.now() + 60_000),
                runLog: [{ startedAt: new Date(), finishedAt: null, error: null }],
            };
            await collection.insertOne(stored);

            await cronTask(taskId, '1d', handler);

            assert.deepStrictEqual(await getDocument(taskId), stored);
        });

        it('allows registering tasks before init() - they run once init resolves', async () => {
            const instance = getNewInstance();
            try {
                const { taskId, handler } = makeTask();

                const registrationPromise = instance.mongodash.cronTask(taskId, runOnceIn(), handler);

                await wait(150);
                assert.strictEqual(handler.callCount, 0, 'task must not run before init');

                await instance.initInstance({}, { keepDatabase: true });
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
        it('starts a task at its due time, not at the next poll of an idle scheduler', async () => {
            const { taskId, handler, callTimes, waitForNextRun } = makeTask();
            const dueDate = new Date(Date.now() + 3500);

            await cronTask(taskId, scheduleAt(dueDate), handler);
            await waitForNextRun(14_000);

            // The pauses between the polls grow, so the first one after the due date would come 2.5 seconds late.
            const drift = callTimes[0].startedAt.getTime() - dueDate.getTime();
            assert(drift >= 0 && drift < 2000, `the task started ${drift} ms after its due date`);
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
                await other.initInstance({}, { keepDatabase: true });
                const { taskId, handler } = makeTask(async () => {
                    // `other` is a second copy of the library, so the check for nested calls does not see this call.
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
                    { keepDatabase: true },
                );

                const taskId = `corr-${++taskSeq}`;
                const handler = sinon.spy(async () => {
                    events.push({ kind: 'task', taskId, correlationId: correlator.getId() });
                });

                await instance.mongodash.cronTask(taskId, scheduleAt(...dates), handler);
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
            await instance.initInstance({ clientOptions, collectionFactory: null }, { keepDatabase: true });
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
