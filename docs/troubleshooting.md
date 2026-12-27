---
description: Error messages and symptoms of Mongodash with their causes and fixes, for reactive tasks, cron tasks, locks, the dashboard and tests.
---

# Troubleshooting

Search this page for the text of your error message, or choose the symptom in the table. The texts in `code` are exact parts of the messages; names in them, such as `sync-stock`, are examples.

| You see | Section |
| :--- | :--- |
| A reactive task never runs for a document | [A reactive task does not run](#a-reactive-task-does-not-run) |
| The same document is handled about once per second | [A reactive task runs without end](#a-reactive-task-runs-without-end) |
| A deploy sends e-mails for old documents | [A task runs for all old documents](#a-task-runs-for-all-old-documents) |
| A handler ran twice for one change | [At least once](./guarantees.md#at-least-once) |
| A state of a document was never handled | [States can be skipped](./guarantees.md#states-can-be-skipped) |
| Runs start up to 10 seconds late | [A task starts some seconds late](#a-task-starts-some-seconds-late) |
| A task is `completed`, but its work is not done | [Tasks end without their work](#tasks-end-without-their-work) |
| The next run is far in the future | [A task waits although its time has come](#a-task-waits-although-its-time-has-come) |
| A cron task does not run, or runs at the wrong hour | [Cron tasks and locks](#cron-tasks-and-locks) |
| A job runs once on every instance | [A job under a lock runs several times](#a-job-under-a-lock-runs-several-times) |
| A call rejects when the app starts | [Errors at the start](#errors-at-the-start) |
| `onError` gets a message that you do not know | [Reports in onError](#reports-in-onerror) |
| The dashboard is blank or answers `403` or `415` | [Dashboard](#dashboard) |
| Jest hangs, or every test times out | [Tests](#tests) |

If nothing here fits, set [`onError` and `onInfo`](./error-handling.md) first. They tell you most of what goes wrong in the background.

## Reactive tasks

These problems are often silent: no call rejects, and `onError` gets nothing.

### A reactive task does not run

Look at the task record of a document that should have been handled. Do this in a process that has registered the task; elsewhere the call rejects with `Task 'send-invoice' not found in registry.` The [dashboard](./dashboard.md) shows the same data.

```typescript
import { getReactiveTasks } from 'mongodash';

const { items } = await getReactiveTasks({ task: 'send-invoice', sourceDocFilter: { _id: orderId } });
console.log(items[0]?.status, items[0]?.nextRunAt, items[0]?.attempts, items[0]?.lastError);
```

| You find | Cause |
| :--- | :--- |
| No record | The change was never planned. The first list below has the reasons. |
| `pending`, `nextRunAt` in the past | No worker is free or allowed to run it, for a reason in the second list. |
| `pending`, `nextRunAt` in the future | It waits for its `debounce`, for the next attempt or for a delay. |
| `processing` for a long time | The handler is still working, or waits for something without a [time limit](./reactive-tasks/handlers.md#set-time-limits). |
| `completed` | The task has run for this state, or the run [was skipped](#tasks-end-without-their-work). |
| `failed` | No attempt is left. `lastError` has the reason. [Retry it](./reactive-tasks/management.md) after the fix. |

If there is no record, check these points:

1. `startReactiveTasks()` was called and has not rejected. Reactive tasks do not start on their own, although cron tasks do.
2. `db.orders.find(filter)` returns the document. An event counts only if the document matches after the change.
3. The filter does not wait for a time. The moment when `dueAt` passes is not a change to the document, so `{ $expr: { $lte: ['$dueAt', '$$NOW'] } }` starts nothing at that moment. Use [`deferCurrent()`](./reactive-tasks/flow-control.md) or a [cron task](./cron-tasks.md).
4. The app writes to the database that Mongodash watches, the default one of the connection. If the connection string names no database, the driver uses `test`.
5. The document still exists. A deletion starts no task.
6. `onError` has not reported [a task that nobody plans](#nobody-plans-these-reactive-tasks), [an expression that fails](#mongodb-refuses-some-documents) or [a broken change stream](#the-change-stream-keeps-failing).

If the record is `pending` and its time has passed, one of these is the reason:

- All workers of the instance are busy. There are 5 by default, set with `reactiveTaskConcurrency`, and handlers that wait for a dead service can occupy all of them.
- The instances that run have `reactiveTaskConcurrency: 0`, or their `reactiveTaskFilter` returns `false` for this task.
- The handler has called [`throttleAll()`](./reactive-tasks/flow-control.md#pause-all-runs-of-a-task), which pauses the task on this instance.
- The leader is still in its first [collection scan](./reactive-tasks/reconciliation.md). Its own workers start after that.

A record that is always `pending` with a new `nextRunAt` belongs to a document that changes more often than its `debounce`. Every change to a watched field starts the wait again, without an upper limit. Shorten the `debounce`, or watch fewer fields.

### A reactive task runs without end

The handler changes its own document, and this change starts the task again. With a value that is new each time, such as `updatedAt: new Date()`, the task runs about once per second for each document. Two tasks can also start each other, if each writes new values into a field that the other one watches. Every run is a success, so `onError` gets nothing.

Leave the fields that the handler writes out of the `watchProjection`, or let the document leave the `filter` when the work is done. [Write a safe handler](./reactive-tasks/handlers.md#do-not-start-your-own-task-again) has an example.

> [!WARNING]
> A new `watchProjection` makes the task run once more for nearly every document that matches. If a repeated run would do harm, fix the task with a narrower `filter`, such as `invoicedAt: null`.

A handler that calls `deferCurrent()` in every run also never ends, because delays have no limit. If you need a limit, count the delays in the document.

### A task runs for all old documents

This is what a new task does: it runs for every document that matches its `filter`, including the ones that existed before the task. To leave them out, put a fixed date into the filter: `createdAt: { $gte: new Date('2026-01-15') }`.

To Mongodash, a task with a new name is a new task, and so is one with another `collection`. Old documents also run again after these changes:

- a wider `filter`, for the documents that only the new filter selects
- a new `watchProjection`, for nearly all documents
- a higher `handlerVersion` with `onHandlerVersionChange: 'reprocess_all'`
- task records that somebody has deleted, when the document changes the next time or a scan finds it

To stop these runs, deploy a filter that excludes the old documents. Tasks that already wait then end as skipped, provided that the handler calls `getDocument()`. [Change a deployed task](./reactive-tasks/evolution.md) explains what each change does.

### A task starts some seconds late

A pause of 1 second is normal, because that is the default `debounce`. After that, the leader wakes its own workers immediately, but workers of other instances look for tasks on their own, at least about every 10 seconds. The same is true for the next attempt after an error and for the end of a delay. There is no option for this pause.

So with one instance on your computer, tasks start after about a second, and in production some start up to 10 seconds later. In tests, [`configureForTesting()`](./testing.md) makes the pauses short.

If tasks are later than that, the workers are busy. Compare the [lag and the queue depth](./reactive-tasks/monitoring.md) in the metrics, then raise `reactiveTaskConcurrency` or start more instances. A change stream that reads from a secondary, because of the `readPreference` in the connection string, is as far behind as this secondary.

### Tasks end without their work

A run ends as skipped when `getDocument()` does not find the document in the state that the task was planned for. The task becomes `completed`, `onError` gets nothing, and the message of `CODE_REACTIVE_TASK_FINISHED` contains `(skipped - filter mismatch)`. This is correct if the document has changed or was deleted. If it happens to documents that should be handled, look for one of these causes.

The `filter` contains a status that other code changes before the work is done. An order that is shipped while the invoice service is down no longer matches `{ status: 'paid' }`, so its next attempt is skipped. [Filter by a fact that stays true](./reactive-tasks/filters.md#the-filter-must-hold-until-the-work-is-done), such as `paidAt`.

The `filter` has a value that is calculated at the start of the process, such as `Date.now() - 7 * DAY`. The limit moves with every restart, and waiting tasks fall behind it. Write a fixed date. After the deploy, Mongodash scans the collection and runs the task for the documents that only the new filter selects.

The handler writes a watched field and calls `getDocument()` after that. The document then differs from the planned state. Call `getDocument()` first.

The handler catches an error and does not throw it again. Mongodash sees a success.

Instances have different versions of the task. During a rolling deploy this is normal and the tasks wait for the right instance. After an hour, `onError` gets `Reactive task 'sync-stock' is planned with another filter or watchProjection than this instance has, and no instance with the config of the leader has started such a task for an hour.` Use the same `filter` and `watchProjection` in every instance. For a new `handlerVersion`, the message is `Reactive task 'sync-stock' needs handlerVersion 2, and no instance with it has started such a task for an hour.`

The `filter` or the `watchProjection` gives a different result each time. The report is `Reactive task 'sync-stock' was planned and skipped twice, although the document ... looks unchanged.` A `$function` must not use random numbers or the current time.

### A task waits although its time has come

A wrong clock has probably moved the next run. Mongodash stores the time of the next run of a cron task, of the next attempt and of a delay with the clock of the instance that ended the last run. If that clock was far ahead, for example during the first seconds after the start of a server, the time is far in the future. It stays there when the clock is right again, and nothing reports it.

Compare `nextRunAt` with the time that you expect. For cron tasks, look at the [dashboard](./dashboard.md) or at `getCronTasksList()`. For reactive tasks, list the latest ones first:

```typescript
import { getReactiveTasks } from 'mongodash';

const { items } = await getReactiveTasks({ status: 'pending' }, { sort: { field: 'nextRunAt', direction: -1 }, limit: 20 });
items.forEach(({ task, sourceDocId, nextRunAt }) => console.log(task, sourceDocId, nextRunAt));
```

| What waits | Fix |
| :--- | :--- |
| A cron task | `scheduleCronTaskImmediately('delete-old-carts')` runs it now and then plans the next run again. |
| A reactive task after an error or a delay | `retryReactiveTasks({ task: 'sync-stock', status: 'pending' })` |
| The [cleanup of task records](./reactive-tasks/policy-cleanup.md) | Remove its stored time with the command below, and restart your instances. |

`retryReactiveTasks()` starts all waiting tasks that you select, including the ones that wait for a good reason, and gives them all their attempts again. To fix single records, select them with `_id`.

For the cleanup, run this in `mongosh`. If you have set `globalsCollection`, use its name. The next cleanup then comes one interval later.

```javascript
db.getCollection('_mongodash_globals').updateOne(
    { _id: '_mongodash_planner_state' },
    { $unset: { lastCleanupAt: '', cleanupPlannedAt: '' } },
);
```

If all reactive tasks start late by the same time, the clock of the MongoDB server is ahead of the clocks of your instances by that much. Synchronise the clocks. Locks are safe from one wrong clock; [Clocks](./with-lock.md#clocks) explains why.

In the database itself you can find a `nextRunAt` about 50 years in the past. This is not caused by a wrong clock. Mongodash marks a task this way when it waits for [an instance with another version of the task](./reactive-tasks/evolution.md#rolling-deploys). `getReactiveTasks()` and the dashboard show the real time.

### Documents with unusual values

MongoDB can store values that the Node.js driver cannot read or send, for example after an import from another encoding. Only the tasks of these documents are affected.

| Document | What you see | Fix |
| :--- | :--- | :--- |
| `_id` with text that is not valid UTF-8 | `No reactive task can handle these documents of the collection 'users'` | Store a copy with a valid `_id` and delete the original. |
| Such text in another field | `getDocument()` throws `Invalid UTF-8 string in BSON document` | `getDocument({ enableUtf8Validation: false })` |
| A regular expression that JavaScript does not know, such as `(?i)^acme` | `getDocument()` throws `Invalid regular expression` | `getDocument({ bsonRegExp: true })` |
| `_id: null` on MongoDB older than 8.1 | No task runs, and `onError` reports the document. | Store a copy with another `_id`. |

Without UTF-8 validation, you get the character `U+FFFD` instead of each broken part. `watchedValues` is always read this way, and all regular expressions of the third document are `BSONRegExp` objects there.

## Cron tasks and locks

`getCronTasksList()` and the [dashboard](./dashboard.md) show the next run, the last five runs and the last error of each cron task.

### A cron task does not run

The time of the next run is in the document of the task, in the collection `cronTasks`. If that time has passed, one of these is the reason:

- The instance does not run cron tasks: `runCronTasks` is `false`, `cronTaskFilter` leaves the task out, or `stopCronTasks()` was called.
- Another cron task [occupies the only worker](#a-cron-task-blocks-the-others).
- The process died during the last run. The lock of the task lasts for up to 5 minutes more.

If the time is in the future, but not where you expect it, there are other reasons:

- The task is new. Its first run comes after one interval, not at the registration.
- The interval was changed in the code. The stored time stays, and the new interval applies after the next run. `scheduleCronTaskImmediately()` applies it now.
- The interval counts from the end of a run. A task with `'5m'` that works for 2 minutes starts every 7 minutes. Use a cron expression for fixed times.
- A [wrong clock](#a-task-waits-although-its-time-has-come) has moved it.

If the runs start at the right time, but in another app, both apps use the same task id in one database. They share one schedule, and each planned run happens in only one of them. Give the tasks different ids.

`The cron task 'send-reminders' does not run, because its interval gives no next time` in `onError` means that your interval function has failed. Its error is in `cause`. Mongodash calls the function again after 5 seconds, then after longer pauses of up to 5 minutes.

`cronTaskFilter failed for the task 'send-reminders', so this instance does not run it` means that your filter threw. `reactiveTaskFilter` has the same message.

### A cron task runs at the wrong hour {#a-cron-task-runs-at-a-wrong-hour}

A cron expression uses the time zone of the process, and most containers use UTC. Set the time zone in `init()`. It applies to all cron expressions of Mongodash:

```typescript
import { init } from 'mongodash';

await init({
    uri: 'mongodb://localhost:27017/shop',
    cronExpressionParserOptions: { tz: 'Europe/Prague' },
});
```

The option is called `tz`; `timezone` is refused. The run that is already planned keeps its old time.

### A cron task blocks the others

By default, an instance runs one cron task at a time. A task that takes an hour holds up all others for an hour, and one that waits for a dead service holds them up until the process ends, because Mongodash sets no time limit. Give the calls in the task a time limit. If tasks are long for a good reason, raise `cronTaskConcurrency` in `init()`. One task still does not run twice at the same time.

### A job under a lock runs several times

A lock only makes callers wait for each other. If three instances call `withLock()` at 3:00 and the job is short, it runs three times, one after another. Use a [cron task](./cron-tasks.md) for a job that one instance must do at a planned time. [Locks](./with-lock.md#a-lock-does-not-mean-once) has the details.

### The lock is already acquired

`withLock()` throws `LockAlreadyAcquiredError` with this message if it does not get the lock within `maxWaitForLock`, 3 seconds by default. Either the callback of another caller takes longer, or your own callback calls `withLock()` with the same key again and waits for itself. Raise `maxWaitForLock` in the first case, and remove the inner call in the second. After a crash, the lock is free when `expireIn` is over, 15 seconds by default.

### runCronTask() rejects

| Message | Fix |
| :--- | :--- |
| `It is not possible to call runCronTask inside another running task.` | Call `scheduleCronTaskImmediately()`, which does not wait for the other task. |
| `The task document not found or is locked right now.` | Another worker or instance runs the task now, or its process died during it up to 5 minutes ago. |
| `Cannot run unknown task 'delete-old-carts'.` | Register the task in this process with `cronTask()`. |
| `The cron tasks were stopped before the task 'delete-old-carts' could start.` | `stopCronTasks()` came first. Call `runCronTask()` again. |

`scheduleCronTaskImmediately()` rejects with `No task with id "delete-old-carts" is registered.` if the database has no such task. A request for a task that no running process has registered is accepted and waits.

## Errors at the start

A wrong option or definition rejects before it has any effect, so you can correct it and call the function again.

### init() rejects

| Message | Fix |
| :--- | :--- |
| `init(): unknown options: retryWrites.` | Put options of the driver into `clientOptions`. Correct a typo as the message suggests. |
| `init(): 'runCronTasks' must be true or false, got 'false'.` | Environment variables are strings: write `process.env.RUN_CRON === 'true'`. |
| `init(): 'monitoring' needs 'enabled: true' or 'enabled: false'.` | Add `enabled`. Monitoring has been off by default since 3.0. |
| `init(): 'uri' or 'mongoClient' is required.` | Check that the variable with your connection string is set. |
| `init method can be called only once.` | A process has one connection. Call `init()` in one place and await it elsewhere. |
| `A MongoDB client with the write concern 'w: 0' is not supported` | Remove `w=0`. Mongodash needs the answers to its writes. |
| `MongoServerSelectionError` | MongoDB cannot be reached. By default, the driver tries for 30 seconds before this error. |

If a replica set runs in Docker, `MongoServerSelectionError` often names a host that only the container knows, because the driver connects to the addresses in the configuration of the replica set. Start it with [an address that your app can reach](./initialization.md#a-replica-set-for-local-development).

`The mongodash.init() has to be called first.` comes from any other function. Await `init()` before it. If you do that already, your app may have two copies of the package, which `npm ls mongodash` shows. `init()` prepares only one of them.

### Reactive tasks can only be started when connected to a MongoDB Replica Set

`startReactiveTasks()` rejects with this message on a standalone server and on a sharded cluster, because reactive tasks read the change stream of a replica set. One member is enough: start `mongod` with `--replSet rs0`, then run this once in `mongosh`:

```javascript
rs.initiate({ _id: 'rs0', members: [{ _id: 0, host: '127.0.0.1:27017' }] });
```

There is no way to use reactive tasks on a sharded cluster. Cron tasks and locks work on every kind of deployment. `withTransaction()` needs a replica set or a sharded cluster; on a standalone server MongoDB answers `Transaction numbers are only allowed on a replica set member or mongos`.

### Register all reactive tasks before startReactiveTasks()

The full message is `Task 'send-invoice': register all reactive tasks before startReactiveTasks().` The leader opens one change stream for all tasks, so a task cannot be added while they run. Register everything first and call `startReactiveTasks()` once at the end. After `await stopReactiveTasks()`, you can register more tasks and start again.

### reactiveTask() rejects

| Message | Fix |
| :--- | :--- |
| `Task with name 'send-invoice' already exists.` | The name is registered twice in this process. Every task needs its own name. |
| `Task 'send-invoice': unknown options: filer (did you mean 'filter'?).` | Correct the name of the option. |
| `Invalid duration format for 'debounce': '500' is not a duration.` | Write a unit, `'500ms'`, or a number of milliseconds, `500`. |
| `'1M' can mean minutes or months.` | Write `m` for minutes and `mo` for months. |
| `'open_orders' is a view.` | MongoDB reports no changes for views. Watch the collection behind the view. |
| `but reactive tasks watch only the default database of the connection` | Name the database of the collection in the connection string. |
| `Reactive tasks cannot work with this MongoClient` | The client comes from [another major version of `mongodb`](./initialization.md#a-client-from-mongoose-or-another-package). |
| `MongoDB cannot run the filter:` | The rest of the message is the answer of the server, for example `unknown operator: $foo`. |

`cronTask()` also checks its arguments. `Cron expressions must start with 'CRON ': write 'CRON 0 3 * * *'.` and `a cron expression needs 5 or 6 fields` say what to change. `The taskId 'delete-old-carts' is already used.` means that the task is registered twice in this process.

### Invalid filter

A `filter` that works in `find()` can be refused for a task. The message begins with `Task 'send-invoice': Invalid filter.`

| The message continues | Fix |
| :--- | :--- |
| `The text '$expected' for 'status' is not a field or a variable in a query.` | Compare fields inside `$expr`. For the string itself, use `{ status: /^\$expected$/ }`. |
| `'$gt' does not start a query.` | This is an expression. Put it into `$expr`. |
| `'$not' does not start a query.` | Write `{ $nor: [{ ... }] }`. |
| `'status' is compared with the object { $literal: ... }` | Write the value itself, or put the whole comparison into `$expr`. |
| `'$where' cannot be used in the filter of a task.` | The message names a replacement, or says why there is none. |
| `inside $expr would always be true` | A query belongs next to `$expr`, an expression inside it. |

`'filter.createdAt.$gte' is Invalid Date, which cannot be sent to MongoDB.` means that a value in the filter is an invalid date, a function or a promise without `await`. The [reference](./reference/reactive-task-options.md) lists all operators that a filter cannot have.

## Reports in onError

These errors come from work in the background, so none of your calls rejects. Most problems that last are reported once for each cause and again every hour. A report that instances have different tasks or versions of a task is sent only once for each task and process, and an outage of MongoDB is reported with every failed request.

### Nobody plans these reactive tasks

The leader plans only the tasks that it has registered itself. This report comes from an instance whose tasks the leader has not known for 15 minutes, usually because an API process and a worker process register different tasks.

Register the same tasks in every process that calls `startReactiveTasks()`. To run a task only in some of them, use [`reactiveTaskFilter`](./reference/init-options.md). Different apps in one database each need their own `globalsCollection`. [Several apps on one database](./production.md#several-apps-on-one-database) shows both. The waiting changes are not lost: when a leader with the task takes over, it scans the collection.

During a deploy of a new task that takes longer than 15 minutes, the report is normal.

### Abandoned: the last run did not finish

The full text is `Abandoned: the last run of the reactive task 'resize-image' for the document 'a1' did not finish (its process probably stopped), and no attempt is left (maxAttempts: 5).` The process died during the last attempt, or the handler blocked the event loop for longer than the lock lasts. The task is `failed` now.

Look for a crash, for example a lack of memory, shortly before the times in the `executionHistory` of the record. A crash costs an attempt of every task that was running in the process, so the document in the message need not be the cause. After the fix, [run the abandoned tasks again](./reactive-tasks/policy-retry.md#runs-that-never-finish). If deploys kill the process in the middle of a run, [stop the tasks first](./production.md#stop-before-the-process-ends).

### A lock was lost

Three messages have the same cause: a process was alive but could not renew its lock in time, so somebody else could start the same work.

| Message | Comes from |
| :--- | :--- |
| `Reactive task 'sync-stock' lost its lock.` | A reactive task, in `onInfo` |
| `Cron task 'delete-old-carts' lost its lock.` | A cron task, in `onInfo` |
| `The lock 'cart-42' was lost while its callback was running` | `withLock()`, in `onError` |

The usual reason is a synchronous calculation that blocks the event loop. Divide it into parts or move it to a worker thread. The database can also have been unreachable for longer than the lock lasts, or your own queries keep all connections of the pool busy. The lock of a reactive task lasts 60 seconds, that of a cron task 5 minutes and that of `withLock()` 15 seconds. `visibilityTimeoutMs` and `expireIn` change the first and the last one. [One at a time has a limit](./guarantees.md#one-at-a-time-has-a-limit) says how to protect your data.

`Reactive task 'sync-stock' lost its lock. The transaction has to be aborted.` comes from `markCompleted({ session })`. Let this error leave the callback of the transaction. If your code catches it, the same work can be stored twice.

`markCompleted() was called in a transaction that was rolled back, but the handler ended without an error.` means that the handler caught the error of the transaction. Nothing was stored, so the run counts as failed. Throw the error again.

### MongoDB refuses some documents

An expression in the `filter` or in the `watchProjection` fails on a document. The message names it, for example `'notify-admins' (document 'ok': $in requires an array as a second argument, found: string)`. The task does not run for this document until the document changes. All others continue.

Put a plain condition next to the expression, such as `roles: { $type: 'array' }`. [Expressions that fail](./reactive-tasks/filters.md#expressions-that-fail) shows the whole filter. `MongoDB refuses many documents` has the same cause; Mongodash then scans the collection again until the filter works.

### The change stream keeps failing

`The change stream keeps failing, so reactive tasks do not see new changes.` is reported after the second failure in a row. Until it is over, no new change starts a reactive task. The changes wait in the oplog of MongoDB. The original error is at the end of the message and in `cause`:

| Original error | Fix |
| :--- | :--- |
| `not authorized` | The database user [needs `changeStream` and `find`](./initialization.md#permissions) on the whole database. |
| A network error, or no server available | Wait until MongoDB is back. The leader tries again on its own. |
| Any error, and the client has `autoEncryption` | Use a client with [`bypassAutoEncryption: true`](./initialization.md#automatic-encryption). |

The event `CODE_REACTIVE_TASK_PLANNER_STREAM_ERROR` without this report is harmless. The stream was interrupted once and continues.

### Oplog history lost

`Critical error: Oplog history lost (ChangeStreamHistoryLost).` means that the oplog of MongoDB no longer has the changes since the last stored position, for example because no instance was running for a long time. Mongodash fixes this itself: it scans the collections of all tasks and runs what is missing. You need not do anything now, but make the oplog larger, so that it covers your longest pause and your largest bulk write.

`The saved position of the change stream does not seem to belong to this oplog` is reported after a restore or in a copy of a database, and Mongodash handles it the same way. The [copy of a database](./reactive-tasks/reconciliation.md) also contains the waiting tasks, so a test system can send real e-mails.

### The task caller ended without calling the task

Your `taskCaller`, `cronTaskCaller` or `reactiveTaskCaller` did not call its argument, so the run counts as failed. A caller must call the task and return its promise: `(task) => context.run(id, task)`. To leave tasks out on an instance, use `cronTaskFilter` or `reactiveTaskFilter`.

### Monitoring of reactive tasks is off

Monitoring is switched on, but there is no usable Prometheus client. The tasks run without metrics. If the message continues with `neither "@prometheus-io/client" nor "prom-client" could be loaded`, install one of them. In a bundled app, pass the module as `monitoring.client`. If it says `the Prometheus client has no Registry`, you passed a part of the module; pass all of it.

`getPrometheusMetrics()` returns `null` in this case, before `startReactiveTasks()`, and if `monitoring.enabled` is not `true`. [Metrics and alerts](./reactive-tasks/monitoring.md) has the options.

## Dashboard

The page and its HTTP API are independent of each other, so one can work while the other does not.

### The page is blank

The browser console says `violates the following Content Security Policy directive`. The page is one HTML file with its script inside, and a policy with `script-src 'self'`, the default of helmet, blocks this script. Allow `'unsafe-inline'` for scripts, only on the path of the dashboard. [Content security policy](./dashboard.md#content-security-policy) has the line for helmet.

### The page is not found

`serveDashboard found no dashboard files, so it answers only API requests.` comes from a bundled app: bundlers do not copy the HTML file. Keep `mongodash` out of the bundle, or copy the files and set `dashboardPath`, as [Bundled apps](./dashboard.md#bundled-applications) shows.

If the page works but shows no tasks, this process has not registered them. A dashboard lists only the tasks of its own process.

If one of your other pages shows an empty frame, the browser has refused it, because by default only pages of the same origin may embed the dashboard. Set [`frameAncestors`](./dashboard.md#embed-it-in-another-page).

### The HTTP API answers with an error

| Status and message | Fix |
| :--- | :--- |
| `415` `Send the body as JSON with the header "Content-Type: application/json"` | Add the header. An HTML form cannot send it; use `fetch()`. |
| `403` `Requests from another site need the exact origin of their page in Access-Control-Allow-Origin.` | Set this header on `res` before `serveDashboard()`. `*` is not enough. |
| `400` `The filter is empty.` | Send a filter, or `{"all": true}` to retry every task. |
| `400` `Task 'send-invoice' not found in registry.` | The process that answers has not registered this task. |
| `400` `Unknown field: tsk (did you mean 'task'?).` | Correct the field. A retry never ignores one, because it would select more tasks. |
| `404` `No task with id "delete-old-carts" is registered.` | The database has no cron task with this id. |
| `413` `Request body too large` | The body is larger than 1 MB. Select fewer records at a time. |
| `500` `Internal server error` | `onError` has the reason. |

A `500` with the report `The request body was read before serveDashboard was called, but it is not in "req.body".` comes from a body parser. Copy the body to `req.body`, as in the example for [Koa](./dashboard.md#koa).

A `GET` request that answers `200` with HTML instead of JSON has a wrong path. The dashboard gives its page to every path without a file name. [Dashboard HTTP API](./reference/dashboard-api.md) lists the routes.

## Tests

Tests with Mongodash need a real MongoDB, and a replica set for reactive tasks and transactions.

### Jest cannot connect, or every test times out

With version 7.6 or newer of the MongoDB driver, tests end with `Exceeded timeout of 5000 ms for a test`, or after 30 seconds with `Missing required sub-document 'driver' in the client metadata document`. The driver loads a module with a dynamic `import()`, which Jest allows only if Node.js runs with a flag:

```bash
node --experimental-vm-modules node_modules/jest/bin/jest.js
```

### Jest does not exit

`Jest did not exit one second after the test run has completed.` means that something is still open. Mongodash never closes the connection on its own. Stop the tasks and close the client after the last test:

```typescript
import { getMongoClient, stopCronTasks, stopReactiveTasks } from 'mongodash';

afterAll(async () => {
    await Promise.all([stopReactiveTasks(), stopCronTasks()]);
    await getMongoClient().close();
});
```

If a test fails because its document is not handled yet, wait for the task instead of a fixed time. [Test your tasks](./testing.md) shows the helpers.
