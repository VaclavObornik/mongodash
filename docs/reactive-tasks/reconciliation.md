# Reconciliation

Usually the leader learns from the change stream which documents have changed. A reconciliation is the second way: the leader **scans the collection** and plans the tasks for all documents that need a run. So a task also runs for documents that existed before it, and changes that the leader could not see are not lost.

## When does it run?

A normal restart does not scan anything. The leader scans a collection when:

1.  **A task is new.** It runs for all documents that already exist and match its `filter`.
2.  **The `filter`, the `watchProjection` or the `collection` of a task has changed.** A new `watchProjection` or `collection` always starts a scan. A new `filter` starts one when the collection has a document that only the new filter selects. When Mongodash cannot find that out, it scans too: for example when the question takes longer than 2 seconds, when a filter uses `$$NOW`, or when an expression has [failed on a document](./guides.md#expressions-that-fail-on-a-document) before.
3.  **The last leader did not have the task**, for example because an old instance has led again during a rolling deploy.
4.  **Another collection takes the place of the watched one**, with `$out` or with a rename.
5.  **The history is lost.** The leader stores its position in the change stream. When the oplog of MongoDB does not reach back to this position, for example because no instance was running for a long time, `onError` reports it, and all tasks are scanned. This also happens when there is no position, or when it comes from [another cluster](#a-copy-of-the-database).
6.  **An expression fails on many documents at once.** See [Expressions that fail on a document](./guides.md#expressions-that-fail-on-a-document).

With [`reconcileOnTriggerChange: false`](./evolution.md#a-new-filter-or-watchprojection), point 2 does not start a scan. All the other points still do.

## What the scan does

-   It plans a task only when the watched values of the document are not the same as at the last run. So a document that has not changed does not run again.
-   When a document has changed several times, the task runs once, for the last state.
-   It reads the documents that match the `filter` in batches, and loads only their `_id` into your app.
-   Tasks with the same `filter` share one scan. Other scans of the collection come one after another.
-   It deletes nothing. The [regular cleanup](./policy-cleanup.md#when-the-cleanup-runs) deletes old task records.

## When a scan is interrupted

The leader saves its progress after every batch of matching documents. After a restart or a crash, the scan goes on from there. Only when the history gets lost during a scan (point 5), it begins again. So make the oplog large enough for your bulk writes and for the longest pause of your app.

When a scan fails, `onError` reports it, and the leader tries again every few seconds until the scan is complete. The scans of other tasks do not wait for it.

## Large collections

-   **Add an index for the `filter`, with `_id` at the end**, for example `{ status: 1, _id: 1 }` for the filter `{ status: 'paid' }`. The scan reads the documents in the order of `_id`, and with this index it reads only the matching ones. Without `_id` in the index, or for a range such as `{ amount: { $gt: 100 } }`, it does that only when few documents match. Otherwise it reads the whole collection, and this is a load for the database.
-   **The start takes longer.** `startReactiveTasks()` of the leader resolves when the scan has finished, and this instance runs no tasks until then. The other instances run them meanwhile. They do not start a second scan, however long the first one takes.
-   **A rare match without an index can take very long.** When the filter matches only a few documents, there is no progress to save until the first match, so an interrupted scan starts from the beginning. After 5 minutes without a reply, the leader gives up and tries again, with twice the time. An index avoids this.

## A copy of the database

A copy in another cluster, for example made with `mongodump` and `mongorestore`, also has the stored position of the original. In most cases Mongodash notices this, reports it through `onError` and scans everything. It does the same when MongoDB cannot tell in a few seconds where the position comes from. To be sure, remove the position before the first start of your app on the copy. If you have set `globalsCollection`, use its name here:

```javascript
db.getCollection('_mongodash_globals').updateOne(
    { _id: '_mongodash_planner_state' },
    { $unset: { streamState: '' } },
);
```

Then all documents are scanned. The task records are copied too, so documents that have not changed do not run again. But tasks that were waiting in the original run in the copy too, so a test copy can send real e-mails. Before you start it, give the app test accounts for all other services.

The start of the tasks can take about 30 seconds longer, because the lock of the original leader was copied and must expire first.
