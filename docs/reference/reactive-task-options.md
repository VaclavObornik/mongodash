---
description: Every option of reactiveTask() with its type, default and allowed values, and the filters and watched fields that are refused.
---

# Options of reactiveTask()

`reactiveTask(options)` registers one task. This page lists what each option accepts, what it does by default, and which error you get for a value that cannot work. `task`, `collection` and `handler` are required.

```typescript
import { reactiveTask } from 'mongodash';

interface Order {
    _id: string;
    paidAt?: Date;
    cancelledAt?: Date | null;
}

await reactiveTask<Order>({
    task: 'send-invoice',
    collection: 'orders',
    // The fixed date leaves the old orders out
    filter: { paidAt: { $gte: new Date('2026-01-01') }, cancelledAt: null },
    watchProjection: { paidAt: 1 },
    debounce: '5s',
    retryPolicy: { type: 'exponential', min: '10s', max: '1h', maxAttempts: 10 },
    cleanupPolicy: { keepFor: '7d' },
    handler: async ({ getDocument }) => {
        const order = await getDocument();
        await billing.sendInvoice(order, { idempotencyKey: order._id, timeout: 10_000 });
    },
});
```

## All options

| Option | Type | Default | Meaning |
| :--- | :--- | :--- | :--- |
| [`task`](#task) | `string` | required | Name of the task. It must stay the same. |
| [`collection`](#collection) | `string \| Collection` | required | The collection whose documents the task handles. |
| [`handler`](#handler) | `(context) => Promise<void>` | required | Your function for one document. |
| [`filter`](#filter) | a `find()` query | all documents | Which documents start the task. |
| [`watchProjection`](#watchprojection) | projection object | the whole document | Which fields start it again when they change. |
| [`debounce`](#debounce) | `number \| string` | `1000` | Wait after a change, in ms or as `'5s'`. |
| [`retryPolicy`](#retrypolicy) | `RetryPolicy` | 5 attempts in about 2.5 minutes | When a failed run is repeated. |
| [`cleanupPolicy`](#cleanuppolicy) | `CleanupPolicy` | deleted documents, 24 hours after the last activity | When a task record is deleted. |
| [`executionHistoryLimit`](#executionhistorylimit) | `number` | `5` | How many past runs a task record keeps. |
| [`evolution`](#evolution) | `EvolutionConfig` | scan after a new filter or projection | What a deploy with a changed task does. |

Since 3.0, an option with an unknown name throws, including one inside `retryPolicy`, `cleanupPolicy` and `evolution`. The error names a likely typo. If you pass an instance of a class, it may have fields of its own, and only a name that looks like a misspelled option is refused. The options are read once, at the registration, so later changes to your objects have no effect.

## When a registration fails

`reactiveTask()` rejects, and nothing is registered, in these cases. Each error about an option starts with `Task '<name>':`.

| Error | Cause |
| :--- | :--- |
| `The mongodash.init() has to be called first.` | `init()` has not ended yet. Await it. |
| `register all reactive tasks before startReactiveTasks().` | The tasks are already running. Register first, or stop them before. |
| `Task with name '...' already exists.` | Two tasks have the same name. |
| `it comes from another major version of the package 'mongodb'` | [The client is from another driver.](../initialization.md#a-client-from-mongoose-or-another-package) |
| `unknown options: filtr (did you mean 'filter'?).` | A mistyped name, or a field that is not an option. |
| `'v' is a view.`, `a collection of the type 'timeseries'` | MongoDB reports no changes for such collections. |
| `Invalid filter.`, `MongoDB cannot run the filter:` | [The filter cannot work.](#filters-that-are-refused) |

Mongodash checks the options itself and needs no database for that. MongoDB then checks the kind of the collection, the `filter` and the `watchProjection`. If the database cannot be reached, `reactiveTask()` waits as long as the driver tries, 30 seconds by default, and resolves without this second check.

`startReactiveTasks()` repeats a check that is still missing, and after that it runs every 10 seconds until the database has answered. A task that fails such a late check is taken out. `onError` gets the reason, and all other tasks work.

The registration also creates two indexes for the task records. If that fails, `onError` gets the error and the task stays registered. `startReactiveTasks()` tries again, and rejects if this also fails.

## `task`

**Do not change the name of a task that runs in production.** Its records, its attempts and its handler version are stored under this name. With another name it is a new task: the handler runs again for every document that matches, and the records of the old name stay in the database.

Every string without a null character is allowed. Two names that differ only in how a special character is written, such as `a.b` and `a%2Eb`, cannot be used together.

## `collection`

Give the name of the collection or a `Collection`. It must be in the default database of the connection, because the leader watches only this one. The collection does not have to exist yet. Only the name of a `Collection` is used, so its read preference and other settings have no effect.

The task records are in `<collection>_tasks`, for example `orders_tasks`. When a task moves to another collection, its records do not move with it, so it runs for every matching document there. [Delete the old records](../reactive-tasks/evolution.md#a-new-name-or-collection) yourself.

## `handler`

The handler gets a [context](./api.md#reactivetaskcontext) with `getDocument()` and some more functions. Its run is a success when the promise resolves, and a failed attempt when it rejects. It can run more than once for the same change, so read [Write a safe handler](../reactive-tasks/handlers.md) before you write one.

## `filter`

The `filter` is a query with the meaning that it has in `find()`. An aggregation expression goes inside `$expr`; 2.x accepted one without it, 3.0 does not. Without a filter, the task runs for every document. [The filter](../reactive-tasks/filters.md#the-filter) explains how to write one, and why its values [must stay the same](../reactive-tasks/filters.md#a-filter-must-stay-the-same) between two starts.

Two kinds of conditions pass all checks and still need care. With `$$NOW` inside `$expr`, the task does not start when the time comes, only at the next change to the document or at a scan. An expression can also [fail on a single document](../reactive-tasks/filters.md#expressions-that-fail), such as `$in` on a field that is not an array; the task then does not run for this document.

> [!WARNING]
> A new task also runs for all documents that match and exist already. Add a condition with a fixed date, such as `createdAt: { $gte: new Date('2026-01-01') }`, if the old ones must not be handled.

### Filters that are refused

MongoDB evaluates the filter in the change stream, in scans and in every `getDocument()`, and the filter must select the same documents in each place. So a few filters that `find()` accepts are refused, together with common mistakes. The error starts with `Task '<name>': Invalid filter.` and continues with the text in the table.

| Filter | Error | Write instead |
| :--- | :--- | :--- |
| `{ status: '$expected' }` | `The text '$expected' for 'status' is not a field or a variable in a query.` | `{ $expr: { $eq: ['$status', '$expected'] } }` for a field, `{ status: /^\$expected$/ }` for the string |
| `{ status: { $eq: { $literal: 'paid' } } }` | `'status' is compared with the object { $literal: ... }, because a query knows only plain values here.` | `{ status: 'paid' }` |
| `{ $gt: ['$spent', '$budget'] }` | `'$gt' does not start a query. An aggregation expression belongs inside $expr` | `{ $expr: { $gt: ['$spent', '$budget'] } }` |
| `{ $expr: { status: 'paid' } }` | `{ status: 'paid' } inside $expr would always be true. A query belongs next to $expr, not into it.` | `{ status: 'paid' }` |
| `{ $not: { status: 'paid' } }` | `'$not' does not start a query. To negate conditions, use { $nor: [{ ... }] }.` | `{ $nor: [{ status: 'paid' }] }` |
| `{ $alwaysTrue: 1 }`, `$alwaysFalse` | `'$alwaysTrue' does not start a query.` | no `filter`; for `$alwaysFalse`, no task |
| `$where` | `'$where' cannot be used in the filter of a task. Use $expr instead.` | `$expr` |
| `$text` | `'$text' cannot be used in the filter of a task. Use $regex instead.` | `$regex` |
| `$near`, `$nearSphere` | `'$near' cannot be used in the filter of a task. Use $geoWithin instead.` | `$geoWithin` |
| `$sampleRate`, `$rand`, `$createObjectId`, `$createUUID` | `'$rand' cannot be used in the filter of a task. It gives another result every time.` | a random number stored in the document |
| `$$USER_ROLES` | `'$$USER_ROLES' cannot be used in the filter of a task. It describes the connection, not the document.` | a field of the document |
| `$jsonSchema` in `$elemMatch` | `'$jsonSchema' cannot be used inside $elemMatch. Put it at the top level of the filter.` | `$jsonSchema` at the top |

A string that starts with `$` is also refused in `$in`, `$nin` and `$all`. Use regular expressions there: `{ currency: { $in: [/^\$usd$/] } }`.

A function, a promise and an invalid date have an error without the words `Invalid filter`: `'filter.at.$gte' is Invalid Date, which cannot be sent to MongoDB. Write the value itself.` The usual cause is a missing `await`.

Everything else is decided by MongoDB, and the error is `MongoDB cannot run the filter:` with the reason of the server. Examples are a mistyped operator such as `$eqq`, an empty list in `$and`, and `$meta` or `$$SEARCH_META`, which need a text search.

### Strings are compared exactly {#text-is-compared-exactly}

The filter compares strings byte by byte, even in a collection with a default [collation](https://www.mongodb.com/docs/manual/reference/collation/). There, `find()` without options can return different documents from those that the task selects.

Such a collection is slow if the `_id` of its documents is a string, because MongoDB cannot use the index of the `_id`. It then reads the whole collection for every batch of changes and for every `getDocument()`. The cleanup with `sourceDocumentDeletedOrNoLongerMatching` does the same for every 1000 records.

### `undefined` in a filter

`{ customerId: undefined }` means `{ customerId: null }`, as in `find()`. If your client has the option `ignoreUndefined: true`, the condition disappears instead, and the task can run for every document. Check values from variables before you put them into a filter.

### `$function` in an expression

Mongodash cannot check the JavaScript code of a `$function`. It must give the same result for the same document every time. If it uses random numbers or the current time, a task can end without its work, and `onError` gets `was planned and skipped twice, although the document ... looks unchanged`.

### Size of all filters

All filters of your tasks together must stay below about 12 MB, because Mongodash stores them in one document. A filter that several tasks use counts once for each of them. Only filters with very long lists of values come close. Above the limit, no reactive task runs at all, and `onError` gets an error such as `Resulting document after update is larger than 16777216` or `The value of "offset" is out of range.`

## `watchProjection`

The task runs again when one of these values changes. Without a `watchProjection`, the whole document counts, including fields that the handler itself writes, and each task record holds a copy of the document. [The watchProjection](../reactive-tasks/filters.md#the-watchprojection) explains how to choose the fields.

```typescript
import { reactiveTask } from 'mongodash';

await reactiveTask({
    task: 'sync-user-to-crm',
    collection: 'users',
    watchProjection: {
        name: 1,
        'address.city': 1, // a nested field
        email: { $toLower: '$email' }, // an expression, so a change of upper and lower case does not count
    },
    handler: async ({ getDocument }) => {
        await crm.saveContact(await getDocument());
    },
});
```

A value is `1` or `true` for a field, or an [aggregation expression](https://www.mongodb.com/docs/manual/reference/operator/aggregation/). It is calculated only for documents that match the `filter`, so an expression may rely on the filter.

Watch a whole array, `{ items: 1 }`, if you need its items. With `{ 'items.price': 1 }`, only the list of all prices is compared, so nothing happens when an item is replaced by another one with the same price. A number does not select an item: with `{ 'items.0.price': 1 }`, no change to a price starts the task.

A new or changed `watchProjection` makes the watched values new, so the task runs once more for nearly every document that matches. [Change a deployed task](../reactive-tasks/evolution.md) shows how to avoid that. A different order of the same fields starts no scan, but the task can run once more for a document at its next change.

### Projections that are refused

The result has to depend on the document and on nothing else. Each error starts with `Task '<name>':`.

| Projection | Error | Write instead |
| :--- | :--- | :--- |
| `{ notes: 0 }` | `'notes' in the watchProjection is 0, but it cannot leave fields out.` | the fields to watch, `{ status: 1 }` |
| `{ address: { city: 1 } }` | `'address.city' in the watchProjection is the constant 1, so it never changes with the document.` | `{ 'address.city': 1 }` |
| `{ status: 'status' }`, `{ status: 2 }` | `'status' in the watchProjection is the constant 'status', so it never changes with the document.` | `{ status: 1 }` or `{ status: '$status' }` |
| `{ customer: 1, 'customer.email': 1 }` | `'customer.email' in the watchProjection is a part of 'customer' there. Keep only one of them.` | one of the two |
| `$$NOW`, `$$CLUSTER_TIME`, `$currentDate` | `'$$NOW' cannot be used in the watchProjection of a task. It changes without a change of the document.` | the stored date, compared with the time in the handler |
| `$rand` and other operators that a filter cannot use | `'$rand' cannot be used in the watchProjection of a task.` | a field of the document |
| `['status']`, `'status'` | `'watchProjection' must be an object such as { status: 1 }` | `{ status: 1 }` |

A constant that you want on purpose needs `$literal`: `{ status: 1, version: { $literal: 2 } }`. MongoDB refuses an operator that it does not know with `MongoDB cannot run the watchProjection:` and its reason.

## `debounce`

The task waits for this time after a change, and every further change to a watched field starts the wait again. It takes milliseconds or a duration such as `'5s'`, and `0` means no wait. `null`, a negative number, `Infinity` and a number as a string, such as `'500'`, throw.

There is no upper limit for the whole wait. If the watched fields of a document change faster than the `debounce`, its task does not run until the changes stop.

## `retryPolicy`

The default is 5 attempts with pauses of 10, 20, 40 and 80 seconds. After the last one the task is `failed` until a watched field changes or you [retry it by hand](../reactive-tasks/policy-retry.md#retry-a-failed-task-by-hand). If you give a `retryPolicy`, its `type` is required and decides which other fields it has:

| `type` | Fields | Pause after the failed attempt number n |
| :--- | :--- | :--- |
| `'exponential'` | `min`, `max`, `factor` (default `2`) | `min * factor ** (n - 1)`, at most `max` |
| `'linear'` | `interval` | `interval * n` |
| `'fixed'` | `interval` | `interval` |
| `'series'` | `intervals`, a list that is not empty | item number n, and the last item for all later attempts |
| `'cron'` | `expression`, such as `'0 3 * * *'` | until the next time of the expression |

All times take a string such as `'30s'`, and `min` and `max` also take milliseconds. The TypeScript types of `interval`, `intervals` and `maxDuration` allow only strings. `factor` must be above 0.

The `expression` has 5 or 6 fields and no prefix `CRON `. Its time zone is [`cronExpressionParserOptions.tz`](./init-options.md#cronexpressionparseroptions), or the time zone of the process. `H` in it stands for a fixed value that depends on the name of the task.

These fields work with every type:

| Field | Type | Default | Meaning |
| :--- | :--- | :--- | :--- |
| `maxAttempts` | integer | `5`, or no limit together with `maxDuration` | Number of attempts, including the first run. `-1` and `Infinity` mean no limit, `0` acts like `1`. |
| `maxDuration` | duration string | none | An attempt that fails later than this after the first failure is the last. |
| `resetRetriesOnDataChange` | `boolean` | `true` | Whether a change to a watched field starts the count again. |

With both limits, the one that is reached first applies. Mongodash looks at `maxDuration` only after a run has failed, so the last attempt can start up to one pause later than the limit. With `maxDuration` alone, there are at least two attempts. A run that was lost with its process also counts as an attempt. [Policies](../reactive-tasks/policy-retry.md#policies) has examples and advice.

## `cleanupPolicy`

This option decides when the record of a task is deleted. By default, a record stays as long as its document exists, because Mongodash compares the next change with it. After the document is gone, the record is deleted when its last activity is more than 24 hours ago, either immediately or by a later cleanup.

| Field | Type | Default | Values |
| :--- | :--- | :--- | :--- |
| `deleteWhen` | string | `'sourceDocumentDeleted'` | also `'sourceDocumentDeletedOrNoLongerMatching'` and `'never'` |
| `keepFor` | `number \| string` | `'24h'` | milliseconds or a duration, from 0; `Infinity` acts like `'never'` |

`keepFor` counts from the last change, run or retry of the task. It does not count from the moment when the document was deleted. Records in every status are deleted, including `failed` ones. [Clean up task records](../reactive-tasks/policy-cleanup.md) has the details.

## `executionHistoryLimit`

Each task record keeps its last runs in `executionHistory`, with the time, the outcome, the duration and the error. This option sets how many, an integer from 0. `0` keeps none.

## `evolution`

These fields say what happens to stored tasks when a deploy changes the task. [Change a deployed task](../reactive-tasks/evolution.md) shows when to use them.

| Field | Type | Default | Meaning |
| :--- | :--- | :--- | :--- |
| `handlerVersion` | integer from 0 | `1` | Raise it when a new handler has to run for old tasks again. |
| `onHandlerVersionChange` | string | `'none'` | What a higher `handlerVersion` does with stored tasks. |
| `reconcileOnTriggerChange` | `boolean` | `true` | Whether a new `filter` or `watchProjection` may start a scan of the collection. |

`onHandlerVersionChange` has three values. `'none'` changes no task, `'reprocess_failed'` runs the `failed` tasks again, and `'reprocess_all'` runs both the `failed` and the `completed` ones again. A lower or equal `handlerVersion` does nothing.

With `reconcileOnTriggerChange: false`, a document that only the new filter selects gets its run at its next change. A scan still happens if the last leader did not have the task at all, because its changes could have been missed.
