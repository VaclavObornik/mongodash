import * as assert from 'assert';
import * as _debug from 'debug';
// @ts-ignore
import { paths } from 'deepdash/standalone';
import { isEmpty, isEqual, matches, noop, pick, times, uniqueId } from 'lodash';
import { Collection, UpdateFilter } from 'mongodb';
import * as sinon from 'sinon';
import { createSandbox, SinonSpy, SinonStub } from 'sinon';
import { getNewInstance, wait, waitUntil } from './testHelpers';

const debug = _debug('mongodash:cronTests:regression');

// Longer than the limits of the waits below, so that a failure names what it waited for.
jest.setTimeout(15_000);

const realNow = Date.now; // taken before the fake timers replace it

/**
 * Implementation-aware regression tests for the cron scheduler.
 *
 * Unlike the behavior-level suites (cronTasks.behavior.ts,
 * cronTasks.scheduling.ts, cronTasks.parallel.ts) these tests are
 * **intentionally** coupled to internal call patterns - they pin invariants
 * that are not observable through the public API alone:
 *
 *   - No DB traffic when idle (cost invariant).
 *   - Exact index names, query plans, and projections (cost/perf invariant).
 *   - getCollection is shared (resource invariant).
 *   - Subtle ordering when runSince ties (stable-sort invariant).
 *   - Lock prolonging during long-running handlers, including the race
 *     where the handler finishes mid-prolong (race regression).
 *   - Revert of runSince/runImmediately when a task is cancelled right
 *     after its lock is acquired (race regression).
 *   - Fault tolerance on every DB operation involved in the scheduler
 *     (findOneAndUpdate, updateOne finish/prolong, findOne next-wait).
 *
 * These tests use sandbox.useFakeTimers + sinon stubs on the collection.
 * Touching them during a scheduler refactor is expected; make sure the
 * underlying invariant still holds (in most cases the invariant is stated
 * in the top-level JSDoc on each `it`).
 */

interface TaskDocument {
    _id: string;
    runSince: Date;
    runImmediately: boolean;
    lockedTill: null | Date;
    runLog: {
        startedAt: Date;
        finishedAt: Date | null;
        error: string | null;
    }[];
}

