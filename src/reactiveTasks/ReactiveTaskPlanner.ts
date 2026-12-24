import * as _debug from 'debug';
import {
    ChangeStream,
    ChangeStreamDeleteDocument,
    ChangeStreamInsertDocument,
    ChangeStreamRenameDocument,
    ChangeStreamReplaceDocument,
    ChangeStreamUpdateDocument,
    Db,
    DbOptions,
    Document,
    MongoError,
    ResumeToken,
    Timestamp,
    UpdateOptions,
} from 'mongodb';
import { inspect } from 'util';
import { getMongoClient } from '../getMongoClient';
import { getRealTime } from '../getRealTime';
import { GlobalsCollection } from '../globalsCollection';
import { ANY_TEXT, EJSON, EXACT_IDS, getTimestampSeconds } from '../mongoCompatibility';
import { omitUndefined } from '../omitUndefined';
import { defaultOnError, OnError } from '../OnError';
import { defaultOnInfo, OnInfo } from '../OnInfo';
import { adoptStateOf2x } from './adoptStateOf2x';
import { getTokenTime } from './getTokenTime';
import { getConfigOf2x, getHandlerVersion, getVersionOfLeader, loadSharedTasks, SharedTask, shareNeededVersion, shareTasks } from './leaderState';
import { buildUnescapedStateMigration, toMetaKey } from './metaDocumentKeys';
import { BARRIER, dependsOnTime, FILTER_COLLATION, isEmptyFilter, selectAll, toChangeStreamFilter } from './queryFilter';
import { getOperationTime } from './operationTime';
import { PlanningResult, ReactiveTaskOps } from './ReactiveTaskOps';
import { ReactiveTaskReconciler } from './ReactiveTaskReconciler';
import { ReactiveTaskRegistry } from './ReactiveTaskRegistry';
import {
    CODE_REACTIVE_TASK_LEGACY_MIGRATION,
    CODE_REACTIVE_TASK_PLANNER_STARTED,
    CODE_REACTIVE_TASK_PLANNER_STOPPED,
    CODE_REACTIVE_TASK_PLANNER_STREAM_ERROR,
    EvolutionConfig,
    isClientClosedError,
    PLANNER_STATE_DOC_ID,
    PlannerLeader,
    PlannerState,
    ReactiveTaskInternal,
    ReactiveTaskRecord,
    SeenPlanning,
} from './ReactiveTaskTypes';
import { readMetaDocument } from './readMetaDocument';
import { getCause, RepeatedFailures } from './RepeatedFailures';
import { ReplyWatch } from './ReplyWatch';
import { getErrorCode, getRefusalCode, isRefusedByServer, isTimeout } from './serverErrors';
import { surviveFailover } from './surviveFailover';
import { readStoredFilter, StoredTriggerConfig } from './triggerSignature';
import { REPLACEMENT_CHARACTER } from './unreadableIds';
import { StopLimit, waitForInFlight } from './waitForInFlight';

const debug = _debug('mongodash:reactiveTasks:planner');

type DocumentEvent = Pick<
    ChangeStreamInsertDocument | ChangeStreamUpdateDocument | ChangeStreamReplaceDocument | ChangeStreamDeleteDocument,
    '_id' | 'operationType' | 'ns' | 'documentKey' | 'clusterTime'
>;
type RenameEvent = Pick<ChangeStreamRenameDocument, '_id' | 'operationType' | 'to' | 'clusterTime'>;
type PlannedEvent = DocumentEvent | RenameEvent;

export interface PlannerCallbacks {
    /** Fired once per interruption of the change stream, also when the driver then resumes it by itself. */
    onStreamError: () => void;
    onTaskPlanned: (tasksCollectionName: string, debounceMs: number) => void;
    /** Fired when a batch flush fails. */
    onFlushFailure?: () => void;
    /** Fired when the planner cannot go on without a new start. Callers should trigger a leader-election cycle. */
    onRequestRestart?: () => void;
    /** Fired when the start failed or a failure came back. Callers should let another instance become the leader. */
    onCannotPlan?: () => void;
}

/** The server cannot continue from the saved resume token: ChangeStreamFatalError (token not found) and ChangeStreamHistoryLost. */
const RESUME_POINT_LOST_CODES = [280, 286];
const POSITION_LOST = 'position lost';
/** Whatever the client is set to: the server accepts no other read concern. */
const STREAM_OPTIONS = { ...EXACT_IDS, fullDocument: 'updateLookup', readConcern: { level: 'majority' } } as const;
const STREAM_ENDED = 'ended by the server';
const BEGINNING_OF_TIME = new Timestamp({ t: 1, i: 1 });
/** The leader renews its lock several times in this time, which is a write to the globals. */
const LEADER_WRITES_WITHIN_S = 60;
/** The change stream opens only after the answer. */
const MAX_LOOK_AT_OPLOG_MS = 2000;

/**
 * The driver resumes an interrupted stream at once and without a limit. After this many `close`
 * events in a row (drivers up to 5.x emit two per try) the planner restarts instead, which is paced.
 */
const MAX_CLOSES_IN_A_ROW = 10;

/** The change stream opens only after these questions, so a slow one is answered by a scan, which works in the background. */
const MAX_PROBE_MS = 2000;
const MAX_ALL_PROBES_MS = 10 * 1000;

/** So many full batches may wait for the running flush. Then the planner stops reading, which keeps the memory bounded. */
const MAX_WAITING_BATCHES = 10;

/** One start() of the planner. Late steps check their own run, so that they do not touch a newer one. */
type PlannerRun = { stopped: boolean; leader: PlannerLeader };

/** Each stream has its own, so that a late flush of an old stream cannot affect a newer one. */
interface StreamProgress {
    /** Token of the last event that was put in a batch. */
    lastToken: ResumeToken | null;
    /** Of the same event. */
    lastTime?: Timestamp;
    /** Some events were not planned. Only a new stream replays them, so the saved token must not move past them. */
    flushFailed: boolean;
    /** An event was read and is not in a batch yet, or can never be. The token of the stream is already past it. */
    holdsEvent: boolean;
    /** The saved position from which the stream was opened. */
    savedPosition: Document | null;
    /** The stream has delivered something, or the server has answered to a read. */
    hasWorked: boolean;
    /** The stream was interrupted, and nobody was told yet. */
    hasNewInterruption: boolean;
    replies: ReplyWatch;
}

const createStreamProgress = (savedPosition: Document | null): StreamProgress => ({
    lastToken: null,
    flushFailed: false,
    holdsEvent: false,
    savedPosition,
    hasWorked: false,
    hasNewInterruption: false,
    replies: new ReplyWatch(),
});

/**
 * Responsible for listening to MongoDB Change Stream events and planning tasks.
 *
 * Responsibilities:
 * - Manages the lifecycle of the Change Stream (start, stop, error handling).
 * - Batches Change Stream events to reduce database load.
 * - Coordinates with `ReactiveTaskOps` to generate and execute task operations.
 * - Coordinates with `ReactiveTaskReconciler` to handle reconciliation when the stream is interrupted or history is lost.
 * - Recovers from a lost oplog history (codes 280 and 286) with a full reconciliation.
 */
