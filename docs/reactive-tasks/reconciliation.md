---
description: When Mongodash reads a whole collection to find documents that need a run, what that costs, and how to prepare a large collection for it.
---

# Collection scans

The leader usually learns from the change stream of MongoDB which documents have changed. A scan is the second way: the leader reads a whole collection and plans the task for every document that needs a run. This is how a new task reaches the documents that already exist, and why no change is lost after a long outage.

Documents that have been handled do not run again because of a scan. The leader compares the watched fields of each document with the copy in its [task record](./core-concepts.md#the-task-record) and leaves the document alone if they are the same. In the events and metrics, a scan is called a reconciliation.

## What starts a scan

A normal restart scans nothing, because the leader continues from its stored position in the change stream. The leader scans when that is not enough:

| Reason | What it scans |
| :--- | :--- |
| A task is new, or it is back after a leader that did not have it | The collection of the task |
| The `watchProjection` or the `collection` of a task has changed | The collection of the task |
| The `filter` has changed and selects a document that the old one did not | The collection of the task |
| `$out` or a rename has replaced the watched collection with another one | This collection |
| MongoDB no longer has the changes since the stored position | The collections of all tasks |
| There is no stored position, or it is from [another cluster](#a-copy-of-the-database) | The collections of all tasks |
| An expression of a task [fails on many documents](./filters.md#expressions-that-fail) at the same time | The collection of the task |

After a new `filter`, the leader first asks MongoDB whether any document matches only the new one. If there is no answer within 2 seconds, or within 10 seconds for all tasks together, it scans to be safe. It also does so if one of the filters contains `$$NOW`, or if an expression of the task has failed on a document before.

`reconcileOnTriggerChange: false` turns off only the scans after a new `filter`, `watchProjection` or `collection`. [Change a deployed task](./evolution.md#turn-the-scan-off) explains when that is useful.

## What happens during a scan

The leader opens the change stream first, so it also sees the changes that are made during the scan. Then it reads the matching documents in the order of `_id`, 1000 at a time, and loads only their ids into your app. The comparison itself runs inside MongoDB. Tasks with the same filter share one scan, and different scans run one after another. Nothing is deleted.

A scan only plans. The runs come afterwards, with the usual [concurrency](../reference/init-options.md#reactivetaskconcurrency) of 5 per instance. If a document has changed several times since its last run, the task runs once, for the current state.

> [!WARNING]
> The first deploy of a task on a collection with a million matching documents leads to a million runs. If the old documents do not need the work, put a fixed date into the [filter](./filters.md).

`onInfo` gets `CODE_REACTIVE_TASK_PLANNER_RECONCILIATION_STARTED` at each start of a leader, even if there is nothing to scan, and `CODE_REACTIVE_TASK_PLANNER_RECONCILIATION_FINISHED` when no scan is missing any more.

## When a scan is interrupted

The leader stores its place after every batch, so the next leader continues there after a restart or a crash. If a scan fails, `onError` reports it, and the leader tries again about every 10 seconds until it succeeds. Scans of other tasks do not wait for it.

A scan starts from the beginning if the changes made in the meantime are lost. MongoDB keeps them in the oplog, which has a limited size and drops the oldest entries first. Make the oplog large enough for the longest pause of your app and for your bulk writes. `rs.printReplicationInfo()` in `mongosh` shows how many hours it covers now.

If the pause was too long, `onError` gets `Critical error: Oplog history lost (ChangeStreamHistoryLost).` with more details, and the scans of all collections begin. The tasks then run for the current state of each document that has changed. Documents that were created and deleted during the pause are not noticed.

## Large collections

Add an index for the `filter` of the task with `_id` at the end. For the filter `{ status: 'paid' }`, this is `{ status: 1, _id: 1 }`. The scan reads in the order of `_id`, and with this index it touches only the documents that match.

Without `_id` in the index, or with a range such as `{ amount: { $gt: 100 } }`, MongoDB can use the index only if few documents match. Otherwise it reads the whole collection, which is a load on the database but does not block your app.

The start also takes longer. On the leader, `startReactiveTasks()` resolves when the scan has ended, and this instance runs no tasks until then. Other instances run tasks in the meantime, and they do not start a second scan. With a single instance, all reactive tasks wait for the scan. If the health check of your app waits for `startReactiveTasks()`, give it enough time when you deploy a new task on a large collection.

A filter that matches very few documents needs an index most of all. Without one, the first reply from MongoDB comes only after 1000 matches or at the end of the collection. No place is stored until then, so an interrupted scan starts again from the beginning. If MongoDB sends no reply for 5 minutes, the leader gives up and tries again with twice the time.

The [`socketTimeoutMS`](../initialization.md#when-mongodb-does-not-answer) of your client must be longer than the slowest reply of a scan.

## A copy of the database

A copy in another cluster, for example made with `mongodump` and `mongorestore`, also contains the stored position of the original. In most cases Mongodash notices this, reports it to `onError` and scans everything. It does the same if MongoDB cannot tell within a few seconds where the position comes from. To be sure, remove the position before your app starts on the copy for the first time. If you have set `globalsCollection`, use its name here:

```javascript
db.getCollection('_mongodash_globals').updateOne(
    { _id: '_mongodash_planner_state' },
    { $unset: { streamState: '' } },
);
```

After that, all documents are scanned. The task records are part of the copy, so documents that have not changed do not run again.

> [!WARNING]
> Tasks that were waiting in the original database also run in the copy, and so do cron tasks. A test system can send real e-mails this way. Give it test accounts for all other services before you start it.

The first leader on the copy can need up to 30 seconds longer, because the lock of the original leader was copied and must expire first.
