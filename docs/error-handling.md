# Error handling

You can give two functions to `init()`: `onError` gets the errors, and `onInfo` gets events such as a started task. Without them, Mongodash prints both to the console.

## `onError`

Called with an `Error` when something fails in the background, where no call of yours can throw it. For example: a cron task or a reactive task has failed, the change stream keeps failing, or a [reactive task cannot be evaluated for a document](./reactive-tasks/guides.md#expressions-that-fail-on-a-document). Mongodash goes on after such an error.

A function that you call throws its errors itself. For example, `init()` rejects when the database is down, and `runCronTask()` rejects when the task fails. These errors do not go to `onError`.

```typescript
import { init, type OnError } from 'mongodash';

const onError: OnError = (err) => {
    sentry.captureException(err);
    logger.error({ err }, 'mongodash runtime error');
};

await init({ uri: '...', onError });
```

### Signature

```typescript
type OnError = (error: Error) => void;
```

-   **It always gets an `Error`.** When your code throws something else, for example a text or `{ code: 5 }`, you get an `Error` with its text, and the original value is in `error.cause`.
-   **Pass a function that calls your logger**: `onError: (err) => logger.error(err)`. Many loggers do not work as `onError: logger.error`, because their methods need `this`.
-   **It cannot stop Mongodash.** When your `onError` throws or rejects, Mongodash goes on. It prints the original error and the failure of `onError` with `console.error`, so no error gets lost.

## `onInfo`

Called with an event, for example when a task starts, ends or fails, or when a scan of a collection begins. Every event has a `code`, which stays the same between versions, and a `message` for people. In your code, compare only the `code`:

```typescript
import {
    init,
    type OnInfo,
    CODE_CRON_TASK_FAILED,
    CODE_REACTIVE_TASK_FAILED,
    CODE_REACTIVE_TASK_LOCK_LOST,
} from 'mongodash';

const onInfo: OnInfo = (event) => {
    switch (event.code) {
        case CODE_CRON_TASK_FAILED:
            metrics.increment('cron_tasks.failed', { task: event.taskId });
            break;
        case CODE_REACTIVE_TASK_FAILED:
            metrics.increment('reactive_tasks.failed');
            break;
        case CODE_REACTIVE_TASK_LOCK_LOST:
            metrics.increment('reactive_tasks.lock_lost');
            break;
    }
    logger.info(event);
};

await init({ uri: '...', onInfo });
```

`taskId` is the name of the task in the events of cron tasks. In the events of
reactive tasks it is the `_id` of the task record, a different value for every
document, so do not use it as a metric label. The
[Prometheus metrics](./reactive-tasks/monitoring.md) of reactive tasks have a
label with the task name.

### Signature

```typescript
type OnInfo = (event: { message: string; code: string; [key: string]: unknown }) => void;
```

When your `onInfo` throws or rejects, Mongodash goes on and prints only the first failure with `console.error`.

### Event catalog

| Code constant | Subsystem | When it fires |
| :--- | :--- | :--- |
| `CODE_CRON_TASK_STARTED` | cron | A cron task starts. The event also comes once during `init`, without `taskId`. |
| `CODE_CRON_TASK_FINISHED` | cron | A cron task has finished without an error. |
| `CODE_CRON_TASK_FAILED` | cron | A cron task has failed. The same error is also passed to `onError`, or to the caller of `runCronTask()`. |
| `CODE_CRON_TASK_SCHEDULED` | cron | The next run of a cron task was planned. |
| `CODE_CRON_TASK_LOCK_LOST` | cron | A running task lost its lock, and another instance may run it at the same time. The result of this run is not stored. |
| `CODE_REACTIVE_TASK_STARTED` | reactive | A reactive task starts. |
| `CODE_REACTIVE_TASK_FINISHED` | reactive | A reactive task has finished without an error, or it was [skipped](#taskconditionfailederror). |
| `CODE_REACTIVE_TASK_FAILED` | reactive | A run has failed, or the task was [abandoned](./reactive-tasks/policy-retry.md#runs-that-never-finish). The same error is also passed to `onError`. |
| `CODE_REACTIVE_TASK_LOCK_LOST` | reactive | A run could not renew its lock in time, so another worker can take the task. The result of this run is not stored. |
| `CODE_REACTIVE_TASK_RUN_LOST` | reactive | A task runs again, because its last run [never finished](./reactive-tasks/policy-retry.md#runs-that-never-finish). |
| `CODE_REACTIVE_TASK_YIELDED` | reactive | A task was left to an instance with the same `filter` and `watchProjection` as the leader. Normal during a [rolling deploy](./reactive-tasks/evolution.md#rolling-deploys). |
| `CODE_REACTIVE_TASK_THREW_AFTER_COMPLETION` | reactive | The handler threw after `markCompleted()`. The task stays completed. |
| `CODE_REACTIVE_TASK_DEFER_IGNORED` | reactive | The handler called `deferCurrent()` after `markCompleted()`. The task stays completed. |
| `CODE_REACTIVE_TASK_LEGACY_MIGRATION` | reactive | Task records from a version older than 2.3.1 were converted. |
| `CODE_REACTIVE_TASK_CLEANUP` | reactive | The [cleanup](./reactive-tasks/policy-cleanup.md) has deleted old task records. |
| `CODE_REACTIVE_TASK_CLEANUP_SCHEDULED` | reactive | The date of the [first regular cleanup](./reactive-tasks/policy-cleanup.md#the-first-cleanup) (`nextRunDate`). Reported once. |
| `CODE_REACTIVE_TASK_INITIALIZED` | reactive | A reactive task was registered. |
| `CODE_REACTIVE_TASK_PLANNER_STARTED` | reactive | This instance plans the tasks now, because it became the leader or after an error. Some notes about the position in the change stream have this code too. |
| `CODE_REACTIVE_TASK_PLANNER_STOPPED` | reactive | This instance does not plan the tasks any more. The event can come twice for one stop. |
| `CODE_REACTIVE_TASK_PLANNER_STREAM_ERROR` | reactive | The change stream was interrupted. A single interruption heals on its own; a stream that keeps failing is also reported through `onError`, once per cause. |
| `CODE_REACTIVE_TASK_PLANNER_RECONCILIATION_STARTED` | reactive | The leader checks whether a [scan](./reactive-tasks/reconciliation.md) is missing, and runs it. The event comes at every start of a leader, also when there is nothing to scan. |
| `CODE_REACTIVE_TASK_PLANNER_RECONCILIATION_FINISHED` | reactive | No scan is missing any more. |
| `CODE_REACTIVE_TASK_LEADER_LOCK_LOST` | reactive | This instance is not the leader any more: the lock expired on it, or it waited too long for a reply of MongoDB. |
| `CODE_MANUAL_TRIGGER` | dashboard | Somebody retried reactive tasks or triggered a cron task in the dashboard. |

To learn about a lost history of the change stream, use `onError`, not one of the reconciliation events. See also the [Prometheus metrics](./reactive-tasks/monitoring.md) of reactive tasks and the [events of cron tasks](./cron-tasks.md#monitoring) with their fields.

## Typed errors

Your code can recognise two errors:

### `TaskConditionFailedError`

`context.getDocument()` throws it in the handler of a **reactive task** when the document is gone, does not match the `filter` any more, or a watched field has changed since the task was planned.

Let the error leave your handler, and do not wrap it in another one. The run then ends as skipped: the task is `completed`, and nothing goes to `onError`. See [`getDocument` & Safety Checks](./reactive-tasks/guides.md#getdocument-safety-checks). When you have a `try` block around `getDocument()`, pass the error on or return:

```typescript
import { reactiveTask, TaskConditionFailedError } from 'mongodash';

await reactiveTask({
    task: 'send-invoice',
    collection: 'orders',
    handler: async (ctx) => {
        try {
            const doc = await ctx.getDocument();
            // ...
        } catch (err) {
            if (err instanceof TaskConditionFailedError) {
                // The document has changed or is gone, so there is nothing to do
                return;
            }
            throw err;
        }
    },
});
```

### `LockAlreadyAcquiredError` / `isLockAlreadyAcquiredError`

`withLock` throws it when it does not get the lock within `maxWaitForLock` (3 seconds by default). Use `isLockAlreadyAcquiredError(err)` to recognise it, or `isLockAlreadyAcquiredError(err, key)` for one key.

```typescript
import { withLock, isLockAlreadyAcquiredError } from 'mongodash';

async function rollup() {
    try {
        await withLock('nightly-rollup', async () => { /* ... */ });
    } catch (err) {
        if (isLockAlreadyAcquiredError(err)) {
            // Another instance is already running the rollup - that's fine.
            return;
        }
        throw err;
    }
}
```