export class ReactiveTaskPlanner {
    /** Some work still waits for a reply that will not come. Such a planner must not start again: everything new would wait for that work. */
    public isAbandoned = false;
    private markAbandoned!: () => void;
    private readonly abandoned = new Promise<void>((resolve) => (this.markAbandoned = resolve));
    private changeStream: ChangeStream | null = null;
    private taskBatch = new Map<string, PlannedEvent>();
    private batchFlushTimer: NodeJS.Timeout | null = null;
    private batchFirstEventTime: number | null = null;
    private isFlushing = false;
    private streamProgress = createStreamProgress(null);
    private lastFailureCause: string | null = null;
    /** A single failure usually ends with the restart, so only a repeated one is an error. */
    private streamFailures = new RepeatedFailures(1);
    /** An event that cannot be processed fails every time, however well the stream works in between. */
    private eventFailures = new RepeatedFailures();
    private lostPositions = new RepeatedFailures();
    private failedFlushesInARow = 0;
    private lastClusterTime: number | null = null;

    /** Of the running check of all tasks, by the collection and both filters. */
    private probeAnswers = new Map<string, boolean>();
    private probesEndAt = 0;

    private currentRun: PlannerRun;
    private isStartAnnounced = false;
    /** The running start, reconciliation or cleanup; never rejects. */
    private backgroundWork: Promise<void> | null = null;
    private backgroundReplies = new ReplyWatch();
    private flushReplies = new ReplyWatch();

    private ops: ReactiveTaskOps;
    private reconciler: ReactiveTaskReconciler;

    constructor(
        private globalsCollection: GlobalsCollection,
        private instanceId: string,
        private registry: ReactiveTaskRegistry,
        private callbacks: PlannerCallbacks,
        private internalOptions: { batchSize: number; batchIntervalMs: number; minBatchIntervalMs: number; getNextCleanupDate: (date?: Date) => Date },
        private onInfo: OnInfo = defaultOnInfo,
        private onError: OnError = defaultOnError,
    ) {
        this.currentRun = { stopped: true, leader: { instanceId, runId: null } };
        this.ops = new ReactiveTaskOps(registry, callbacks.onTaskPlanned);
        const updateState = (update: Document, options?: UpdateOptions) => this.updateState(update, options);
        this.reconciler = new ReactiveTaskReconciler(instanceId, globalsCollection, registry, this.ops, onInfo, internalOptions, updateState, onError);
    }

    public updateOptions(options: Partial<typeof this.internalOptions>): void {
        this.internalOptions = { ...this.internalOptions, ...omitUndefined(options) };
        // The reconciler keeps the options from the constructor.
    }

    /** For the workers. It does not depend on the leadership. */
    public planAgain(task: ReactiveTaskInternal<Document>, sourceDocId: unknown, replaced: SeenPlanning): Promise<void> {
        return this.ops.planAgain(task, sourceDocId, replaced);
    }

    /**
     * Returns at once, see {@link runInBackground}.
     *
     * @param runId Of the election that this instance has won.
     */
    public start(runId: number | null = null): void {
        const run: PlannerRun = { stopped: false, leader: { instanceId: this.instanceId, runId } };
        this.currentRun = run;
        this.ops.expectOlderPlannings();
        this.streamProgress = createStreamProgress(null);
        this.isStartAnnounced = true;
        this.onInfo({
            message: `Reactive task planner started.`,
            code: CODE_REACTIVE_TASK_PLANNER_STARTED,
        });

        this.runInBackground(
            run,
            async () => {
                await adoptStateOf2x(this.globalsCollection, () => this.isStopped(run));
                if (this.isStopped(run)) return;
                await this.claimState(run);
                if (this.isStopped(run)) return;

                // Before anything polls.
                await this.migrateLegacyTaskRecords(run);

                await this.checkEvolutionStrategies(run);

                await this.openStreamAndScan(run);
            },
            () => this.callbacks.onCannotPlan?.(),
        );
    }

    /** Resolves when no start, reconciliation or cleanup is running, or when nobody waits for it any more. */
    public async waitForBackgroundWork(): Promise<void> {
        while (this.backgroundWork && !this.isAbandoned) {
            await Promise.race([this.backgroundWork, this.abandoned]);
        }
    }

    /** How long the work that waits the longest has been without a reply of the server. */
    public get silentMs(): number {
        return Math.max(this.backgroundReplies.silentMs, this.flushReplies.silentMs, this.streamProgress.replies.silentMs);
    }

    /** The work that is left ends at its next step and changes nothing any more. */
    public abandon(): void {
        if (this.isAbandoned) return;
        this.currentRun.stopped = true;
        this.isAbandoned = true;
        this.markAbandoned();
        const stream = this.takeStreamToClose();
        stream?.close().catch(() => undefined);
        clearTimeout(this.batchFlushTimer ?? undefined);
    }

    /**
     * Every step of the background work asks this after each reply of the server, because it also notes the progress
     * for `silentMs`. Everything else reads `run.stopped`, or it would start a clock that nobody ends.
     */
    private isStopped(run: PlannerRun): boolean {
        this.backgroundReplies.noteReply();
        return run.stopped;
    }

    /** @param startTime Replaces the saved position. */
    private async openStreamAndScan(run: PlannerRun, startTime?: Timestamp | null): Promise<void> {
        // The stream goes first, so that no change is missed between the scan and the stream.
        await this.startChangeStream(run, startTime);

        const isStopped = this.getIsStoppedTester();
        if (isStopped()) return;
        await this.reconciler.reconcile(isStopped);

        // On its own: a failure here does not make the start fail.
        this.runInBackground(run, async () => {
            if (isStopped()) return;
            await this.saveIdlePosition();
            await this.reconciler.performPeriodicCleanup(isStopped, this.abandoned);
        });
    }

    /**
     * Runs one piece of work at a time, outside the election round: the leader lock
     * is not renewed during a round, and this work can take longer than the lock lasts.
     */
    private runInBackground(run: PlannerRun, work: () => Promise<void>, onFailed?: () => void): void {
        const current = Promise.resolve(this.backgroundWork)
            .then(() => (this.isStopped(run) ? undefined : work()))
            .catch((error) => {
                if (!(run.stopped && isClientClosedError(error))) {
                    this.onError(error as Error);
                }
                if (!run.stopped) {
                    onFailed?.();
                }
            })
            .then(() => {
                if (this.backgroundWork === current) {
                    this.backgroundWork = null;
                    this.backgroundReplies.end();
                }
            });
        this.backgroundWork = current;
    }

