# Cleanup Policy

For every document, a task keeps a record in the collection `<collection>_tasks`. The cleanup policy says when this record is deleted: after its document is gone, or also when the document does not match the `filter` any more.

## Configuration

```typescript
cleanupPolicy?: {
    deleteWhen?: 'sourceDocumentDeleted' | 'sourceDocumentDeletedOrNoLongerMatching' | 'never';
    keepFor?: string | number;
}
```

| Property | Type | Default | Description |
|----------|------|---------|-------------|
| `deleteWhen` | `string` | `'sourceDocumentDeleted'` | When to trigger task deletion |
| `keepFor` | `string \| number` | `'24h'` | Grace period before deletion: a [duration string](../cron-tasks.md#valid-values-for-interval-argument) such as `'1h'`, `'7d'` or `'3mo'` (3 months), or milliseconds |

### Deletion Strategies (`deleteWhen`)

| Strategy | Behavior |
|----------|----------|
| `sourceDocumentDeleted` | **Default.** Task deleted only when its source document is deleted from the database. Filter mismatches are ignored. |
| `sourceDocumentDeletedOrNoLongerMatching` | Task deleted when source document is deleted **OR** when it no longer matches the task's `filter`. Use it when the document will not match again. If it does match again after the record was deleted, the task runs again. |
| `never` | Tasks are never automatically deleted. Use for audit trails or manual cleanup scenarios. |

### Grace Period Calculation

The `keepFor` grace period is measured from the later of these two times of the task record:

- **`updatedAt`**: When the source document's watched fields (`watchProjection`) last changed, or when the task was retried by hand
- **`lastFinalizedAt`**: When a worker last completed or failed the task

It does **not** start when the source document is deleted. The record of a document that nobody has changed for a week is deleted right after the document.

### Example: Records of finished orders

```typescript
import { reactiveTask } from 'mongodash';

await reactiveTask({
    task: 'reserve-stock',
    collection: 'orders',
    filter: { status: 'paid' },
    watchProjection: { items: 1 },
    
    cleanupPolicy: {
        // Orders become 'shipped' and never return to 'paid'
        deleteWhen: 'sourceDocumentDeletedOrNoLongerMatching',
        keepFor: '1h', // Keep it at least 1 hour after the last change or run
    },
    
    handler: async (context) => { /* Reserve the items */ }
});
```

### When the cleanup runs

1. **When a source document is deleted.** The leader sees the deletion in the change stream and deletes the record at once, if its grace period is over.
2. **Regularly**, every `reactiveTaskCleanupInterval`. The [first time](#the-first-cleanup) is one interval after the first start.

Set the interval of the regular cleanup in the options of `init`:

```typescript
await init({
    // ...
    reactiveTaskCleanupInterval: '12h', // Run cleanup every 12 hours (default: '24h')
});
```

The [formats](../cron-tasks.md#valid-values-for-interval-argument) are the same as for cron tasks. For example, `'CRON 0 3 * * *'` means every day at 3:00.

### The first cleanup

The first regular cleanup runs one `reactiveTaskCleanupInterval` after the first start, so after 24 hours by default. Until then you can [count the records](#how-the-regular-cleanup-works) that it will delete, and change the policy.

- `onInfo` reports the date once, with the code `CODE_REACTIVE_TASK_CLEANUP_SCHEDULED`.
- The start is stored in the database, so a restart or a new leader does not move the date. A longer interval does.
- With a cron expression, the first cleanup runs at the next such time. That can be soon after the start.

### How the regular cleanup works

- It is due when the interval since the last cleanup is over.
- It deletes the selected records in **every status**. This includes `failed` records, and `pending` records that have not run yet. Only the record of a task that runs right now stays until a later cleanup, so that the result of the run is not lost.
- It deletes only records of tasks that are registered in your code. When you remove a task from the code or move it to another collection, delete its old records yourself: `db.getCollection('orders_tasks').deleteMany({ task: 'old-task' })`.
- When a document comes back while its record is being deleted, the task can run once more for it.
- It works for about 3 seconds in a row, then it pauses for up to 10 seconds. So a large collection takes several minutes, and longer when many tasks share it.
- After a restart or a change of the leader it continues where it ended.
- `CODE_REACTIVE_TASK_CLEANUP` reports the number of deleted records. Errors go to [`onError`](../error-handling.md#onerror), and the cleanup tries again after 5 minutes.

To see how many records of a task the next cleanup deletes, run this in `mongosh`. The `filter` of a task is a `find()` query, so you can use it as it is:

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

### A job that drops and refills the collection

A job can drop the source collection and fill it again, or rename another collection to its name. When the regular cleanup runs in the gap, it finds no documents, so it deletes all the records that are older than `keepFor`. After that the task runs again for **every** document, also for those that did not change.

For the tasks of such a collection, do one of these:

- Set `deleteWhen: 'never'`, and delete old records yourself.
- Run the cleanup at another time than the job, for example `reactiveTaskCleanupInterval: 'CRON 0 15 * * *'`. The interval is the same for all tasks. This does not protect you fully: when no instance was running at that time, the cleanup runs right after the next start.

A job that empties the collection with `deleteMany()` deletes the records together with the documents, if the records are older than `keepFor`. Only `deleteWhen: 'never'` helps then.
