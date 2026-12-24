# Changing a Task

You deploy a new version of your app, and a task has a new `filter`, a new `watchProjection` or a new `handler`. This page says what happens with the existing documents and tasks. The option `evolution` controls it:

```typescript
import { reactiveTask } from 'mongodash';

await reactiveTask({
    task: 'process-order',
    collection: 'orders',
    filter: { status: 'paid', amount: { $gt: 100 } },
    handler: async (context) => { /* ... */ },

    evolution: {
        // Look for documents after a change of the filter or the watchProjection. Default: true
        reconcileOnTriggerChange: true,

        // Raise it to run existing tasks again with a new handler. Default: 1
        handlerVersion: 2,
        // Which tasks run again then: 'none' (default), 'reprocess_failed' or 'reprocess_all'
        onHandlerVersionChange: 'reprocess_failed',
    },
});
```

> [!WARNING]
> A `filter` must change only when you change the code. A date that is calculated at the start, such as `new Date()`, is a new filter after every restart, and waiting tasks can [finish without a run](./guides.md#a-filter-must-stay-the-same).

## A New Filter or watchProjection

When an instance becomes the [leader](./core-concepts.md#the-leader-planner), it compares the `filter` and the `watchProjection` with the ones of the last leader. When they are different, it [scans the collection](./reconciliation.md#when-does-it-run) if this is needed.

| Change | What happens |
| :--- | :--- |
| A wider filter, for example `amount > 100` becomes `amount > 50` | The task runs for **all** documents that only the new filter selects, also for old ones. |
| A narrower filter, for example `amount > 50` becomes `amount > 100` | A document that does not match any more starts no new run. If its task still waits, `getDocument()` ends the run, and the task is skipped. A handler that does not call `getDocument()` [runs to the end](./guides.md#state-based-consistency-vs-event-based). The task records stay, see [Cleanup Policy](./policy-cleanup.md). |
| A new `watchProjection` | The task runs again for every matching document whose watched values are not the same as the stored ones. These are usually all of them. |

With `reconcileOnTriggerChange: false` there is no scan. The new config then counts for each document from its next change on. Tasks that still wait are the exception: they already run with the new config and the new `watchedValues`. Mongodash still [scans](./reconciliation.md#when-does-it-run) when changes were missed, for example because the last leader did not have the task. The task then also runs for old documents that match and have no task record yet.

### Rolling deploys

During a rolling deploy, old and new instances run at the same time. Only the leader plans tasks, so its `filter` and `watchProjection` decide which documents get a task.

-   An instance with another config runs such a task only when the document matches its own `filter` too, and when the watched values are the same for both.
-   Otherwise it leaves the task to an instance with the config of the leader. `onInfo` reports this with the code `CODE_REACTIVE_TASK_YIELDED`.
-   An old instance can lead again, for example after a crash of the first new one. Then old instances can finish tasks without a run, when only the new `filter` selects their documents. These tasks are planned again as soon as a new instance leads. This needs `reconcileOnTriggerChange: true`, the default.

In the database, a task that was left to others has a `nextRunAt` 50 years in the past. `getReactiveTasks()` and the dashboard show the real time.

> [!IMPORTANT]
> This works only when **every** instance has Mongodash 2.12.0 or newer. An older instance finishes such a task without a run. So first deploy the new version of Mongodash, and change a `filter` or a `watchProjection` in a later deploy.

**A task waits for the right instance for about an hour.** When no instance has started such a task for an hour, the others run it. The document does not match there, so `getDocument()` ends the run, and usually **the task is finished without any work**. `onError` reports it once per task and instance. The next change of the document or the next scan plans the task again.

This can happen in two cases:

-   The leader has no workers of its own (`reactiveTaskConcurrency: 0`), and all other instances have another config. If some of your instances have no workers, update the ones with workers first, or finish the deploy within an hour.
-   All workers with the right config are busy with other tasks for more than an hour, or pause the task with `throttleAll()`.

Two deployments must not use one task name with different filters all the time. Give such tasks different names and register both in every process, or give each deployment its own [`globalsCollection`](./configuration.md#advanced-initialization).

## A New Handler

A new handler works for the next runs. To run finished tasks again with it, for example after you have fixed a bug, raise `handlerVersion` (an integer) and choose the tasks with `onHandlerVersionChange`:

-   `'none'` (default): no task runs again.
-   `'reprocess_failed'`: all `failed` tasks run again.
-   `'reprocess_all'`: all finished tasks run again, `failed` and `completed`. The whole handler runs for each of them, so its e-mails and payments happen again too.

Each of them has [all its attempts](./policy-retry.md#retrying-a-failed-task-by-hand) again. With `'reprocess_all'`, a task that is running at that moment runs once more. A lower version than the last one does nothing.

The leader resets the task records when it starts. This takes a few seconds for 100,000 records, and minutes for many millions. Meanwhile, new changes of all tasks can wait, and `startReactiveTasks()` of this instance does not resolve. No change is lost. When the reset is interrupted, for example by a restart, the next leader with this version finishes it.

### The old handler during a deploy

In a rolling deploy, instances with the old handler leave the tasks that have to run again to instances with the new one. `onInfo` reports this with the code `CODE_REACTIVE_TASK_YIELDED`. This has limits:

-   **Instances of 2.12 do not do it.** So do not raise `handlerVersion` in the [deploy from 2.12 to 3.0](../upgrade-3.md#rolling-deploy).
-   All other tasks, for example of a new document, can still run with the old handler. If that matters, first deploy the new handler, and raise `handlerVersion` in the next deploy.
-   When no instance with the new handler starts such a task for an hour, the old ones run it. `onError` reports it once per task and instance.

After a rollback, the old handler runs the tasks that still wait. When you deploy the new version again, they run once more with the new handler.
