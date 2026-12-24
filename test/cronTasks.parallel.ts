import * as assert from 'assert';
import { noop, times } from 'lodash';
import { Collection } from 'mongodb';
import * as sinon from 'sinon';
import { createGate, getNewInstance, wait, waitUntil } from './testHelpers';

// Several tests here poll via waitUntil with budgets up to 15s (to cope with
// slow CI while still catching real hangs). Jest's default per-test timeout
// is 5s, which would mask the waitUntil timeout and fail with a less useful
// generic message. Raise the timeout once at the suite level.
jest.setTimeout(30_000);

/**
 * Parallel-runner behavior tests for the opt-in `cronTaskConcurrency > 1`
 * execution mode, plus one deliberate serial-baseline sanity-check that
 * contrasts the parallel overlap test. These scenarios are not exercised
 * by cronTasks.behavior.ts (which runs the default concurrency=1 serial
 * loop through a different public code path).
 */
interface TaskDocument {
    _id: string;
    runSince: Date;
    runImmediately: boolean;
    lockedTill: null | Date;
    runLog: { startedAt: Date; finishedAt: Date | null; error: string | null }[];
}

describe('cronTasks - parallel runner + baseline sanity-checks', () => {
    const DISTANT_FUTURE_MS = 24 * 60 * 60 * 1000;
    const distantFuture = () => new Date(Date.now() + DISTANT_FUTURE_MS);

    let taskSeq = 0;
    const nextTaskId = () => `par-task-${++taskSeq}`;

    function makeTrackedHandler(cb: () => unknown | Promise<unknown> = noop) {
        const callTimes: { startedAt: Date; finishedAt: Date }[] = [];
        const handler = sinon.spy(async () => {
            const startedAt = new Date();
            try {
                await cb();
            } finally {
                callTimes.push({ startedAt, finishedAt: new Date() });
            }
        });
        return { handler, callTimes };
    }

    function runOnceIn(afterMs = 0) {
        let call = 0;
        return () => (call++ === 0 ? new Date(Date.now() + afterMs) : distantFuture());
    }

    async function withInstance<T>(
        concurrency: number,
        fn: (ctx: { mongodash: ReturnType<typeof getNewInstance>['mongodash']; collection: Collection<TaskDocument>; onError: sinon.SinonSpy }) => Promise<T>,
        { runCronTasks } = { runCronTasks: true },
    ): Promise<T> {
        const instance = getNewInstance();
        const onError = sinon.spy();
        instance.setOnError(onError);
        try {
            await instance.initInstance({ cronTaskConcurrency: concurrency, runCronTasks });
            const collection = instance.mongodash.getCollection<TaskDocument>('cronTasks');
            await collection.deleteMany({});
            if (runCronTasks) instance.mongodash.startCronTasks();
            return await fn({ mongodash: instance.mongodash, collection, onError });
        } finally {
            await instance.cleanUpInstance();
        }
    }

    it('starts lazily: init + stop with zero tasks must not crash', async () => {
        const instance = getNewInstance();
        try {
            await instance.initInstance({ cronTaskConcurrency: 2 });
            // no cronTask registrations
            instance.mongodash.stopCronTasks();
        } finally {
            await instance.cleanUpInstance();
        }
    });

    it('allows multiple distinct tasks to be in-flight simultaneously', async () => {
        await withInstance(4, async ({ mongodash }) => {
            const TASK_COUNT = 8;
            let started = 0;
            let secondTaskStarted!: () => void;
            const overlap = new Promise<void>((resolve) => (secondTaskStarted = resolve));

            // The first handler ends only after another one has started.
            const trackers = times(TASK_COUNT, () =>
                makeTrackedHandler(async () => {
                    started += 1;
                    if (started === 2) secondTaskStarted();
                    await overlap;
                }),
            );

            try {
                await Promise.all(trackers.map((t) => mongodash.cronTask(nextTaskId(), runOnceIn(0), t.handler)));

                await waitUntil(() => trackers.every((t) => t.callTimes.length >= 1), {
                    timeoutMs: 15000,
                    message: `all ${TASK_COUNT} tasks completed`,
                });
            } finally {
                secondTaskStarted();
            }
        });
    });

    it('concurrency=1 (serial) does NOT overlap (sanity-check baseline)', async () => {
        await withInstance(1, async ({ mongodash }) => {
            let inFlight = 0;
            let maxInFlight = 0;
            const trackers = times(4, () =>
                makeTrackedHandler(async () => {
                    inFlight += 1;
                    maxInFlight = Math.max(maxInFlight, inFlight);
                    await wait(150);
                    inFlight -= 1;
                }),
            );

            await Promise.all(trackers.map((t) => mongodash.cronTask(nextTaskId(), runOnceIn(0), t.handler)));
            await waitUntil(() => trackers.every((t) => t.callTimes.length >= 1), {
                timeoutMs: 10000,
                message: 'all 4 tasks completed',
            });

            assert.strictEqual(maxInFlight, 1, 'serial loop must not overlap');
        });
    });

    it('same taskId is never processed by two workers simultaneously (DB lock honoured)', async () => {
        await withInstance(4, async ({ mongodash }) => {
            let inFlight = 0;
            let maxInFlight = 0;

            const { handler, callTimes } = makeTrackedHandler(async () => {
                inFlight += 1;
                maxInFlight = Math.max(maxInFlight, inFlight);
                await wait(100);
                inFlight -= 1;
            });

            const runTimes = [new Date(Date.now() + 50), new Date(Date.now() + 60), new Date(Date.now() + 70)];
            let call = 0;
            const interval = () => (call < runTimes.length ? runTimes[call++] : distantFuture());

            await mongodash.cronTask(nextTaskId(), interval, handler);
            await waitUntil(() => callTimes.length >= runTimes.length, {
                timeoutMs: 5000,
                message: 'all scheduled runs executed',
            });

            assert.strictEqual(maxInFlight, 1, 'a single taskId must not overlap with itself');
        });
    });

    it('rapid stop+start leaves the runner healthy (runnerStopPromise regression)', async () => {
        await withInstance(4, async ({ mongodash }) => {
            // Start already happens inside withInstance. Now stop+start rapidly.
            mongodash.stopCronTasks();
            mongodash.startCronTasks();

            const { handler, callTimes } = makeTrackedHandler();
            await mongodash.cronTask(nextTaskId(), runOnceIn(50), handler);

            await waitUntil(() => callTimes.length >= 1, {
                message: 'runner must be healthy after rapid stop+start',
            });
        });
    });

    it('a task registered while the runner is idle is picked up promptly (pendingWake)', async () => {
        await withInstance(4, async ({ mongodash, collection }) => {
            // Let the runner settle with nothing due - it should be idle-waiting.
            const findOne = sinon.spy(collection, 'findOne');
            await mongodash.cronTask(nextTaskId(), distantFuture, noop);
            await waitUntil(() => findOne.callCount > 0, { message: 'a poll asked when the next task is due' });
            await Promise.all(findOne.returnValues);

            const { handler, callTimes } = makeTrackedHandler();
            await mongodash.cronTask(nextTaskId(), runOnceIn(0), handler);

            await waitUntil(() => callTimes.length >= 1, {
                timeoutMs: 3000, // below the 5s idle poll, which picks up a missed wake-up
                message: 'mid-iteration registered task runs promptly',
            });
        });
    });

    it('a failing task propagates to onError and the scheduler continues', async () => {
        await withInstance(4, async ({ mongodash, onError }) => {
            const err = new Error('parallel-boom');
            const failing = makeTrackedHandler(() => {
                throw err;
            });
            const succeeding = makeTrackedHandler();

            await mongodash.cronTask(nextTaskId(), runOnceIn(50), failing.handler);
            await mongodash.cronTask(nextTaskId(), runOnceIn(60), succeeding.handler);

            await waitUntil(() => failing.callTimes.length >= 1 && succeeding.callTimes.length >= 1, {
                timeoutMs: 5000,
                message: 'both tasks executed (failing + succeeding)',
            });
            await waitUntil(() => onError.callCount >= 1, { message: 'onError fired' });

            assert.strictEqual((onError.firstCall.args[0] as Error).message, 'parallel-boom');
            assert.strictEqual(succeeding.handler.callCount, 1);
        });
    });

    describe('with runCronTasks: false', () => {
        const options = { runCronTasks: false };

        it('a long runCronTask() neither blocks a short one nor lets the free worker claim due tasks', async () => {
            await withInstance(
                2,
                async ({ mongodash, collection }) => {
                    const gate = createGate();
                    const short = makeTrackedHandler();
                    const due = makeTrackedHandler();
                    await mongodash.cronTask('due', () => new Date(0), due.handler);
                    await mongodash.cronTask('long', distantFuture, gate.pass);
                    await mongodash.cronTask('short', distantFuture, short.handler);
                    const claims = sinon.spy(collection, 'findOneAndUpdate');

                    const long = mongodash.runCronTask('long');
                    await gate.reached;
                    await wait(300); // the free worker polls after 200 ms
                    await mongodash.runCronTask('short');
                    gate.open();
                    await long;

                    assert.strictEqual(short.handler.callCount, 1);
                    assert.strictEqual(due.handler.callCount, 0);
                    assert.strictEqual(claims.callCount, 2);
                },
                options,
            );
        });

        it('a runCronTask() runs also when the database needs a long time for its claim', async () => {
            await withInstance(
                2,
                async ({ mongodash, collection }) => {
                    const { handler } = makeTrackedHandler();
                    await mongodash.cronTask('task', distantFuture, handler);
                    const { findOneAndUpdate } = collection;
                    collection.findOneAndUpdate = async (...args: any[]) => {
                        collection.findOneAndUpdate = findOneAndUpdate;
                        const result = await (findOneAndUpdate as any).apply(collection, args);
                        await wait(2500); // longer than a stop waits for a claim
                        return result;
                    };

                    await mongodash.runCronTask('task');

                    assert.strictEqual(handler.callCount, 1);
                },
                options,
            );
        });
    });

    it('stopCronTasks halts parallel execution', async () => {
        await withInstance(4, async ({ mongodash, collection }) => {
            const trackers = times(3, () => makeTrackedHandler());

            // Repeating interval: each task re-schedules itself 50ms after every
            // run. If stopCronTasks does not actually halt the scheduler, the
            // post-stop assertion will fire because new runs keep accumulating.
            // (A one-shot interval would make this test trivially pass.)
            const repeating = () => new Date(Date.now() + 50);
            await Promise.all(trackers.map((t) => mongodash.cronTask(nextTaskId(), repeating, t.handler)));
            await waitUntil(() => trackers.every((t) => t.callTimes.length >= 2), {
                timeoutMs: 5000,
                message: 'each task fired at least twice (scheduler actively running)',
            });

            await mongodash.stopCronTasks();
            const runsAtStop = trackers.map((t) => t.callTimes.length);

            await waitUntil(async () => (await collection.countDocuments({ lockedTill: null, runSince: { $lte: new Date() } })) === trackers.length, {
                message: 'all tasks are due',
            });
            // Several re-fire intervals
            await wait(500);
            assert.deepStrictEqual(
                trackers.map((t) => t.callTimes.length),
                runsAtStop,
                'scheduler must halt',
            );
        });
    });
});
