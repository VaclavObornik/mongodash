# Cleanup Policy

The Cleanup Policy controls automatic deletion of orphaned task records — tasks whose source documents have been deleted or no longer match the configured filter.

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
| `keepFor` | `string \| number` | `'24h'` | Grace period before deletion (e.g., `'1h'`, `'7d'`, `'3mo'` for 3 months, or `86400000` ms) |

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

This ensures tasks are protected if either:
1. The source data changed recently, OR
2. A worker processed the task recently

### Example: Records of finished orders

```typescript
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
2. **At the end of a [reconciliation](./reconciliation.md)** of the task.
3. **Regularly**, every `reactiveTaskCleanupInterval`.

Set the interval of the regular cleanup in the options of `init`:

```typescript
await init({
    // ...
    reactiveTaskCleanupInterval: '12h', // Run cleanup every 12 hours (default: '24h')
});
```

Supported formats:
- Duration string: `'1h'`, `'24h'`, `'7d'`
- Milliseconds: `86400000`
- Cron expression: `'CRON 0 3 * * *'` (e.g., daily at 3 AM). The `CRON ` prefix is required.

### How the regular cleanup works

- It is due when the interval since the last cleanup is over. A cleanup that has never run is due at once. With a cron expression, the first cleanup also waits for the given time.
- It deletes the selected records in **every status**. This includes `failed` records, and `pending` records that have not run yet. Only the record of a task that runs right now stays until a later cleanup, so that the result of the run is not lost.
- It deletes only records of tasks that are registered in your code. When you remove a task from the code, delete its records yourself: `db.getCollection('orders_tasks').deleteMany({ task: 'old-task' })`.
- When a document comes back while its record is being deleted, the task can run once more for it.
- It goes through all task records, 1000 at a time, and works for about 3 seconds in a row. Then it pauses until the next heartbeat of the leader (10 seconds). A large collection therefore takes several minutes.
- After a restart or a change of the leader it continues where it ended.
- `CODE_REACTIVE_TASK_CLEANUP` reports the number of deleted records. Errors go to [`onError`](../error-handling.md#onerror), and the cleanup tries again after 5 minutes.

To see how many records of a task the next cleanup deletes, run this in `mongosh`. The `filter` of a task is a `find()` query, so you can use it as it is:

```javascript
const keepForMs = 24 * 60 * 60 * 1000; // keepFor of the task

db.getCollection('orders_tasks').aggregate([
    { $match: {
        task: 'my-task',
        $expr: { $lt: [{ $max: ['$updatedAt', { $ifNull: ['$lastFinalizedAt', '$createdAt'] }] }, new Date(Date.now() - keepForMs)] },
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
