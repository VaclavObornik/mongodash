import { createSandbox, SinonFakeTimers } from 'sinon';

const PUSH_INTERVAL_MS = 1000;

let realTime = 0;

function loadCollector(): typeof import('../../src/reactiveTasks/MetricsCollector').MetricsCollector {
    let Collector: any;
    jest.isolateModules(() => ({ MetricsCollector: Collector } = require('../../src/reactiveTasks/MetricsCollector')));
    return Collector;
}

const MetricsCollector = loadCollector();

beforeEach(() => jest.spyOn(process, 'uptime').mockImplementation(() => realTime / 1000));
afterEach(() => jest.restoreAllMocks());

type PendingWrite = { finish: () => void; fail: (error: Error) => void; options: { maxTimeMS?: number } };

describe('MetricsCollector - pushes slower than the push interval', () => {
    const sandbox = createSandbox();
    let clock: SinonFakeTimers;
    let writes: PendingWrite[];
    let errors: Error[];
    let collector: InstanceType<typeof MetricsCollector>;

    /** During each write a retry is counted, so that the next push has something to save. */
    function createCollector(bulkWrite: (...args: any[]) => Promise<unknown>, monitoring: object = {}, Collector = MetricsCollector) {
        const countAndWrite = (...args: any[]) => {
            created.recordRetry('task');
            return bulkWrite(...args);
        };
        const created = new Collector(
            'instance',
            {} as any,
            { bulkWrite: countAndWrite } as any,
            { isLeader: false } as any,
            { enabled: true, pushIntervalMs: PUSH_INTERVAL_MS, ...monitoring },
            (error) => errors.push(error),
        );
        return created;
    }

    const pendingWrite = (_operations: unknown, options: PendingWrite['options']) =>
        new Promise<void>((finish, fail) => writes.push({ finish, fail, options }));

    beforeEach(() => {
        clock = sandbox.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
        writes = [];
        errors = [];
        collector = createCollector(pendingWrite);
    });

    afterEach(async () => {
        const stopping = collector.stop();
        while (writes.length > 0) {
            writes.splice(0).forEach(({ finish }) => finish());
            await settle();
        }
        await stopping;
        sandbox.restore();
    });

    const settle = async () => {
        for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
    };

    const advance = (ms: number, intervalMs = PUSH_INTERVAL_MS) => {
        for (let passed = 0; passed < ms; passed += intervalMs) {
            realTime += intervalMs;
            clock.tick(intervalMs);
        }
    };

    async function startWithSlowFirstWrite() {
        collector.start();
        await settle();
        expect(writes).toHaveLength(1);
        clock.tick(3 * PUSH_INTERVAL_MS);
        await settle();
    }

    it('waits on stop for the write that started first', async () => {
        await startWithSlowFirstWrite();
        writes.slice(1).forEach(({ finish }) => finish());

        let stopped = false;
        const stopping = collector.stop().then(() => (stopped = true));
        await settle();
        expect(stopped).toBe(false);

        writes[0].finish();
        await stopping;
    });

    it('has only one write in flight, so an older one cannot replace newer metrics', async () => {
        await startWithSlowFirstWrite();

        expect(writes).toHaveLength(1);
    });

    it('pushes once more as soon as a write that outlasted an interval ends', async () => {
        await startWithSlowFirstWrite();

        writes[0].finish();
        await settle();
        expect(writes).toHaveLength(2);

        writes[1].finish();
        await settle();
        expect(writes).toHaveLength(2);

        clock.tick(PUSH_INTERVAL_MS);
        await settle();
        expect(writes).toHaveLength(3);
    });

    it('pushes once more after a write that outlasted exactly one interval', async () => {
        collector.start();
        await settle();
        clock.tick(PUSH_INTERVAL_MS);

        writes[0].finish();
        await settle();

        expect(writes).toHaveLength(2);
    });

    it.each([1.2, 1.9, 2])('saves values within two intervals of each other when a write takes %s intervals', async (writeIntervals) => {
        expect(Math.max(...(await getSaveGaps(writeIntervals)))).toBeLessThanOrEqual(2 * PUSH_INTERVAL_MS);
    });

    it('waits only for the write itself when it takes more than two intervals', async () => {
        const gaps = await getSaveGaps(2.5);

        expect(new Set(gaps)).toEqual(new Set([2.5 * PUSH_INTERVAL_MS]));
    });

    async function getSaveGaps(writeIntervals: number): Promise<number[]> {
        clock.restore();
        clock = sandbox.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout', 'Date'] });
        const savedAt: number[] = [];
        let running = 0;
        collector = createCollector(async () => {
            running++;
            expect(running).toBe(1);
            await new Promise((resolve) => setTimeout(resolve, writeIntervals * PUSH_INTERVAL_MS));
            running--;
            savedAt.push(Date.now());
        });

        collector.start();
        await clock.tickAsync(30 * PUSH_INTERVAL_MS);
        const stopping = collector.stop();
        await clock.tickAsync(10 * PUSH_INTERVAL_MS);
        await stopping;

        return savedAt.slice(1, -2).map((time, i) => time - savedAt[i]);
    }

    it('pushes again after a failed write', async () => {
        collector.start();
        await settle();
        writes[0].fail(new Error('write failed'));
        await settle();

        clock.tick(PUSH_INTERVAL_MS);
        await settle();

        expect(writes).toHaveLength(2);
        expect(errors.map(({ message }) => message)).toEqual(['write failed']);
    });

    it('does not retry in a loop when writes fail', async () => {
        await startWithSlowFirstWrite();

        writes[0].fail(new Error('slow failure'));
        await settle();
        expect(writes).toHaveLength(2);

        writes[1].fail(new Error('fast failure'));
        await settle();
        expect(writes).toHaveLength(2);
    });

    it('lets the server end a write that takes too long', async () => {
        collector.start();
        await settle();

        expect(writes[0].options.maxTimeMS).toBe(5 * PUSH_INTERVAL_MS);
    });

    it.each([
        [2 ** 31 - 1, 2 ** 31 - 1],
        [1000.1, 5001],
        [50, 5000],
    ])('keeps the time limit within what the server accepts (interval %s)', async (pushIntervalMs, maxTimeMS) => {
        collector = createCollector(pendingWrite, { pushIntervalMs });
        collector.start();
        await settle();

        expect(writes[0].options.maxTimeMS).toBe(maxTimeMS);
    });

    describe('hanging push', () => {
        const getMessages = () => errors.map(({ message }) => message);

        it('is reported once', async () => {
            collector.start();
            await settle();

            advance(6 * PUSH_INTERVAL_MS);
            expect(errors).toEqual([]);

            advance(20 * PUSH_INTERVAL_MS);
            expect(getMessages()).toEqual(['A push of reactive task metrics has been running for 7000 ms. No other push starts until it ends.']);
        });

        it('is reported with its real duration when it started between two intervals', async () => {
            collector.start();
            await settle();
            advance(PUSH_INTERVAL_MS);
            realTime += PUSH_INTERVAL_MS / 2;
            writes[0].finish();
            await settle();
            realTime -= PUSH_INTERVAL_MS / 2;

            advance(7 * PUSH_INTERVAL_MS);
            expect(errors).toEqual([]);

            advance(PUSH_INTERVAL_MS);
            expect(getMessages()).toEqual([expect.stringContaining('running for 7500 ms')]);
        });

        it('is reported once, also when the hanging write fails in the end', async () => {
            collector.start();
            await settle();
            advance(10 * PUSH_INTERVAL_MS);
            expect(errors).toHaveLength(1);

            writes[0].fail(new Error('operation exceeded time limit'));
            await settle();

            expect(getMessages()).toEqual([expect.stringContaining('has been running for')]);
        });

        it('is reported again when the next push hangs too', async () => {
            collector.start();
            await settle();
            advance(10 * PUSH_INTERVAL_MS);
            writes[0].finish();
            await settle();

            advance(10 * PUSH_INTERVAL_MS);

            expect(writes).toHaveLength(2);
            expect(errors).toHaveLength(2);
        });

        it('is not reported for a brief stall when the push interval is very short', async () => {
            collector = createCollector(pendingWrite, { pushIntervalMs: 50 });
            collector.start();
            await settle();

            advance(6950, 50);
            expect(errors).toEqual([]);

            advance(5000, 50);
            expect(errors).toHaveLength(1);
        });

        it('is not reported when only the event loop was blocked', async () => {
            collector.start();
            await settle();

            realTime += 100 * PUSH_INTERVAL_MS;
            clock.tick(PUSH_INTERVAL_MS);

            expect(errors).toEqual([]);
        });

        it.each(['before', 'after'])('is not reported when only fake timers move that were installed %s mongodash was loaded', async (order) => {
            jest.restoreAllMocks();
            clock.restore();
            const installFakeTimers = () => (clock = sandbox.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date', 'performance', 'hrtime'] }));
            if (order === 'before') installFakeTimers();
            collector = createCollector(pendingWrite, {}, loadCollector());
            if (order === 'after') installFakeTimers();
            collector.start();
            await settle();

            clock.tick(1000 * PUSH_INTERVAL_MS);

            expect(errors).toEqual([]);
        });
    });

    describe('while the leader collects the metrics of all instances', () => {
        const failure = new Error('connection closed');
        let failCollection: () => void;
        let leaderElector: { isLeader: boolean };
        let saveStats: jest.Mock;

        beforeEach(() => {
            const statistics = new Promise((_resolve, reject) => (failCollection = () => reject(failure)));
            statistics.catch(() => undefined);
            leaderElector = { isLeader: true };
            saveStats = jest.fn(async () => undefined);
            collector = new MetricsCollector(
                'instance',
                { getAllEntries: () => [{ repository: { getStatistics: () => statistics }, tasks: new Map() }] } as any,
                { bulkWrite: async () => undefined, updateOne: saveStats, findOne: () => statistics } as any,
                leaderElector as any,
                { enabled: true, pushIntervalMs: PUSH_INTERVAL_MS },
                (error) => errors.push(error),
            );
        });

        it('errors are reported', async () => {
            collector.start();
            await settle();

            failCollection();
            await settle();

            expect(errors.length).toBeGreaterThan(0);
            expect(new Set(errors)).toEqual(new Set([failure]));
        });

        it('errors are not reported once a stop was asked for', async () => {
            collector.start();
            await settle();
            const stopping = collector.stop();
            await settle();

            failCollection();
            await stopping;

            expect(errors).toEqual([]);
        });

        it.each([
            ['the lead is lost', () => void (leaderElector.isLeader = false)],
            ['stop() gives up on it', () => collector.stop()],
        ])('nothing is saved when %s', async (_name, interrupt) => {
            collector.start();
            await settle();

            await interrupt();
            failCollection();
            await settle();

            expect(saveStats).not.toHaveBeenCalled();
        });
    });

    it('reports a regular push that fails on a closed client', async () => {
        collector.start();
        await settle();
        const error = new Error('Operation interrupted because client was closed');
        error.name = 'MongoClientClosedError';

        writes[0].fail(error);
        await settle();

        expect(errors).toEqual([error]);
    });

    describe('last push on stop', () => {
        it('starts after the running push and only once', async () => {
            await startWithSlowFirstWrite();

            const stopping = collector.stop();
            await settle();
            expect(writes).toHaveLength(1);

            writes[0].finish();
            await settle();
            expect(writes).toHaveLength(2);

            writes[1].finish();
            await stopping;
            await collector.stop();
            expect(writes).toHaveLength(2);
        });

        it('waits for the running handlers', async () => {
            collector.start();
            await settle();
            writes[0].finish();
            await settle();
            let finishHandlers!: () => void;

            const stopping = collector.stop(new Promise<void>((resolve) => (finishHandlers = resolve)));
            clock.tick(3 * PUSH_INTERVAL_MS);
            await settle();
            expect(writes).toHaveLength(1);

            finishHandlers();
            await settle();
            expect(writes).toHaveLength(2);
            writes[1].finish();
            await stopping;
        });

        it.each([
            ['the collector was not started', {}, false],
            ['metrics are not saved to the database', { scrapeMode: 'local' }, true],
        ])('does not happen when %s', async (_name, monitoring, started) => {
            collector = createCollector(pendingWrite, monitoring);
            if (started) collector.start();

            await collector.stop();

            expect(writes).toHaveLength(0);
        });

        it.each(['MongoNotConnectedError', 'MongoExpiredSessionError', 'MongoServerError'])('reports no error (%s)', async (name) => {
            collector.start();
            await settle();
            writes[0].finish();
            await settle();

            const stopping = collector.stop();
            await settle();
            writes[1].fail(Object.assign(new Error('write failed'), { name }));
            await stopping;

            expect(errors).toEqual([]);
        });

        it('is given up with the running push and stays silent afterwards', async () => {
            await startWithSlowFirstWrite();

            await collector.stop();
            writes[0].fail(new Error('connection closed'));
            await settle();

            expect(writes).toHaveLength(1);
            expect(errors).toEqual([]);
        });
    });
});
