---
description: Every option of init() with its type, default and allowed values, and one table of all time values in Mongodash.
---

# Options of init()

`init(options)` connects Mongodash to MongoDB and holds every setting that belongs to the whole process. Call it once, before the other functions; only `cronTask()` can be called earlier. One of `uri` and `mongoClient` is required. Everything else has a default.

```typescript
import { init } from 'mongodash';

await init({
    uri: 'mongodb://localhost:27017/shop?replicaSet=rs0',
    onError: (error) => logger.error(error),
    onInfo: (event) => logger.info(event),
});
```

`init()` checks all options before it does anything. Since 3.0 it throws for a name that it does not know, with a hint for a likely typo, and for a value that cannot work. After such a mistake or a failed connection you can call it again. After a success, the next call throws `init method can be called only once.`

`undefined` and `null` mean that an option is not given. An option of the type `number` also accepts a string, such as `'5'` from an environment variable. An option that takes `true` or `false` refuses the strings `'true'` and `'false'`, so compare the variable yourself: `runCronTasks: process.env.RUN_CRON !== 'false'`.

## All options

| Option | Type | Default | Meaning |
| :--- | :--- | :--- | :--- |
| [`uri`](#uri) | `string` | required, or `mongoClient` | Connection string with the name of your database. |
| [`mongoClient`](#mongoclient) | `MongoClient` | required, or `uri` | Your own client. |
| [`clientOptions`](#clientoptions) | `MongoClientOptions` | none | Options of the driver, together with `uri`. |
| [`onError`](#onerror-and-oninfo) | `(error: Error) => void` | `console.error` | Gets the errors that none of your calls can throw. |
| [`onInfo`](#onerror-and-oninfo) | `(event) => void` | prints the message | Gets events, such as the start of a run. |
| [`taskCaller`](#wrap-every-run) | `TaskCaller` | `(task) => task()` | Wraps every run of a cron or reactive task. |
| [`runCronTasks`](#runcrontasks) | `boolean` | `true` | Whether cron tasks start on their own on this instance. |
| [`cronTaskConcurrency`](#crontaskconcurrency) | `number` above 0 | `1` | How many cron tasks this instance runs at the same time. |
| [`cronTaskFilter`](#choose-the-tasks-of-an-instance) | `({ taskId }) => boolean` | all tasks | Chooses the cron tasks that run on this instance. |
| [`cronTaskCaller`](#wrap-every-run) | `CronTaskCaller` | `taskCaller` | Wraps cron tasks instead of `taskCaller`. |
| [`cronExpressionParserOptions`](#cronexpressionparseroptions) | `object` | `{}` | Time zone of all cron expressions: `{ tz: 'Europe/Prague' }`. |
| [`reactiveTaskConcurrency`](#reactivetaskconcurrency) | `number` from 0 | `5` | How many reactive tasks this instance runs at the same time. |
| [`reactiveTaskFilter`](#choose-the-tasks-of-an-instance) | `({ task }) => boolean` | all tasks | Chooses the reactive tasks that run on this instance. |
| [`reactiveTaskCaller`](#wrap-every-run) | `ReactiveTaskCaller` | `taskCaller` | Wraps reactive tasks instead of `taskCaller`. |
| [`visibilityTimeoutMs`](#visibilitytimeoutms) | `number` of ms above 0 | `60000` | How long a reactive task stays locked after its process has died. |
| [`reactiveTaskCleanupInterval`](#reactivetaskcleanupinterval) | `number \| string` | `'24h'` | How often old task records are deleted. |
| [`globalsCollection`](#globalscollection) | `string \| Collection` | `'_mongodash_globals'` | Where the instances elect the leader. Each app needs its own. |
| [`instanceId`](#instanceid) | `string` | a random id | Name of this process. It must be different in every process. |
| [`monitoring`](#monitoring) | `object` | off | Prometheus metrics of reactive tasks. |
| `collectionFactory` | `CollectionFactory` | none | Deprecated. Replaces collections in tests; any version can remove it. |

The locks of cron tasks and of the leader, the polling and the batching have no options.

## Connection

Mongodash works in one database, the default one of the connection. [Connect to MongoDB](../initialization.md) explains the write concern, the permissions and a database that does not answer.

### `uri`

Mongodash creates a client from this connection string and connects it. `init()` rejects with the driver's error if that fails. Put the name of your database into the string, because the driver uses the database `test` without it. `w=0` is refused: Mongodash needs the answers to its writes.

### `mongoClient`

Give Mongodash a client that your app already has. It must not have the write concern `w: 0`. `init()` sends no request then, so it resolves even if the database is down, and the client does not have to be connected yet. If the database is still down at the first request, such a client stays unusable, and every call fails with `Topology is closed` until you call `client.connect()`. `uri` and `mongoClient` together throw.

Reactive tasks refuse a client from another major version of the package `mongodb`. [A client from mongoose or another package](../initialization.md#a-client-from-mongoose-or-another-package) shows what to do.

Mongodash never closes a client, neither yours nor its own. Close it with `getMongoClient().close()` after [the tasks have stopped](../production.md#stop-before-the-process-ends).

### `clientOptions`

These are the options that the constructor of `MongoClient` takes, such as `{ maxPoolSize: 20 }`. They work only with `uri`; with a ready `mongoClient`, `init()` throws. Driver options directly in `init()` also throw.

## Errors and events

None of your calls waits for the work in the background, so Mongodash reports its errors and events to two functions for the whole process.

### `onError` and `onInfo`

`onError` always gets an `Error`. If a handler throws another value, that value is in `cause`. The error of a failed task arrives as it was thrown. It does not contain the name of the task, which is in the event of `onInfo`.

`onInfo` gets objects with a `message`, a `code` and more fields that depend on the code. The default prints the message with `console.log`. An event with a field `error` is also printed with `console.error`.

If one of these two functions throws, nothing stops. The console shows the error, for `onInfo` only the first one. [Errors and events](../error-handling.md) shows what to log and when to alert, and [Events of onInfo](./events.md) lists all codes.

## Cron tasks

These options apply only to the current instance. [Cron tasks](../cron-tasks.md) explains the tasks themselves.

### `runCronTasks`

With `false`, no cron task starts on its own on this instance until you call `startCronTasks()`. The tasks can still be registered, listed and run by hand with `runCronTask()`. Use it for tests, or for processes that only serve requests.

### `cronTaskConcurrency`

An instance runs one cron task at a time by default, so a long task delays the others, and a task that hangs blocks them. A higher number lets several different tasks run in parallel. The same task still runs only once at a time. Fractions are rounded down, but not below 1. `0` is refused: use `runCronTasks: false`.

### `cronExpressionParserOptions`

`tz` is the time zone of every cron expression in Mongodash: in cron tasks and, since 3.0, in `reactiveTaskCleanupInterval` and in the [retry policy `cron`](./reactive-task-options.md#retrypolicy). Without it, the time zone of the process counts, which is UTC in most containers. A name that does not exist throws, and so does the frequent mistake `timezone`.

```typescript
import { init } from 'mongodash';

await init({
    uri: 'mongodb://localhost:27017/shop?replicaSet=rs0',
    cronExpressionParserOptions: { tz: 'Europe/Prague' },
});
```

The other options of [cron-parser](https://www.npmjs.com/package/cron-parser) apply to cron tasks alone. `endDate` is refused. `hashSeed` gives all cron tasks the same value for `H` in an expression, which is usually not what you want.

## Reactive tasks

These options have an effect only in a process that calls `startReactiveTasks()`.

### `reactiveTaskConcurrency`

This is the number of workers in this instance. There is no limit for all instances together, so 4 instances with the default run up to 20 tasks in parallel. Fractions are rounded down, but not below 1.

With `0`, the instance runs no reactive tasks, but it can still be the leader that plans them for the others. Such a leader has no workers to wake, so new tasks start up to about 10 seconds later. In a [rolling deploy](../reactive-tasks/evolution.md#rolling-deploys), update the instances with workers first.

### `visibilityTimeoutMs`

A worker locks a task for this time and renews the lock while the handler runs, every fifth of it. The value therefore does not limit the handler. It says how long a task waits after its process has died, one minute by default, before another worker runs it again.

Raise it if handlers block the event loop for long, or if a [transaction needs more than about 45 seconds](../reactive-tasks/handlers.md#save-the-work-and-the-completion-together) after `markCompleted()`. A lower value repeats a lost run earlier, but then a short pause of the process or the database is enough to lose the lock, and two runs can overlap.

### `reactiveTaskCleanupInterval`

The leader deletes the records that the [`cleanupPolicy`](./reactive-task-options.md#cleanuppolicy) of their task allows, once in this interval. It takes milliseconds, a duration such as `'12h'`, or a cron expression with the prefix `CRON `, such as `'CRON 0 3 * * *'`. The [first cleanup](../reactive-tasks/policy-cleanup.md#the-first-cleanup) comes one interval after the first start.

### `globalsCollection`

The instances of one app coordinate their reactive tasks in this collection: who leads, how far the changes are read, and the totals of the metrics. Give it a name or a `Collection`.

> [!WARNING]
> Two different apps in one database need two different names here. With the same name they elect one leader together, and the leader plans only the tasks that it has registered itself. Changes for the tasks of the other app then start nothing.

[Several apps on one database](../production.md#several-apps-on-one-database) has the whole setup. The names `cronTasks`, `locks` and `<collection>_tasks` cannot be changed.

### `instanceId`

This is the name of the process in the election of the leader. The random default is right for most apps. A name of your own must be different in every running process, for example `` `worker-${process.env.HOSTNAME}-${process.pid}` ``.

If two processes have the same id, the one that starts later takes the lead away from the other. Never use a constant or the name of the app. A number is accepted and becomes a string; an object such as an `ObjectId` throws, so write `id.toHexString()`.

## Choose the tasks of an instance

`cronTaskFilter` and `reactiveTaskFilter` leave out tasks that this instance should not run. They answer `true` for a task that may run here. In this example, only the processes that were started for invoices send them:

```typescript
import { init } from 'mongodash';

const isInvoiceWorker = process.env.ROLE === 'invoices';

await init({
    uri: 'mongodb://localhost:27017/shop?replicaSet=rs0',
    reactiveTaskFilter: ({ task }) => task !== 'send-invoice' || isInvoiceWorker,
    cronTaskFilter: ({ taskId }) => taskId !== 'monthly-report' || isInvoiceWorker,
});
```

**Register every reactive task in every process that calls `startReactiveTasks()`, even if its filter leaves the task out.** The filter decides where a task runs. The leader plans all tasks, but only those that it has registered itself, and any of these processes can be the leader.

A worker asks the filter each time it looks for work, so the answer can change, for example with the time of day. A task that no instance accepts waits until one does.

The filter has to answer immediately with `true` or `false`. A promise throws a `TypeError` in `reactiveTask()` or `cronTask()`, because it would count as `true`. Load what the filter needs before you call `init()`. If a filter throws for a task, this instance does not run that task, and `onError` gets a report, at most once per hour.

`runCronTask()` ignores the `cronTaskFilter`. A run that you request with `scheduleCronTaskImmediately()` or in the dashboard respects it.

## Wrap every run

A caller is a function around each run of a task. It is the place for a context that everything inside the run can read, such as an id for the logs:

```typescript
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { init } from 'mongodash';

const runContext = new AsyncLocalStorage<{ correlationId: string }>();

// Call this in your logger
export const getCorrelationId = () => runContext.getStore()?.correlationId;

await init({
    uri: 'mongodb://localhost:27017/shop?replicaSet=rs0',
    taskCaller: (task) => runContext.run({ correlationId: randomUUID() }, task),
});
```

`onError` gets the error of a failed task inside the same context, so it can also log the id. The event `CODE_REACTIVE_TASK_FAILED` is sent after the run and has no context.

`taskCaller` wraps cron tasks and reactive tasks. `cronTaskCaller` and `reactiveTaskCaller` replace it for their kind of tasks.

**A caller must call the task once and return its promise.** To do something afterwards, write `const result = await task();` and end with `return result;`. If the caller never calls the task, the run fails with `The task caller ended without calling the task '...'. To leave tasks out, use a task filter.`

A caller cannot hide a failure: an error of the handler counts even if the caller catches it, which is new in 3.0. An error of the caller itself, even after the handler has ended well, makes the run of a reactive task fail, and the task is repeated as its `retryPolicy` says. The promise of a failed cron task does not reject in the caller at all, so log errors in `onError`.

A time limit in the caller ends the run but not your code. When the caller rejects, a reactive task has failed and is repeated as its `retryPolicy` says, and a cron task can start again within 5 minutes. The handler of the first run keeps working in the meantime, so stop its work yourself, for example with an `AbortSignal`.

## `monitoring`

Without this option the metrics are off, which has been the default since 3.0. With it, `enabled` is required: `monitoring: {}` throws. [Metrics and alerts](../reactive-tasks/monitoring.md) explains the modes and the setup of Prometheus.

| Option | Type | Default | Meaning |
| :--- | :--- | :--- | :--- |
| `enabled` | `boolean` | required | Turns the metrics on or off. |
| `client` | the whole client module | the installed one | `@prometheus-io/client` or `prom-client`. The first one is used if both are installed. |
| `scrapeMode` | `'cluster' \| 'local'` | `'cluster'` | A response contains the counts of all instances, or only those of the instance that answers. |
| `pushIntervalMs` | `number`, 1 to 2147483647 | `60000` | How often an instance saves its counts. Only in the mode `'cluster'`. |
| `readPreference` | see below | `'secondaryPreferred'` | Where the queries for queue depth and lag read. |

`readPreference` is one of `'primary'`, `'primaryPreferred'`, `'secondary'`, `'secondaryPreferred'` and `'nearest'`. Use the same `monitoring` options in every instance. If no client can be loaded, `startReactiveTasks()` reports it to `onError` and the tasks run without metrics.

## Time values

A number always means milliseconds. Some options also accept a duration as a string, but the options of `withLock()` and the names that end with `Ms` do not. This table covers the whole library:

| Option | String such as `'5s'` | Milliseconds | Something else |
| :--- | :--- | :--- | :--- |
| Interval of `cronTask()` | yes | yes, above 0 | `'CRON 0 3 * * *'`, or a function |
| `reactiveTaskCleanupInterval` | yes | yes, above 0 | `'CRON 0 3 * * *'` |
| `debounce` | yes | yes, from 0 | |
| `cleanupPolicy.keepFor` | yes | yes, from 0 | `Infinity` never deletes the records |
| `min`, `max` in `retryPolicy` | yes | yes, from 0 | |
| `interval`, `intervals`, `maxDuration` in `retryPolicy` | yes | only from JavaScript | The TypeScript types allow only strings. |
| `expression` in `retryPolicy` | no | no | A cron expression without the prefix: `'0 3 * * *'` |
| `visibilityTimeoutMs` | no | yes, above 0 | |
| `monitoring.pushIntervalMs` | no | yes, from 1 | |
| `maxWaitForLock` of `withLock()` | no | yes, from 0 | `Infinity` waits as long as needed |
| `startingDelay` and `expireIn` of `withLock()` | no | yes | |
| `deferCurrent()`, `throttleAll()` | no | yes, at most 10 years | A `Date` |
| Helpers of `mongodash/testing` | no | yes | `since` is a `Date` |

The function for a cron interval returns milliseconds, a string or a `Date`.

A duration string consists of numbers with units, such as `'500ms'`, `'1.5h'` or `'1h 30m'`. The units are `ms`, `s`, `m`, `h`, `d`, `w`, `mo` and `y`, and long names such as `10 minutes` also work. A month is 30.4 days and a year is 365 days. A number without a unit such as `'90'`, a comma as in `'1,5h'`, and `'1M'`, which could mean minutes or months, throw.

The prefix `CRON ` distinguishes an expression from a duration, so it is needed where both are possible. In `retryPolicy` the `type: 'cron'` already says this, and the prefix throws there. An expression has 5 fields, or 6 when it starts with seconds. Names such as `@daily` work.
