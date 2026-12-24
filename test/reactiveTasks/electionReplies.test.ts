import { createSandbox } from 'sinon';
import { getNewInstance, waitUntil } from '../testHelpers';
import { FaultyProxy } from '../testHelpersProxy';

jest.setTimeout(60_000);

const COLLECTION = 'electionReplies';
const RUN_NUMBER = 'leaderRunCounter';
const LOCK = '$lock.expiresAt';
const ONE_MEMBER = '\x10w\0\x01'; // { w: 1 } in BSON

describe('Reactive Tasks - replies to the election that never come', () => {
    const sandbox = createSandbox();
    let proxy: FaultyProxy;
    let instance: ReturnType<typeof getNewInstance>;
    let handled: string[];
    let errors: string[];

    beforeEach(async () => {
        proxy = new FaultyProxy();
        instance = getNewInstance();
        handled = [];
        errors = [];
        instance.setOnError(({ message }) => errors.push(message));
        await instance.initInstance({ uri: await proxy.start(), runCronTasks: false, onInfo: () => undefined });
        // The driver waits for one second, the shortest limit, because the lock is so short.
        const lock = { lockTtlMs: 1000, lockHeartbeatMs: 200 };
        instance.mongodash._scheduler.updateInternalOptions({
            ...lock,
            minPollMs: 10,
            maxPollMs: 50,
            jitterMs: 1,
            minBatchIntervalMs: 10,
            batchIntervalMs: 20,
        });
        await instance.mongodash.reactiveTask({
            task: COLLECTION,
            collection: COLLECTION,
            debounce: 0,
            handler: async ({ docId }) => void handled.push(String(docId)),
        });
    });

    afterEach(async () => {
        proxy.wake();
        await instance.cleanUpInstance();
        proxy.stop();
        sandbox.restore();
    });

    const insert = (_id: string) => instance.mongodash.getCollection<{ _id: string }>(COLLECTION).insertOne({ _id });

    async function silence(command: string, times: number) {
        for (let i = 0; i < times; i++) await proxy.silenceNext(command);
    }

    // The driver sends a request again on another connection, and gives up after the second one.
    it.each([
        ['the run number', RUN_NUMBER, 1],
        ['the run number, twice', RUN_NUMBER, 2],
        ['the lock', LOCK, 1],
        ['the lock, twice', LOCK, 2],
    ])('starts and leads after a lost reply about %s', async (_name, command, times) => {
        const silenced = silence(command, times);
        await instance.mongodash.startReactiveTasks();
        await silenced;

        await insert('doc');
        await waitUntil(() => handled.includes('doc'), { timeoutMs: 15_000, message: 'the document was handled' });
        expect(errors).toHaveLength(times - 1);
    });

    it.each([1, 2])('goes on after %d lost replies to a renewal', async (times) => {
        await instance.mongodash.startReactiveTasks();
        await silence(LOCK, times);
        const { leaderElector } = instance.mongodash._scheduler as any;
        const rounds = sandbox.spy(leaderElector, 'runElectionRound');
        await waitUntil(() => rounds.callCount >= 2, { timeoutMs: 15_000, message: 'more rounds' });

        await insert('doc');
        await waitUntil(() => handled.includes('doc'), { timeoutMs: 15_000, message: 'the document was handled' });
        expect(leaderElector.isLeader).toBe(true);
        expect(errors).toHaveLength(times - 1);
    });

    it('leads while the majority of the replica set is far behind', async () => {
        const waitsForMajority = (data: Buffer) => data.includes('findAndModify') && !data.includes(ONE_MEMBER);
        proxy.delayReplies(waitsForMajority, 1500);
        await instance.mongodash.startReactiveTasks();

        await insert('doc');
        await waitUntil(() => handled.includes('doc'), { timeoutMs: 15_000, message: 'the document was handled' });
        expect(errors).toEqual([]);
    });

    it('goes on after a lost reply to a release within a round', async () => {
        await instance.mongodash.startReactiveTasks();
        const { leaderElector } = instance.mongodash._scheduler as any;
        const silenced = proxy.silenceNext((data) => data.includes('$unset') && data.includes('lock.runId'));
        const getTaskNames = sandbox.stub(leaderElector.options, 'getTaskNames').returns([]);
        await silenced;
        getTaskNames.restore();

        await insert('doc');
        await waitUntil(() => handled.includes('doc'), { timeoutMs: 15_000, message: 'the document was handled' });
        expect(errors).toEqual([]);
    });
});
