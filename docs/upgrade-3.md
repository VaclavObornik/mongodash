# Upgrading to 3.0

> [!WARNING]
> **3.0 deletes old task records, and you cannot undo it.** In 2.x the regular cleanup never ran, because of a bug. In 3.0 it runs, by default for the first time 24 hours after the first start. Until then, [count the records that it will delete](./reactive-tasks/policy-cleanup.md#how-the-regular-cleanup-works), and see [Cleanup of task records](#cleanup-of-task-records) if you want to keep them.

## The steps

1.  **Upgrade to the newest 2.x first, at least to 2.12.0.** Run it with your real data and read what it sends to [`onError`](./error-handling.md#onerror). It reports most of the mistakes that 3.0 refuses. It does **not** report every filter that you have to change: expressions without `$expr`, such as `{ $gt: ['$spent', '$budget'] }` or `{ dueAt: { $lte: '$$NOW' } }`, and queries with a range or on an array, which can select other documents. Look at [Filters](#filters-of-reactive-tasks) for those.
2.  Go through this guide and change your code. Almost all the changes also work with 2.12, so you can make them before the upgrade. Only the options `monitoring.client` and `frameAncestors`, the type argument of `getPrometheusMetrics`, and `await stopCronTasks()` need 3.0.
3.  Deploy 3.0. Instances of 2.12 and 3.0 can run at the same time. See [Rolling deploy](#rolling-deploy).

You can also upgrade from an older 2.x directly. Then stop all the old instances before you start 3.0.

| You use | Read |
| :--- | :--- |
| Anything | [Node.js and the MongoDB driver](#node-js-and-the-mongodb-driver) |
| Reactive tasks | [Filters](#filters-of-reactive-tasks), [options](#options-of-reactive-tasks), [retries](#retries-of-reactive-tasks), [cleanup](#cleanup-of-task-records), [rolling deploy](#rolling-deploy) |
| `getPrometheusMetrics()` | [Prometheus metrics](#prometheus-metrics) |
| Cron tasks | [Cron tasks](#cron-tasks) |
| `withLock()` | [Locks](#locks) |
| The dashboard or its HTTP API | [Dashboard](#dashboard) |
| The testing helpers | [Testing helpers](#testing-helpers) |

## Node.js and the MongoDB driver

**Who is affected:** apps with `mongodb` 4.0 to 4.8, or with Node.js older than 20.

**How to check:** run `npm ls mongodb` and `node --version`.

**What to change:** update the driver. Any version from 4.9 to 8.x works. We recommend 7.9 or 8:

```bash
npm install mongodb@7 # or mongodb@8, which needs Node.js 22.24 or newer
```

All versions below 7.8.0, so also the last 4.x, 5.x and 6.x, have the critical advisory [GHSA-qmhq-mh7j-xr7c](https://github.com/advisories/GHSA-qmhq-mh7j-xr7c). An attacker who controls the DNS answers can lead a `mongodb+srv://` connection to another server. A `mongodb://` connection is not affected.

Node.js 20 was needed before too. Now the package says so in `engines`, so npm prints a warning on an older version. With `engine-strict`, the install fails.

## Filters of reactive tasks

### A filter is a `find()` query

In 3.0 the `filter` of a reactive task is a query, exactly as in `find()`. See [Filters](./reactive-tasks/guides.md#filters). In 2.x the library translated the query to an aggregation expression, which did not always select the same documents.

**Who is affected:** tasks whose `filter` is or contains an aggregation expression without `$expr`. `reactiveTask()` refuses them. Queries stay as they are, but some of them [select other documents](#some-queries-select-other-documents).

**How to check:** `reactiveTask()` of 3.0 throws and says how to write the filter. 2.12 already accepts the new form.

**What to change:** put the expression into `$expr`.

```typescript
// 2.x
filter: { $gt: ['$spent', '$budget'] }
filter: { dueAt: { $lte: '$$NOW' } }
filter: { status: '$expectedStatus' }
filter: { $not: { status: 'paid' } }
filter: { status: { $eq: { $literal: 'paid' } } }

// 3.0
filter: { $expr: { $gt: ['$spent', '$budget'] } }
filter: { $expr: { $lte: ['$dueAt', '$$NOW'] } }
filter: { $expr: { $eq: ['$status', '$expectedStatus'] } }
filter: { $nor: [{ status: 'paid' }] }
filter: { status: 'paid' }
```

The last two are not expressions as a whole. `$not` around conditions becomes `$nor` with a list. An expression in the place of a value, such as `$literal` or `$toDate`, becomes the value itself.

### Some queries select other documents

**Who is affected:** tasks with one of these in the `filter`:

-   **Ranges** compare only values of the same type. In 2.x, `{ n: { $lt: 5 } }` also selected a document where `n` is `null` or missing, and `{ n: { $gt: 5 } }` one where `n` is a text, a date or a boolean.
-   **Arrays** match by their elements. `{ roles: 'admin' }` selects `['admin', 'editor']`, and `{ roles: { $ne: 'admin' } }` does not.
-   **Paths through an array**, such as `{ 'items.sku': 'A-1' }`, look into every document of the array.
-   **`$type`** accepts numbers, lists and `'number'`.
-   **Collections with a default [collation](https://www.mongodb.com/docs/manual/reference/collation/)**: 2.x plans nothing for them. In 3.0 their tasks start to work, so the handler runs for every document that already matches. To avoid that, take such a task out before the upgrade.

**How to check:** 2.12 does not report the differences in this list. Through `onError` it reports only the filters that it does not read as they are written, for example `$in` with a regular expression, and says what to write instead ([the whole list](https://github.com/VaclavObornik/mongodash/blob/v2.12.0/docs/reactive-tasks/configuration.md#filters-that-are-not-read-as-written)). Some forms in that list are only for 2.12: `$not`, `$ne`, `$eq` and `$isNumber` at the start of the filter, and `{ $eq: { $literal: ... } }`. 3.0 refuses them and says how to write them. To see what changes for your data, compare the filter with the expression that 2.x stores. Run this in `mongosh`:

```javascript
const state = db.getCollection('_mongodash_globals').findOne({ _id: '_mongodash_planner_meta' });
const old = { $expr: state.tasks['sync-order'].triggerConfig.filter };
const filter = { amount: { $lt: 100 } }; // the filter in your code

db.orders.countDocuments({ $and: [filter, { $nor: [old] }] }); // 3.0 starts to select these
db.orders.countDocuments({ $and: [old, { $nor: [filter] }] }); // 3.0 does not select these any more
```

A dot in the name of the task is stored as `%2E`.

When both numbers are 0, nothing changes, and the first start of 3.0 does not scan the collection. It asks the database the same question first. When the answer takes longer than 2 seconds for a task, or 10 seconds for all tasks together, it scans the collection to be sure, but no task runs again because of that. When 3.0 selects more documents, it scans the collection once, and the handler runs for them. A filter with `$$NOW` or `$$CLUSTER_TIME` always causes this scan, because a document can start to match without a change.

**What to change:** nothing, if the new meaning is what you want. To keep the old one, write it as a query, or use the stored expression inside `$expr`. In a busy collection, see [Performance](./reactive-tasks/guides.md#performance) first.

```typescript
// 2.x: also selected orders without an amount
filter: { amount: { $lt: 100 } }

// 3.0
filter: { $or: [{ amount: { $lt: 100 } }, { amount: null }] }
```

### Expressions that fail on a document

In 2.x, an expression that failed on one document stopped all the tasks. In 3.0 only this document is left out, and `onError` reports it. See [Expressions that fail on a document](./reactive-tasks/guides.md#expressions-that-fail-on-a-document). You do not have to change anything.

### `getDocument()` ignores `sort`, `skip` and `limit`

**Who is affected:** handlers that pass `sort`, `skip`, `limit` or `collation` to `getDocument()`. It reads one document by its `_id`, so the first three had hardly any effect. The `collation` now applies only to the `projection`, not to the `filter`. The task fails when another document has the same `_id` under this collation, such as `a` and `A`.

It also ignores `readPreference` and `readConcern`, and always reads the newest version from the primary. Otherwise a secondary that is behind could make the task end without a run. In a transaction, the read concern of the transaction applies.

**How to check:** search your handlers for `getDocument(` with one of these options.

**What to change:** remove them.

```typescript
// 2.x
const order = await getDocument({ projection: { items: 1 }, limit: 1 });

// 3.0
const order = await getDocument({ projection: { items: 1 } });
```

## Options of reactive tasks

**Who is affected:** apps with one of these mistakes. In 3.0, `reactiveTask()` throws.

| Mistake | What 2.12 does |
| :--- | :--- |
| `task` that is not a string | It is used as it is. |
| `collection` without a name | The task never runs. |
| `collection` from another database | The task runs for the collection of the same name in the default database. |
| `collection` that is a view or a time-series collection | The task runs once for the documents that exist, but never for a change, because MongoDB does not report changes there. |
| `handler` that is not a function | Every run fails. |
| `executionHistoryLimit` that is not an integer | The integer part is used, or the default when it is not a number. |
| `cleanupPolicy` that is not an object, unknown `cleanupPolicy.deleteWhen` | The default is used. |
| An option with an unknown name, such as `fliter`, also in the `retryPolicy` or the `cleanupPolicy` | It is ignored. The task then runs for every document, or the default policy deletes records that you wanted to keep. |
| Negative `cleanupPolicy.keepFor` | A record is deleted without any delay. |
| `cleanupPolicy.keepFor` with an upper case `M`, or with a part that is not a number with a unit | `'3M'` means 3 minutes. A part such as the last one in `'2 weeks 3 foo'` is ignored. |
| `evolution.handlerVersion: NaN` | It is ignored. |

**How to check:** 2.12 reports most of them through `onError`, with the words "Version 3.0 will refuse it". It reports options with an unknown name through `onInfo`, with the code `CODE_REACTIVE_TASK_UNKNOWN_OPTIONS`. 3.0 does not have this code any more. 2.12 does not report a wrong `keepFor`, a view or a time-series collection.

**What to change:** correct the value.

```typescript
// 2.x: the wrong name was ignored, and '3M' meant 3 minutes
cleanupPolicy: { deletewhen: 'never' }
cleanupPolicy: { keepFor: '3M' }

// 3.0
cleanupPolicy: { deleteWhen: 'never' }
cleanupPolicy: { keepFor: '3mo' }
```

If you keep fields of your own in the definition of a task, take them out before you call `reactiveTask()`.

## Retries of reactive tasks

### A run that never finished counts as an attempt

When a process stops in the middle of a run, another instance takes the task over. In 2.x it did so without a limit. In 3.0 such a lost run uses up an attempt. When `maxAttempts` is reached, the task gets the status `failed` and an error that starts with `Abandoned:`. Before that, each lost run is reported by the new event `CODE_REACTIVE_TASK_RUN_LOST`. See [Runs that never finish](./reactive-tasks/policy-retry.md#runs-that-never-finish).

**Who is affected:** tasks with a low `maxAttempts`, above all `maxAttempts: 1`. When their process is killed during the run, they do not run again. This applies to every task that ran in the process at that moment. The default is 5 attempts.

**How to check:** search your code for `maxAttempts`. Check that your app calls `stopReactiveTasks()` before it exits.

**What to change:** allow one more attempt if a lost run has to run again.

```typescript
// 2.x
retryPolicy: { type: 'fixed', interval: '1m', maxAttempts: 1 }

// 3.0
retryPolicy: { type: 'fixed', interval: '1m', maxAttempts: 2 }
```

A handler that throws then also gets the second attempt.

### `retryReactiveTasks()` refuses an unknown status

**Who is affected:** code that passes a text with several statuses, or a text from a user. In 2.x such a call retried nothing. Now it throws an error with `statusCode` 400. `getReactiveTasks()` and `countReactiveTasks()` do the same. In 2.x they found nothing. They also refuse an operator such as `{ $in: [...] }` as the `status`, which worked in JavaScript. Use an array.

**How to check:** search your code for `retryReactiveTasks`, `getReactiveTasks` and `countReactiveTasks`.

**What to change:**

```typescript
// 2.x: retried nothing
await retryReactiveTasks({ status: 'failed,pending' });

// 3.0
await retryReactiveTasks({ status: ['failed', 'pending'] });
```

## Cleanup of task records

In 2.x the regular cleanup of old task records never ran, because of a bug. In 3.0 it runs every `reactiveTaskCleanupInterval` (24 hours by default).

The first cleanup runs one interval after the first start of 3.0, and `onInfo` reports its date with the code `CODE_REACTIVE_TASK_CLEANUP_SCHEDULED`. Until then you can count the records and decide. If you go back to 2.x in that time, you lose nothing. A restart does not move the date. With a cron expression as the interval, the first cleanup runs at the next such time, which can be soon.

In exchange, a scan of the documents no longer deletes old records at its end, as it did in 2.x.

**Who is affected:** apps that need task records whose source document no longer exists. The cleanup deletes them when they are older than `keepFor` (24 hours by default), in every status, also `failed`. With `deleteWhen: 'sourceDocumentDeletedOrNoLongerMatching'`, it also deletes the records of documents that no longer match the filter. Records of tasks that are no longer registered in your code always stay. Delete them yourself.

It also deletes too much when a job drops the source collection and fills it again. See [the way out](./reactive-tasks/policy-cleanup.md#a-job-that-drops-and-refills-the-collection).

**How to check:** [this query](./reactive-tasks/policy-cleanup.md#how-the-regular-cleanup-works) counts the records of a task that the cleanup will delete. Run it before the upgrade, or before the first cleanup. Use the `filter` that the task has in 3.0.

**What to change:** to keep the records, say so in the task.

```typescript
// 2.x: the records stayed
await reactiveTask({ task: 'invoice', collection: 'orders', handler });

// 3.0
await reactiveTask({ task: 'invoice', collection: 'orders', handler, cleanupPolicy: { deleteWhen: 'never' } });
```

To keep them only for a longer time, set `keepFor`, for example `'90d'`. To have more time to decide, set a longer interval, for example `reactiveTaskCleanupInterval: '7d'`.

## Rolling deploy

1.  **All instances must run 2.12.0 or a later 2.x version before.** Its workers leave a task to an instance of 3.0 when only the filter of 3.0 selects the document. An older 2.x worker takes such a task, does not get the document from `getDocument()`, and finishes the task. Nobody handles the document later.
2.  Do you use the cleanup policy `sourceDocumentDeletedOrNoLongerMatching`? Then each version deletes the records of the documents that only the other version selects. When the leader changes, the other version runs the task again for them, also when the document did not change.

    -   2.12 deletes them at the end of every scan. Your `keepFor` must be longer than the deploy. The default of 24 hours is long enough, `keepFor: 0` is not.
    -   3.0 deletes them in its [first cleanup](#cleanup-of-task-records), by default 24 hours after its first start. Finish the deploy before that. `keepFor` does not help here: it counts from the last run of the task, which can be weeks ago.

    If you need more time, set `deleteWhen: 'never'` in this release and change it back in a later one. The same can happen whenever you deploy a new `filter` with 3.x and the regular cleanup runs during the deploy.
3.  Deploy 3.0. Instances of both versions can run at the same time, and any of them can be the leader. When the leader changes from one version to the other, the new leader scans the collections of the tasks that have a `filter`. 3.0 does that only when 2.x does not select all the documents that 3.0 selects, or when it cannot find that out in 2 seconds.

**The oldest version for a rolling deploy is 2.12.0**, if you use reactive tasks. From an older version, do one of these:

-   Stop all instances of 2.x before you start 3.0.
-   Keep the old meaning of the filters, as described above. Change them to queries later, when all instances run 3.0.

3.0 keeps its state in its own document, `_mongodash_planner_state`. At its first start it continues from the state of 2.x. In the state of 2.x, it changes only the config of the tasks, so that the workers of 2.x see which version plans them. When 2.x was interrupted in the middle of a scan, 3.0 starts that scan again.

Cron tasks, `withLock()` and the dashboard do not need this order. They work together with every 2.x version, as they did before.

## Rollback

Go back to 2.12.0 or a later 2.x version. It continues from the point where the last leader of 2.x stopped, and plans the changes made since then again. It also scans the collections of the tasks that have a `filter` once. A task that is planned already does not run a second time.

Decide about it before the [first cleanup](#cleanup-of-task-records) of 3.0, which runs 24 hours after the first start by default. With the policy `sourceDocumentDeletedOrNoLongerMatching`, that cleanup deletes the records of documents that only 2.x selects, and 2.12 then runs the task again for them. If you need more time, set `deleteWhen: 'never'`.

3.0 remembers its first start, also after a rollback. When you deploy it again later, the first cleanup can run right after the start.

When MongoDB does not have the changes any more, 2.x scans all the collections.

An older version than 2.12.0 can stop planning in that case. Stop all instances, delete its state, and start it again. It then scans the collections once:

```javascript
db.getCollection('_mongodash_globals').deleteOne({ _id: '_mongodash_planner_meta' });
```

This document also holds the lock of the leader, which 2.x and 3.x share. That is why no instance may run when you delete it: otherwise two instances can be the leader for a moment.

## Prometheus metrics

### Monitoring is off until you turn it on

**Who is affected:** apps that read the metrics of reactive tasks and do not set `monitoring.enabled`. This includes apps that set only other `monitoring` options, such as `scrapeMode`.

**How to check:** search your code for `getPrometheusMetrics`. After the upgrade it returns `null` when monitoring is off. Code that uses the result without a check, such as the example in the README of 2.x, then throws at the first scrape. In a handler of Express 4, this ends the process. As in 2.x, the function also returns `null` before `startReactiveTasks()`. When you pass `monitoring` without `enabled`, `init()` throws.

**What to change:**

```typescript
// 2.x
await init({ uri });

// 3.0
await init({ uri, monitoring: { enabled: true } });
```

Check the result too:

```typescript
app.get('/metrics', async (req, res) => {
    const registry = await getPrometheusMetrics();
    if (!registry) {
        res.status(503).end();
        return;
    }
    res.set('Content-Type', registry.contentType);
    res.end(await registry.metrics());
});
```

Do you have `monitoring: { enabled: false }` only to avoid the error about a missing package? You can remove it.

### `@prometheus-io/client` wins over `prom-client`

**Who is affected:** apps with monitoring on and both packages installed. One of them can come from another dependency.

**How to check:** run `npm ls @prometheus-io/client prom-client`.

**What to change:** nothing, the metrics are the same. To choose the package yourself, pass it:

```typescript
// 3.0
import * as client from 'prom-client';

await init({ uri, monitoring: { enabled: true, client } });
```

### The type of `getPrometheusMetrics()`

**Who is affected:** TypeScript apps that use more than `contentType` and `metrics()` of the returned registry, for example `getMetricsAsJSON()` or `Registry.merge()`. The object itself is the same as before.

**How to check:** the compiler reports these places.

**What to change:** pass the `Registry` type of your client.

```typescript
import { Registry } from 'prom-client'; // or '@prometheus-io/client'

// 2.x
const registry = await getPrometheusMetrics();

// 3.0
const registry = await getPrometheusMetrics<Registry>();
```

The types of mongodash no longer import `prom-client`. If you added a file with `declare module 'prom-client'` for 2.10, delete it.

## Cron tasks

### `stopCronTasks()` returns a promise

It resolves when the running cron tasks have finished. Inside a cron task and in `cronTaskCaller` it resolves at once. A call without `await` works as before.

**Who is affected:**

-   Code that passes `stopCronTasks` to something that waits for the returned value, such as `afterAll(stopCronTasks)`. It now waits for the running tasks.
-   Code with a lint rule against promises that nobody waits for.

**How to check:** search your code for `stopCronTasks`.

**What to change:** when your app shuts down, wait for the promise before you close the database connection.

```typescript
// 2.x: a running cron task failed when the connection was closed
stopCronTasks();
await stopReactiveTasks();
await client.close();

// 3.0
await Promise.all([stopReactiveTasks(), stopCronTasks()]);
await client.close();
```

If you do not want to wait somewhere, write `void stopCronTasks()`.

### `triggerCronTask` is gone

**Who is affected:** apps that call this deprecated function.

**How to check:** search your code for `triggerCronTask`.

**What to change:** `scheduleCronTaskImmediately` does the same.

```typescript
// 2.x
await triggerCronTask('nightly-report');

// 3.0
await scheduleCronTaskImmediately('nightly-report');
```

Your editor or TypeScript can suggest `import triggerCronTask from 'mongodash'`. Do not accept it: this is the default export, an object with all the functions, and not the old function.

### `runCronTask()` inside a cron task is always refused

**Who is affected:** cron tasks that call `runCronTask()`, also through another function, in `cronTaskCaller` or in the function that computes their interval. The promise is rejected. In 2.x such a call worked when another worker was free, or when the task did not wait for it. Otherwise no cron task ran any more.

**How to check:** 2.12 (and 2.11.2) reports such a call of the task itself through `onError`. Search your `cronTaskCaller` and your interval functions for `runCronTask`.

**What to change:** use `scheduleCronTaskImmediately()`. It does not wait for the end of the other task.

```typescript
// 2.x
await cronTask('import', '1h', async () => {
    await importOrders();
    await runCronTask('send-emails');
});

// 3.0
await cronTask('import', '1h', async () => {
    await importOrders();
    await scheduleCronTaskImmediately('send-emails');
});
```

### `cronTask()` refuses a wrong id or a wrong task

**Who is affected:** apps that register a task with an id that is not a string, or with something else than a function as the task. Only a task with the id `null` worked in 2.x. The other ones never ran, or failed on every run.

**How to check:** 2.12 (and 2.11.2) reports them through `onError`, except for the id `null`.

**What to change:** correct or remove the registration.

```typescript
// 2.x: the id was an ObjectId, so the task never ran
await cronTask(shop._id, '1h', () => syncShop(shop));

// 3.0
await cronTask(String(shop._id), '1h', () => syncShop(shop));
```

## Locks

**Who is affected:** calls of `withLock()` with the key `undefined`, `null` or a plain object, or with an `expireIn` that is not a positive, finite number. The promise is rejected. In 2.x all calls with such a key shared one lock, and with such an `expireIn` there was no lock at all.

**How to check:** search your code for `withLock(`, and look at keys that can be missing. 2.x does not report this.

**What to change:** use a string, a number or an `ObjectId` as the key.

```typescript
// 2.x: one lock for all the users
await withLock({ user: userId }, callback);

// 3.0
await withLock(`user-${userId}`, callback);
```

## Dashboard

### Only the same origin can show it in a frame

**Who is affected:** apps that show the dashboard in an `<iframe>` of a page on another origin, and do not set `X-Frame-Options` or a `Content-Security-Policy` with `frame-ancestors` themselves.

**How to check:** open the page with the frame. The browser console says that the frame was refused.

**What to change:** list the origin of that page. See [Embedding in Another Page](./dashboard.md#embedding-in-another-page).

```typescript
// 2.x
await serveDashboard(req, res);

// 3.0
await serveDashboard(req, res, { frameAncestors: ['https://admin.example.com'] });
```

### A command from another site needs its exact origin

**Who is affected:** apps with a page on another site that retries reactive tasks or triggers cron tasks through the dashboard API, when the app allows every origin (`Access-Control-Allow-Origin: *`). These two requests now get a `403`.

**How to check:** look at the CORS settings of the dashboard path. `cors()` without options allows every origin.

**What to change:** name the origin.

```typescript
// 2.x
app.use('/dashboard', cors(), requireAdmin, dashboard);

// 3.0
app.use('/dashboard', cors({ origin: 'https://admin.example.com', credentials: true }), requireAdmin, dashboard);
```

### A retry over HTTP refuses an unknown status

**Who is affected:** scripts that send `POST <mount path>/api/reactive/retry` with a `status` that does not exist. In 2.x the API ignored it. Now it answers `400`, and no task runs.

**How to check:** search your scripts for `api/reactive/retry`, and compare the status with `pending`, `processing`, `processing_dirty`, `completed` and `failed`.

**What to change:** correct the name.

```bash
# 2.x: retried nothing
curl -X POST "$DASHBOARD/api/reactive/retry" -H 'Content-Type: application/json' -d '{ "status": "error" }'

# 3.0
curl -X POST "$DASHBOARD/api/reactive/retry" -H 'Content-Type: application/json' -d '{ "status": "failed" }'
```

### The list returns only documented fields

**Who is affected:** scripts that read internal fields of the task records from `GET <mount path>/api/reactive/list`, such as `resetRetriesOnDataChange`. The same applies to code that calls `getReactiveTasks()` of the exported class `OperationalTaskController`.

**How to check:** compare the fields that you read with `node_modules/mongodash/dist/openapi.json`. The file describes the whole API.

**What to change:** read the internal fields in your code. They can change in any version.

```typescript
// 2.x
const { items } = await (await fetch(`${dashboardUrl}/api/reactive/list`)).json();

// 3.0
const { items } = await getReactiveTasks({});
```

## Testing helpers

**Who is affected:** tests that import `waitUntil`, `waitUntilReactiveTasksIdle`, `assertNoReactiveTaskErrors`, `configureForTesting`, `resolveWhitelistFilter` or `WhitelistRule` from `mongodash`.

**How to check:** search your tests for these names.

**What to change:**

```typescript
// 2.x
import { waitUntilReactiveTasksIdle } from 'mongodash';

// 3.0
import { waitUntilReactiveTasksIdle } from 'mongodash/testing';
```

## Smaller changes

-   `LockAlreadyAcquiredError` has its own `name`, so logs show `LockAlreadyAcquiredError: ...` instead of `Error: ...`. If you search the logs for the old text, change the search. In code, use `isLockAlreadyAcquiredError(error)`.
-   The npm package no longer contains the images and the website files of the docs. The Markdown files stay in `node_modules/mongodash/docs`, and the changelog is new there.
-   mongodash uses only the `bson` that comes with your driver. If you installed `bson` only for mongodash, you can remove it.
-   The state of the reactive task planner moved from the document `_mongodash_planner_meta` to `_mongodash_planner_state` in the same collection. The old document stays: it holds the lock of the leader. If a script of yours reads or deletes the state, change the id there.
