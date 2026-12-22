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
| `keepFor` | `string \| number` | `'24h'` | Grace period before deletion (e.g., `'1h'`, `'7d'`, or `86400000` ms) |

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

::: warning The regular cleanup does not start in this version
Because of a bug, step 3 never runs. A record that is still in its grace period when the document is deleted stays in the collection. The same is true for documents that no longer match the filter.

Until this is fixed, set a short `keepFor` (for example `0`) if the records of deleted documents must go away. Records of documents that no longer match stay until the next reconciliation.
:::

The regular cleanup deletes in **batches** of 1000 records. Set its interval in the options of `init`:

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
