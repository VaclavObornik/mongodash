# Task Management & DLQ

You can programmatically manage tasks, investigate failures, and handle Dead Letter Queues (DLQ) using the exported management API.

These functions allow you to build custom admin UIs or automated recovery workflows.

> [!TIP]
> **Dashboard Available**
> While this page describes the programmatic API, Mongodash also provides a **[Visual Dashboard](../dashboard.md)** (GUI) which wraps these methods in a user-friendly interface. The dashboard allows you to view task lists, filter by status/error, retry failed tasks, and trigger cron jobs without writing any code.

## Listing Tasks

Use `getReactiveTasks` to inspect the queue. You can filter by task name, status, error message, or the id of the **source document**.

```typescript
import { getReactiveTasks } from 'mongodash';

// list currently failed tasks
const failedTasks = await getReactiveTasks({ 
    task: 'send-welcome-email', 
    status: 'failed' 
});

// list with pagination (the default limit is 50)
const page1 = await getReactiveTasks(
    { task: 'send-welcome-email' }, 
    { limit: 50, skip: 0, sort: { field: 'nextRunAt', direction: -1 } }
);

// Advanced: Helper to find task by the SOURCE document id
// This is powerful: "Find the task associated with Order #123"
const orderTasks = await getReactiveTasks({
    task: 'sync-order',
    sourceDocFilter: { _id: 'order-123' }
});
```

The second argument selects one page:

- `limit` is the number of records, 50 by default. `limit: 0` means no limit: you get **all** matching records at once.
- `skip` is the number of records to leave out, 0 by default. A negative `skip` throws an error.
- Records with the same value of the sorted field are ordered by their `_id`, so no record is repeated or missing between the pages.

A record of a task in `processing` also has the field `nextRunAtByServer`. It
belongs to the lock of the task and is internal: do not use or change it. It can
also stay on a finished record when an instance with an older version of
mongodash finished the task. This does no harm.

> [!IMPORTANT]
> `getReactiveTasks` and `countReactiveTasks` only accept a **source-id** filter
> (`sourceDocFilter: { _id: ... }`). A complex source-document filter (e.g.
> `{ isVip: true }`) throws here — only `retryReactiveTasks` resolves complex
> source filters (it scans the source collection in batches). To list/count by a
> source-document property, first resolve the ids yourself, then pass them as
> `sourceDocFilter: { _id: { $in: ids } }`.

## Counting Tasks

Use `countReactiveTasks` for metrics or UI badges.

```typescript
import { countReactiveTasks } from 'mongodash';

const dlqSize = await countReactiveTasks({ 
    task: 'send-welcome-email', 
    status: 'failed' 
});
```

## Retrying Tasks

Use `retryReactiveTasks` to manually re-trigger tasks. This is useful for DLQ recovery after fixing a bug.

A `failed` task gets [exactly one attempt](./policy-retry.md#retrying-a-failed-task-by-hand), because the attempt count is not reset.

This operation is **concurrency-safe**. If a task is currently `processing`, it will be marked to re-run immediately after the current execution finishes (`processing_dirty`), ensuring no race conditions.

```typescript
import { retryReactiveTasks } from 'mongodash';

// Retry ALL failed tasks for a specific job
const result = await retryReactiveTasks({ 
    task: 'send-welcome-email', 
    status: 'failed' 
});
console.log(`Retried ${result.modifiedCount} tasks.`);

// Retry specific task by Source Document ID
await retryReactiveTasks({
    task: 'sync-order',
    sourceDocFilter: { _id: 'order-123' }
});

// Bulk Retry: Retry all tasks for "VIP" orders
// This efficiently finds matching tasks and schedules them for execution.
await retryReactiveTasks({
    task: 'sync-order',
    sourceDocFilter: { isVip: true }
});
```

A task must match all the fields you send. For example, `{ status: 'pending', hasError: true }` selects the tasks that wait for another attempt after an error.

A blank value (`''` or `null`), for example from an empty form field, lists and counts everything. `retryReactiveTasks` refuses it with an error, because a retry never selects more tasks than you wrote down. Leave the field out if you do not want to filter by it. A field with the value `undefined` counts as left out.

Ids are the exception. If `_id` or `sourceDocFilter._id` is `null` or `undefined`, for example `{ _id: order?._id }` when `order` was not found, `retryReactiveTasks` refuses it. `getReactiveTasks` and `countReactiveTasks` read it as "no id filter". In `sourceDocFilter: { _id: ... }`, the values `0`, `false` and `''` are ids like any other.

All three functions refuse a `status` that does not exist, for example `'Failed'` or `'failed,pending'`. Use an array for several statuses.

> [!WARNING]
> `retryReactiveTasks({})` has no filter, so it retries **every** reactive task, including the completed ones. The [dashboard API](../dashboard.md#retry-requests) refuses an empty filter and needs `{ "all": true }` for this.
