# Finding and Retrying Tasks

With these functions you can list the tasks, count them and run them again, for example from your own admin page or a script. If you need only a page for people, use the [dashboard](../dashboard.md).

**Failed tasks wait for you.** Other systems have a dead letter queue (DLQ) for messages that have failed. Here these are the task records with the status `failed`. They stay until a watched field of their document changes, until you retry them, or until the [cleanup](./policy-cleanup.md) deletes them.

To react to them in your code, for example with a message to your team, register another reactive task on the task records. Give it `collection: 'orders_tasks'`, `filter: { status: 'failed' }` and `watchProjection: { lastFinalizedAt: 1 }`. It must only read the records.

> [!IMPORTANT]
> The functions know only the tasks that are **registered in the same process**. In a process without them, such as a separate admin app or a script, a query with a `task` throws. Without a `task`, the lists are empty and a retry returns `modifiedCount: 0`. Register the same tasks there. Their handlers run only in a process that calls `startReactiveTasks()`.

## Listing Tasks

Use `getReactiveTasks`. The first argument [selects the tasks](#selecting-tasks), the second one selects the page.

```typescript
import { getReactiveTasks } from 'mongodash';

// list currently failed tasks
const { items: failedTasks, total } = await getReactiveTasks({ 
    task: 'sync-order', 
    status: 'failed' 
});

// list with pagination (the default limit is 50)
const page1 = await getReactiveTasks(
    { task: 'sync-order' }, 
    { limit: 50, skip: 0, sort: { field: 'nextRunAt', direction: -1 } }
);

// the task of one order
const orderTasks = await getReactiveTasks({
    task: 'sync-order',
    sourceDocFilter: { _id: 'order-123' }
});
```

The result is a page: `items` has the task records, `total` is the number of all matching records, and `limit` and `offset` say which part you got.

The second argument:

- `limit` is the number of records, 50 by default. `limit: 0` means no limit: you get **all** matching records at once.
- `skip` is the number of records to leave out, 0 by default. A negative `skip` throws an error.
- `sort` is `{ field: 'nextRunAt', direction: 1 }` by default. Records without a value in this field come last, in both directions. So you see the tasks that wait for a run first, then the finished ones.
- Records with the same value of the sorted field are ordered by their `_id`, so no record is repeated or missing between the pages.

A record also has internal fields, such as `nextRunAtByServer`, `lastObservedValues`, `planning`, `triggerSignature`, `handlerUpgrade` and `yieldedSince`. They can change in any version, so do not use or change them. The other fields are described in [Task Schema](./core-concepts.md#task-schema).

## Selecting Tasks

`getReactiveTasks`, `countReactiveTasks` and `retryReactiveTasks` have the same first argument. A task must match all the fields that you write:

| Field | Selects tasks |
| :--- | :--- |
| `task` | with this name, or with one of a list of names. An unknown name throws |
| `status` | with this status, or with one of a list: `['failed', 'pending']`. An unknown status throws |
| `errorMessage` | whose last error matches this pattern, see below |
| `hasError` | with a last error (`true`) or without one (`false`) |
| `sourceDocFilter` | of the source documents that match this query, for example `{ _id: 'order-123' }` |
| `_id` | with this id of the task record, or with one of a list of ids |

For example, `{ status: 'pending', hasError: true }` selects the tasks that wait for another attempt after an error.

**`errorMessage` is a regular expression.** A text ignores upper and lower case. A `RegExp` object is used as it is, with its own flags. In a text such as `Payment failed (code 5)`, the brackets have a special meaning, so it does not find itself. To search for such a text, escape it first:

```typescript
import { getReactiveTasks } from 'mongodash';

const message = 'Payment failed (code 5)';

const failed = await getReactiveTasks({
    errorMessage: message.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'),
});
```

The [dashboard](../dashboard.md) and its API do this for you: there, the error message is plain text.

**`sourceDocFilter` with other fields than `_id`**, such as `{ isVip: true }`, works only in `retryReactiveTasks`. The other two functions throw. To list or count such tasks, find the ids of the documents first and use `sourceDocFilter: { _id: { $in: ids } }`.

**A retry needs a value for every field that you write**, because it must never select more tasks than you wrote down. `retryReactiveTasks` refuses `''`, `null` and `undefined`, and a field that it does not know. Inside `sourceDocFilter` it refuses `undefined`, and an `_id` that is `null`, for example because a document was not found. Then no task runs. Leave a field out if you do not want to filter by it. `getReactiveTasks` and `countReactiveTasks` read a blank value as "no filter" and ignore an unknown field.

## Counting Tasks

Use `countReactiveTasks`, for example for a number on your admin page:

```typescript
import { countReactiveTasks } from 'mongodash';

const failedCount = await countReactiveTasks({ 
    task: 'sync-order', 
    status: 'failed' 
});
```

## Retrying Tasks

Use `retryReactiveTasks` to run tasks again, for example after you have fixed a bug. It works for tasks in every status, also `completed`.

- A retried task gets [all its attempts](./policy-retry.md#retrying-a-failed-task-by-hand) again.
- The workers of the instance that gets the call start the tasks at once. Other instances find them [within about 10 seconds](./core-concepts.md#when-a-task-starts).
- A task that runs at the moment runs once more after this run.
- When the call fails because of the connection, some of the tasks can already be waiting for their run. Call it again.

```typescript
import { retryReactiveTasks } from 'mongodash';

// Retry all failed tasks with this name
const result = await retryReactiveTasks({ 
    task: 'sync-order', 
    status: 'failed' 
});
console.log(`Retried ${result.modifiedCount} tasks.`);

// Retry the task of one document
await retryReactiveTasks({
    task: 'sync-order',
    sourceDocFilter: { _id: 'order-123' }
});

// Retry the tasks of all documents that match a query
await retryReactiveTasks({
    task: 'sync-order',
    sourceDocFilter: { isVip: true }
});
```

> [!WARNING]
> `retryReactiveTasks({})` has no filter, so it retries **every** reactive task, including the completed ones. The [dashboard API](../dashboard.md#retry-requests) refuses an empty filter and needs `{ "all": true }` for this.
