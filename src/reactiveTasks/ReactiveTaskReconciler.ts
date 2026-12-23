import * as _debug from 'debug';
import { Document } from 'mongodb';
import { GlobalsCollection } from '../globalsCollection';
import { defaultOnError, OnError } from '../OnError';
import { OnInfo } from '../OnInfo';
import { processInBatches } from '../processInBatches';
import { withLock } from '../withLock';
import { toMetaKey } from './metaDocumentKeys';
import { ReactiveTaskOps } from './ReactiveTaskOps';
import { ReactiveTaskRegistry } from './ReactiveTaskRegistry';
import {
    CODE_REACTIVE_TASK_PLANNER_RECONCILIATION_FINISHED,
    CODE_REACTIVE_TASK_PLANNER_RECONCILIATION_STARTED,
    isClientClosedError,
    MetaDocument,
    REACTIVE_TASK_META_DOC_ID,
} from './ReactiveTaskTypes';
import { RepeatedFailures } from './RepeatedFailures';

const debug = _debug('mongodash:reactiveTasks:reconciler');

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
        private onError: OnError = defaultOnError,
    ) {}

    private nextCleanupTime: number | null = null;
    private scanFailures = new RepeatedFailures();

    /** Returns false when a collection failed. Its checkpoint stays, so the next call goes on from there. */
    public async reconcile(shouldStop: () => boolean): Promise<boolean> {
        let isComplete = true;
        debug(`[Scheduler ${this.instanceId}] Reconciliation started.`);
        this.onInfo({
            message: `Reconciliation started.`,
            code: CODE_REACTIVE_TASK_PLANNER_RECONCILIATION_STARTED,
            taskCount: this.registry.getAllTasks().length,
        });

        const metaDoc = (await this.globalsCollection.findOne({ _id: REACTIVE_TASK_META_DOC_ID })) as MetaDocument | null;
        debug(`[Scheduler ${this.instanceId}] Meta doc loaded:`, metaDoc);

        // Iterate over all tasks and reconcile
        const taskEntries = this.registry.getAllEntries();
        for (const entry of taskEntries) {
            if (shouldStop()) {
                debug(`[Scheduler ${this.instanceId}] Reconciliation stopped.`);
                return false;
            }
            debug(`[Scheduler ${this.instanceId}] Reconciling collection: ${entry.tasksCollection.collectionName}`);

            // Filter tasks that need reconciliation
            const tasksToReconcile = new Set<string>();
            for (const task of entry.tasks.values()) {
                if (metaDoc?.reconciliation?.[toMetaKey(task.task)] !== true) {
                    tasksToReconcile.add(task.task);
                } else {
                    debug(`[Scheduler ${this.instanceId}] Task ${task.task} is already reconciled. Skipping.`);
                }
            }

            if (tasksToReconcile.size === 0) {
                debug(`[Scheduler ${this.instanceId}] No tasks to reconcile for collection ${entry.tasksCollection.collectionName}.`);
                continue;
            }

            debug(`[Scheduler ${this.instanceId}] Checks for existing reconciliation state for collection: ${entry.tasksCollection.collectionName}`);

            // Check for existing checkpoint
            const collectionName = entry.sourceCollection.collectionName;
            const checkpoint = metaDoc?.reconciliationState?.[toMetaKey(collectionName)];
            let lastId: unknown = null;
            let resume = false;

            if (checkpoint) {
                // Validate if the set of tasks matches
                // We must ensure that the tasks currently needing reconciliation are the subset of what was being reconciled
                // ACTUALLY: The checkpoint stores the set of tasks that WERE being reconciled.
                // If the current set `tasksToReconcile` is DIFFERENT from `checkpoint.taskNames`, we cannot guarantee consistency.
                // Example: We were reconciling "A" and "B". Now we need to reconcile "A", "B", "C". We must start over to include "C" for the already processed range.
                // Example 2: We were reconciling "A". Now we need "A" and "B". Start over.
                // Example 3: We were reconciling "A" and "B". Now we need only "A". Technically we could resume, but for safety/simplicity, we restart if sets enforce strict equality.

                const savedTasksSet = new Set(checkpoint.taskNames);
                const currentTasksSet = tasksToReconcile;

                const areSetsEqual = savedTasksSet.size === currentTasksSet.size && [...savedTasksSet].every((t) => currentTasksSet.has(t));

                if (areSetsEqual) {
                    debug(`[Scheduler ${this.instanceId}] Resuming reconciliation for ${collectionName} from id: ${checkpoint.lastId}`);
                    lastId = checkpoint.lastId;
                    resume = true;
                } else {
                    debug(`[Scheduler ${this.instanceId}] Reconciliation checkpoint invalid (task definitions changed). Restarting.`);
                }
            }

            const pipeline: Document[] = [
                { $sort: { _id: 1 } }, // Ensure stable sort for checkpointing
                { $project: { _id: 1 } },
            ];

            if (resume) {
                // Only $expr compares ids of different types in the order of the sort. It uses the index, too.
                pipeline.unshift({ $match: { $expr: { $gt: ['$_id', { $literal: lastId }] } } });
            }

            try {
                // Use processInBatches to iterate over source documents and trigger planning for batches
                await processInBatches(
                    entry.sourceCollection,
                    pipeline,
                    (doc) => doc._id, // Transform to ID
                    async (ids) => {
                        if (shouldStop()) return;
                        await this.ops.executePlanningPipeline(entry.tasksCollection.collectionName, ids, tasksToReconcile);

                        // Update Checkpoint
                        if (ids.length > 0 && !shouldStop()) {
                            const lastProcessedId = ids[ids.length - 1];
                            const updatePath = `reconciliationState.${toMetaKey(collectionName)}`;
                            await this.globalsCollection.updateOne(
                                { _id: REACTIVE_TASK_META_DOC_ID },
                                {
                                    $set: {
                                        [`${updatePath}.lastId`]: lastProcessedId,
                                        [`${updatePath}.taskNames`]: Array.from(tasksToReconcile),
                                        [`${updatePath}.updatedAt`]: new Date(),
                                    },
                                },
                                { upsert: true },
                            );
                        }
                    },
                    {
                        batchSize: this.internalOptions.batchSize,
                        shouldStop,
                    },
                );

                if (shouldStop()) {
                    debug(`[Scheduler ${this.instanceId}] Reconciliation stopped during processing. Checkpoint preserved.`);
                    return false;
                }
                debug(`[Scheduler ${this.instanceId}] Reconciled collection: ${entry.tasksCollection.collectionName}`);

                // Mark processed tasks as reconciled AND remove checkpoint
                const update: Document = {
                    $unset: {
                        [`reconciliationState.${toMetaKey(collectionName)}`]: '',
                    },
                };
                for (const taskName of tasksToReconcile) {
                    const taskDef = entry.tasks.get(taskName);
                    if (taskDef) {
                        await entry.repository.deleteOrphanedTasks(
                            taskName,
                            entry.sourceCollection.collectionName,
                            taskDef.filter || {},
                            taskDef.cleanupPolicyParsed,
                            shouldStop,
                        );
                    }
                    if (shouldStop()) return false;
                    update.$set = update.$set || {};
                    update.$set[`reconciliation.${toMetaKey(taskName)}`] = true;
                }

                await this.globalsCollection.updateOne({ _id: REACTIVE_TASK_META_DOC_ID }, update, { upsert: true });
            } catch (error) {
                debug(`[Scheduler ${this.instanceId}] Error reconciling collection: ${entry.tasksCollection.collectionName}`, error);
                // A closed client after a requested stop is the normal shutdown
                // race, not an operator-visible failure (same rule as LeaderElector).
                if (shouldStop() && isClientClosedError(error)) {
                    return false;
                }
                // Surface the failure. Reconciliation is the recovery mechanism
                // after oplog loss; a silently-swallowed error means
                // missed tasks with zero operator visibility. We still
                // continue with the other collections.
                isComplete = false;
                if (this.scanFailures.shouldReport(error as Error)) {
                    this.onError(error as Error);
                }
            }
        }

        if (!isComplete) return false;
        this.scanFailures.reset();
        debug(`[Scheduler ${this.instanceId}] Reconciliation complete.`);

        try {
            await this.globalsCollection.updateOne({ _id: REACTIVE_TASK_META_DOC_ID }, { $set: { lastReconciledAt: new Date() } }, { upsert: true });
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

    public async markAsUnreconciled(taskNames: string[]): Promise<void> {
        if (taskNames.length === 0) return;
        const update: Document = { $unset: {} };
        for (const task of taskNames) {
            update.$unset[`reconciliation.${toMetaKey(task)}`] = '';
        }
        for (const { sourceCollection, tasks } of this.registry.getAllEntries()) {
            // The new trigger config may select documents before the checkpoint of an interrupted scan.
            if (taskNames.some((task) => tasks.has(task))) {
                update.$unset[`reconciliationState.${toMetaKey(sourceCollection.collectionName)}`] = '';
            }
        }
        await this.globalsCollection.updateOne({ _id: REACTIVE_TASK_META_DOC_ID }, update, { upsert: true });
    }

    public async performPeriodicCleanup(shouldStop: () => boolean): Promise<void> {
        const now = Date.now();

        // Fast path: check in-memory cache first to avoid database query
        if (this.nextCleanupTime !== null && now < this.nextCleanupTime) {
            return;
        }

        // Slow path: query database to get accurate lastCleanupAt
        const metaDoc = (await this.globalsCollection.findOne({ _id: REACTIVE_TASK_META_DOC_ID })) as MetaDocument | null;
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
            await withLock(
                lockKey,
                async () => {
                    // Double-check after acquiring lock
                    const freshMetaDoc = (await this.globalsCollection.findOne({ _id: REACTIVE_TASK_META_DOC_ID })) as MetaDocument | null;
                    const freshLastCleanupDate = freshMetaDoc?.lastCleanupAt ? new Date(freshMetaDoc.lastCleanupAt) : undefined;

                    const freshNextRun = this.internalOptions.getNextCleanupDate(freshLastCleanupDate);

                    if (now < freshNextRun.getTime()) {
                        this.nextCleanupTime = freshNextRun.getTime();
                        return;
                    }

                    debug(`[Scheduler ${this.instanceId}] Starting periodic cleanup of orphaned tasks.`);

                    const entries = this.registry.getAllEntries();
                    for (const entry of entries) {
                        for (const task of entry.tasks.values()) {
                            if (shouldStop()) return;
                            await entry.repository.deleteOrphanedTasks(
                                task.task,
                                entry.sourceCollection.collectionName,
                                task.filter || {},
                                task.cleanupPolicyParsed,
                                shouldStop,
                            );
                        }
                    }

                    if (shouldStop()) return;
                    // Update lastCleanupAt in meta document
                    const cleanupTime = new Date();
                    await this.globalsCollection.updateOne({ _id: REACTIVE_TASK_META_DOC_ID }, { $set: { lastCleanupAt: cleanupTime } }, { upsert: true });

                    // Update in-memory cache with next cleanup time
                    this.nextCleanupTime = this.internalOptions.getNextCleanupDate(cleanupTime).getTime();
                },
                { maxWaitForLock: 1000, expireIn: 5 * 60 * 1000 },
            );
        } catch {
            // Lock already acquired by another process, skip this run
            debug(`[Scheduler ${this.instanceId}] Cleanup skipped - lock already acquired`);
        }
    }
}
