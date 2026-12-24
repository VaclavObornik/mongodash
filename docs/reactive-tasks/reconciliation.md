# Reconciliation & Reliability

The system includes a self-healing mechanism called **Reconciliation**.

## What is it?

It is a "full scan" process that ensures the state of your tasks matches the actual data in your collections. It iterates through your source collections (efficiently, fetching only `_id`) and ensures every document has the correct corresponding tasks planned.

## When does it run?

1.  **On Startup (Partial)**: When `startReactiveTasks()` is called, the leader performs a reconciliation only for tasks that have **never been reconciled before**. This ensures that newly added tasks catch up with existing data.
2.  **On History Loss**: If the MongoDB Change Stream buffer (Oplog) no longer contains the last processed change (error codes 280 and 286), the system reports it through `onError` and runs a full reconciliation, so consistency is restored. This also happens when a database is copied to another cluster together with its `_mongodash_globals` collection, or when the server refuses the stored position for another reason. An ordinary deploy, which adds or removes a task or changes a filter, does not cause it.
3.  **On an Unknown Position**: The leader stores where it reads the Change Stream. If a finished reconciliation exists but no position (for example, an older version crashed right after its first start), the system runs a full reconciliation.
4.  **After a Failed Expression**: When an expression of a task [fails on a document](./guides.md#expressions-that-fail-on-a-document), only that document is left out. When it fails on many documents at once, a scan for this one task plans the other ones.
5.  **On Trigger Evolution**: The system detects a change of your `filter` or `watchProjection`. A new `watchProjection` triggers a reconciliation scan. A new `filter` triggers it only when the collection has a document that the previous filter did not select, when one of the two filters uses the current time, when an expression has [failed on a document](./guides.md#expressions-that-fail-on-a-document) before, or when the database needs longer than 2 seconds to find that out (10 seconds for all tasks together). This is controlled by the **[Evolution Strategy](./evolution.md)** (default: `true`).
6.  **After a Leader Without the Task**: A leader cannot plan tasks that its version of the code does not have, for example when an old instance leads again during a rolling deploy. The next leader that has the task scans the documents again. This is controlled by the same option.

## Resilience

Reconciliation is **persistent and resilient**.
-   **One Scan per Filter**: Tasks with the same `filter` share a scan. Tasks with different filters on one collection are scanned one after another, and a failure of one does not stop the others.
-   **Checkpoints**: The system saves the progress of every task (`lastId`) periodically to the database (`_mongodash_planner_state`).
-   **Retried**: If a scan fails, the error is reported through `onError`, and the leader tries again every few seconds until the scan is complete. A task whose expression [fails on many documents](./guides.md#expressions-that-fail-on-a-document) is scanned last. After such a scan the leader waits ten times as long as the scan took, but at most 10 minutes. The scans of other tasks do not wait.
-   **Resumable**: If the process is interrupted (e.g., deployment, crash), it effectively **resumes** from the last checkpoint upon restart, preventing re-processing of already reconciled documents.
-   **Invalidation**: If the `filter` or the `watchProjection` of a task changes, its checkpoint is dropped, and its scan starts from the beginning.

## Expectations

-   **No Lost Documents**: If the oplog no longer contains some changes, the scan finds the documents that need a run. States between the lost changes are skipped.
-   **Performance**: The scan reads the documents that match the `filter`, in batches, and only their `_id`. An index on the filtered fields makes it much faster. Without such an index, or when a task has no filter, it is a **full collection scan**, which means a higher database load during startup or recovery on huge collections.
-   **Batch Processing**: Both reconciliation and periodic cleanup process documents in batches to avoid overwhelming the database and the application memory.
-   **Nothing Is Deleted**: The scan only plans tasks. Old task records are deleted by the [regular cleanup](./policy-cleanup.md#when-the-cleanup-runs).

> [!CAUTION]
> **Limitations of `$$NOW` in filters**  
> MongoDB Change Streams only trigger when a document is physically updated. If your `filter` depends on time passing (e.g., `{ $expr: { $lte: ['$dueAt', '$$NOW'] } }`), the task **will not** trigger automatically just because time passed. It will only be picked up during:
> 1.  A physical update to the source document.
> 2.  The next reconciliation of the task, which a normal restart does **not** start.
>
> `retryReactiveTasks()` does not help here. It runs only tasks that already have a record, and a document that never matched has none. For actions that depend on time, use a [cron task](../cron-tasks.md).

## Configuration Matters

Reconciliation respects your `filter` and `watchProjection`.
-   If a document doesn't match the `filter`, no task is planned.
-   If the `watchProjection` hasn't changed since the last run (comparing `lastObservedValues`), the task is **not** re-triggered.
-   **Recommendation**: Carefully configure `filter` and `watchProjection` to minimize unnecessary processing during reconciliation.

## Operational notes for very large collections

The leader runs the reconciliation. Two things are good to know for collections
with many millions of documents:

-   **Duration.** The leader keeps renewing its lock during the scan, so other
    instances do not start their own scan, however long it takes.
    `startReactiveTasks()` on the leader resolves when the scan has finished.
    Until then, that instance does not run any tasks.
-   **Cursor lifetime.** A single reconciliation batch that takes longer than the
    server's cursor idle timeout (default ~10 min) can end the scan cursor early;
    the system then goes on from the last checkpoint after a few seconds.
    Keep per-batch work well under that window (the default batch size is tuned
    for this).