describe('cronTasks - regressions / internal invariants', () => {
    const {
        mongodash: { cronTask, getCollection, runCronTask, startCronTasks, stopCronTasks },
        setOnError,
        collectionCalls,
        initInstance,
        cleanUpInstance,
    } = getNewInstance();

    beforeAll(() => initInstance());
    afterAll(() => cleanUpInstance());

    const noTaskWaitTime = 15 * 1000;
    const lockTaskTime = 5 * 60 * 1000;

    let collection: Collection<TaskDocument>;
    beforeAll(() => {
        collection = getCollection('cronTasks');
    });

    beforeEach(async () => {
        await collection.deleteMany({});
        startCronTasks();
    });

    afterAll(async () => {
        stopCronTasks();
    });

    const sandbox = createSandbox();
    beforeEach(() =>
        sandbox.useFakeTimers({
            now: new Date(),
            shouldAdvanceTime: true,
            shouldClearNativeTimers: true,
        }),
    );
    afterEach(() => sandbox.verifyAndRestore());

    let onError: SinonSpy;
    beforeEach(() => {
        onError = sandbox.spy();
        setOnError(onError);
    });

    let findNextTaskStub: SinonStub;
    let finishTaskStub: SinonStub;
    let returnTaskStub: SinonStub;
    let prolongLockStub: SinonStub;
    let registerTaskStub: SinonStub;
    let findNextRunSinceStub: SinonStub;
    let createIndexStub: SinonStub;

    beforeEach(() => {
        findNextTaskStub = sandbox.stub(collection, 'findOneAndUpdate').callThrough();

        const updateOneStub = sandbox.stub(collection, 'updateOne').callThrough();

        // @ts-ignore
        finishTaskStub = updateOneStub.withArgs(
            sinon.match.any,
            sinon.match((update: UpdateFilter<TaskDocument>) =>
                isEqual(paths(update), [
                    '$set.runSince',
                    '$set.lockedTill',
                    '$set["runLog.0.error"]',
                    '$set["runLog.0.finishedAt"]',
                    '$unset.lockedTillByServer',
                ]),
            ),
        );
        finishTaskStub.wrappedMethod = updateOneStub.wrappedMethod;

        // @ts-ignore
        returnTaskStub = updateOneStub.withArgs(sinon.match.any, sinon.match(matches({ $pop: { runLog: -1 } })));

        // @ts-ignore
        prolongLockStub = updateOneStub.withArgs(
            sinon.match.any,
            sinon.match(
                (update: UpdateFilter<TaskDocument>[]) => Array.isArray(update) && isEqual(Object.keys(update[0].$set!), ['lockedTill', 'lockedTillByServer']),
            ),
        );
        prolongLockStub.wrappedMethod = updateOneStub.wrappedMethod;

        // @ts-ignore
        registerTaskStub = updateOneStub.withArgs(
            sinon.match.any,
            sinon.match((update: UpdateFilter<TaskDocument>) => !!update.$setOnInsert),
        );

        findNextRunSinceStub = sandbox.stub(collection, 'findOne').callThrough();

        createIndexStub = sandbox.stub(collection, 'createIndex').callThrough();
    });

    function distantFutureInterval() {
        const date = new Date(Date.now() + 24 * 60 * 60 * 1000);
        date.setMinutes(0, 0, 0);
        return date;
    }

    function getRunOnceInterval(at?: Date | null) {
        let callCount = 0;
        return () => (callCount++ === 0 ? at || new Date() : distantFutureInterval());
    }

    function scheduledInterval(...dates: Date[]) {
        let callCount = 0;
        return () => (dates.length > callCount ? dates[callCount++] : distantFutureInterval());
    }

    function getTestingTask(taskCallback = noop) {
        const taskId = uniqueId('task-');
        let resolve: ((value: unknown) => void) | null;
        const callTimes: { startedAt: Date; finishedAt: Date }[] = [];

        // sinon 22 scopes callId per context; order assertions (calledBefore/After vs onError) need every spy on the same sandbox.
        const task = sandbox.spy(async () => {
            debug(`task ${taskId} called`);
            const startedAt = new Date();
            try {
                await taskCallback();
            } finally {
                callTimes.push({ startedAt, finishedAt: new Date() });
                if (resolve) {
                    resolve(null);
                    resolve = null;
                }
            }
        });

        const waitForNextRun = () => new Promise((_resolve) => void (resolve = _resolve));
        const findDocument = () => collection.findOne({ _id: taskId });
        const getDocument = async (): Promise<TaskDocument> => {
            const document = await findDocument();
            if (!document) throw new Error('Document is not persisted yet');
            return document;
        };
        const setRunImmediately = async () => collection.updateOne({ _id: taskId }, { $set: { runImmediately: true } });

        return { taskId, task, waitForNextRun, findDocument, getDocument, setRunImmediately, callTimes };
    }

    function onNextCall(stub: SinonStub) {
        return stub.onCall(stub.callCount);
    }

    async function triggerNextRound() {
        debug('WAITING');
        await sandbox.clock.nextAsync();
        await wait(100);
    }

    /** Limited in real time by default: the fake clock also moves while a round waits for the database. */
    async function repeatUntil(
        condition: () => boolean,
        message: string,
        { round = triggerNextRound, now = realNow, limitMs = 5000 }: { round?: () => Promise<void>; now?: () => number; limitMs?: number } = {},
    ): Promise<void> {
        const startedAt = now();
        while (!condition()) {
            if (now() - startedAt >= limitMs) throw new Error(`Gave up after ${limitMs} ms, waiting until ${message}`);
            await round();
        }
    }

    function isFinished(taskId: string) {
        return finishTaskStub.calledWith(sinon.match({ _id: taskId }));
    }

    async function triggerNextTimer() {
        sandbox.clock.next();
        await wait(50);
    }

    /** For a query-aware tick: the handlers there take 2 * lockTaskTime. */
    function inFakeTime(tick: (ms: number) => Promise<void>) {
        return { round: () => tick(100), now: () => Date.now(), limitMs: 3 * lockTaskTime };
    }

    function createQueryAwareTick() {
        // The fake clock must not run ahead of real DB round-trips, or a slow query reads as a stale lock.
        const inFlight = new Set<Promise<unknown>>();
        for (const stub of [prolongLockStub, finishTaskStub, findNextTaskStub, findNextRunSinceStub]) {
            stub.callsFake((...args: unknown[]) => {
                const promise: Promise<unknown> = stub.wrappedMethod.apply(collection, args);
                inFlight.add(promise);
                promise.finally(() => inFlight.delete(promise)).catch(noop);
                return promise;
            });
        }
        return async (ms: number) => {
            await Promise.allSettled(inFlight);
            await sandbox.clock.tickAsync(ms);
        };
    }

    /**
     * Cost invariant: a scheduler with no registered tasks must not
     * perform any DB operation. This is the reason the initial poll
     * is deferred until at least one task is registered.
     */
    it('idle scheduler performs zero DB operations', async () => {
        startCronTasks();

        const start = new Date();
        while (Date.now() < start.getTime() + noTaskWaitTime * 2) {
            sandbox.clock.tick(1000);
            await wait(50);
        }

        assert(registerTaskStub.notCalled, 'No registerTask query while idle');
        assert(createIndexStub.notCalled, 'No createIndex while idle');
        assert(findNextRunSinceStub.notCalled, 'No findOne while idle');
        assert(prolongLockStub.notCalled, 'No prolongLock while idle');
        assert(finishTaskStub.notCalled, 'No finishTask while idle');
        assert(returnTaskStub.notCalled, 'No returnTask while idle');
    });

    /**
     * Structural invariant: creates exactly two indexes with stable names
     * (runSinceIndex, runImmediatelyIndex) used by the find-next query
     * plan tested below.
     */
    it('creates exactly two indexes with the expected names and keys', async () => {
        const expectedIndexes = [
            { name: 'runSinceIndex', key: { runSince: 1, _id: 1, lockedTill: 1 } },
            { name: 'runImmediatelyIndex', key: { runImmediately: 1, _id: 1, lockedTill: 1 } },
        ];

        const getIndexes = () => collection.listIndexes().toArray();
        await assert.rejects(getIndexes, { codeName: 'NamespaceNotFound' });

        const { taskId, task } = getTestingTask();
        const task2 = getTestingTask();
        const task3 = getTestingTask();

        await Promise.all([
            cronTask(taskId, distantFutureInterval, task),
            cronTask(task2.taskId, distantFutureInterval, task2.task),
            cronTask(task3.taskId, distantFutureInterval, task3.task),
        ]);

        const indexes = await getIndexes();
        expectedIndexes.forEach((index) => {
            assert(
                indexes.some(({ key, name }) => isEqual(index.key, key) && name === index.name),
                `Index ${index.name} must exist with key ${JSON.stringify(index.key)}`,
            );
        });
        assert(createIndexStub.calledTwice, 'createIndex must be called exactly twice');
    });

    /**
     * Resource invariant: the scheduler shares one collection handle across
     * its internal loop, not one per poll. Guards against accidental
     * regression where getCollection would be called on every iteration.
     */
    it('getCollection is called only once by the scheduler', async () => {
        for (const task of times(3, () => getTestingTask())) {
            debug('cycle');
            const taskCallPromise = task.waitForNextRun();
            await cronTask(task.taskId, getRunOnceInterval(), task.task);
            await taskCallPromise;
        }

        // The "- 1" accounts for the test's own getCollection call.
        assert.strictEqual(collectionCalls.cronTasks - 1, 1, 'getCollection must be called only once by the scheduler');
    });

    /**
     * Query-plan invariant: findNextTask must select via the runSinceIndex
     * AND runImmediatelyIndex (OR over the two conditions). This pins the
     * production query shape against the created indexes.
     */
    it('findNextTask uses both runSinceIndex and runImmediatelyIndex', async () => {
        const testingTasks = times(100, () => getTestingTask());
        const runPromises = testingTasks.map((task) => task.waitForNextRun());

        for (const task of testingTasks) {
            await cronTask(task.taskId, getRunOnceInterval(new Date(Date.now() + 1000)), task.task);
        }

        let explain: any;
        onNextCall(findNextTaskStub).callsFake(async (...args) => {
            explain = await collection.find(args[0], args[2]).explain();
            return findNextTaskStub.wrappedMethod.apply(collection, args);
        });
        await Promise.all(runPromises);

        debug(JSON.stringify(explain, null, 4));
        const winningPlan = JSON.stringify(explain?.queryPlanner?.winningPlan);
        assert(winningPlan.includes('"indexName":"runSinceIndex"'), 'plan must include runSinceIndex');
        assert(winningPlan.includes('"indexName":"runImmediatelyIndex"'), 'plan must include runImmediatelyIndex');
    }, 30000);

    /**
     * Ordering invariant: when two tasks have equal runSince, the one that
     * has been waiting longer (earlier startedAt in runLog) runs first on
     * the next cycle. Pins the stable-sort behaviour of the find-next query.
     */
    it('on runSince tie, the task waiting longest runs first', async () => {
        const sameRunSince = new Date(Date.now() + 60 * 1000);
        const inSeconds = (seconds: number) => new Date(Date.now() + seconds * 1000);
        const [first, second, third] = [10, 12, 14].map((seconds) => ({ ...getTestingTask(), firstRunSince: inSeconds(seconds) }));

        for (const { taskId, task, firstRunSince } of [second, first, third]) {
            await cronTask(taskId, scheduledInterval(firstRunSince, sameRunSince), task);
        }

        // Record every first run before the clock moves on, so that their finishedAt differ.
        for (const { firstRunSince, waitForNextRun, getDocument } of [first, second, third]) {
            const run = waitForNextRun();
            sandbox.clock.tick(Math.max(0, firstRunSince.getTime() - Date.now()));
            await run;
            await waitUntil(async () => (await getDocument()).lockedTill === null, { message: 'the first run is recorded' });
        }

        const secondRuns = [first, second, third].map(({ waitForNextRun }) => waitForNextRun());
        sandbox.clock.tick(sameRunSince.getTime() - Date.now());
        await Promise.all(secondRuns);

        assert(second.task.getCall(1).calledAfter(first.task.getCall(1)));
        assert(third.task.getCall(1).calledAfter(second.task.getCall(1)));
    });

    /**
     * Lock-renewal invariant: while a handler runs longer than the lock
     * duration, the scheduler must prolong the lock in the background
     * enough times that `lockedTill` stays safely ahead of `now`.
     */
    it('prolongs the lock while a handler runs longer than lockTaskTime', async () => {
        const lockTimes: { at: Date; lockedTill: Date }[] = [];
        const tick = createQueryAwareTick();

        const { taskId, task, getDocument } = getTestingTask(async () => {
            const taskStart = new Date();
            while (Date.now() - taskStart.getTime() < 2 * lockTaskTime) {
                const { lockedTill } = await getDocument();
                lockTimes.push({ at: new Date(), lockedTill: lockedTill! });
                await wait(15 * 1000);
            }
        });
        const task2 = getTestingTask();
        const task3 = getTestingTask();

        await cronTask(task2.taskId, getRunOnceInterval(), task2.task);
        await cronTask(taskId, getRunOnceInterval(), task);
        await cronTask(task3.taskId, getRunOnceInterval(), task3.task);
        prolongLockStub.resetHistory();

        await repeatUntil(() => [taskId, task2.taskId, task3.taskId].every(isFinished), 'all three runs are recorded', inFakeTime(tick));

        assert(prolongLockStub.callCount > 0, 'prolongLock must fire during a long-running handler');
        assert(lockTimes.length >= 20, `enough lock observations (${lockTimes.length})`);
        assert(lockTimes.every(({ at, lockedTill }) => lockedTill.getTime() - at.getTime() > 0.2 * lockTaskTime));

        prolongLockStub.resetHistory();
        for (let i = 10 * 150; i >= 0; i--) {
            await sandbox.clock.tickAsync(100);
        }
        assert(prolongLockStub.notCalled, 'no prolonging after the handler ended');
    }, 30000);

    /**
     * Race regression: when the handler finishes while a prolongLock query
     * is in flight, no additional prolong must fire. Previously this could
     * leak a second prolong call.
     */
    it('stops prolonging when the handler finishes mid-prolong', async () => {
        const { taskId, task } = getTestingTask(async () => {
            await new Promise<void>((resolve) => {
                onNextCall(prolongLockStub).callsFake(async (...args) => {
                    const queryResult = await prolongLockStub.wrappedMethod.apply(collection, args);
                    resolve();
                    await wait(100); // let the task finish and stop the prolong loop
                    return queryResult;
                });
            });
        });

        await cronTask(taskId, getRunOnceInterval(), task);

        await repeatUntil(() => isFinished(taskId), 'the run is recorded');

        prolongLockStub.resetHistory();
        await sandbox.clock.tickAsync(lockTaskTime);
        assert(prolongLockStub.notCalled, 'no prolong after handler finish');
    });

    /**
     * Cost invariant: findNextTask must use a projection; the scheduler
     * never loads full documents when it only needs scheduling fields.
     */
    it('findNextTask query uses a projection', async () => {
        const { taskId, task } = getTestingTask();

        findNextTaskStub.resetHistory();
        await cronTask(taskId, distantFutureInterval, task);

        await repeatUntil(() => findNextTaskStub.called, 'the scheduler looks for a task', { round: triggerNextTimer });

        const optionArguments = findNextTaskStub.firstCall.args[2];
        assert(!isEmpty(optionArguments.projection));
    });

    /**
     * Cost invariant: findNextRunSince (the wait-time query) must use a
     * projection of `{ runSince: 1 }` and sort by `{ runSince: 1 }` so the
     * data can be served from the index without fetching documents.
     */
    it('findNextRunSince uses { runSince: 1 } projection + sort', async () => {
        const { taskId, task } = getTestingTask();

        findNextRunSinceStub.resetHistory();
        await cronTask(taskId, getRunOnceInterval(), task);

        await repeatUntil(() => findNextRunSinceStub.called, 'the scheduler asks when the next task is due', { round: triggerNextTimer });

        const optionArguments = findNextRunSinceStub.firstCall.args[1];
        assert.deepStrictEqual(optionArguments.projection, { runSince: 1 });
        assert.deepStrictEqual(optionArguments.sort, { runSince: 1 });
    });

    /**
     * Race regression: if `stopCronTasks` is called in the window between
     * the task being locked (runSince + lockedTill updated) and the handler
     * actually running, the document must be reverted to its pre-lock
     * state - including runImmediately=true when applicable.
     */
    it('reverts runSince + runImmediately when a locked task is cancelled before running', async () => {
        const task1 = getTestingTask();
        const task2 = getTestingTask(); // extra tasks so matchers on the revert are not trivial
        const task3 = getTestingTask();

        let shouldCancel = false;
        const lockedDocuments: TaskDocument[] = [];
        findNextTaskStub.callsFake(async (...args) => {
            const result = await findNextTaskStub.wrappedMethod.apply(collection, args);
            if (shouldCancel && result.value?._id === task1.taskId) {
                lockedDocuments.push(await task1.getDocument());
                stopCronTasks(); // cancel right before the returned task is processed
            }
            return result;
        });

        const firstRunPromise = task1.waitForNextRun();

        await cronTask(task2.taskId, distantFutureInterval, task2.task);
        await cronTask(task1.taskId, scheduledInterval(new Date(Date.now()), new Date(Date.now() + 5000)), task1.task);
        await cronTask(task3.taskId, distantFutureInterval, task3.task);

        assert.strictEqual((await task1.getDocument()).runImmediately, false);

        const waitForUnlock = () => waitUntil(async () => (await task1.getDocument()).lockedTill === null, { message: 'task1 is locked' });

        await firstRunPromise;
        await waitForUnlock();
        const originalDocument = await task1.getDocument();

        shouldCancel = true;
        await task1.setRunImmediately();

        await repeatUntil(() => lockedDocuments.length > 0, 'task1 is locked again');
        const [documentBeforeProcessing] = lockedDocuments;
        assert.strictEqual(documentBeforeProcessing.runLog.length, 2);
        assert(documentBeforeProcessing.runLog[0].startedAt);
        assert(!documentBeforeProcessing.runLog[0].finishedAt);

        await waitForUnlock();
        const documentAfterCancellation = await task1.getDocument();
        assert.deepStrictEqual(documentAfterCancellation, { ...originalDocument, runImmediately: true });
        assert.strictEqual(task1.callTimes.length, 1, 'task must not run a second time');
    }, 20000);

    describe('database fault tolerance', () => {
        /** DB fault regression: findOneAndUpdate rejection must surface via onError and not break the loop. */
        it('onError fires and loop continues when findOneAndUpdate rejects', async () => {
            const { taskId, task } = getTestingTask();

            findNextTaskStub.resetHistory();
            const someMongoError = new Error('Some MongoError');
            onNextCall(findNextTaskStub).rejects(someMongoError);

            await cronTask(taskId, getRunOnceInterval(new Date(Date.now() + 1000)), task);

            await repeatUntil(() => task.called, 'the task runs after the failed query');

            assert(findNextTaskStub.callCount >= 2, 'loop must not break');
            assert.strictEqual(onError.callCount, 1);
            assert.deepStrictEqual(onError.firstCall.args, [someMongoError]);
        });

        /** runCronTask must reject to the caller (not swallow via onError) when the DB query rejects. */
        it('runCronTask rejects directly when findOneAndUpdate rejects', async () => {
            const { taskId, task } = getTestingTask();

            await cronTask(taskId, distantFutureInterval, task);

            findNextTaskStub.resetHistory();
            const someMongoError = new Error('Some MongoError');
            onNextCall(findNextTaskStub).rejects(someMongoError);

            await assert.rejects(() => runCronTask(taskId), pick(someMongoError, 'name', 'message'));
            assert(onError.notCalled);

            await repeatUntil(() => findNextTaskStub.callCount >= 2, 'the loop goes on after the failed query');
        });

        /** DB fault regression: failure of the finish-task updateOne must surface via onError, loop continues. */
        it('onError fires and loop continues when finish-task updateOne rejects', async () => {
            const task1 = getTestingTask();
            const task2 = getTestingTask();

            await cronTask(task1.taskId, getRunOnceInterval(new Date(Date.now() + 2000)), task1.task);
            await cronTask(task2.taskId, getRunOnceInterval(new Date(Date.now() + 5000)), task2.task);

            finishTaskStub.resetHistory();
            const someMongoError = new Error('Some MongoError AAA');
            onNextCall(finishTaskStub).rejects(someMongoError);

            await repeatUntil(() => task1.task.called && task2.task.called, 'both tasks run despite the failed query');

            assert(finishTaskStub.callCount >= 2);
            assert.strictEqual(onError.callCount, 1);
            assert.deepStrictEqual(onError.firstCall.args, [someMongoError]);
            assert(onError.calledBefore(task2.task), 'onError must fire before the second task runs');
        });

        /** DB fault regression: failure of the find-next-wait-time query must not break the loop. */
        it('onError fires and loop continues when findNextRunSince rejects', async () => {
            const task1 = getTestingTask();
            const task2 = getTestingTask();

            await cronTask(task1.taskId, getRunOnceInterval(new Date(Date.now() + 2000)), task1.task);
            await cronTask(task2.taskId, getRunOnceInterval(new Date(Date.now() + 5000)), task2.task);

            findNextRunSinceStub.resetHistory();
            const someMongoError = new Error('Some MongoError BBB');
            onNextCall(findNextRunSinceStub).rejects(someMongoError);

            await repeatUntil(() => task1.task.called && task2.task.called, 'both tasks run despite the failed query');

            assert.strictEqual(onError.callCount, 1);
            assert.deepStrictEqual(onError.firstCall.args, [someMongoError]);
            assert(onError.calledBefore(task2.task), 'onError must fire before the second task runs');
        });

        /** Race regression: failure of a single prolongLock query must not tear down the long-running handler's lock loop. */
        it('prolongLock failure is reported via onError but loop continues', async () => {
            const someMongoError = new Error('Some MongoError BBB');
            const tick = createQueryAwareTick();

            const { taskId, task, callTimes } = getTestingTask(async () => {
                const taskStart = new Date();

                prolongLockStub.resetHistory();
                onError.resetHistory();
                onNextCall(prolongLockStub).rejects(someMongoError);

                // Keep the handler alive long enough for multiple prolong
                // rounds, so the loop has a chance to fail once and recover.
                while (Date.now() - taskStart.getTime() < 2 * lockTaskTime) {
                    await wait(15 * 1000);
                }
            });

            await cronTask(taskId, getRunOnceInterval(), task);

            await repeatUntil(() => callTimes.length > 0, 'the handler ends', inFakeTime(tick));

            assert(prolongLockStub.callCount > 2, 'prolong fired multiple times despite one rejection');
            assert.strictEqual(onError.callCount, 1);
            assert.deepStrictEqual(onError.firstCall.args, [someMongoError]);
            assert(onError.calledAfter(task), 'onError must fire after the handler entered');
        }, 30000);
    });
});

