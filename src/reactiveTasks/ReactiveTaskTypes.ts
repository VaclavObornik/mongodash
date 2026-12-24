import { Collection, Condition, Document, Filter, FindOptions, ObjectId, ResumeToken, Timestamp, WithId } from 'mongodb';
import type { ReactiveTaskRetryStrategy } from './ReactiveTaskRetryStrategy';

/**
 * A filter on documents of an unknown type. The driver's `Filter` accepts only an ObjectId as their `_id`.
 */
export interface UntypedDocumentFilter extends Document {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    _id?: any;
    $and?: UntypedDocumentFilter[];
    $or?: UntypedDocumentFilter[];
    $nor?: UntypedDocumentFilter[];
}

/** Checks the fields of `T`, except the `_id`. Not inside `$and`, `$or` and `$nor`: a recursive type crashes TypeScript 5.0. */
export type AnyIdDocumentFilter<T> = UntypedDocumentFilter & { [K in keyof T as Exclude<K, '_id'>]?: Condition<T[K]> };

/**
 * Like the driver's `Filter`, but the `_id` can have any type when `T` does not say which one it has.
 * `Filter<T>` has to stay outside of the condition. Otherwise it is not assignable in a generic function.
 */
export type DocumentFilter<T> =
    | Filter<T>
    | (unknown extends T
          ? UntypedDocumentFilter
          : unknown extends T['_id' & keyof T]
            ? Document extends T
                ? UntypedDocumentFilter
                : AnyIdDocumentFilter<T>
            : never);

/**
 * Represents the status of a task in the database.
 */
export type ReactiveTaskStatus = (typeof reactiveTaskStatuses)[number];

export const reactiveTaskStatuses = [
    'pending', // Waiting for processing
    'processing', // Currently being processed by a worker
    'processing_dirty', // Being processed, but new data arrived in the meantime
    'completed', // Successfully completed
    'failed', // Failed after all attempts (Dead Letter Queue)
] as const;

/**
 * Defines when orphaned task records should be deleted.
 */
export type CleanupDeleteWhen =
    | 'sourceDocumentDeleted' // Delete when source doc is deleted (default)
    | 'sourceDocumentDeletedOrNoLongerMatching' // Delete when source deleted OR filter no longer matches
    | 'never'; // Never auto-delete

/**
 * Configuration for automatic cleanup of orphaned task records.
 */
export interface CleanupPolicy {
    /**
     * When to delete orphaned task records.
     * Default: 'sourceDocumentDeleted'
     */
    deleteWhen?: CleanupDeleteWhen;
    /**
     * How long to keep a record after its last change, run or retry by hand. It does not count from the deletion of the document.
     * Accepts duration strings ('24h', '7d') or milliseconds.
     * Default: '24h'
     */
    keepFor?: string | number;
}

/**
 * Structure of the task document stored in the `_tasks` collection.
 */
export interface ReactiveTaskRecord<T = Document> {
    _id: string | ObjectId; // An ObjectId
    task: string; // Name of the task (worker)
    sourceDocId: WithId<T>['_id']; // ID of the original document
    status: ReactiveTaskStatus;
    attempts: number; // Runs since the last change of the document, retry by hand or deferral

    /**
     * The effective time used for polling.
     * - Pending: Time when the task becomes eligible to run.
     * - Processing: Time when the lock expires (zombie recovery).
     * - Completed/Failed: NULL (not indexed, not polled).
     * In the database, a task that was left to other instances (`yieldedSince`) has a date decades ago.
     */
    nextRunAt: Date | null;

    /** Internal bookkeeping of the lock, only while the task is processed. */
    nextRunAtByServer?: { value: Date; serverTime: Date; claim?: { id: string; status: ReactiveTaskStatus } };

    /** When the task is due for the latest change of its document or the latest retry by hand. Automatic retries and deferrals do not move it. The lag metric counts from it. */
    dueAt: Date;

