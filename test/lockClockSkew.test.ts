import { get } from 'lodash';
import { Collection, ObjectId } from 'mongodb';
import { createSandbox } from 'sinon';
import { createContinuousLock } from '../src/createContinuousLock';
import { GlobalsCollection } from '../src/globalsCollection';
import { lockExpirationFields } from '../src/lockExpiration';
import { LeaderElector } from '../src/reactiveTasks/LeaderElector';
import { REACTIVE_TASK_META_DOC_ID } from '../src/reactiveTasks/ReactiveTaskTypes';
import { getNewInstance, Instance, waitUntil } from './testHelpers';
import { getLaterClock, getServerTime, shiftClientClock } from './testHelpersClock';
import { isLeaderRunNumbering } from './testHelpersReactive';

jest.setTimeout(15_000);

const SKEW_MS = 10 * 60 * 1000; // longer than every lock below
const PAST = new Date('2000-01-01');

interface LockUnderTest {
    collection: string;
    documentId: string;
    field: string;
    ttlMs: number;
    ttlIndexed?: boolean;
    prepare?(): Promise<void>;
    /** Tries to take the lock and keeps it until the end of the test. */
    take(): Promise<boolean>;
    /** Fields that a version without the server time writes with the expiration. */
    oldVersionFields: object;
    /** What the first holder reports in the end when another one got the lock in the meantime. */
    lossReports?: string[];
}

