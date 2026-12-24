# Cron tasks

A cron task is a function that runs again and again, at fixed times or after a pause. When your app runs on several instances, only one of them at a time runs a task.

The tasks are stored in the collection `cronTasks`. This name is fixed. You can see a short history of the last runs there, or [start a task by hand](#manual-task-run). The [Dashboard](./dashboard.md) shows the tasks in a browser.

## cronTask(taskId, interval, taskFunction) => Promise

```typescript
import { cronTask, init } from 'mongodash';

await init({ uri: 'mongodb://localhost:27017/my-app' });

await cronTask('my-task-id', '5m 20s', async () => {
    console.log('Hurray the task is running!');
});
```

The task runs every 5 minutes and 20 seconds. The id is a text of your choice.

**Await `cronTask`, `scheduleCronTaskImmediately` and `runCronTask`**, as in the examples. Their promises are rejected when something is wrong, and Node.js ends the process when nobody handles that. `cronTask` rejects when the id is already used, when the interval is not valid, or when `taskFunction` is not a function.

You can also call `cronTask` before `init()`. Its promise waits for `init()`, so await it after that:

```typescript
import { cronTask, init } from 'mongodash';

const registration = cronTask('my-task-id', '5m 20s', async () => { /* ... */ });
await init({ uri: 'mongodb://localhost:27017/my-app' });
await registration;
```

## When a task runs

-   **The interval counts from the end of a run.** A task with the interval `5m` that takes 2 minutes starts every 7 minutes. Use a [CRON expression](#valid-values-for-interval-argument) if you need fixed times.
-   **The first run** of a new task comes after the first interval, not right after the registration.
-   **The time of the next run is stored in the database.** When you deploy a new interval, the task still waits for the time that is already stored. The new interval applies after that run. To apply it at once, run the task with [`scheduleCronTaskImmediately`](#schedulecrontaskimmediately-taskid-promise).
-   **Missed runs are not repeated one by one.** If no instance was running for a day, an overdue task runs once after the start.
-   **A task that does not run although its time should have come** can have a wrong time in the database. Look at its next run in the [dashboard](./dashboard.md#cron-tasks). If it is far in the future, a wrong clock has probably moved it. See [how to repair it](./with-lock.md#the-time-of-the-next-run).

What you can rely on:

| Situation | What happens |
| :--- | :--- |
| The task throws | It is not repeated. The next run comes at the usual time. The error goes to [`onError`](./error-handling.md#onerror). |
| The process dies during a run, also one that you started with `scheduleCronTaskImmediately` | The run is repeated from the start when the lock of the task expires, 5 minutes later at most. So the task must be safe to run again. |
| The process dies during a run that you started with `runCronTask` | The run is not repeated. The task runs next at its stored time. Use `scheduleCronTaskImmediately` for work that must not get lost. |
| The interval function fails, or returns the same past date again | See [Interval as a function](#interval-as-a-function). |
| A connection to the database is lost | The request is sent again on another connection, after about 30 seconds when the connection was cut without a word. The task is late, but not lost. |
| The database is away when a run ends | The result is stored when the database is back, if this takes less than about 4 minutes. After that, the run is repeated. |

## When the tasks begin to run

The first `cronTask()` also starts the work: from then on, this instance runs the tasks that are due. To prevent it, set [`runCronTasks: false`](#initialization-options-optional) in `init()`, or call [`stopCronTasks()`](#stopcrontasks-promise) after `init()` and before you register the first task.

## Valid values for interval argument

The interval can be specified in several formats:

*   **Duration string**: numbers with units, for example `'500ms'`, `'30s'`, `'5m 20s'`, `'1.5h'`, `'7d'` or `'3mo'`. Write `m` for minutes and `mo` for months. A number without a unit, such as `'90'`, is refused.
    ```typescript
    "5m 20s"
    ```
*   **Number**: milliseconds
    ```typescript
    5 * 60 * 1000
    ```
*   **CRON expression**: read by [cron-parser](https://www.npmjs.com/package/cron-parser), with 5 fields, or with 6 when the first one is for seconds. Names such as `CRON @daily` work too. **Must start with the `CRON ` prefix**.
    ```typescript
    "CRON */5 * * * *"
    ```

A CRON expression counts in the time zone of the process. To choose another one, set `cronExpressionParserOptions: { tz: 'Europe/Athens' }` in [`init()`](#initialization-options-optional). This time zone is used for cron tasks, for `reactiveTaskCleanupInterval` and for the retry policy `cron` of reactive tasks.

In a CRON expression, `H` stands for a fixed value that depends on the task id, for example `"CRON H 3 * * *"`. With it, many tasks do not start at the same moment.

When the clocks go back, a task with one time in the repeated hour runs once. With several times in that hour, one of them can run again. Use the time zone UTC to avoid that.

### Interval as a function

The interval can also be a function that returns one of the values above, or a `Date`. It can be async.

```typescript
() => "5m 20s"
```

```typescript
() => new Date(Date.now() + 60 * 60 * 1000) // in one hour
```

The function is called at the registration and after every run. Return a **later** date each time.

-   **When it returns `new Date()`**, the task runs again at once. A function that always does this keeps the task running without a pause.
-   **When it returns the same past date again**, the task runs again after 5 seconds. After a successful run, `onError` also gets a report, at most once an hour. After a failed run, the pauses get longer and longer, up to 5 minutes.
-   **When it fails**, the task does not run. `onError` gets a report with the id of the task, and the error of the function is in its `cause`. The function is called again after 5 seconds, then after longer and longer pauses of up to 5 minutes.
-   **Give it a time limit** when it asks another service. The task does not run anywhere until the function has answered.

**Does your task handle one item in each run?** Then many items can have the same time, and there is a pause of 5 seconds between them. So handle all due items in one run, or return `new Date()` while something is still due:

```typescript
async () => {
    const next = await reminders.findOne({ sentAt: null }, { sort: { at: 1 } });
    if (!next) return '1h';
    return next.at > new Date() ? next.at : new Date();
}
```

**To run a task only once**, at a fixed date, return a date far in the future afterwards:

```typescript
() => (new Date() < launch ? launch : new Date('2100-01-01'))
```

## scheduleCronTaskImmediately(taskId) => Promise

Runs a task as soon as possible, on any instance that has registered it. Use it, for example, when an API call or another task needs the work to be done soon.

```typescript
import { scheduleCronTaskImmediately } from 'mongodash';
await scheduleCronTaskImmediately('my-task-id');
```

The promise is resolved when the order is stored, not when the task is done. It is rejected when the database has no task with this id. The task does not have to be registered in this process.

## runCronTask(taskId) => Promise

Runs a task in this process and waits until it is done. Use it mainly in [tests](./testing.md#cron-tasks).

```typescript
import { runCronTask } from 'mongodash';
await runCronTask('my-task-id');
```

The promise is rejected when:

-   The task throws. This error goes only to the promise, not to `onError`.
-   Your `cronTaskCaller` rejects, for example because of a time limit. The task can still be running then.
-   The task is not registered in this process.
-   Another instance is running the task, or another worker of this instance. When a process has died during the task, this lasts until the lock expires, 5 minutes at most.
-   [`stopCronTasks()`](#stopcrontasks-promise) is called before the task has started.

When all workers of this instance are busy, the call waits for a free one. By default there is only one worker. So a second call during a run is **not** rejected: it waits, and then the task runs once more. Do not use the function as a guard against a double click.

## Do not use the runCronTask method inside a cron task

Use [`scheduleCronTaskImmediately`](#schedulecrontaskimmediately-taskid-promise) instead. It does not wait for the other task.

The called task needs a free worker, and by default there is only one: the one that runs the calling task. So every such call is rejected with an error, also when the calling task does not wait for it, and also in `cronTaskCaller` and in the function that computes the interval of a task. Code that is still running after the task has ended may call `runCronTask`.

## stopCronTasks() => Promise

After this call, no task starts on its own on this instance. The promise resolves when the running tasks have finished and their results are stored, so you can then close the database connection. It never rejects: errors of the running tasks go to `onError` as usual.

```typescript
import { stopCronTasks } from 'mongodash';
await stopCronTasks();
```

It waits for running tasks however long they take. When the database does not answer, the write of a result can take about a minute more. When nothing runs, the call waits for 2 seconds at most.

A call before the first `cronTask()` prevents that any task starts. It also works while `init()` is still running, but not before `init()`.

Inside a cron task and in `cronTaskCaller` the promise resolves at once, because the task would wait for itself.

## startCronTasks() => void

Lets the registered tasks run on their own on this instance. You need it only after `stopCronTasks()` or with `runCronTasks: false`. After `stopCronTasks()`, new tasks start only when the running ones have finished.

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

    // How many cron tasks this instance runs at the same time, 1 by default.
    // See "Parallel execution within one instance" below.
    cronTaskConcurrency: 5,

    // Run only some of the registered tasks on this instance.
    // runCronTask() ignores this filter.
    cronTaskFilter: ({ taskId }) => taskId !== 'nightly-report',

    // Wraps every run, for example to set a correlation id.
    // It must call the task and return its promise.
    cronTaskCaller: (task) => task(),

    // The time zone of all CRON expressions, also of the ones for reactive tasks.
    // For more options, see https://www.npmjs.com/package/cron-parser
    cronExpressionParserOptions: {
        tz: 'Europe/Athens',
    },
});
```

An example of a caller is in [Task caller](./initialization.md#task-caller).

## Manual task run

You can also start a task without your app: set `runImmediately` to `true` in its document in the collection `cronTasks`. An instance that has registered the task then runs it.

```typescript
// In cronTasks collection
{
    _id: "my-task-id",
    runImmediately: true
}
```

## Performance & Scalability

### Distributed Locking

An instance locks a task in MongoDB for 5 minutes before it runs it, and renews the lock every minute while the task runs. So a task can run much longer than 5 minutes. One wrong clock cannot break the lock, see [Clocks](./with-lock.md#clocks).

### Parallel execution within one instance

By default, an instance runs one cron task at a time, so one long task holds up the others. To run several different tasks at the same time, set [`cronTaskConcurrency`](#initialization-options-optional).

One task still does **not** run twice at the same time, on one instance or on several. There are two exceptions, when the task can start again although a run still works:

- An instance cannot renew the lock for 5 minutes, for example because it lost the database.
- A [caller with a time limit](./initialization.md#task-caller) gives up a run that still works.

## Monitoring

Cron tasks have no Prometheus metrics. Use the events that [`onInfo`](./error-handling.md#oninfo) gets, as in the example there. The errors of failed tasks go to [`onError`](./error-handling.md#onerror) too.

| Code constant | When it fires | Payload |
| :--- | :--- | :--- |
| `CODE_CRON_TASK_STARTED` | A task starts. | `{ taskId, code }` |
| `CODE_CRON_TASK_FINISHED` | A task has finished without an error. | `{ taskId, code, duration }` |
| `CODE_CRON_TASK_FAILED` | A task has failed. The same error also goes to `onError`, or to the caller of `runCronTask()`. | `{ taskId, code, reason, duration }` |
| `CODE_CRON_TASK_SCHEDULED` | The next run of a task was planned. | `{ taskId, code, nextRunDate }` |
| `CODE_CRON_TASK_LOCK_LOST` | The lock of a running task was lost, for example after a long database outage. Another instance may run the task at the same time. The result of this run is not stored. | `{ taskId, code }` |

## Task Management

### getCronTasksList(query?) => Promise<CronPagedResult\<CronTaskRecord\>>

Lists the tasks that are registered **in this process**. In a process without them, such as a separate admin app, the list is empty. Register the same tasks there, and set [`runCronTasks: false`](#initialization-options-optional) if they should not run there.

```typescript
import { getCronTasksList } from 'mongodash';

const page = await getCronTasksList({
    filter: 'daily', // a regular expression for the task id, ignores upper and lower case
    limit: 20,
    skip: 0,
    sort: { field: 'nextRunAt', direction: 1 },
});

for (const task of page.items) {
    console.log(task._id, task.status, task.lastRun?.error);
}
```

- **`filter`** is a regular expression. Escape the text first if it comes from a user. The [dashboard](./dashboard.md) does this, so its search is plain text.
- **`sort`** accepts `_id`, `nextRunAt`, `lastRun` (the start of the last run), `lockedTill` and `runImmediately`. Tasks with equal values are sorted by `_id`.
- **`status`** of a returned task is `'idle'`, `'running'`, `'scheduled'` (a manual run waits for its start) or `'failed'` (the last run has failed). You cannot filter by it: filter the returned items.
- **`lastRuns`** has the last runs, at most 5, the newest one first. `lastRun` is the first of them. A run without `finishedAt` is running now, or it never finished because its process ended.

### getRegisteredCronTaskIds() => string[]

Returns the ids of the tasks that are registered in this process.

## Testing

See [Testing: Cron tasks](./testing.md#cron-tasks).