    public async stop(limit = new StopLimit()): Promise<void> {
        const { isStartAnnounced } = this;
        this.isStartAnnounced = false;
        this.currentRun.stopped = true;
        if (!this.isAbandoned) {
            const closing = this.stopChangeStream();
            // Work that has been silent for longer than the stop may wait will not end in that time either.
            const isWorthWaiting = this.backgroundReplies.silentMs < limit.remainingMs;
            await Promise.all([Promise.race([closing, waitForInFlight(closing, limit)]), isWorthWaiting && waitForInFlight(this.backgroundWork, limit)]);
        }
        if (isStartAnnounced) {
            this.onInfo({
                message: `Reactive task planner stopped.`,
                code: CODE_REACTIVE_TASK_PLANNER_STOPPED,
            });
        }
    }

    private getIsStoppedTester(): () => boolean {
        const changeStreamInstance = this.changeStream;
        return () => {
            this.backgroundReplies.noteReply();
            return this.changeStream !== changeStreamInstance || this.changeStream === null;
        };
    }

    public async saveResumeToken(token: ResumeToken, lastClusterTime?: Date): Promise<void> {
        const setFields: Document = { 'streamState.resumeToken': token };
        if (lastClusterTime) {
            setFields['streamState.lastClusterTime'] = lastClusterTime;
        }

        await this.updateState({ $set: setFields, $unset: { 'streamState.startOperationTime': '' } });
    }

    public get isEmpty(): boolean {
        return this.taskBatch.size === 0 && !this.isFlushing;
    }

    public async onHeartbeat(): Promise<void> {
        const saving = this.saveIdlePosition();
        await Promise.race([saving, waitForInFlight(saving)]);

        if (!this.backgroundWork) {
            const isStopped = this.getIsStoppedTester();
            this.runInBackground(this.currentRun, async () => {
                if (this.reconciler.isScanDue && !isStopped()) {
                    await this.reconciler.reconcile(isStopped);
                }
                await this.reconciler.performPeriodicCleanup(isStopped, this.abandoned);
            });
        }
    }

    private async saveIdlePosition(): Promise<void> {
        // It is missing before the first reply of the server.
        const token = this.changeStream?.resumeToken;
        const { flushFailed, holdsEvent } = this.streamProgress;
        if (token && this.isEmpty && !flushFailed && !holdsEvent) {
            await this.saveResumeToken(token, this.lastClusterTime ? new Date(this.lastClusterTime * 1000) : undefined);
        }
    }

    private async startChangeStream(run: PlannerRun, startTime?: Timestamp | null): Promise<void> {
        if (this.isStopped(run)) return;

        if (this.changeStream) {
            await this.stopChangeStream();
        }

        try {
            const position = startTime ? { options: { startAtOperationTime: startTime }, isSaved: true } : await this.getStartPosition(run);
            if (!position) return;

            const pipeline = this.getChangeStreamPipeline();
            if (debug.enabled) debug(`[Scheduler ${this.instanceId}] Change Stream Pipeline: %s`, inspect(pipeline, { depth: null }));

            const dbToWatch = this.getWatchedDatabase();
            debug(`[ReactiveTaskPlanner] Watching database: ${dbToWatch.databaseName}`);

            // stop() does not wait for a slow start, and by now the client may be closed.
            if (this.isStopped(run)) return;

            const stream = dbToWatch.watch(pipeline, { ...position.options, ...STREAM_OPTIONS });
            this.changeStream = stream;
            this.streamProgress = createStreamProgress(position.isSaved ? position.options : null);
            this.readChangeStream(stream).catch((error) => this.onError(error as Error));
        } catch (error) {
            // A newer run may be working by now.
            if (run.stopped) return;
            this.reportInterruption(`Failed to start Change Stream: ${(error as Error).message}`, { error: (error as Error).message });
            this.reportRepeatedFailure(error as Error);
            this.restartAfterStreamFailure();
        }
    }

    /**
     * Reads with next(), not with the 'change' and 'error' events. With events,
     * closing a stream that is just failing loses its error, and some 4.x
     * drivers throw the error as an uncaught exception.
     */
    private async readChangeStream(stream: ChangeStream): Promise<void> {
        const { replies } = this.streamProgress;
        let closesInARow = 0;
        let repliesSinceClose = 0;
        const onWorking = () => {
            if (this.streamProgress.hasNewInterruption) {
                this.reportInterruption('The change stream was interrupted. The driver has resumed it, so no change is missed.');
            }
            closesInARow = 0;
            this.streamProgress.hasWorked = true;
            this.lastFailureCause = null;
            this.streamFailures.reset();
            this.lostPositions.reset();
        };
        // The driver closes the cursor also when it is about to resume the stream; only next() tells if that worked.
        stream.on('close', () => {
            if (this.changeStream !== stream) return;
            repliesSinceClose = 0;
            closesInARow += 1;
            if (closesInARow === 1) this.streamProgress.hasNewInterruption = true;
            if (closesInARow === MAX_CLOSES_IN_A_ROW) {
                const message = 'The change stream is interrupted every time it is resumed.';
                this.reportInterruption(message, { error: message });
                this.reportRepeatedFailure(new Error(message));
                this.restartAfterStreamFailure();
            }
        });
        stream.on('resumeTokenChanged', () => {
            if (this.changeStream !== stream) return;
            replies.noteReply();
            if (this.isEmpty) {
                // An empty reply does not say that the stream is up to date, because its server can be behind.
                const time = getTokenTime(stream.resumeToken);
                this.lastClusterTime = time ? getTimestampSeconds(time) : Date.now() / 1000;
            }
            repliesSinceClose += 1;
            // The first reply only opens the stream; reading can still fail.
            if (repliesSinceClose > 1) {
                onWorking();
            }
        });

        try {
            while (this.changeStream === stream) {
                replies.noteReply();
                const change = (await stream.next()) as PlannedEvent;
                if (this.changeStream !== stream) return;
                this.streamProgress.holdsEvent = true;
                this.enqueueTaskChange(change);
                this.streamProgress.holdsEvent = false;
                onWorking();
                if (this.taskBatch.size >= MAX_WAITING_BATCHES * this.internalOptions.batchSize) {
                    replies.end();
                    await this.runningFlush;
                }
            }
        } catch (error) {
            if (this.changeStream !== stream) return;
            replies.noteReply();
            this.streamProgress.hasNewInterruption = true;
            await this.handleStreamError(error as MongoError);
        }
    }

    /** Once for each interruption, because applications count the events. */
    private reportInterruption(message: string, details: Record<string, unknown> = {}): void {
        this.streamProgress.hasNewInterruption = false;
        this.onInfo({ message, code: CODE_REACTIVE_TASK_PLANNER_STREAM_ERROR, ...details });
        this.callbacks.onStreamError();
    }

    private reportRepeatedFailure(error: Error & { code?: unknown }): void {
        this.lastFailureCause = getCause(error);
        if (!this.currentFailures.shouldReport(error)) return;
        this.onError(
            Object.assign(new Error(`The change stream keeps failing, so reactive tasks do not see new changes. Original error: ${error.message}`), {
                cause: error,
            }),
        );
    }

