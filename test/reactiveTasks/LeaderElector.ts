import createDebug from 'debug';
import { noop, times } from 'lodash';
import * as sinon from 'sinon';
import { createSandbox } from 'sinon';
import { GlobalsCollection } from '../../src/globalsCollection';
import { LeaderElector } from '../../src/reactiveTasks/LeaderElector';
import { REACTIVE_TASK_META_DOC_ID } from '../../src/reactiveTasks/ReactiveTaskTypes';
import { waitUntil } from '../../src/testing';
import { createGate, createReusableWaitableStub, getNewInstance, wait } from '../testHelpers';

jest.setTimeout(30_000);

const _debug = createDebug('mongodash:test:LeaderElector');
const getTaskNames = () => ['task'];

describe('LeaderElector', () => {
    let instance: ReturnType<typeof getNewInstance>;
    let globalsCollection: GlobalsCollection;

    beforeEach(async () => {
        instance = getNewInstance();
        await instance.initInstance({
            onInfo: noop,
        });
        globalsCollection = instance.mongodash.getCollection('_mongodash_globals');
        // Ensure clean state
        await globalsCollection.deleteMany({});
    }, 10000);

    afterEach(async () => {
        await instance.cleanUpInstance();
    });

    const sandbox = createSandbox();
    afterEach(() => sandbox.verifyAndRestore());

    const createElector = (instanceId: string, callbacks: any = {}, options: any = {}) => {
        const defaultCallbacks = {
            onBecomeLeader: sandbox.stub().resolves(),
            onLoseLeader: sandbox.stub().resolves(),
            onHeartbeat: sandbox.stub().resolves(),
        };
        const defaultOptions = {
            lockTtlMs: 1000,
            lockHeartbeatMs: 200,
            getTaskNames,
        };

        return new LeaderElector(globalsCollection, instanceId, { ...defaultOptions, ...options }, { ...defaultCallbacks, ...callbacks }, noop, noop);
    };

    const readLock = async () => (await globalsCollection.findOne({ _id: REACTIVE_TASK_META_DOC_ID }))?.lock;

    it('should acquire lock when free', async () => {
        const callbacks = {
            onBecomeLeader: createReusableWaitableStub().stub,
        };
        const elector = createElector('inst1', callbacks);

        await elector.start();

        expect(elector.isLeader).toBe(true);
        sinon.assert.calledOnce(callbacks.onBecomeLeader);

        const metaDoc = await globalsCollection.findOne({ _id: REACTIVE_TASK_META_DOC_ID } as any);
        expect(metaDoc?.lock?.instanceId).toBe('inst1');

        await elector.stop();
    });

    it('releases the lock and steps down when onBecomeLeader fails (no monopoly)', async () => {
        const onBecomeLeader = sandbox.stub().rejects(new Error('planner start failed'));
        const onLoseLeader = sandbox.stub().resolves();
        // Long heartbeat so that start() makes the only election attempt.
        const elector = createElector('inst1', { onBecomeLeader, onLoseLeader }, { lockHeartbeatMs: 10000 });

        await elector.start();

        expect(elector.isLeader).toBe(false);
        sinon.assert.calledOnce(onBecomeLeader);
        sinon.assert.calledOnce(onLoseLeader);

        // The DB lock must be released so another instance can take over.
        const metaDoc = await globalsCollection.findOne({ _id: REACTIVE_TASK_META_DOC_ID } as any);
        expect(metaDoc?.lock).toBeFalsy();

        await elector.stop();
    });

    it('lets another instance take over after the first leader keeps failing', async () => {
        const failing = createElector('failing', { onBecomeLeader: sandbox.stub().rejects(new Error('boom')) }, { lockHeartbeatMs: 100 });
        const healthyBecome = createReusableWaitableStub();
        const healthy = createElector('healthy', { onBecomeLeader: healthyBecome.stub }, { lockHeartbeatMs: 100 });

        await failing.start();
        await healthy.start();
        await healthyBecome.waitForNextCall();

        expect(healthy.isLeader).toBe(true);

        await failing.stop();
        await healthy.stop();
    });

    it('should renew lock periodically (heartbeat)', async () => {
        const callbacks = {
            onHeartbeat: createReusableWaitableStub().stub,
        };
        const elector = createElector('inst1', callbacks, { lockHeartbeatMs: 100, lockTtlMs: 500 });

        const getExpiration = async () => {
            const metaDoc = await globalsCollection.findOne({ _id: REACTIVE_TASK_META_DOC_ID } as any);
            return metaDoc!.lock!.expiresAt.getTime();
        };

        await elector.start();

        const expiresAt1 = await getExpiration();
        await waitUntil(async () => (await getExpiration()) > expiresAt1, { timeoutMs: 5000 });
        sinon.assert.called(callbacks.onHeartbeat);

        await elector.stop();
    });

    it('should prevent another instance from acquiring lock while valid', async () => {
        const elector1 = createElector('inst1', {}, { lockTtlMs: 30000, lockHeartbeatMs: 50 });
        const elector2 = createElector('inst2', {}, { lockTtlMs: 30000, lockHeartbeatMs: 50 });
        const findOneAndUpdate = sandbox.spy(globalsCollection, 'findOneAndUpdate');
        const countAttemptsOf = (instanceId: string) => findOneAndUpdate.args.filter(([, update]) => JSON.stringify(update).includes(instanceId)).length;

        await elector1.start();
        expect(elector1.isLeader).toBe(true);

        await elector2.start();
        // An elector runs its attempts one by one, so the first two are over once the third one starts.
        await waitUntil(() => countAttemptsOf('inst2') >= 3);
        expect(elector1.isLeader).toBe(true);
        expect(elector2.isLeader).toBe(false);

        const metaDoc = await globalsCollection.findOne({ _id: REACTIVE_TASK_META_DOC_ID } as any);
        expect(metaDoc?.lock?.instanceId).toBe('inst1');

        await elector1.stop();
        await elector2.stop();
    });

    it('should steal lock if expired', async () => {
        const elector1 = createElector('inst1', {}, { lockTtlMs: 200, lockHeartbeatMs: 50 }); // Fast expiry
        const elector2 = createElector('inst2', {}, { lockTtlMs: 1000, lockHeartbeatMs: 200 });

        await elector1.start();
        expect(elector1.isLeader).toBe(true);

        // Stop elector1 WITHOUT releasing lock (simulate crash)
        // We can't easily simulate crash without modifying code or mocking,
        // but we can just stop the timer and not call release.
        // Or we can just manually expire the lock in DB.
        await elector1.stop(); // This releases lock by default.

        // Let's manually set a lock that is expired
        await globalsCollection.updateOne(
            { _id: REACTIVE_TASK_META_DOC_ID as any },
            {
                $set: {
                    'lock.instanceId': 'crashed_inst',
                    'lock.expiresAt': new Date(Date.now() - 1000),
                },
            },
            { upsert: true },
        );

        await elector2.start();

        expect(elector2.isLeader).toBe(true);
        const metaDoc = await globalsCollection.findOne({ _id: REACTIVE_TASK_META_DOC_ID } as any);
        expect(metaDoc?.lock?.instanceId).toBe('inst2');

        await elector2.stop();
    });

    it('should release lock on stop', async () => {
        const elector = createElector('inst1');
        await elector.start();
        expect(elector.isLeader).toBe(true);

        await elector.stop();

        const metaDoc = await globalsCollection.findOne({ _id: REACTIVE_TASK_META_DOC_ID } as any);
        expect(metaDoc?.lock).toBeUndefined();
    });

    it('should call onLoseLeader if lock is lost (stolen)', async () => {
        const callbacks = {
            onLoseLeader: createReusableWaitableStub().stub,
        };
        const elector = createElector('inst1', callbacks);
        await elector.start();
        await waitUntil(() => elector.isLeader, { timeoutMs: 5000 });

        // Simulate another instance stealing the lock (manually update DB)
        await globalsCollection.updateOne(
            { _id: REACTIVE_TASK_META_DOC_ID as any },
            {
                $set: {
                    'lock.instanceId': 'inst2',
                    'lock.expiresAt': new Date(Date.now() + 10000),
                },
            },
        );

        // Wait for next heartbeat where it checks lock
        await waitUntil(() => !elector.isLeader, { timeoutMs: 5000 });

        sinon.assert.calledOnce(callbacks.onLoseLeader);

        await elector.stop();
    });

    it('should force lose leader', async () => {
        const elector = createElector('inst1');
        await elector.start();
        expect(elector.isLeader).toBe(true);

        elector.forceLoseLeader();
        expect(elector.isLeader).toBe(false);

        await elector.stop();
    });

    it('should handle errors during lock acquisition', async () => {
        const onError = sandbox.stub();
        const elector = createElector('inst1', {}, {});
        // @ts-ignore - accessing private property for test
        elector.onError = onError;

        // Mock globalsCollection.findOneAndUpdate to throw
        const _originalFindOneAndUpdate = globalsCollection.findOneAndUpdate;
        sandbox.stub(globalsCollection, 'findOneAndUpdate').rejects(new Error('DB Error'));

        await elector.start();

        sinon.assert.called(onError);
        expect(elector.isLeader).toBe(false);

        await elector.stop();
        // Restore is handled by sandbox
    });

    it('should handle leader handover between two instances', async () => {
        const elector1 = createElector('inst1', {}, { lockTtlMs: 30000 });
        const elector2 = createElector('inst2', {}, { lockTtlMs: 30000 });

        // 1. Start both
        await elector1.start();
        await elector2.start();

        // One should be leader
        const leader1 = elector1.isLeader;
        const leader2 = elector2.isLeader;
        expect(leader1 !== leader2).toBe(true); // XOR

        const currentLeader = leader1 ? elector1 : elector2;
        const currentFollower = leader1 ? elector2 : elector1;

        // 2. Stop leader
        await currentLeader.stop();

        // 3. Follower should become leader
        await waitUntil(() => currentFollower.isLeader, { timeoutMs: 5000 });

        await currentFollower.stop();
    });

    it('should respect lockTtlMs option', async () => {
        const ttl = 5000;
        const elector = createElector('inst1', {}, { lockTtlMs: ttl });
        const startedAt = Date.now();
        await elector.start();

        const metaDoc = await globalsCollection.findOne({ _id: REACTIVE_TASK_META_DOC_ID } as any);
        const expiresAt = metaDoc!.lock!.expiresAt.getTime();

        expect(expiresAt).toBeGreaterThanOrEqual(startedAt + ttl);
        expect(expiresAt).toBeLessThanOrEqual(Date.now() + ttl);

        await elector.stop();
    });

    it('gives up the lead without a task, and frees the lock when the planner has stopped', async () => {
        const loss = createGate();
        const onLoseLeader = sandbox.stub().callsFake(loss.pass);
        const taskNames = ['task'];
        const elector = createElector('inst1', { onLoseLeader }, { lockTtlMs: 30_000, lockHeartbeatMs: 50, getTaskNames: () => taskNames });
        await elector.start();
        const updateOne = sandbox.spy(globalsCollection, 'updateOne');

        taskNames.pop();
        await loss.reached;
        await new Promise((resolve) => setImmediate(resolve));
        sinon.assert.notCalled(updateOne);
        loss.open();
        await waitUntil(async () => (await readLock()) === undefined);

        expect(elector.isLeader).toBe(false);
        sinon.assert.calledOnce(onLoseLeader);
        await elector.stop();
    });

    it('stores the names of its tasks as they are', async () => {
        const taskNames = ['$name', '$$NOW'];
        const elector = createElector('inst1', {}, { getTaskNames: () => taskNames });
        await elector.start();

        expect((await readLock())?.tasks).toEqual(taskNames);
        await elector.stop();
    });

    it('should be idempotent on stop', async () => {
        const elector = createElector('inst1');
        await elector.start();

        await elector.stop();
        await expect(elector.stop()).resolves.not.toThrow();
    });

    it('should call onLoseLeader when leader loses due to DB error', async () => {
        const callbacks = {
            onBecomeLeader: sandbox.stub().resolves(),
            onLoseLeader: sandbox.stub().resolves(),
            onHeartbeat: sandbox.stub().resolves(),
        };
        const onError = sandbox.stub();
        const elector = new LeaderElector(globalsCollection, 'inst1', { lockTtlMs: 1000, lockHeartbeatMs: 100, getTaskNames }, callbacks, noop, onError);

        await elector.start();
        await waitUntil(() => elector.isLeader, { timeoutMs: 5000 });

        // Now cause findOneAndUpdate to fail
        sandbox.stub(globalsCollection, 'findOneAndUpdate').rejects(new Error('DB Error after leadership'));

        // Wait for next heartbeat to trigger the error
        await waitUntil(() => !elector.isLeader, { timeoutMs: 5000 });

        sinon.assert.called(onError);
        sinon.assert.calledOnce(callbacks.onLoseLeader);

        await elector.stop();
    });

    it('should handle errors during releaseLock gracefully', async () => {
        const onError = sandbox.stub();
        const elector = new LeaderElector(
            globalsCollection,
            'inst1',
            { lockTtlMs: 30000, lockHeartbeatMs: 10000, getTaskNames },
            {
                onBecomeLeader: sandbox.stub().resolves(),
                onLoseLeader: sandbox.stub().resolves(),
                onHeartbeat: sandbox.stub().resolves(),
            },
            noop,
            onError,
        );

        await elector.start();
        expect(elector.isLeader).toBe(true);

        // Stub updateOne to fail (used in releaseLock)
        sandbox.stub(globalsCollection, 'updateOne').rejects(new Error('Release lock failed'));

        // Stop should still complete, error should be passed to onError
        await elector.stop();

        sinon.assert.calledOnce(onError);
        expect(onError.firstCall.args[0].message).toBe('Release lock failed');
    });

    describe('while the planner of the lost leadership is still stopping', () => {
        async function loseLeadershipSlowly(lose: (elector: LeaderElector) => unknown, lockHeartbeatMs: number) {
            let finishLoss = () => {};
            const loss = new Promise<void>((resolve) => (finishLoss = resolve));
            const onBecomeLeader = sandbox.stub().resolves();
            const elector = createElector('inst1', { onBecomeLeader, onLoseLeader: () => loss }, { lockHeartbeatMs });
            await elector.start();
            const acquire = sandbox.spy(globalsCollection, 'findOneAndUpdate');
            lose(elector);
            await waitUntil(() => acquire.called);
            await acquire.firstCall.returnValue;
            await new Promise((resolve) => setImmediate(resolve));
            return { elector, onBecomeLeader, finishLoss };
        }

        it.each<[string, (elector: LeaderElector) => unknown, number]>([
            ['a heartbeat', (elector) => elector.forceLoseLeader(), 20],
            ['a restart', (elector) => elector.restart(), 60_000],
        ])('%s waits before it starts the planner again', async (_name, lose, lockHeartbeatMs) => {
            const { elector, onBecomeLeader, finishLoss } = await loseLeadershipSlowly(lose, lockHeartbeatMs);
            sinon.assert.calledOnce(onBecomeLeader);

            finishLoss();
            await waitUntil(() => onBecomeLeader.callCount === 2);
            await elector.stop();
        });

        it('a stop during that wait keeps the planner stopped and releases the lock', async () => {
            const { elector, onBecomeLeader, finishLoss } = await loseLeadershipSlowly((e) => e.forceLoseLeader(), 20);

            const stopping = elector.stop();
            finishLoss();
            await stopping;

            sinon.assert.calledOnce(onBecomeLeader);
            expect(await globalsCollection.findOne({ _id: REACTIVE_TASK_META_DOC_ID })).not.toHaveProperty('lock');
        });
    });

    describe('restart', () => {
        it('should lose and win the leadership at once', async () => {
            const callbacks = { onBecomeLeader: sandbox.stub().resolves(), onLoseLeader: sandbox.stub().resolves() };
            const elector = createElector('inst1', callbacks, { lockHeartbeatMs: 60_000 });
            await elector.start();
            const { leaderTimer } = elector as any;

            await elector.restart();
            await waitUntil(() => callbacks.onBecomeLeader.callCount === 2);

            // Otherwise every restart would add one more series of rounds.
            expect(leaderTimer._destroyed).toBe(true);

            sinon.assert.calledOnce(callbacks.onLoseLeader);
            expect(elector.isLeader).toBe(true);
            await elector.stop();
        });

        it('should run for the leadership at once when it was lost before', async () => {
            const onBecomeLeader = sandbox.stub().resolves();
            const elector = createElector('inst1', { onBecomeLeader }, { lockHeartbeatMs: 60_000 });
            await elector.start();
            elector.forceLoseLeader();

            await elector.restart();
            await waitUntil(() => onBecomeLeader.callCount === 2);
            await elector.stop();
        });

        it('should not start a round after a stop', async () => {
            const elector = createElector('inst1');
            await elector.start();
            const rounds = sandbox.spy(elector as any, 'runElectionRound');
            const restarted = elector.restart();
            await elector.stop();
            await restarted;

            expect(rounds.callCount).toBe(0);
        });

        it('should wait for a round that is running already, so that there is one series of rounds', async () => {
            const elector = createElector('inst1', {}, { lockHeartbeatMs: 60_000 });
            await elector.start();
            const release = createGate();
            const acquire = globalsCollection.findOneAndUpdate.bind(globalsCollection) as any;
            const acquisitions = sandbox.stub(globalsCollection, 'findOneAndUpdate').callsFake((async (...args: unknown[]) => {
                await release.pass();
                return acquire(...args);
            }) as any);
            (elector as any).currentLoopPromise = (elector as any).runElectionRound();
            await release.reached;

            const restarted = elector.restart();
            await new Promise((resolve) => setImmediate(resolve));
            const roundsAtOnce = acquisitions.callCount;
            release.open();
            await restarted;
            await (elector as any).currentLoopPromise;

            expect(roundsAtOnce).toBe(1);
            expect(acquisitions.callCount).toBe(2);
            await elector.stop();
        });

        it('should start the planner once when the round of a heartbeat is running already', async () => {
            const onBecomeLeader = sandbox.stub().resolves();
            const elector = createElector('inst1', { onBecomeLeader }, { lockHeartbeatMs: 50 });
            await elector.start();
            await waitUntil(() => (elector as any).currentLoopPromise !== null, { pollIntervalMs: 1 });

            await elector.restart();
            await (elector as any).currentLoopPromise;

            expect(onBecomeLeader.callCount).toBe(2);
            await elector.stop();
        });
    });

    it('should call onError when an election round fails', async () => {
        const callbacks = {
            onBecomeLeader: sandbox.stub().resolves(),
            onLoseLeader: sandbox.stub().resolves(),
            onHeartbeat: sandbox.stub().rejects(new Error('Heartbeat error')),
        };
        const onError = sandbox.stub();
        const elector = new LeaderElector(globalsCollection, 'inst1', { lockTtlMs: 1000, lockHeartbeatMs: 100, getTaskNames }, callbacks, noop, onError);

        await elector.start();

        // onHeartbeat should have been called and thrown, which should trigger onError
        sinon.assert.called(onError);
        expect(onError.firstCall.args[0].message).toBe('Heartbeat error');

        await elector.stop();
    });

    describe('resign', () => {
        it('lets a stop wait for the release, because the client can be closed after it', async () => {
            const elector = createElector('instance1');
            await elector.start();
            await waitUntil(() => elector.isLeader);
            const release = createGate();
            const updateOne = globalsCollection.updateOne.bind(globalsCollection);
            sandbox.stub(globalsCollection, 'updateOne').callsFake(async (...args: Parameters<typeof updateOne>) => {
                await release.pass();
                return updateOne(...args);
            });
            const resigning = elector.resign();
            await release.reached;

            let hasStopped = false;
            const stopping = elector.stop().then(() => (hasStopped = true));
            await globalsCollection.findOne({});
            expect(hasStopped).toBe(false);
            release.open();
            await stopping;

            expect(await globalsCollection.findOne({ _id: REACTIVE_TASK_META_DOC_ID })).not.toHaveProperty('lock');
            await resigning;
        });

        it('ignores a late answer to a renewal that was sent before', async () => {
            const onBecomeLeader = sandbox.stub().resolves();
            const elector1 = createElector('inst1', { onBecomeLeader }, { lockHeartbeatMs: 50 });
            const elector2 = createElector('inst2', {}, { lockTtlMs: 30000 });
            await elector1.start();
            const answer = createGate();
            const acquire = globalsCollection.findOneAndUpdate.bind(globalsCollection) as any;
            sandbox.stub(globalsCollection, 'findOneAndUpdate').callsFake((async (...args: unknown[]) => {
                const result = await acquire(...args);
                if (JSON.stringify(args[1]).includes('inst1')) await answer.pass();
                return result;
            }) as any);
            await answer.reached;
            const round = (elector1 as any).currentLoopPromise;

            await elector1.resign();
            await elector2.start();
            answer.open();
            await round;

            expect([elector1, elector2].map(({ isLeader }) => isLeader)).toEqual([false, true]);
            sinon.assert.calledOnce(onBecomeLeader);
            expect((await readLock())?.instanceId).toBe('inst2');
            await Promise.all([elector1.stop(), elector2.stop()]);
        });

        it('leads again although the release has not ended, and keeps the lock when it lands late', async () => {
            const elector = createElector('inst1', {}, { lockHeartbeatMs: 50 });
            await elector.start();
            const release = createGate();
            const updateOne = globalsCollection.updateOne.bind(globalsCollection) as any;
            sandbox.stub(globalsCollection, 'updateOne').callsFake((async (...args: unknown[]) => {
                await release.pass();
                return updateOne(...args);
            }) as any);

            const resigning = elector.resign();
            await release.reached;
            const { runId } = (await readLock())!;
            await waitUntil(() => elector.isLeader);
            release.open();
            await resigning;

            expect((await readLock())?.runId).toBeGreaterThan(Number(runId));
            await elector.stop();
            expect(await readLock()).toBeUndefined();
        });

        it('waits a whole heartbeat before it runs for the lead again, so that the others come first', async () => {
            const lockHeartbeatMs = 600;
            const elector = createElector('inst1', {}, { lockHeartbeatMs });
            await elector.start();
            await wait(lockHeartbeatMs / 2);
            const acquire = sandbox.spy(globalsCollection, 'findOneAndUpdate');

            const resignedAt = performance.now();
            await elector.resign();
            await waitUntil(() => acquire.called, { pollIntervalMs: 5 });

            // A timer can be a millisecond early.
            expect(performance.now() - resignedAt).toBeGreaterThan(lockHeartbeatMs - 5);
            await elector.stop();
        });

        it.each([1, 2])('releases the lock only after the planner has stopped (calls at once: %d)', async (calls) => {
            const loss = createGate();
            const elector = createElector('inst1', { onLoseLeader: loss.pass }, { lockHeartbeatMs: 60_000 });
            await elector.start();
            const updateOne = sandbox.spy(globalsCollection, 'updateOne');

            const resigning = Promise.all(times(calls, () => elector.resign()));
            await loss.reached;
            await new Promise((resolve) => setImmediate(resolve));
            sinon.assert.notCalled(updateOne);
            loss.open();
            await resigning;

            expect(await readLock()).toBeUndefined();
            await elector.stop();
        });

        it('releases the lock also when an election round renewed it while the planner was stopping', async () => {
            const loss = createGate();
            const events: string[] = [];
            const onBecomeLeader = async () => {
                events.push('leading');
            };
            const elector = createElector('inst1', { onBecomeLeader, onLoseLeader: loss.pass }, { lockHeartbeatMs: 50 });
            await elector.start();
            const acquire = sandbox.spy(globalsCollection, 'findOneAndUpdate');
            const updateOne = globalsCollection.updateOne.bind(globalsCollection) as any;
            sandbox.stub(globalsCollection, 'updateOne').callsFake((async (...args: unknown[]) => {
                events.push('releasing');
                return updateOne(...args);
            }) as any);

            const resigning = elector.resign();
            await loss.reached;
            await waitUntil(() => acquire.called);
            await acquire.firstCall.returnValue;
            loss.open();
            await resigning;
            await waitUntil(() => elector.isLeader);

            expect(events[1]).toBe('releasing');
            expect(events.filter((event) => event === 'leading')).toHaveLength(2);
            await elector.stop();
        });

        it('gives up the lead also when a round that waited for the same stop has just won it again', async () => {
            const loss = createGate();
            const elector = createElector('inst1', { onLoseLeader: loss.pass }, { lockHeartbeatMs: 60_000 });
            await elector.start();
            const loseLeadership = sandbox.spy(elector as any, 'loseLeadership');

            void elector.restart();
            await waitUntil(() => (elector as any).currentLoopPromise !== null);
            const resigning = elector.resign();
            await waitUntil(() => loseLeadership.calledTwice);
            loss.open();
            await resigning;

            expect(elector.isLeader).toBe(false);
            expect(await readLock()).toBeUndefined();
            await elector.stop();
        });
    });
});
