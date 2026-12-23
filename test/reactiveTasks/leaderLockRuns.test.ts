import { createSandbox } from 'sinon';
import { GlobalsCollection } from '../../src/globalsCollection';
import { LeaderElector } from '../../src/reactiveTasks/LeaderElector';
import { REACTIVE_TASK_META_DOC_ID } from '../../src/reactiveTasks/ReactiveTaskTypes';
import { getNewInstance, Instance, waitUntil } from '../testHelpers';

jest.setTimeout(15_000);

const INSTANCE_ID = 'the same instance';

describe('LeaderElector - runs of the same instance', () => {
    const sandbox = createSandbox();
    let instance: Instance;
    let globalsCollection: GlobalsCollection;
    let electors: LeaderElector[];
    let errors: Error[];

    beforeEach(async () => {
        errors = [];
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

    function createElector({ collection = globalsCollection, lockHeartbeatMs = 10000 } = {}) {
        const callback = async () => undefined;
        const elector = new LeaderElector(
            collection,
            INSTANCE_ID,
            { lockTtlMs: 30000, lockHeartbeatMs },
            { onBecomeLeader: callback, onLoseLeader: callback, onHeartbeat: callback },
            () => undefined,
            (error) => errors.push(error),
        );
        electors.push(elector);
        return elector;
    }

    const readLock = async () => (await globalsCollection.findOne({ _id: REACTIVE_TASK_META_DOC_ID }))?.lock;
    const writeLock = async (lock: object) => globalsCollection.insertOne({ _id: REACTIVE_TASK_META_DOC_ID, lock });

    const getRunId = (elector: LeaderElector): number => (elector as any).runId;

    it('numbers the runs upwards, also when the lock was released or removed between them', async () => {
        const runIds: number[] = [];
        for (let i = 0; i < 3; i++) {
            const elector = createElector();
            await elector.start();
            runIds.push((await readLock())!.runId!);
            await elector.stop();
            expect(await readLock()).toBeUndefined();
        }

        expect(runIds).toEqual([1, 2, 3]);
    });

    it('gives different numbers to processes that start at the same time', async () => {
        const starting = Array.from({ length: 20 }, () => createElector());

        await Promise.all(starting.map((elector) => elector.start()));

        expect(starting.map(getRunId).sort((a, b) => a - b)).toEqual(starting.map((_, i) => i + 1));
        expect((await readLock())!.runId).toBe(20);
    });

    it('leads also with a client that returns numbers as objects', async () => {
        const collection = instance.mongodash.getMongoClient().db().collection('_mongodash_globals', { promoteValues: false }) as unknown as GlobalsCollection;
        const elector = createElector({ collection });

        await elector.start();
        expect(elector.isLeader).toBe(true);

        await elector.stop();
        expect(await readLock()).toBeUndefined();
    });

    it('a run without a number writes no lock and tries again at the next heartbeat', async () => {
        const findOneAndUpdate = globalsCollection.findOneAndUpdate.bind(globalsCollection);
        const steps: string[] = [];
        sandbox.stub(globalsCollection, 'findOneAndUpdate').callsFake((async (...args: Parameters<typeof findOneAndUpdate>) => {
            steps.push(Array.isArray(args[1]) ? 'election' : 'numbering');
            if (steps.length <= 2) throw new Error('no primary');
            return findOneAndUpdate(...args);
        }) as any);
        const elector = createElector({ lockHeartbeatMs: 20 });

        await elector.start();
        expect(errors.map(({ message }) => message)).toEqual(['no primary']);
        expect(elector.isLeader).toBe(false);
        expect(await readLock()).toBeUndefined();

        await waitUntil(() => elector.isLeader, { intervalMs: 5, message: 'the instance leads' });
        expect(steps.slice(0, 4)).toEqual(['numbering', 'numbering', 'numbering', 'election']);
        expect(errors).toHaveLength(2);
        await waitUntil(() => steps.length > 5, { intervalMs: 5, message: 'the next heartbeats' });
        expect(steps.slice(4)).not.toContain('numbering');
    });

    it('an elector that starts again gets a new number', async () => {
        const elector = createElector();
        await elector.start();
        await elector.stop();
        await elector.start();

        expect((await readLock())!.runId).toBe(2);
    });

    it.each([
        ['numbering', 'before'],
        ['numbering', 'after'],
        ['election', 'before'],
        ['election', 'after'],
    ])('a stopped run does not touch the lock of a newer run (slow %s, held %s it lands)', async (step, heldAt) => {
        let markReached!: () => void;
        let open!: () => void;
        const reached = new Promise<void>((resolve) => (markReached = resolve));
        const opened = new Promise<void>((resolve) => (open = resolve));
        const hold = async () => {
            markReached();
            await opened;
        };
        const findOneAndUpdate = globalsCollection.findOneAndUpdate.bind(globalsCollection);
        let isHeld = false;
        sandbox.stub(globalsCollection, 'findOneAndUpdate').callsFake((async (...args: Parameters<typeof findOneAndUpdate>) => {
            const currentStep = Array.isArray(args[1]) ? 'election' : 'numbering';
            if (isHeld || currentStep !== step) return findOneAndUpdate(...args);
            isHeld = true;
            if (heldAt === 'before') await hold();
            const result = await findOneAndUpdate(...args);
            if (heldAt === 'after') await hold();
            return result;
        }) as any);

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
        const crashed = createElector();
        await crashed.start();
        const lock = await readLock();
        await crashed.stop();
        await globalsCollection.updateOne({ _id: REACTIVE_TASK_META_DOC_ID }, { $set: { lock } });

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
        const older = createElector({ lockHeartbeatMs: 20 });
        const newer = createElector({ lockHeartbeatMs: 20 });
        await older.start();
        expect(older.isLeader).toBe(true);

        await newer.start();
        expect(newer.isLeader).toBe(true);

        await waitUntil(() => !older.isLeader, { intervalMs: 5, message: 'the older process steps down' });
        const { serverTime } = (await readLock())!.expiresAtByServer!;
        await waitUntil(async () => (await readLock())!.expiresAtByServer!.serverTime > serverTime, { intervalMs: 5, message: 'a renewal' });
        expect([older.isLeader, newer.isLeader]).toEqual([false, true]);
        expect((await readLock())!.runId).toBe(getRunId(newer));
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
