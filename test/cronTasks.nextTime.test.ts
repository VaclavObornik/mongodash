import { createSandbox, SinonFakeTimers } from 'sinon';
import { CODE_CRON_TASK_SCHEDULED, StaticInterval } from '../src';
import { createGate, getNewInstance, Instance, waitUntil } from './testHelpers';
import { shiftClientClock } from './testHelpersClock';

jest.setTimeout(20_000);

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const LOCK_RENEWAL_MS = MINUTE;

describe('cronTasks - the interval function gives no usable time after a run', () => {
    const sandbox = createSandbox();
    const setTimeout = globalThis.setTimeout;
    let instances: Instance[];
    let clock: SinonFakeTimers;
    let errors: Error[];
    let scheduled: Date[];
    let runs: number;
    let asked: number;
    let getInterval: () => unknown;
    let tz: string | undefined;
    let passedMs: number;

    beforeEach(() => {
        tz = undefined;
        passedMs = 0;
        const uptime = process.uptime.bind(process);
        sandbox.stub(process, 'uptime').callsFake(() => uptime() + passedMs / 1000);
        [instances, errors, scheduled, runs, asked] = [[], [], [], 0, 0];
        clock = shiftClientClock(sandbox, 0);
        getInterval = () => new Date();
    });

    afterEach(async () => {
        sandbox.restore();
        await Promise.all(instances.map((instance) => instance.cleanUpInstance()));
    });

    const start = async (handler: () => Promise<unknown> = async () => undefined) => {
        const instance = getNewInstance();
        instances.push(instance);
        const onInfo = ({ code, nextRunDate }: any) => void (code === CODE_CRON_TASK_SCHEDULED && scheduled.push(nextRunDate));
        const options = { onError: (error: Error) => errors.push(error), onInfo, cronExpressionParserOptions: { tz } };
        await instance.initInstance(options, { keepDatabase: instances.length > 1 });
        const interval = () => {
            asked++;
            return getInterval() as StaticInterval;
        };
        await instance.mongodash.cronTask('task', interval, async () => {
            runs++;
            await handler();
        });
        return instance.mongodash;
    };
    const getMessages = () => errors.map(({ message }) => message);
    const getTasks = () => instances[0].mongodash.getCollection<any>('cronTasks');
    const readTask = async () => (await getTasks().findOne({ _id: 'task' }))!;
    const fail = () => {
        throw new Error('config service is down');
    };
    const waitForRuns = (count: number) =>
        waitUntil(async () => runs >= count && (await readTask()).lockedTill === null, { intervalMs: 10, message: `${count} runs have ended` });
    /** The first run is over, and the interval function fails after it. */
    const startAndRunOnce = async (failure: () => unknown = fail) => {
        const mongodash = await start(async () => void (runs === 1 && (getInterval = failure)));
        await waitForRuns(1);
        return mongodash;
    };
    const passTime = async (mongodash: Instance['mongodash'], ms: number) => {
        const askedBefore = asked;
        clock.setSystemTime(Date.now() + ms);
        passedMs += ms;
        mongodash.startCronTasks();
        await waitUntil(async () => asked > askedBefore && (await readTask()).lockedTill === null, { intervalMs: 10, message: 'the function was asked again' });
    };
    /** The event comes after the write. */
    const expectScheduled = async (time: Date) => {
        await waitUntil(() => scheduled.length > 0, { intervalMs: 10, message: 'the next time is reported' });
        expect(scheduled).toEqual([time]);
    };
    const expectSoon = (time: Date, ms: number) => {
        // A pause doubles the delays before it, so a fixed tolerance would not be enough.
        const pause = time.getTime() - Date.now();
        expect(pause).toBeGreaterThan(ms / 1.5);
        expect(pause).toBeLessThan(ms * 1.5);
    };

    it.each<[string, () => unknown, RegExp]>([
        ['throws', fail, /config service is down/],
        ['rejects', async () => fail(), /config service is down/],
        ['returns null', () => null, /Invalid interval/],
        ['returns NaN', () => NaN, /finite/],
        ['returns an Invalid Date', () => new Date(NaN), /Invalid Date/],
    ])('asks again and does not run the task again when it %s', async (_name, failure, message) => {
        const mongodash = await startAndRunOnce(failure);
        for (const pause of [5 * SECOND, 5 * SECOND, 10 * SECOND]) await passTime(mongodash, pause);
        expect(scheduled).toEqual([]);

        getInterval = () => '1h';
        await passTime(mongodash, 5 * MINUTE);

        const { runSince, runLog, intervalRetry } = await readTask();
        expect(runs).toBe(1);
        expect(runLog).toEqual([{ startedAt: expect.any(Date), finishedAt: expect.any(Date), error: null }]);
        expect(runSince.getTime()).toBe(runLog[0].finishedAt.getTime() + HOUR);
        expect(intervalRetry).toBeUndefined();
        await expectScheduled(runSince);
        expect(getMessages()).toEqual([expect.stringMatching(message)]);
    });

    it('names the task in the report and keeps the error of the function as its cause', async () => {
        const reason = Object.assign(new Error('config service is down'), { code: 'ECONNREFUSED' });

        await startAndRunOnce(() => Promise.reject(reason));

        expect(getMessages()).toEqual(["The cron task 'task' does not run, because its interval gives no next time: config service is down"]);
        expect((errors[0] as Error & { cause: unknown }).cause).toBe(reason);
    });

    it('asks again after longer and longer pauses of up to 5 minutes', async () => {
        const mongodash = await startAndRunOnce();
        expectSoon((await readTask()).runSince, 5 * SECOND);

        await passTime(mongodash, 100 * SECOND);
        expectSoon((await readTask()).runSince, 100 * SECOND);

        await passTime(mongodash, 2 * HOUR);
        expectSoon((await readTask()).runSince, 5 * MINUTE);
        expect(runs).toBe(1);
    });

    it('does not run the task again after a restart', async () => {
        await startAndRunOnce();
        await instances[0].mongodash.stopCronTasks();
        const { runLog } = await readTask();

        getInterval = () => '1h';
        await passTime(await start(), 5 * SECOND);

        expect((await readTask()).runSince.getTime()).toBe(runLog[0].finishedAt.getTime() + HOUR);
        expect(runs).toBe(1);
    });

    it.each<[string, (mongodash: Instance['mongodash']) => Promise<void>]>([
        ['scheduleCronTaskImmediately', (mongodash) => mongodash.scheduleCronTaskImmediately('task')],
        ['runCronTask', (mongodash) => mongodash.runCronTask('task')],
    ])('still runs the task when it is started by %s', async (_name, startManually) => {
        const mongodash = await startAndRunOnce();

        await startManually(mongodash);

        await waitUntil(() => runs === 2, { intervalMs: 10, message: 'the task runs' });
    });

    it('runs the task at a time that a later run has planned, also when the function was to be asked again just then', async () => {
        const mongodash = await startAndRunOnce();
        const { at } = (await readTask()).intervalRetry;
        getInterval = () => (Date.now() < at ? at : '1h');
        await mongodash.runCronTask('task');
        expect((await readTask()).runSince).toEqual(at);

        await passTime(mongodash, 5 * SECOND);

        expect(runs).toBe(3);
    });

    it('runs the task when an older version has planned it meanwhile', async () => {
        const mongodash = await startAndRunOnce();
        expect((await readTask()).intervalRetry.at).toEqual((await readTask()).runSince);

        await getTasks().updateOne({ _id: 'task' }, { $set: { runSince: new Date() } });
        mongodash.startCronTasks();

        await waitUntil(() => runs === 2, { intervalMs: 10, message: 'the task runs' });
    });

    it('runs the task once for the CRON times that were missed meanwhile', async () => {
        const mongodash = await startAndRunOnce();

        getInterval = () => 'CRON 0 * * * *';
        await passTime(mongodash, 3 * HOUR);
        await waitForRuns(2);

        const { runSince } = await readTask();
        expect(runSince.getTime()).toBeGreaterThan(Date.now());
        expect(runSince.getTime()).toBeLessThanOrEqual(Date.now() + HOUR);
    });

    it.each([
        ['throws', 'Australia/Lord_Howe', 'CRON 0 0 3 * * *', '2027-04-02T15:59:59Z', '2027-04-03T14:30:01Z', '2027-04-03T16:30:00Z'],
        ['gives an earlier time', 'Pacific/Chatham', 'CRON 0 */15 * * * *', '2027-04-03T12:59:59Z', '2027-04-03T13:15:01Z', '2027-04-03T13:30:00Z'],
    ])('goes on after a change of the clocks for which cron-parser %s', async (_name, timeZone, expression, beforeRun, afterChange, next) => {
        tz = timeZone;
        getInterval = () => expression;
        clock.setSystemTime(new Date(beforeRun));
        const mongodash = await start();
        await waitForRuns(1);

        await passTime(mongodash, Date.parse(afterChange) - Date.now());

        expect((await readTask()).runSince).toEqual(new Date(next));
        expect(runs).toBe(1);
        expect(errors).toHaveLength(1);
    });

    describe('because it does not answer', () => {
        let answer: ReturnType<typeof createGate>;
        const hang = async () => (await answer.pass(), '1h');

        beforeEach(() => {
            answer = createGate();
            const fasterRenewals = (callback: () => void, ms?: number) => setTimeout(callback, ms === LOCK_RENEWAL_MS ? 10 : ms);
            sandbox.stub(globalThis, 'setTimeout').callsFake(fasterRenewals as typeof setTimeout);
        });

        const expectLockUntilAnswer = async () => {
            await answer.reached;
            const { lockedTill } = await readTask();
            await waitUntil(async () => (await readTask()).lockedTill > lockedTill, { intervalMs: 10, message: 'the lock is renewed' });

            answer.open();
            await waitUntil(async () => (await readTask()).lockedTill === null, { intervalMs: 10, message: 'the lock is released' });
            expect(runs).toBe(1);
        };

        it('keeps the lock of the run', async () => {
            await start(async () => void (getInterval = hang));

            await expectLockUntilAnswer();
        });

        it('keeps the lock also when it is asked again', async () => {
            const mongodash = await startAndRunOnce();
            getInterval = hang;
            clock.setSystemTime(Date.now() + 5 * SECOND);
            mongodash.startCronTasks();

            await expectLockUntilAnswer();
        });
    });

    it.each<[string, () => StaticInterval]>([
        ['a later time', () => '1m'],
        ['the present time', () => new Date()],
    ])('reports the next failure after the function gave %s', async (_name, recover) => {
        const mongodash = await startAndRunOnce();
        getInterval = () => ((getInterval = fail), recover());
        await passTime(mongodash, 5 * SECOND);

        clock.setSystemTime(Date.now() + MINUTE);
        mongodash.startCronTasks();
        await waitForRuns(2);

        expect(getMessages()).toEqual([expect.stringMatching(/config service is down/), expect.stringMatching(/config service is down/)]);
    });

    describe('because the date is in the past', () => {
        const startWithDate = async (handler?: () => Promise<unknown>, date = new Date(Date.now() + 300)) => {
            getInterval = () => date;
            const mongodash = await start(handler);
            await waitForRuns(1);
            return mongodash;
        };

        const expectGrowingPauses = async (mongodash: Instance['mongodash']) => {
            expectSoon((await readTask()).runSince, 5 * SECOND);
            for (const [passed, nextPause] of [
                [5, 5],
                [5, 10],
                [10, 20],
            ]) {
                await passTime(mongodash, passed * SECOND);
                expectSoon((await readTask()).runSince, nextPause * SECOND);
            }
        };

        it.each<[string, number]>([
            ['a fixed date', 300],
            ['a date that was over at the registration', -HOUR],
        ])('runs the task again after longer and longer pauses for %s, and reports it every hour', async (_name, ms) => {
            const mongodash = await startWithDate(undefined, new Date(Date.now() + ms));

            await expectGrowingPauses(mongodash);
            expect(runs).toBe(4);
            expect(getMessages()).toEqual([expect.stringMatching(/'task' gave the same past date again/)]);

            await passTime(mongodash, HOUR);
            expectSoon((await readTask()).runSince, 5 * MINUTE);
            expect(runs).toBe(5);
            expect(errors).toHaveLength(2);
        });

        it('runs the task for every item of a queue in which several items have the same time', async () => {
            const [time, nextTime] = [300, 301].map((ms) => new Date(Date.now() + ms));
            const items = [time, time, nextTime, nextTime, new Date(Date.now() + HOUR)];
            getInterval = () => items[0];
            const mongodash = await start(async () => void items.shift());
            await waitForRuns(1);

            await passTime(mongodash, 5 * SECOND);
            await waitForRuns(3);
            await passTime(mongodash, 5 * SECOND);

            expect(runs).toBe(4);
            expect((await readTask()).runSince).toEqual(items[0]);
            expect(errors).toHaveLength(1);
        });

        it('waits also when the same date comes after a manual run', async () => {
            const mongodash = await startWithDate();
            clock.setSystemTime(Date.now() + SECOND);

            await mongodash.runCronTask('task');

            expectSoon((await readTask()).runSince, 5 * SECOND);
        });

        it('runs a task that failed again and again until it succeeds, also on other instances', async () => {
            const later = new Date(Date.now() + 24 * HOUR);
            const handler = async () => {
                if (runs < 5) throw new Error('mail server is down');
                getInterval = () => later;
            };
            await startWithDate(handler);
            await instances[0].mongodash.stopCronTasks();
            const other = await start(handler);

            await expectGrowingPauses(other);
            await passTime(other, 20 * SECOND);

            expect(runs).toBe(5);
            expect((await readTask()).runSince).toEqual(later);
            expect(new Set(getMessages())).toEqual(new Set(['mail server is down']));
        });

        it('keeps running a task whose function always gives the present time, but not without a pause', async () => {
            await start();
            await waitForRuns(4);

            const starts = (await readTask()).runLog.map(({ startedAt }: { startedAt: Date }) => startedAt.getTime());
            const pauses = starts.slice(1).map((startedAt: number, index: number) => starts[index] - startedAt);
            expect(Math.min(...pauses)).toBeGreaterThan(150);
            expect(errors).toEqual([]);
        });
    });
});