    createdAt: Date; // When the task was first created
    updatedAt: Date; // When the task was last updated (new data)
    startedAt?: Date | null; // When the last run was claimed. The outcome of a run is stored only while this is unchanged
    completedAt?: Date | null; // When the task was completed

    firstErrorAt?: Date | null; // When the first failure of the current series happened
    lastError?: string | null; // Last error that occurred
    lastFinalizedAt?: Date | null; // When the task was last finalized (completed or failed)
    /** Internal: the watched values that the task was planned with; null after a run that found no matching document. */
    lastObservedValues?: Record<string, unknown> | null;
    /** Internal: a planning that saw every write up to this cluster time has confirmed the values. One with an earlier time must not replace them. */
    planning?: Timestamp;
    /** Internal: identifies the filter and watchProjection the task was planned with. */
    triggerSignature?: string;
    /** Internal: the values of a run that found no matching document, while it can still be left to others. */
    skippedValues?: Record<string, unknown> | null;
    /** Internal, by a worker: the version of the document. It counts only while `updatedAt` is the one of the record. */
    plannedAgain?: { updatedAt: Date; version: string };
    /**
     * Internal, since the last reset for a new handler: the version that the task needs, and when a run with this version or a newer one has
     * ended last. When `ranAt` is not `lastFinalizedAt`, which every version of the library writes, an older handler has run later.
     */
    handlerUpgrade?: { version: number; resetAt: Date; ranAt?: Date };
    /** Internal: since when instances with another filter or watchProjection have been leaving the task to others. */
    yieldedSince?: Date;
    lastSuccess?: {
        at: Date;
        durationMs: number;
    } | null;
    executionHistory?: Array<{
        at: Date;
        status: 'completed' | 'failed';
        durationMs: number;
        error?: string;
    }>;
}

/** What a worker has seen in a record. Every new version of the document changes the first field, another config the second one. */
export type SeenPlanning = Pick<ReactiveTaskRecord, 'updatedAt' | 'triggerSignature'>;

export interface PlannerLeader {
    instanceId: string;
    runId: number | null;
}

/** Only text: the driver cannot read back every regular expression that it can send, and then no planner could start. */
export interface StoredTriggerConfig {
    /** BSON in base64, which keeps the order of the fields and every option of a pattern. */
    filter: string;
    /** In a canonical form, without the order of the listed fields. */
    watchProjection: string;
}

/** `REACTIVE_TASK_META_DOC_ID`: what the instances of 2.x and 3.x share. 2.x also keeps the state of its planner here. */
export interface SharedDocument {
    _id: string;
    lock?: {
        expiresAt: Date;
        /** See lockExpirationFields(). */
        expiresAtByServer?: { value: Date; serverTime: Date };
        instanceId: string;
        /** Which start of the instance took the lock. Versions without the server time in locks do not write it. */
        runId?: number;
        /** The names of the tasks that the leader plans. 2.x does not write them. */
        tasks?: string[];
    };
    /** The last `runId` given to a starting instance. */
    leaderRunCounter?: number;
    yieldedRuns?: {
        [taskKey: string]: Date; // When a task that instances with another config had left was started last
    };
    /** The versions of the handlers that a leader has begun to reset tasks for. The end of its start removes them. */
    neededVersions?: { [taskKey: string]: number };
    /** The config of the leader and the version of the handler, see leaderState.ts. */
    tasks?: { [taskKey: string]: Document };
}

