---
description: Where the errors of tasks, locks and background work arrive, how to get an alert for lost work, and which errors your code can recognise.
---

# Errors and events

Mongodash does much of its work in the background, where none of your calls could catch an error. Two functions that you give to `init()` tell you about it: `onError` gets the errors, and `onInfo` gets events, such as the start or the failure of a run.

```typescript
import { CODE_CRON_TASK_FAILED, CODE_REACTIVE_TASK_FAILED, init } from 'mongodash';

await init({
    uri: 'mongodb://localhost:27017/shop',
    onError: (error) => logger.error(error),
    onInfo: (event) => {
        if (event.code === CODE_REACTIVE_TASK_FAILED && event.status === 'failed') {
            alerts.send(`The reactive task ${event.task} has given up: ${event.reason}`);
        }
        if (event.code === CODE_CRON_TASK_FAILED) {
            alerts.send(`The cron task ${event.taskId} has failed: ${event.reason}`);
        }
    },
});
```

Set both before you go to production. Without them, Mongodash prints errors with `console.error` and events with `console.log`.

## Where an error arrives

As a rule, a function that you call yourself rejects, and `onError` gets nothing. What fails in the background goes to `onError`.

| What fails | Where you see it |
| :--- | :--- |
| `init()`, `withLock()`, `withTransaction()` and your other calls | The call rejects. |
| A run of a reactive task | `onError`, and the event `CODE_REACTIVE_TASK_FAILED` |
| A run of a cron task | `onError`, and the event `CODE_CRON_TASK_FAILED` |
| A cron task that you started with `runCronTask()` | The call rejects, and the same event is sent. |
| A post-commit hook of a transaction | `onError`. The transaction stays committed. |
| A lock that was lost while your callback worked | `onError`, after the callback has ended |
| The leader, a scan, the cleanup, the metrics | `onError` |

`reactiveTask()` and `cronTask()` reject when a definition is wrong. Await them: Node.js ends the process when nobody handles a rejected promise.

If MongoDB cannot be reached while `reactiveTask()` checks a filter, the call still resolves, and the check is repeated after the start. A mistake that it finds then goes to `onError`, and the task is taken out.

## onError

```typescript
type OnError = (error: Error) => void;
```

You always get an `Error`. If your code throws something else, such as a string or `{ code: 5 }`, Mongodash makes an `Error` with its text and puts the original value into `cause`. An error of MongoDB reaches you unchanged, with its `code`, or in the `cause` of a report from Mongodash. In 2.x, a thrown value that was not an error arrived unchanged.

