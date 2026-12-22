import { createSandbox, SinonFakeTimers } from 'sinon';
import { MetricsCollector } from '../../src/reactiveTasks/MetricsCollector';

const PUSH_INTERVAL_MS = 1000;

type PendingWrite = { finish: () => void; fail: (error: Error) => void };

describe('MetricsCollector - pushes slower than the push interval', () => {
    const sandbox = createSandbox();
    let clock: SinonFakeTimers;
    let writes: PendingWrite[];
    let errors: Error[];
    let collector: MetricsCollector;

    beforeEach(() => {
        clock = sandbox.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
        writes = [];
        errors = [];
        const updateOne = () => new Promise<void>((finish, fail) => writes.push({ finish, fail }));
        collector = new MetricsCollector(
            'instance',
            {} as any,
            { updateOne } as any,
            { isLeader: false } as any,
            { enabled: true, pushIntervalMs: PUSH_INTERVAL_MS },
            (error) => errors.push(error),
        );
    });

    afterEach(async () => {
        writes.forEach(({ finish }) => finish());
        await collector.stop();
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

    it('pushes again on the first interval after a slow write', async () => {
        await startWithSlowFirstWrite();
        const slowWrites = writes.length;

        writes.forEach(({ finish }) => finish());
        await settle();
        expect(writes).toHaveLength(slowWrites);

        clock.tick(PUSH_INTERVAL_MS);
        await settle();
        expect(writes).toHaveLength(slowWrites + 1);
    });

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
});
