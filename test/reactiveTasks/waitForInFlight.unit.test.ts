import { SinonFakeTimers, useFakeTimers } from 'sinon';
import { ReactiveTaskScheduler } from '../../src/reactiveTasks';
import { StopLimit, waitForInFlight } from '../../src/reactiveTasks/waitForInFlight';

describe('waitForInFlight', () => {
    const never = new Promise<void>(() => undefined);
    const endAt = (time: number) => new Promise<void>((resolve) => setTimeout(resolve, time - Date.now()));
    let clock: SinonFakeTimers;

    beforeEach(() => {
        clock = useFakeTimers();
    });

    afterEach(() => {
        clock.restore();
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
        function stopWorkers(handlersEndAt: number | null, workersEnd: Promise<void>): Promise<void> {
            const scheduler = new ReactiveTaskScheduler() as any;
            const worker = {
                lastHandlerEndedAt: 0,
                refuseNewTasks: () => undefined,
                waitForHandlers: async () => {
                    if (handlersEndAt === null) return;
                    await endAt(handlersEndAt);
                    worker.lastHandlerEndedAt = Date.now();
                },
            };
            scheduler.worker = worker;
            scheduler.concurrentRunner = { stop: () => workersEnd };
            return scheduler.stopWorkers(new StopLimit());
        }

        it('ends after 2 s when a poll hangs', async () => {
            expect(await measure(stopWorkers(null, never))).toBeCloseTo(2000, -2);
        });

        it('waits until the outcome of a long handler is stored', async () => {
            expect(await measure(stopWorkers(10_000, endAt(11_000)))).toBeCloseTo(11_000, -2);
        });

        it('gives up on the outcome 2 s after the handler', async () => {
            expect(await measure(stopWorkers(10_000, never))).toBeCloseTo(12_000, -2);
        });
    });
});
