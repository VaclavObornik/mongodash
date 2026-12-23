import { createSandbox } from 'sinon';
import { GlobalsCollection } from '../../src/globalsCollection';
import { LeaderElector } from '../../src/reactiveTasks/LeaderElector';
import { REACTIVE_TASK_META_DOC_ID } from '../../src/reactiveTasks/ReactiveTaskTypes';
import { getNewInstance, Instance } from '../testHelpers';

jest.setTimeout(15_000);

const INSTANCE_ID = 'the same instance';

describe('LeaderElector - runs of the same instance', () => {
    const sandbox = createSandbox();
    let instance: Instance;
    let globalsCollection: GlobalsCollection;
    let electors: LeaderElector[];

    beforeEach(async () => {
        electors = [];
        instance = getNewInstance();
        await instance.initInstance({ runCronTasks: false });
        globalsCollection = instance.mongodash.getCollection('_mongodash_globals') as unknown as GlobalsCollection;
    });

    afterEach(async () => {
        sandbox.restore();
        await Promise.all(electors.map((elector) => elector.stop()));
        await instance.cleanUpInstance();
    });

    function createElector(startedAt?: Date) {
        const callback = async () => undefined;
        const elector = new LeaderElector(
            globalsCollection,
            INSTANCE_ID,
            { lockTtlMs: 30000, lockHeartbeatMs: 10000, startedAt },
            { onBecomeLeader: callback, onLoseLeader: callback, onHeartbeat: callback },
        );
        electors.push(elector);
        return elector;
    }

    const readLock = async () => (await globalsCollection.findOne({ _id: REACTIVE_TASK_META_DOC_ID }))?.lock;
    const writeLock = async (lock: object) => globalsCollection.insertOne({ _id: REACTIVE_TASK_META_DOC_ID, lock });

    it.each([undefined, null, 1_700_000_000_000, '2026-01-01', new Date(NaN)])(
        'the run id starts with the time of the instance when the server reports %p',
        async (serverTime) => {
            const createdAfter = Date.now();
            const elector = createElector(serverTime as Date);
            await elector.start();

            expect(elector.isLeader).toBe(true);
            const { runId } = (await readLock())!;
            expect(runId).toMatch(/^[0-9a-f]{36}$/);
            const time = parseInt(runId!.slice(0, 12), 16);
            expect(time).toBeGreaterThanOrEqual(createdAfter);
            expect(time).toBeLessThanOrEqual(Date.now());
        },
    );

    it.each(['before', 'after'])('a stopped run does not release the lock of a newer run (slow first write, held %s it lands)', async (heldAt) => {
        let markReached!: () => void;
        let open!: () => void;
        const reached = new Promise<void>((resolve) => (markReached = resolve));
        const opened = new Promise<void>((resolve) => (open = resolve));
        const hold = async () => {
            markReached();
            await opened;
        };
        const findOneAndUpdate = globalsCollection.findOneAndUpdate.bind(globalsCollection);
        sandbox
            .stub(globalsCollection, 'findOneAndUpdate')
            .callThrough()
            .onFirstCall()
            .callsFake(async (...args: Parameters<typeof findOneAndUpdate>) => {
                if (heldAt === 'before') await hold();
                const result = await findOneAndUpdate(...args);
                if (heldAt === 'after') await hold();
                return result;
            });

        const stoppedRun = createElector();
        const starting = stoppedRun.start();
        await reached;
        await stoppedRun.stop();

        const newerRun = createElector();
        await newerRun.start();
        expect(newerRun.isLeader).toBe(true);
        const lock = await readLock();
        expect(lock).toMatchObject({ instanceId: INSTANCE_ID });

        open();
        await starting;

        expect(stoppedRun.isLeader).toBe(false);
        expect(await readLock()).toEqual(lock);

        await newerRun.stop();
        expect(await readLock()).toBeUndefined();
    });

    it('a restarted instance takes over the lock of its previous run at once', async () => {
        const expiresAt = new Date(Date.now() + 30000);
        await writeLock({ expiresAt, instanceId: INSTANCE_ID, runId: '000000000000000000000000000000000000' });

        const elector = createElector();
        await elector.start();

        expect(elector.isLeader).toBe(true);
    });

    it('a restarted instance takes over the lock written by its older version at once', async () => {
        await writeLock({ expiresAt: new Date(Date.now() + 30000), instanceId: INSTANCE_ID });

        const elector = createElector();
        await elector.start();

        expect(elector.isLeader).toBe(true);
    });

    it('elects only the newest of two running processes that share an instanceId', async () => {
        const older = createElector();
        const newer = createElector();

        await newer.start();
        await older.start();

        expect([older.isLeader, newer.isLeader]).toEqual([false, true]);
    });

    it('does not release a lock that its older version took meanwhile', async () => {
        const elector = createElector();
        await elector.start();
        const lock = { expiresAt: new Date(Date.now() + 30000), instanceId: INSTANCE_ID };
        await globalsCollection.updateOne({ _id: REACTIVE_TASK_META_DOC_ID }, { $set: { lock } });

        await elector.stop();

        expect(await readLock()).toEqual(lock);
    });
});