    private get currentFailures(): RepeatedFailures {
        return this.streamProgress.holdsEvent ? this.eventFailures : this.streamFailures;
    }

    private restartAfterStreamFailure(): void {
        this.restartAfter(this.currentFailures.failuresInARow);
    }

    /** A new start here is the quickest way out of a single failure. One that comes back can be a problem of this instance alone. */
    private restartAfter(failuresInARow: number): void {
        if (failuresInARow > 1) {
            this.callbacks.onCannotPlan?.();
        } else {
            this.callbacks.onRequestRestart?.();
        }
    }

    /** From now on, a new stream can be opened while this one is still closing. */
    private takeStreamToClose(): ChangeStream | null {
        const stream = this.changeStream;
        this.changeStream = null;
        if (stream && this.streamProgress.hasNewInterruption) {
            this.reportInterruption('The change stream was interrupted, and the planner stopped before the stream came back.');
        }
        return stream;
    }

    private async stopChangeStream(): Promise<void> {
        const { replies } = this.streamProgress;
        const stream = this.takeStreamToClose();
        if (stream) {
            debug(`[Scheduler ${this.instanceId}] Stopping Change Stream...`);
            await stream.close();
            debug(`[Scheduler ${this.instanceId}] Change Stream closed.`);
        }
        await this.flushTaskBatch();
        replies.end();
    }

    /**
     * We assume all monitored collections are in the same database for now. A `timeoutMS` of the client would end the wait for
     * the next change, and with any value, also 0, some drivers repeat a failed start of the stream without a pause or an end.
     */
    private getWatchedDatabase(): Db {
        const [task] = this.registry.getAllTasks();
        return getMongoClient().db(task?.sourceCollection.dbName, { timeoutMS: undefined } as DbOptions);
    }

    private getChangeStreamPipeline(): Document[] {
        const tasksByCollection = new Map<string, ReactiveTaskInternal<Document>[]>();
        for (const task of this.registry.getAllTasks()) {
            const { collectionName } = task.sourceCollection;
            tasksByCollection.set(collectionName, [...(tasksByCollection.get(collectionName) ?? []), task]);
        }

        const conditions: Document[] = [];
        const unfiltered: string[] = [];
        const unfilteredWithoutDeletes: string[] = [];
        for (const [collectionName, tasks] of tasksByCollection) {
            const filters = tasks.map(({ filter }) => toChangeStreamFilter(filter as Document | undefined));
            // Otherwise `processDeletions` would discard every one of them. An absent policy means the default, which needs them.
            const needsDeletes = tasks.some(({ cleanupPolicyParsed }) => cleanupPolicyParsed?.deleteWhen !== 'never');
            if (filters.some(isEmptyFilter)) {
                (needsDeletes ? unfiltered : unfilteredWithoutDeletes).push(collectionName);
            } else if (needsDeletes) {
                // A delete has no `fullDocument`, so the filters would drop it.
                conditions.push({ 'ns.coll': collectionName, $or: [...filters, { operationType: 'delete' }] });
            } else {
                conditions.push({ 'ns.coll': collectionName, operationType: { $ne: 'delete' }, $or: filters });
            }
        }
        // The server checks one list of names many times faster than a condition for each collection.
        if (unfiltered.length > 0) conditions.push({ 'ns.coll': { $in: unfiltered } });
        if (unfilteredWithoutDeletes.length > 0) conditions.push({ 'ns.coll': { $in: unfilteredWithoutDeletes }, operationType: { $ne: 'delete' } });

        // `$out` and `renameCollection` bring all the documents of a collection with one event, and only this event has `to`.
        conditions.push({ 'to.coll': { $in: [...tasksByCollection.keys()] } });

        const pipeline = [
            {
                $match: {
                    operationType: { $in: ['insert', 'update', 'replace', 'delete', 'rename'] },
                    $or: conditions,
                },
            },
            {
                $project: {
                    _id: 1,
                    operationType: 1,
                    ns: 1,
                    to: 1,
                    documentKey: 1,
                    clusterTime: 1,
                },
            },
        ];
        return pipeline;
    }

    /** Returns null when the run was stopped meanwhile. */
    private async getStartPosition(run: PlannerRun): Promise<{ options: Document; isSaved: boolean } | null> {
        const metaDoc = await readMetaDocument(this.globalsCollection, PLANNER_STATE_DOC_ID);
        if (this.isStopped(run)) return null;
        const { startOperationTime, resumeToken } = metaDoc?.streamState ?? {};
        debug(`[Scheduler ${this.instanceId}] Saved position: `, { startOperationTime, resumeToken });

        const isForeign = await this.isPositionOfAnotherHistory(startOperationTime ?? getTokenTime(resumeToken));
        if (this.isStopped(run)) return null;
        if (isForeign) {
            this.reportLostPosition(
                'The saved position of the change stream does not seem to belong to this oplog, as after a restore or a copy of the database. ' +
                    'All documents are scanned now, so no change is missed.',
            );
            await this.forgetLostPosition();
            if (this.isStopped(run)) return null;
        } else {
            // When both exist, the token was saved by a version that does not know the start time, and did not read from it.
            if (startOperationTime) return { options: { startAtOperationTime: startOperationTime }, isSaved: true };
            if (resumeToken) return { options: { resumeAfter: resumeToken }, isSaved: true };
        }

        const operationTime = await getOperationTime();
        if (this.isStopped(run)) return null;
        if (!operationTime) {
            debug(`[Scheduler ${this.instanceId}] Could not fetch operationTime. Starting standard watch.`);
            return { options: {}, isSaved: false };
        }

        debug(`[Scheduler ${this.instanceId}] No token found. Starting from operationTime: ${operationTime}`);
        for (const { repository } of this.registry.getAllEntries()) {
            await repository.forgetPlanningsAfter(operationTime, () => this.isStopped(run));
            if (this.isStopped(run)) return null;
        }
        // Stored before the scan, so that a crash cannot lose the changes that follow it. An earlier
        // scan or its checkpoint does not count: without a position, the changes made since are unknown.
        await this.updateState({ $set: { 'streamState.startOperationTime': operationTime }, $unset: { reconciliation: '', reconciliationState: '' } });
        if (this.isStopped(run)) return null;
        return { options: { startAtOperationTime: operationTime }, isSaved: false };
    }

    /**
     * MongoDB does not refuse a position from a restored or copied database. It waits for a time from the future, and the oplog of a
     * new replica set accepts every older time. In its own history, a position is never older than the first write to the globals.
     */
    private async isPositionOfAnotherHistory(position: Timestamp | null): Promise<boolean> {
        const operationTime = position && (await getOperationTime());
        if (!operationTime) return false;
        if (position.compare(operationTime) > 0) return true;

        // Only a leader that worked off a long backlog has saved a position without a write shortly before it.
        const shortlyBefore = new Timestamp({ t: Math.max(getTimestampSeconds(position) - LEADER_WRITES_WITHIN_S, 1), i: 1 });
        return !(await this.wereGlobalsWritten(shortlyBefore, position)) && !(await this.wereGlobalsWritten(BEGINNING_OF_TIME, position));
    }

