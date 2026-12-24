import * as _debug from 'debug';
import { Document, UpdateOptions } from 'mongodb';
import { inspect } from 'util';
import { getRealTime } from '../getRealTime';
import { GlobalsCollection } from '../globalsCollection';
import { EJSON } from '../mongoCompatibility';
import { defaultOnError, OnError } from '../OnError';
import { OnInfo } from '../OnInfo';
import { processIdsInBatches } from '../processInBatches';
import { isLockAlreadyAcquiredError, withLock } from '../withLock';
import { toMetaKey } from './metaDocumentKeys';
import { FILTER_COLLATION, getPlainConditions, selectAll } from './queryFilter';
import { groupByFilter, ReactiveTaskOps, RefusedDocument, TaskFailure } from './ReactiveTaskOps';
import { ReactiveTaskRegistry, TaskMapEntry } from './ReactiveTaskRegistry';
import {
    CODE_REACTIVE_TASK_CLEANUP,
    CODE_REACTIVE_TASK_CLEANUP_SCHEDULED,
    CODE_REACTIVE_TASK_PLANNER_RECONCILIATION_FINISHED,
    CODE_REACTIVE_TASK_PLANNER_RECONCILIATION_STARTED,
    isClientClosedError,
    PLANNER_STATE_DOC_ID,
    PlannerState,
    REACTIVE_TASK_META_DOC_ID,
    ReactiveTaskInternal,
} from './ReactiveTaskTypes';
import { readMetaDocument } from './readMetaDocument';
import { RepeatedFailures } from './RepeatedFailures';
import { getServerReason, isRefusedByServer } from './serverErrors';
import { surviveFailover } from './surviveFailover';
import { canBeUnreadable } from './unreadableIds';

const debug = _debug('mongodash:reactiveTasks:reconciler');

/** A task that MongoDB refuses for many documents needs one scan after another. They must not take all the time of the database. */
const REST_PER_SCAN_TIME = 10;
const MAX_REST_MS = 10 * 60 * 1000;

interface MissingScan {
    entry: TaskMapEntry;
    /** They have the same filter. */
    tasks: ReactiveTaskInternal<Document>[];
    /** Takes any time to plan every document that can be planned. */
    isPatient: boolean;
}

/** Every task needs its own queries for its part of a page, so small parts would make the cleanup slow. */
const CLEANUP_PAGE_SIZE_PER_TASK = 1000;
const MAX_CLEANUP_PAGE_SIZE = 20_000;
const CLEANUP_ROUND_MS = 3000;
const CLEANUP_RETRY_MS = 5 * 60 * 1000;
const CLEANUP_DOCS_URL = 'https://vaclavobornik.github.io/mongodash/reactive-tasks/policy-cleanup';

/**
 * Responsible for reconciling reactive tasks when the Change Stream history is lost or on startup.
 *
 * Responsibilities:
 * - Scans source collections to identify tasks that should exist.
 * - Uses `ReactiveTaskOps` to generate and execute task operations.
 * - Tracks reconciliation status in the meta document.
 */
export class ReactiveTaskReconciler {
    constructor(
        private instanceId: string,
        private globalsCollection: GlobalsCollection,
        private registry: ReactiveTaskRegistry,
        private ops: ReactiveTaskOps,
        private onInfo: OnInfo,
        private internalOptions: { batchSize: number; batchIntervalMs: number; minBatchIntervalMs: number; getNextCleanupDate: (date?: Date) => Date },
        private updateState: (update: Document, options?: UpdateOptions) => Promise<void>,
        private onError: OnError = defaultOnError,
    ) {}

