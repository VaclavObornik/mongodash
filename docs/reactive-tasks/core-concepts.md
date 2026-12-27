---
description: The leader plans, the workers run, and everything between them is a document in MongoDB. With all times, statuses and fields of a task record.
---

# How reactive tasks work

One instance of your app, the leader, notices changes and stores what has to be done. All instances do the work. They never talk to each other directly: everything between them is a document in MongoDB.

<Diagram name="change-to-task">

![A saved order becomes a task that one instance of the app runs.](../diagrams/change-to-task.svg)

1. Any part of your app saves an order. It can also be a script or another service, because MongoDB reports the change.
2. The leader reads the change stream of the database. It collects changes for a moment, up to half a second.
3. If the order matches the `filter` and a watched field has a new value, the leader stores a task record in `orders_tasks`. The task is due when the `debounce` is over, one second by default.
4. A free worker claims the record, which locks it for the other workers, and calls your handler.
5. The worker stores the result: `completed`, or `pending` again with the time of the next attempt.

</Diagram>

## The leader

The instances elect the leader with a lock in the collection `_mongodash_globals`. The lock lasts 30 seconds and the leader renews it every 10 seconds. If the leader crashes, another instance takes over within about 40 seconds; after a clean stop, within about 10 seconds. The new leader continues from the position that the old one stored, so no change is skipped.

Every instance that has registered a task can lead. The leader also runs tasks itself, unless you set `reactiveTaskConcurrency: 0` there.

One leader reads the changes for all tasks. This keeps the load on the database low, and it means that more instances run more tasks but do not notice changes faster.

The change stream covers the default database of the connection, the one in your connection string. A task for a collection in another database is refused, and so is one for a view or a time-series collection.

## The workers

Each instance has 5 workers by default ([`reactiveTaskConcurrency`](../reference/init-options.md#reactivetaskconcurrency)). They are loops in the same process, not threads, so 5 handlers can wait for the network at the same time but share one CPU core.

A worker that has found a task looks for the next one immediately. A worker that finds nothing waits, first 200 milliseconds and then longer, up to 10 seconds.

While a handler runs, its worker renews the lock of the task every 12 seconds. If the process dies, the renewals end, and about a minute later another worker may claim the task. [Guarantees](../guarantees.md#when-a-process-dies) shows this step by step.

## When a task starts

A task never starts before it is due. How soon after that it starts depends on who finds it:

| Situation | Start |
| :--- | :--- |
| A document has changed | Immediately on the leader, which wakes its own workers |
| You [retry a task by hand](./management.md) | Immediately on the instance that got the call |
| The workers of other instances | At their next check, up to about 10 seconds later |
| The next attempt after an error, the end of a delay, a change during a run | At the next check of any worker |

All of this needs a free worker. While all of them are busy, tasks wait, and the earliest one runs first.

If a watched field changes again before the task is due, the `debounce` starts from the beginning. A document whose watched fields never stay the same for that long therefore never gets a run. Give such a task a shorter `debounce`, or watch fewer fields.

## The task record

For every document and task there is one record in the collection `<collection>_tasks`, for example `orders_tasks`. It is created when the document matches the filter for the first time, and it stays after the run, because it remembers which state has been handled. Besides the status, it holds a copy of the watched values. When the document changes, the leader compares the new values with this copy and plans a run only if they differ.

That copy is the reason to set a `watchProjection`. Without one, each record contains a copy of the whole document, and your collection takes up twice the space.

If a large document must start a run at every change, watch a field that your app sets with each update, such as `watchProjection: { updatedAt: 1 }`. Do not do this if the handler sets the same field, because [the task would start itself](./handlers.md#do-not-start-your-own-task-again).

You can read the records with any MongoDB tool, with [`getReactiveTasks()`](./management.md) or in the [dashboard](../dashboard.md):

| Field | Meaning |
| :--- | :--- |
| `task`, `sourceDocId` | The name of the task and the `_id` of the document |
| `status` | One of the statuses below |
| `nextRunAt` | Waiting: when it can run. Running: when its lock ends. Finished: `null` |
| `attempts` | Runs started since a watched field changed, or since the last retry by hand or delay |
| `lastError` | The text of the last error, `null` after a success |
| `lastFinalizedAt` | When the last run ended |
| `executionHistory` | The last 5 runs with their time, duration and error |
| `dueAt` | When the task was due for the latest change. Automatic retries do not move it |

The other fields are internal and can change in any version. Do not change records yourself; use [`retryReactiveTasks()`](./management.md).

## Statuses

| Status | Meaning |
| :--- | :--- |
| `pending` | Waits for its time or for a free worker |
| `processing` | A worker runs it and holds its lock |
| `processing_dirty` | It is running, and the document has changed in the meantime. It runs once more afterwards |
| `completed` | The handler has finished, or the run was skipped because there was nothing to do |
| `failed` | The attempts or the time for retries are used up. A change or a retry by hand starts it again |

A run is skipped when `getDocument()` finds that the document is gone or no longer matches. The task becomes `completed`, but Mongodash remembers that nothing was done: if the document matches again later, the task runs, even with the same values.

## When the leader has to look at everything

Reading changes is enough in normal operation. In a few cases the leader goes through a whole collection instead and compares each matching document with its record. It does so for a new task, after a change to the `filter` or the `watchProjection`, and when MongoDB no longer has the changes since the stored position. This [collection scan](./reconciliation.md) plans only what is missing. Documents that have been handled do not run again.