/** `PLANNER_STATE_DOC_ID`: the state of the planner of 3.x. The keys of the tasks come from toMetaKey(). */
export interface PlannerState {
    _id: string;
    /** The only one that may write this document. */
    leader?: PlannerLeader;
    streamState?: {
        resumeToken?: ResumeToken;
        lastClusterTime?: Date;
        /** Where the first stream started. The first saved token removes it. */
        startOperationTime?: Timestamp;
    };
    reconciliation?: {
        [taskKey: string]: boolean; // true if reconciled
    };
    reconciliationState?: {
        [taskKey: string]: {
            lastId: unknown; // The last _id successfully processed
            updatedAt: Date; // Timestamp of last checkpoint
        };
    };
    tasks?: {
        [taskKey: string]: {
            triggerConfig?: StoredTriggerConfig | null;
            collection?: string; // The source collection that the config and the finished scan belong to
            hasSkippedScan?: boolean; // The config changed with `reconcileOnTriggerChange: false`, so not every document that it selects is planned
            hasRefusedDocuments?: boolean; // The server could not evaluate the task on some documents since the config was stored
            handlerVersion?: number; // The highest version whose reset is done, by 2.x or by 3.x
            resetVersion?: number; // The last version that 3.x has reset tasks for
        };
    };
    lastReconciledAt?: Date;
    /** When the first regular cleanup was planned. It runs one interval later. */
    cleanupPlannedAt?: Date;
    lastCleanupAt?: Date;
    /** Where an unfinished periodic cleanup continues: after the record `lastId`, or at the start of the collection. */
    cleanupProgress?: { tasksCollection: string; lastId: ReactiveTaskRecord['_id'] | null };
    /**
     * Task collections whose records of versions before 2.3.1 are migrated, see migrateLegacyScheduledFields().
     * One mark per collection, because a leader knows only the tasks of its own instance.
     */
    legacyMigratedCollections?: string[];
}

export interface RegistryDocument {
    _id: string;
    /** Written only by version 2.x: the counts of each instance. */
    instances?: Array<{ id: string; lastSeen: Date; metrics: unknown }>;
    /** What all instances have counted together, see `Totals` in clusterTotals.ts. */
    totals?: Record<string, Record<string, number>>;
    /** The ids of the last saves of the totals: a save that is sent again must not count twice. */
    saves?: number[];
    /**
     * Stats of the whole cluster, written only by the leader, so that a scrape of any instance is complete.
     * Not per instance: after a change of the leader they would count twice.
     */
    globalStats?: {
        updatedAt: Date | string; // Date or $$NOW
        leaderId: string;
        metrics: unknown; // MetricObjectWithValues[]
    };
}

/**
 * `getDocument()` throws it when the document is gone, does not match the `filter` any more, or a watched field has changed.
 * Let it leave the handler: the task then ends as skipped, which is not a failure.
 */
export class TaskConditionFailedError extends Error {
    constructor(message = 'Document no longer matches filter or not found') {
        super(message);
        this.name = 'TaskConditionFailedError';
    }
}

/**
 * Context passed to the task handler.
 * It provides access to the source document ID, snapshot data, fetching logic, and flow control.
 */
export interface ReactiveTaskContext<T = Document> {
    // --- Identity & Data ---
    /** The ID of the source document to process. */
    docId: WithId<T>['_id'];

    /**
     * The snapshot of fields that were observed when the task was triggered.
     * Useful for debugging or decision logic without fetching the full document.
     * When one of them is a regular expression that JavaScript does not know, such as `(?i)a`, all regular expressions here are `BSONRegExp` objects.
     */
    watchedValues: Record<string, unknown> | null;

    // --- Retrieval ---
    /**
     * Reads the document from the primary and checks it again.
     *
     * @example
     * ```ts
     * const doc = await context.getDocument({ session });
     * ```
     *
     * @param options MongoDB FindOptions (allows passing `session` for transactions, projection, etc.). `sort`, `skip` and `limit` are ignored.
     * @throws TaskConditionFailedError when the document is gone, does not match the `filter`, or a watched field has changed. Let this
     * error leave the handler: the task then ends as skipped.
     */
    getDocument(options?: FindOptions): Promise<T>;

