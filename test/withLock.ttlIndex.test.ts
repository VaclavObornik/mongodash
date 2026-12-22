import { Collection } from 'mongodb';
import { createSandbox } from 'sinon';
import { getNewInstance, Instance, waitUntil } from './testHelpers';
import { getServerTime, shiftClientClock } from './testHelpersClock';

jest.setTimeout(120_000);

const TEN_MINUTES_MS = 10 * 60 * 1000;

describe('withLock - the TTL index of the locks', () => {
    const sandbox = createSandbox();
    let instance: Instance;
    let locks: Collection<any>;
    let ttlMonitorSleepSecs: number;

    const runAdminCommand = (command: object) => instance.mongodash.getMongoClient().db('admin').command(command);

    beforeAll(async () => {
        instance = getNewInstance();
        await instance.initInstance({ runCronTasks: false });
        locks = instance.mongodash.getCollection('locks') as Collection<any>;
        ({ ttlMonitorSleepSecs } = await runAdminCommand({ getParameter: 1, ttlMonitorSleepSecs: 1 }));
        await runAdminCommand({ setParameter: 1, ttlMonitorSleepSecs: 1 });
    });

    afterAll(async () => {
        sandbox.restore();
        await runAdminCommand({ setParameter: 1, ttlMonitorSleepSecs });
        await instance.cleanUpInstance();
    });

    it('does not delete a renewed lock of an instance whose clock is behind', async () => {
        const { withLock, isLockAlreadyAcquiredError } = instance.mongodash;
        const readLock = () => locks.findOne({ _id: 'key' });
        shiftClientClock(sandbox, -TEN_MINUTES_MS);

        await withLock(
            'key',
            async () => {
                const { expiresAtByServer } = await readLock();
                await waitUntil(async () => (await readLock()).expiresAtByServer.serverTime > expiresAtByServer.serverTime, {
                    timeoutMs: 30_000,
                    message: 'the lock is renewed',
                });

                // The monitor deletes the oldest documents first, so an expired lock would be gone before this one.
                await locks.insertOne({ _id: 'expired', expiresAt: new Date((await getServerTime(instance.mongodash)) - 1000) });
                await waitUntil(async () => !(await locks.findOne({ _id: 'expired' })), { timeoutMs: 90_000, message: 'the TTL monitor has run' });

                expect(await readLock()).not.toBeNull();
                const second = await withLock('key', async () => 'entered', { maxWaitForLock: 0 }).catch((error) => error);
                expect(isLockAlreadyAcquiredError(second, 'key')).toBe(true);
            },
            { expireIn: 10_000 },
        );
    });
});