    /** Between the two times, as far as this oplog knows. Without an answer in time, a scan is the safe side. */
    private async wereGlobalsWritten(from: Timestamp, until: Timestamp): Promise<boolean> {
        const { dbName, collectionName } = this.globalsCollection;
        const db = getMongoClient().db(dbName);
        try {
            const { cursor } = await db.command({
                aggregate: collectionName,
                pipeline: [{ $changeStream: { startAtOperationTime: from } }, { $project: { clusterTime: 1 } }],
                cursor: { batchSize: 1 },
                readConcern: { level: 'majority' },
                maxTimeMS: MAX_LOOK_AT_OPLOG_MS,
            });
            await db.command({ killCursors: collectionName, cursors: [cursor.id] }).catch(() => undefined);
            const [firstWrite] = cursor.firstBatch;
            return !!firstWrite && firstWrite.clusterTime.compare(until) <= 0;
        } catch (error) {
            // An oplog without its beginning refuses the question, and also every position from before its first entry.
            if (isRefusedByServer(error)) return true;
            if (isTimeout(error)) return false;
            throw error;
        }
    }

    private enqueueTaskChange(change: PlannedEvent): void {
        debug(`[Scheduler ${this.instanceId}] Change detected: %O`, change);

        if (change.clusterTime) {
            this.lastClusterTime = getTimestampSeconds(change.clusterTime);
        }

        // With the collection, because documents of two collections can have the same _id.
        const key =
            change.operationType === 'rename' ? change.to.coll : `${change.ns?.coll ?? ''}\u0000${EJSON.stringify(change.documentKey._id, { relaxed: false })}`;
        // Different ids can be read as the same text with this character, so no event may replace another one.
        const suffix = key.includes(REPLACEMENT_CHARACTER) ? EJSON.stringify(change._id) : '';
        this.taskBatch.set(key + suffix, change);
        this.streamProgress.lastToken = change._id;
        this.streamProgress.lastTime = change.clusterTime;

        if (this.taskBatch.size >= this.internalOptions.batchSize) {
            this.flushTaskBatch();
            return;
        }

        // Waits for a pause of minBatchIntervalMs between the events, but only for about batchIntervalMs.
        if (this.batchFirstEventTime === null) {
            this.batchFirstEventTime = getRealTime();
            this.batchFlushTimer = setTimeout(() => this.flushTaskBatch(), this.internalOptions.minBatchIntervalMs);
        } else {
            const elapsedSinceFirst = getRealTime() - this.batchFirstEventTime;

            if (elapsedSinceFirst >= this.internalOptions.batchIntervalMs) {
                this.flushTaskBatch();
            } else {
                if (this.batchFlushTimer) {
                    clearTimeout(this.batchFlushTimer);
                }
                this.batchFlushTimer = setTimeout(() => this.flushTaskBatch(), this.internalOptions.minBatchIntervalMs);
            }
        }
    }

    private runningFlush: Promise<void> = Promise.resolve();
    private queuedFlush: Promise<void> | null = null;

    /**
     * One flush at a time. Otherwise the first one to end clears `isFlushing`, and a heartbeat saves a token past events that
     * the other one has not planned yet. One queued flush is enough: it takes everything that is in the batch when it starts.
     */
    private flushTaskBatch(): Promise<void> {
        this.queuedFlush ??= this.runningFlush.then(() => {
            this.queuedFlush = null;
            this.runningFlush = this.flushTaskBatchInner().catch((error) => this.onError(error as Error));
            return this.runningFlush;
        });
        return this.queuedFlush;
    }

    private async flushTaskBatchInner(): Promise<void> {
        if (this.batchFlushTimer) {
            clearTimeout(this.batchFlushTimer);
            this.batchFlushTimer = null;
        }

        if (this.taskBatch.size === 0 || this.isAbandoned) {
            return;
        }

        const run = this.currentRun;
        const events = Array.from(this.taskBatch.values());
        this.taskBatch.clear();

        const progress = this.streamProgress;
        const { lastToken, lastTime } = progress;
        const lastClusterTime = this.lastClusterTime ? new Date(this.lastClusterTime * 1000) : undefined; // Capture time associated with this batch (approx)
        this.isFlushing = true;
        this.flushReplies.noteReply();

        try {
            const { idsByCollection, deletedIdsByTask, tasksOfReplacedCollections } = this.groupEventsByCollection(events);

            await this.processDeletions(deletedIdsByTask);
            if (this.isAbandoned) return;
            const results = await this.executeUpsertOperations(idsByCollection, lastTime);
            if (this.isAbandoned) return;
            // Before the token moves past the batch: from now on, only a scan can plan what is not planned yet.
            await this.reconciler.noteRefusedDocuments(results.flatMap(({ refusedDocuments }) => refusedDocuments));
            await this.reconciler.requireScan(results.flatMap(({ unfinishedTasks }) => unfinishedTasks));
            await this.reconciler.scanAgain(tasksOfReplacedCollections);

            if (lastToken && !progress.flushFailed && !this.isAbandoned) {
                await this.saveResumeToken(lastToken, lastClusterTime);
            }
            // The last flush after a failed one says nothing about the changes that failed.
            if (!progress.flushFailed) this.failedFlushesInARow = 0;
        } catch (error) {
            progress.flushFailed = true;
            // The next leader reads these events again, and a restart would hit the run after this one.
            if (run.stopped) return;
            this.onError(error as Error);
            this.callbacks.onFlushFailure?.();
            // A newer stream already replays these events.
            if (progress === this.streamProgress) {
                this.failedFlushesInARow += 1;
                this.restartAfter(this.failedFlushesInARow);
            }
        } finally {
            this.isFlushing = false;
            this.flushReplies.end();
            this.batchFirstEventTime = null;
        }
    }

    private groupEventsByCollection(events: PlannedEvent[]) {
        const idsByCollection = new Map<string, Set<unknown>>();
        // Map<TaskName, Set<SourceId>>
        const deletedIdsByTask = new Map<string, Set<unknown>>();
        const tasksOfReplacedCollections: string[] = [];

        for (const event of events) {
            if (event.operationType === 'rename') {
                // The new name of a source collection, too, which has no tasks.
                const tasks = this.registry.getAllTasks().filter(({ sourceCollection }) => sourceCollection.collectionName === event.to.coll);
                tasksOfReplacedCollections.push(...tasks.map(({ task }) => task));
                continue;
            }
            if (!event.ns || !event.ns.coll) continue;
            const collectionName = event.ns.coll;

            if (event.operationType === 'delete') {
                const docId = event.documentKey._id;
                const entry = this.registry.getEntry(collectionName);

                if (entry) {
                    for (const taskDef of entry.tasks.values()) {
                        let docIds = deletedIdsByTask.get(taskDef.task);
                        if (!docIds) {
                            docIds = new Set();
                            deletedIdsByTask.set(taskDef.task, docIds);
                        }
                        docIds.add(docId);
                    }
                }
            } else {
                // insert, update, replace
                if (!idsByCollection.has(collectionName)) {
                    idsByCollection.set(collectionName, new Set());
                }
                idsByCollection.get(collectionName)!.add(event.documentKey._id);
            }
        }

        return { idsByCollection, deletedIdsByTask, tasksOfReplacedCollections };
    }

