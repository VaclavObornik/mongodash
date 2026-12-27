---
description: List, count and retry reactive tasks in your own code with getReactiveTasks, countReactiveTasks and retryReactiveTasks.
---

# Find and retry tasks

Three functions let your own code manage reactive tasks: `getReactiveTasks()` lists them, `countReactiveTasks()` counts them, and `retryReactiveTasks()` runs them again. Use them in a script, an admin page or an alert. For people, the [dashboard](../dashboard.md) does the same on a web page.

```typescript
import { getReactiveTasks, retryReactiveTasks } from 'mongodash';

const { items, total } = await getReactiveTasks({ task: 'send-invoice', status: 'failed' });
console.log(`${total} invoices failed`);
for (const { sourceDocId, lastError } of items) {
    console.log(sourceDocId, lastError);
}

// Later, when the bug is fixed
const { modifiedCount } = await retryReactiveTasks({ task: 'send-invoice', status: 'failed' });
console.log(`${modifiedCount} invoices run again`);
```

All three work with [task records](./core-concepts.md#the-task-record), of which there is one for each task and source document. They need `init()`, but no `startReactiveTasks()`.

They know only the tasks that are registered in the same process. In a script or an admin app without them, a query with a `task` throws `Task 'send-invoice' not found in registry.`, and a query without one finds nothing: the list is empty, and a retry returns `modifiedCount: 0`. Register the same tasks there. Without `startReactiveTasks()`, this process runs none of them. The instances that do run them find a retried task within about 10 seconds.

## Failed tasks wait for you

When a task has used up its [attempts](./policy-retry.md), its record gets the status `failed` and stays in the database with its last error and its last runs. Other systems call this a dead letter queue. The task runs again when a watched field of its document changes, when you retry it, or when a [new handler version](./evolution.md) asks for it. By default, the [cleanup](./policy-cleanup.md) deletes the record only after its document is gone.

Somebody therefore has to be told about failed tasks. The [metrics](./monitoring.md) count them for an alert. If a message is enough, let another reactive task watch the task records:

```typescript
import { reactiveTask } from 'mongodash';

await reactiveTask({
    task: 'report-failed-order-tasks',
    collection: 'orders_tasks',
    // The fixed date leaves out the tasks that failed before this one existed
    filter: { status: 'failed', lastFinalizedAt: { $gte: new Date('2026-01-01') } },
    watchProjection: { lastFinalizedAt: 1 },
    retryPolicy: { type: 'exponential', min: '10s', max: '10m', maxAttempts: -1 },
    handler: async ({ getDocument }) => {
        const record = await getDocument();
        await chat.send(`${record.task} failed for order ${record.sourceDocId}: ${record.lastError}`, { timeout: 10_000 });
    },
});
```

The records belong to Mongodash, so such a handler must only read them.

## Select tasks

The three functions have the same first argument. A task must match all the fields that you give.

| Field | Value | Selects tasks |
| :--- | :--- | :--- |
| `task` | a name or a list of names | with this name. An unknown name throws. |
| `status` | a status or a list | with this [status](./core-concepts.md#statuses). An unknown one throws. |
| `hasError` | `true` or `false` | with or without a last error. |
| `errorMessage` | a string or a `RegExp` | whose last error matches the pattern. |
| `sourceDocFilter` | a query, such as `{ _id: 'order-123' }` | of the source documents that match it. |
| `_id` | an id or a list of ids | with this id of the task record. |

The statuses are `pending`, `processing`, `processing_dirty`, `completed` and `failed`. A running task has one of the two in the middle, so write both to find all of them.

`{ status: 'pending', hasError: true }` finds the tasks that wait for another attempt after an error. It also finds a failed task that you have just retried, because the last error stays until the next run has ended.

A string in `errorMessage` is a regular expression that ignores upper and lower case. A `RegExp` object keeps its own flags. Characters such as brackets have a special meaning, so `Payment failed (code 5)` does not match itself. Escape a string that you have copied from an error:

```typescript
import { getReactiveTasks } from 'mongodash';

const message = 'Payment failed (code 5)';

const { items } = await getReactiveTasks({
    task: 'charge-order',
    errorMessage: message.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'),
});
```

Write the `_id` in `sourceDocFilter` with its real type. The string `'6b2ae07d1f0c4a0012345678'` does not find a document whose `_id` is an `ObjectId`.

Only `retryReactiveTasks()` accepts other fields in `sourceDocFilter`, such as `{ customerId: 'c-7' }`. The other two throw. To list such tasks, find the ids of the documents first and use `sourceDocFilter: { _id: { $in: ids } }`.

Lists and counts read `''`, `null` and `undefined` as "no filter" and ignore unknown fields, so you can pass the values of an empty search form. A [retry refuses them](#retry-tasks). An empty string as the `_id` in `sourceDocFilter` is a real value for all three functions and finds nothing.

## List tasks

`getReactiveTasks(query, page)` returns one page of task records:

```typescript
import { getReactiveTasks } from 'mongodash';

const page = await getReactiveTasks(
    { task: 'send-invoice', status: ['pending', 'failed'] },
    { limit: 100, skip: 200, sort: { field: '_id', direction: 1 } },
);
console.log(`${page.offset + page.items.length} of ${page.total}`);
```

| Option | Default | Meaning |
| :--- | :--- | :--- |
| `limit` | `50` | The number of records. `0` means no limit and loads all of them. |
| `skip` | `0` | The number of records to leave out from the start. A negative number throws. |
| `sort` | `{ field: 'nextRunAt', direction: 1 }` | A field of the record, and `1` or `-1`. |

The result has the records in `items`, the number of all matching records in `total`, and the used values in `limit` and `offset`. The argument is called `skip` and the result `offset`.

Records without a value in the sorted field come last in both directions. By default you therefore see the tasks that wait for a run first, and the completed and failed ones at the end. The default order changes while the tasks run. If you read many pages one after another, sort by `_id`.

The fields of a record are described in [The task record](./core-concepts.md#the-task-record). It also has internal fields, such as `lastObservedValues`, `planning`, `triggerSignature` and `nextRunAtByServer`. They can change in any version, so do not use them.

## Count tasks

`countReactiveTasks(query)` returns only the number:

```typescript
import { countReactiveTasks } from 'mongodash';

const failed = await countReactiveTasks({ status: 'failed' });
```

## Retry tasks

`retryReactiveTasks(query)` runs the selected tasks again, whatever their status is, including completed ones. It resolves with `{ modifiedCount }`, the number of tasks that will run, and does not wait for the runs.

```typescript
import { retryReactiveTasks } from 'mongodash';

// Every failed task with a timeout in its last error
await retryReactiveTasks({ task: 'send-invoice', status: 'failed', errorMessage: 'timeout' });

// The task of one order
await retryReactiveTasks({ task: 'send-invoice', sourceDocFilter: { _id: 'order-123' } });

// The tasks of all orders that match a query
await retryReactiveTasks({ task: 'send-invoice', sourceDocFilter: { customerId: 'c-7' } });
```

> [!WARNING]
> `retryReactiveTasks({})` has no filter, so it runs **every** reactive task of this process for every document again, including the completed ones. Name at least a `task` and a `status`.

A retried task is due immediately and has [all its attempts](./policy-retry.md#retry-a-failed-task-by-hand) again. If this process runs reactive tasks, its workers start immediately. A task that is running at that moment finishes its run and then runs once more. A retry also ends the wait of a task that was pending or deferred.

The handler of a retried task still checks its document: if the document no longer matches the `filter`, `getDocument()` ends the run and the task becomes `completed`. A completed task that you retry does its work a second time, so the handler must be [safe to repeat](./handlers.md#make-a-second-run-harmless).

A retry must never select more tasks than you asked for, so it refuses a query that is not exact. It throws, and no task runs, if the query has an unknown field or a field that is `''`, `null` or `undefined`. The same is true for an `undefined` value inside `sourceDocFilter`, and for an `_id` that is `null` there, for example because a document was not found. Leave out a field that you do not want to filter by. Mongodash 2.x ignored such a condition and retried more tasks.

If the call rejects because the connection was lost, some of the tasks may already be waiting for their run. Call the function again.