    // --- Flow Control ---
    /**
     * Defers the task execution to a later time.
     * The task runs again at that time, or earlier: a change of a watched field or a retry by hand ends the wait.
     * Use this for temporary external failures (e.g. rate limits) or to postpone processing.
     * This preserves the original baseline `dueAt` for global lag calculation.
     *
     * @param delay A number of milliseconds, or a Date as a point in time. Any other value throws a TypeError.
     */
    deferCurrent(delay: number | Date): void;
    /**
     * Pauses ALL tasks of this type (on this instance only).
     * Useful for instance-local backoff (e.g. rate limits), but note that other instances will continue processing.
     * The pause starts at once and also holds when the handler throws. The last call counts.
     *
     * The current task will be marked as successful unless you also call `deferCurrent()` or throw an error.
     *
     * @param delay A number of milliseconds, or a Date as a point in time. Any other value throws a TypeError.
     */
    throttleAll(delay: number | Date): void;

    // --- Transaction Support ---
    /**
     * Atomically marks the task as completed within the provided MongoDB Transaction.
     * Use this to ensure that the task status update is committed atomically with your business logic.
     *
     * If you call this method, the library will NOT perform the automatic finalization step.
     *
     * @param options.session The MongoDB ClientSession where the transaction is active.
     * @throws with a session, when the run does not own the task any more, for example because its caller gave it up. The transaction must not commit then.
     */
    markCompleted(options?: { session?: import('mongodb').ClientSession }): Promise<void>;
}

/**
 * Worker function provided by the user.
 */
export type ReactiveTaskHandler<T = Document> = (context: ReactiveTaskContext<T>) => Promise<void>;

export type RetryPolicy = {
    /**
     * Maximum number of attempts before marking as 'failed'.
     * Includes the first run (e.g. 1 means "try once, do not retry").
     * Set to -1 for infinite attempts.
     * Default: 5 (if maxDuration is not set)
     */
    maxAttempts?: number;
    /**
     * Maximum duration since the *first* failure in the current sequence.
     * If the task is still failing after this time window, it is marked as 'failed'.
     * Example: '24h', '30m'
     */
    maxDuration?: string;
    /**
     * If true, resets the retry history (including `firstErrorAt`) when the task data changes.
     * Default: true
     */
    resetRetriesOnDataChange?: boolean;
} & (
    | {
          type: 'exponential';
          min: number | string;
          max: number | string;
          factor?: number;
      }
    | { type: 'linear'; interval: string }
    | { type: 'fixed'; interval: string }
    | { type: 'series'; intervals: string[] }
    /** The time zone is `cronExpressionParserOptions.tz`, or the one of the process. `H` is a different time for each task. */
    | { type: 'cron'; expression: string }
);

export interface EvolutionConfig {
    /**
     * Version of the task handler logic.
     * Default: 1
     */
    handlerVersion?: number;
    /**
     * Policy to apply when the handler version increases.
     * - 'none': Do nothing.
     * - 'reprocess_failed': Reset 'failed' tasks to 'pending'.
     * - 'reprocess_all': Reset ALL tasks (completed & failed) to 'pending'. A task that is running then runs once more.
     * Default: 'none'
     */
    onHandlerVersionChange?: 'none' | 'reprocess_failed' | 'reprocess_all';
    /**
     * Whether to trigger reconciliation when the trigger configuration (filter/watchProjection) changes.
     * Changes that were missed, for example while an instance without this task was the leader, always trigger it.
     * Default: true
     */
    reconcileOnTriggerChange?: boolean;
}

