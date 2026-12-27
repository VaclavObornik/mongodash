---
description: Run a function at fixed times or after a pause, on one instance of your app at a time, with the schedule stored in MongoDB.
---

# Cron tasks

A cron task is a function that runs at fixed times or after a pause. Every instance of your app registers it, and for each planned time one of them runs it. The schedule and the lock are stored in MongoDB, in the collection `cronTasks`.

```typescript
import { cronTask, getCollection, init } from 'mongodash';

const DAY = 24 * 60 * 60 * 1000;

await init({
    uri: 'mongodb://localhost:27017/shop',
    cronExpressionParserOptions: { tz: 'Europe/Prague' },
});

await cronTask('delete-old-carts', 'CRON 0 3 * * *', async () => {
    await getCollection('carts').deleteMany({ updatedAt: { $lt: new Date(Date.now() - 30 * DAY) } });
});
```

This task runs every night at 3:00 Prague time. There is nothing to start: from the first `cronTask()` call on, the instance runs the tasks that are due.

The first argument is the id of the task. It is the key in the database, so do not change it later, because a new id is a new task. All apps in one database share the collection `cronTasks`. If two apps use the same id, each planned run happens in only one of them.

Await `cronTask()`. It rejects if the id is already used in this process, if the interval is not valid or if the third argument is not a function.

## Intervals

<Diagram name="cron">

![With the interval 5m, a run of two minutes starts every seven minutes. With a cron expression, it starts every five minutes. The number says which instance runs it.](./diagrams/cron.svg)

</Diagram>

An interval counts from the end of the last run. A task with the interval `'5m'` that works for 2 minutes starts every 7 minutes. For fixed times, use a cron expression. The numbers in the picture say which instance did the work; it can be a different one each time.

| Interval | Example | Notes |
| :--- | :--- | :--- |
| Cron expression | `'CRON */5 * * * *'` | The prefix `CRON ` is required. 5 fields, or 6 with seconds first |
| Duration | `'30s'`, `'5m 20s'`, `'1.5h'`, `'7d'` | `m` is minutes, `mo` is months of 30.4 days |
| Number | `5 * 60 * 1000` | Milliseconds |
| Function | `() => '5m'` | Returns one of the above or a `Date`, and can be async |

A cron expression uses the time zone of the process, which is UTC in most containers. Set `cronExpressionParserOptions: { tz: 'Europe/Prague' }` in `init()` to choose one. The names `CRON @daily` and `CRON @hourly` also work. The letter `H`, as in `'CRON H 3 * * *'`, is a fixed value that differs from task to task, so many tasks do not all start in the same minute.

When the clocks go back in autumn, a task with one fixed time in the repeated hour, such as `CRON 30 2 * * *`, runs once. With several times in that hour, some runs can be repeated; use UTC if that matters.

A new task runs for the first time after one interval, not at the registration. The time of the next run is stored in the database, so a restart does not change it. This also means that a new interval applies only after the run that is already planned. To apply it now, call `scheduleCronTaskImmediately()`.

If no instance was running when a task was due, it runs once after the start, however many runs were missed.

## Calculate the next run

The interval can be a function. It is called at the registration and after every run, and it returns one of the values above or a `Date`. Here an admin can change the interval in the database:

```typescript
import { cronTask, getCollection } from 'mongodash';

const readInterval = async () => {
    const settings = await getCollection('settings').findOne({ key: 'import-stock' });
    return settings?.interval ?? '1h';
};

await cronTask('import-stock', readInterval, async () => importStock());
```

The function is not called between two runs, so a new interval counts after the run that is already planned. Call `scheduleCronTaskImmediately('import-stock')` to apply it now.

For a time that is stored in each document, such as the date of a reminder, use a reactive task that [waits until then](./reactive-tasks/flow-control.md). Each document then has its own run with retries, and one that fails does not hold up the others.

If the function returns a `Date`, it should be a later one after each run:

| The function | What happens |
| :--- | :--- |
| returns a date in the future | The task runs at that time |
| returns a new date that has passed, such as `new Date()` | The task runs again immediately, even after an error |
| returns the same past date after a success | The task runs again after 5 seconds, and `onError` gets a report, at most once an hour |
| returns the same past date after an error | The task runs again after 5 seconds, then after longer pauses of up to 5 minutes |
| throws or returns a wrong value after a run | The task does not run. `onError` gets the error, and the function is called again after the same pauses |
| throws or returns a wrong value at the registration | `cronTask()` rejects |

Give the function a time limit if it asks another service, because the task runs on no instance until it has answered.

To run a task only once at a fixed time, return a date far in the future afterwards: `() => (new Date() < launch ? launch : new Date('2100-01-01'))`.

## When a run fails

