# Core Concepts

## Architecture

Your app can run in many instances. **One of them, the leader, plans the tasks. All of them run the tasks.**

### The Leader (Planner)

The instances elect one of them as the leader. The leader reads the changes of your documents from the [change stream](https://www.mongodb.com/docs/manual/changeStreams/) of MongoDB. For each change that matters to a task, it stores a task record in the collection `<collection>_tasks`, for example `orders_tasks`.

-   When the leader crashes, another instance takes over within about 40 seconds. After a clean `stopReactiveTasks()` it takes at most about 10 seconds.
-   One wrong clock cannot make two leaders, see [Clocks](../with-lock.md#clocks).
-   All reactive tasks watch the default database of the connection. `reactiveTask()` throws for a collection of another database, for a view and for a time-series collection.

### The Workers (Executors)

Every instance, also the leader, has some workers: 5 by default. A worker looks for a task that is due, locks it and calls your `handler`. The workers are loops in the same process, not threads.

A worker that has found a task looks for the next one at once. A worker that finds nothing looks less and less often, but at least about every 10 seconds.

### Several apps or process types on one database

The leader plans only the tasks that **it** has registered. So every process that calls `startReactiveTasks()` with the same [`globalsCollection`](./configuration.md#advanced-initialization) must register the same tasks.

-   To run a task only in some processes, register it in all of them and use [`reactiveTaskFilter`](./configuration.md#advanced-initialization). It decides where a task runs, not who plans it.
-   Different apps need their own `globalsCollection` each. If they watch the same collection, their task names must differ too.

When the leader does not know a task for 15 minutes, the instance that has registered it reports the task once through `onError`. An instance without reactive tasks never becomes the leader.

### When a task starts

A task is due when its `debounce` is over, 1 second after the change by default. It starts as soon as a worker finds it:

| Situation | Start |
| :--- | :--- |
| A document has changed | At once on the leader, which wakes its own workers |
| You [retry a task by hand](./management.md#retrying-tasks) | At once on the instance that gets the call, because it wakes its own workers |
| All other cases: the workers of other instances, the next attempt after an error, a task after `deferCurrent()` | When a worker looks for tasks the next time, up to about 10 seconds later |

This needs a free worker. When all of them are busy, the task waits longer.

## Change Detection and Storage Optimization

For every document and task there is one task record. It keeps a copy of the watched values that the task was last planned with. When the document changes, the leader compares the new values with this copy. When they are the same, the task does not run.

Without a `watchProjection`, the whole document is watched, so the record keeps **a copy of the whole document**. For large documents or large collections, always set a [`watchProjection`](./configuration.md#watched-fields). It saves storage, and the task runs less often.

If every change of a large document must run the task, watch a field that your app changes with every update, such as a version or `updatedAt`:

```typescript
watchProjection: { updatedAt: 1 }
```

Do not use this when the handler itself changes `updatedAt`. The task would [start itself again and again](./guides.md#a-handler-that-changes-its-own-document).

By default, the task record stays as long as its document exists. See [Cleanup Policy](./policy-cleanup.md).

## Task Lifecycle (States)

Every task record has one of these states:

| Status | Description |
| :--- | :--- |
| `pending` | The task waits for its time or for a free worker. |
| `processing` | A worker runs the task and holds its lock. |
| `processing_dirty` | The document has changed, or somebody has retried the task, while it was running. The task returns to `pending` when the run finishes, and runs once more. |
| `completed` | The handler finished, or the run was [skipped](./guides.md#getdocument-safety-checks), because the document is gone or no longer matches the filter. |
| `failed` | The task has used up all its attempts or its `maxDuration`, see [Retry Policy](./policy-retry.md). It runs again only when its document changes or when you [retry it](./management.md#retrying-tasks). |

## Task Schema

The most important fields of a task record:

-   `task`: The task name.
-   `sourceDocId`: The `_id` of the source document.
-   `status`: Current state (`pending`, `processing`, `processing_dirty`, `completed`, `failed`).
-   `nextRunAt`:
    -   For `pending` tasks: The time when the task can run.
    -   For `processing` tasks: The time when the lock of the task expires (`visibilityTimeoutMs`).
    -   For `completed`/`failed` tasks: `null`.
-   `dueAt`: When the task is due for the latest change of its document, or for the latest [retry by hand](./management.md#retrying-tasks). Deferrals and the automatic retries do not move it. The [lag metric](./monitoring.md#available-metrics) counts from it.
-   `attempts`: Number of started runs since the last change of the document, retry by hand or deferral.
-   `lastError`: The error message of the last failure (if any).

A handler that waits for ever keeps its task in `processing` for ever, because the worker renews the lock. So [set your own timeouts](./guides.md#set-your-own-timeouts).
