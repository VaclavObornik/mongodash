import * as _debug from 'debug';
import { ModifyResult } from 'mongodb';
import { GlobalsCollection } from '../globalsCollection';
import { isLockExpired, lockExpirationFields } from '../lockExpiration';
import { CompatibleFindOneAndUpdateOptions } from '../mongoCompatibility';
import { defaultOnError, OnError } from '../OnError';
import { defaultOnInfo, OnInfo } from '../OnInfo';
import { CODE_REACTIVE_TASK_LEADER_LOCK_LOST, isClientClosedError, MetaDocument, REACTIVE_TASK_META_DOC_ID } from './ReactiveTaskTypes';
import { StopLimit, waitForInFlight } from './waitForInFlight';

const debug = _debug('mongodash:reactiveTasks:leader');

export interface LeaderElectorCallbacks {
    onBecomeLeader: () => Promise<void>;
    onLoseLeader: () => Promise<void>;
    onHeartbeat: () => Promise<void>;
}

export interface LeaderElectorOptions {
    lockTtlMs: number;
    lockHeartbeatMs: number;
    metaDocId?: string;
}

/**
 * Manages leader election among multiple scheduler instances.
 *
 * Responsibilities:
 * - Attempts to acquire a distributed lock in the globals collection.
 * - Maintains the lock by periodically renewing it (heartbeat).
 * - Notifies callbacks when the instance becomes leader or loses leadership.
 * - Ensures only one instance (the leader) runs the `ReactiveTaskPlanner` at a time.
 */
export class LeaderElector {
    private isRunning = false;
    private _isLeader = false;
    // Unlike _isLeader, stays true after forceLoseLeader() or a failed renewal.
    private holdsLock = false;
    // Grows with every run, so an election write of a stopped run that lands late cannot take the lock from a newer run.
    // Null until the first election round that reaches the database.
    public runId: number | null = null;
    private leaderTimer: NodeJS.Timeout | null = null;
    private metaDocId = REACTIVE_TASK_META_DOC_ID;
    // The election round currently in flight (if any). stop() awaits it so a
    // leadership acquired concurrently with shutdown is observed and released.
    private currentLoopPromise: Promise<void> | null = null;
    /** The last onLoseLeader(); never rejects. */
    private losing: Promise<void> | null = null;
    /** The last release of the lock; never rejects. */
    private releasing: Promise<void> | null = null;

    constructor(
        private globalsCollection: GlobalsCollection,
        private instanceId: string,
        private options: LeaderElectorOptions,
        private callbacks: LeaderElectorCallbacks,
        private onInfo: OnInfo = defaultOnInfo,
        private onError: OnError = defaultOnError,
    ) {
        this.metaDocId = options.metaDocId || this.metaDocId;
    }

    public get isLeader(): boolean {
        return this._isLeader;
    }

    public async start(): Promise<void> {
        if (this.isRunning) return;
        this.isRunning = true;
        this.runId = null;
        this.currentLoopPromise = this.runElectionRound();
        await this.currentLoopPromise;
    }

    /** The counter is stored outside of the lock, because a release removes the lock. */
    private async allocateRunId(): Promise<number> {
        // The time of the server can go back, and the counter can get lost, but hardly both at once.
        const lastRunId = { $max: ['$leaderRunCounter', '$lock.runId', { $toLong: '$$NOW' }] };
        const result = (await this.globalsCollection.findOneAndUpdate({ _id: this.metaDocId }, [{ $set: { leaderRunCounter: { $add: [lastRunId, 1] } } }], {
            upsert: true,
            returnDocument: 'after',
            includeResultMetadata: true,
        } as CompatibleFindOneAndUpdateOptions)) as unknown as ModifyResult<MetaDocument>;
        return Number(result.value!.leaderRunCounter);
    }

    public async stop(limit = new StopLimit()): Promise<void> {
        if (!this.isRunning) return;
        this.isRunning = false;

        if (this.leaderTimer) {
            clearTimeout(this.leaderTimer);
            this.leaderTimer = null;
        }

        // Wait (bounded) for an in-flight election round: a mid-round acquire
        // could otherwise finish after stop() and leave the DB lock held for a
        // full TTL. Giving up early is safe - tryAcquireLock re-checks
        // isRunning after its write and releases the lock itself.
        await waitForInFlight(this.currentLoopPromise, limit);

        // The app can close the client after the stop, and a release that is still on its way would get lost.
        await waitForInFlight(Promise.all([this.releasing, this.releaseLock()]), limit);
        this._isLeader = false;
    }

    /**
     * Give up leadership locally. The DB lock is NOT released - the next
     * heartbeat will likely re-acquire it (unless another instance raced
     * in). onLoseLeader is fired asynchronously so callers (e.g. the
     * scheduler wiring this to a flush-failure path) get a clean
     * planner.stop() before the next heartbeat restarts it, rather than
     * starting a new planner on top of a live one.
     *
     * Note: the follow-up onBecomeLeader that fires after a forced loss
     * looks identical to a real leader election and will increment
     * reactive_tasks_leader_elections_total; see the event codes
     * CODE_REACTIVE_TASK_PLANNER_STREAM_ERROR and the flush-failure
     * counter to disambiguate "real" flapping from restart-driven ones.
     */
    public forceLoseLeader(): void {
        if (!this._isLeader) return;
        // Fire-and-forget: we are sync and the caller does not await.
        void this.loseLeadership();
    }

