---
description: What Mongodash 3.0 needs, the steps before and during the deploy, the way back to 2.12, and every change that can affect your code.
---

# Upgrade to 3.0 {#upgrading-to-3-0}

This guide takes an app from Mongodash 2.x to 3.0. Plan two or three deploys: the newest 2.12, the changes in your own code, and 3.0. After the steps, [What changes](#what-changes) explains every change by topic, so you read only the parts that your app uses.

> [!WARNING]
> **3.0 deletes old task records, and you cannot undo it.** The regular cleanup never ran in 2.x because of a bug. In 3.0 it runs, by default for the first time 24 hours after the first start. [Decide which records you need](#the-regular-cleanup-runs) before the deploy.

Five changes affect the most apps:

| Change | What to do |
| :--- | :--- |
| [A `filter` is a query](#a-filter-is-a-find-query), exactly as in `find()` | Put expressions into `$expr`, and [compare the selected documents](#step-3-compare-your-filters) |
| [The regular cleanup](#the-regular-cleanup-runs) deletes old task records | Count them, and change the `cleanupPolicy` if you need them |
| [Metrics are off](#monitoring-is-off-until-you-turn-it-on) by default | Set `monitoring: { enabled: true }` |
| [`init()`](#init-refuses-wrong-options) and [`reactiveTask()`](#wrong-options-are-refused) refuse unknown options | Correct the names, take out fields of your own |
| [A run that never finished](#a-run-that-never-finished-counts-as-an-attempt) uses up an attempt | Allow at least 2 attempts |

## What 3.0 needs

| | Needed | Recommended |
| :--- | :--- | :--- |
| Mongodash 2.x | 2.12.0 or newer for a [rolling deploy](#rolling-deploy) | The newest 2.12 |
| Node.js | 20 or newer | 22.24 or newer |
| Driver `mongodb` | 4.9 or newer | 8, or 7.9 and newer |
| MongoDB server | 7, 8 or 9, as a replica set for reactive tasks | |
| Prometheus client, only for metrics | `prom-client` 14 or `@prometheus-io/client` 0.16, or newer | `@prometheus-io/client` |

Driver 7 needs Node.js 20.19 or newer, and driver 8 needs 22.24. `@prometheus-io/client` needs Node.js 22, so stay with `prom-client` on Node.js 20. `node --version` and `npm ls mongodb` show what you have.

**Update the driver if it is older than 7.8.0.** All older versions, including the last 4.x, 5.x and 6.x, have a [critical security problem](https://github.com/advisories/GHSA-qmhq-mh7j-xr7c): an attacker who controls the DNS answers can lead a `mongodb+srv://` connection to another server. A `mongodb://` connection is not affected. With a Node.js older than 22.24, take driver 7 with `npm install mongodb@7`.

A new major version of the driver has its own breaking changes, so update it in a separate deploy while you still run 2.12. If you have to stay on 4.x, use 4.17: before 4.13, tasks can stop for about a minute after a connection was cut silently.

### A client from mongoose or another package

`reactiveTask()` throws if the `mongoClient` that you pass to `init()` comes from another major version of `mongodb` than the one that Mongodash uses. In 2.x, the first change of a document with an `ObjectId` could stop all reactive tasks without an error. Cron tasks and `withLock()` work with such a client.

If `npm ls mongodb` shows two major versions, install the one of [the other package](./initialization.md#a-client-from-mongoose-or-another-package) in your app, for example with `npm install mongodb@7`.

## Before you upgrade

Do these steps in order while your app still runs 2.x. Without reactive tasks, leave out the two about filters and old task records.

### Deploy the newest 2.12 {#step-1-deploy-the-newest-2-12}

```bash
npm install mongodash@2.12
```

This needs no change in your code. Deploy it to **all** instances, because older versions can lose tasks when they run together with 3.0.

### Read what 2.12 reports {#step-2-read-what-2-12-reports}

2.12 reports some of the mistakes that 3.0 refuses: most wrong options of a reactive task, a few conditions in a `filter`, wrong ids and functions of cron tasks, and a `runCronTask()` inside a cron task. It sends them to [`onError`](./error-handling.md#onerror), and unknown task options to `onInfo`. Run it with all your tasks and search the log:

```bash
grep -iE "version 3\.0|unknown options are ignored" app.log
```

Correct what you find. **An empty result does not mean that you are ready**: 2.12 says little or nothing about filters, watched fields, `init()`, durations, cron expressions, callers, `withLock()` and `retryReactiveTasks()`.

### Compare your filters {#step-3-compare-your-filters}

This script counts the documents that only one of the two versions selects with the same `filter`. Run it in `mongosh` on a database where 2.12 runs with your tasks, and **before 3.0 starts there for the first time**, because 3.0 replaces the stored filter of 2.12. It only reads, but it can take long in a big collection.

```javascript
const state = db.getCollection('_mongodash_globals').findOne({ _id: '_mongodash_planner_meta' });

function compare(task, collection, filter) {
    const config = state?.tasks?.[task.replaceAll('.', '%2E')]?.triggerConfig;
    if (!config) throw new Error(`2.12 has not planned the task '${task}' here. Check its name`);
    if (config.signature) throw new Error('Too late: 3.0 has already started here');
    const old = { $expr: config.filter }, documents = db.getCollection(collection);
    const added = documents.countDocuments({ $and: [filter, { $nor: [old] }] });
    const leftOut = documents.countDocuments({ $and: [old, { $nor: [filter] }] });
    print(`${task}: 3.0 adds ${added} documents and leaves out ${leftOut}`);
}

// One line for each task: its name, its collection and the filter from your code
compare('sync-order', 'orders', { status: 'paid', amount: { $lt: 100 } });
```

If you have set `globalsCollection`, use its name here and in the other scripts on this page.

If both numbers are 0, the filter means the same. The task runs for every added document after the first start of 3.0, or, with `evolution: { reconcileOnTriggerChange: false }`, at the next change of the document. It does not run any more for documents that are left out. You can also [keep the old meaning](#keep-the-old-meaning). If MongoDB refuses the query or 3.0 leaves out everything, the filter is probably an [expression](#a-filter-is-a-find-query).

### Change your code {#step-4-change-your-code}

Go through [What changes](#what-changes). This finds most of the places:

```bash
grep -rnE "\binit\(|onError|onInfo|mongoClient|monitoring|CleanupInterval|[tT]askCaller|TaskFilter|reactiveTask\(|watchProjection|retryPolicy|cleanupPolicy|getDocument\(|deferCurrent|throttleAll|ReactiveTasks\(|[cC]ronTask|withLock\(|PostCommitHook|PrometheusMetrics|serveDashboard" src
```

It does not find [durations](#durations) in other files, for example in your config.

Almost all changes work with 2.12 too, so deploy them with 2.12 and change only the version later. Three things need 3.0: the options `monitoring.client` and `frameAncestors`, the type argument of `getPrometheusMetrics`, and an `await stopCronTasks()` that really waits for the cron tasks.

### Try 3.0 on a test database {#step-5-try-3-0-on-a-test-database}

```bash
npm install mongodash@3
```

Start the app once, run your tests, and with TypeScript your compiler too. `init()`, `cronTask()` and `reactiveTask()` refuse wrong options immediately, and the error says what to write. They reject their promise, so write `await` before each call and let the start of the app fail. Without `await`, the rejection ends the process. If you catch the error and only log it, the task is not registered and never runs.

### Decide about old task records {#step-6-decide-about-old-task-records}

Decide [which records the first cleanup of 3.0 may delete](#the-regular-cleanup-runs). Then copy all records, right before the deploy. You need the copy only if you go back to 2.12 after that cleanup. Run this in `mongosh` with the names of your collections that have reactive tasks:

```javascript
for (const name of ['orders', 'users']) {
    db.getCollection(`${name}_tasks`).aggregate([{ $out: `${name}_tasks_before_v3` }]);
}
```

The copies need as much space as the records. When you are sure that you stay with 3.0, run `db.orders_tasks_before_v3.drop()`.

## Rolling deploy

Instances of 2.12.0 or newer and of 3.0 can run at the same time. From an older version, stop all old instances before you start 3.0, because they take tasks that only 3.0 selects and finish them without any work. An app without reactive tasks can do a rolling deploy from every 2.x version.

> [!WARNING]
> Do not raise a `handlerVersion` in the deploy from 2.12 to 3.0. An instance of 2.12 that is still running takes some of the tasks that have to [run again](./reactive-tasks/evolution.md#a-new-handler) and finishes them with the old handler, so the new handler never runs them. Raise it in the next deploy, when all instances have 3.0.

After the steps under [Before you upgrade](#before-you-upgrade), three rules are left:

1. Do not change a `filter` or a `watchProjection` in this deploy either. The `cleanupPolicy`, the `reactiveTaskCleanupInterval` and `reconcileOnTriggerChange` may change, but it is best to set them already with 2.12.
2. If some of your instances run no reactive tasks (`reactiveTaskConcurrency: 0`), update the instances with workers first, or [finish the deploy within an hour](./reactive-tasks/evolution.md#finish-within-an-hour). Otherwise a worker of 2.12 can finish tasks without a run that only 3.0 selects.
3. Deploy 3.0 as you always do. Finish before the first cleanup, by default 24 hours after the first start of 3.0.

At its first start, 3.0 continues from the point where 2.12 has stopped. The [leader](./reactive-tasks/core-concepts.md#the-leader), the one instance that plans the tasks, scans a collection if 3.0 selects documents that 2.12 does not, if a filter uses `$$NOW`, or if the database cannot find the difference within 2 seconds for a task or 10 seconds for all. A scan does not run a task again for a document that has not changed.

### While both versions run

Any instance can lead. While 3.0 leads, 2.12 leaves a task to 3.0 when only 3.0 selects its document. While 2.12 leads, it can finish such a task without a run, and the task then runs when 3.0 leads again. With `reconcileOnTriggerChange: false`, it runs only at the next change of its document. When the lead goes back to 2.12, it scans the same collections as after a [rollback](#rollback).

The corrections of 3.0 apply only to the work of its own instances. For example, 2.12 still repeats a [lost run](#a-run-that-never-finished-counts-as-an-attempt) without a limit, and as the leader it can still miss a change that comes during a scan.

With `deleteWhen: 'sourceDocumentDeletedOrNoLongerMatching'`, each version deletes the records of documents that only the other one selects, once they are older than `keepFor`. The other version then runs the task again. The default of 24 hours is enough for a short deploy; with a shorter one, set `deleteWhen: 'never'` until the deploy is over.

Cron tasks and `withLock()` work together with 2.x, so runs and locks do not overlap. Both dashboards show the same tasks. In the `cluster` mode of the metrics, the two versions answer with different totals, so ignore `rate()` and `increase()` until the last instance of 2.12 has stopped.

## Rollback

You can go back to 2.12 at any time with `npm install mongodash@2.12`, and a rolling deploy works for that too. 2.12 continues from the point where its last leader stopped. It scans the collections of all tasks with a `filter` or a `handlerVersion` above 1 once, or all collections if MongoDB no longer has the changes since then. Documents that have not changed do not run again.

Until you are sure that you stay with 3.0, use no operators in a `filter` that 2.12 refuses, such as `$elemMatch` or `$mod`. If you have raised a `handlerVersion` with 3.0, the tasks that still wait because of it run with 2.12, and once more when you deploy 3.0 again.

**The first cleanup of 3.0 is the limit.** A rollback before it, by default within 24 hours of the first start, loses nothing. After it, the deleted records are gone. With the default policy they belong to deleted documents, so nothing runs again. With `sourceDocumentDeletedOrNoLongerMatching`, they can belong to documents that 2.12 still selects, and 2.12 runs the task for these again. In that case, put the records back from [your copy](#step-6-decide-about-old-task-records) **before** you start 2.12:

```javascript
for (const name of ['orders', 'users']) {
    db.getCollection(`${name}_tasks_before_v3`).aggregate([
        { $merge: { into: `${name}_tasks`, on: ['sourceDocId', 'task'], whenMatched: 'keepExisting' } },
    ]);
}
```

For more time to decide, set `deleteWhen: 'never'` or a longer `reactiveTaskCleanupInterval` in the release with 3.0.

3.0 remembers its first start, so when you deploy it again after a rollback, the cleanup can run right after the start. To get the full time again, run this before the deploy:

```javascript
db.getCollection('_mongodash_globals').updateOne(
    { _id: '_mongodash_planner_state' },
    { $unset: { cleanupPlannedAt: '', lastCleanupAt: '', cleanupProgress: '' } },
);
```

### Back to a version before 2.12

Stop **all** instances first, because a running leader writes its position back. Then remove the old position and start the old version. It scans all collections once.

```javascript
db.getCollection('_mongodash_globals').updateOne(
    { _id: '_mongodash_planner_meta' },
    { $unset: { streamState: '', reconciliation: '', reconciliationState: '' } },
);
```

## What changes

Each section says first whom it concerns, so you can skip the others. `processInBatches()` needs no change.

## init()

Every app should check its options, durations, cron expressions and reports.

### init() refuses wrong options

`init()` throws if it does not know an option or cannot work with its value. 2.x used something else without an error, and 2.12 does not report it. Apps that pass a whole config object have to pick the [options of Mongodash](./reference/init-options.md) from it.

| You wrote | 2.x did | Write instead |
| :--- | :--- | :--- |
| An unknown option, such as `runCronTask: false` | Ignored it, so the cron tasks ran | The right name, or leave it out |
| An option of the driver, such as `maxPoolSize` | Ignored it | `clientOptions: { maxPoolSize: 20 }` |
| `cronExpressionParserOptions: { timezone }`, or a `tz` that does not exist | Used the time zone of the process, or failed later | `{ tz: 'Europe/Prague' }` |
| `runCronTasks` or `monitoring.enabled` as a text, such as `'false'` | Read it as `true` | `process.env.RUN_CRON !== 'false'` |
| `visibilityTimeoutMs` that is not a positive, finite number, such as `0` or `'1m'` | Ran a task several times at once, or never | Milliseconds, such as `60000` |
| `cronTaskConcurrency` that is `0`, negative or `NaN` | Ran one task at a time | `runCronTasks: false` for none |
| `reactiveTaskConcurrency` that is negative, `NaN` or `''` | Ran one task at a time (none for `''`) | `0` for none |
| `monitoring.pushIntervalMs` that is `NaN` or below `1` | Saved the metrics without a pause | `scrapeMode: 'local'` for no saves |
| An unknown `monitoring.scrapeMode` or `readPreference` | Ignored it, or failed later | A documented value |
| `instanceId` that is an object | Planned no reactive task | `id.toHexString()` |
| A caller, a filter, `onError` or `onInfo` that is not a function | Failed at every run, or used the default | A function, or leave it out |
| `w=0` in the connection string, or `writeConcern: { w: 0 }` in the client | Ran no reactive task, and lost locks | Set it only on your own operations |

A number can be a text, such as `'60000'` from the environment. `null` and `undefined` mean that an option is not given. So `reactiveTaskConcurrency: null` gives no error, but where 2.x ran no reactive tasks, 3.0 runs 5 at a time. Write `0` for none.

### Durations

Write durations only as numbers with units, such as `'1h 30m'`. 2.x took the parts that it understood and ignored the rest; 3.0 refuses such a text. This concerns the interval of a cron task, `debounce`, `keepFor`, `reactiveTaskCleanupInterval` and the times in a `retryPolicy`. 2.12 does not report them, so search for a capital `M`, a comma inside a number such as `'1,000ms'`, a number without a unit, and other words and signs.

| You wrote | 2.x read | Write instead |
| :--- | :--- | :--- |
| `'1M'`, `'30M'` | Minutes | `'1m'` for a minute, `'1mo'` for a month |
| `'1,5h'` | 15 hours | `'1.5h'` |
| `'1h30'`, `'1h 10 sek'` | 1 hour | `'1h 30m'`, `'1h 10s'` |
| `'PT5M'`, `'P1D'` | 5 minutes, 1 day | `'5m'`, `'1d'` |
| `'every 5 minutes'`, `'half an hour'` | 5 minutes, 1 hour | `'5m'`, `'30m'` |

### Cron expressions need all fields

A cron expression with fewer than 5 fields is refused, and so is a `retryPolicy` of the type `cron` without an `expression`. 2.x filled in the missing fields, so an empty expression, for example from an unset variable, meant every minute. Write 5 or 6 fields, such as `CRON 0 3 * * *`. Names such as `@daily` still work.

### One time zone for all cron expressions

The `tz` in `cronExpressionParserOptions` counts for all cron expressions now. In 2.x, `reactiveTaskCleanupInterval` and a `retryPolicy` of the type `cron` used the time zone of the process. If you set `tz` and use one of these two, check that the times are what you want.

### Errors and reports

`onError` always gets an `Error`. When a handler throws something else, such as `{ code: 5 }`, 2.x passed it on as it was; in 3.0 the original value is in `cause`. Real errors, for example those of MongoDB, reach you as before, and `runCronTask()` still rejects with the original value. Code that reads a field of the error has to look in both places, which works with 2.12 too: `err.code ?? err.cause?.code`.

`onError` also gets new reports, so an alert can fire for something that was silent before. [Troubleshooting](./troubleshooting.md) has more about them.

| Report | What it means, and what to do |
| :--- | :--- |
| `Nobody plans these reactive tasks: ...` | For 15 minutes, the leader has been an instance without these tasks. [Register them in every process.](./production.md#several-apps-on-one-database) |
| `The lock '...' was lost while its callback was running ...` | [Another callback may have run](./with-lock.md#when-a-lock-is-lost) at the same time. |
| `The task caller ended without calling the task ...` | [A caller must call the task.](#a-caller-must-call-the-task-and-return-its-promise) |
| `cronTaskFilter failed ...` or `reactiveTaskFilter failed ...` | Your filter threw, so this task does not run on the instance. In 2.x no task ran. |
| `The cron task '...' does not run, because its interval gives no next time ...` | The interval function failed. Its error is in `cause`. |
| `Reactive task '...' was planned and skipped twice ...` | Take random numbers and the current time out of the `$function` in its `filter` or `watchProjection`. |
| `No reactive task can handle these documents ...` | The text in their `_id` is not valid UTF-8. In 2.x, one of them stopped all reactive tasks. |

The first report is normal in a long deploy of new tasks.

2.x skipped a change that it could not process, without an error. 3.0 tries it again, and until that works, no later change of any reactive task is handled. `onError` gets `The change stream keeps failing, so reactive tasks do not see new changes ...` immediately and then every hour, with the original error in `cause`.

When your `onError` itself fails, 3.0 prints both errors with `console.error`; in 2.x they were lost. A logger can need its `this`, so write `onError: (err) => logger.error(err)` for `onError: logger.error`.

### onInfo gets fewer events

If you count the events of `onInfo` by their `code`, check the limits of your alerts. 2.x sent some events two or three times, for example `CODE_REACTIVE_TASK_PLANNER_STOPPED`, and one `CODE_CRON_TASK_STARTED` without a `taskId` during `init()`. 3.0 sends each event once. The events about a run of a reactive task also have the name of the task in the new field `task`, and `CODE_REACTIVE_TASK_FAILED` has a [`status`](./error-handling.md#a-failed-run).

## Filters of reactive tasks

2.x translated a `filter` into an aggregation expression. In 3.0 it is a query that MongoDB itself evaluates.

### A filter is a `find()` query

`reactiveTask()` refuses an aggregation expression outside `$expr`, and an empty list of conditions such as `{ $and: [] }`, which your code can produce when it builds the list. The error says what is wrong. Put an expression into `$expr`, which 2.12 understands too.

| You wrote | Write instead |
| :--- | :--- |
| `{ $gt: ['$spent', '$budget'] }` | `{ $expr: { $gt: ['$spent', '$budget'] } }` |
| `{ dueAt: { $lte: '$$NOW' } }` | `{ $expr: { $lte: ['$dueAt', '$$NOW'] } }` |
| `{ status: '$expected' }` | `{ $expr: { $eq: ['$status', '$expected'] } }` |
| `{ $and: ['$isPaid', '$isSent'] }` | `{ $expr: { $and: ['$isPaid', '$isSent'] } }` |
| `{ $not: { status: 'paid' } }` | `{ $nor: [{ status: 'paid' }] }` |
| `{ at: { $gte: { $toDate: '2026-01-01' } } }`, or `{ $literal: ... }` as a value | The value itself: `{ at: { $gte: new Date('2026-01-01') } }` |
| A text that really starts with `$`: `{ price: '$5.' }` | A regular expression: `{ price: /^\$5\.$/ }` |
| `{ $expr: { status: 'paid' } }`, which selected every document | `{ status: 'paid' }` |
| `{ $and: [] }`, `{ $or: [] }` or `{ $nor: [] }` | Leave the operator out when there are no conditions |
| `$rand` or `$$USER_ROLES` in an expression | Decide in the handler, or compare a stored field |
| `{ customerId: getId() }` with a forgotten `await`, so the task never ran | `{ customerId: await getId() }` |
| An invalid date, such as `new Date(process.env.SINCE)` without a value, which counted as 1970 | Check the value first |

Be careful with an empty `$or`: in 2.x it selected no document. What `find()` refuses is [refused here too](./reference/reactive-task-options.md#filters-that-are-refused), for example a regular expression in `$ne`. For `{ name: { $ne: /^test/ } }`, write `{ $nor: [{ name: /^test/ }] }`.

### Some queries select other documents

The translation of 2.x did not always select the same documents as `find()`. This change gives no error, but [the script](#step-3-compare-your-filters) shows if it affects your data. If the new meaning is what you want, you have nothing to do.

| Condition | 2.x | 3.0 |
| :--- | :--- | :--- |
| `{ n: { $lt: 5 } }` | Also selects documents where `n` is `null` or missing | Only numbers below 5 |
| `{ n: { $gt: 5 } }` | Also selects texts, dates and booleans | Only numbers above 5 |
| `{ roles: 'admin' }`, with a list in `roles` | Selects nothing | Selects `['admin', 'editor']` |
| `{ roles: { $ne: 'admin' } }`, with a list in `roles` | Selects every list | Does not select a list with `'admin'` |
| `{ 'items.sku': 'A-1' }`, with a list in `items` | Selects nothing | Looks into every item |
| `{ n: { $type: 'number' } }`, `{ name: { $in: [/^a/] } }` | Selects nothing | Works as in `find()` |
| `{ 'items.0': { $exists: true } }` | Also selects empty lists | Only lists with at least one item |
| `{ customerId: undefined }`, if the client has `ignoreUndefined: true` | Selects documents without a customer | Selects **every** document, because the driver leaves the condition out |

In a collection with a default [collation](https://www.mongodb.com/docs/manual/reference/collation/), no reactive task ever ran in 2.x, even without a filter. In 3.0 the handler runs for every document that matches. The filter compares texts exactly, without the collation.

### Keep the old meaning

Write the old meaning as a query. This one selects what `{ amount: { $lt: 100 } }` selected in 2.x, including orders without an amount:

```typescript
filter: { $or: [{ amount: { $lt: 100 } }, { amount: null }] }
```

Or put the expression that 2.12 has stored into `$expr`, which [costs more in a busy collection](./reactive-tasks/filters.md#performance). This prints the expression until 3.0 starts there:

```javascript
db.getCollection('_mongodash_globals')
    .findOne({ _id: '_mongodash_planner_meta' }).tasks['sync-order'].triggerConfig.filter;
```

## Watched fields

The `watchProjection` lists the fields whose changes start the task.

### A watchProjection must watch fields

`reactiveTask()` throws for each `watchProjection` in this table and says what to write. In 2.x, such a task did not run for some or for all changes, without an error, and 2.12 does not report it.

| You wrote | 2.x did | Write instead |
| :--- | :--- | :--- |
| `{ address: { city: 1 } }` | Ran once for each document, and never for a change | `{ 'address.city': 1 }` |
| `{ status: 2 }`, `{ status: 'status' }`, `{ status: null }`, `['status']` | The same | `{ status: 1 }` |
| A constant on purpose, such as `{ version: 2 }` | The same | `{ version: { $literal: 2 } }` |
| `{ customer: 1, 'customer.email': 1 }` | Used only the last one | `{ customer: 1 }` |
| `$$NOW`, `$$CLUSTER_TIME`, `$currentDate`, `$rand` or `$$USER_ROLES` | Could finish the task without its work | A stored date, such as `{ dueAt: 1 }`. Compare it with the time in the handler. |

A corrected projection has new watched values, so the task runs **once more for every document**, including the old ones. Only a constant that you write as `$literal` does not cause this. If the old documents must not run again, set `evolution: { reconcileOnTriggerChange: false }` in the same deploy. Then each document runs at its next change.

Do not share one `watchProjection` object between tasks and change it between the calls. 2.x watched the fields of the first task for all of them, and 3.0 reads the object at each call.

## Other options of a task

`reactiveTask()` is as strict as `init()`.

### Wrong options are refused

`reactiveTask()` throws for every mistake in this table. 2.12 reports them, except the ones with a star.

| You wrote | 2.x did | Write instead |
| :--- | :--- | :--- |
| An unknown option, such as `fliter` or `retryPolicy.maxAttemps` | Ignored it, so the task ran for every document, or with the default policy | The right name |
| A field of your own, such as `description` | Ignored it | Leave it out |
| `maxAttempts` that is `NaN`, a fraction, or below `-1` * | Never gave up (`NaN`), or failed after the first run (below `-1`) | A whole number, or `-1` for no limit |
| `retryPolicy.factor` that is `NaN`, `0` or negative * | Retried without a pause, from the second retry on | A positive number |
| `resetRetriesOnDataChange` as a text, such as `'false'` * | Read it as `true` | `true` or `false` |
| `retryPolicy` or `evolution` that is `false` * | Used the default | Leave it out |
| `cleanupPolicy` that is not an object, or an unknown `deleteWhen` | Used the default | A valid [policy](./reactive-tasks/policy-cleanup.md) |
| A negative `cleanupPolicy.keepFor` * | Deleted records without a delay | A [duration](#durations) |
| A negative `executionHistoryLimit` * | Kept the oldest runs, never showed a new one | `0` for no history |
| `executionHistoryLimit` that is not an integer | Used the integer part, or the default | An integer |
| `evolution.handlerVersion: NaN` | Ignored it | An integer |
| `collection` that is a view or a time-series collection * | Ran for the existing documents, never for a change | A normal collection |
| `collection` from another database | Used the one with this name in the default database | A collection of the default database |
| `collection` without a name, `task` that is not a text, `handler` that is not a function | Never ran, or failed at every run | The right value |

An instance of a class can still have fields of its own, such as an injected service; there, only a name that looks like a misspelled option is refused. `maxAttempts: null` now means the default of 5 attempts. In 2.x the task failed after its first run.

## Cleanup and retries

These changes affect correct code too.

### The regular cleanup runs

Read this if you need the task records of documents that no longer exist, for example as a history. Because of a bug, 2.x deleted records only at the end of a scan, and right after the deletion of a document if its record was already older than `keepFor`. In 3.0 the regular cleanup runs every `reactiveTaskCleanupInterval`, 24 hours by default. A scan deletes nothing any more, but the deletion of a document still does. The cleanup deletes a record, whatever its status, if all of this is true:

- Its document is gone, or, with `deleteWhen: 'sourceDocumentDeletedOrNoLongerMatching'`, no longer matches the `filter`.
- It has had no change and no run for `keepFor`, 24 hours by default.
- Its task is registered in your code.

[Count these records](./reactive-tasks/policy-cleanup.md#count-the-records) before the upgrade. To keep them, set `cleanupPolicy: { deleteWhen: 'never' }` in the task, or a longer time such as `{ keepFor: '90d' }`.

The first cleanup runs one interval after the first start of 3.0, and a restart does not move this date. `onInfo` reports it with the code `CODE_REACTIVE_TASK_CLEANUP_SCHEDULED`. With a cron expression, it is the next such time, which can be soon.

If a job drops your collection and fills it again, the cleanup can [delete all its records in the gap](./reactive-tasks/policy-cleanup.md#a-job-that-drops-and-refills-the-collection), and the task then runs again for every document.

### A run that never finished counts as an attempt

When a process is killed or crashes, its runs are lost. 2.x repeated them without a limit. In 3.0 a lost run uses up an attempt, for every task that ran in the process at that moment, even if the handler had not started yet. A task without an attempt left becomes `failed`, and its error starts with `Abandoned:`.

With `maxAttempts: 1`, one crash is therefore the end. Allow at least 2 attempts, although a handler that throws then gets the second one too. Call `stopReactiveTasks()` before the process exits, which makes [lost runs](./reactive-tasks/policy-retry.md#runs-that-never-finish) rare. This repeats the tasks that failed in this way:

```typescript
await retryReactiveTasks({ status: 'failed', errorMessage: 'Abandoned:' });
```

### A retry by hand gives a task all its attempts

In 2.x a task that you retried with `retryReactiveTasks()`, the dashboard or `onHandlerVersionChange` had one attempt. In 3.0 it has all of them, with their pauses, and the time for `maxDuration` starts again. Fix the cause before you retry many tasks, because a task that still fails calls your service up to 5 times by default.

After `deferCurrent()`, the time for `maxDuration` starts again too. Code that reads `attempts` as the number of all runs gets lower numbers, because the field starts from zero more often.

### throttleAll() holds when the handler throws

When a handler throws after `throttleAll()`, 3.0 keeps the pause, and the failed task waits for its end too. 2.x ignored it.

## Handlers, callers and filters

3.0 is stricter about what these functions return and pass on.

### A caller must call the task and return its promise

This concerns a `taskCaller`, `reactiveTaskCaller` or `cronTaskCaller` that catches the error of the task, skips the task, or starts it later, for example from a queue. In 2.x, a reactive task whose error the caller hid was `completed`, so the failed work was never repeated. A skipped cron task stayed locked.

In 3.0 an error of the task counts even if the caller catches it, and a caller that ends without a call of the task is an error. A skipped reactive task uses up its attempts, and a skipped cron task is tried again within 5 minutes. Let every path end with the promise of the task. To leave tasks out, use `reactiveTaskFilter` or `cronTaskFilter`, and to log errors, use `onError`:

```javascript
// 2.x: the task was completed although it had failed
taskCaller: async (task) => { try { await task(); } catch (err) { logger.error(err); } },

// 3.0
taskCaller: (task) => task(),
onError: (err) => logger.error(err),
```

TypeScript refuses most wrong callers, so look above all at JavaScript. A caller with a time limit still works: when it rejects, the run has failed. `runCronTask()` then rejects too, although your code can still be running.

### Wrong values in deferCurrent() and throttleAll()

Both take a number of milliseconds or a valid `Date`. For anything else the call throws a `TypeError`, so the run fails and `onError` gets the reason.

| You wrote | 2.x did | Write instead |
| :--- | :--- | :--- |
| A text, such as `'30'` from a header, or `'1m'` | Stopped all tasks of the instance, or failed the run without a report | `30 * 1000` |
| A dayjs or moment object | The same | `date.toDate()` |
| `undefined`, `null` | `deferCurrent()` completed the task, `throttleAll()` did nothing | Check the value first |
| `Date.now() + 60000` | Waited for decades | `60000`, or `new Date(Date.now() + 60000)` |
| `NaN`, `Infinity` | Failed the run without a report | At most 10 years |

### A change during a run ends its deferral

Look for handlers that write a watched field of their own document, for example to count the deferrals, work on for a moment, and call `deferCurrent()`. Without a `watchProjection`, all fields are watched. 2.x waited until the given time, unless the handler ended right after its write. 3.0 always runs the task again after the `debounce`, so it can call a busy service in a loop. Add a `watchProjection` without the field that the handler writes.

### getDocument() ignores some options

`getDocument()` always reads the newest version of the document from the primary. It ignores `sort`, `skip`, `limit`, `readPreference` and `readConcern`, and uses a `collation` only for the `projection`. In a transaction, the read concern of the transaction applies. Remove these options. 2.x used them, and with a `skip` the task ended without a run.

### A task filter must answer at once

An async `cronTaskFilter` or `reactiveTaskFilter` makes `cronTask()` and `reactiveTask()` throw. 2.x read its promise as `true`, so every instance ran every task. Load what the filter needs earlier, for example at the start, and return `true` or `false`.

## Lists and retries by hand {#listing-and-retrying-tasks}

3.0 refuses a query that 2.x read only in part.

### retryReactiveTasks() refuses a query that is not exact

This concerns code that passes optional fields as `undefined`, a field that does not exist, or a query from a request or from settings. 2.x ignored such a condition and ran **more** tasks again than you wrote down. 3.0 throws an error with the `statusCode` 400 and runs nothing, so a regular job that retries failed tasks can stop doing so until you correct it. TypeScript does not report an `undefined` value.

| You wrote | 2.x did | Write instead |
| :--- | :--- | :--- |
| `{ task: 'charge', status: undefined }` | Ran every charge again | Leave the field out, or check the value first |
| `{ task: 'charge', sourceDocId: 1 }` | Ran every charge again | `{ task: 'charge', sourceDocFilter: { _id: 1 } }` |
| `{ sourceDocFilter: { customerId: undefined } }` | Ran the tasks of all documents without a customer | Check the value first |
| `{ status: 'failed,pending' }` | Ran nothing | `{ status: ['failed', 'pending'] }` |
| `{ _id: { $in: ids } }`, `{ status: { $in: [...] } }` | Worked in JavaScript | `{ _id: ids }`, `{ status: [...] }` |
| `{ hasError: 'false' }` | Read it as `true` | `{ hasError: false }` |

[`getReactiveTasks()` and `countReactiveTasks()`](./reactive-tasks/management.md) now throw for three things too: an unknown `status`, which found nothing in 2.x, an operator as the `status`, which worked, and a `hasError` that is not `true` or `false`.

### Finished tasks come last in a list

When `getReactiveTasks()` lists one task or one collection, waiting tasks now come first, as in a list of several collections. In 2.x finished tasks came first. To find them on the first page, add a `status` to the query. The same is true for `GET .../api/reactive/list`.

## Cron tasks

The stored times of your cron tasks stay as they are.

### stopCronTasks() returns a promise

The promise resolves when the running cron tasks have finished. 2.x returned nothing, and a running task failed when you closed the database connection. Wait for the promise before you close it:

```typescript
await Promise.all([stopReactiveTasks(), stopCronTasks()]);
await client.close();
```

A call without `await` works as before; if a linter or TypeScript complains, write `void stopCronTasks()`. Code that waits for the returned value, such as `afterAll(stopCronTasks)`, now takes as long as the running tasks.

The stop also rejects each `runCronTask()` that has not started yet. In 2.x such a call waited for the next start.

### runCronTask() inside a cron task is always refused

The promise is rejected in a cron task, in a function that it calls, in the `cronTaskCaller` and in an interval function. In 2.x the call worked if another worker was free or if the task did not wait for it; otherwise no cron task ran any more. 2.12 reports such calls. Use `scheduleCronTaskImmediately()` with the same id. It does not wait for the end of the other task.

### cronTask() refuses a wrong id or a wrong task

The id must be a text or a number that no other task has, and the task must be a function. Otherwise the promise is rejected. For the id of a document, write `String(shop._id)`.

2.x never ran a task with the id `undefined` or an object such as an `ObjectId`, and a task that was not a function failed at every run. 2.12 reports both. It does not report the id `null`, which worked, or the same id twice without `await`, where one of the tasks never ran.

### An interval function that returns a past date

An interval function can return the same past date after a run, for example a fixed date, or the time of the next open item when several items have the same time. 2.x then ran the task again about 5 times a second. 3.0 waits 5 seconds and reports it to `onError`; after a failed run, there is no report and the pauses grow up to 5 minutes. So a queue with one item per run gets slower: a hundred items with the same time take about 8 minutes instead of 20 seconds.

Let the task handle everything that is due in one run, and let the [interval function](./cron-tasks.md#calculate-the-next-run) return the date of the next item. If the task has to do one item in each run, return `new Date()` while something is still due. But then a run that fails is repeated several times a second, so give a failed item a later time.

### triggerCronTask() is gone

Use `scheduleCronTaskImmediately()`, which does the same. Do not let your editor write `import triggerCronTask from 'mongodash'`: that is the default export, an object with all functions.

### getCronTasksList() sorts only by some fields

The sort accepts `_id`, `nextRunAt`, `lastRun`, `lockedTill` and `runImmediately`, and throws for other fields. In 2.x, `status` and `isRegistered` had no effect. Write `nextRunAt` for the internal name `runSince`.

## Locks and transactions

3.0 refuses calls that would protect nothing.

### withLock() refuses values that cannot protect anything

In 3.0 the promise is rejected with a `TypeError`. 2.12 does not report these mistakes.

| You wrote | 2.x did | Write instead |
| :--- | :--- | :--- |
| The key `{ user: userId }`, `undefined` or `null` | Used one lock for all such keys | `` `user-${userId}` `` |
| `expireIn` that is `0`, negative, `NaN`, `Infinity` or a text | Did not lock at all | A positive number of milliseconds |
| `maxWaitForLock` or `startingDelay` that is `NaN` or a text, for example from the environment | Made only one attempt with such a `maxWaitForLock` | `Number(process.env.LOCK_WAIT)` |

`maxWaitForLock: Infinity` now waits until it gets the lock. In 2.x it made only one attempt.

### registerPostCommitHook() refuses the result of a call

Pass a function: `registerPostCommitHook(session, () => sendMail())`. With `registerPostCommitHook(session, sendMail())`, 2.x did the work before the commit, committed the transaction and gave an error to `onError`. 3.0 throws, so the transaction is rolled back.

### A closed client rejects withTransaction()

If you close the MongoDB client while a `withTransaction()` is still running, 3.0 rejects it. 2.x returned the value of the callback, although nothing was stored. [Close the client last.](./production.md#stop-before-the-process-ends)

## Metrics

Turn the metrics on again, then check your alerts.

### Monitoring is off until you turn it on

Monitoring was on by default in 2.x. In 3.0 it is off until you write `monitoring: { enabled: true }`, and `monitoring` without `enabled` makes `init()` throw.

While monitoring is off, `getPrometheusMetrics()` returns `null`. Code without [a check](./reactive-tasks/monitoring.md#turn-the-metrics-on) then throws at the first scrape, which ends the process in a handler of Express 4. If you have set `monitoring: { enabled: false }` only to avoid the error about a missing package, you can remove it.

### Counters do not start from 0 any more

This concerns alerts and graphs on the raw value of a counter (`reactive_tasks_..._total`, `reactive_tasks_duration_seconds_...`) in the default `cluster` mode. In 2.x a counter went down with a restart or another instance. In 3.0 the totals are in the database and never go down, so an alert such as "more than 10 failures" would never end. Use `increase()` or `rate()`, for example `increase(reactive_tasks_duration_seconds_count{status="failed"}[1h]) > 10`.

All counters start from 0 once, with the upgrade. The document `reactive_tasks_metrics_registry` has a new form, so read `getPrometheusMetrics()` in its place.

### Gauges without a value are missing

In 2.x, `reactive_tasks_change_stream_lag_seconds` and `reactive_tasks_last_reconciliation_timestamp_seconds` were 0 until their value was known, and the lag stayed near 0 although the stream delivered nothing. In 3.0 they are missing until then. The lag shows how far the stream is really behind, and goes up to about 20 seconds when nothing is written. Set the limit of its [alert](./reactive-tasks/monitoring.md#alerts) to 60 seconds or more.

### Which Prometheus client is used

If both clients are installed, 3.0 uses `@prometheus-io/client`, while 2.x used `prom-client`. Another dependency can bring one of them, which `npm ls prom-client @prometheus-io/client` shows. The metrics are the same. The new option `monitoring.client` [chooses the client](./reactive-tasks/monitoring.md#which-client-is-used).

An imported Grafana dashboard does not change on its own. Import the new file `node_modules/mongodash/grafana/reactive_tasks.json` and choose your data source.

## Dashboard and HTTP API

This is for apps whose dashboard is used by another site or by a script.

### Only the same origin can show the page in a frame

If a page on another origin shows the dashboard in an `<iframe>`, name [its origin](./dashboard.md#embed-it-in-another-page), or the browser refuses the frame: `serveDashboard(req, res, { frameAncestors: ['https://admin.example.com'] })`. In 2.x every page could show it. Nothing changes if your app sets `X-Frame-Options` or `frame-ancestors` itself.

### A command from another site needs its exact origin

A page on another site that retries reactive tasks or triggers cron tasks through the API now gets a `403` if your app allows it with `Access-Control-Allow-Origin: *`, which was enough in 2.x. Reading still works. Name the [origin](./reference/dashboard-api.md#requests-from-other-sites): `cors({ origin: 'https://admin.example.com', credentials: true })`.

### The API is stricter and returns fewer fields

| Your script | 2.x | 3.0 |
| :--- | :--- | :--- |
| Sends `POST .../api/reactive/retry` with a `status` that does not exist, such as `error` | `200`, nothing ran | `400` |
| Reads internal fields from `GET .../api/reactive/list`, such as `triggerSignature` | Returned them | Returns only the fields in `node_modules/mongodash/dist/openapi.json` |
| Reads a 64-bit `sourceDocId` above 2^53 | `{ "high": 287445236, "low": 2112454657, "unsigned": false }` | The digits as a text, `"1234567890123456513"`, which the filter `sourceDocId` accepts |

## TypeScript and tests

Besides [`stopCronTasks()`](#stopcrontasks-returns-a-promise) and [`getCronTasksList()`](#getcrontaskslist-sorts-only-by-some-fields), these can cause a message of the compiler or of a test:

| Message | What to do |
| :--- | :--- |
| `mongodash` has no `waitUntil`, `configureForTesting` or another [testing helper](./testing.md) | Import it from `mongodash/testing`, which works with 2.12 too. |
| The result of `getPrometheusMetrics()` has no `getMetricsAsJSON()` | Pass the type of your client: `getPrometheusMetrics<Registry>()`. |
| `mongodash` has no `CODE_REACTIVE_TASK_UNKNOWN_OPTIONS` | Remove the code. 3.0 refuses unknown options. |
| `lastRuns` is missing in a `CronTaskRecord` that your test builds | Add `lastRuns: []`. |
| `assertNoReactiveTaskErrors()`: `'since' must be a Date` | Pass the time when the test started. Without it, the check always passed in 2.x. |
| `assertNoReactiveTaskErrors()` finds an error of a task with `executionHistoryLimit: 0` | 2.x did not see it. List an expected error in `excludeErrors`. |
| `waitUntilReactiveTasksIdle()` times out in a test that freezes `Date` or sets it to the past | Keep the real time. The tasks did not run in 2.x either. |

If you have added a file with `declare module 'prom-client'` for an older 2.x, delete it.

## Smaller changes

| Who | What is different |
| :--- | :--- |
| You search your logs for the text of a lock error | It is `LockAlreadyAcquiredError: ...`, not `Error: ...`. In code, use `isLockAlreadyAcquiredError(error)`. |
| You use `onHandlerVersionChange: 'reprocess_all'` | A task that runs while the leader resets the tasks runs once more, with the new handler. |
| Your replica set has an arbiter | While its only secondary is down and a scan is due, `startReactiveTasks()` waits. |
| A script of yours reads the state of the planner | It is in the document `_mongodash_planner_state`. `_mongodash_planner_meta` still holds the lock of the leader. |
| You installed `bson` only for Mongodash | You can remove it. Mongodash uses the one of your driver. |
| You use the website of the docs in the npm package | Only its Markdown files are left there. |

The rejection of `reactiveTask()` does not tell you any more that the database is down. If only the indexes cannot be created, the error goes to `onError`, and `startReactiveTasks()` creates them, or rejects.

When a task keeps its name and moves to another collection, 3.0 scans the new collection. Waiting records of the old one stay `pending`, so [delete them](./reactive-tasks/evolution.md#a-new-name-or-collection) after the deploy. 2.x did not scan, and gave them to the new handler.

A task can now watch `orders_tasks` while another one in the same process watches `orders`. In 2.x it got the documents of `orders`, or never ran, so delete its old records: `db.orders_tasks.deleteMany({ task: '<its name>' })`.

With `reconcileOnTriggerChange: false`, a collection is still scanned if the last leader did not have the task, because changes were missed. The task then also runs for old documents without a task record.

## Better without any change

3.0 no longer loses work when a document changes for the last time during a scan, or when a process dies during a cron task that you started by hand. Requests and locks no longer hang [when MongoDB does not answer](./initialization.md#when-mongodb-does-not-answer), and a document [on which an expression fails](./reactive-tasks/filters.md#expressions-that-fail) stops only itself.

Everything else is in the [changelog](https://github.com/VaclavObornik/mongodash/blob/master/CHANGELOG.md).