    /** A date, so that a cron expression means the same hour every day. */
    private nextCleanupTime: number | null = null;
    private cleanupRestsUntil = 0;
    private scanFailures = new RepeatedFailures();
    private taskFailures = new Map<string, RepeatedFailures>();
    private unreadableIds = new RepeatedFailures();
    /** Null when no scan is missing. */
    private nextScanAt: number | null = null;
    /** Tasks that MongoDB refuses for many documents, with the end of the rest after their last scan. */
    private failingTasks = new Map<string, number>();
    /** Tasks marked as unreconciled after their last scan had begun. */
    private tasksToScanAgain = new Set<string>();
    private savingProgress: Promise<unknown> = Promise.resolve();

    public get isScanDue(): boolean {
        return this.nextScanAt !== null && getRealTime() >= this.nextScanAt;
    }

    private planScan(at = 0): void {
        this.nextScanAt = Math.min(this.nextScanAt ?? Infinity, at);
    }

    /** Returns false when a scan is missing. Its checkpoint stays, so the next call goes on from there. */
    public async reconcile(shouldStop: () => boolean): Promise<boolean> {
        this.nextScanAt = null;
        try {
            await this.scanUnreconciledTasks(shouldStop);
        } catch (error) {
            this.planScan();
            throw error;
        }
        return this.nextScanAt === null;
    }

    private async scanUnreconciledTasks(shouldStop: () => boolean): Promise<void> {
        debug(`[Scheduler ${this.instanceId}] Reconciliation started.`);
        this.onInfo({
            message: `Reconciliation started.`,
            code: CODE_REACTIVE_TASK_PLANNER_RECONCILIATION_STARTED,
            taskCount: this.registry.getAllTasks().length,
        });

        const metaDoc = await readMetaDocument(this.globalsCollection, PLANNER_STATE_DOC_ID);
        debug(`[Scheduler ${this.instanceId}] Meta doc loaded:`, metaDoc);

        for (const { entry, tasks, isPatient } of this.getMissingScans(metaDoc)) {
            const startedAt = getRealTime();
            try {
                if (!shouldStop()) {
                    await this.scan(entry, tasks, metaDoc, isPatient, shouldStop);
                }
            } catch (error) {
                debug(`[Scheduler ${this.instanceId}] Error reconciling collection: ${entry.sourceCollection.collectionName}`, error);
                this.planScan();
                // Without a report, nobody would notice the missing tasks. Only the closed client after a stop is normal.
                if (!(shouldStop() && isClientClosedError(error)) && this.scanFailures.shouldReport(error as Error)) {
                    this.onError(error as Error);
                }
            }
            if (shouldStop()) {
                debug(`[Scheduler ${this.instanceId}] Reconciliation stopped.`);
                this.planScan();
                return;
            }
            if (isPatient) {
                const rest = Math.min(REST_PER_SCAN_TIME * (getRealTime() - startedAt), MAX_REST_MS);
                tasks.forEach(({ task }) => this.failingTasks.set(task, getRealTime() + rest));
            }
        }

        if (this.nextScanAt !== null) return;
        this.scanFailures.reset();
        debug(`[Scheduler ${this.instanceId}] Reconciliation complete.`);

        try {
            await this.updateState({ $set: { lastReconciledAt: new Date() } });
        } catch (e) {
            // Ignore error, metrics are best-effort
            debug(`[Scheduler ${this.instanceId}] Failed to update reconciliation timestamp`, e);
        }

        this.onInfo({
            message: `Reconciliation complete.`,
            code: CODE_REACTIVE_TASK_PLANNER_RECONCILIATION_FINISHED,
        });
    }