A cron task that throws is not retried. The error goes to [`onError`](./error-handling.md), and the task runs next at its planned time. For a task that runs every five minutes this is what you want. For a nightly job it means a day without a result. In that case, repeat the critical part yourself, or let the cron task only insert a document and do the work in a [reactive task](./reactive-tasks/index.md), which has retries. The [recipes](./recipes.md#clean-up-every-night) show such a pair.

If a run goes through many items, catch the error of each item, or one that always fails holds up all the items after it. If the process dies during a run, the run is repeated from the start on any instance when the lock has expired, 5 minutes later at most. The function must therefore be safe to run again.

| Situation | What happens |
| :--- | :--- |
| The task throws | `onError` gets the error. The next run starts at the planned time |
| The process dies during a run | The run is repeated within about 5 minutes |
| The process dies during `runCronTask()` | The run is not repeated |
| The database is away at the end of a run | The result is stored later, for up to about 4 minutes. After that, the run is repeated |

A run that you request with `scheduleCronTaskImmediately()` is repeated after a crash like a planned one, so use it for work that must not be lost.

## Long and parallel runs

A run may take as long as it needs, because the instance renews the lock of the task every minute. Mongodash sets no limit, so a task that waits for a dead service never ends. It then runs on no other instance either, and nothing reports it. By default an instance runs one cron task at a time, so such a task also blocks all the others on this instance. Give calls to other services [a time limit](./reactive-tasks/handlers.md#set-time-limits), and set `cronTaskConcurrency` in `init()` if long tasks hold up short ones.

`cronTaskConcurrency` lets different tasks run side by side. One task still never runs twice at the same time, on one instance or on several, with three exceptions. The instance could not renew the lock for 5 minutes, for example because it lost the connection to the database. Your own [task caller](./reference/init-options.md#wrap-every-run) gave up a run that is still working. Or MongoDB lost the lock in a failover, because the [write concern](./initialization.md#write-concern) is `w: 1`.

## Control the runs

```typescript
import { runCronTask, scheduleCronTaskImmediately, startCronTasks, stopCronTasks } from 'mongodash';

await scheduleCronTaskImmediately('delete-old-carts');
await runCronTask('delete-old-carts');
await stopCronTasks();
startCronTasks();
```

`scheduleCronTaskImmediately()` requests a run as soon as possible, on any instance that has registered the task. The promise resolves when the request is stored, and other instances see it within about 5 seconds. A call while the task is running leads to one more run. It rejects if the database has no task with this id. Without your app, you can do the same by setting `runImmediately: true` in the document of the task.

`runCronTask()` runs the task in this process and waits for its end, which is useful in [tests](./testing.md) and scripts. It rejects if the task throws, and then `onError` gets nothing. It also rejects if another instance is running the task at the moment. It is not a guard against double clicks: with the default `cronTaskConcurrency`, a second call on the same instance waits and then runs the task again.

> [!WARNING]
> Do not call `runCronTask()` inside a cron task. It would wait for a worker that the calling task occupies, so it always rejects there. Call `scheduleCronTaskImmediately()`, which does not wait.

`stopCronTasks()` lets no more tasks start on this instance and resolves when the running ones have finished and their results are stored. Call it [before the process ends](./production.md#stop-before-the-process-ends). It never rejects. Inside a cron task it resolves immediately, because the task would wait for itself. In 2.x this function returned nothing.

`startCronTasks()` lets the registered tasks run again. You need it only after `stopCronTasks()` or with `runCronTasks: false`.

## Choose where tasks run

These options of [`init()`](./reference/init-options.md) decide what an instance does:

| Option | Default | Meaning |
| :--- | :--- | :--- |
| `runCronTasks` | `true` | With `false`, tasks do not start on their own here. `runCronTask()` still works |
| `cronTaskConcurrency` | `1` | How many different cron tasks run at the same time on this instance |
| `cronTaskFilter` | all tasks | `({ taskId }) => boolean`, leaves tasks to other instances |
| `cronExpressionParserOptions` | the time zone of the process | `{ tz: 'Europe/Prague' }` sets the time zone of all cron expressions |

`cronTask()` can also be called before `init()`, for example when tasks register themselves in their modules. Its promise waits for `init()`, so do not await it before you call `init()`.

## List cron tasks

`getCronTasksList()` returns the tasks that are registered in this process, with their next run and their last five runs. The [dashboard](./dashboard.md) shows the same in a browser.

```typescript
import { getCronTasksList } from 'mongodash';

const { items, total } = await getCronTasksList({ filter: 'carts', limit: 20 });

for (const task of items) {
    console.log(task._id, task.status, task.nextRunAt, task.lastRun?.error);
}
```

`filter` is a regular expression for the id. [Escape a string](./reactive-tasks/management.md#select-tasks) that comes from a user. There is no filter for the status, so look at the returned `items`: `status` is `idle`, `running`, `scheduled` (a run was requested by hand) or `failed` (the last run threw). After a crash, a task can look `running` for up to 5 minutes. The [API reference](./reference/api.md#getcrontaskslist) has all options.

Nothing deletes a task from the database. After you have removed one from your code, delete its document from `cronTasks` yourself.

Cron tasks have no Prometheus metrics. To count runs and errors, use the [events](./reference/events.md) that `onInfo` gets, such as `CODE_CRON_TASK_FAILED`.
