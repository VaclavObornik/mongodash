# Upgrading to 3.0

## Filters of reactive tasks

In 3.0 the `filter` of a reactive task is a query, exactly as in `find()`. See [Filters](./reactive-tasks/guides.md#filters). In 2.x the library translated the query to an aggregation expression, which did not always select the same documents.

### What to change in the code

`reactiveTask()` refuses these filters and says how to write them:

| 2.x | 3.0 |
| :--- | :--- |
| `{ $gt: ['$spent', '$budget'] }` | `{ $expr: { $gt: ['$spent', '$budget'] } }` |
| `{ dueAt: { $lte: '$$NOW' } }` | `{ $expr: { $lte: ['$dueAt', '$$NOW'] } }` |
| `{ status: '$expectedStatus' }` | `{ $expr: { $eq: ['$status', '$expectedStatus'] } }` |

### What a query selects differently

-   **Ranges** compare only values of the same type. In 2.x, `{ n: { $lt: 5 } }` also selected a document where `n` is `null` or missing, and `{ n: { $gt: 5 } }` one where `n` is a text, a date or a boolean.
-   **Arrays** match by their elements. `{ roles: 'admin' }` selects `['admin', 'editor']`, and `{ roles: { $ne: 'admin' } }` does not.
-   **Paths through an array**, such as `{ 'items.sku': 'A-1' }`, look into every document of the array.
-   **`$type`** accepts numbers, lists and `'number'`.
-   **Collections with a default [collation](https://www.mongodb.com/docs/manual/reference/collation/)**: 2.x plans nothing for them. In 3.0 their tasks start to work, so the handler runs for every document that already matches. To avoid that, take such a task out before the upgrade.

### Check your data before the upgrade

2.x stores the expression that it uses. Compare it with your filter in `mongosh`:

```javascript
const state = db.getCollection('_mongodash_globals').findOne({ _id: '_mongodash_planner_meta' });
const old = { $expr: state.tasks['sync-order'].triggerConfig.filter };
const filter = { amount: { $lt: 100 } }; // the filter in your code

db.orders.countDocuments({ $and: [filter, { $nor: [old] }] }); // 3.0 starts to select these
db.orders.countDocuments({ $and: [old, { $nor: [filter] }] }); // 3.0 does not select these any more
```

A dot in the name of the task is stored as `%2E`.

When both numbers are 0, nothing changes, and the first start of 3.0 does not scan the collection. When 3.0 selects more documents, it scans the collection once, and the handler runs for them. A filter with `$$NOW` or `$$CLUSTER_TIME` always causes this scan, because a document can start to match without a change.

To keep the old meaning, use the stored expression as the filter: `filter: { $expr: ... }`. In a busy collection, see [Performance](./reactive-tasks/guides.md#performance) first.

### Expressions that fail on a document

In 2.x, an expression that failed on one document stopped all the tasks. In 3.0 only this document is left out, and `onError` reports it. See [Expressions that fail on a document](./reactive-tasks/guides.md#expressions-that-fail-on-a-document).

## Options of reactive tasks

2.12 reports these mistakes through `onError`, with the words "Version 3.0 will refuse it". In 3.0, `reactiveTask()` throws. Fix them before the upgrade:

| Mistake | What 2.12 does |
| :--- | :--- |
| `task` that is not a string | It is used as it is. |
| `collection` without a name | The task never runs. |
| `collection` from another database | The task runs for the collection of the same name in the default database. |
| `handler` that is not a function | Every run fails. |
| `executionHistoryLimit` that is not an integer | The integer part is used, or the default when it is not a number. |
| `cleanupPolicy` that is not an object, unknown `cleanupPolicy.deleteWhen` | The default is used. |
| `evolution.handlerVersion: NaN` | It is ignored. |

Unknown options are still only reported through `onInfo`.

## `getDocument()`

`getDocument()` reads the document with `aggregate()` now, because a `find()` could evaluate the filter on other documents. It takes the same options. `sort`, `skip` and `limit` are ignored. The `collation` applies only to the `projection`, not to the `filter`.

## Rolling deploy

1.  **Upgrade all instances to 2.12.0 or a later 2.x version first.** Its workers leave a task to an instance of 3.0 when only the filter of 3.0 selects the document. An older 2.x worker takes such a task, does not get the document from `getDocument()`, and finishes the task. Nobody handles the document later.
2.  Do you use the cleanup policy `sourceDocumentDeletedOrNoLongerMatching` with `keepFor: 0`? Set `keepFor` to a time longer than the deploy, for example `'1h'`, in the same release. Otherwise a document that only one of the versions selects can be handled again each time the leader changes, also when the document did not change. The same applies later, whenever you deploy a new `filter` with 3.x.
3.  Deploy 3.0. Instances of both versions can run at the same time, and any of them can be the leader. When the leader changes from one version to the other, the new leader scans the collections of the tasks that have a `filter`. 3.0 does that only when 2.x does not select all the documents that 3.0 selects.

You cannot upgrade to 2.12.0 first? Then do one of these:

-   Stop all instances of 2.x before you start 3.0.
-   Keep the old meaning of the filters, as described above. Change them to queries later, when all instances run 3.0.

3.0 keeps its state in its own document, `_mongodash_planner_state`. At its first start it continues from the state of 2.x. In the state of 2.x, it changes only the config of the tasks, so that the workers of 2.x see which version plans them. When 2.x was interrupted in the middle of a scan, 3.0 starts that scan again.

## Rollback

Go back to 2.12.0 or a later 2.x version. It continues from the point where the last leader of 2.x stopped, and plans the changes made since then again. It also scans the collections of the tasks that have a `filter` once. A task that is planned already does not run a second time. When MongoDB does not have the changes any more, 2.x scans all the collections.

An older version than 2.12.0 can stop planning in that case. Stop all instances, delete its state, and start it again. It then scans the collections once:

```javascript
db.getCollection('_mongodash_globals').deleteOne({ _id: '_mongodash_planner_meta' });
```

This document also holds the lock of the leader, which 2.x and 3.x share. That is why no instance may run when you delete it: otherwise two instances can be the leader for a moment.