    /** Those of failing tasks can take long, so they go last, and they hold back no other task with the same filter. */
    private getMissingScans(metaDoc: PlannerState | null): MissingScan[] {
        const now = getRealTime();
        const scans: MissingScan[] = [];
        for (const entry of this.registry.getAllEntries()) {
            const missing = Array.from(entry.tasks.values()).filter(({ task }) => metaDoc?.reconciliation?.[toMetaKey(task)] !== true);
            const restUntil = ({ task }: ReactiveTaskInternal<Document>) => this.failingTasks.get(task) ?? 0;
            const isFailing = ({ task }: ReactiveTaskInternal<Document>) => this.failingTasks.has(task);
            missing.filter((task) => restUntil(task) > now).forEach((task) => this.planScan(restUntil(task)));

            // MongoDB 7 can crash on a query that joins the filters of several tasks, so each filter has its own scan.
            const healthyGroups = groupByFilter(missing.filter((task) => !isFailing(task)));
            const failingGroups = groupByFilter(missing.filter((task) => isFailing(task) && restUntil(task) <= now));
            scans.push(
                ...healthyGroups.map((tasks) => ({ entry, tasks, isPatient: false })),
                ...failingGroups.map((tasks) => ({ entry, tasks, isPatient: true })),
            );
        }
        return scans.sort((a, b) => Number(a.isPatient) - Number(b.isPatient));
    }

    /** Plans every document for tasks with the same filter. */
    private async scan(
        entry: TaskMapEntry,
        tasks: ReactiveTaskInternal<Document>[],
        metaDoc: PlannerState | null,
        isPatient: boolean,
        shouldStop: () => boolean,
    ): Promise<void> {
        const { sourceCollection } = entry;
        const { filter } = tasks[0];
        const remaining = new Map(tasks.map((task) => [task.task, task]));
        const tasksWithRefusedDocuments = new Set<string>();
        let checkpoint = this.getCheckpoint(tasks, metaDoc);
        tasks.forEach(({ task }) => this.tasksToScanAgain.delete(task));
        debug(`[Scheduler ${this.instanceId}] Scanning ${sourceCollection.collectionName} for ${Array.from(remaining.keys())}, checkpoint:`, checkpoint);

        const isOver = () => shouldStop() || remaining.size === 0;
        const planBatch = async (ids: unknown[]): Promise<void> => {
            if (isOver()) return;
            const allowedTaskNames = new Set(remaining.keys());
            const options = { allowedTaskNames, isScan: true, isPatient, shouldStop };
            const result = await this.ops.executePlanningPipeline(sourceCollection.collectionName, ids, options);
            if (shouldStop()) return;
            this.reportUnreadableIds(sourceCollection.collectionName, result.unreadableIds);
            await this.noteRefusedDocuments(result.refusedDocuments);
            result.refusedDocuments.forEach(({ task }) => tasksWithRefusedDocuments.add(task));
            this.noteUnfinishedTasks(result.unfinishedTasks);
            result.unfinishedTasks.forEach(({ task }) => remaining.delete(task));
            if (isOver()) return;

            // A replaced character sorts in another place, so the next scan could leave out the documents between them.
            const lastId = ids.filter((id) => !canBeUnreadable(id)).pop();
            if (lastId === undefined) return;
            checkpoint = { lastId };
            await this.saveProgress(remaining.keys(), (key) => ({
                $set: { [`reconciliationState.${key}.lastId`]: lastId, [`reconciliationState.${key}.updatedAt`]: new Date() },
            }));
        };
        const planSelected = (stages: Document[]) =>
            processIdsInBatches(
                sourceCollection,
                [
                    // Only $expr compares ids of different types in the order of the sort. It uses the index, too.
                    ...(checkpoint ? [{ $match: { $expr: { $gt: ['$_id', { $literal: checkpoint.lastId }] } } }] : []),
                    ...stages,
                ],
                '_id',
                planBatch,
                { batchSize: this.internalOptions.batchSize, shouldStop: isOver, collation: FILTER_COLLATION },
            );

        const [indexed, rest] = selectAll(filter);
        const sort = { $sort: { _id: 1 } }; // Ensure stable sort for checkpointing
        const plainConditions = [{ $match: getPlainConditions(filter) }, sort];
        const allDocuments = [sort];
        const scanWith = async (stages: Document[]): Promise<void> => {
            const start = checkpoint;
            try {
                await planSelected(stages);
            } catch (error) {
                // Planning evaluates the whole filter too, so the scan can read more documents than the filter selects:
                // an expression that fails would end every cursor, and without an index the first reply can take longer than the client waits.
                const isRefused = isRefusedByServer(error);
                const next = isRefused ? plainConditions : allDocuments;
                const hasFailedAtOnce = checkpoint === start && !shouldStop();
                if (stages === next || stages === allDocuments || !(isRefused || hasFailedAtOnce)) throw error;
                await scanWith(next);
            }
        };
        await scanWith([...indexed, sort, ...rest]);

        if (isOver()) return;
        await this.saveProgress(remaining.keys(), (key) => ({
            $set: { [`reconciliation.${key}`]: true },
            $unset: { [`reconciliationState.${key}`]: '' },
        }));
        for (const task of remaining.keys()) {
            if (!tasksWithRefusedDocuments.has(task)) {
                this.taskFailures.delete(task);
            }
        }
    }

