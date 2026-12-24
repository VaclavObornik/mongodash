# Error handling

Mongodash routes all runtime errors and informational events through two
pluggable callbacks you supply at `init` time: `onError` and `onInfo`. Both
default to `console.error` / `console.log` respectively, so you can adopt
the library without any observability plumbing and tighten it later.

## `onError`

Called with an `Error` whenever something went wrong **but the library was
able to continue running** — a failed cron task, a change-stream hiccup,
a planner flush that needed to be retried, etc. Errors of a function that
you call are thrown from it directly (e.g. `init()` on a bad URI, or a
failed `runCronTask()`); they are not routed through `onError`.

It also receives the
[documents for which a reactive task cannot be evaluated](./reactive-tasks/guides.md#expressions-that-fail-on-a-document),
because an expression of the task fails on them.

```typescript
import { init, OnError } from 'mongodash';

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

The callback is wrapped in a secure handler internally — if your
`onError` itself throws or rejects, the wrapper silently ignores it, so a
faulty observability layer cannot crash the library. Prefer to keep the
callback fast and synchronous; offload heavy work (HTTP to an APM, disk
IO) to a queue you drain elsewhere.

## `onInfo`

Called with a structured event object whenever the library wants to
announce something interesting: task lifecycle transitions, reconciliation
progress, a start or stop of the planner.

Each event carries a stable `code` that you can match on without
parsing the human-readable `message`:

```typescript
import {
    init,
    OnInfo,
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

### Event catalog

| Code constant | Subsystem | When it fires |
| :--- | :--- | :--- |
| `CODE_CRON_TASK_STARTED` | cron | Handler about to be invoked (also on `init` to announce cron processing). |
| `CODE_CRON_TASK_FINISHED` | cron | Handler returned successfully. |
| `CODE_CRON_TASK_FAILED` | cron | Handler threw. The same error is also passed to `onError`, or to the caller of `runCronTask()`. |
| `CODE_CRON_TASK_SCHEDULED` | cron | Task scheduled for next run. |
| `CODE_CRON_TASK_LOCK_LOST` | cron | A running task lost its lock, and another instance may run it at the same time. The result of this run is not stored. |
| `CODE_REACTIVE_TASK_STARTED` | reactive | Handler about to be invoked. |
| `CODE_REACTIVE_TASK_FINISHED` | reactive | Handler succeeded (or skipped via `TaskConditionFailedError`). |
| `CODE_REACTIVE_TASK_FAILED` | reactive | Handler threw, or the task was [abandoned](./reactive-tasks/policy-retry.md#runs-that-never-finish). The same error is also passed to `onError`. |
| `CODE_REACTIVE_TASK_LOCK_LOST` | reactive | A long-running worker's lock was stolen by another; the worker is backing off. |
| `CODE_REACTIVE_TASK_RUN_LOST` | reactive | A task runs again, because its last run [never finished](./reactive-tasks/policy-retry.md#runs-that-never-finish). |
| `CODE_REACTIVE_TASK_YIELDED` | reactive | A task was left to an instance with the same `filter` and `watchProjection` as the leader. Normal during a [rolling deploy](./reactive-tasks/evolution.md#rolling-deploys). |
| `CODE_REACTIVE_TASK_THREW_AFTER_COMPLETION` | reactive | Handler threw after `markCompleted()`. The task stays completed. |
| `CODE_REACTIVE_TASK_DEFER_IGNORED` | reactive | Handler called `deferCurrent()` after `markCompleted()`. The task stays completed. |
| `CODE_REACTIVE_TASK_LEGACY_MIGRATION` | reactive | Task records from a version older than 2.3.1 were converted. |
| `CODE_REACTIVE_TASK_CLEANUP` | reactive | Orphaned task records were deleted by the cleanup policy. |
| `CODE_REACTIVE_TASK_CLEANUP_SCHEDULED` | reactive | The date of the [first regular cleanup](./reactive-tasks/policy-cleanup.md#the-first-cleanup) (`nextRunDate`). Reported once. |
| `CODE_REACTIVE_TASK_INITIALIZED` | reactive | A reactive task was registered. |
| `CODE_REACTIVE_TASK_PLANNER_STARTED` | reactive | Planner started (leader elected or restarted after an error). |
| `CODE_REACTIVE_TASK_PLANNER_STOPPED` | reactive | Planner stopped (leader lost or shutdown). |
| `CODE_REACTIVE_TASK_PLANNER_STREAM_ERROR` | reactive | The change stream was interrupted. A single interruption heals on its own; a stream that keeps failing is also reported through `onError`, once per cause. |
| `CODE_REACTIVE_TASK_PLANNER_RECONCILIATION_STARTED` | reactive | Full-scan reconciliation began. |
| `CODE_REACTIVE_TASK_PLANNER_RECONCILIATION_FINISHED` | reactive | Full-scan reconciliation finished. |
| `CODE_REACTIVE_TASK_LEADER_LOCK_LOST` | reactive | This instance is not the leader any more: the lock expired on it, or it waited too long for a reply of MongoDB. |
| `CODE_MANUAL_TRIGGER` | dashboard | Somebody retried reactive tasks or triggered a cron task in the dashboard. |

See [**Reactive tasks - Monitoring**](./reactive-tasks/monitoring.md) for
the matching Prometheus metrics and
[**Cron tasks - Monitoring**](./cron-tasks.md#monitoring) for the cron
side.

## Typed errors

A handful of errors can be recognised by reference (they are exported
classes) and deserve special handling:

### `TaskConditionFailedError`

Thrown from `context.getDocument()` inside a **reactive-task handler**
when the source document no longer matches the task filter (typically
because the user deleted or updated it between planning and execution).
The library treats it as a soft skip — the task record is marked
`completed` without raising an error. Do not wrap it in another error. Operators generally do not need to
react.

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
                // Expected - the upstream filter no longer matches. Skip silently.
                return;
            }
            throw err;
        }
    },
});
```

### `LockAlreadyAcquiredError` / `isLockAlreadyAcquiredError`

Thrown from `withLock` when another caller already holds the lock and
`maxWaitForLock` elapses (3 seconds by default). Use
`isLockAlreadyAcquiredError(err)` to recognise it, or
`isLockAlreadyAcquiredError(err, key)` for one key.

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