/**
 * Separate instance on purpose: the suite above registers cron tasks, which
 * memoizes a SUCCESSFUL ensureIndex - the transient-failure path below needs
 * a fresh module state where the memo is still empty.
 */
describe('cronTasks - transient index failure (regression)', () => {
    const {
        mongodash: { cronTask, getCollection, startCronTasks, stopCronTasks },
        setOnError,
        initInstance,
        cleanUpInstance,
    } = getNewInstance();

    beforeAll(() => initInstance());
    afterAll(async () => {
        stopCronTasks();
        await cleanUpInstance();
    });

    const sandbox = createSandbox();
    afterEach(() => sandbox.verifyAndRestore());

    /**
     * Recovery invariant: cronTask() does not gate on createIndex. A transient
     * createIndex failure (e.g. a primary election) must (1) not reject the
     * registration, (2) not keep the scheduler from running the task (the
     * lockedTill lock is correct without the indexes), and (3) reset the
     * ensure-index memo so a later registration retries the index creation.
     */
    it('registration resolves, the task runs, and a later registration retries createIndex', async () => {
        const collection: Collection<TaskDocument> = getCollection('cronTasks');

        const onError = sandbox.spy();
        setOnError(onError);

        const indexError = new Error('transient createIndex failure');
        const createIndexStub = sandbox.stub(collection, 'createIndex').callThrough();
        createIndexStub.onFirstCall().rejects(indexError);

        startCronTasks();

        const distantFuture = () => new Date(Date.now() + 24 * 60 * 60 * 1000);
        let intervalCalls = 0;
        const runOnceNow = () => (intervalCalls++ === 0 ? new Date() : distantFuture());

        // (1) The registration must resolve despite the rejected createIndex...
        let taskRuns = 0;
        await cronTask('index-retry-task', runOnceNow, async () => {
            taskRuns++;
        });

        // ...and the failure is reported instead of thrown.
        assert(onError.calledWith(indexError), 'the index failure must be reported via onError');
        const callsAfterFirstRegistration = createIndexStub.callCount;
        assert(callsAfterFirstRegistration >= 1, 'createIndex must have been attempted');

        // (2) The scheduler still picks the task up and runs it.
        await waitUntil(() => taskRuns > 0, { timeoutMs: 10000, message: 'task did not run after the index failure' });

        // (3) The memo was reset on failure: the next registration retries.
        await cronTask('index-retry-task-2', distantFuture, () => undefined);
        assert(
            createIndexStub.callCount > callsAfterFirstRegistration,
            `createIndex must be retried by a later registration (was ${callsAfterFirstRegistration}, now ${createIndexStub.callCount})`,
        );

        // The retry succeeded - both scheduler indexes exist now.
        const indexes = await collection.listIndexes().toArray();
        for (const name of ['runSinceIndex', 'runImmediatelyIndex']) {
            assert(
                indexes.some((index) => index.name === name),
                `Index ${name} must exist after the retry`,
            );
        }
    }, 20000);
});