    /** Asked after every reply of the server. The last flush goes on after a stop, but not when nobody waits for it any more. */
    private shouldAbandonFlush = (): boolean => {
        this.flushReplies.noteReply();
        return this.isAbandoned;
    };

    private async processDeletions(deletedIdsByTask: Map<string, Set<unknown>>): Promise<void> {
        if (deletedIdsByTask.size === 0) return;

        const entries = Array.from(deletedIdsByTask.entries());
        const labels = entries.map(([taskName]) => `task=${taskName}`);

        const results = await Promise.allSettled(
            entries.map(async ([taskName, ids]) => {
                const taskDef = this.registry.getTask(taskName);
                if (ids.size === 0 || !taskDef) return;

                // We use deleteOrphanedTasks but limit it to the source IDs we just saw deleted.
                // This reuses the EXACT same logic (including keepFor checks) as the background cleaner.
                await taskDef.repository.deleteOrphanedTasks(
                    taskName,
                    taskDef.sourceCollection,
                    taskDef.filter as Document | undefined,
                    taskDef.cleanupPolicyParsed,
                    this.shouldAbandonFlush,
                    Array.from(ids),
                );
            }),
        );

        this.getValues(results, 'processDeletions', labels);
    }

    private async executeUpsertOperations(idsByCollection: Map<string, Set<unknown>>, eventTime?: Timestamp): Promise<PlanningResult[]> {
        const entries = Array.from(idsByCollection.entries()).filter(([, ids]) => ids.size > 0);
        const labels = entries.map(([collectionName]) => `collection=${collectionName}`);

        const options = { eventTime, shouldStop: this.shouldAbandonFlush };
        const results = await Promise.allSettled(entries.map(([name, ids]) => this.ops.executePlanningPipeline(name, Array.from(ids), options)));

        const planned = this.getValues(results, 'executeUpsertOperations', labels);
        planned.forEach(({ unreadableIds }, index) => this.reconciler.reportUnreadableIds(entries[index][0], unreadableIds));
        return planned;
    }

    /** @throws When any operation was rejected. */
    private getValues<T>(results: PromiseSettledResult<T>[], context: string, labels: string[]): T[] {
        if (results.every((r) => r.status !== 'rejected')) return results.map((r) => (r as PromiseFulfilledResult<T>).value);

        // One error for all of them, because the caller reports it once.
        const failures: string[] = [];
        for (let i = 0; i < results.length; i += 1) {
            const r = results[i];
            if (r.status !== 'rejected') continue;
            const msg = r.reason instanceof Error ? r.reason.message : String(r.reason);
            const label = labels[i] ? ` (${labels[i]})` : '';
            failures.push(`[${failures.length + 1}]${label} ${msg}`);
        }
        throw new Error(`${context}: ${failures.length} of ${results.length} operation(s) failed. Errors: ${failures.join('; ')}`);
    }

    private async isPositionRefused(error: MongoError, run: PlannerRun): Promise<boolean> {
        const { savedPosition, hasWorked } = this.streamProgress;
        if (RESUME_POINT_LOST_CODES.includes(getErrorCode(error))) return hasWorked || savedPosition !== null;

        // Any other error counts only when it comes back.
        if (hasWorked || !savedPosition || this.lastFailureCause !== getCause(error)) return false;
        const isClosed = /changestream is closed/i.test(error.message);
        if (!isClosed && !isRefusedByServer(error)) return false;

        // Compared to a stream without a position, and without the filters: neither a missing privilege nor a wrong filter may cost the position.
        const ask = async (position: Document) => (run.stopped ? undefined : this.askForRefusal(position, isClosed));
        const refusal = await ask(savedPosition);
        if (!refusal) return false;
        return (await ask({})) === null && (await ask(savedPosition)) === refusal;
    }

    /**
     * The server also refuses a token when only the filters changed and no longer select its event. The time of the
     * token is good then. Returns null when the server refuses it too, and undefined when it did not answer.
     */
    private async findTimeOfRefusedToken(): Promise<Timestamp | null | undefined> {
        if (!this.streamProgress.savedPosition?.resumeAfter) return null;
        try {
            const metaDoc = await readMetaDocument(this.globalsCollection, PLANNER_STATE_DOC_ID);
            const time = getTokenTime(metaDoc?.streamState?.resumeToken);
            if (!time || (await this.isPositionOfAnotherHistory(time))) return null;
            const refusal = await this.askForRefusal({ startAtOperationTime: time }, false);
            if (refusal === undefined) return undefined;
            return refusal === null ? time : null;
        } catch {
            return undefined;
        }
    }

    /**
     * Asks with a plain command: the driver reports a stream that the server has ended only as "ChangeStream is closed".
     * Returns null when the server accepts the position, and undefined when it did not answer.
     */
    private async askForRefusal(position: Document, readToEnd: boolean): Promise<number | string | null | undefined> {
        const pipeline = [{ $changeStream: position }, ...(readToEnd ? [{ $match: { operationType: 'none' } }] : [])];
        try {
            const db = this.getWatchedDatabase();
            const { cursor } = await db.command({ aggregate: 1, pipeline, cursor: {} }, ANY_TEXT);
            // The server ends a stream without an error when the database was dropped. No later change can be read from there.
            if (String(cursor.id) === '0') return STREAM_ENDED;
            await db.command({ killCursors: '$cmd.aggregate', cursors: [cursor.id] }).catch(() => undefined);
            return null;
        } catch (error) {
            return getRefusalCode(error) ?? undefined;
        }
    }

