---
description: A checklist for the first deploy, how to start and stop the tasks, and how several apps or process types share one database.
---

# Go to production

This page collects what to check before the first deploy, and how an app with background tasks starts and stops cleanly.

## Checklist

Tasks:

1. A second run of a handler does no harm. [Make a second run harmless](./reactive-tasks/handlers.md#make-a-second-run-harmless)
2. You know that a new reactive task also runs for the documents that already exist, or its `filter` has a fixed date. [Choose documents and changes](./reactive-tasks/filters.md)
3. No `filter` contains a value that is calculated at the start, such as `new Date()`. [A filter must stay the same](./reactive-tasks/filters.md#a-filter-must-stay-the-same)
4. Every call to another service has a time limit. [Set time limits](./reactive-tasks/handlers.md#set-time-limits)
5. Retries last long enough for an outage of the services that you call. The default is about 2.5 minutes. [Retry failed runs](./reactive-tasks/policy-retry.md)
6. Tasks on large documents have a `watchProjection`. [The task record](./reactive-tasks/core-concepts.md#the-task-record)

App:

7. Every process that starts reactive tasks registers the same tasks. [Several apps on one database](#several-apps-on-one-database)
8. The app stops its tasks when it gets `SIGTERM`. [Stop before the process ends](#stop-before-the-process-ends)
9. The dashboard is behind your login. [Protect it](./dashboard.md#protect-it)
10. None of your collections is named `locks` or `cronTasks`. [What Mongodash creates](./initialization.md#what-mongodash-creates)

Operations:

11. `onError` sends errors to the place where you look for them. [Errors and events](./error-handling.md)
12. Metrics are on and have alerts, at least for failed tasks and for a missing leader. [Metrics and alerts](./reactive-tasks/monitoring.md)

## Start the tasks

Call `init()` once, register all tasks, and then start the reactive ones:

```typescript
import express from 'express';
import { cronTask, init, reactiveTask, serveDashboard, startReactiveTasks } from 'mongodash';

await init({
    uri: 'mongodb://localhost:27017/shop',
    onError: (error) => logger.error(error),
});

await reactiveTask({
    task: 'sync-user-to-crm',
    collection: 'users',
    watchProjection: { name: 1, email: 1 },
    handler: async ({ getDocument }) => crm.saveContact(await getDocument(), { timeout: 10_000 }),
});
await cronTask('delete-old-carts', 'CRON 0 3 * * *', async () => deleteOldCarts());

const app = express();
app.use('/admin/tasks', requireAdmin, async (req, res, next) => {
    if (!(await serveDashboard(req, res))) next();
});
const server = app.listen(3000);

// Last, because the first start can take long
await startReactiveTasks();
```

Reactive tasks start only with `startReactiveTasks()`, and a registration after it throws. Cron tasks start on their own with the first `cronTask()`.

On the instance that becomes the leader, `startReactiveTasks()` resolves only after the first [collection scan](./reactive-tasks/reconciliation.md). For a new task on a large collection that can take minutes, and the workers of this instance begin after it. So open your HTTP server before, as in the example, or a health check with a short limit stops the process in the middle of the scan.

If the start fails, for example because the database is down, call `startReactiveTasks()` again. A second call while the tasks run does nothing.

## Stop before the process ends

`stopReactiveTasks()` and `stopCronTasks()` let no new run start and wait until the running handlers have finished and their results are stored. Without them, the runs in progress are cut off and repeated by another instance after their locks have expired.

```typescript
import { getMongoClient, stopCronTasks, stopReactiveTasks } from 'mongodash';

async function shutdown() {
    // The orchestrator kills the process sooner or later, so set a limit below its own
    setTimeout(() => process.exit(1), 25_000).unref();

    await new Promise((resolve) => server.close(resolve));
    await Promise.all([stopReactiveTasks(), stopCronTasks()]);
    await getMongoClient().close();
    process.exit(0);
}

process.once('SIGTERM', shutdown);
process.once('SIGINT', shutdown);
```

Register these handlers before `startReactiveTasks()`, so that they also work during a long first start. Keep the order inside `shutdown()`. Running requests and handlers still need the database, so the connection closes last. Mongodash never closes it for you.

Both functions wait for handlers without a time limit, and for everything else at most 2 seconds. Kubernetes sends `SIGKILL` 30 seconds after `SIGTERM` by default, so raise `terminationGracePeriodSeconds` and the limit in `shutdown()` if your handlers need longer. `server.close()` also waits for open WebSockets and event streams; end those yourself.

A clean stop also gives up the lead: another instance takes it at its next check, within about 10 seconds.

Do not call these functions inside a handler and then close the connection. A handler cannot wait for its own end, so there they only begin the stop and resolve immediately.

## Several apps on one database

The leader plans only the tasks that it has registered itself. If an API process and a worker process register different tasks and share one `globalsCollection`, the tasks of the process that does not lead are not planned. After 15 minutes `onError` gets `Nobody plans these reactive tasks: ...`.

If one app has several process types, register all tasks in every process that calls `startReactiveTasks()`, and choose with a filter where they run:

```typescript
import { init } from 'mongodash';

const isWorker = process.env.ROLE === 'worker';

await init({
    uri: 'mongodb://localhost:27017/shop',
    runCronTasks: isWorker,
    // The API processes run only this one. All others are left to the workers.
    reactiveTaskFilter: ({ task }) => isWorker || task === 'sync-user-to-crm',
});
```

With `reactiveTaskConcurrency: 0` a process runs no reactive tasks at all but can still lead. If the leader has no workers, tasks start up to about 10 seconds later, because the other instances have to find them.

A process that has nothing to do with tasks calls neither `startReactiveTasks()` nor `cronTask()`.

Different apps each need their own `globalsCollection`, for example `globalsCollection: '_mongodash_billing'`. Then each app has its own leader. If two apps watch the same collection, the names of their tasks must differ, because both store their records in the same `<collection>_tasks`. Ids of cron tasks and keys of locks are shared by all apps in the database.

## Clocks and write concern

Keep the clocks of your servers synchronised. One wrong clock [does not break a lock](./with-lock.md#clocks), but it can move the time of the next run.

Use the write concern `w: majority`, the default of most replica sets. With `w: 1`, a failover of MongoDB can lose a lock or the result of a run, so a run can happen twice. [Write concern](./initialization.md#write-concern) has the details.
