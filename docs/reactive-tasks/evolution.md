---
description: Which documents run again after you deploy a task with a new filter, watchProjection, handler, name or collection, and how to control it.
---

# Change a deployed task

Mongodash stores in the database how each task was configured and which documents it has handled. After a deploy it compares the two versions and runs only what the change makes necessary. This page says what that is, so that a small change does not send an e-mail to every customer.

| You change | What runs because of the deploy |
| :--- | :--- |
| `filter` | Documents that only the new filter selects, including old ones |
| `watchProjection` | Nearly every document that matches the filter |
| `handler` | Nothing, unless `handlerVersion` and `onHandlerVersionChange` ask for it |
| `task`, the name | Every document that matches, because this is a new task |
| `collection` | Every matching document of the new collection |
| Another option, such as `debounce` or `retryPolicy` | Nothing |

The new value of any option applies from the next change or run on. A longer `retryPolicy`, for example, does not bring back tasks that are already `failed`; [retry them by hand](./management.md).

## A new filter or watchProjection

Each new leader compares the `filter` and the `watchProjection` with those of the last leader. If they differ, it looks for documents that need a run, and it [scans the collection](./reconciliation.md) if that is necessary.

With a wider filter, the task runs for the documents that only the new filter selects, however old they are. When `amount > 100` becomes `amount > 50`, these are all orders in between, back to the first one. Add a condition with a fixed date if you want new documents only.

A narrower filter starts nothing. If a task still waits for a document that does not match any more, `getDocument()` ends its run as skipped. A handler that does not call `getDocument()` runs to the end. The task records stay in the database until the [cleanup policy](./policy-cleanup.md) allows their deletion.

A new `watchProjection` changes the values that Mongodash compares. The task runs again for every matching document whose watched values now differ from the stored ones. After you add or remove a field, that is every document that has this field. For a field inside an object, such as `'address.city'`, it can be every matching document.

Even a new order of the same fields has an effect. Nothing runs at the deploy, but a document then runs once more at its next change, although no watched field has changed.