export interface ReactiveTask<T extends Document> {
    /** Must be in the default database of the connection. */
    collection: string | Collection<T>;
    /** The name of the task, a different one for every task. With a new name, the task runs for all documents again. */
    task: string;
    /**
     * The task runs when one of these values changes: fields as `{ status: 1, 'address.city': 1 }`, or expressions.
     * Default: the whole document.
     */
    watchProjection?: NonNullable<Parameters<Collection<T>['find']>[1]>['projection'];
    /**
     * A query as in `find()`, e.g. `{ status: 'active' }`. An aggregation expression goes inside `$expr`,
     * e.g. `{ $expr: { $gt: ['$spent', '$budget'] } }`.
     */
    filter?: DocumentFilter<T>;
    /** Can run more than once for one change, for example after an error or a crash, so a repeated run must do no harm. */
    handler: ReactiveTaskHandler<T>;
    /** How long to wait after a change (ms or a text such as `'5s'`). Every further change starts the wait again. Default: 1000. */
    debounce?: number | string;
    /** When to try again after an error. Default: 5 attempts with pauses of 10, 20, 40 and 80 seconds. Then the task is `failed`. */
    retryPolicy?: RetryPolicy;
    /**
     * Number of execution history entries to keep.
     * Default: 5
     */
    executionHistoryLimit?: number;
    /**
     * Evolution configuration for handling changes to task definitions across deployments.
     */
    evolution?: EvolutionConfig;
    /**
     * Cleanup policy for orphaned task records.
     * Controls when and how task records are automatically deleted.
     */
    cleanupPolicy?: CleanupPolicy;
}

export type ReactiveTaskInternal<T extends Document> = Omit<ReactiveTask<T>, 'collection'> & {
    sourceCollection: Collection<T>;
    tasksCollection: Collection<ReactiveTaskRecord<T>>;
    initPromise: Promise<void>;
    debounceMs: number;
    retryStrategy: ReactiveTaskRetryStrategy;
    storedConfig: StoredTriggerConfig;
    triggerSignature: string;
    executionHistoryLimit: number;
    cleanupPolicyParsed: {
        deleteWhen: CleanupDeleteWhen;
        keepForMs: number;
    };
    repository: import('./ReactiveTaskRepository').ReactiveTaskRepository<T>;
};

/**
 * Configuration options for the scheduler.
 */
export interface ReactiveTaskSchedulerOptions {
    /**
     * Optional unique identifier for this scheduler instance.
     * Used for leader election, metrics aggregation, and debugging.
     * If not provided, a random ObjectId hex string will be generated.
     * Every running process needs a different value: a new process takes the lead away from a running one with the same value.
     */
    instanceId?: string;
    /** How many reactive tasks this instance runs at the same time. With `0` it runs none, but it can still plan them. Default: 5. */
    reactiveTaskConcurrency: number;
    /** Wraps every run of a reactive task. */
    reactiveTaskCaller?: ReactiveTaskCaller;
    /** Returns `false` for a task that must not run on this instance. The leader plans it anyway. */
    reactiveTaskFilter?: ReactiveTaskFilter;
    /**
     * Monitoring configuration options.
     */
    monitoring?: {
        /**
         * Enable/disable metrics collection. Needs `@prometheus-io/client` or `prom-client`, see `client`.
         */
        enabled: boolean;
        /**
         * The Prometheus client module to use, e.g. `require('@prometheus-io/client')`.
         * Default: the installed one; `@prometheus-io/client` wins over `prom-client`.
         */
        client?: PrometheusClient;
        /**
         * How often each instance saves what it has counted, and the leader the state of the queue (ms). Only for the cluster mode.
         * Default: 60000 (1m)
         */
        pushIntervalMs?: number;
        /**
         * Controls which set of metrics to return.
         * Default: 'cluster'
         */
        scrapeMode?: 'local' | 'cluster';
        /**
         * Read preference for the queries behind queue depth, lag and reconciliation.
         * The totals of all instances always come from the primary.
         * Default: 'secondaryPreferred'
         */
        readPreference?: 'primary' | 'primaryPreferred' | 'secondary' | 'secondaryPreferred' | 'nearest';
    };
    /**
     * How often to run periodic cleanup of orphaned task records.
     * Accepts duration strings ('24h'), milliseconds, or cron expressions ('CRON 0 3 * * *'). The time zone of a cron expression is
     * `cronExpressionParserOptions.tz`, or the one of the process.
     * Default: '24h'
     */
    reactiveTaskCleanupInterval?: number | string;
    /**
     * How long a task stays locked after its process has died (ms). A running handler renews the lock, so it can take longer.
     * Default: 60000 (1m)
     */
    visibilityTimeoutMs?: number;
}

