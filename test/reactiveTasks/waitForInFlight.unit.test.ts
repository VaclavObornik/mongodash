import { createSandbox, SinonFakeTimers } from 'sinon';
import { getRealTime } from '../../src/getRealTime';
import { ReactiveTaskScheduler } from '../../src/reactiveTasks';
import { StopLimit, waitForInFlight } from '../../src/reactiveTasks/waitForInFlight';

describe('waitForInFlight', () => {
    const never = new Promise<void>(() => undefined);
    const endAt = (time: number) => new Promise<void>((resolve) => setTimeout(resolve, time - Date.now()));
    const sandbox = createSandbox();
    let clock: SinonFakeTimers;

    beforeEach(() => {
        clock = sandbox.useFakeTimers();
        sandbox.stub(process, 'uptime').callsFake(() => Date.now() / 1000);
    });

    afterEach(() => {
        sandbox.restore();
    });

    async function measure(work: Promise<unknown>): Promise<number> {
        let endedAt = NaN;
        work.then(() => (endedAt = Date.now()));
        await clock.tickAsync(60_000);
        return endedAt;
    }

    it('gives all waits with the same limit 2 s together', async () => {
        const limit = new StopLimit();
        const waitTwice = async () => {
            await waitForInFlight(never, limit);
            await waitForInFlight(never, limit);
        };

        expect(await measure(waitTwice())).toBeCloseTo(2000, -2);
    });

    it('does not wait longer than the work takes', async () => {
        expect(await measure(waitForInFlight(endAt(500)))).toBeCloseTo(500, -2);
    });

    describe('when the scheduler stops its workers', () => {
        function stopWorkers(tasksEndAt: number | null, workersEnd: Promise<void>): Promise<void> {
            const scheduler = new ReactiveTaskScheduler() as any;
            const worker = {
                lastTaskEndedAt: 0,
                refuseNewTasks: () => undefined,
                waitForTasks: async () => {
                    if (tasksEndAt === null) return;
                    await endAt(tasksEndAt);
                    worker.lastTaskEndedAt = getRealTime();
                },
            };
            scheduler.worker = worker;
            scheduler.concurrentRunner = { stop: () => workersEnd };
            return scheduler.stopWorkers(new StopLimit());
        }

        it('ends after 2 s when a poll hangs', async () => {
            expect(await measure(stopWorkers(null, never))).toBeCloseTo(2000, -2);
        });

        it('waits for a poll that ends soon after a long task', async () => {
            expect(await measure(stopWorkers(10_000, endAt(11_000)))).toBeCloseTo(11_000, -2);
        });

        it('gives up on a hanging poll 2 s after a long task', async () => {
            expect(await measure(stopWorkers(10_000, never))).toBeCloseTo(12_000, -2);
        });
    });
});