**The error of a failed task does not say which task it was.** Mongodash passes on exactly what your handler threw. The name of the task is in the event of the failed run, together with the text of the error, so build your alerts on the event. If you want the name, the document and the stack in one log record, log the error in the handler and throw it again, as in [the example below](#taskconditionfailederror).

Not every call of `onError` means lost work. With the default `retryPolicy`, a task that keeps failing calls it five times, and another attempt follows the first four. The event says [what happens next](#a-failed-run).

A problem that lasts, such as a change stream that cannot be opened, is reported once for each cause and again every hour until it is over. An outage of MongoDB is different: each instance reports every failed request, several in a minute.

Pass a function that calls your logger. With `onError: logger.error`, many loggers lose their `this` and throw. When `onError` throws or rejects, Mongodash continues and prints both errors with `console.error`.

## onInfo

```typescript
type OnInfo = (event: { message: string; code: string } & Record<string, unknown>) => void;
```

Every event has a `code` for your program and a `message` for people. Compare the `code` with the exported constants, because the text of a `message` can change in any version. An event is sent once for each thing that has happened, so you can count events by their `code`. [Events of onInfo](./reference/events.md) lists all of them with their fields.

The name of the task is in a different field for each kind of task:

| Kind | Name of the task | `taskId` |
| :--- | :--- | :--- |
| Cron task | `taskId` | the id that you gave to `cronTask()` |
| Reactive task | `task` | the `_id` of the task record, a different one for each document |

Therefore do not use the `taskId` of a reactive task as a label of a metric. It would create a new time series for every document. [Prometheus metrics](./reactive-tasks/monitoring.md) for reactive tasks are built in; cron tasks have only these events.

The start and the end of each run are events of their own, so a busy app gets many. If `onInfo` throws or rejects, Mongodash continues and prints only the first failure.

### A failed run

`CODE_REACTIVE_TASK_FAILED` is sent after the result of the run is stored, a moment after `onError`. Its field `status` says what happens to the task now:

| `status` | Meaning |
| :--- | :--- |
| `pending` | The task runs again, usually after the pause of its `retryPolicy`. |
| `failed` | No attempt is left. The work for this document is not done. |
| `completed` | The handler threw after `markCompleted()`. The task does not run again. |
| missing | The result was not stored, for example after a lost lock. Mongodash treats the run like one that crashed. |

Alert on `failed`. Such a task waits until a watched field of its document changes or until you [retry it](./reactive-tasks/management.md).

With `maxAttempts: -1` and no `maxDuration`, a task never becomes `failed`. With `maxDuration` alone, it does after errors, but a handler that kills its process is repeated without end. In both cases, also watch the event `CODE_REACTIVE_TASK_RUN_LOST`. It is sent when a task runs again because its last run [never finished](./reactive-tasks/policy-retry.md#runs-that-never-finish).

A cron task has no retries, so each `CODE_CRON_TASK_FAILED` means that this run is lost and that the next one starts [as planned](./cron-tasks.md#when-a-run-fails).

## Errors that your code can recognise

Two classes of errors are meant for your `catch` blocks. Errors of MongoDB pass through unchanged, so you can check their `code` as usual.

### TaskConditionFailedError

In a reactive task, `getDocument()` throws a `TaskConditionFailedError` if the document is gone, no longer matches the `filter`, or has a new value in a watched field. There is nothing to do for this state, so the error is not a failure. Let it leave the handler, or return. The run then ends as skipped, and `onError` gets nothing.

Remember it in every `catch` around `getDocument()`. If you wrap this error in another one, the skip turns into a failed run with retries.

```typescript
import { reactiveTask, TaskConditionFailedError } from 'mongodash';

await reactiveTask({
    task: 'sync-user-to-crm',
    collection: 'users',
    watchProjection: { name: 1, email: 1 },
    handler: async ({ docId, getDocument }) => {
        try {
            const user = await getDocument();
            await crm.saveContact(user._id, { name: user.name, email: user.email }, { timeout: 10_000 });
        } catch (error) {
            if (!(error instanceof TaskConditionFailedError)) {
                logger.error({ error, task: 'sync-user-to-crm', userId: docId });
            }
            throw error;
        }
    },
});
```

[Write a safe handler](./reactive-tasks/handlers.md#read-the-document-with-getdocument) explains the check itself.

### LockAlreadyAcquiredError

`withLock()` throws a `LockAlreadyAcquiredError` with the message `The lock is already acquired.` if it does not get the lock within `maxWaitForLock`, 3 seconds by default. The callback has not run then. The error has the key of the lock in `key`.

`isLockAlreadyAcquiredError(error, key)` recognises it. Give it the key, because the callback can use other locks, and their errors come out of the same call:

```typescript
import { isLockAlreadyAcquiredError, withLock } from 'mongodash';

async function importStock(supplierId: string): Promise<'done' | 'already running'> {
    const key = `stock-import-${supplierId}`;
    try {
        await withLock(key, () => readSupplierFile(supplierId), { maxWaitForLock: 0 });
        return 'done';
    } catch (error) {
        if (isLockAlreadyAcquiredError(error, key)) return 'already running';
        throw error;
    }
}
```

This suits an import that a user starts with a button: a second click gets an answer immediately. It does not make a scheduled job run once, because an instance that asks a moment later finds the lock free again. Use a [cron task](./cron-tasks.md) for that.

In a handler of a reactive task, this error is an ordinary failure and costs an attempt.

### Errors with a statusCode

`getReactiveTasks()`, `retryReactiveTasks()`, `getCronTasksList()` and `scheduleCronTaskImmediately()` often get their input from an HTTP request. If this input names an unknown task or status, or a field by which `getCronTasksList()` cannot sort, the error has the field `statusCode`: `400`, or `404` for a cron task that does not exist. Your HTTP handler can answer with this status.
