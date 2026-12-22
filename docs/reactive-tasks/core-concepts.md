# Core Concepts

## Architecture

The system uses a **Leader-Worker** architecture to balance efficiency and scalability.

### The Leader (Planner)
-   **Role**: A single instance is elected as the **Leader**.
-   **Responsibility**: It listens to the MongoDB Change Stream, calculates the necessary tasks (based on `watchProjection`), and persists them into the `_tasks` collection. To minimize memory usage, it only fetches the document `_id` from the Change Stream event.
    > [!NOTE]
    > **One database**: All reactive tasks watch the default database of the connection. A task on a collection of another database runs for the collection of the same name in the default database, and `onError` gets a report.
-   **Resilience**: Leadership is maintained via a distributed lock with a heartbeat. If the leader crashes, another instance automatically takes over (Failover) within about 40 seconds. After a clean `stopReactiveTasks()` it takes at most about 10 seconds. One wrong clock cannot make two leaders, see [Clocks](../with-lock.md#clocks).

### The Workers (Executors)
-   **Role**: *Every* instance (including the leader) runs a set of **Workers**. They are loops in the same process, not threads.
-   **Responsibility**: Workers poll the `_tasks` collection for `pending` jobs, lock them, and execute the `handler`.
-   **Adaptive Polling**: Workers use an **adaptive polling** mechanism.
    -   **Idle**: If no tasks are found, the polling frequency automatically lowers (saves CPU/IO).
    -   **Busy**: If tasks are found (or the **local** Leader signals new work), the frequency speeds up immediately to process the queue as fast as possible. Workers on other instances will speed up once they independently find a task during their regular polling.



## Change Detection and Storage Optimization

To ensure reliability and efficiency, the system needs to determine *when* to trigger a task.

**How it works:**
1.  **State Persistence**: For every source document, a corresponding "task document" is stored in the `[collection]_tasks` collection.
2.  **Snapshotting**: This task document holds a snapshot of the source document's fields (specifically, the result of `watchProjection`).
3.  **Diffing**: When an event occurs (or during [reconciliation](./reconciliation.md)), the system compares the current state of the document against the stored snapshot (`lastObservedValues`).
4.  **No-Op**: If the watched fields haven't changed, **no task is triggered**. This prevents redundant processing.

**Storage Implications:**
-   **Task Persistence**: By default, the task document stays in the `_tasks` collection as long as the source document exists. The [Cleanup Policy](./policy-cleanup.md) decides when it is removed.
-   **Optimization**: If `watchProjection` is **not defined**, the system copies the **entire source document** into the task document.
-   **Recommendation**: For collections with **large documents** or **large datasets**, always define `watchProjection`. This significantly reduces storage usage and improves performance by copying only the necessary data subset.
-   **Tip**: If you want to trigger the task on *any* change but avoid storing the full document, watch a versioning field like `updatedAt`, `lastModifiedAt`, or `_version`.
    ```typescript
    // Triggers on any update (assuming your app updates 'updatedAt'), 
    // but stores ONLY the 'updatedAt' date in the tasks collection.
    watchProjection: { updatedAt: 1 } 
    ```



## Task Lifecycle (States)

Every task record in the `_tasks` collection follows a specific lifecycle:

| Status | Description |
| :--- | :--- |
| `pending` | Task is waiting to be processed by a worker. This is the initial state after scheduling or a re-trigger. |
| `processing` | Task is currently locked and being worked on by an active worker instance. |
| `processing_dirty` | **Concurrency Guard.** New data was detected while the worker was already processing the previous state. The task returns to `pending` when the current run finishes, so that no update is missed. |
| `completed` | The handler finished, or `getDocument()` found out that the document has changed, is gone or no longer matches the filter. |
| `failed` | Task permanently failed after exceeding all [retries](./policy-retry.md) or the `maxDuration` window. |





## Task Schema

Each reactive task is stored as a document in the `[collection]_tasks` collection. Key fields include:

-   `task`: The task name.
-   `sourceDocId`: The `_id` of the source document.
-   `status`: Current state (`pending`, `processing`, `processing_dirty`, `completed`, `failed`).
-   `nextRunAt`: **Core Scheduling Field**.
    -   For `pending` tasks: The time when the task is eligible to run (includes delays/backoff).
    -   For `processing` tasks: The time when the processing lock expires (visibility timeout).
    -   For `completed`/`failed` tasks: `null` (removed from the polling index).

> [!IMPORTANT]
> **`visibilityTimeoutMs` does not bound a handler that never returns.** While a
> handler is running, the worker keeps renewing the visibility lock, so the
> timeout only lets another worker take over after this process **dies** — not
> while it is alive but stuck. A handler that awaits a call with no client-side
> timeout (e.g. an HTTP/DB request that hangs) holds its worker slot
> indefinitely; enough hung handlers can stall all reactive-task polling on that
> instance. **Always set your own timeouts** on external calls inside handlers.
-   `dueAt` (formerly `initialScheduledAt`): The **Original Scheduled Time**.
    -   It says when the task should have run for the latest change of the document.
    -   It is used for calculating **Lag** metrics (SLA monitoring). Retries and deferrals do not change it, a new change of the document does.
-   `attempts`: Number of started runs since the last change of the document (including the first one). `deferCurrent()` sets it back to `0`.
-   `lastError`: The error message from the last failure (if any).