describe('locks and the clocks of the instances', () => {
    const sandbox = createSandbox();
    let instance: Instance;
    let endOfTest: Promise<void>;
    let finishTest: () => void;
    let cleanUps: (() => Promise<unknown>)[];

    beforeEach(async () => {
        cleanUps = [];
        endOfTest = new Promise((resolve) => (finishTest = resolve));
        instance = getNewInstance();
        await instance.initInstance({ runCronTasks: false, cronTaskConcurrency: 2 });
    });

    afterEach(async () => {
        sandbox.restore();
        await releaseLocks();
        await instance.cleanUpInstance();
    });

    async function releaseLocks(): Promise<void> {
        finishTest();
        await Promise.all(cleanUps.splice(0).map((cleanUp) => cleanUp()));
    }

    const getCollection = (name: string): Collection<any> => instance.mongodash.getCollection(name) as Collection<any>;

    /** Resolves with true once the holder runs, or with false when it was refused with the expected error. */
    async function hold(run: (holder: () => Promise<void>) => Promise<void>, refusal: RegExp): Promise<boolean> {
        return new Promise((resolve, reject) => {
            const running = run(async () => {
                resolve(true);
                await endOfTest;
            }).catch((error) => (refusal.test(error.message) ? resolve(false) : reject(error)));
            cleanUps.push(() => running);
        });
    }

    function getReactiveTask() {
        const [{ repository, tasks }] = instance.mongodash._scheduler.getRegistry().getAllEntries();
        const [task] = Array.from(tasks.values());
        const claim = () => repository.findAndLockNextTask([task], { visibilityTimeoutMs: 60 * 1000 });
        return { repository, task, claim };
    }

    let cronTaskHandler: () => Promise<void>;

    const locks: Record<string, LockUnderTest> = {
        withLock: {
            collection: 'locks',
            documentId: 'key',
            field: 'expiresAt',
            ttlMs: 15 * 1000,
            ttlIndexed: true,
            prepare: async () => {
                await instance.mongodash.withLock('another key', async () => undefined);
                await getCollection('locks').dropIndex('expiresAtIndex'); // it would delete an expired lock at a random moment
            },
            take: () => hold((holder) => instance.mongodash.withLock('key', holder, { maxWaitForLock: 0 }), /already acquired/),
            oldVersionFields: { lockId: new ObjectId() },
            lossReports: [`The lock 'key' was lost while its callback was running, so another callback may have run at the same time.`],
        },
        'cron task': {
            collection: 'cronTasks',
            documentId: 'task',
            field: 'lockedTill',
            ttlMs: 5 * 60 * 1000,
            prepare: () =>
                instance.mongodash.cronTask(
                    'task',
                    () => new Date('2100-01-01'),
                    () => cronTaskHandler(),
                ),
            take: () =>
                hold((holder) => {
                    cronTaskHandler = holder;
                    return instance.mongodash.runCronTask('task');
                }, /is locked right now/),
            oldVersionFields: {},
        },
        leader: {
            collection: '_mongodash_globals',
            documentId: REACTIVE_TASK_META_DOC_ID,
            field: 'lock.expiresAt',
            ttlMs: 30 * 1000,
            take: async () => {
                const callback = async () => undefined;
                const elector = new LeaderElector(
                    getCollection('_mongodash_globals') as GlobalsCollection,
                    new ObjectId().toHexString(),
                    { lockTtlMs: 30 * 1000, lockHeartbeatMs: 10 * 1000, getTaskNames: () => ['task'] },
                    { onBecomeLeader: callback, onLoseLeader: callback, onHeartbeat: callback },
                );
                cleanUps.push(() => elector.stop());
                await elector.start();
                return elector.isLeader;
            },
            oldVersionFields: { 'lock.instanceId': 'another instance' },
        },
        'reactive task': {
            collection: 'source_tasks',
            documentId: 'record',
            field: 'nextRunAt',
            ttlMs: 60 * 1000,
            prepare: async () => {
                await instance.mongodash.reactiveTask({ collection: 'source', task: 'reactiveTask', handler: async () => undefined });
                const record = { _id: 'record', task: 'reactiveTask', sourceDocId: 'doc', status: 'pending', attempts: 0, nextRunAt: PAST };
                await getCollection('source_tasks').insertOne(record);
            },
            take: async () => Boolean(await getReactiveTask().claim()),
            oldVersionFields: { status: 'processing', startedAt: new Date() },
        },
    };

    describe.each(Object.entries(locks))('%s', (_name, lock) => {
        const readField = async (field: string) => get(await getCollection(lock.collection).findOne({ _id: lock.documentId }), field);
        const writeFields = (fields: object) => getCollection(lock.collection).updateOne({ _id: lock.documentId }, { $set: fields }, { upsert: true });
        const takeByOldVersion = (expiration: Date) => writeFields({ [lock.field]: expiration, ...lock.oldVersionFields });

        beforeEach(async () => {
            await lock.prepare?.();
        });

        it('is refused to an instance whose clock is ahead', async () => {
            expect(await lock.take()).toBe(true);

            shiftClientClock(sandbox, SKEW_MS);
            expect(await lock.take()).toBe(false);
        });

        it('stays with an instance whose clock is behind', async () => {
            const clock = shiftClientClock(sandbox, -SKEW_MS);
            expect(await lock.take()).toBe(true);

            clock.restore();
            expect(await lock.take()).toBe(false);
        });

        it('stays when only the clock of the server says that it expired', async () => {
            expect(await lock.take()).toBe(true);

            await writeFields({ [`${lock.field}ByServer.serverTime`]: PAST });
            expect(await lock.take()).toBe(false);
        });

        it.each([-1000, 0, 1000])('is free after a crash once both clocks say that it expired (clock of the crashed instance off by %i ms)', async (skewMs) => {
            const clock = shiftClientClock(sandbox, skewMs);
            const crashedLock = lockExpirationFields(lock.field, 500, { ttlIndexed: lock.ttlIndexed });
            clock.restore();
            const writeLock = [{ $set: { ...crashedLock, ...lock.oldVersionFields } }];
            await getCollection(lock.collection).updateOne({ _id: lock.documentId }, writeLock, { upsert: true });
            const plain = await readField(lock.field);
            const { serverTime } = await readField(`${lock.field}ByServer`);

            await waitUntil(() => lock.take(), { timeoutMs: 10_000, intervalMs: 20, message: 'the lock is free' });

            expect(Date.now()).toBeGreaterThan(plain.getTime());
            expect(await getServerTime(instance.mongodash)).toBeGreaterThan(serverTime.getTime());
        });

        it('is refused to a request that was sent before the lock expired but arrived later', async () => {
            const writeLock = (expiration: Date) =>
                writeFields({ [lock.field]: expiration, [`${lock.field}ByServer`]: { value: expiration, serverTime: expiration }, ...lock.oldVersionFields });
            await writeLock(new Date('2100-01-01'));
            let delayedRequests = 0;
            const collection = getCollection(lock.collection);
            const findOneAndUpdate = collection.findOneAndUpdate.bind(collection);
            sandbox.stub(collection, 'findOneAndUpdate').callsFake(async (...args: Parameters<typeof findOneAndUpdate>) => {
                const isRequestForLock = !isLeaderRunNumbering(args[1]);
                if (isRequestForLock && ++delayedRequests === 1) {
                    const expiration = new Date((await getLaterClock(instance.mongodash)) + 1);
                    await writeLock(expiration);
                    const isExpired = async () => (await getServerTime(instance.mongodash)) > expiration.getTime() && Date.now() > expiration.getTime();
                    await waitUntil(isExpired, { intervalMs: 5, message: 'the lock has expired' });
                }
                return findOneAndUpdate(...args);
            });

            expect(await lock.take()).toBe(false);
            expect(delayedRequests).toBe(1);
        });

        it('expires when somebody moves the plain field to the past', async () => {
            const errors: string[] = [];
            instance.setOnError((error) => errors.push(error.message));
            expect(await lock.take()).toBe(true);

            await writeFields({ [lock.field]: PAST });
            expect(await lock.take()).toBe(true);

            await releaseLocks();
            expect(errors).toEqual(lock.lossReports ?? []);
        });

        it('stores the plain field by the clock of the instance, as older versions expect', async () => {
            shiftClientClock(sandbox, SKEW_MS);
            const takenAt = Date.now();
            expect(await lock.take()).toBe(true);

            const expiration = (await readField(lock.field)).getTime();
            expect(expiration).toBeGreaterThanOrEqual(takenAt + lock.ttlMs);
            expect(expiration).toBeLessThanOrEqual(Date.now() + lock.ttlMs);
        });

        describe('held by an instance of an older version', () => {
            it('stays with it when the clock of the server is ahead of both instances', async () => {
                shiftClientClock(sandbox, -SKEW_MS);
                await takeByOldVersion(new Date(Date.now() + lock.ttlMs));

                expect(await lock.take()).toBe(false);
            });

            it('stays with it when it took the lock of a crashed newer instance', async () => {
                await writeFields({ [lock.field]: PAST, [`${lock.field}ByServer`]: { value: PAST, serverTime: PAST } });
                await takeByOldVersion(new Date(Date.now() + lock.ttlMs));

                expect(await lock.take()).toBe(false);
            });

            it('is taken over once it expired', async () => {
                await takeByOldVersion(new Date(Date.now() - 1000));

                expect(await lock.take()).toBe(true);
            });
        });
    });

    it('the TTL index does not see the lock of an instance whose clock is behind as expired', async () => {
        const startedAt = await getServerTime(instance.mongodash);
        shiftClientClock(sandbox, -SKEW_MS);
        expect(await locks.withLock.take()).toBe(true);

        const { expiresAt } = await getCollection('locks').findOne({ _id: 'key' });
        expect(expiresAt.getTime()).toBeGreaterThanOrEqual(startedAt + locks.withLock.ttlMs);
    });

    it.each([Infinity, NaN, '1000'])('a reactive task with visibilityTimeoutMs %p can still be claimed', async (visibilityTimeoutMs) => {
        await locks['reactive task'].prepare!();
        const { repository, task } = getReactiveTask();

        const record = await repository.findAndLockNextTask([task], { visibilityTimeoutMs: visibilityTimeoutMs as number });

        expect(record).toMatchObject({ _id: 'record', status: 'processing' });
    });

    it('a running reactive task whose source changed is refused to an instance whose clock is ahead', async () => {
        await locks['reactive task'].prepare!();
        expect(await locks['reactive task'].take()).toBe(true);
        await getCollection('source_tasks').updateOne({ status: 'processing' }, { $set: { status: 'processing_dirty' } });

        shiftClientClock(sandbox, SKEW_MS);
        expect(await locks['reactive task'].take()).toBe(false);
    });

    it('the due time of a waiting reactive task follows the clock of the instance', async () => {
        await locks['reactive task'].prepare!();
        shiftClientClock(sandbox, SKEW_MS);
        await getCollection('source_tasks').updateOne({}, { $set: { nextRunAt: new Date() } });

        expect(await locks['reactive task'].take()).toBe(true);
    });

    describe('the server time is stored only while the lock is held', () => {
        it('cron task', async () => {
            await locks['cron task'].prepare!();
            cronTaskHandler = async () => {
                expect(await getCollection('cronTasks').findOne({})).toHaveProperty('lockedTillByServer');
            };
            await instance.mongodash.runCronTask('task');

            expect(await getCollection('cronTasks').findOne({})).not.toHaveProperty('lockedTillByServer');
        });

        it.each(['finalized', 'deferred'])('%s reactive task', async (end) => {
            await locks['reactive task'].prepare!();
            const { repository, task, claim } = getReactiveTask();
            const record = (await claim())!;
            expect(await getCollection('source_tasks').findOne({})).toHaveProperty('nextRunAtByServer');

            await (end === 'finalized' ? repository.finalizeTask(record, task.retryStrategy) : repository.deferTask(record, 1000));

            expect(await getCollection('source_tasks').findOne({})).not.toHaveProperty('nextRunAtByServer');
        });
    });

    it.each(['no option', 'ownerFilter', 'expectedInitialValue', 'ttlIndexed'])('a renewal writes the server time (%s)', async (option) => {
        const collection = getCollection('renewals');
        const lockTime = 100;
        const startedAt = await getServerTime(instance.mongodash);
        shiftClientClock(sandbox, -SKEW_MS);
        const lockedTill = new Date();
        await collection.insertOne({ _id: 'lock', lockedTill, owner: 'me' });
        const options = { ownerFilter: { owner: 'me' }, expectedInitialValue: lockedTill, ttlIndexed: true };
        const readLock = async () => (await collection.findOne({ _id: 'lock' }))!;

        const stop = createContinuousLock(collection, 'lock', 'lockedTill', lockTime, { [option]: Reflect.get(options, option) });
        const first = await waitUntil(async () => (await readLock()).lockedTillByServer, { intervalMs: 5, message: 'the first renewal' });
        await waitUntil(async () => (await readLock()).lockedTillByServer.serverTime > first.serverTime, { intervalMs: 5, message: 'the second renewal' });
        await stop();

        const renewed = await readLock();
        expect(first.serverTime.getTime()).toBeGreaterThanOrEqual(startedAt + lockTime);
        expect(renewed.lockedTillByServer.value).toEqual(renewed.lockedTill);
        expect(renewed.lockedTill > new Date(startedAt)).toBe(option === 'ttlIndexed');
    });

    it('a renewal cannot compare the value of a lock with a TTL index', () => {
        const options = { expectedInitialValue: new Date(), ttlIndexed: true };

        expect(() => createContinuousLock(getCollection('renewals'), 'lock', 'lockedTill', 100, options)).toThrow(
            'expectedInitialValue cannot be used with ttlIndexed',
        );
    });
});
