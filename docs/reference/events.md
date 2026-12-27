---
description: Every event that onInfo gets, with its constant, its string value, its fields and the moment when it is sent.
---

# Events of onInfo

This page lists all events that Mongodash sends to the `onInfo` function of `init()`. [Errors and events](../error-handling.md) explains which of them deserve an alert.

```typescript
import { CODE_REACTIVE_TASK_FAILED, init, type OnInfo } from 'mongodash';

const onInfo: OnInfo = (event) => {
    if (event.code === CODE_REACTIVE_TASK_FAILED) {
        logger.warn({ task: event.task, taskId: event.taskId, status: event.status, reason: event.reason });
    }
};

await init({ uri: 'mongodb://localhost:27017/shop', onInfo });
```

Every constant is an export of `mongodash`. Its value, the string in `event.code`, stays the same between versions.

## Fields

All events have `message`, a text for people, and `code`. The other fields depend on the event:

| Field | Type | Meaning |
| :--- | :--- | :--- |
| `taskId`, cron task | string | The id that you gave to `cronTask()`. |
| `taskId`, reactive task | string | The `_id` of the task record. Every document has its own. |
| `task` | string | The name of a reactive task. Cron events do not have this field. |
| `duration` | number | How long the run took, in milliseconds. |
| `reason` | string | The text of the error, at most 10,000 characters. The whole error goes to `onError`. |

`taskId` identifies the task in a cron event, but only one record in a reactive event. To count the runs of a reactive task, group them by `task`.

## Cron tasks

| Constant and value | Other fields | When it is sent |
| :--- | :--- | :--- |
| `CODE_CRON_TASK_STARTED`<br/>`cronTaskStarted` | `taskId` | Before the function of the task is called. |
| `CODE_CRON_TASK_FINISHED`<br/>`cronTaskFinished` | `taskId`, `duration` | The function has ended without an error. |
| `CODE_CRON_TASK_FAILED`<br/>`cronTaskFailed` | `taskId`, `reason`, `duration` | The function has failed. |
| `CODE_CRON_TASK_SCHEDULED`<br/>`cronTaskScheduled` | `taskId`, `nextRunDate` (Date) | After a run, when its result and the next time are stored. |
| `CODE_CRON_TASK_LOCK_LOST`<br/>`cronTaskLockLost` | `taskId` | The task belongs to another run now, so the result of this one is not stored. |

The events about the end of a run are sent before its result is stored. If the process dies in between, the run is repeated.

After a failure, `onError` also gets the error. For a run that you started with `runCronTask()`, the caller gets it instead.

`CODE_CRON_TASK_SCHEDULED` is not sent when a task is registered, or when you request a run with `scheduleCronTaskImmediately()`. It is also missing after a run whose interval function has failed, and follows as soon as the function gives a time again.

## Runs of reactive tasks

All these events have the fields `task` and `taskId`.

| Constant and value | Other fields | When it is sent |
| :--- | :--- | :--- |
| `CODE_REACTIVE_TASK_STARTED`<br/>`reactiveTaskStarted` | | Before the handler is called. |
| `CODE_REACTIVE_TASK_FINISHED`<br/>`reactiveTaskFinished` | `duration` | The handler has ended without an error, was skipped or has deferred the task. |
| `CODE_REACTIVE_TASK_FAILED`<br/>`reactiveTaskFailed` | `status`, `reason`, `duration` | A run has failed, or a task has no attempt left after a crash. |
| `CODE_REACTIVE_TASK_LOCK_LOST`<br/>`reactiveTaskLockLost` | | The task belongs to another run now, so the result of this one is not stored. |
| `CODE_REACTIVE_TASK_RUN_LOST`<br/>`reactiveTaskRunLost` | `attempt` (number) | The task runs again, because its last run never finished. `attempt` is the number of the new run. |
| `CODE_REACTIVE_TASK_YIELDED`<br/>`reactiveTaskYielded` | | This instance left the task to one with the configuration of the leader. |
| `CODE_REACTIVE_TASK_THREW_AFTER_COMPLETION`<br/>`reactiveTaskThrewAfterCompletion` | `reason` | The handler threw after `markCompleted()`. The task stays completed. |
| `CODE_REACTIVE_TASK_DEFER_IGNORED`<br/>`reactiveTaskDeferIgnored` | | The handler called both `deferCurrent()` and `markCompleted()`. The task stays completed. |