> [!WARNING]
> A filter with a calculated value, such as `new Date()`, is a new filter after every restart. Waiting tasks can then [end as skipped](./filters.md#a-filter-must-stay-the-same).

### Turn the scan off

Set `reconcileOnTriggerChange: false` if old documents do not need another run. Here the CRM gets the phone number of a user only at the next change to that user:

```typescript
import { reactiveTask } from 'mongodash';

await reactiveTask({
    task: 'sync-user-to-crm',
    collection: 'users',
    watchProjection: { name: 1, email: 1, phone: 1 }, // phone is new
    evolution: { reconcileOnTriggerChange: false },
    handler: async ({ getDocument }) => {
        const { _id, name, email, phone } = await getDocument();
        await crm.saveContact(_id, { name, email, phone }, { timeout: 10_000 });
    },
});
```

The new configuration then applies to each document from its next change on, and to tasks that are already waiting.

This option saves work, but it does not protect old documents. A new task still runs for all existing documents, whatever the option says. Mongodash also scans if it has missed changes, for example because the last leader did not know the task. The next new `filter` or `watchProjection` that you deploy without the option scans the whole collection. If a task must never run for old documents, put a fixed date into its filter.

## A new handler

A new handler is used from the next run on. Documents that were handled before stay as they are. If they have to run again, for example after you have fixed a bug, raise `handlerVersion` and choose the tasks with `onHandlerVersionChange`:

```typescript
import { reactiveTask } from 'mongodash';

await reactiveTask({
    task: 'create-thumbnail',
    collection: 'photos',
    watchProjection: { file: 1 },
    evolution: { handlerVersion: 2, onHandlerVersionChange: 'reprocess_failed' },
    handler: async ({ getDocument }) => {
        const photo = await getDocument();
        await storage.createThumbnail(photo.file, `thumbnails/${photo._id}`, { timeout: 10_000 });
    },
});
```

| `onHandlerVersionChange` | What runs again |
| :--- | :--- |
| `'none'`, the default | Nothing |
| `'reprocess_failed'` | Every task that is `failed` |
| `'reprocess_all'` | Every finished task, `failed` and `completed` |

**With `'reprocess_all'`, the whole handler runs again for every document**, and so do its e-mails and payments. A task that is running at that moment runs once more after it has ended. With both policies, the tasks that run again have all their attempts, and a task that waits for its next attempt keeps waiting.

`handlerVersion` is a whole number, 1 by default. Only a number higher than all earlier ones starts a reset, so a restart or a second deploy of the same version does not. Choose the policy in the same deploy in which you raise the number, because Mongodash looks at it only then.

The leader resets the task records at its start, before it plans anything else. This takes a few seconds for 100,000 records and minutes for many millions. New changes for all tasks wait in the meantime, and `startReactiveTasks()` does not resolve on this instance. No change is lost. After an interruption, such as a restart, the next leader with this version finishes the reset.

To run a few failed tasks again without a deploy, use the dashboard or [`retryReactiveTasks()`](./management.md).

## A new name or collection

The name is the identity of a task. A task with a new name has no history, so it runs for every existing document that matches its filter. Keep the old name if you do not want that, or give the new task a filter with a fixed date.

If you keep the name and change the `collection`, the matching documents of the new collection run. `reconcileOnTriggerChange: false` prevents that.

In both cases, and when you remove a task from your code, its old records stay in the database. Tasks that were still waiting there never run, and the cleanup ignores them. Delete them in `mongosh` when the last instance with the old code has stopped:

```javascript
db.getCollection('orders_tasks').deleteMany({ task: 'old-task' });
```

## Rolling deploys

During a rolling deploy, old and new instances run side by side. You do not have to prepare anything for this, except in the deploy that [upgrades from 2.x](../upgrade-3.md#rolling-deploy): do not change a `filter`, a `watchProjection` or a `handlerVersion` there.

The leader decides which documents get a task. While an old instance leads, a new task does not start and a new filter finds no additional documents. If this lasts longer than 15 minutes, the new instances report to `onError` that nobody plans the new task. The first new instance that becomes the leader plans everything that was missed.

An old instance can lead once more, for example after a crash of the first new one. Its workers may then skip tasks that only the new filter selects. The next new leader plans them again, unless you have set `reconcileOnTriggerChange: false`.

The workers check whether a task is meant for them. If their `filter` or `watchProjection` differs from that of the leader, they run a task only if the document matches their own filter too and the watched values are the same. Otherwise they leave the task to an instance with the configuration of the leader. In the same way, instances with the old handler leave the tasks that were reset for a new `handlerVersion`.

`onInfo` reports a task that was left to others with the code `CODE_REACTIVE_TASK_YIELDED`. In the database, such a task has a `nextRunAt` 50 years in the past; `getReactiveTasks()` and the dashboard show the real time.

Other tasks, such as one for a new order, can run with the old handler until the last old instance has stopped. If that would do harm, deploy the new handler first and raise `handlerVersion` in the next deploy.

### Finish within an hour

A task does not wait for the right instance without end. If no instance with the right configuration has started such a task for an hour, the others take it, and `onError` reports this once for each task and instance. After a new `filter` or `watchProjection`, the document does not match there, so `getDocument()` ends the run. The work is then not done until the next change to the document or the next scan. After a new `handlerVersion`, the old handler does the work.

This can happen if the deploy stops halfway, or if the new workers are busy for more than an hour or pause the task with `throttleAll()`. It can also happen if some of your instances have no workers (`reactiveTaskConcurrency: 0`). One of them can lead with the new configuration while all workers still have the old one, so update the instances with workers first.

Two deployments must therefore not permanently use one task name with different filters. Give the tasks different names and register both in every process, or [separate the two apps](../production.md#several-apps-on-one-database).

### Roll back

After a rollback, the instances with the old handler run the reset tasks that are still waiting. When you deploy the new version again, these tasks run once more with the new handler. Those that the new handler had finished before the rollback do not.
