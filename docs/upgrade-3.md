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

When both numbers are 0, nothing changes, and the first start of 3.0 does not scan the collection. When 3.0 selects more documents, it scans the collection once, and the handler runs for them.

To keep the old meaning, use the stored expression as the filter: `filter: { $expr: ... }`. In a busy collection, see [Performance](./reactive-tasks/guides.md#performance) first.

## Rolling deploy

1.  **Upgrade all instances to 2.11.NEXT or a later 2.x version first.** Its workers leave a task to an instance of 3.0 when only the filter of 3.0 selects the document. An older 2.x worker takes such a task, does not get the document from `getDocument()`, and finishes the task. Nobody handles the document later. In a test with 2.10.11 and 3.0 side by side and 10 changes of the leader, 4 to 6 of the 21 documents that only 3.0 selects were lost, with every cleanup policy.
2.  Do you use the cleanup policy `sourceDocumentDeletedOrNoLongerMatching` with `keepFor: 0`? Set `keepFor` to a time longer than the deploy, for example `'1h'`, in the same release. Otherwise a document that only one of the versions selects is handled again after each of its changes during the deploy. The same applies later, whenever you deploy a new `filter` with 3.x: with `keepFor: 0`, a document that only one of the two filters selects is handled again each time when an instance with that filter becomes the leader, also when the document did not change.
3.  Deploy 3.0. Instances of both versions can run at the same time, and any of them can be the leader.

You cannot upgrade to 2.11.NEXT first? Then do one of these:

-   Stop all instances of 2.x before you start 3.0.
-   Keep the old meaning of the filters, as described above. Change them to queries later, when all instances run 3.0.

3.0 keeps its state in its own document, `_mongodash_planner_state`. At its first start it continues from the state of 2.x, which it only reads. When 2.x was interrupted in the middle of a scan, 3.0 starts that scan again.

## Rollback

Go back to 2.11.NEXT or a later 2.x version. It continues from the point where the last leader of 2.x stopped, and plans the changes made since then again. A task that is planned already does not run a second time. When MongoDB does not have the changes any more, 2.x scans the collections instead.

An older version than 2.11.NEXT can stop planning in that case. Stop all instances, delete its state, and start it again. It then scans the collections once:

```javascript
db.getCollection('_mongodash_globals').deleteOne({ _id: '_mongodash_planner_meta' });
```

This document also holds the lock of the leader, which 2.x and 3.x share. That is why no instance may run when you delete it: otherwise two instances can be the leader for a moment.
