# Cron tasks

## Usable even in scalable (multi-instance) applications

Usable even in scalable (multi-instance) applications thanks to task registration in MongoDB.
Mongodash will ensure each task is processed by only one instance at a time.

The tasks are stored in the collection `cronTasks`. This name is fixed. You can see a short history of recent runs there, or even [manually trigger a task](#manual-task-run) if you need to!

Also, check out the **[Dashboard](./dashboard.md)** for a visual interface to manage your tasks.

## cronTask(taskId, interval, taskFunction) => Promise

```typescript
cronTask(taskId, interval, taskFunction) => Promise
```

Register a cron task.

```typescript
import { cronTask } from 'mongodash';

cronTask('my-task-id', '5m 20s', async () => {
    console.log('Hurray the task is running!');
});
```

That's it! Now the task will run every 5 minutes and 20 seconds!

The promise is rejected when `taskId` is already used or when the interval is not valid. When `taskId` is not a string or `taskFunction` is not a function, the task cannot work. Such a task is registered, but the mistake is reported to [`onError`](./error-handling.md#onerror). Version 3.0 rejects the promise instead.

## When a task runs

-   **The interval counts from the end of a run.** A task with the interval `5m` that takes 2 minutes starts every 7 minutes. Use a [CRON expression](#valid-values-for-interval-argument) if you need fixed times.
-   **The first run** of a new task comes after the first interval, not right after the registration.
-   **The time of the next run is stored in the database.** When you deploy a new interval, the task still waits for the time that is already stored. The new interval applies after that run. To apply it at once, run the task with [`scheduleCronTaskImmediately`](#schedulecrontaskimmediately-taskid-promise).
-   **Missed runs are not repeated one by one.** If no instance was running for a day, an overdue task runs once after the start.

What you can rely on:

| Situation | What happens |
| :--- | :--- |
| The task throws | It is not repeated. The next run comes at the usual time. The error goes to [`onError`](./error-handling.md#onerror). |
| The process dies during a run | The run is repeated from the start when the lock of the task expires, 5 minutes later at most. So the task must be safe to run again. |
| The process dies during a manual run | The manual run is lost. The next run comes at the scheduled time. |

## First task registration also starts the internal loop

First task registration also starts the internal loop watching for a task to run.
This can be prevented by calling [`stopCronTasks()`](#stopcrontasks--promise) or passing `runCronTasks: false` option to [mongodash `init`](#initialization-options-optional).

## Valid values for interval argument

The interval can be specified in several formats:

*   **Duration string**: supported by [@sapphire/duration](https://www.npmjs.com/package/@sapphire/duration)
    ```typescript
    "5m 20s"
    ```
*   **Number**: milliseconds
    ```typescript
    5 * 60 * 1000
    ```
*   **CRON expression**: supported by [cron-parser](https://www.npmjs.com/package/cron-parser). **Must start with the `CRON ` prefix**.
    ```typescript
    "CRON */5 * * * *"
    ```

It also supports functions returning dynamic next run times:

```typescript
() => new Date() // next run at specific date
```

```typescript
() => "5m 20s" // dynamic interval
```

```typescript
() => "CRON */5 * * * *"
```

```typescript
() => 5 * 60 * 1000
```

## scheduleCronTaskImmediately(taskId) => Promise

```typescript
scheduleCronTaskImmediately(taskId) => Promise
```

Schedule the task to run as soon as possible. Handy for cases when you need to hurry up a task based on another task or an API call.

```typescript
import { scheduleCronTaskImmediately } from 'mongodash';
scheduleCronTaskImmediately('my-task-id');
```

The promise is rejected when `taskId` is not a string or when the database has no task with this id.

## runCronTask(taskId) => Promise

```typescript
runCronTask(taskId) => Promise
```

Run a task and return a promise. The promise is resolved as soon as the task is done. The main purpose of the function is to easily test the tasks in automated tests.

The promise is rejected when the task throws, when the task is not registered in this process, or when it is running right now. The error of the task goes only to the promise, not to `onError`.

If [`stopCronTasks()`](#stopcrontasks--promise) is called before the task has started, the promise stays pending until `startCronTasks()` or another `runCronTask()` call starts the processing again. It is rejected when the database did not answer in the 2 seconds for which the stop waits.

```typescript
import { runCronTask } from 'mongodash';
runCronTask('my-task-id');
```

## Do not use the runCronTask method inside a cron task

**Do not use the runCronTask method inside a cron task.**
Use non-blocking [`scheduleCronTaskImmediately`](#schedulecrontaskimmediately-taskid-promise) instead.

The called task needs a free worker, and by default there is only one: the one that runs the calling task. So every such call is rejected with an error, also when the calling task does not wait for it, and also in `cronTaskCaller` and in the function that computes the interval of a task. Code that is still running after the task has ended may call `runCronTask`.

## stopCronTasks() => Promise

```typescript
stopCronTasks() => Promise<void>
```

Stop triggering registered tasks. No scheduled task starts after the call. The promise resolves when the tasks that are already running have finished, so you can wait for them before you close the database connection. `stopReactiveTasks()` works the same way. It never rejects; errors of the running tasks go to `onError` as usual.

It waits for running tasks however long they take, and for the write of their result. With a database that does not answer, this write ends only after the timeouts of the driver, often more than a minute. When nothing runs and the database does not answer, it waits for 2 seconds at most.

```typescript
import { stopCronTasks } from 'mongodash'; 
await stopCronTasks();
```

You do not have to await it. This is useful for automated tests, where it is usually not desired to run tasks in the background. Calling `stopCronTasks` before the first `cronTask` registration prevents running any task. It also works while `init()` is still running, but a call made before `init()` has no effect.

Inside a cron task and in `cronTaskCaller` the promise resolves at once, because the task would wait for itself.

## startCronTasks() => void

```typescript
startCronTasks() => void
```

Start triggering registered tasks. Usually not needed to call, since the registered tasks run automatically after the registration unless stopCronTasks is called or the mongodash is initialized with `runCronTasks: false`.

```typescript
import { startCronTasks } from 'mongodash';
startCronTasks();
```

## Initialization options (optional)

```typescript
import { init } from 'mongodash';

await init({
    // database connection
    uri: 'mongodb://mongodb0.example.com:27017/myDatabase',

    // true by default
    runCronTasks: false,

    // Maximum number of cron tasks this instance executes in parallel.
    // Default 1 (serial). See the "Parallel execution within one instance"
    // section below.
    cronTaskConcurrency: 5,

    // Run only some of the registered tasks on this instance.
    // runCronTask() ignores this filter.
    cronTaskFilter: ({ taskId }) => taskId !== 'nightly-report',

    // Wraps every run, for example to set a correlation id
    cronTaskCaller: (task) => task(),

    // valid only if CRON expressions used
    // see https://www.npmjs.com/package/cron-parser for valid options
    cronExpressionParserOptions: {
        tz: 'Europe/Athens',
    },
});
```

## Manual task run

Need to manually trigger a task outside the application? Mongodash Cron tasks allow you to speed up task processing by setting `runImmediately` flag to true. Just find and update the task document in `cronTasks` collection. This is helpful in a deployment environment to speed up a process.

```typescript
// In cronTasks collection
{
    _id: "my-task-id",
    runImmediately: true
}
```

## Performance & Scalability

### Distributed Locking
The system handles concurrency by locking tasks in MongoDB.
- **Default Lock Duration**: 5 minutes.
- **Auto-Renewal**: For long-running tasks, the lock is automatically refreshed every minute to prevent other instances from picking up the task while it's still running.
- **Clocks**: One wrong clock cannot break the lock, see [Clocks](./with-lock.md#clocks).

### Execution History
The system maintains a brief execution history in the database:
- **Limit**: Only the **last 5 runs** are stored in the `runLog` of the task document.
- Use this to monitor recent successes or failures.

### Parallel execution within one instance

By default each instance runs one cron task at a time. When you have many
independent cron tasks and a single long-running one would block the
others, opt in to parallel execution:

```typescript
await init({
    // ...
    cronTaskConcurrency: 5, // up to 5 cron tasks in flight on this instance
});
```

- A single task does **not** run twice in parallel, regardless of the
  value. The per-task `lockedTill` lock takes care of that within one
  instance and across instances. The only exception is an instance that
  cannot renew the lock for 5 minutes, for example because it lost the
  database. Another instance can then start the task again.
- `cronTaskConcurrency: 1` (the default) keeps the historical single-loop
  behaviour.
- Raising the value only affects *different* tasks running at the same
  time. Use it when you see head-of-line blocking on the cron collection.

## Monitoring

Cron tasks emit structured events through the `onInfo` callback. Each event
has a stable `code` that you can route to your logging stack without
parsing strings.

| Code constant | When it fires | Payload |
| :--- | :--- | :--- |
| `CODE_CRON_TASK_STARTED` | Handler is about to be invoked. Also fired once during `init`, without `taskId`, to announce that cron processing has begun. | `{ taskId, code }` |
| `CODE_CRON_TASK_FINISHED` | Handler returned without throwing. | `{ taskId, code, duration }` |
| `CODE_CRON_TASK_FAILED` | Handler threw. The same error is also passed to `onError`, or to the caller of `runCronTask()`. | `{ taskId, code, reason, duration }` |
| `CODE_CRON_TASK_SCHEDULED` | The task has been scheduled for its next run. | `{ taskId, code, nextRunDate }` |
| `CODE_CRON_TASK_LOCK_LOST` | The lock of a running task was lost, for example after a long database outage. Another instance may run the task at the same time. The result of this run is not stored. Fired once per run. | `{ taskId, code }` |

```typescript
import { init, CODE_CRON_TASK_FAILED } from 'mongodash';

await init({
    uri: '...',
    onInfo: (event) => {
        if (event.code === CODE_CRON_TASK_FAILED) {
            metrics.increment('cron.failed', { task: event.taskId });
        }
    },
});
```

See also [**Error Handling**](./error-handling.md) for how `onError` and
`onInfo` compose.

## Task Management

### getCronTasksList(query?) => Promise<CronPagedResult\<CronTaskRecord\>>

Inspect the state of registered tasks - useful for admin UIs, health
checks, or integration tests.

```typescript
import { getCronTasksList } from 'mongodash';

const page = await getCronTasksList({
    filter: 'daily', // regex match against taskId (case-insensitive)
    limit: 20,
    skip: 0,
    sort: { field: 'nextRunAt', direction: 1 },
});

for (const task of page.items) {
    console.log(task._id, task.status, task.lastRun?.error);
}
```

`filter` is a regular expression. Escape the text first if it comes from a
user. The [dashboard](./dashboard.md) does this, so its search is plain text.

`status` can be `'idle'`, `'running'` (lock held), `'scheduled'`
(manual trigger pending), or `'failed'` (last run errored).

### getRegisteredCronTaskIds() => string[]

Returns the IDs of tasks registered *on this instance*.

## Testing

Cron tasks expose three helpers that are primarily useful in tests. They
live on the main `mongodash` module alongside the rest of the cron API.

### Run a task synchronously

```typescript
import { runCronTask } from 'mongodash';

it('processes pending invoices', async () => {
    await runCronTask('invoice-sweep');
    const processed = await invoices.countDocuments({ status: 'processed' });
    expect(processed).toBeGreaterThan(0);
});
```

`runCronTask(taskId)` enqueues the task and awaits its completion. [Do not
call it inside another cron task](#do-not-use-the-runcrontask-method-inside-a-cron-task) — use
`scheduleCronTaskImmediately` for the "fire and forget" case.

### Disable the scheduler in tests

Running cron jobs in the background of unit tests causes non-determinism.
Two options:

```typescript
// Option A: never auto-start. Tests trigger everything explicitly.
await init({ uri, runCronTasks: false });

// Option B: stop after init. Useful for tests that register tasks and
// then inspect state without running them.
import { startCronTasks, stopCronTasks } from 'mongodash';
stopCronTasks();
// ...
startCronTasks(); // if a test needs it back
```

Called before the first `cronTask()` registration, `stopCronTasks()`
also prevents tasks from starting until you call `startCronTasks()`.

See [**Testing overview**](./testing.md) for cross-subsystem test helpers.
