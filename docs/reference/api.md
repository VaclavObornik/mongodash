---
description: Every function, class, type and event code that mongodash and mongodash/testing export, with signatures, results and errors.
---

# API reference

This page lists everything that the package exports, with the exact signatures. Each entry says what a call returns and when it fails, and links to the page that explains the feature.

The package has two entry points: `mongodash`, and `mongodash/testing` with [helpers for tests](#mongodash-testing). Both contain their TypeScript types and work with `import` and `require`. Use named imports. The default export of `mongodash` is an object with the same names.

Call `init()` first. The other functions fail with `The mongodash.init() has to be called first.` when they need the database earlier. Only `cronTask()` waits for `init()` on its own.

## Setup

These functions connect Mongodash and give you its client and collections.

### `init()`

```typescript
init(options: InitOptions): Promise<void>
```

Connects to MongoDB and sets the options for the whole process. It rejects for a wrong option, and for a failed connection if you gave it a `uri`; after both you can call it again. After a success, the next call rejects with `init method can be called only once.` [Options of init()](./init-options.md) lists all options, and [Connect to MongoDB](../initialization.md) explains the connection.

### `getMongoClient()`

```typescript
getMongoClient(): MongoClient
```

Returns the [`MongoClient`](https://mongodb.github.io/node-mongodb-native/Next/classes/MongoClient.html) of the driver that `init()` uses: the one that you passed as `mongoClient`, or the one that Mongodash created from the `uri`. It throws before `init()`.

Use it for everything that Mongodash has no function for, such as another database, or the end of the process. Mongodash never closes the client itself.

```typescript
import { getMongoClient } from 'mongodash';

const archivedOrders = getMongoClient().db('archive').collection('orders');

// At the end of the process, after stopReactiveTasks() and stopCronTasks()
await getMongoClient().close();
```

### `getCollection()`

```typescript
getCollection<T extends Document>(name: string): Collection<T>
```

Returns a [`Collection`](https://mongodb.github.io/node-mongodb-native/Next/classes/Collection.html) of the driver in the default database of the connection, which is the one in the connection string. It is a short form of `getMongoClient().db().collection(name)`, sends no request and throws before `init()`.

```typescript
import { getCollection } from 'mongodash';

interface Order {
    _id: string;
    status: 'pending' | 'paid';
    total: number;
}

const paidOrders = await getCollection<Order>('orders').find({ status: 'paid' }).toArray();
```

The collection has the read preference and the write concern of your client. For other settings, use the long form with the options of the driver: `getMongoClient().db().collection('orders', { readPreference: 'secondaryPreferred' })`.

### Types of the setup

| Type | Definition |
| :--- | :--- |
| `InitOptions` | [Options of init()](./init-options.md) |
| `OnError` | `(error: Error) => void` |
| `OnInfo` | `(info: { message: string; code: string } & Record<string, unknown>) => void` |
| `TaskCaller` | `<T>(task: () => Promise<T>) => Promise<T> \| T`, for the option [`taskCaller`](./init-options.md#wrap-every-run) |
| `CollectionFactory` | `<T extends Document>(name: string) => Collection<T> \| null`, for the deprecated option `collectionFactory` |

## Reactive tasks

A [reactive task](../reactive-tasks/index.md) runs your handler when a document is saved. Reactive tasks start only on a replica set, because they read the changes from a change stream. A sharded cluster is refused.

### `reactiveTask()`

```typescript
reactiveTask<T extends Document = Document>(taskDef: ReactiveTask<T>): Promise<void>
```

Registers one task. Register all tasks before `startReactiveTasks()`; nothing runs until then. It rejects for a wrong option, for a name that is already used, and while the tasks are running. [Options of reactiveTask()](./reactive-task-options.md) lists all options and [errors](./reactive-task-options.md#when-a-registration-fails).

Every process that starts reactive tasks has to register the same ones, because any of them can become the leader. To run a task only in some processes, use the [`reactiveTaskFilter`](./init-options.md#choose-the-tasks-of-an-instance).

### `startReactiveTasks()`

```typescript
startReactiveTasks(): Promise<void>
```

Starts planning and running the registered tasks in this process. On the instance that becomes the leader, it resolves after the first [scan](../reactive-tasks/reconciliation.md), which reads the whole collection of every new task and can take long. Do not let a health check with a short limit wait for it.

It rejects if the database cannot be reached. Without a replica set, the error is `Reactive tasks can only be started when connected to a MongoDB Replica Set.` You can call it again after a failure. A call while the tasks are running does nothing. [Start the tasks](../production.md#start-the-tasks) shows the order of the calls.

### `stopReactiveTasks()`

```typescript
stopReactiveTasks(): Promise<void>
```

Starts no further run and resolves when the running handlers have ended and their outcomes are stored. There is no time limit for the handlers. After that you can register more tasks and start again.

Inside a handler or a `reactiveTaskCaller`, it begins the stop and resolves immediately, because the handler would wait for itself. [Stop before the process ends](../production.md#stop-before-the-process-ends) has a complete example.

### `getReactiveTasks()`

```typescript
getReactiveTasks(query?: ReactiveTaskQuery, pagination?: PaginationOptions): Promise<PagedResult<ReactiveTaskRecord>>
```

Lists the task records that the [query](#reactivetaskquery) selects, 50 by default, the earliest `nextRunAt` first. The result is `{ items, total, limit, offset }`. It knows only the tasks that are registered in this process. [Find and retry tasks](../reactive-tasks/management.md) has examples.

| Field of `pagination` | Type | Default | Meaning |
| :--- | :--- | :--- | :--- |
| `limit` | `number` | `50` | Largest number of records. `0` means no limit. |
| `skip` | `number` | `0` | Records to leave out first. A negative number rejects. |
| `sort` | `{ field, direction }` | `{ field: 'nextRunAt', direction: 1 }` | Any field of the record, `1` or `-1`. Records without a value come last. |

### `countReactiveTasks()`

```typescript
countReactiveTasks(query?: ReactiveTaskQuery): Promise<number>
```

Counts the task records that the [query](#reactivetaskquery) selects.

### `retryReactiveTasks()`

```typescript
retryReactiveTasks(query: ReactiveTaskQuery): Promise<{ modifiedCount: number }>
```

Runs the selected tasks again as soon as a worker is free, and counts their attempts from 0. A task that is running now runs once more afterwards. The promise resolves when the tasks are planned and does not wait for their runs. It selects task records, so a document that never had a record is not included.

> [!WARNING]
> `retryReactiveTasks({})` runs every registered task again for every document that has a record, including the completed ones. For the failed ones, write `retryReactiveTasks({ status: 'failed' })`.

It is strict, because a wrong query would run too many tasks. An unknown field, an empty value such as `undefined` or `''`, and an unknown task name or status reject with an error that has `statusCode: 400`. If the connection breaks, some of the tasks may already be planned; call the function again then.

### `ReactiveTaskQuery`

This object selects task records for the three functions above. All fields are optional and are combined with AND.

| Field | Type | Selects |
| :--- | :--- | :--- |
| `task` | `string \| string[]` | tasks by name. An unknown name rejects. |
| `status` | `ReactiveTaskStatus` or a list | `'pending'`, `'processing'`, `'processing_dirty'`, `'completed'` or `'failed'` |
| `_id` | `string \| ObjectId`, or a list | records by their own id |
| `sourceDocFilter` | a query for the documents | tasks of these documents, `{ _id: 'order-1' }` |
| `errorMessage` | `string \| RegExp` | a match in `lastError`. A string is a regular expression that ignores upper and lower case. |
| `hasError` | `boolean` | records with or without a `lastError` |

In `getReactiveTasks()` and `countReactiveTasks()`, `sourceDocFilter` can contain only the `_id`. A field with the value `''`, `null` or `undefined` means "no filter" there, and unknown fields are ignored. Only `sourceDocFilter: { _id: '' }` is a real filter that finds nothing.

### `getPrometheusMetrics()`

```typescript
getPrometheusMetrics<TRegistry extends PrometheusRegistry = PrometheusRegistry>(): Promise<TRegistry | null>
```

Returns the registry with the metrics of the reactive tasks, or `null` if [`monitoring`](./init-options.md#monitoring) is off or the tasks were never started. The registry has `contentType` and `metrics()`, which returns the text for Prometheus. It is a full `Registry` of your client; pass its type to use the rest: `getPrometheusMetrics<Registry>()`. [Metrics and alerts](../reactive-tasks/monitoring.md) lists all metrics.

### `TaskConditionFailedError`

```typescript
class TaskConditionFailedError extends Error {}
```

`getDocument()` throws it when the document is gone, no longer matches the `filter`, or has a new value in a watched field. Let it leave the handler: the run then ends as skipped and does not count as a failure. If you catch errors around `getDocument()`, check with `instanceof` and throw this one again.

### `ReactiveTaskContext`

The handler gets this object. [Write a safe handler](../reactive-tasks/handlers.md) explains how to use it.

```typescript
interface ReactiveTaskContext<T = Document> {
    docId: WithId<T>['_id'];
    watchedValues: Record<string, unknown> | null;
    getDocument(options?: FindOptions): Promise<T>;
    markCompleted(options?: { session?: ClientSession }): Promise<void>;
    deferCurrent(delay: number | Date): void;
    throttleAll(delay: number | Date): void;
}
```

`getDocument()` ignores the options `sort`, `skip`, `limit`, `readPreference` and `readConcern`. `watchedValues` holds the values that the task was planned with, and it can be `null`.

A `delay` is a number of milliseconds, at most 10 years, or a `Date`. Everything else throws a `TypeError`, including a string such as `'30s'`. `deferCurrent()` [runs this task again later](../reactive-tasks/flow-control.md), and `throttleAll()` pauses all runs of the task on this instance.

### Types of reactive tasks

| Type | Definition |
| :--- | :--- |
| `ReactiveTask<T>` | [Options of reactiveTask()](./reactive-task-options.md) |
| `ReactiveTaskHandler<T>` | `(context: ReactiveTaskContext<T>) => Promise<void>` |
| `RetryPolicy` | the option [`retryPolicy`](./reactive-task-options.md#retrypolicy) |
| `CleanupPolicy` | `{ deleteWhen?: CleanupDeleteWhen; keepFor?: string \| number }`, the option [`cleanupPolicy`](./reactive-task-options.md#cleanuppolicy) |
| `CleanupDeleteWhen` | `'sourceDocumentDeleted' \| 'sourceDocumentDeletedOrNoLongerMatching' \| 'never'` |
| `EvolutionConfig` | the option [`evolution`](./reactive-task-options.md#evolution) |
| `ReactiveTaskStatus` | `'pending' \| 'processing' \| 'processing_dirty' \| 'completed' \| 'failed'` |
| `PaginationOptions` | `{ limit?: number; skip?: number; sort?: { field: keyof ReactiveTaskRecord; direction: 1 \| -1 } }` |
| `PagedResult<T>` | `{ items: T[]; total: number; limit: number; offset: number }` |
| `DocumentFilter<T>` | type of a `filter`: the `Filter<T>` of the driver, and an `_id` of any type if `T` does not say it |
| `UntypedDocumentFilter`, `AnyIdDocumentFilter<T>` | the parts of `DocumentFilter<T>` for documents without a type, or without a type of the `_id` |
| `ReactiveTaskCaller` | the option [`reactiveTaskCaller`](./init-options.md#wrap-every-run) |
| `ReactiveTaskFilter` | `({ task }: { task: string }) => boolean`, the option [`reactiveTaskFilter`](./init-options.md#choose-the-tasks-of-an-instance) |
| `ReactiveTaskSchedulerOptions` | the options of `init()` for reactive tasks |
| `PrometheusClient` | the option `monitoring.client`: the module of `@prometheus-io/client` or `prom-client` |
| `PrometheusRegistry` | `{ readonly contentType: string; metrics(): Promise<string> }` |

`ReactiveTaskRecord` is the document that Mongodash stores for one task and one source document in `<collection>_tasks`. [The task record](../reactive-tasks/core-concepts.md#the-task-record) explains the fields. The record has more fields than these, which are internal and can change in any version.

```typescript
interface ReactiveTaskRecord<T = Document> {
    _id: string | ObjectId;
    task: string;
    sourceDocId: WithId<T>['_id'];
    status: ReactiveTaskStatus;
    attempts: number;
    nextRunAt: Date | null;
    dueAt: Date;
    createdAt: Date;
    updatedAt: Date;
    startedAt?: Date | null;
    completedAt?: Date | null;
    firstErrorAt?: Date | null;
    lastError?: string | null;
    lastFinalizedAt?: Date | null;
    lastSuccess?: { at: Date; durationMs: number } | null;
    executionHistory?: { at: Date; status: 'completed' | 'failed'; durationMs: number; error?: string }[];
}
```

## Cron tasks

A [cron task](../cron-tasks.md) runs at fixed times or after a pause, on one instance at a time. These functions need no replica set.

### `cronTask()`

```typescript
cronTask(taskId: string, interval: Interval, task: () => Promise<unknown> | void): Promise<void>
```

Registers a task and starts running it, unless `runCronTasks` is `false` or the tasks were stopped. The first run comes one interval later. If the database already knows the id, for example after a restart, the stored time applies.

The interval is a number of milliseconds, a duration such as `'5m'`, or a cron expression with the prefix `CRON `, such as `'CRON 0 3 * * *'`. It can also be a function that returns one of these or a `Date`. [Intervals](../cron-tasks.md#intervals) has the details.

Await the call. It rejects for a wrong interval, an id that this process already uses, a `task` that is not a function, and a failed write. A call before `init()` waits until `init()` has succeeded, so do not await it before you call `init()`.

### `runCronTask()`

```typescript
runCronTask(taskId: string): Promise<void>
```

Runs a task in this process as soon as a worker is free and waits for its end. It ignores `cronTaskFilter` and works with `runCronTasks: false`, so it suits [tests](../testing.md).

It rejects with the error of the task, which `onError` does not get then. It also rejects if the task is not registered in this process, if it is already running on another worker or instance, and if `stopCronTasks()` comes before the start. Inside a cron task it always rejects; use `scheduleCronTaskImmediately()` there. A second call on an instance with one worker does not reject: it waits, and then the task runs once more.

### `scheduleCronTaskImmediately()`

```typescript
scheduleCronTaskImmediately(taskId: string): Promise<void>
```

Requests a run as soon as possible, on any instance that has registered the task. The promise resolves when the request is stored and does not wait for the run. An idle instance picks it up within about 5 seconds. A call during a run leads to one more run afterwards.

It rejects with `statusCode: 404` if the database has no task with this id. In 2.x the function was also exported as `triggerCronTask`; 3.0 has only this name.

### `startCronTasks()`

```typescript
startCronTasks(): void
```

Lets the registered tasks run on their own on this instance. You need it only after `stopCronTasks()` or with `runCronTasks: false`.

### `stopCronTasks()`

```typescript
stopCronTasks(): Promise<void>
```

Starts no further task on its own and resolves when the running ones have ended and their results are stored. It never rejects, and it has no time limit for running tasks. Inside a cron task it resolves immediately. A call before `init()` has no effect.

### `getCronTasksList()`

```typescript
getCronTasksList(query?: CronTaskQuery): Promise<CronPagedResult<CronTaskRecord>>
```

Lists the cron tasks that are registered in this process, with their next run and their last runs. The result is `{ items, total, limit, offset }`. [List cron tasks](../cron-tasks.md#list-cron-tasks) has examples.

| Field of `query` | Type | Default | Meaning |
| :--- | :--- | :--- | :--- |
| `filter` | `string` | none | A regular expression for the id. It ignores upper and lower case. |
| `limit` | `number` | `50` | Largest number of tasks. |
| `skip` | `number` | `0` | Tasks to leave out first. |
| `sort` | `{ field, direction }` | `{ field: 'nextRunAt', direction: 1 }` | `'_id'`, `'nextRunAt'`, `'lastRun'`, `'lockedTill'` or `'runImmediately'` |

An item has this shape:

```typescript
interface CronTaskRecord {
    _id: string;
    status: CronTaskStatus;
    nextRunAt: Date;
    runImmediately: boolean;
    lockedTill: Date | null;
    lastRun: CronTaskRun | null;
    lastRuns: CronTaskRun[];
    isRegistered: boolean;
}

interface CronTaskRun {
    startedAt: Date;
    finishedAt: Date | null;
    error: string | null;
    durationMs?: number;
}
```

`status` is `'running'`, `'scheduled'` after a request by hand, `'failed'` if the last run had an error, or `'idle'`. The type `CronTaskStatus` also contains `'locked'`, which is not returned. `lastRuns` holds at most 5 runs, the newest first. A `finishedAt` of `null` means that the run is not over, or that its process died.

### `getRegisteredCronTaskIds()`

```typescript
getRegisteredCronTaskIds(): string[]
```

Returns the ids of the cron tasks that are registered in this process, sorted by name. It does not ask the database.

### Types of cron tasks

| Type | Definition |
| :--- | :--- |
| `Interval` | `ScalarInterval \| IntervalFunction` |
| `ScalarInterval` | `number \| string` |
| `StaticInterval` | `ScalarInterval \| Date` |
| `IntervalFunction` | `() => StaticInterval \| Promise<StaticInterval>` |
| `TaskFunction` | `() => Promise<unknown> \| void` |
| `TaskId` | `string` |
| `CronTaskFilter` | `({ taskId }: { taskId: string }) => boolean`, the option [`cronTaskFilter`](./init-options.md#choose-the-tasks-of-an-instance) |
| `CronTaskCaller` | the option [`cronTaskCaller`](./init-options.md#wrap-every-run) |
| `CronTaskQuery`, `CronPagedResult<T>` | argument and result of `getCronTasksList()` |
| `CronTaskRecord`, `CronTaskRun`, `CronTaskStatus` | an item of the list, one run, and the status |

## Locks

A [lock](../with-lock.md) lets one caller at a time run a piece of code, across all instances.

### `withLock()`

```typescript
withLock<T>(key: LockKey, callback: LockCallback<T>, options?: WithLockOptions): Promise<T>
```

Runs the callback while no other call with the same key runs, and returns its result. All times are in milliseconds: `maxWaitForLock` (3000), `startingDelay` (50) and `expireIn` (15000).

It rejects with `LockAlreadyAcquiredError` if the lock is not free within `maxWaitForLock`, and the callback does not run then. An error of the callback or of the driver rejects the call as it is. A wrong key or option rejects with a `TypeError`. A call with the same key inside the callback waits for itself and fails.

### `LockAlreadyAcquiredError`

```typescript
class LockAlreadyAcquiredError extends Error {
    readonly key: LockKey;
}
```

Its message is `The lock is already acquired.`, and `key` is the key of the call that gave up.

### `isLockAlreadyAcquiredError()`

```typescript
isLockAlreadyAcquiredError(err: unknown, key?: LockKey): boolean
```

Returns `true` for a `LockAlreadyAcquiredError`. With a `key`, it returns `true` only for the error of this lock, which matters when the callback itself uses other locks.

### Types of locks

| Type | Definition |
| :--- | :--- |
| `LockKey` | `string \| number \| ObjectId` |
| `LockCallback<T>` | `() => Promise<T>` |
| `WithLockOptions` | `{ maxWaitForLock?: number; startingDelay?: number; expireIn?: number }` |

## Transactions

[Transactions](../with-transaction.md) store several writes together or not at all. They need a replica set or a sharded cluster.

### `withTransaction()`

```typescript
withTransaction<T>(callback: (session: ClientSession) => Promise<T>): Promise<T>
```

Runs the callback in a transaction, commits it and returns the result of the callback. Pass the `session` to every operation in it. An error of the callback aborts the transaction and rejects the call. The driver can call the callback more than once, so put calls to other services into a post-commit hook.

### `registerPostCommitHook()`

```typescript
registerPostCommitHook(session: ClientSession, hook: PostCommitHook): void
```

Runs the hook after the commit of a `withTransaction()` of Mongodash. All hooks start together, and `withTransaction()` returns when all of them have ended. An error of a hook goes to `onError` and changes nothing else.

It throws if the hook is not a function, if no transaction is active in the session, and for a session that `withTransaction()` of Mongodash did not create. `PostCommitHook` is `() => void | Promise<void>`.

## Batch processing

[Batch processing](../process-in-batches.md) reads many documents and handles the results in groups.

### `processInBatches()`

```typescript
processInBatches<TDoc extends Document, TOp>(
    collection: Collection<TDoc>,
    queryOrPipeline: Filter<TDoc> | Document[],
    transform: (doc: TDoc) => TOp | TOp[] | null | undefined | Promise<TOp | TOp[] | null | undefined>,
    executeBatch: (ops: TOp[]) => Promise<void>,
    options?: ProcessInBatchesOptions,
): Promise<ProcessInBatchesResult>
```

Calls `transform` for each document that the query or the aggregation pipeline gives, one after another, and `executeBatch` for every `batchSize` results. `null` and `undefined` leave a document out, and a list gives several results. An error rejects the call and stops the job; results that are collected but not executed are lost.

| Name | Type | Default | Meaning |
| :--- | :--- | :--- | :--- |
| `batchSize` | `number` | `1000` | Number of results for one `executeBatch`. |
| `shouldStop` | `() => boolean \| Promise<boolean>` | none | Asked before each document. After `true`, the collected results are still executed. |
| `collation` | `CollationOptions` | that of the collection | Collation of the query. |

These are the `ProcessInBatchesOptions`. The `ProcessInBatchesResult` is `{ processedDocuments: number; operationsPerformed: number }`.

## Dashboard

The [dashboard](../dashboard.md) shows the tasks of this process in the browser and has an [HTTP API](./dashboard-api.md).

### `serveDashboard()`

```typescript
serveDashboard(req: IncomingMessage, res: ServerResponse, options?: ServeDashboardOptions): Promise<boolean>
```

Answers a request for the dashboard or its API, with the native request and response of Node.js. It returns `true` if the request is answered, and `false` if your app has to answer it. It has no login, so [protect it](../dashboard.md#protect-it).

| Field of `ServeDashboardOptions` | Type | Default | Meaning |
| :--- | :--- | :--- | :--- |
| `ui` | `boolean` | `true` | `false` serves only the API. |
| `dashboardPath` | `string` | files of the package | Directory with the page. A [bundled app](../dashboard.md#bundled-applications) needs it. |
| `frameAncestors` | `readonly string[] \| 'any'` | the same origin | Origins that may show the page in a frame. |

### `OperationalTaskController`

This class does the work behind the dashboard. Its constructor needs `_scheduler`, an internal object that can change in any version, so your code should use `getReactiveTasks()`, `retryReactiveTasks()`, `getCronTasksList()`, `scheduleCronTaskImmediately()` or the HTTP API.

## Event codes

Each event that `onInfo` gets has one of these strings in its field `code`. Compare it with the constant. [Events of onInfo](./events.md) explains when each event is sent and which fields it has.

| Constant | Value |
| :--- | :--- |
| `CODE_CRON_TASK_STARTED` | `'cronTaskStarted'` |
| `CODE_CRON_TASK_FINISHED` | `'cronTaskFinished'` |
| `CODE_CRON_TASK_FAILED` | `'cronTaskFailed'` |
| `CODE_CRON_TASK_SCHEDULED` | `'cronTaskScheduled'` |
| `CODE_CRON_TASK_LOCK_LOST` | `'cronTaskLockLost'` |
| `CODE_REACTIVE_TASK_INITIALIZED` | `'reactiveTaskInitialized'` |
| `CODE_REACTIVE_TASK_STARTED` | `'reactiveTaskStarted'` |
| `CODE_REACTIVE_TASK_FINISHED` | `'reactiveTaskFinished'` |
| `CODE_REACTIVE_TASK_FAILED` | `'reactiveTaskFailed'` |
| `CODE_REACTIVE_TASK_LOCK_LOST` | `'reactiveTaskLockLost'` |
| `CODE_REACTIVE_TASK_RUN_LOST` | `'reactiveTaskRunLost'` |
| `CODE_REACTIVE_TASK_YIELDED` | `'reactiveTaskYielded'` |
| `CODE_REACTIVE_TASK_THREW_AFTER_COMPLETION` | `'reactiveTaskThrewAfterCompletion'` |
| `CODE_REACTIVE_TASK_DEFER_IGNORED` | `'reactiveTaskDeferIgnored'` |
| `CODE_REACTIVE_TASK_PLANNER_STARTED` | `'reactiveTaskPlannerStarted'` |
| `CODE_REACTIVE_TASK_PLANNER_STOPPED` | `'reactiveTaskPlannerStopped'` |
| `CODE_REACTIVE_TASK_PLANNER_STREAM_ERROR` | `'reactiveTaskPlannerStreamError'` |
| `CODE_REACTIVE_TASK_PLANNER_RECONCILIATION_STARTED` | `'reactiveTaskPlannerReconciliationStarted'` |
| `CODE_REACTIVE_TASK_PLANNER_RECONCILIATION_FINISHED` | `'reactiveTaskPlannerReconciliationFinished'` |
| `CODE_REACTIVE_TASK_LEADER_LOCK_LOST` | `'reactiveTaskLeaderLockLost'` |
| `CODE_REACTIVE_TASK_CLEANUP` | `'reactiveTaskCleanup'` |
| `CODE_REACTIVE_TASK_CLEANUP_SCHEDULED` | `'reactiveTaskCleanupScheduled'` |
| `CODE_REACTIVE_TASK_LEGACY_MIGRATION` | `'reactiveTaskLegacyMigration'` |
| `CODE_MANUAL_TRIGGER` | `'manualTrigger'` |

## mongodash/testing

These helpers make tests of reactive tasks fast and precise. They see only the tasks that are registered in the process of the test. Import them from `mongodash/testing`; `mongodash` itself does not export them. [Test your tasks](../testing.md) shows complete tests. All times are in milliseconds.

### `waitUntil()`

```typescript
waitUntil(condition: () => boolean | Promise<boolean>, options?: WaitUntilOptions): Promise<void>
```

Calls the condition until it returns `true`. An error in the condition means "not yet". After the timeout it rejects, and if the last check has failed, its error is in `cause`.

| Field of `WaitUntilOptions` | Default | Meaning |
| :--- | :--- | :--- |
| `timeoutMs` | `10000` | How long to wait before the call rejects. |
| `pollIntervalMs` | `50` | Pause between two checks. |
| `stabilityDurationMs` | `0` | How long the condition must stay true. |

### `waitUntilReactiveTasksIdle()`

```typescript
waitUntilReactiveTasksIdle(options?: WaitUntilReactiveTasksIdleOptions): Promise<void>
```

Waits until every change is planned and no task runs or is due. A retry or a delay that ends later than the timeout does not count. It takes the options of `waitUntil()`, here with a `stabilityDurationMs` of `200`, and a `whitelist` of `WhitelistRule` objects. The promise rejects after the timeout and says what it was waiting for.

### `assertNoReactiveTaskErrors()`

```typescript
assertNoReactiveTaskErrors(options: AssertNoReactiveTaskErrorsOptions): Promise<void>
```

Rejects with a list of all runs that have failed since a given time. It reads the stored history, which holds the last 5 runs of each record by default. It does not see an error that a handler threw after `markCompleted()`.

| Field of `AssertNoReactiveTaskErrorsOptions` | Type | Default | Meaning |
| :--- | :--- | :--- | :--- |
| `since` | `Date` | required | The time when the test started. |
| `whitelist` | `WhitelistRule[]` | all tasks | Only these tasks count. |
| `excludeErrors` | `(string \| RegExp)[]` | `[]` | Errors to ignore. A string is the whole message, a `RegExp` a part of it. |

### `configureForTesting()`

```typescript
configureForTesting(options?: ConfigureForTestingOptions): void
```

Shortens the waiting times of all reactive tasks in this process. Call it once, before or after the registration of the tasks. It does not change retry pauses or cron tasks.

| Field of `ConfigureForTestingOptions` | Default | Meaning |
| :--- | :--- | :--- |
| `debounce` | `10` | The `debounce` of all tasks. |
| `minPollMs` | `10` | Shortest pause between two checks of a worker for tasks. |
| `minBatchIntervalMs` | `10` | Shortest time for which the leader collects changes. |

### `resolveWhitelistFilter()`

```typescript
resolveWhitelistFilter(
    whitelist: WhitelistRule[],
    sourceCollection: Pick<Collection<Document>, 'collectionName' | 'find'>,
): Promise<WhitelistResolution>
```

Finds out which task records of one collection the rules select. The helpers above use it, and you need it only for a helper of your own.

### Types of the test helpers

| Type | Definition |
| :--- | :--- |
| `WhitelistRule` | `{ collection: string; task?: string; filter?: DocumentFilter<Document> }`. A task counts if one rule selects it. |
| `WhitelistResolution` | `'skip'` for no task, `'matchAll'` for all tasks, or a query for the task records |
| `DocumentFilter`, `AnyIdDocumentFilter`, `UntypedDocumentFilter` | the same types as in `mongodash` |

A rule with a mistyped collection or task name selects nothing, and no error tells you.

Both entry points also export the type `ReactiveTaskScheduler`. It is internal: declaration files need its name, and your code should not use it.
