---
description: How often a task runs, what happens after an error, a crash or a database outage, and what Mongodash does not promise.
---

# Guarantees

This page says what you can rely on when something breaks, and where the promises end. The times are the defaults.

| | Reactive task | Cron task | `withLock()` |
| :--- | :--- | :--- | :--- |
| Starts | when a document is saved | at fixed times, or a pause after the last run | when you call it |
| Runs | at least once for the last state of a document | once when it is due; one run makes up for all missed times | once for each call |
| At the same time | one run for a task and a document | one run for a task | one callback for a key |
| After an error | up to 5 attempts in about 2.5 minutes, then `failed` | no retry; the next run starts as planned | your call gets the error |
| After a crash | runs again after about a minute | runs again after 5 minutes at most | the lock is free after 15 seconds |

"At the same time" counts all instances of your app that use the same database.

## At least once

When a document stops changing and matches the `filter` of a task, the task runs for that state at least once. This holds if the process dies in the middle of a run, if the leader dies, and if no instance runs at all for a while.

The price is that the same state can be processed twice. Mongodash cannot know whether a handler that died had already sent the e-mail, so it calls the handler again. **Write every handler so that a second run does no harm.** [Write a safe handler](./reactive-tasks/handlers.md) shows how.

There is one state that starts no run: one whose watched fields have the same values as in the last run. If the task watches only `status`, an order that goes from `paid` to `cancelled` and back to `paid` gets one run.

## When a process dies

<Diagram name="crash">

![A worker takes a task and its process dies. The lock expires, and a worker of another instance runs the task again.](./diagrams/crash.svg)

1. A worker on instance 2 takes the task. This locks it for all other workers, and the worker keeps renewing the lock.
2. The process dies in the middle of the handler. Nobody renews the lock any more.
3. After about a minute, the lock has expired.
4. A worker on another instance takes the task and runs the whole handler again.
5. The handler finishes, and the result is stored.

</Diagram>

The second run starts from the beginning, because Mongodash does not know how far the first one got. This is why a handler must be safe to repeat.

| What dies | What happens |
| :--- | :--- |
| The process during a reactive task | Another worker runs the handler again. The lost run counts as an attempt. |
| The process after the handler, before the result is stored | The same: the handler runs again. |
| The process during a cron task | The run is repeated when its lock expires, after 5 minutes at most. |
| The process inside `withLock()` | The lock expires after `expireIn`, 15 seconds. Nobody repeats the callback. |
| The leader of the reactive tasks | Another instance takes over within about 40 seconds. Planned tasks keep running in the meantime. |
| All instances | Changes wait in the oplog of MongoDB and are processed after the next start. |

A task that kills its process every time is not repeated without end: after the last attempt, it becomes `failed` without another run. This limit is `maxAttempts`, 5 by default. There is no limit with `maxDuration` alone, or if the handler changes a watched field of its own document before the process dies. [Runs that never finish](./reactive-tasks/policy-retry.md#runs-that-never-finish) explains both.

After a clean stop with [`stopReactiveTasks()` and `stopCronTasks()`](./production.md#stop-before-the-process-ends), nothing is repeated, because both wait for the running handlers.

## When MongoDB is slow or away

Workers, locks and cron tasks wait at most 30 seconds for a reply from MongoDB. If a firewall drops a connection silently, the driver closes it after that time and sends the request again, so the task is late but not lost.

The leader watches itself. It stops planning after about 20 seconds if it cannot renew its lock, and after about 5 minutes if another of its requests gets no reply. Then the same or another instance continues from the last stored position.

After a long outage, the oplog may no longer reach back to that position. Mongodash notices this, reports it to `onError` and [scans the collections](./reactive-tasks/reconciliation.md) for documents that need a run. Every document that has changed in the meantime and still matches gets its run.

## States can be skipped

A task works with the current state of a document. When an order goes from `pending` to `paid` to `refunded` within a second, the task may never see `paid`. Several changes during one run lead to one more run, with the last state.

If you need every step, store each step as its own document, for example in a collection `order_events`, and let the task watch that collection.

A deleted document starts no task. Set a field such as `deletedAt` first if something has to happen.

## Order

For one task and one document, runs do not overlap, except as described in the next section, and a later run never sees an older state. Mongodash gives no order between two documents, or between two tasks on the same document.

## One at a time has a limit

"Only one at a time" depends on a lock that its holder renews. Two runs can overlap if the holder is alive but cannot renew the lock: the event loop is blocked, the machine sleeps, or the database is unreachable for longer than the lock lasts. A handler that continues to work after `markCompleted()` can also overlap with the next run. The first run is not interrupted, because JavaScript has no way to do that.

| Lock | Lasts | Renewed every |
| :--- | :--- | :--- |
| Reactive task | 60 seconds (`visibilityTimeoutMs`) | 12 seconds |
| Cron task | 5 minutes | 1 minute |
| `withLock()` | 15 seconds (`expireIn`) | 3 seconds |

Mongodash reports a lost lock to [`onError` or `onInfo`](./error-handling.md). If two runs at once would do real damage, protect the data in the database too, with a unique index or a version field.

One wrong clock does not break a lock. It expires only when both the MongoDB server and the instance that wants it agree that its time is over. [Clocks](./with-lock.md#clocks) has the details.

## Exactly once inside MongoDB

Your writes to MongoDB can take effect exactly once, if you put them in one transaction with the completion of the task. Then either both are stored or neither is, even if the process dies in the middle. A counter that must go up by one for each order is a typical case, and [Write a safe handler](./reactive-tasks/handlers.md#save-the-work-and-the-completion-together) shows the code.

An e-mail or a call to another service is outside the transaction, so it can still happen twice.

## Questions and answers

| Question | Answer |
| :--- | :--- |
| Can a task run twice for one change? | Yes, after an error, a crash or a lost lock. |
| Can a saved change start no run? | Yes, if the document changes again, is deleted or stops matching the filter first, or if the watched values are the same as in the last run. |
| Can a task wait for ever? | Yes, if its watched fields keep changing faster than the `debounce`, 1 second by default. |
| Can a task run for a state that is no longer true? | The handler is called, but `getDocument()` checks the document and ends the run. |
| Does a failed reactive task run again on its own? | Not after its last attempt. A change to a watched field or [a retry by hand](./reactive-tasks/management.md) starts it again. |
| Does a failed cron task run again on its own? | At its next planned time. |
| Do missed cron runs still happen? | An overdue task runs once after the start, however many runs were missed. |
| Does a transaction that is rolled back start a task? | No. MongoDB reports only committed changes. |