    private async handleStreamError(error: MongoError): Promise<void> {
        const run = this.currentRun;
        const startTime = (await this.isPositionRefused(error, run)) && !run.stopped ? await this.findTimeOfRefusedToken() : undefined;
        if (run.stopped) return;

        if (startTime) {
            this.reportInterruption(
                `MongoDB does not accept the saved position of the change stream any more. This is normal after a task was removed or its filter changed. ` +
                    `The change stream goes on from the time of that position, so no change is missed.`,
                { operationTime: startTime },
            );
        } else {
            this.reportInterruption(`Change Stream error: ${error.message}`, { error: error.message });
        }

        if (startTime === undefined) {
            this.reportRepeatedFailure(error);
            // The restart stops a running scan, which does not need the stream: when it never opens, the scan is all that works.
            await waitForInFlight(this.backgroundWork);
            if (!run.stopped) {
                this.restartAfterStreamFailure();
            }
            return;
        }

        const isHistoryLost = RESUME_POINT_LOST_CODES.includes(getErrorCode(error));
        if (!startTime) {
            const reason = isHistoryLost ? 'Oplog history lost (ChangeStreamHistoryLost)' : 'The change stream cannot continue from the saved position';
            this.reportLostPosition(`${reason}. Resetting Resume Token. Original error: ${error.message}`);
        }

        // Before the reset: the last flush saves a token, and a running scan saves its checkpoint.
        await this.stopChangeStream().catch((closeError) => this.onError(closeError as Error));
        this.runInBackground(
            run,
            async () => {
                if (!startTime) await this.forgetLostPosition();
                await this.openStreamAndScan(run, startTime);
            },
            () => this.callbacks.onCannotPlan?.(),
        );
        await this.waitForBackgroundWork();
    }

    private reportLostPosition(reason: string): void {
        if (!this.lostPositions.shouldReport({ message: POSITION_LOST })) return;
        this.onError(new Error(`Critical error: ${reason}`));
    }

    private async forgetLostPosition(): Promise<void> {
        // In one update: when an older version takes over right after it, only the missing marks make it scan.
        const $unset = { 'streamState.resumeToken': '', 'streamState.startOperationTime': '', reconciliation: '', reconciliationState: '' };
        await this.updateState({ $unset }, surviveFailover(this.globalsCollection));
    }

    /** Once per collection, see migrateLegacyScheduledFields(). A failure is reported and does not stop the planner. */
    private async migrateLegacyTaskRecords(run: PlannerRun): Promise<void> {
        try {
            const metaDoc = await readMetaDocument(this.globalsCollection, PLANNER_STATE_DOC_ID);
            const alreadyMigrated = new Set(metaDoc?.legacyMigratedCollections ?? []);

            const pending = this.registry.getAllEntries().filter((entry) => !alreadyMigrated.has(entry.tasksCollection.collectionName));

            let migrated = 0;
            for (const entry of pending) {
                if (this.isStopped(run)) return;
                migrated += await entry.repository.migrateLegacyScheduledFields();
                // Without the mark the next leader migrates the collection again, which changes nothing.
                if (this.isStopped(run)) return;
                await this.updateState({ $addToSet: { legacyMigratedCollections: entry.tasksCollection.collectionName } });
            }

            if (migrated > 0) {
                this.onInfo({
                    message: `Migrated ${migrated} legacy reactive task record(s) from 'scheduledAt' to 'nextRunAt'.`,
                    code: CODE_REACTIVE_TASK_LEGACY_MIGRATION,
                    migrated,
                });
            }
        } catch (error) {
            if (!(run.stopped && isClientClosedError(error))) {
                this.onError(error as Error);
            }
        }
    }

    /** Every task is moved in its own update: paths of names like `a.b` and `a.b.c` would conflict in one. */
    private async loadMetaDocumentWithEscapedKeys(run: PlannerRun): Promise<PlannerState | null> {
        const load = () => readMetaDocument(this.globalsCollection, PLANNER_STATE_DOC_ID);
        const metaDoc = await load();
        const migrations = this.registry.getAllTasks().flatMap(({ task }) => buildUnescapedStateMigration(metaDoc, task) ?? []);
        for (const migration of migrations) {
            if (this.isStopped(run)) return null;
            await this.updateState(migration);
        }
        return migrations.length > 0 && !this.isStopped(run) ? load() : metaDoc;
    }

    /** Before the first read, so that everything that the previous leader has written until now is seen, and nothing can follow. */
    private async claimState({ leader }: PlannerRun): Promise<void> {
        await this.globalsCollection.updateOne({ _id: PLANNER_STATE_DOC_ID }, { $set: { leader } }, { upsert: true });
    }

    /** For every write of the state. One that reaches the server late must not change what the next leader has stored. */
    private async updateState(update: Document, options: UpdateOptions = {}): Promise<void> {
        const run = this.currentRun;
        const claim = { 'leader.instanceId': run.leader.instanceId, 'leader.runId': run.leader.runId };
        const { matchedCount } = await this.globalsCollection.updateOne({ _id: PLANNER_STATE_DOC_ID, ...claim }, update, options);
        // An app can pass its own globalsCollection, and one with promoteValues: false gives the count as an object.
        if (Number(matchedCount) === 0 && !run.stopped) this.callbacks.onRequestRestart?.();
    }

    private async checkEvolutionStrategies(run: PlannerRun): Promise<void> {
        if (this.isStopped(run)) return;
        const metaDoc = await this.loadMetaDocumentWithEscapedKeys(run);
        if (this.isStopped(run)) return;
        const storedTasks = metaDoc?.tasks || {};
        const update: Document = {};
        const tasksToReconcile: string[] = [];
        const sharedTasks = await loadSharedTasks(this.globalsCollection);

        const allTasks = this.registry.getAllTasks();
        this.probeAnswers.clear();
        this.probesEndAt = getRealTime() + MAX_ALL_PROBES_MS;

        for (const taskDef of allTasks) {
            if (this.isStopped(run)) return;
            const taskName = taskDef.task;
            const defaultEvolution: EvolutionConfig = {
                handlerVersion: 1,
                onHandlerVersionChange: 'none',
                reconcileOnTriggerChange: true,
            };
            const evolution = { ...defaultEvolution, ...(taskDef.evolution || {}) };

            const storedState = storedTasks[toMetaKey(taskName)];

            const sharedTask = sharedTasks.get(toMetaKey(taskName));
            const configOf2x = getConfigOf2x(sharedTask?.triggerConfig);
            await this.checkTriggerEvolution(taskName, taskDef, evolution, storedState, configOf2x, update, tasksToReconcile);
            if (this.isStopped(run)) return;

            if (!(await this.checkHandlerVersion(run, taskDef, storedState, sharedTask, update))) return;
        }

        // This leader does not plan the tasks it does not have. The next leader that has them misses the config and scans their documents.
        const plannedKeys = new Set(allTasks.map(({ task }) => toMetaKey(task)));
        for (const [key, state] of Object.entries(storedTasks)) {
            if (plannedKeys.has(key) || !state?.triggerConfig) continue;
            update.$unset = { ...update.$unset, [`tasks.${key}.triggerConfig`]: '' };
        }

        if (this.isStopped(run)) return;
        // Before the config is stored: after a crash in between, the next start still sees the change.
        if (tasksToReconcile.length > 0) {
            await this.reconciler.markAsUnreconciled(tasksToReconcile);
        }

        if (this.isStopped(run)) return;
        if (Object.keys(update).length > 0) {
            debug(`[DEBUG] Updating meta doc with: %O`, update);
            // A failover must not undo a reset that the leader takes for done.
            await this.updateState(update, surviveFailover(this.globalsCollection));
        } else {
            debug(`[DEBUG] No updates needed for meta doc.`);
        }

        if (run.stopped) return;
        const isLeader = await shareTasks(this.globalsCollection, run.leader, allTasks, sharedTasks);
        if (!isLeader && !run.stopped) this.callbacks.onRequestRestart?.();
    }