`status` is `pending`, `failed`, `completed` or missing, and says [what happens to the task next](../error-handling.md#a-failed-run).

`CODE_REACTIVE_TASK_YIELDED` is normal during a [rolling deploy](../reactive-tasks/evolution.md#rolling-deploys) with a new `filter`, `watchProjection` or `handlerVersion`. If it keeps coming after the deploy, some instances still have an old version of the task.

### The events of one run

A run sends its events in this order:

| Outcome | Events |
| :--- | :--- |
| Success | STARTED, FINISHED |
| Skipped, because the document has changed or is gone | STARTED, FINISHED with `(skipped - filter mismatch)` in the `message` |
| Error | STARTED, FAILED |
| Error after `markCompleted()` | STARTED, THREW_AFTER_COMPLETION, FAILED with the status `completed` |
| The process dies | STARTED; later RUN_LOST and STARTED, on the instance that repeats the run |
| The process dies in the last attempt | STARTED; later FAILED with a `reason` that starts with `Abandoned:` |

FINISHED is sent before the result is stored, FAILED after that. `onError` gets the error before the event. One run sends both FINISHED and FAILED if the `reactiveTaskCaller` fails after the handler, or if the transaction with `markCompleted()` was rolled back. A skipped run has no field of its own: only the text in `message` distinguishes it from a success, and only if the error of `getDocument()` left the handler.

## The leader and the scans

These events come from the [leader](../reactive-tasks/core-concepts.md#the-leader), or from an instance that has just lost the lead. A scan is the search of a whole collection for documents that need a run; the names of the events call it reconciliation.

| Constant and value | Other fields | When it is sent |
| :--- | :--- | :--- |
| `CODE_REACTIVE_TASK_PLANNER_STARTED`<br/>`reactiveTaskPlannerStarted` | | This instance begins to plan tasks. |
| `CODE_REACTIVE_TASK_PLANNER_STOPPED`<br/>`reactiveTaskPlannerStopped` | | This instance has stopped planning, once for each start. |
| `CODE_REACTIVE_TASK_PLANNER_STREAM_ERROR`<br/>`reactiveTaskPlannerStreamError` | `error` (string) or `operationTime` (Timestamp) | The change stream was interrupted, once for each interruption. |
| `CODE_REACTIVE_TASK_PLANNER_RECONCILIATION_STARTED`<br/>`reactiveTaskPlannerReconciliationStarted` | `taskCount` (number) | The leader checks which collections need a scan, and scans them. |
| `CODE_REACTIVE_TASK_PLANNER_RECONCILIATION_FINISHED`<br/>`reactiveTaskPlannerReconciliationFinished` | | No collection needs a scan any more. |
| `CODE_REACTIVE_TASK_LEADER_LOCK_LOST`<br/>`reactiveTaskLeaderLockLost` | | Another instance has the lead, or MongoDB did not answer for about 5 minutes. |

After a first failure of the change stream, the same instance stops planning and starts again, so these two events do not always mean a new leader.

One interruption of the change stream needs no action, because the stream continues where it stopped. The event has neither `error` nor `operationTime` if the driver has already resumed the stream on its own, or if the leader stopped before it could learn the reason. The event has `operationTime` after a task was removed or its filter changed: MongoDB did not accept the saved position, and the stream continues from this time. If the stream keeps failing, `onError` gets a report.

The two events about scans are sent at every start of a leader, even if there is nothing to scan. `taskCount` is the number of all registered tasks. `CODE_REACTIVE_TASK_PLANNER_RECONCILIATION_FINISHED` is not sent if the leader stops, or if a scan has failed and is tried again later. To learn that the history of the change stream was lost, use `onError`, because these events do not say why a scan runs.

`CODE_REACTIVE_TASK_LEADER_LOCK_LOST` is not sent after a clean stop. It is also not sent if a request to renew the lock fails; `onError` gets that error.

## Registration, cleanup and upgrades

None of these events reports a problem.

| Constant and value | Other fields | When it is sent |
| :--- | :--- | :--- |
| `CODE_REACTIVE_TASK_INITIALIZED`<br/>`reactiveTaskInitialized` | `task`, `sourceCollection`, `tasksCollection` (names) | `reactiveTask()` has registered a task. |
| `CODE_REACTIVE_TASK_CLEANUP_SCHEDULED`<br/>`reactiveTaskCleanupScheduled` | `nextRunDate` (Date) | The [first cleanup](../reactive-tasks/policy-cleanup.md#the-first-cleanup) is planned. Sent once for a database. |
| `CODE_REACTIVE_TASK_CLEANUP`<br/>`reactiveTaskCleanup` | `meta` (`{ count }`) | Old task records were deleted. |
| `CODE_REACTIVE_TASK_LEGACY_MIGRATION`<br/>`reactiveTaskLegacyMigration` | `migrated` (number) | Records of a version before 2.3.1 were converted. |

`CODE_REACTIVE_TASK_CLEANUP` is sent for each task and each part of the cleanup, so one cleanup can send several. It is also sent when a document is deleted and the leader removes its old record immediately. The name of the task is only in the `message`.

If apps in one database have their own `globalsCollection`, `CODE_REACTIVE_TASK_CLEANUP_SCHEDULED` is sent once for each of these collections.

## Dashboard

| Constant and value | Other fields | When it is sent |
| :--- | :--- | :--- |
| `CODE_MANUAL_TRIGGER`<br/>`manualTrigger` | `action: 'retry'`, `params` (the filter), `modifiedCount` | Somebody retried reactive tasks. |
| `CODE_MANUAL_TRIGGER`<br/>`manualTrigger` | `action: 'triggerCron'`, `taskId` | Somebody started a cron task. |

The event is sent for the page of the [dashboard](../dashboard.md) and for its [HTTP API](./dashboard-api.md). Your own calls of `retryReactiveTasks()` and `scheduleCronTaskImmediately()` do not send it. It does not say who the user was, so write that into your own log where you check the login.
