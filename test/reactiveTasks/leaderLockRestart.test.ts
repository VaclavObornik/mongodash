import { createSandbox } from 'sinon';
import { REACTIVE_TASK_META_DOC_ID } from '../../src/reactiveTasks/ReactiveTaskTypes';
import { getNewInstance, Instance, waitUntil } from '../testHelpers';
import { shiftClientClock } from '../testHelpersClock';

jest.setTimeout(20_000);

const TEN_MINUTES_MS = 10 * 60 * 1000;

describe('Leader lock - processes with the same instanceId', () => {
    const sandbox = createSandbox();
    let processes: Instance[];

    beforeEach(() => {
        processes = [];
    });

    afterEach(async () => {
        sandbox.restore();
        await Promise.all(processes.map((process) => process.cleanUpInstance()));
    });

    async function startProcess(serverTime?: Date): Promise<Instance> {
        const process = getNewInstance();
        const isFirst = processes.push(process) === 1;
        await process.initInstance({ runCronTasks: false, instanceId: 'the same' }, !isFirst);
        if (serverTime) {
            const dbPrototype = Object.getPrototypeOf(process.mongodash.getMongoClient().db());
            const { command } = dbPrototype;
            sandbox.stub(dbPrototype, 'command').callsFake(async function (this: unknown, ...args: any[]) {
                const reply = await command.apply(this, args);
                return 'hello' in args[0] ? { ...reply, localTime: serverTime } : reply;
            });
        }
        process.mongodash._scheduler.updateInternalOptions({ lockHeartbeatMs: 50 });
        await process.mongodash.startReactiveTasks();
        return process;
    }

    const isLeader = ({ mongodash }: Instance): boolean => (mongodash._scheduler as any).leaderElector.isLeader;
    const getGlobals = ({ mongodash }: Instance) => mongodash.getCollection<any>('_mongodash_globals');
    const readLock = async (process: Instance) => (await getGlobals(process).findOne({ _id: REACTIVE_TASK_META_DOC_ID }))!.lock;

    it.each([
        ['stands still', 0],
        ['goes back after a change of the primary', -TEN_MINUTES_MS],
    ])('the later process leads when the time of the server %s', async (_name, shiftMs) => {
        const serverTime = new Date();
        const older = await startProcess(serverTime);
        expect(isLeader(older)).toBe(true);

        const newer = await startProcess(new Date(serverTime.getTime() + shiftMs));

        expect(isLeader(newer)).toBe(true);
        await waitUntil(() => !isLeader(older), { intervalMs: 10, message: 'the older process steps down' });
        await older.mongodash.stopReactiveTasks();
        expect((await readLock(newer)).runId).toBe(2);
    });

    describe.each([
        ['behind', -TEN_MINUTES_MS],
        ['ahead', TEN_MINUTES_MS],
    ])('when the clock of the later process is %s', (_name, shiftMs) => {
        it('it takes over the lock of a crashed one at once', async () => {
            const crashed = await startProcess();
            const lock = await readLock(crashed);
            await crashed.mongodash.stopReactiveTasks();
            await getGlobals(crashed).updateOne({ _id: REACTIVE_TASK_META_DOC_ID }, { $set: { lock } });

            shiftClientClock(sandbox, shiftMs);
            const restarted = await startProcess();

            expect(isLeader(restarted)).toBe(true);
        });

        it('only it leads while both are alive', async () => {
            const older = await startProcess();
            expect(isLeader(older)).toBe(true);

            const clock = shiftClientClock(sandbox, shiftMs);
            const newer = await startProcess();
            clock.restore();

            await waitUntil(() => !isLeader(older), { intervalMs: 10, message: 'the older process steps down' });
            expect(isLeader(newer)).toBe(true);
            const { runId } = await readLock(newer);
            const { expiresAtByServer } = await readLock(newer);
            await waitUntil(async () => (await readLock(newer)).expiresAtByServer.serverTime > expiresAtByServer.serverTime, { message: 'a renewal' });
            expect((await readLock(newer)).runId).toBe(runId);
            expect([isLeader(older), isLeader(newer)]).toEqual([false, true]);
        });
    });
});
