import { createSandbox, SinonFakeTimers } from 'sinon';
import { MetricsCollector } from '../../src/reactiveTasks/MetricsCollector';

const PUSH_INTERVAL_MS = 1000;

type PendingWrite = { finish: () => void; fail: (error: Error) => void; options: { maxTimeMS?: number } };

describe('MetricsCollector - pushes slower than the push interval', () => {
    const sandbox = createSandbox();
    let clock: SinonFakeTimers;
    let writes: PendingWrite[];
    let errors: Error[];
    let collector: MetricsCollector;

    function createCollector(updateOne: (...args: any[]) => Promise<unknown>, monitoring: object = {}) {
        return new MetricsCollector(
            'instance',
            {} as any,
            { updateOne } as any,
            { isLeader: false } as any,
            { enabled: true, pushIntervalMs: PUSH_INTERVAL_MS, ...monitoring },
            (error) => errors.push(error),
        );
    }

    const pendingWrite = (_filter: unknown, _update: unknown, options: PendingWrite['options']) =>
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

    it('keeps the time limit within what the server accepts', async () => {
        await collector.stop();
        collector = createCollector(pendingWrite, { pushIntervalMs: 2 ** 31 - 1 });
        collector.start();
        await settle();

        expect(writes[0].options.maxTimeMS).toBe(2 ** 31 - 1);
    });

    it('reports a hanging push once', async () => {
        collector.start();
        await settle();

        clock.tick(6 * PUSH_INTERVAL_MS);
        expect(errors).toEqual([]);

        clock.tick(20 * PUSH_INTERVAL_MS);
        expect(errors.map(({ message }) => message)).toEqual([
            'A push of reactive task metrics has been running for 7000 ms. This instance saves no metrics until it ends.',
        ]);
    });

    it('does not take a brief stall for an error when the push interval is very short', async () => {
        await collector.stop();
        collector = createCollector(pendingWrite, { pushIntervalMs: 50 });
        collector.start();
        await settle();
        expect(writes[0].options.maxTimeMS).toBe(5000);

        clock.tick(6950);
        expect(errors).toEqual([]);

        clock.tick(5000);
        expect(errors).toHaveLength(1);
    });

    it('reports the next hanging push again', async () => {
        collector.start();
        await settle();
        clock.tick(10 * PUSH_INTERVAL_MS);
        writes[0].finish();
        await settle();

        clock.tick(10 * PUSH_INTERVAL_MS);

        expect(writes).toHaveLength(2);
        expect(errors).toHaveLength(2);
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

        it('does not report a client that is already closed', async () => {
            collector.start();
            await settle();
            writes[0].finish();
            await settle();

            const stopping = collector.stop();
            await settle();
            const error = new Error('Client must be connected before running operations');
            error.name = 'MongoNotConnectedError';
            writes[1].fail(error);
            await stopping;

            expect(errors).toEqual([]);
        });

        it('reports another failure', async () => {
            collector.start();
            await settle();
            writes[0].finish();
            await settle();

            const stopping = collector.stop();
            await settle();
            writes[1].fail(new Error('not authorized'));
            await stopping;

            expect(errors.map(({ message }) => message)).toEqual(['not authorized']);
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