/**
 * What `getPrometheusMetrics()` returns: the part of the client's `Registry` that every supported client has.
 * The object is a full `Registry` of the installed client.
 */
export interface PrometheusRegistry {
    /** The `Content-Type` header value for a scrape response. */
    readonly contentType: string;
    /** All metrics in the Prometheus text format. */
    metrics(): Promise<string>;
}

interface PrometheusAggregator {
    aggregate(metrics: never): PrometheusRegistry | Promise<PrometheusRegistry>;
}

/**
 * The parts of a Prometheus client module that Mongodash uses. Both `prom-client` and `@prometheus-io/client` fit.
 */
export type PrometheusClient = {
    Registry: { new (): PrometheusRegistry; merge(registries: never): PrometheusRegistry };
    Counter: new (configuration: never) => object;
    Gauge: new (configuration: never) => object;
    Histogram: new (configuration: never) => object;
} & ({ ClusterRegistry: PrometheusAggregator } | { AggregatorRegistry: PrometheusAggregator });

/**
 * Filter function to restrict which tasks are processed by the worker. Called in every poll, so it must return true or false at once.
 * When it throws, this instance does not run the task, and `onError` gets a report.
 */
export interface ReactiveTaskFilter {
    ({ task }: { task: string }): boolean;
}

/**
 * Must call the task and return its promise: an error of the task counts also when the caller hides it, and a caller that does not call
 * the task fails the run. To leave tasks out, use `reactiveTaskFilter`. When it rejects while the task still runs, for example because of
 * a time limit, the run is given up as failed.
 */
export interface ReactiveTaskCaller {
    <T>(task: () => Promise<T>): Promise<T> | T;
}

export const CODE_REACTIVE_TASK_STARTED = 'reactiveTaskStarted';
export const CODE_REACTIVE_TASK_FINISHED = 'reactiveTaskFinished';
/**
 * Sent once for every failed run, after its outcome is stored. `status` is `pending` when the task runs again, `failed` when no attempt
 * is left, and `completed` after `markCompleted()`. It is missing when this run could not store an outcome, as after a lost lock.
 */
export const CODE_REACTIVE_TASK_FAILED = 'reactiveTaskFailed';
export const CODE_REACTIVE_TASK_LOCK_LOST = 'reactiveTaskLockLost';
/** Emitted when a task runs again after a run that ended without an outcome. */
export const CODE_REACTIVE_TASK_RUN_LOST = 'reactiveTaskRunLost';
/** The task was left to an instance that has the same filter, watchProjection and handlerVersion as the leader. */
export const CODE_REACTIVE_TASK_YIELDED = 'reactiveTaskYielded';
/** The handler threw after it had already durably completed the task via `markCompleted()`. */
export const CODE_REACTIVE_TASK_THREW_AFTER_COMPLETION = 'reactiveTaskThrewAfterCompletion';
/** `deferCurrent()` was called after `markCompleted()`; the defer is ignored. */
export const CODE_REACTIVE_TASK_DEFER_IGNORED = 'reactiveTaskDeferIgnored';

const CLIENT_CLOSED_ERRORS = ['MongoClientClosedError', 'MongoNotConnectedError', 'MongoExpiredSessionError', 'MongoPoolClosedError'];

/**
 * Detects the driver's client-already-closed error without referencing the
 * MongoClientClosedError class: it does not exist on driver <6.6, where an
 * `instanceof undefined` check would itself throw. Driver 4.x-5.x surface the
 * same condition as a MongoError with a "Topology is closed" message, or as a
 * MongoNotConnectedError when the operation begins after the close. An operation
 * that was waiting during the close can also fail with its session or its pool.
 */
export function isClientClosedError(error: unknown): boolean {
    return error instanceof Error && (CLIENT_CLOSED_ERRORS.includes(error.name) || /topology is closed/i.test(error.message));
}

