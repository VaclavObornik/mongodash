import { noop } from 'lodash';
import * as assert from 'assert';
import { Collection } from 'mongodb';
import { createSandbox } from 'sinon';
import { CODE_CRON_TASK_FINISHED, CODE_CRON_TASK_LOCK_LOST, CODE_CRON_TASK_SCHEDULED } from '../src';
import { createContinuousLock } from '../src/createContinuousLock';
import { createGate, getNewInstance, Instance, wait, waitUntil } from './testHelpers';
import { shiftClientClock } from './testHelpersClock';
import { distantFuture, TaskDocument } from './testHelpersCron';

jest.setTimeout(20_000);

const TASK_ID = 'task';
const LOCK_TIME_MS = 5 * 60 * 1000;
const LOCK_RENEWAL_MS = LOCK_TIME_MS / 5;
const TEN_MINUTES_MS = 10 * 60 * 1000;

describe('cronTasks - lock ownership', () => {
    const sandbox = createSandbox();
    let first: Instance;
    let second: Instance;
    let firstInfoCodes: string[];
    let lostLocks: string[];
    let collection: Collection<TaskDocument>;

    beforeEach(async () => {
        firstInfoCodes = [];
        lostLocks = [];
        first = getNewInstance();
        const onInfo = ({ code, taskId }: any) => {
            firstInfoCodes.push(code);
            if (code === CODE_CRON_TASK_LOCK_LOST) lostLocks.push(taskId);
        };
        await first.initInstance({ runCronTasks: false, onInfo });
        second = getNewInstance();
        await second.initInstance({ runCronTasks: false }, { keepDatabase: true });
        collection = first.mongodash.getCollection('cronTasks');
    });

    afterEach(async () => {
        sandbox.restore();
        await Promise.all([first.cleanUpInstance(), second.cleanUpInstance()]);
    });

    const getDocument = async () => (await collection.findOne({ _id: TASK_ID }))!;

    async function expireLock() {
        const past = new Date('2000-01-01');
        const { matchedCount } = await collection.updateOne(
            { _id: TASK_ID, lockedTill: { $ne: null } },
            { $set: { lockedTill: past, lockedTillByServer: { value: past, serverTime: past } } },
        );
        assert.strictEqual(matchedCount, 1);
    }

    /** Takes the task over in the way older versions do. */
    async function takeOverByOldVersion(): Promise<TaskDocument> {
        const now = new Date(Date.now() + 1); // never the same millisecond as the start of the previous run
        await collection.updateOne(
            { _id: TASK_ID },
            {
                $set: { lockedTill: new Date(now.getTime() + LOCK_TIME_MS), runImmediately: false },
                $push: { runLog: { $each: [{ startedAt: now, finishedAt: null, error: null }], $sort: { startedAt: -1 }, $slice: 5 } },
            },
        );
        return getDocument();
    }

    it.each(['succeeds', 'fails'])('a run that lost its lock changes nothing when it %s', async (result) => {
        const firstRun = createGate();
        const secondRun = createGate();
        await first.mongodash.cronTask(TASK_ID, distantFuture, async () => {
            await firstRun.pass();
            if (result === 'fails') throw new Error('late failure');
        });
        await second.mongodash.cronTask(TASK_ID, distantFuture, secondRun.pass);

        const firstResult = first.mongodash.runCronTask(TASK_ID).then(
            () => 'succeeds',
            (error) => error.message === 'late failure' && 'fails',
        );
        await firstRun.reached;
        await expireLock();
        const secondResult = second.mongodash.runCronTask(TASK_ID);
        await secondRun.reached;
        const lockedBySecond = await getDocument();

        firstRun.open();
        assert.strictEqual(await firstResult, result);

        assert.deepStrictEqual(await getDocument(), lockedBySecond);
        await assert.rejects(first.mongodash.runCronTask(TASK_ID), /is locked right now/);
        assert(!firstInfoCodes.includes(CODE_CRON_TASK_SCHEDULED), 'the lost run has not scheduled the next one');
        assert.deepStrictEqual(lostLocks, [TASK_ID]);

        secondRun.open();
        await secondResult;
        const { lockedTill, runLog } = await getDocument();
        assert.strictEqual(lockedTill, null);
        assert.strictEqual(runLog.length, 2);
        assert(runLog[0].finishedAt, 'the second run is recorded');
        assert.strictEqual(runLog[1].finishedAt, null);
    });

    it('a run whose lock expired finishes normally when nobody took the task over', async () => {
        const run = createGate();
        await first.mongodash.cronTask(TASK_ID, distantFuture, run.pass);
        const result = first.mongodash.runCronTask(TASK_ID);
        await run.reached;
        await expireLock();
        run.open();
        await result;

        const { lockedTill, runLog } = await getDocument();
        assert.strictEqual(lockedTill, null);
        assert(runLog[0].finishedAt);
        assert(firstInfoCodes.includes(CODE_CRON_TASK_SCHEDULED));
        assert.deepStrictEqual(lostLocks, []);
    });

    it('an instance does not ask again and again for a due task that another instance runs', async () => {
        const run = createGate();
        await first.mongodash.cronTask(TASK_ID, distantFuture, run.pass);
        await second.mongodash.cronTask(TASK_ID, distantFuture, run.pass);
        await first.mongodash.scheduleCronTaskImmediately(TASK_ID);
        first.mongodash.startCronTasks();
        await run.reached;
        const claims = sandbox.spy(second.mongodash.getCollection('cronTasks'), 'findOneAndUpdate');

        second.mongodash.startCronTasks();
        await waitUntil(() => claims.called, { message: 'the second instance polls' });
        await wait(300);

        assert(claims.callCount < 5, `${claims.callCount} polls in 300 ms`);
    });

    it('a run that was ordered is repeated by another instance when its process dies', async () => {
        const deadRun = createGate();
        const handler = sandbox.spy(async () => undefined);
        await first.mongodash.cronTask(TASK_ID, distantFuture, deadRun.pass);
        await second.mongodash.cronTask(TASK_ID, distantFuture, handler);
        await first.mongodash.scheduleCronTaskImmediately(TASK_ID);
        first.mongodash.startCronTasks();
        await deadRun.reached;
        await expireLock();

        second.mongodash.startCronTasks();
        await waitUntil(async () => (await getDocument()).lockedTill === null, { message: 'the second run has ended' });

        assert(handler.calledOnce);
        const { runSince, runLog } = await getDocument();
        assert(runSince.getTime() > Date.now() + LOCK_TIME_MS, 'the next run comes at the usual time');
        assert.strictEqual(runLog.length, 2);
    });

    describe.each([
        ['ahead', TEN_MINUTES_MS],
        ['behind', -TEN_MINUTES_MS],
    ])('when the clock of an instance is %s', (_name, shiftMs) => {
        it('its run is finished and recorded after a run of another instance', async () => {
            const handler = async () => undefined;
            await first.mongodash.cronTask(TASK_ID, distantFuture, handler);
            await second.mongodash.cronTask(TASK_ID, distantFuture, handler);
            await second.mongodash.runCronTask(TASK_ID);

            shiftClientClock(sandbox, shiftMs);
            const startedAfter = Date.now();
            await first.mongodash.runCronTask(TASK_ID);

            const { lockedTill, runLog } = await getDocument();
            assert.strictEqual(lockedTill, null);
            assert.strictEqual(runLog.length, 2);
            assert(runLog[0].startedAt.getTime() >= startedAfter && runLog[0].startedAt.getTime() <= Date.now(), 'its run is the first entry');
            assert(
                runLog.every(({ finishedAt }) => finishedAt),
                'both runs are finished',
            );
            assert(firstInfoCodes.includes(CODE_CRON_TASK_SCHEDULED));
        });

        it('it keeps the lock it took over when the previous run ends', async () => {
            const firstRun = createGate();
            const secondRun = createGate();
            await first.mongodash.cronTask(TASK_ID, distantFuture, firstRun.pass);
            await second.mongodash.cronTask(TASK_ID, distantFuture, secondRun.pass);
            const firstResult = first.mongodash.runCronTask(TASK_ID);
            await firstRun.reached;
            await expireLock();

            const clock = shiftClientClock(sandbox, shiftMs);
            const secondResult = second.mongodash.runCronTask(TASK_ID);
            await secondRun.reached;
            clock.restore();
            const lockedBySecond = await getDocument();

            firstRun.open();
            await firstResult;
            assert.deepStrictEqual(await getDocument(), lockedBySecond);

            secondRun.open();
            await secondResult;
            assert.strictEqual((await getDocument()).lockedTill, null);
        });
    });

    it('a run does not start when another instance took the task over before the claim was answered', async () => {
        const handler = sandbox.spy(async () => undefined);
        const secondRun = createGate();
        await first.mongodash.cronTask(TASK_ID, distantFuture, handler);
        await second.mongodash.cronTask(TASK_ID, distantFuture, secondRun.pass);
        let secondResult: Promise<void> | undefined;
        const findOneAndUpdate = collection.findOneAndUpdate.bind(collection);
        const claim = sandbox.stub(collection, 'findOneAndUpdate').callsFake(async (...args: Parameters<typeof findOneAndUpdate>) => {
            claim.restore();
            const answer = await findOneAndUpdate(...args);
            await expireLock();
            secondResult = second.mongodash.runCronTask(TASK_ID);
            await secondRun.reached;
            shiftClientClock(sandbox, LOCK_TIME_MS);
            return answer;
        });

        await assert.rejects(first.mongodash.runCronTask(TASK_ID), /is locked right now/);

        assert(handler.notCalled);
        assert.notStrictEqual((await getDocument()).lockedTill, null);
        secondRun.open();
        await secondResult;
    });

    it('a run that lost its lock does not renew the lock of the instance that took over', async () => {
        const originalSetTimeout = globalThis.setTimeout;
        const fasterRenewals = (callback: () => void, ms?: number) => originalSetTimeout(callback, ms === LOCK_RENEWAL_MS ? 10 : ms);
        sandbox.stub(globalThis, 'setTimeout').callsFake(fasterRenewals as typeof setTimeout);

        const run = createGate();
        await first.mongodash.cronTask(TASK_ID, distantFuture, run.pass);
        const updateOne = sandbox.spy(collection, 'updateOne');
        const result = first.mongodash.runCronTask(TASK_ID);
        await run.reached;

        const lockedByFirst = await getDocument();
        await waitUntil(async () => (await getDocument()).lockedTill! > lockedByFirst.lockedTill!, { message: 'the lock is renewed' });

        const countRefusedUpdates = async () => (await Promise.all(updateOne.returnValues)).filter(({ matchedCount }) => matchedCount === 0).length;
        const lockedByOldVersion = await takeOverByOldVersion();
        const callsUntilTakeOver = updateOne.callCount;
        await waitUntil(async () => (await countRefusedUpdates()) > 0 || updateOne.callCount > callsUntilTakeOver, { message: 'a renewal is attempted' });
        await Promise.all(updateOne.returnValues);
        assert.deepStrictEqual(await getDocument(), lockedByOldVersion);
        await waitUntil(() => lostLocks.length > 0, { intervalMs: 5, message: 'the lost lock is reported while the task runs' });

        run.open();
        await result;
        assert.deepStrictEqual(await getDocument(), lockedByOldVersion);
        assert.strictEqual(await countRefusedUpdates(), 2, 'one renewal and the end of the run');
        assert.deepStrictEqual(lostLocks, [TASK_ID]);
        assert(firstInfoCodes.includes(CODE_CRON_TASK_FINISHED));
    });

    it('a run that started with a clock ahead leaves the lock of an older version alone', async () => {
        const run = createGate();
        await first.mongodash.cronTask(TASK_ID, distantFuture, run.pass);
        const clock = shiftClientClock(sandbox, TEN_MINUTES_MS);
        const result = first.mongodash.runCronTask(TASK_ID);
        await run.reached;
        clock.restore();
        const { startedAt } = (await getDocument()).runLog[0];
        const lockedByOldVersion = await takeOverByOldVersion();
        assert.deepStrictEqual(lockedByOldVersion.runLog[0].startedAt, startedAt, 'the older version put its entry second');

        run.open();
        await result;

        assert.deepStrictEqual(await getDocument(), lockedByOldVersion);
        assert.deepStrictEqual(lostLocks, [TASK_ID]);
    });

    it('a run that repeats the write of its outcome leaves the lock of an older version alone', async () => {
        first.setOnError(noop);
        const clock = shiftClientClock(sandbox, TEN_MINUTES_MS);
        await first.mongodash.cronTask(TASK_ID, distantFuture, async () => clock.restore());
        let lockedByOldVersion: TaskDocument | undefined;
        const updateOne = collection.updateOne.bind(collection);
        const outcome = sandbox.stub(collection, 'updateOne').callsFake(async (...args: Parameters<typeof updateOne>) => {
            await updateOne(...args);
            outcome.restore();
            lockedByOldVersion = await takeOverByOldVersion();
            throw new Error('the reply got lost');
        });

        await first.mongodash.runCronTask(TASK_ID);

        assert.deepStrictEqual(await getDocument(), lockedByOldVersion);
    });

    it('a cancelled run does not release the lock of the instance that took over', async () => {
        const handler = sandbox.spy(async () => undefined);
        await first.mongodash.cronTask(TASK_ID, distantFuture, handler);
        await first.mongodash.scheduleCronTaskImmediately(TASK_ID);

        let lockedByOldVersion: TaskDocument | undefined;
        const findOneAndUpdate = collection.findOneAndUpdate.bind(collection);
        sandbox.stub(collection, 'findOneAndUpdate').callsFake(async (...args: Parameters<typeof findOneAndUpdate>) => {
            const result = await findOneAndUpdate(...args);
            if (!lockedByOldVersion) {
                first.mongodash.stopCronTasks();
                lockedByOldVersion = await takeOverByOldVersion();
            }
            return result;
        });
        const updateOne = sandbox.spy(collection, 'updateOne');
        const findRevert = () => updateOne.getCalls().find(({ args }) => Array.isArray(args[1]) && 'runLog' in args[1][0].$set!);

        first.mongodash.startCronTasks();
        const revert = await waitUntil(findRevert, { intervalMs: 10, message: 'the cancelled run is reverted' });
        await revert.returnValue;

        assert.deepStrictEqual(await getDocument(), lockedByOldVersion);
        assert(handler.notCalled);
    });

    it('createContinuousLock stops the renewals once ownerFilter does not match', async () => {
        const locks: Collection<any> = first.mongodash.getCollection('continuousLocks');
        const lockedTill = new Date(Date.now() + 60000);
        await locks.insertOne({ _id: 'lock', lockedTill, owner: 'another' });

        let stop!: () => Promise<void>;
        await new Promise<void>((resolve) => {
            stop = createContinuousLock(locks, 'lock', 'lockedTill', 50, { ownerFilter: { owner: 'me' }, onLockLost: resolve });
        });
        await stop();

        assert.deepStrictEqual((await locks.findOne({ _id: 'lock' })).lockedTill, lockedTill);
    });
});
