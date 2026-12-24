# Task Evolution

Reactive Tasks are designed to evolve with your application. As you deploy new versions of your code, you might change the `filter`, `watchProjection`, or the `handler` logic itself. The system automatically detects these changes and adapts the task state accordingly.

You can control this behavior using the optional `evolution` configuration:

```typescript
await reactiveTask({
    task: 'process-order',
    collection: 'orders',
    filter: { status: 'paid', amount: { $gt: 100 } },
    
    // Logic Versioning
    evolution: {
        // Increment this when you change the handler code and want to re-process tasks
        handlerVersion: 2, 
        
        // What to do when version increments?
        // - 'none': Do nothing (default).
        // - 'reprocess_failed': Reset all 'failed' tasks to 'pending' to retry with new code.
        // - 'reprocess_all': Reset ALL tasks (even completed ones) to 'pending'.
        onHandlerVersionChange: 'reprocess_failed',
        
        // If 'filter' or 'watchProjection' changes, should we run reconciliation?
        // Default: true
        reconcileOnTriggerChange: true
    },

    handler: async (context) => { /* ... */ }
});
```

## 1. Trigger Evolution (Filter / Projection)

When the scheduler starts, it compares the current `filter` and `watchProjection` with the stored configuration from the previous deployment.

*   **Narrowing the Filter** (e.g., `amount > 50` → `amount > 100`):
    *   **Pending Tasks**: Workers run the handler for pending tasks. If the document does not match the new filter (e.g. amount is 75), `context.getDocument()` throws and the task is **skipped** (completed). A handler that does not call `getDocument()` [runs to the end](./guides.md#state-based-consistency-vs-event-based).
    *   **Existing Tasks**: Tasks for documents that no longer match are **not deleted** immediately; they remain as history but won't satisfy the filter for future updates. See the [Cleanup Policy](./policy-cleanup.md).

*   **Widening the Filter** (e.g., `amount > 100` → `amount > 50`):
    *   **Reconciliation**: The system detects the filter change. When the collection has a document that only the new filter selects, it triggers a **Reconciliation** scan for this specific task.
    *   **Backfilling**: It scans the collection for documents that *now* match the new filter (e.g. amount 75) but don't have a task yet. It schedules new tasks for them immediately.
    *   *Note*: This ensures specific newly-matched documents get processed without needing a manual migration script.

    > [!WARNING]
    > **Dynamic Filters (e.g., `$$NOW`)**: If your filter uses time-based expressions to "widen" the range automatically over time (e.g. `{ $expr: { $lte: ['$releaseDate', '$$NOW'] } }`), this does **NOT** trigger reconciliation. The scheduler only detects changes to the *filter definition object*. A change of such a definition always triggers a scan. Documents that match purely because time has passed (without a data change) will **not** be picked up. For time-based triggers, use a [Cron Task](../cron-tasks.md).

### Rolling deploys

During a rolling deploy, instances with the old and with the new `filter` or `watchProjection` run at the same time. Only one of them, the leader, plans tasks, and its configuration decides which documents get a task.

*   An instance runs a task planned with another configuration when the document matches its own `filter` too.
*   Otherwise it leaves the task, without a call of the handler, to an instance with the configuration of the leader. `onInfo` reports this with the code `CODE_REACTIVE_TASK_YIELDED`. In the database, such a task has a `nextRunAt` 50 years in the past, so that the right instance takes it first. `getReactiveTasks()` and the dashboard show the real time.
*   When the leader changes back to the old version, for example after a crash of the first new instance, tasks that only the new `filter` selects are finished without a run. They are planned again as soon as an instance with the new configuration is the leader. This needs `reconcileOnTriggerChange: true` (the default).

> [!IMPORTANT]
> This works only when **every** instance has mongodash 2.12.0 or newer. An older instance still finishes such a task without a run. So first deploy the new version of mongodash, and change a `filter` or a `watchProjection` in a later deploy.

A task can wait as long as instances with the configuration of the leader work on such tasks. If none of them starts one for an hour, the waiting tasks run where they are, and `onError` reports it once per task and instance. The document does not match there, so `getDocument()` ends the run, and **usually the task is finished without any work**. It is planned again with the next change of the document or the next scan. This happens when the leader has no workers of its own (`reactiveTaskConcurrency: 0`) and all other instances have another configuration. It also happens when all workers with the right configuration are busy with other tasks, or pause the task with `throttleAll()`, for more than an hour.

Two deployments must not use the same task name with different filters all the time. Give such tasks different names.

## 2. Logic Evolution (Handler Versioning)

Sometimes you fix a bug in your handler and want to retry failed tasks, or you implement a new feature (e.g. generic data migration) and want to re-run the task for *every* document.

*   **Versioning**: Increment `evolution.handlerVersion` (integer, default 1). Going back to a lower version does nothing.
*   **Policies (`onHandlerVersionChange`)**:
    *   `'none'`: The system acknowledges the new version but doesn't touch existing task states. New executions will use the new code.
    *   `'reprocess_failed'`: Sets all tasks in `failed` status back to `pending`. The attempt count is **not** reset, so each of them gets [exactly one attempt](./policy-retry.md#retrying-a-failed-task-by-hand). Useful for bug fixes.
    *   `'reprocess_all'`: Sets **ALL** finished tasks (`failed` and `completed`) back to `pending`. The attempt count is not reset here either. Useful for migrations or re-calculating data for the entire dataset.

> [!TIP]
> Use `reprocess_failed` for bug fixes and `reprocess_all` sparingly for data migrations. The system automatically handles the "reset" operation efficiently using database-side updates.