/**
 * Separate instance: needs two workers (`cronTaskConcurrency: 2`) and real timers.
 */
describe('cronTasks - stale poll with parallel workers (regression)', () => {
    const {
        mongodash: { cronTask, getCollection, startCronTasks, stopCronTasks },
        initInstance,
        cleanUpInstance,
    } = getNewInstance();

    beforeAll(() => initInstance({ cronTaskConcurrency: 2 }));
    afterAll(async () => {
        stopCronTasks();
        await cleanUpInstance();
    });

    const sandbox = createSandbox();
    afterEach(() => sandbox.verifyAndRestore());

    /**
     * Wake-up invariant: when an older poll finishes after a newer one, its
     * stale "next task is 5 s away" must not overwrite the newer poll's
     * schedule for a task registered in between.
     */
    it('a task registered during a slow poll runs on time when that poll finishes last', async () => {
        const collection: Collection<TaskDocument> = getCollection('cronTasks');
        await collection.deleteMany({});
        startCronTasks();

        let releaseOlderPoll!: () => void;
        const olderPollGate = new Promise<void>((resolve) => (releaseOlderPoll = resolve));
        let newerPollDone = false;
        const findOneStub = sandbox.stub(collection, 'findOne');
        findOneStub.callsFake(async (...args: Parameters<typeof collection.findOne>) => {
            const isOlderPoll = findOneStub.callCount === 1;
            const seesNewTask = JSON.stringify(args[0]).includes('late-task');
            const result = await findOneStub.wrappedMethod.apply(collection, args);
            if (isOlderPoll) await olderPollGate;
            if (seesNewTask) setImmediate(() => (newerPollDone = true));
            return result;
        });

        try {
            const distantFuture = () => new Date(Date.now() + 24 * 60 * 60 * 1000);
            await cronTask('idle-task', distantFuture, noop);
            await waitUntil(() => findOneStub.callCount >= 1, { message: 'the older poll did not reach findOne' });

            const dueInMs = 1000;
            let intervalCalls = 0;
            let ranAt: number | null = null;
            const registeredAt = Date.now();
            await cronTask(
                'late-task',
                () => (intervalCalls++ === 0 ? new Date(Date.now() + dueInMs) : distantFuture()),
                () => void (ranAt = ranAt ?? Date.now()),
            );

            await waitUntil(() => newerPollDone, { intervalMs: 10, message: 'no newer poll saw the late task' });
            releaseOlderPoll();

            await waitUntil(() => ranAt !== null, { timeoutMs: 10000, message: 'late-task did not run' });
            const delay = ranAt! - registeredAt;
            assert(delay < dueInMs + 1500, `late-task ran ${delay} ms after registration, expected about ${dueInMs} ms`);
        } finally {
            releaseOlderPoll();
        }
    }, 20000);
});
