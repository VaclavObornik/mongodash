import * as _debug from 'debug';
import { Document } from 'mongodb';
import { GlobalsCollection } from '../globalsCollection';
import { EJSON } from '../mongoCompatibility';
import { defaultOnError, OnError } from '../OnError';
import { OnInfo } from '../OnInfo';
import { processInBatches } from '../processInBatches';
import { withLock } from '../withLock';
import { toMetaKey } from './metaDocumentKeys';
import { FILTER_COLLATION, toMatchStages } from './queryFilter';
import { groupByFilter, ReactiveTaskOps, TaskFailure } from './ReactiveTaskOps';
import { ReactiveTaskRegistry, TaskMapEntry } from './ReactiveTaskRegistry';
import {
    CODE_REACTIVE_TASK_PLANNER_RECONCILIATION_FINISHED,
    CODE_REACTIVE_TASK_PLANNER_RECONCILIATION_STARTED,
    isClientClosedError,
    MetaDocument,
    PLANNER_STATE_DOC_ID,
    REACTIVE_TASK_META_DOC_ID,
    ReactiveTaskInternal,
} from './ReactiveTaskTypes';
import { readMetaDocument } from './readMetaDocument';
import { RepeatedFailures } from './RepeatedFailures';
import { getServerReason, isRefusedByServer } from './serverErrors';

const debug = _debug('mongodash:reactiveTasks:reconciler');

