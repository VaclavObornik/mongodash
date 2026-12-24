# Upgrading to 3.0

This page is for apps that use Mongodash 2.x. Plan two or three deploys: the newest 2.12, your own changes, and 3.0. First follow [Before you upgrade](#before-you-upgrade). Then read only the parts of [What changes](#what-changes) that your app uses.

> [!WARNING]
> **3.0 deletes old task records, and you cannot undo it.** In 2.x the regular cleanup never ran, because of a bug. In 3.0 it runs, by default for the first time 24 hours after the first start. See [The regular cleanup runs](#the-regular-cleanup-runs).

These changes affect the most apps:

1.  [The `filter` of a reactive task](#a-filter-is-a-find-query) is a query, exactly as in `find()`.
2.  [The regular cleanup](#the-regular-cleanup-runs) deletes old task records.
3.  [Monitoring](#monitoring-is-off-until-you-turn-it-on) is off until you turn it on.
4.  [`init()`](#init-refuses-wrong-options) and [`reactiveTask()`](#wrong-options-are-refused) refuse options that they do not know.
5.  [A run that never finished](#a-run-that-never-finished-counts-as-an-attempt) uses up an attempt.

## What 3.0 needs

| | Needed | Recommended |
| :--- | :--- | :--- |
| Mongodash 2.x | 2.12.0 or newer for a [rolling deploy](#rolling-deploy) | The newest 2.12 |
| Node.js | 20 or newer. Driver 7 needs 20.19, driver 8 needs 22.24. | 22.24 or newer |
| The `mongodb` driver | 4.9 or newer | 8, or 7.9 and newer |
| MongoDB server | 7, 8 or 9. Reactive tasks need a replica set, as before. | |
| Prometheus client, only for metrics | `prom-client` 14 or newer, or `@prometheus-io/client` 0.16 or newer, which needs Node.js 22 | `@prometheus-io/client`. With Node.js 20, stay with `prom-client`. |

Look at your versions:

```bash
node --version
npm ls mongodb
```

**Update the driver when it is older than 7.8.0.** All older versions, also the last 4.x, 5.x and 6.x, have the critical security problem [GHSA-qmhq-mh7j-xr7c](https://github.com/advisories/GHSA-qmhq-mh7j-xr7c). An attacker who controls the DNS answers can lead a `mongodb+srv://` connection to another server. A `mongodb://` connection is not affected. With a Node.js older than 22.24, take driver 7:

```bash
npm install mongodb@7
```

A new major version of the driver has breaking changes of its own. So update the driver while you still run 2.12, in a deploy of its own.

If you have to stay on 4.x, use 4.17. Versions before 4.13 go on using a connection that was cut without a word, so tasks can stop for about a minute.

### A client from mongoose or another package

-   **Who:** apps with reactive tasks that pass `mongoClient` to `init()`, when the client comes from another major version of `mongodb` than the one that Mongodash uses.
-   **2.x:** the first change of a document with an `ObjectId` could stop all reactive tasks, without an error.
-   **3.0:** `reactiveTask()` throws. Cron tasks and `withLock()` work with such a client.
-   **Do:** run `npm ls mongodb`. When it shows two major versions, install the one of the other package in your app, for example `npm install mongodb@7`. See [A client from mongoose or another package](./initialization.md#a-client-from-mongoose-or-another-package).

## Before you upgrade

Do these steps while your app still runs 2.x. Steps 3 and 6 are only for reactive tasks.

### Step 1: Deploy the newest 2.12

```bash
npm install mongodash@2.12
```

An upgrade from an older 2.x to 2.12 needs no change in your code. Deploy it to **all** instances. Older versions can lose tasks when they run together with 3.0.

### Step 2: Read what 2.12 reports

2.12 reports some of the mistakes that 3.0 refuses: most wrong options of a reactive task, a few conditions in a `filter`, wrong ids and functions of cron tasks, and a `runCronTask()` inside a cron task. The reports go to [`onError`](./error-handling.md#onerror), and unknown task options go to [`onInfo`](./error-handling.md#oninfo). Run it with all your tasks, and search the log of the app:

```bash
grep -iE "version 3\.0|unknown options are ignored" app.log
```

Correct what you find. **An empty result does not mean that you are ready.** For everything else, go through [What changes](#what-changes). Look above all at the [filters](#filters-of-reactive-tasks), the [watched fields](#watched-fields), [`init()`](#init-refuses-wrong-options), the [durations and cron expressions](#durations), the [callers](#a-caller-must-call-the-task-and-return-its-promise), [`withLock()`](#withlock-refuses-values-that-cannot-protect-anything) and the [retries by hand](#retryreactivetasks-refuses-a-query-that-is-not-exact).

### Step 3: Compare your filters

This script says how many documents the same `filter` selects in 2.12 and in 3.0. Run it in `mongosh` on a database where 2.12 runs with your tasks. It only reads, but in a big collection it can take long.

Run it **before** 3.0 starts there for the first time. After that, the stored filter of 2.12 is gone.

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

If you have set `globalsCollection`, use its name instead of `_mongodash_globals`.

-   **Both numbers are 0:** the filter means the same.
-   **3.0 adds documents:** the task runs for all of them after the first start of 3.0. With `evolution: { reconcileOnTriggerChange: false }`, it runs for each of them only at its next change.
-   **3.0 leaves documents out:** the task does not run for them any more.
-   **MongoDB refuses the query, or 3.0 leaves out everything:** the filter is probably an expression. See [A filter is a `find()` query](#a-filter-is-a-find-query).

If a difference is not what you want, see [Keep the old meaning](#keep-the-old-meaning).

### Step 4: Change your code

Go through [What changes](#what-changes). This command finds most of the places:

```bash
grep -rnE "\binit\(|onError|onInfo|mongoClient|monitoring|CleanupInterval|[tT]askCaller|TaskFilter|reactiveTask\(|watchProjection|retryPolicy|cleanupPolicy|getDocument\(|deferCurrent|throttleAll|ReactiveTasks\(|[cC]ronTask|withLock\(|PostCommitHook|PrometheusMetrics|serveDashboard" src
```

It does not find [durations](#durations) that come from another file, for example from your config.

Almost all changes work with 2.12 too. So make them first, deploy them with 2.12, and change only the version later. These need 3.0:

-   the options `monitoring.client` and `frameAncestors`
-   the type argument of `getPrometheusMetrics`
-   a call that waits for the end of the cron tasks: `await stopCronTasks()`

### Step 5: Try 3.0 on a test database

```bash
npm install mongodash@3
```

Start the app once and run your tests. With TypeScript, run your compiler too. `init()`, `cronTask()` and `reactiveTask()` refuse wrong options at once, and the error says what to write.

They reject their promise. So write `await` before each call, and let the start of the app fail:

-   A rejected call without `await` ends the process.
-   When you catch the error and only log it, the task is not registered. It never runs.

### Step 6: Decide about old task records

[Count the records](./reactive-tasks/policy-cleanup.md#how-the-regular-cleanup-works) that the first cleanup of 3.0 will delete. If you want to keep them, see [The regular cleanup runs](#the-regular-cleanup-runs).

Then make a copy of the records, right before the deploy. You need it only when you go back to 2.12 after that cleanup. Run this in `mongosh`, with the names of your collections that have reactive tasks:

```javascript
for (const name of ['orders', 'users']) {
    db.getCollection(`${name}_tasks`).aggregate([{ $out: `${name}_tasks_before_v3` }]);
}
```

The copies need as much space as the records. Drop them when you are sure that you do not go back: `db.orders_tasks_before_v3.drop()`.

## Rolling deploy

Instances of 2.12.0 or newer and of 3.0 can run at the same time. From an older version, stop all old instances before you start 3.0: they take tasks that only 3.0 selects, and finish them without any work. Without reactive tasks, a rolling deploy works from every 2.x version.

1.  Follow [Before you upgrade](#before-you-upgrade).
2.  **Do not raise a `handlerVersion` in the deploy from 2.12 to 3.0.** An instance of 2.12 that is still running takes some of the tasks that have to [run again](./reactive-tasks/evolution.md#a-new-handler), and finishes them with the old handler. The new handler then never runs them. Raise it in the next deploy, when all instances have 3.0.
3.  Do not change a `filter` or a `watchProjection` in this deploy either. You can change the `cleanupPolicy`, the `reactiveTaskCleanupInterval` and `reconcileOnTriggerChange`. The easiest way is to set them already with 2.12.
4.  Do some of your instances run no reactive tasks (`reactiveTaskConcurrency: 0`)? Then update the instances with workers first, or finish the deploy within an hour. Otherwise a 2.12 worker can finish the tasks that only 3.0 selects without a run. See [Rolling deploys](./reactive-tasks/evolution.md#rolling-deploys).
5.  Deploy 3.0 as you always do. Finish before the first cleanup, by default 24 hours after the first start of 3.0.

At its first start, 3.0 goes on from the point where 2.12 has stopped. The [leader](./reactive-tasks/core-concepts.md#the-leader-planner), the one instance that plans the tasks, scans a collection only when 3.0 selects documents that 2.12 does not. It asks the database for that first. It scans to be sure when the answer takes longer than 2 seconds for a task or 10 seconds for all tasks, and when a filter uses `$$NOW`. A document that has not changed does not run again because of a scan.

### While both versions run

| What | How it works |
| :--- | :--- |
| Reactive tasks | Any instance can lead. While 3.0 leads, 2.12 leaves a task to 3.0 when only 3.0 selects its document. While 2.12 leads, it can finish such a task without a run. Then the task runs when 3.0 leads again. With `reconcileOnTriggerChange: false`, it runs only at the next change of its document. When the lead goes back to 2.12, it scans the same collections as after a [rollback](#rollback). |
| Cron tasks and `withLock()` | Work together with 2.x. Runs and locks do not overlap. |
| The dashboard | Both versions show the same tasks. |
| Metrics in the `cluster` mode | 2.12 and 3.0 answer with different totals. Ignore `rate()` and `increase()` until the last 2.12 instance has stopped. |
| `cleanupPolicy` with `sourceDocumentDeletedOrNoLongerMatching` | Each version deletes the records of documents that only the other version selects, when they are older than `keepFor`. The other version then runs the task again. The default of 24 hours is long enough for a short deploy. With a shorter `keepFor`, set `deleteWhen: 'never'` until the deploy is over. |
| The corrections of 3.0 | They apply only to work that an instance of 3.0 does. For example, 2.12 still repeats a [lost run](#a-run-that-never-finished-counts-as-an-attempt) without a limit, and as the leader it can still miss a change that comes during a scan. |

## Rollback

You can go back to 2.12 at any time, also with a rolling deploy:

```bash
npm install mongodash@2.12
```

2.12 goes on from the point where its last leader stopped. It scans the collections of the tasks with a `filter` or a `handlerVersion` above 1 once. When MongoDB does not have the old changes any more, it scans all collections. Documents that have not changed do not run again.

Did you raise a `handlerVersion` with 3.0? Then the tasks that still wait because of it run with 2.12, and once more when you deploy 3.0 again.

Do not use query operators that 2.12 refuses, such as `$elemMatch` or `$mod`, in a `filter` until you are sure that you do not go back.

**The first cleanup of 3.0 is the limit.** It runs 24 hours after the first start by default. Before it, you lose nothing. After it, the deleted records are gone:

-   With the default policy, these are records of deleted documents. Nothing runs again.
-   With `sourceDocumentDeletedOrNoLongerMatching`, these can be records of documents that 2.12 still selects. Without a record, 2.12 runs the task for them again. So put the records back from [your copy](#step-6-decide-about-old-task-records) **before** you start 2.12:

    ```javascript
    for (const name of ['orders', 'users']) {
        db.getCollection(`${name}_tasks_before_v3`).aggregate([
            { $merge: { into: `${name}_tasks`, on: ['sourceDocId', 'task'], whenMatched: 'keepExisting' } },
        ]);
    }
    ```

To have more time to decide, set `deleteWhen: 'never'` or a longer `reactiveTaskCleanupInterval` in the release with 3.0.

**When you deploy 3.0 again later**, the first cleanup can run right after the start, because 3.0 remembers its first start. To get the full time again, run this before the deploy:

```javascript
db.getCollection('_mongodash_globals').updateOne(
    { _id: '_mongodash_planner_state' },
    { $unset: { cleanupPlannedAt: '', lastCleanupAt: '' } },
);
```

### Back to a version before 2.12

Stop **all** instances first. Then remove the old position, and start the old version. It scans all collections once.

```javascript
db.getCollection('_mongodash_globals').updateOne(
    { _id: '_mongodash_planner_meta' },
    { $unset: { streamState: '', reconciliation: '', reconciliationState: '' } },
);
```

No instance may run when you do this, because a running leader writes its position back.

## What changes

| You use | Read |
| :--- | :--- |
| Anything | [init()](#init), [durations and cron expressions](#durations), [errors and events](#errors-and-reports) |
| Reactive tasks | [Filters](#filters-of-reactive-tasks), [watched fields](#watched-fields), [other options](#other-options-of-a-task), [cleanup and retries](#cleanup-and-retries), [handlers](#handlers-callers-and-filters), [lists and retries by hand](#listing-and-retrying-tasks) |
| Cron tasks | [Cron tasks](#cron-tasks), [callers](#a-caller-must-call-the-task-and-return-its-promise) |
| `withLock()`, `withTransaction()` | [Locks and transactions](#locks-and-transactions) |
| `getPrometheusMetrics()` | [Metrics](#metrics) |
| The dashboard or its HTTP API | [Dashboard](#dashboard-and-http-api) |
| TypeScript, or the testing helpers | [TypeScript and tests](#typescript-and-tests) |

`processInBatches()` needs no change.

In the lists below, **Who** says who is affected. If that is not you, go on with the next part.

## init()

### init() refuses wrong options

-   **Who:** apps that pass fields of their own to `init()`, for example a whole config object, and apps with a wrong value.
-   **2.x:** used something else, without an error.
-   **3.0:** `init()` throws and names the option.
-   **Do:** pass only the [options of Mongodash](./initialization.md#options-reference). 2.12 does not report these mistakes.

| You wrote | 2.x did | Write instead |
| :--- | :--- | :--- |
| An unknown option, such as `runCronTask` or `serviceName` | Ignored it. Your cron tasks ran although you wanted them off. | The right name, or leave it out |
| An option of the driver, such as `maxPoolSize` | Ignored it | `clientOptions: { maxPoolSize: 20 }` |
| `cronExpressionParserOptions: { timezone }`, or a `tz` that does not exist | Used the time zone of the process, or failed later | `{ tz: 'Europe/Prague' }` |
| `runCronTasks` or `monitoring.enabled` as a text, such as `'false'` or `'true'` | Read both texts as `true` | `true` or `false`, for example `process.env.RUN_CRON !== 'false'` |
| `visibilityTimeoutMs` that is `NaN`, `0`, negative, `Infinity` or a text such as `'1m'` | Ran a task several times at once, or never | Milliseconds, such as `60000` |
| `cronTaskConcurrency` that is `0`, negative or `NaN` | Ran one cron task at a time | `runCronTasks: false` for none |
| `reactiveTaskConcurrency: null` | Ran no tasks. 3.0 does not refuse it: `null` means "not given", so the instance runs 5 tasks at a time | `0` for none |
| `reactiveTaskConcurrency` that is negative, `NaN` or `''` | Ran one task at a time, or none for `''` | `0` for none |
| `monitoring.pushIntervalMs` that is `NaN` or below `1` | Saved the metrics without a pause | `scrapeMode: 'local'` for no saves |
| Another `monitoring.scrapeMode` or `readPreference` than the documented ones | Ignored it, or failed later | A [documented value](./reactive-tasks/monitoring.md#configuration) |
| `instanceId` that is an object | Planned no reactive task | `id.toHexString()` |
| A caller, a filter, `onError` or `onInfo` that is not a function | Failed at every run, or used the default | A function, or leave it out |
| `w=0` in the connection string, or `writeConcern: { w: 0 }` in the client | Ran no reactive task, and lost locks | Remove it. Set it only on your own operations. |

`null` and `undefined` mean that an option is not given. A number as a text, such as `'60000'` from the environment, is accepted.

### Durations

-   **Who:** apps with a duration text that 2.x read only in part. This can be the interval of a cron task, `debounce`, `keepFor`, `reactiveTaskCleanupInterval`, or a time in a `retryPolicy`.
-   **2.x:** took the parts that it understood and ignored the rest.
-   **3.0:** refuses the text. 2.12 does not report it.
-   **Do:** write only numbers with units, such as `'1h 30m'`. Search your durations for everything else: a capital `M`, a comma inside a number, a number without a unit, and other words and signs.

| You wrote | 2.x read | Write instead |
| :--- | :--- | :--- |
| `'1M'`, `'30M'` | Minutes | `'1m'` for a minute, `'1mo'` for a month |
| `'1,5h'` | 15 hours | `'1.5h'` |
| `'1h30'`, `'1h 10 sek'` | 1 hour | `'1h 30m'`, `'1h 10s'` |
| `'1,000ms'` | 1 second | `'1000ms'` |
| `'PT5M'`, `'P1D'` | 5 minutes, 1 day | `'5m'`, `'1d'` |
| `'every 5 minutes'`, `'5 min.'` | 5 minutes | `'5m'` |
| `'half an hour'` | 1 hour | `'30m'` |

### Cron expressions need all fields

-   **Who:** apps with a cron expression that has fewer than 5 fields, for example an empty one from a variable that is not set. Also a `retryPolicy` of the type `cron` without an `expression`.
-   **2.x:** filled in the missing fields. An empty expression meant every minute.
-   **3.0:** refuses the expression. Names such as `@daily` still work.
-   **Do:** write 5 or 6 fields, such as `CRON 0 3 * * *`.

### One time zone for all cron expressions

-   **Who:** apps that set `cronExpressionParserOptions: { tz }`, and also use a cron expression in `reactiveTaskCleanupInterval` or a `retryPolicy` of the type `cron`.
-   **2.x:** used `tz` only for cron tasks, and the time zone of the process for these two.
-   **3.0:** uses `tz` for all of them.
-   **Do:** check that the times are what you want.

### Errors and reports

**`onError` always gets an `Error`.** When a handler throws something else, such as `{ code: 5 }`, 2.x passed it on as it was. In 3.0 you get an `Error`, and the original value is in `cause`. A real error reaches you as before, for example one of MongoDB. So when you read a field of the error, look in both places:

```javascript
// Before
onError: (err) => log(err.code)

// Works with 2.12 and 3.0
onError: (err) => log(err.code ?? err.cause?.code)
```

`runCronTask()` still rejects with the original value.

**`onError` gets new reports**, so an alert can fire for something that was silent before:

| Report | What to do |
| :--- | :--- |
| `Nobody plans these reactive tasks: ...` | The leader has not registered these tasks for 15 minutes. [Register the same tasks in every process](./reactive-tasks/core-concepts.md#several-apps-or-process-types-on-one-database), or give each app its own `globalsCollection`. During a long deploy of new tasks, this report is normal. |
| `The lock '...' was lost while its callback was running ...` | See [When the lock expires](./with-lock.md#when-the-lock-expires). |
| `The task caller ended without calling the task ...` | See [Callers](#a-caller-must-call-the-task-and-return-its-promise). |
| `cronTaskFilter failed for the task ...`, the same for `reactiveTaskFilter` | Your filter threw. Only this task does not run on the instance. In 2.x no task ran. |
| `The cron task '...' does not run, because its interval gives no next time ...` | The interval function failed. In 2.x you got only the error of the function. Now it is in `cause`. |
| `Reactive task '...' was planned and skipped twice ...` | Its `filter` or `watchProjection` has a `$function` with random numbers or the current time. Take them out. |
| `No reactive task can handle these documents ...` | The text in their `_id` is [not valid UTF-8](./reactive-tasks/guides.md#unusual-documents). In 2.x, one such document stopped all reactive tasks. |

**A change that cannot be processed is not skipped any more.** 2.x went on without it, and nobody saw an error. 3.0 tries it again, and until this works, no later change of any reactive task is handled. `onError` gets `The change stream keeps failing, so reactive tasks do not see new changes ...` at once, and again every hour. Look at the original error, which is in `cause`.

When your `onError` itself fails, both errors are printed with `console.error`. In 2.x they were lost. This happens for example with `onError: logger.error`, when the logger needs its `this`. Write `onError: (err) => logger.error(err)`.

### onInfo gets fewer events

-   **Who:** apps that count the events of `onInfo` by their `code`.
-   **2.x:** sent some events two or three times, for example `CODE_REACTIVE_TASK_PLANNER_STOPPED`. `CODE_CRON_TASK_STARTED` also came once during `init()`, without a `taskId`.
-   **3.0:** sends one event for each thing that has happened. The events about a run of a reactive task also have the name of the task, in the new field `task`, and `CODE_REACTIVE_TASK_FAILED` has a [`status`](./error-handling.md#a-failed-run).
-   **Do:** check the limits of your alerts.

## Filters of reactive tasks

### A filter is a `find()` query

-   **Who:** tasks with an aggregation expression in the `filter`, outside `$expr`. Also tasks with an empty list of conditions, such as `{ $and: [] }`. This can happen when your code builds the list.
-   **2.x:** translated the filter to an expression, and accepted both.
-   **3.0:** `reactiveTask()` refuses them and says what is wrong.
-   **Do:** put the expression into `$expr`. 2.12 understands the new form too.

| You wrote | Write instead |
| :--- | :--- |
| `{ $gt: ['$spent', '$budget'] }` | `{ $expr: { $gt: ['$spent', '$budget'] } }` |
| `{ dueAt: { $lte: '$$NOW' } }` | `{ $expr: { $lte: ['$dueAt', '$$NOW'] } }` |
| `{ status: '$expected' }` | `{ $expr: { $eq: ['$status', '$expected'] } }` |
| `{ $and: ['$isPaid', '$isSent'] }` | `{ $expr: { $and: ['$isPaid', '$isSent'] } }` |
| `{ $not: { status: 'paid' } }` | `{ $nor: [{ status: 'paid' }] }` |
| `{ status: { $eq: { $literal: 'paid' } } }`, `{ at: { $gte: { $toDate: '2026-01-01' } } }` | The value itself: `{ status: 'paid' }`, `{ at: { $gte: new Date('2026-01-01') } }` |
| A text that really starts with `$`: `{ price: '$5.' }` | A regular expression: `{ price: /^\$5\.$/ }` |
| `{ $expr: { status: 'paid' } }`. This was always true, so the task ran for every document. | `{ status: 'paid' }` |
| An empty list: `{ $and: [] }`, `{ $or: [] }` or `{ $nor: [] }` | Leave the operator out when there are no conditions. Be careful with `$or`: an empty one selected no document in 2.x. |
| `$rand` or `$$USER_ROLES` in an expression | Decide in the handler, or compare a stored field |
| `{ customerId: getId() }` with a forgotten `await`. The task never ran. | `{ customerId: await getId() }` |
| An invalid date, such as `{ at: { $gte: new Date(process.env.SINCE) } }` without the variable. It counted as 1970. | Check the value first |

3.0 refuses everything that `find()` refuses. One more example is a regular expression in `$ne`: instead of `{ name: { $ne: /^test/ } }`, write `{ $nor: [{ name: /^test/ }] }`.

See also [Filters](./reactive-tasks/guides.md#filters) and [Filters that are refused](./reactive-tasks/guides.md#filters-that-are-refused).

### Some queries select other documents

This change gives no error. [The script](#step-3-compare-your-filters) shows if it affects your data.

-   **Who:** tasks with one of the conditions in the table.
-   **2.x:** the translation did not always select the same documents as `find()`.
-   **3.0:** selects what `find()` returns.
-   **Do:** nothing, if the new meaning is what you want.

| Condition | 2.x | 3.0 |
| :--- | :--- | :--- |
| `{ n: { $lt: 5 } }` | Also selects documents where `n` is `null` or missing | Only numbers below 5 |
| `{ n: { $gt: 5 } }` | Also selects texts, dates and booleans | Only numbers above 5 |
| `{ roles: 'admin' }`, with a list in `roles` | Selects nothing | Selects `['admin', 'editor']` |
| `{ roles: { $ne: 'admin' } }`, with a list in `roles` | Selects every list | Does not select a list with `'admin'` |
| `{ 'items.sku': 'A-1' }`, with a list in `items` | Selects nothing | Looks into every item |
| `{ n: { $type: 'number' } }`, `{ name: { $in: [/^a/] } }` | Selects nothing | Works as in `find()` |
| `{ 'items.0': { $exists: true } }` | Also selects empty lists | Only lists with at least one item |
| `{ customerId: undefined }`, with `ignoreUndefined: true` in the options of the client | Selects documents without a customer | Selects **every** document, as in `find()`, because the driver leaves the condition out |
| Any filter, in a collection with a default [collation](https://www.mongodb.com/docs/manual/reference/collation/) | The tasks of this collection never ran | They start to work, so the handler runs for every document that matches. The filter compares texts exactly, without the collation. |

### Keep the old meaning

Write the old meaning as a query:

```typescript
// 2.x: also selected orders without an amount
filter: { amount: { $lt: 100 } }

// 3.0
filter: { $or: [{ amount: { $lt: 100 } }, { amount: null }] }
```

Or use the expression that 2.12 has stored, inside `$expr`. In a busy collection, read [Performance](./reactive-tasks/guides.md#performance) first. This prints it:

```javascript
db.getCollection('_mongodash_globals')
    .findOne({ _id: '_mongodash_planner_meta' }).tasks['sync-order'].triggerConfig.filter;
```

## Watched fields

### A watchProjection must watch fields

-   **Who:** tasks with a `watchProjection` from the table.
-   **2.x:** did not run the task for some or for all changes, without an error. 2.12 does not report it.
-   **3.0:** `reactiveTask()` throws and says what to write.
-   **Do:** correct it. The watched values are then new, so the task runs **once more for every document**, also for old ones. Only a constant that you write as `$literal` does not cause this.

| You wrote | 2.x did | Write instead |
| :--- | :--- | :--- |
| `{ address: { city: 1 } }` | Ran once for each document, and never for a change | `{ 'address.city': 1 }` |
| `{ status: 2 }`, `{ status: 'status' }`, `{ status: null }` | The same | `{ status: 1 }`. For a constant on purpose: `{ version: { $literal: 2 } }` |
| `['status']` | The same | `{ status: 1 }` |
| `{ customer: 1, 'customer.email': 1 }` | Used only the last one | `{ customer: 1 }` |
| `$$NOW`, `$$CLUSTER_TIME`, `$currentDate`, `$rand` or `$$USER_ROLES` | Could finish the task without its work | Watch the stored date, `{ dueAt: 1 }`, and compare it with the time in the handler |

If the old documents must not run again, set `evolution: { reconcileOnTriggerChange: false }` in the same deploy. Then each document runs at its next change.

**Do several tasks share one `watchProjection` object that you change between the calls of `reactiveTask()`?** 2.x watched the fields of the first task for all of them. 3.0 reads the object at each call. Write a new object for each task.

## Other options of a task

### Wrong options are refused

-   **Who:** apps with one of these mistakes in a call of `reactiveTask()`.
-   **3.0:** `reactiveTask()` throws.
-   **Do:** correct the option. 2.12 reports the mistakes, except the ones with a star.

| You wrote | 2.x did | Write instead |
| :--- | :--- | :--- |
| An unknown option, such as `fliter` or `retryPolicy.maxAttemps` | Ignored it. The task ran for every document, or with the default policy. | The right name |
| A field of your own, such as `description` | Ignored it | Take it out before the call. See the note below for classes. |
| `retryPolicy.maxAttempts` that is `NaN` or a fraction, or negative and not `-1` * | Never gave up with `NaN`. Failed after the first run with a negative number. | A whole number, or `-1` for no limit |
| `retryPolicy.factor` that is `NaN`, `0` or negative * | Retried without a pause, from the second retry on | A positive number |
| `cleanupPolicy` that is not an object, or an unknown `deleteWhen` | Used the default | See [Cleanup Policy](./reactive-tasks/policy-cleanup.md) |
| A negative `cleanupPolicy.keepFor` * | Deleted records without a delay | A [duration](#durations) |
| `retryPolicy.resetRetriesOnDataChange` as a text, such as `'false'` * | Read it as `true` | `true` or `false` |
| `retryPolicy` or `evolution` that is `false` * | Used the default | Leave it out |
| `executionHistoryLimit` that is not an integer | Used the integer part, or the default | An integer |
| A negative `executionHistoryLimit` * | Kept the oldest runs and never showed a new one | `0` for no history |
| `evolution.handlerVersion: NaN` | Ignored it | An integer |
| `collection` that is a view or a time-series collection * | Ran for the documents that existed, never for a change | A normal collection. MongoDB reports no changes of the others. |
| `collection` from another database | Used the collection of the same name in the default database | A collection of the default database |
| `collection` without a name, a `task` that is not a text, a `handler` that is not a function | Never ran, or failed at every run | |

You can still pass an instance of a class with fields of its own, such as an injected service. There, Mongodash refuses only a name that looks like a misspelled option.

`maxAttempts: null` means the default of 5 attempts now. In 2.x the task failed after its first run.

## Cleanup and retries

### The regular cleanup runs

-   **Who:** apps that need the task records of documents that no longer exist, for example as a history.
-   **2.x:** never ran the regular cleanup, because of a bug. It deleted records only at the end of a scan, and right after the deletion of a document when its record was already older than `keepFor`.
-   **3.0:** runs it every `reactiveTaskCleanupInterval`, 24 hours by default. A scan deletes nothing any more. The deletion of a document still does.
-   **Do:** [count the records](./reactive-tasks/policy-cleanup.md#how-the-regular-cleanup-works) that it will delete. To keep them, say so in the task.

```typescript
await reactiveTask({
    task: 'invoice',
    collection: 'orders',
    handler,
    cleanupPolicy: { deleteWhen: 'never' }, // or a longer time: { keepFor: '90d' }
});
```

What it deletes:

-   records whose document is gone, in every status, also `failed`
-   with `deleteWhen: 'sourceDocumentDeletedOrNoLongerMatching'`, also records of documents that do not match the `filter` any more
-   only records without a change or a run for `keepFor`, 24 hours by default
-   only records of tasks that are registered in your code

The first cleanup runs one interval after the first start of 3.0. A restart does not move this date. `onInfo` reports it with the code `CODE_REACTIVE_TASK_CLEANUP_SCHEDULED`. With a cron expression as the interval, the first cleanup comes at the next such time, which can be soon.

Does a job drop your collection and fill it again? Then the cleanup can delete all its records in the gap, and the task runs again for every document. See [the way out](./reactive-tasks/policy-cleanup.md#a-job-that-drops-and-refills-the-collection).

### A run that never finished counts as an attempt

-   **Who:** tasks with a low `maxAttempts`, above all `maxAttempts: 1`, when their process is killed or crashes.
-   **2.x:** another instance ran the task again, without a limit.
-   **3.0:** a lost run uses up an attempt, for every task that ran in the process at that moment. When no attempt is left, the task is `failed`, and its error starts with `Abandoned:`. When the process dies right after it has taken the task, this happens although your handler did not run.
-   **Do:** use at least `maxAttempts: 2`. A handler that throws then gets the second attempt too. Call `stopReactiveTasks()` before the process exits. This makes lost runs rare.

To find and repeat such tasks:

```typescript
await retryReactiveTasks({ status: 'failed', errorMessage: 'Abandoned:' });
```

See [Runs that never finish](./reactive-tasks/policy-retry.md#runs-that-never-finish).

### A retry by hand gives a task all its attempts

-   **Who:** apps that retry many failed tasks at once, with `retryReactiveTasks()`, the dashboard, or `onHandlerVersionChange`.
-   **2.x:** a retried task had one attempt.
-   **3.0:** it has all of them, with their pauses, and the time for `maxDuration` starts again. After `deferCurrent()`, this time starts again too. The attempts did so already in 2.x.
-   **Do:** fix the cause before you retry many tasks. A task that still fails calls your service up to 5 times by default, not once. Does your code read the field `attempts` as the number of all runs? It starts from zero now more often.

### throttleAll() holds when the handler throws

-   **Who:** handlers that call `throttleAll()` and then throw.
-   **2.x:** ignored the pause.
-   **3.0:** keeps it. The failed task waits for its end too.
-   **Do:** nothing, if this is what you wanted.

## Handlers, callers and filters

### A caller must call the task and return its promise

-   **Who:** apps with a `taskCaller`, `reactiveTaskCaller` or `cronTaskCaller` that catches the error of the task, skips the task, or starts it later (a queue, `setImmediate`).
-   **2.x:** the caller decided the result of a reactive task. When it hid an error, the task was `completed`, and the failed work was never repeated. A skipped cron task stayed locked.
-   **3.0:** the task decides its result. A caller that ends without a call of the task is an error. A skipped reactive task then uses up its attempts, and a skipped cron task is tried again within 5 minutes.
-   **Do:** let every path end with the promise of the task. TypeScript refuses most of the other callers, so look above all at JavaScript. To leave tasks out, use `reactiveTaskFilter` or `cronTaskFilter`. To log errors, use `onError`.

```javascript
// 2.x: the task was completed although it had failed
taskCaller: async (task) => {
    try { await task(); } catch (err) { logger.error(err); }
},

// 3.0
taskCaller: (task) => task(),
onError: (err) => logger.error(err),
```

A caller with a time limit still works: when it rejects, the run has failed. For a cron task, `runCronTask()` now rejects at that moment, although your code can still be running. See [Task caller](./initialization.md#task-caller).

### Wrong values in deferCurrent() and throttleAll()

-   **Who:** handlers that pass something else than a number of milliseconds or a valid `Date`.
-   **3.0:** the call throws a `TypeError`, so the run fails and `onError` gets the reason.

| You wrote | 2.x did | Write instead |
| :--- | :--- | :--- |
| A text, such as `'30'` from a header, or `'1m'` | Stopped all tasks of the instance, or failed the run without a report | `30 * 1000` |
| A dayjs or moment object | The same | `date.toDate()` |
| `undefined`, `null` | `deferCurrent()` completed the task, `throttleAll()` did nothing | Check the value first |
| `Date.now() + 60000` | Waited for decades | `60000`, or `new Date(Date.now() + 60000)` |
| `NaN`, `Infinity` | Failed the run without a report | At most 10 years |

### A change during a run ends its deferral

-   **Who:** handlers that write a watched field of their own document, for example to count the deferrals, then work on for a moment, and call `deferCurrent()`. A task without a `watchProjection` watches the whole document.
-   **2.x:** waited until the given time. Only when the handler ended right after its write, the task ran again after the `debounce`.
-   **3.0:** always runs again after the `debounce`. So it can call a busy service in a loop.
-   **Do:** add a `watchProjection` without the field that the handler writes.

### getDocument() ignores some options

-   **Who:** handlers that pass `sort`, `skip`, `limit`, `readPreference`, `readConcern` or `collation` to `getDocument()`.
-   **2.x:** used them. With a `skip`, the task ended without a run.
-   **3.0:** reads one document by its `_id`, always the newest version from the primary. It ignores all these options, except the `collation`, which counts only for the `projection`. In a transaction, the read concern of the transaction applies.
-   **Do:** remove them.

### A task filter must answer at once

-   **Who:** apps with an async `cronTaskFilter` or `reactiveTaskFilter`.
-   **2.x:** read the promise as `true`, so every instance ran every task.
-   **3.0:** `cronTask()` and `reactiveTask()` throw.
-   **Do:** load what the filter needs earlier, for example at the start, and return `true` or `false`.

## Listing and retrying tasks

### retryReactiveTasks() refuses a query that is not exact

-   **Who:** code that passes optional fields as `undefined`, a field that does not exist, or a query from a request or from settings.
-   **2.x:** ignored such a condition, and ran **more** tasks again than you wrote down.
-   **3.0:** throws an error with the `statusCode` 400, and no task runs. So a regular job that retries failed tasks can stop doing so until you correct it.
-   **Do:** check your calls. TypeScript does not report an `undefined` value.

| You wrote | 2.x did | Write instead |
| :--- | :--- | :--- |
| `{ task: 'charge', status: undefined }` | Ran every charge again | Leave the field out, or check the value first |
| `{ task: 'charge', sourceDocId: 1 }` | Ran every charge again | `{ task: 'charge', sourceDocFilter: { _id: 1 } }` |
| `{ sourceDocFilter: { customerId: undefined } }` | Ran the tasks of all documents without a customer | Check the value first |
| `{ status: 'failed,pending' }` | Ran nothing | `{ status: ['failed', 'pending'] }` |
| `{ _id: { $in: ids } }`, `{ status: { $in: [...] } }` | Worked in JavaScript | `{ _id: ids }`, `{ status: [...] }` |
| `{ hasError: 'false' }` | Read it as `true` | `{ hasError: false }` |

`getReactiveTasks()` and `countReactiveTasks()` now refuse three things too:

-   an unknown `status`. In 2.x it found nothing.
-   an operator as the `status`, such as `{ $in: [...] }`. In 2.x it worked. Write a list.
-   a `hasError` that is not `true` or `false`. In 2.x, `'false'` and `1` counted as `true`.

See [Selecting Tasks](./reactive-tasks/management.md#selecting-tasks).

### Finished tasks come last in a list

-   **Who:** code that reads the first page of `getReactiveTasks()` for one task or one collection, to find finished tasks.
-   **2.x:** finished tasks came first.
-   **3.0:** waiting tasks come first, as in a list of several collections.
-   **Do:** add a `status` to the query.

## Cron tasks

### stopCronTasks() returns a promise

-   **Who:** apps that close the database connection when they stop. Also code that passes `stopCronTasks` to something that waits for the returned value, such as `afterAll(stopCronTasks)`, and code with a lint rule against promises that nobody waits for.
-   **2.x:** returned nothing. A running cron task failed when you closed the connection.
-   **3.0:** resolves when the running tasks have finished. It also rejects each `runCronTask()` that has not started yet. In 2.x such a call waited for the next start.
-   **Do:** wait for it before you close the connection. A call without `await` works as before. Where you do not want to wait, write `void stopCronTasks()`.

```typescript
await Promise.all([stopReactiveTasks(), stopCronTasks()]);
await client.close();
```

### runCronTask() inside a cron task is always refused

-   **Who:** cron tasks that call `runCronTask()`, also in a function that they call, in the `cronTaskCaller` or in an interval function.
-   **2.x:** worked when another worker was free, or when the task did not wait for the call. Otherwise no cron task ran any more. 2.12 reports such calls.
-   **3.0:** the promise is rejected.
-   **Do:** use `scheduleCronTaskImmediately()`. It does not wait for the end of the other task.

```typescript
await cronTask('import', '1h', async () => {
    await importOrders();
    await scheduleCronTaskImmediately('send-emails'); // 2.x: runCronTask('send-emails')
});
```

### cronTask() refuses a wrong id or a wrong task

| You wrote | 2.x did | Write instead |
| :--- | :--- | :--- |
| An id that is `undefined` or an object, such as an `ObjectId` | Never ran the task. 2.12 reports it. | `String(shop._id)` |
| The id `null` | Ran the task | A text |
| The same id twice, without `await` | Never ran one of the two tasks | An own id for each task |
| Something else than a function as the task | Failed at every run. 2.12 reports it. | A function |

A number as the id still works.

### An interval function that returns a past date

-   **Who:** tasks with an interval function that can return the same past date after a run. This can be a fixed date, such as `() => new Date('2026-01-01')`, or the time of the next open item, when several items have the same time.
-   **2.x:** ran the task again about 5 times a second.
-   **3.0:** runs it again after 5 seconds. After a successful run, `onError` also gets a report. After a failed run, the pauses get longer, up to 5 minutes. A queue with one item per run gets slower: a hundred items with the same time take about 8 minutes, not 20 seconds.
-   **Do:** return a later date after each run, or `new Date()` while something is still due. Then the task runs again at once. The page about cron tasks has [examples](./cron-tasks.md#interval-as-a-function), also for a task that runs only once.

### triggerCronTask() is gone

Use `scheduleCronTaskImmediately()`. It does the same. Do not accept `import triggerCronTask from 'mongodash'` when your editor offers it: that is the default export, an object with all functions.

### getCronTasksList() sorts only by some fields

The sort accepts `_id`, `nextRunAt`, `lastRun`, `lockedTill` and `runImmediately`. It throws for other fields. In 2.x, a sort by `status` or `isRegistered` had no effect. Write `nextRunAt` instead of the internal name `runSince`.

## Locks and transactions

### withLock() refuses values that cannot protect anything

2.12 does not report these mistakes. In 3.0 the promise is rejected with a `TypeError`.

| You wrote | 2.x did | Write instead |
| :--- | :--- | :--- |
| The key `{ user: userId }`, `undefined` or `null` | Used one lock for all such keys | `` `user-${userId}` `` |
| `expireIn` that is `0`, negative, `NaN`, `Infinity` or a text | Did not lock at all | A positive number of milliseconds |
| `maxWaitForLock` or `startingDelay` that is `NaN` or a text, such as a value from the environment | Made only one attempt with such a `maxWaitForLock` | `Number(process.env.LOCK_WAIT)` |

`maxWaitForLock: Infinity` now waits until it gets the lock. In 2.x it made only one attempt.

### registerPostCommitHook() refuses the result of a call

-   **Who:** code that calls the hook itself, such as `registerPostCommitHook(session, sendMail())`.
-   **2.x:** did the work of the hook before the commit, committed the transaction, and gave an error to `onError`.
-   **3.0:** throws, so the transaction is rolled back.
-   **Do:** pass a function: `registerPostCommitHook(session, () => sendMail())`.

### A closed client rejects withTransaction()

-   **Who:** apps that close the MongoDB client while a `withTransaction()` is still running.
-   **2.x:** returned the value of the callback, although nothing was stored.
-   **3.0:** rejects.
-   **Do:** close the client last. See [Graceful Shutdown](./reactive-tasks/guides.md#graceful-shutdown).

## Metrics

### Monitoring is off until you turn it on

-   **Who:** apps that call `getPrometheusMetrics()` and do not set `monitoring.enabled`.
-   **2.x:** monitoring was on by default.
-   **3.0:** it is off, and `getPrometheusMetrics()` returns `null`. Code without a check then throws at the first scrape. In a handler of Express 4, this ends the process. When you pass `monitoring` without `enabled`, `init()` throws.
-   **Do:** turn it on, and check the result.

```typescript
await init({ uri, monitoring: { enabled: true } });

app.get('/metrics', async (req, res) => {
    const registry = await getPrometheusMetrics();
    if (!registry) return res.status(503).end();
    res.set('Content-Type', registry.contentType);
    res.end(await registry.metrics());
});
```

Did you set `monitoring: { enabled: false }` only to avoid the error about a missing package? You can remove it.

### Counters do not start from 0 any more

-   **Who:** apps with an alert or a graph on the raw value of a counter (`reactive_tasks_..._total`, `reactive_tasks_duration_seconds_...`), in the `cluster` mode, which is the default.
-   **2.x:** each instance added up what it knew, so a counter went down with a restart or another instance.
-   **3.0:** the totals are in the database and never go down. An alert such as "more than 10 failures" would stay on for ever.
-   **Do:** use `increase()` or `rate()`. Once, with the upgrade, all counters start from 0.

```
increase(reactive_tasks_duration_seconds_count{status="failed"}[1h]) > 10
```

Does your code read the document `reactive_tasks_metrics_registry`? Its form has changed. Use `getPrometheusMetrics()`.

### Gauges without a value are missing

-   **Who:** apps with an alert on `reactive_tasks_change_stream_lag_seconds` or `reactive_tasks_last_reconciliation_timestamp_seconds`.
-   **2.x:** they were 0 until their value was known. The lag stayed near 0 while the stream delivered nothing.
-   **3.0:** they are missing until then. The lag shows how far the stream is really behind, and goes up to about 20 seconds when nothing is written.
-   **Do:** set the limit for the lag to 60 seconds or more. See [Alerts](./reactive-tasks/monitoring.md#alerts).

### Which Prometheus client is used

-   **Who:** apps with both `prom-client` and `@prometheus-io/client`. Another dependency can bring one of them, see `npm ls prom-client @prometheus-io/client`.
-   **2.x:** used `prom-client`.
-   **3.0:** uses `@prometheus-io/client`. The metrics are the same.
-   **Do:** nothing, or choose the package yourself with the new option: `monitoring: { enabled: true, client }`.

Do you use the Grafana dashboard of Mongodash? Import the new file `node_modules/mongodash/grafana/reactive_tasks.json` and choose your data source. An imported dashboard does not change on its own.

## Dashboard and HTTP API

### Only the same origin can show the page in a frame

-   **Who:** apps that show the dashboard in an `<iframe>` of a page on another origin, and do not set `X-Frame-Options` or `frame-ancestors` themselves.
-   **2.x:** every page could do that.
-   **3.0:** the browser refuses the frame.
-   **Do:** name the origin of that page. See [Embedding in Another Page](./dashboard.md#embedding-in-another-page).

```typescript
await serveDashboard(req, res, { frameAncestors: ['https://admin.example.com'] });
```

### A command from another site needs its exact origin

-   **Who:** pages on another site that retry reactive tasks or trigger cron tasks through the API, when your app allows every origin.
-   **2.x:** `Access-Control-Allow-Origin: *` was enough.
-   **3.0:** these two requests get a `403`. Reading still works.
-   **Do:** name the origin: `cors({ origin: 'https://admin.example.com', credentials: true })`. See [Requests From Other Sites](./dashboard.md#requests-from-other-sites).

### The API is stricter and returns fewer fields

| Who | 2.x | 3.0 |
| :--- | :--- | :--- |
| Scripts that send `POST .../api/reactive/retry` with a `status` that does not exist, such as `error` | `200`, nothing ran | `400` |
| Scripts that read internal fields from `GET .../api/reactive/list`, such as `triggerSignature` | Returned them | Returns only the fields in `node_modules/mongodash/dist/openapi.json` |
| Scripts that read a 64-bit `sourceDocId` above 2^53 | `{ "high": 287445236, "low": 2112454657, "unsigned": false }` | The digits as a text: `"1234567890123456513"`. The filter `sourceDocId` accepts it. |
| Scripts that read the first page of the list of one task or one collection, to find finished tasks | They came first | They come last. Add a `status`. |

## TypeScript and tests

| What the compiler or a test says | Do |
| :--- | :--- |
| `mongodash` has no `waitUntil`, `waitUntilReactiveTasksIdle`, `assertNoReactiveTaskErrors`, `configureForTesting`, `resolveWhitelistFilter` or `WhitelistRule` | Import them from `mongodash/testing`. This works with 2.12 too. |
| `getMetricsAsJSON()` and other methods are missing on the result of `getPrometheusMetrics()` | Pass the type of your client: `getPrometheusMetrics<Registry>()`. The object is the same. |
| `enabled` is missing in `monitoring` | Set it to `true` or `false` |
| `mongodash` has no `CODE_REACTIVE_TASK_UNKNOWN_OPTIONS` | Remove the code. 3.0 refuses unknown options. |
| `'status'` or `'isRegistered'` cannot be a sort field of `getCronTasksList()` | See [above](#getcrontaskslist-sorts-only-by-some-fields) |
| `lastRuns` is missing in a `CronTaskRecord` that your test builds | Add `lastRuns: []` |
| `Promise<void>` is not assignable to `void`, at `stopCronTasks()` | [Wait for it](#stopcrontasks-returns-a-promise), or write `void stopCronTasks()` |
| `assertNoReactiveTaskErrors()`: `'since' must be a Date` | Pass the time when the test started. Without it, the check always passed in 2.x. |
| `assertNoReactiveTaskErrors()` finds an error of a task with `executionHistoryLimit: 0` | 2.x did not see such errors. When you expect the error, list it in `excludeErrors`. |
| `waitUntilReactiveTasksIdle()` ends with a timeout in a test that sets `Date` to the past or freezes it | Keep the real time. The tasks were not run in 2.x either, but the helper did not say so. |

Did you add a file with `declare module 'prom-client'` for an older 2.x? Delete it.

## Smaller changes

| Who | What is different |
| :--- | :--- |
| You search your logs for the text of a lock error | It is `LockAlreadyAcquiredError: ...`, not `Error: ...`. In code, use `isLockAlreadyAcquiredError(error)`. |
| You use the rejection of `reactiveTask()` to notice that the database is down | When only the indexes cannot be created, the error goes to `onError`. `startReactiveTasks()` creates them again, or rejects. |
| A task has kept its name and moved to another collection | The new collection is scanned now. Waiting records in the old one stay `pending`. 2.x did not scan, and gave the old records to the new handler. [Delete them](./reactive-tasks/policy-cleanup.md#how-the-regular-cleanup-works) after the deploy. |
| A task watches `orders_tasks`, and another one watches `orders` in the same process | It gets the task records now. In 2.x it got the documents of `orders`, or never ran. Delete its old records: `db.orders_tasks.deleteMany({ task: '<name of the watching task>' })`. |
| You use `reconcileOnTriggerChange: false` | When the last leader did not have the task, its collection is scanned now, because changes were missed. The task then also runs for old documents that match and have no task record yet. |
| You use `onHandlerVersionChange: 'reprocess_all'` | A task that is running when the leader resets the tasks runs once more, with the new handler. In 2.x the new handler never ran it. |
| Your replica set has an arbiter | When its only secondary is down and a scan is due, `startReactiveTasks()` waits until the secondary is back. |
| A script of yours reads the state of the planner | It is in the document `_mongodash_planner_state` now. The old one, `_mongodash_planner_meta`, still holds the lock of the leader. |
| You installed `bson` only for Mongodash | You can remove it. Mongodash uses the one of your driver. |
| You use the images or the website files in the npm package | They are not in the package any more. The Markdown files of the docs are. |

## Better without any change

-   **No lost work in more cases**: the last change of a document during a scan, a failover with `w: 1`, a lost reply of the database, a cron task that you started by hand in a process that then died.
-   **Nothing hangs for ever**: requests, locks and elections go on [when MongoDB does not answer](./initialization.md#when-mongodb-does-not-answer).
-   **One bad document stops only itself**: [an expression that fails on it](./reactive-tasks/guides.md#expressions-that-fail-on-a-document), or [broken text](./reactive-tasks/guides.md#unusual-documents), no longer stops all reactive tasks.
-   **A new filter costs less**: it causes a [scan](./reactive-tasks/reconciliation.md) only when it selects more documents, and the scan can use an index.
-   **Cron expressions**: a task runs once in the night when the clocks go back, and `H` is a fixed time for each task.

The whole list is in the [changelog](https://github.com/VaclavObornik/mongodash/blob/master/CHANGELOG.md).