    private loseLeadership(): Promise<void> {
        this._isLeader = false;
        this.losing = this.callbacks.onLoseLeader().catch((err) => this.onError(err as Error));
        return this.losing;
    }

    /** Gives up the leadership and the lock, so that another instance can take over at once. */
    public async resign(): Promise<void> {
        await waitForInFlight(this.currentLoopPromise);
        if (this._isLeader) {
            await this.loseLeadership();
        }
        const releasing = this.releaseLock();
        // The next round gets a higher number. So a release that lands late cannot remove its lock, and nobody has to wait for it.
        this.runId = null;
        await releasing;
    }

    /** Gives up the leadership and runs for it again at once, not at the next heartbeat. */
    public async restart(): Promise<void> {
        this.forceLoseLeader();
        await this.currentLoopPromise;
        if (!this.isRunning || this.currentLoopPromise) return;

        clearTimeout(this.leaderTimer ?? undefined);
        this.currentLoopPromise = this.runElectionRound();
    }

    /** Every round plans the next one. */
    private async runElectionRound(): Promise<void> {
        try {
            await this.tryAcquireLock();

            if (this._isLeader) {
                await this.callbacks.onHeartbeat();
            }
        } catch (error) {
            this.onError(error as Error);
        } finally {
            this.currentLoopPromise = null;
            if (this.isRunning) {
                this.leaderTimer = setTimeout(() => {
                    this.currentLoopPromise = this.runElectionRound();
                }, this.options.lockHeartbeatMs);
            }
        }
    }

    private async tryAcquireLock(): Promise<void> {
        try {
            debug(`[Scheduler ${this.instanceId}] Trying to acquire lock on ${this.metaDocId} in ${this.globalsCollection.collectionName}`);

            this.runId ??= await this.allocateRunId();
            const { runId } = this;
            // A number that a stopped run got late can be higher than the one of a newer run.
            if (!this.isRunning) return;

            // Without $literal an id that starts with "$" would be read as a field path.
            const instanceId = { $literal: this.instanceId };
            const updatePipeline = [
                {
                    $set: {
                        lock: {
                            $cond: {
                                if: {
                                    $or: [
                                        isLockExpired('lock.expiresAt'),
                                        { $eq: ['$lock.expiresAt', null] },
                                        { $eq: ['$lock', null] },
                                        { $and: [{ $eq: ['$lock.instanceId', instanceId] }, { $lte: ['$lock.runId', runId] }] },
                                    ],
                                },
                                then: { ...lockExpirationFields('expiresAt', this.options.lockTtlMs), instanceId, runId },
                                else: '$lock',
                            },
                        },
                    },
                },
            ];

            const result = (await this.globalsCollection.findOneAndUpdate({ _id: this.metaDocId }, updatePipeline, {
                upsert: true,
                returnDocument: 'after',
                includeResultMetadata: true,
            } as CompatibleFindOneAndUpdateOptions)) as unknown as ModifyResult<MetaDocument>;

            const lock = result.value?.lock;
            // A client with promoteValues: false returns numbers as objects.
            this.holdsLock = lock?.instanceId === this.instanceId && Number(lock.runId) === runId;

            // The planner must not start again while it is still stopping.
            if (!this._isLeader) await this.losing;

            // stop() may have run while this findOneAndUpdate was in flight. Do
            // not transition into leadership during shutdown (that would start
            // the planner as it is being torn down); release the lock if this
            // round just wrote it so it is not held for a full TTL. The same goes
            // for a late answer to a round that began before resign().
            if (!this.isRunning || this.runId !== runId) {
                await this.releaseLock(runId);
                return;
            }

            if (this.holdsLock) {
                if (!this._isLeader) {
                    this._isLeader = true;
                    debug(`[Scheduler ${this.instanceId}] Leader lock acquired.`);
                    try {
                        await this.callbacks.onBecomeLeader();
                    } catch (err) {
                        // onBecomeLeader (planner start / reconcile) failed. Do NOT
                        // keep renewing the lock every heartbeat while never running
                        // the planner - that monopolizes leadership and halts task
                        // planning cluster-wide. Release the lock so another instance
                        // can take over, clean up any partial start, and surface the
                        // error. The next heartbeat re-attempts acquisition fresh.
                        await this.loseLeadership();
                        await this.releaseLock();
                        throw err;
                    }
                }
            } else {
                if (this._isLeader) {
                    this.onInfo({ message: `Leader lock lost.`, code: CODE_REACTIVE_TASK_LEADER_LOCK_LOST });
                    await this.loseLeadership();
                }
            }
        } catch (error) {
            const closedErrorAfterStop = !this.isRunning && isClientClosedError(error);
            if (!closedErrorAfterStop) {
                this.onError(error as Error);
            }

            if (this._isLeader) {
                await this.loseLeadership();
            }
        }
    }

    private async releaseLock(runId = this.runId): Promise<void> {
        if (!this.holdsLock) return;
        this.holdsLock = false;
        this.releasing = this.removeLock(runId);
        await this.releasing;
    }

    private async removeLock(runId: number | null): Promise<void> {
        try {
            await this.globalsCollection.updateOne(
                {
                    _id: this.metaDocId,
                    'lock.instanceId': this.instanceId,
                    'lock.runId': runId,
                },
                { $unset: { lock: '' } },
            );
            debug(`[Scheduler ${this.instanceId}] Leader lock released.`);
        } catch (error) {
            const closedErrorAfterStop = !this.isRunning && isClientClosedError(error);
            if (!closedErrorAfterStop) {
                this.onError(error as Error);
            }
        }
    }
}