/** A refused scan can read a large collection in vain, so it rests this many times longer than it took. */
const REST_AFTER_REFUSED_SCAN = 10;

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
        private updateState: (update: Document) => Promise<void>,
        private onError: OnError = defaultOnError,
    ) {}

    private nextCleanupTime: number | null = null;
    private scanFailures = new RepeatedFailures();
    private taskFailures = new Map<string, RepeatedFailures>();
    private isScanMissing = false;
    private restUntil = 0;
    /** Tasks marked as unreconciled after their last scan had begun. */
    private tasksToScanAgain = new Set<string>();
    private savingProgress: Promise<unknown> = Promise.resolve();

    public get isScanDue(): boolean {
        return this.isScanMissing && Date.now() >= this.restUntil;
    }

    /** Returns false when a scan is missing. Its checkpoint stays, so the next call goes on from there. */
    public async reconcile(shouldStop: () => boolean): Promise<boolean> {
        this.isScanMissing = false;
        let isComplete = false;
        try {
            isComplete = await this.scanUnreconciledTasks(shouldStop);
        } finally {
            if (!isComplete) {
                this.isScanMissing = true;
            }
        }
        return isComplete;
    }

    private async scanUnreconciledTasks(shouldStop: () => boolean): Promise<boolean> {
        let isComplete = true;
        debug(`[Scheduler ${this.instanceId}] Reconciliation started.`);
        this.onInfo({
            message: `Reconciliation started.`,
            code: CODE_REACTIVE_TASK_PLANNER_RECONCILIATION_STARTED,
            taskCount: this.registry.getAllTasks().length,
        });

        const metaDoc = await readMetaDocument(this.globalsCollection, PLANNER_STATE_DOC_ID);
        debug(`[Scheduler ${this.instanceId}] Meta doc loaded:`, metaDoc);

        let refusedScansMs = 0;
        for (const entry of this.registry.getAllEntries()) {
            const unreconciledTasks = Array.from(entry.tasks.values()).filter(({ task }) => metaDoc?.reconciliation?.[toMetaKey(task)] !== true);
            // MongoDB 7 can crash on a query that joins the filters of several tasks, so each filter has its own scan.
            for (const tasks of groupByFilter(unreconciledTasks)) {
                if (shouldStop()) {
                    debug(`[Scheduler ${this.instanceId}] Reconciliation stopped.`);
                    return false;
                }

                const startedAt = Date.now();
                try {
                    const failures = await this.scan(entry, tasks, metaDoc, shouldStop);
                    if (shouldStop()) return false;

                    if (failures.length > 0) {
                        refusedScansMs += Date.now() - startedAt;
                        this.reportTaskFailures(failures);
                    }
                    for (const { task } of tasks) {
                        if (failures.some((failure) => failure.task === task) || this.tasksToScanAgain.has(task)) {
                            isComplete = false;
                        } else {
                            this.taskFailures.delete(task);
                        }
                    }
                } catch (error) {
                    debug(`[Scheduler ${this.instanceId}] Error reconciling collection: ${entry.sourceCollection.collectionName}`, error);
                    // A closed client after a requested stop is the normal shutdown
                    // race, not an operator-visible failure (same rule as LeaderElector).
                    if (shouldStop() && isClientClosedError(error)) {
                        return false;
                    }
                    // Reconciliation is the recovery mechanism after oplog loss, so a
                    // swallowed error would mean missed tasks that nobody notices.
                    isComplete = false;
                    if (this.scanFailures.shouldReport(error as Error)) {
                        this.onError(error as Error);
                    }
                }
            }
        }
        this.restUntil = Date.now() + REST_AFTER_REFUSED_SCAN * refusedScansMs;

        if (!isComplete) return false;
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
        return true;
    }

    /**
     * Plans every document for tasks with the same filter, and removes their orphaned records.
     *
     * @returns The tasks that the server refuses to plan. The scan goes on without them.
     */
    private async scan(
        entry: TaskMapEntry,
        tasks: ReactiveTaskInternal<Document>[],
        metaDoc: MetaDocument | null,
        shouldStop: () => boolean,
    ): Promise<TaskFailure[]> {
        const collectionName = entry.sourceCollection.collectionName;
        const remaining = new Map(tasks.map((task) => [task.task, task]));
        const checkpoint = this.getCheckpoint(tasks, metaDoc);
        tasks.forEach(({ task }) => this.tasksToScanAgain.delete(task));
        debug(`[Scheduler ${this.instanceId}] Scanning ${collectionName} for ${Array.from(remaining.keys())}, checkpoint:`, checkpoint);

        const failures: TaskFailure[] = [];
        const isOver = () => shouldStop() || remaining.size === 0;
        const [firstMatch, ...otherStages] = toMatchStages(tasks[0].filter);
        const pipeline: Document[] = [
            // Only $expr compares ids of different types in the order of the sort. It uses the index, too.
            ...(checkpoint ? [{ $match: { $expr: { $gt: ['$_id', { $literal: checkpoint.lastId }] } } }] : []),
            ...(firstMatch ? [firstMatch] : []),
            { $sort: { _id: 1 } }, // Ensure stable sort for checkpointing
            ...otherStages,
            { $project: { _id: 1 } },
        ];

        try {
            await processInBatches(
                entry.sourceCollection,
                pipeline,
                (doc) => doc._id,
                async (ids) => {
                    if (isOver()) return;
                    const refused = await this.ops.executePlanningPipeline(collectionName, ids, new Set(remaining.keys()), isOver);
                    refused.forEach(({ task }) => remaining.delete(task));
                    failures.push(...refused);
                    if (isOver()) return;
                    const lastId = ids[ids.length - 1];
                    await this.saveProgress(remaining.keys(), (key) => ({
                        $set: { [`reconciliationState.${key}.lastId`]: lastId, [`reconciliationState.${key}.updatedAt`]: new Date() },
                    }));
                },
                { batchSize: this.internalOptions.batchSize, shouldStop: isOver, collation: FILTER_COLLATION },
            );

            for (const { task, filter, cleanupPolicyParsed } of remaining.values()) {
                if (shouldStop()) return failures;
                await entry.repository.deleteOrphanedTasks(task, collectionName, filter || {}, cleanupPolicyParsed, shouldStop);
            }
            if (shouldStop()) return failures;
            await this.saveProgress(remaining.keys(), (key) => ({
                $set: { [`reconciliation.${key}`]: true },
                $unset: { [`reconciliationState.${key}`]: '' },
            }));
        } catch (error) {
            if (!isRefusedByServer(error)) throw error;
            failures.push(...Array.from(remaining.keys(), (task) => ({ task, error: error as Error })));
        }
        return failures;
    }

    /** The place that all the tasks have reached. */
    private getCheckpoint(tasks: ReactiveTaskInternal<Document>[], metaDoc: MetaDocument | null): { lastId: unknown } | undefined {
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
    public async requireScan(failures: TaskFailure[]): Promise<void> {
        if (failures.length === 0) return;
        await this.markAsUnreconciled(failures.map(({ task }) => task));
        this.isScanMissing = true;
        this.reportTaskFailures(failures);
    }

    public async markAsUnreconciled(taskNames: string[]): Promise<void> {
        if (taskNames.length === 0) return;
        const $unset: Document = {};
        for (const task of taskNames) {
            this.tasksToScanAgain.add(task);
            $unset[`reconciliation.${toMetaKey(task)}`] = '';
            $unset[`reconciliationState.${toMetaKey(task)}`] = '';
        }
        // A running scan must not write its progress after this.
        await this.savingProgress;
        await this.updateState({ $unset });
    }

    /** Each cause once per task, and again every hour until a scan of the task succeeds. */
    private reportTaskFailures(failures: TaskFailure[]): void {
        const newFailures = failures.filter(({ task, error }) => {
            const taskFailures = this.taskFailures.get(task) ?? new RepeatedFailures();
            this.taskFailures.set(task, taskFailures);
            return taskFailures.shouldReport(error);
        });
        if (newFailures.length === 0) return;
        const list = newFailures.map(({ task, error }) => `'${task}' (${getServerReason(error)})`).join(', ');
        const message =
            `MongoDB fails on these reactive tasks: ${list}. Usually an expression in the filter or in the watchProjection cannot handle a document. ` +
            `Some documents of these tasks wait until this is solved. Other tasks are not affected.`;
        this.onError(Object.assign(new Error(message), { cause: newFailures[0].error }));
    }

    /** @param abandoned Gives the lock of the cleanup back also when the cleanup itself hangs. */
    public async performPeriodicCleanup(shouldStop: () => boolean, abandoned: Promise<void> = new Promise(() => {})): Promise<void> {
        const now = Date.now();

        // Fast path: check in-memory cache first to avoid database query
        if (this.nextCleanupTime !== null && now < this.nextCleanupTime) {
            return;
        }

        // Slow path: query database to get accurate lastCleanupAt
        const metaDoc = await readMetaDocument(this.globalsCollection, PLANNER_STATE_DOC_ID);
        if (shouldStop()) return;
        const lastCleanupDate = metaDoc?.lastCleanupAt ? new Date(metaDoc.lastCleanupAt) : undefined;

        // Calculate next run time based on last run
        const nextRun = this.internalOptions.getNextCleanupDate(lastCleanupDate);
        this.nextCleanupTime = nextRun.getTime();

        if (now < nextRun.getTime()) {
            return;
        }

        // Acquire lock to prevent parallel runs during deployment transitions
        const lockKey = `${REACTIVE_TASK_META_DOC_ID}:cleanup`;
        try {
            await withLock(lockKey, () => Promise.race([this.cleanUp(now, shouldStop), abandoned]), { maxWaitForLock: 1000, expireIn: 5 * 60 * 1000 });
        } catch {
            // Lock already acquired by another process, skip this run
            debug(`[Scheduler ${this.instanceId}] Cleanup skipped - lock already acquired`);
        }
    }

    private async cleanUp(now: number, shouldStop: () => boolean): Promise<void> {
        // Double-check after acquiring lock
        const freshMetaDoc = await readMetaDocument(this.globalsCollection, PLANNER_STATE_DOC_ID);
        const freshLastCleanupDate = freshMetaDoc?.lastCleanupAt ? new Date(freshMetaDoc.lastCleanupAt) : undefined;

        const freshNextRun = this.internalOptions.getNextCleanupDate(freshLastCleanupDate);

        if (now < freshNextRun.getTime()) {
            this.nextCleanupTime = freshNextRun.getTime();
            return;
        }

        debug(`[Scheduler ${this.instanceId}] Starting periodic cleanup of orphaned tasks.`);

        const entries = this.registry.getAllEntries();
        const failures: TaskFailure[] = [];
        for (const entry of entries) {
            for (const task of entry.tasks.values()) {
                if (shouldStop()) return;
                try {
                    await entry.repository.deleteOrphanedTasks(
                        task.task,
                        entry.sourceCollection.collectionName,
                        task.filter || {},
                        task.cleanupPolicyParsed,
                        shouldStop,
                    );
                } catch (error) {
                    if (!isRefusedByServer(error)) throw error;
                    failures.push({ task: task.task, error: error as Error });
                }
            }
        }
        this.reportTaskFailures(failures);

        if (shouldStop()) return;
        // Update lastCleanupAt in meta document
        const cleanupTime = new Date();
        await this.updateState({ $set: { lastCleanupAt: cleanupTime } });

        // Update in-memory cache with next cleanup time
        this.nextCleanupTime = this.internalOptions.getNextCleanupDate(cleanupTime).getTime();
    }
}