export const CODE_REACTIVE_TASK_PLANNER_STARTED = 'reactiveTaskPlannerStarted';
/** The one-time pre-2.3.1 record migration rewrote `migrated` records (leader only). */
export const CODE_REACTIVE_TASK_LEGACY_MIGRATION = 'reactiveTaskLegacyMigration';
export const CODE_REACTIVE_TASK_PLANNER_STOPPED = 'reactiveTaskPlannerStopped';
export const CODE_REACTIVE_TASK_PLANNER_RECONCILIATION_STARTED = 'reactiveTaskPlannerReconciliationStarted';
export const CODE_REACTIVE_TASK_PLANNER_RECONCILIATION_FINISHED = 'reactiveTaskPlannerReconciliationFinished';
export const CODE_REACTIVE_TASK_PLANNER_STREAM_ERROR = 'reactiveTaskPlannerStreamError';
export const CODE_REACTIVE_TASK_LEADER_LOCK_LOST = 'reactiveTaskLeaderLockLost';
export const CODE_REACTIVE_TASK_INITIALIZED = 'reactiveTaskInitialized';
export const CODE_REACTIVE_TASK_CLEANUP = 'reactiveTaskCleanup';
export const CODE_REACTIVE_TASK_CLEANUP_SCHEDULED = 'reactiveTaskCleanupScheduled';
export const CODE_MANUAL_TRIGGER = 'manualTrigger';
/**
 * @internal
 * Holds the leader lock, which 2.x and 3.x share. The planner state in this document belongs to 2.x.
 */
export const REACTIVE_TASK_META_DOC_ID = '_mongodash_planner_meta';
/**
 * @internal
 * Holds the state of the planner. 2.x and 3.x select other documents with the same filter, so in a rolling
 * deploy neither may continue from what the other one has planned.
 */
export const PLANNER_STATE_DOC_ID = '_mongodash_planner_state';

/**
 * Filter for querying tasks.
 * All fields are optional and operate as AND conditions.
 * A blank value (`''`, `null` or `undefined`) lists and counts everything, but a retry refuses it.
 */
export interface ReactiveTaskQuery<T = unknown> {
    /** Filter by specific task name(s) */
    task?: string | string[];

    /** Filter by task record ID */
    _id?: string | ObjectId | string[] | ObjectId[];

    /** Filter by task status */
    status?: ReactiveTaskStatus | ReactiveTaskStatus[];

    /**
     * Filter by Source Document fields.
     * This allows finding tasks based on the state of the original document.
     *
     * Examples:
     * - `{ _id: 'user-123' }` -> Find tasks for specific doc.
     * - `{ region: 'EU', active: true }` -> Find tasks for all active EU docs. Only `retryReactiveTasks()` accepts other fields than `_id`.
     */
    sourceDocFilter?: DocumentFilter<T>;

    /** Selects tasks by their last error. A text is a regular expression that ignores upper and lower case. */
    errorMessage?: string | RegExp;

    /** Filter to tasks that have a lastError (true) or don't (false) */
    hasError?: boolean;
}

export interface PaginationOptions {
    /** Default 50. `0` means no limit. */
    limit?: number;
    /** Default 0. A negative number is refused. */
    skip?: number;
    /** Default: `nextRunAt`, the earliest first. Records without a value in the field come last, in both directions. */
    sort?: { field: keyof ReactiveTaskRecord; direction: 1 | -1 };
}

export interface PagedResult<T> {
    items: T[];
    total: number;
    limit: number;
    offset: number;
}

/**
 * Statistical summary of tasks matching a filter.
 */
export interface ReactiveTaskStatsOptions {
    readPreference?: import('mongodb').ReadPreferenceLike;
    groupByTask?: boolean;
    includeStatusCounts?: boolean;
    includeErrorCount?: boolean;
    includeGlobalLag?: boolean;
}

export interface ReactiveTaskStatsResult {
    statuses: { _id: string | { task: string; status: string }; count: number }[];
    errorCount?: number;
    errorCounts?: { _id: string; count: number }[];
    globalLag?: { _id: string; minScheduledAt: Date | null }[];
}