    /** The place that all the tasks have reached. */
    private getCheckpoint(tasks: ReactiveTaskInternal<Document>[], metaDoc: PlannerState | null): { lastId: unknown } | undefined {
        // The checkpoint of such a task was removed, possibly after the state was loaded.
        if (tasks.some(({ task }) => this.tasksToScanAgain.has(task))) return undefined;
        const checkpoints = tasks.map(({ task }) => metaDoc?.reconciliationState?.[toMetaKey(task)]);
        const places = new Set(checkpoints.map((checkpoint) => checkpoint && EJSON.stringify([checkpoint.lastId], { relaxed: false })));
        return places.size === 1 ? checkpoints[0] : undefined;
    }

    /** Not for a task that needs another scan: this one may have passed the missing document already. */
    private async saveProgress(taskNames: Iterable<string>, createUpdate: (taskKey: string) => Document): Promise<void> {
        const update: Document = {};
        for (const task of taskNames) {
            if (this.tasksToScanAgain.has(task)) continue;
            for (const [operator, fields] of Object.entries(createUpdate(toMetaKey(task)))) {
                update[operator] = { ...update[operator], ...fields };
            }
        }
        if (Object.keys(update).length === 0) return;
        const saving = this.updateState(update);
        this.savingProgress = saving.catch(() => undefined);
        await saving;
    }

    /** After this, the change stream may go on: a scan plans the documents of these tasks, also with another leader. */
    public async scanAgain(taskNames: string[]): Promise<void> {
        if (taskNames.length === 0) return;
        await this.markAsUnreconciled(taskNames, surviveFailover(this.globalsCollection));
        this.planScan();
    }

    /** As {@link scanAgain}, for tasks that MongoDB refuses for many documents. */
    public async requireScan(failures: TaskFailure[]): Promise<void> {
        if (failures.length === 0) return;
        const taskNames = failures.map(({ task }) => task);
        await this.markAsUnreconciled(taskNames, surviveFailover(this.globalsCollection));
        this.noteUnfinishedTasks(failures);
    }

    private noteUnfinishedTasks(failures: TaskFailure[]): void {
        for (const { task } of failures) {
            const restUntil = this.failingTasks.get(task) ?? 0;
            this.failingTasks.set(task, restUntil);
            this.planScan(restUntil);
        }
        this.reportTaskFailures(failures, 'refuses many documents', `Some of their documents wait for a later scan.`);
    }

    /** The change that repairs such a document plans it. A new config of the task needs a scan to find it, whatever the previous filter was. */
    public async noteRefusedDocuments(refused: RefusedDocument[]): Promise<void> {
        if (refused.length === 0) return;
        const $set = Object.fromEntries(refused.map(({ task }) => [`tasks.${toMetaKey(task)}.hasRefusedDocuments`, true]));
        await this.updateState({ $set }, surviveFailover(this.globalsCollection));
        this.reportTaskFailures(refused, 'refuses some documents', `Such a document waits until it changes.`);
    }

