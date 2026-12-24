import { Collection } from 'mongodb';
import { GlobalsCollection } from '../src/globalsCollection';
import { LeaderElector } from '../src/reactiveTasks/LeaderElector';
import { REACTIVE_TASK_META_DOC_ID } from '../src/reactiveTasks/ReactiveTaskTypes';
import { getNewInstance, Instance } from './testHelpers';

describe.each(['$name', '$name.part', '$$NOW', '$$name', '$', 'name.part'])('locks identified by %s', (identifier) => {
    let instance: Instance;

    beforeEach(async () => {
        instance = getNewInstance();
        await instance.initInstance({ runCronTasks: false });
    });

    afterEach(() => instance.cleanUpInstance());

    const getCollection = (name: string): Collection<any> => instance.mongodash.getCollection(name) as Collection<any>;

    it('leader lock', async () => {
        const globalsCollection = getCollection('_mongodash_globals') as GlobalsCollection;
        const readLock = async () => (await globalsCollection.findOne({ _id: REACTIVE_TASK_META_DOC_ID }))?.lock;
        const errors: Error[] = [];
        const callback = async () => undefined;
        const elector = new LeaderElector(
            globalsCollection,
            identifier,
            { lockTtlMs: 30000, lockHeartbeatMs: 10000, getTaskNames: () => ['task'] },
            { onBecomeLeader: callback, onLoseLeader: callback, onHeartbeat: callback },
            () => undefined,
            (error) => errors.push(error),
        );

        await elector.start();
        const { isLeader } = elector;
        const lock = await readLock();
        await elector.stop();

        expect(errors).toEqual([]);
        expect(isLeader).toBe(true);
        expect(lock.instanceId).toBe(identifier);
        expect(await readLock()).toBeUndefined();
    });

    it('withLock', async () => {
        const { withLock, isLockAlreadyAcquiredError } = instance.mongodash;
        const locks = getCollection('locks');

        await withLock(identifier, async () => {
            expect(await locks.countDocuments({ _id: identifier })).toBe(1);
            const refused = await withLock(identifier, async () => undefined, { maxWaitForLock: 0 }).catch((error) => error);
            expect(isLockAlreadyAcquiredError(refused, identifier)).toBe(true);
        });

        expect(await locks.countDocuments({})).toBe(0);
    });

    it('cron task', async () => {
        const cronTasks = getCollection('cronTasks');
        let duringRun: any;
        const handler = async () => {
            duringRun = await cronTasks.findOne({ _id: identifier });
        };
        await instance.mongodash.cronTask(identifier, () => new Date('2100-01-01'), handler);

        await instance.mongodash.runCronTask(identifier);

        expect(duringRun.lockedTill).toBeInstanceOf(Date);
        const { lockedTill, runLog } = await cronTasks.findOne({ _id: identifier });
        expect(lockedTill).toBeNull();
        expect(runLog).toMatchObject([{ finishedAt: expect.any(Date), error: null }]);
    });
});
