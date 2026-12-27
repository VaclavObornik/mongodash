---
description: When Mongodash deletes task records, how to keep them longer or remove them earlier, and how to see what the next cleanup will delete.
---

# Clean up task records

For every document and task, Mongodash keeps a [task record](./core-concepts.md#the-task-record) with the status, the last errors and a copy of the watched fields. The `cleanupPolicy` of the task says when this record may be deleted. By default that is when the document is gone and nothing has happened to the task for 24 hours, and most tasks need no other setting.

Be careful with a stricter policy, because the record is the memory of the task. It is how Mongodash knows that a document has been handled. If the record is deleted and the document matches the filter later, the task runs again.

## Set the policy

This task reserves items in stock while an order is `paid`. The order becomes `shipped` soon and is never `paid` again, so its record is no longer needed:

```typescript
import { reactiveTask } from 'mongodash';

await reactiveTask({
    task: 'reserve-stock',
    collection: 'orders',
    filter: { status: 'paid' },
    watchProjection: { items: 1 },
    cleanupPolicy: {
        deleteWhen: 'sourceDocumentDeletedOrNoLongerMatching',
        keepFor: '7d',
    },
    handler: async ({ getDocument }) => {
        const order = await getDocument();
        await warehouse.setReservation(order._id, order.items, { timeout: 10_000 });
    },
});
```

`deleteWhen` has three values:

| Value | Deletes the record |
| :--- | :--- |
| `'sourceDocumentDeleted'`, the default | When the document is deleted |
| `'sourceDocumentDeletedOrNoLongerMatching'` | When the document is deleted or no longer matches the `filter` |
| `'never'` | Never. Use it for an audit trail, or if you delete old records yourself |

`keepFor` says how long a record stays after the last activity, `'24h'` by default. It takes a [duration](../reference/init-options.md#time-values) such as `'1h'`, `'7d'` or `'3mo'`, or a number of milliseconds from 0. `Infinity` means the same as `deleteWhen: 'never'`.

The time counts from the last change to a watched field, the last end of a run, or the last retry by hand, whichever came last. It does not count from the deletion of the document. If nobody has touched an order for a week and you delete it now, its record is old enough immediately.

Records are deleted in every status, including `failed` ones and `pending` ones that have never run. Only a task that is running keeps its record until a later cleanup.

## When the cleanup runs

When a document is deleted, the leader sees this in the change stream and deletes the record immediately, if it is old enough. All other records are found by the regular cleanup, which goes through the task records once in 24 hours. Another interval, or a fixed time of the day, is an option of `init()`:

```typescript
import { init } from 'mongodash';

await init({
    uri: 'mongodb://localhost:27017/shop?replicaSet=rs0',
    reactiveTaskCleanupInterval: 'CRON 0 3 * * *', // every day at 3:00
});
```

The option takes milliseconds, a duration or a cron expression with the prefix `CRON `, and it applies to all tasks of the app. The hour is in the time zone of the process, which is UTC in most containers, unless you set [`cronExpressionParserOptions.tz`](../reference/init-options.md#cronexpressionparseroptions).

### The first cleanup

The first regular cleanup comes one interval after the first start, so after 24 hours by default. This gives you time to [count the records](#count-the-records) that it will delete and to change the policy. With a cron expression, it comes at the next such time, which can be soon after the start.

`onInfo` reports the date once, with the code `CODE_REACTIVE_TASK_CLEANUP_SCHEDULED`. The date does not move when an instance restarts or another one becomes the leader, because the first start is stored in the database. A new interval does move it.

## How the regular cleanup works

The leader deletes in short rounds: about 3 seconds of work, then a pause of up to 10 seconds. A large collection therefore takes several minutes, and longer if many tasks share it. After a restart or a change of leader, the cleanup continues where it stopped. If no instance was running when it was due, it begins right after the next start.

`onInfo` reports the number of deleted records with the code `CODE_REACTIVE_TASK_CLEANUP`. An error goes to `onError`, and the next try follows after 5 minutes.

The cleanup knows only the tasks that are registered in your code. When you remove a task, rename it or move it to another collection, [delete its old records yourself](./evolution.md#a-new-name-or-collection).

If a document comes back while its record is being deleted, for example because you restore it from a backup, the task can run once more for it.

### Count the records

This query for `mongosh` counts what a regular cleanup would delete now for one task. Change the names, `keepForMs`, and for `'sourceDocumentDeletedOrNoLongerMatching'` the marked line. The `filter` of a task is a `find()` query, so you can copy it as it is.

```javascript
const keepForMs = 24 * 60 * 60 * 1000; // keepFor of the task

db.getCollection('orders_tasks').aggregate([
    { $match: {
        task: 'my-task',
        $expr: { $lt: [{ $max: ['$updatedAt', { $ifNull: ['$lastFinalizedAt', '$createdAt'] }] }, new Date(Date.now() - keepForMs)] },
        // The record of a running task stays until its lock expires.
        $or: [{ status: { $nin: ['processing', 'processing_dirty'] } }, { $expr: { $lt: ['$nextRunAt', new Date()] } }],
    } },
    { $lookup: {
        from: 'orders',
        localField: 'sourceDocId',
        foreignField: '_id',
        // For 'sourceDocumentDeletedOrNoLongerMatching', put the filter of the task into this $match.
        pipeline: [{ $match: {} }, { $project: { _id: 1 } }],
        as: 'document',
    } },
    { $match: { document: { $size: 0 } } },
    { $count: 'records' },
]);
```

No output means that no record would be deleted.

## A job that drops and refills the collection

Some jobs drop a collection and then import it again or rename another one to its name. If the regular cleanup runs in the gap, it finds no documents and deletes all records that are older than `keepFor`.

> [!WARNING]
> After such a cleanup, the task runs again for every document of the refilled collection, although nothing has changed.

The safe way is `deleteWhen: 'never'` for the tasks on this collection, together with a cleanup of your own. You can also move the regular cleanup to another time of the day, such as `'CRON 0 15 * * *'` for a job that runs at night. This leaves one gap: if no instance was running at that time, the cleanup runs right after the next start.

A job that empties the collection with `deleteMany()` is different, because MongoDB then reports every deleted document. Old records are deleted together with their documents, whatever the time, so only `deleteWhen: 'never'` helps.