    /** Names every one of them, because no later scan reads them again. */
    public reportUnreadableIds(collectionName: string, ids: unknown[]): void {
        const names = ids.map((id) => inspect(id, { breakLength: Infinity }));
        const newNames = names.filter((name) => this.unreadableIds.shouldReport({ code: `${collectionName}: ${name}`, message: '' }));
        if (newNames.length === 0) return;
        this.onError(
            new Error(
                `No reactive task can handle these documents of the collection '${collectionName}': ${newNames.join(', ')}. ` +
                    `The text in their _id is not valid UTF-8, so the driver cannot ask for them. All documents with a valid _id go on.`,
            ),
        );
    }

    public async markAsUnreconciled(taskNames: string[], options?: UpdateOptions): Promise<void> {
        if (taskNames.length === 0) return;
        const $unset: Document = {};
        for (const task of taskNames) {
            this.tasksToScanAgain.add(task);
            $unset[`reconciliation.${toMetaKey(task)}`] = '';
            $unset[`reconciliationState.${toMetaKey(task)}`] = '';
        }
        // A running scan must not write its progress after this.
        await this.savingProgress;
        await this.updateState({ $unset }, options);
    }

    /** Each cause once per task, and again every hour until a scan of the task meets no such document. */
    private reportTaskFailures(failures: (TaskFailure & { docId?: unknown })[], problem: string, consequence: string): void {
        const newFailures = failures.filter(({ task, error }) => {
            const taskFailures = this.taskFailures.get(task) ?? new RepeatedFailures();
            this.taskFailures.set(task, taskFailures);
            return taskFailures.shouldReport(error);
        });
        if (newFailures.length === 0) return;
        const describe = (failure: TaskFailure & { docId?: unknown }) =>
            ('docId' in failure ? `document ${inspect(failure.docId, { breakLength: Infinity })}: ` : '') + getServerReason(failure.error);
        const list = newFailures.map((failure) => `'${failure.task}' (${describe(failure)})`).join(', ');
        const message =
            `MongoDB ${problem} for these reactive tasks: ${list}. Usually an expression in the filter or in the watchProjection fails on them. ` +
            `${consequence} All the other documents and tasks go on.`;
        this.onError(Object.assign(new Error(message), { cause: newFailures[0].error }));
    }

    /** @param abandoned Gives the lock of the cleanup back also when the cleanup itself hangs. */
    public async performPeriodicCleanup(shouldStop: () => boolean, abandoned: Promise<void> = new Promise(() => {})): Promise<void> {
        // Fast path: check in-memory cache first to avoid database query
        if (getRealTime() < this.cleanupRestsUntil || (this.nextCleanupTime !== null && Date.now() < this.nextCleanupTime)) {
            return;
        }
        if (!(await this.loadDueCleanup(shouldStop)) || shouldStop()) {
            return;
        }

        const cleanUp = async (): Promise<void> => {
            // Double-check after acquiring lock
            const due = await this.loadDueCleanup(shouldStop);
            if (due && !shouldStop()) {
                await this.runCleanupRound(due.progress, shouldStop);
            }
        };
        // Acquire lock to prevent parallel runs during deployment transitions
        const lockKey = `${REACTIVE_TASK_META_DOC_ID}:cleanup`;
        try {
            await withLock(lockKey, () => Promise.race([cleanUp(), abandoned]), { maxWaitForLock: 1000, expireIn: 5 * 60 * 1000 });
        } catch (error) {
            if (isLockAlreadyAcquiredError(error)) {
                debug(`[Scheduler ${this.instanceId}] Cleanup skipped - lock already acquired`);
                return;
            }
            if (shouldStop() && isClientClosedError(error)) {
                return;
            }
            this.cleanupRestsUntil = getRealTime() + CLEANUP_RETRY_MS;
            this.onError(error as Error);
        }
    }