    private async checkTriggerEvolution(
        taskName: string,
        taskDef: ReactiveTaskInternal<Document>,
        evolution: EvolutionConfig,
        storedState: NonNullable<PlannerState['tasks']>[string] | undefined,
        configOf2x: StoredTriggerConfig | null | undefined,
        update: Document,
        tasksToReconcile: string[],
    ): Promise<void> {
        const key = toMetaKey(taskName);
        const path = `tasks.${key}`;
        const { collectionName } = taskDef.sourceCollection;
        const isOtherCollection = storedState?.collection !== collectionName;
        // Versions before 3.0 do not store the name.
        const hasMoved = isOtherCollection && !!storedState?.collection;
        if (isOtherCollection) update.$set = { ...update.$set, [`${path}.collection`]: collectionName };
        if (hasMoved) update.$unset = { ...update.$unset, [`reconciliationState.${key}`]: '' };

        const currentConfig = taskDef.storedConfig;
        const storedConfig = hasMoved ? undefined : storedState?.triggerConfig;
        const isSame = (config: StoredTriggerConfig | null | undefined): boolean =>
            config?.filter === currentConfig.filter && config.watchProjection === currentConfig.watchProjection;
        const needsScan = async (previous: StoredTriggerConfig | null | undefined): Promise<boolean> =>
            !previous ||
            previous.watchProjection !== currentConfig.watchProjection ||
            !!storedState?.hasRefusedDocuments ||
            !!storedState?.hasSkippedScan ||
            (await this.selectsUnplannedDocuments(taskDef, previous));

        const hasChanged = !isSame(storedConfig);
        // Workers of 2.x finish the tasks that only this version selects, and its cleanup removes them, while a leader of 2.x is at work.
        const hasLed2x = configOf2x !== undefined && !isSame(configOf2x);
        if (!hasChanged && !hasLed2x) return;

        // Only a leader without the task removes its config. It has also moved the position past the changes of its time.
        const hasMissedChanges = storedState !== undefined && storedState.triggerConfig === undefined;
        const mayScan = evolution.reconcileOnTriggerChange !== false || hasMissedChanges;
        const shouldReconcile = mayScan && ((hasChanged && (await needsScan(storedConfig))) || (hasLed2x && (await needsScan(configOf2x))));
        const msg = !storedConfig ? `Initial trigger config captured for [${taskName}].` : `Trigger config changed for [${taskName}].`;

        if (shouldReconcile) {
            debug(`${msg} Queueing reconciliation.`);
            tasksToReconcile.push(taskName);
        } else {
            debug(`[mongodash] ${msg} No reconciliation.`);
        }
        if (!hasChanged) return;

        update.$set = { ...update.$set, [`${path}.triggerConfig`]: currentConfig };
        update.$unset = { ...update.$unset, [`${path}.hasRefusedDocuments`]: '' };
        if (mayScan) {
            update.$unset[`${path}.hasSkippedScan`] = '';
        } else {
            update.$set[`${path}.hasSkippedScan`] = true;
        }
    }

    /** What the previous filter selects too was planned at its last change, unless it has started to match without a change. */
    private async selectsUnplannedDocuments(
        { sourceCollection, filter, storedConfig }: ReactiveTaskInternal<Document>,
        previousConfig: StoredTriggerConfig,
    ): Promise<boolean> {
        const previousFilter = readStoredFilter(previousConfig);
        if (dependsOnTime(filter as Document | undefined) || dependsOnTime(previousFilter)) return true;

        const key = [sourceCollection.collectionName, storedConfig.filter, previousConfig.filter].join('\n');
        const ask = async (maxTimeMS: number): Promise<boolean> => {
            if (maxTimeMS <= 0) return true;
            const pipeline = [...selectAll(filter).flat(), BARRIER, { $match: { $nor: [previousFilter] } }, { $limit: 1 }, { $project: { _id: 1 } }];
            return (await sourceCollection.aggregate(pipeline, { collation: FILTER_COLLATION, maxTimeMS }).toArray()).length > 0;
        };
        // The time can be over, and the previous filter can fail on some documents. The scan does not need it.
        const answer = this.probeAnswers.get(key) ?? (await ask(Math.min(MAX_PROBE_MS, Math.round(this.probesEndAt - getRealTime()))).catch(() => true));
        this.probeAnswers.set(key, answer);
        return answer;
    }

    /** Lets a new handler run finished tasks again. Returns false when this planner does not lead any more. */
    private async checkHandlerVersion(
        run: PlannerRun,
        taskDef: ReactiveTaskInternal<Document>,
        storedState: { handlerVersion?: number; resetVersion?: number } | undefined,
        sharedTask: SharedTask | undefined,
        update: Document,
    ): Promise<boolean> {
        const { task, evolution, repository } = taskDef;
        const path = `tasks.${toMetaKey(task)}`;
        const policy = evolution?.onHandlerVersionChange || 'none';
        const version = getHandlerVersion(taskDef);
        const doneVersion = Math.max(storedState?.handlerVersion ?? (storedState ? 0 : 1), sharedTask?.handlerVersion ?? 0);
        // Never a lower one: going back to an older handler and forth again is not an upgrade.
        const reached: Document = { [`${path}.handlerVersion`]: Math.max(version, doneVersion) };

        const isUpgrade = version > doneVersion;
        // Under a leader with an older handler, or of 2.x, old handlers run the reset tasks too.
        const isRepair = !isUpgrade && storedState?.resetVersion === version && getVersionOfLeader(sharedTask?.triggerConfig) < version;
        if (policy !== 'none' && (isUpgrade || isRepair)) {
            debug(`Handler upgraded for [${task}] (v${doneVersion} -> v${version}). Policy: ${policy}`);
            if (!(await shareNeededVersion(this.globalsCollection, run.leader, taskDef))) {
                if (!run.stopped) this.callbacks.onRequestRestart?.();
                return false;
            }
            const reset = { task, mode: policy === 'reprocess_all' ? 'all' : 'failed', version, isRepair } as const;
            let lastId: ReactiveTaskRecord['_id'] | null = null;
            do {
                if (this.isStopped(run)) return false;
                lastId = await repository.resetTasksForUpgrade(reset, lastId);
            } while (lastId !== null);
            if (this.isStopped(run)) return false;
            reached[`${path}.resetVersion`] = version;
            // At once, so that an interrupted reset of the next task does not repeat this one.
            if (storedState) await this.updateState({ $set: reached });
        }
        update.$set = { ...update.$set, ...reached };
        return true;
    }
}
