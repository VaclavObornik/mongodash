---
description: Write the filter and the watchProjection of a reactive task, so that it runs for the right documents and after the right changes.
---

# Choose documents and changes

The `filter` says for which documents a task runs, and the `watchProjection` says which changes to these documents run it again. Together they decide how often your handler works and how much Mongodash stores.

```typescript
import { reactiveTask } from 'mongodash';

await reactiveTask({
    task: 'announce-shipping',
    collection: 'orders',
    filter: { shippedAt: { $gte: new Date('2026-01-01') }, total: { $gte: 20 } },
    watchProjection: { trackingNumber: 1 },
    handler: async ({ getDocument }) => {
        const order = await getDocument();
        const idempotencyKey = `${order._id}-${order.trackingNumber}`;
        await mailer.sendTrackingLink(order.email, order.trackingNumber, { idempotencyKey, timeout: 10_000 });
    },
});
```

This task runs when an order is shipped, and again if the tracking number changes afterwards.

## The filter

The `filter` is a query. The task handles what `db.orders.find(filter)` returns, and this is true everywhere: for changes, for documents that already exist, and for the check in `getDocument()`. A task without a `filter` handles every document of the collection.

| You want | Filter |
| :--- | :--- |
| A value, or no value | `{ status: 'paid' }`, `{ cancelledAt: null }` |
| A range | `{ total: { $gte: 100, $lt: 500 } }` |
| A value in an array | `{ roles: 'admin' }`, `{ 'items.sku': 'A-1' }` |
| Two fields compared | `{ $expr: { $gt: ['$spent', '$budget'] } }` |

An aggregation expression goes inside `$expr`. There, a missing field is smaller than every number, so the last filter also selects documents without a `budget`. Add a condition to leave them out: `{ budget: { $type: 'number' }, $expr: { $gt: ['$spent', '$budget'] } }`.

In 2.x, a filter could also be written as an aggregation expression without `$expr`. Since 3.0 it is always a query.

`reactiveTask()` rejects a filter that cannot work and says why. The reference lists the [operators that are refused](../reference/reactive-task-options.md#filters-that-are-refused), such as `$where`, `$text` and `$near`.

## A filter must stay the same

> [!WARNING]
> Never calculate a value of the `filter` when the process starts, such as `new Date()` or `Date.now() - 7 * DAY`. The limit would move with every restart, and documents that fall behind it are skipped without an error, including those whose task already waits.

To leave out old documents, write a fixed date: `{ createdAt: { $gte: new Date('2026-01-15') } }`. For a limit that moves with time, such as the last 7 days, check the age of the document in the handler.

A filter also does not work as a clock. `{ $expr: { $lte: ['$dueAt', '$$NOW'] } }` is allowed, but nothing happens at the moment when `dueAt` arrives, because the document has not changed. To do something at a time that is stored in a document, let the task run when the document is saved and [delay it](./flow-control.md) until then.

## The filter must hold until the work is done

Mongodash checks the filter again in every attempt, because `getDocument()` throws if the document no longer matches. That is right for an order that was cancelled. It is a trap if the document has only moved on: with `{ status: 'paid' }`, an order that is shipped while the invoice service is down no longer matches. Its task ends as `completed`, and the customer never gets an invoice.

So do not filter by a status that other code changes before the work is done. Filter by a fact that stays true, such as `paidAt`, and add only the conditions that make the work unnecessary, such as `cancelledAt: null`. A condition with `null` also matches documents without the field.

## The watchProjection

The `watchProjection` lists the fields whose changes run the task again. Which ones these are depends on the kind of work:

- If the handler copies data to another system, watch every field that it copies. Otherwise the copy gets old.
- If the handler does something once, such as sending an e-mail, watch only what should make it happen again. If nothing should, watch `{ _id: 1 }`, because the `_id` never changes.

```typescript
watchProjection: {
    status: 1,                     // a field
    'address.city': 1,             // a field inside an object
    email: { $toLower: '$email' }, // an expression, here to ignore upper and lower case
}
```

If a field is missing here, its changes start nothing. A task that sends orders to another system with `watchProjection: { status: 1 }` does not notice a new `shippingAddress`. You need not watch a field that has the same value in all matching documents, such as `type` with the filter `{ type: 'order' }`.

For an array, watch the whole array: `{ items: 1 }`. With `{ 'items.price': 1 }`, Mongodash sees only the list of prices. If an item is replaced by another one with the same price, the list is the same and the task does not run. A number in a path selects no item, so `{ 'items.0.price': 1 }` never notices a new price.

The values must depend only on the document. Constants, `$$NOW` and `$rand` are refused, and so is `{ a: 0 }`, because the `watchProjection` can only list fields and cannot leave them out. If you later write the same fields in a different order, the task can run once more for each document at its next change.

## When the task runs again

Mongodash remembers the watched values of the last run. A run is planned when a matching document has different values.

- When a document matches for the first time, the task runs, whatever the `watchProjection` says.
- When it stops matching, nothing runs. The task record stays until the [cleanup policy](./policy-cleanup.md) says otherwise.
- When it matches again, the task runs only if a watched value differs from the last run. An order that goes from `paid` to `cancelled` and back to `paid` gets one run with `watchProjection: { status: 1 }`, because the last run already saw `paid`. If each return must count, watch a field that changes every time, such as `paidAt`.

If the document left the filter before the task could run, nothing was done, so its return starts the task in any case.

## Expressions that fail

Some expressions fail on some documents. `{ $expr: { $in: ['admin', '$roles'] } }` fails if `roles` is not an array, while the query `{ roles: 'admin' }` never fails. Prefer a query. If you need the expression, put a plain condition next to it. Mongodash checks plain conditions first, everywhere:

```typescript
filter: { roles: { $type: 'array' }, $expr: { $in: ['admin', '$roles'] } }
```

The `watchProjection` is computed only for documents that match, so it can rely on the whole `filter`.

If an expression still fails on a document, the task does not run for this document until the document changes. All other documents and tasks continue. `onError` names the task, the reason and one of the documents, at most once an hour for the same reason. After you have changed the `filter` or the `watchProjection`, Mongodash looks for these documents again.

If the expression fails on many documents at once, Mongodash [scans the collection](./reconciliation.md) for this task, with pauses of up to 10 minutes between two scans. Nothing is lost, but the scans put a heavy load on the database, so fix the filter soon.

## Performance

MongoDB sends the leader only changes that can match the `filter`. Mongodash leaves out an `$expr` there, because one that fails on a document would stop the change stream of all tasks. It also leaves out an `$elemMatch` on plain values such as `{ scores: { $elemMatch: { $gte: 80 } } }`. If a filter has nothing else, Mongodash itself has to check every change in the collection. In a busy collection, add a plain condition that leaves out most documents: `{ status: 'open', $expr: { $gt: ['$spent', '$budget'] } }`.

An index for the `filter` does not make changes faster, but it helps the scan of a large collection. [Collection scans](./reconciliation.md) explains which index to create.