    private async loadDueCleanup(shouldStop: () => boolean): Promise<{ progress?: PlannerState['cleanupProgress'] } | null> {
        if (shouldStop()) return null;
        const metaDoc = await readMetaDocument(this.globalsCollection, PLANNER_STATE_DOC_ID);
        if (shouldStop()) return null;
        if (metaDoc?.cleanupProgress) {
            return { progress: metaDoc.cleanupProgress };
        }
        const countedFrom = metaDoc?.lastCleanupAt ?? metaDoc?.cleanupPlannedAt ?? (await this.planFirstCleanup());
        const nextRun = this.internalOptions.getNextCleanupDate(new Date(countedFrom)).getTime();
        if (Date.now() < nextRun) {
            this.nextCleanupTime = nextRun;
            return null;
        }
        return {};
    }

    /** The user has one interval to decide what may be deleted. The date is stored, so that restarts do not move the cleanup. */
    private async planFirstCleanup(): Promise<Date> {
        const cleanupPlannedAt = new Date();
        await this.updateState({ $set: { cleanupPlannedAt } });
        const nextRunDate = this.internalOptions.getNextCleanupDate(cleanupPlannedAt);
        this.onInfo({
            message:
                `The first cleanup of reactive task records runs at ${nextRunDate.toISOString()}. ` +
                `From then on, old records are deleted as the cleanupPolicy of their task says. See ${CLEANUP_DOCS_URL}.`,
            code: CODE_REACTIVE_TASK_CLEANUP_SCHEDULED,
            nextRunDate,
        });
        return cleanupPlannedAt;
    }

    /** Works for a limited time, so that a missing scan does not have to wait for the whole cleanup. */
    private async runCleanupRound(progress: PlannerState['cleanupProgress'], shouldStop: () => boolean): Promise<void> {
        debug(`[Scheduler ${this.instanceId}] Cleanup of orphaned tasks: starting a round.`, progress);
        const deadline = getRealTime() + CLEANUP_ROUND_MS;
        const nameOf = ({ tasksCollection }: TaskMapEntry): string => tasksCollection.collectionName;
        // The next leader may register its tasks in another order, and would leave out the collections before the stored one.
        const entries = this.registry.getAllEntries().sort((a, b) => (nameOf(a) < nameOf(b) ? -1 : 1));
        const resumedIndex = entries.findIndex((entry) => nameOf(entry) === progress?.tasksCollection);
        let index = Math.max(resumedIndex, 0);
        let lastId = resumedIndex === -1 ? null : progress!.lastId;
        const deletedCounts = new Map<string, number>();

        try {
            while (index < entries.length) {
                const { repository, tasks } = entries[index];
                const pageSize = Math.min(CLEANUP_PAGE_SIZE_PER_TASK * tasks.size, MAX_CLEANUP_PAGE_SIZE);
                const step = await repository.cleanUpNextRecords([...tasks.values()], lastId, pageSize, shouldStop);
                step.deletedByTask.forEach((count, task) => deletedCounts.set(task, (deletedCounts.get(task) ?? 0) + count));
                if (shouldStop()) return;
                lastId = step.lastId;
                if (lastId === null) {
                    index++;
                }
                if (index < entries.length && getRealTime() >= deadline) {
                    const cleanupProgress: PlannerState['cleanupProgress'] = { tasksCollection: nameOf(entries[index]), lastId };
                    await this.updateState({ $set: { cleanupProgress } });
                    return;
                }
            }

            const lastCleanupAt = new Date();
            await this.updateState({ $set: { lastCleanupAt }, $unset: { cleanupProgress: '' } });
            this.nextCleanupTime = this.internalOptions.getNextCleanupDate(lastCleanupAt).getTime();
        } finally {
            deletedCounts.forEach((count, task) =>
                this.onInfo({ message: `Cleaned up ${count} orphaned tasks for '${task}'`, code: CODE_REACTIVE_TASK_CLEANUP, meta: { count } }),
            );
        }
    }
}
