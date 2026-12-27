---
description: Read the document, survive a second run, avoid endless loops, set time limits and combine the work with a transaction.
---

# Write a safe handler

The handler is your function that does the work for one document. Mongodash may call it later than you expect and more than once, so it has to follow a few rules. This handler follows all of them:

```typescript
import { getCollection, reactiveTask } from 'mongodash';

await reactiveTask({
    task: 'send-invoice',
    collection: 'orders',
    // Paid orders without an invoice. The fixed date leaves the old ones out.
    filter: { paidAt: { $gte: new Date('2026-01-01') }, cancelledAt: null, invoicedAt: null },
    watchProjection: { paidAt: 1 },
    // Almost a day, for an outage of the billing service
    retryPolicy: { type: 'exponential', min: '10s', max: '1h', maxAttempts: 30 },
    handler: async ({ getDocument }) => {
        // Ends the run if the order was cancelled or invoiced in the meantime
        const order = await getDocument();

        // The key is the same in every attempt, so the service sends one invoice
        await billing.sendInvoice(order, { idempotencyKey: String(order._id), timeout: 10_000 });

        await getCollection('orders').updateOne({ _id: order._id }, { $set: { invoicedAt: new Date() } });
    },
});
```

## Read the document with getDocument

Some time passes between the change and the run, and the document can change or disappear in the meantime. `await getDocument()` reads it from the primary and checks it again. It throws a `TaskConditionFailedError` if the document is gone, if it no longer matches the `filter`, or if a watched field has a new value.

Let this error leave the handler. The run then ends as skipped: the task becomes `completed`, there is no retry, and `onError` gets nothing. You lose nothing by this if the [filter holds until the work is done](./filters.md#the-filter-must-hold-until-the-work-is-done). If a watched field has a new value, a new run for the new state follows. If the document matches the filter again later, the task runs then, because the skipped run did no work.

A handler that never calls `getDocument()` gets no such check and can work with an outdated state. If you catch errors around `getDocument()`, pass this one on:

```typescript
import { reactiveTask, TaskConditionFailedError } from 'mongodash';

await reactiveTask({
    task: 'sync-stock',
    collection: 'products',
    watchProjection: { stock: 1 },
    handler: async ({ getDocument }) => {
        try {
            const product = await getDocument();
            await shop.updateStock(product._id, product.stock, { timeout: 10_000 });
        } catch (error) {
            if (!(error instanceof TaskConditionFailedError)) logger.warn(error);
            throw error;
        }
    },
});
```

`getDocument()` accepts the find options of the driver, but ignores `sort`, `skip`, `limit`, `readPreference` and `readConcern`. For a large document, read only what you need: `getDocument({ projection: { email: 1 } })`. For one item of an array, use `$elemMatch`; a path such as `'items.$'` throws.

## Make a second run harmless

The same state can be processed twice, for example because the process died after the e-mail was sent and before the result was stored. A handler is safe, or idempotent, when two runs have the same result as one. Use the first of these ways that fits:

1. Overwrite. Write the whole target state by its id: `PUT /contacts/{id}`, `updateOne({ _id }, { $set }, { upsert: true })`.
2. Send a key. Many payment and e-mail services accept an idempotency key. Use a value that is the same in every attempt, such as the id of the document.
3. Put the writes into a [transaction](#save-the-work-and-the-completion-together) with the completion of the task. This covers only writes to the same MongoDB.
4. Store in the document that the work is done, as `invoicedAt` does above. A small gap remains between the work and the update, so a second e-mail is still possible.

## Do not start your own task again

> [!WARNING]
> A handler that changes a watched field of its own document starts its task again. Without a `watchProjection`, every field is watched. If the handler writes a new value each time, such as `updatedAt: new Date()`, the task runs about once per second for each document and never ends. Every run is a success, so nothing is reported.

There are two ways to prevent this. In the `watchProjection`, list only the fields that matter, and leave out the ones that the handler writes. Or let the `filter` stop matching when the work is done, as `invoicedAt: null` does in the first example. That example uses both ways.

Call `getDocument()` before you write to the document. After the handler has changed a watched field, `getDocument()` throws.

## Set time limits

Mongodash does not limit how long a handler works, because it cannot interrupt your code. It renews the lock of the task as long as the handler runs, so a handler that waits for a dead service never frees its worker. An instance has 5 workers by default. When all of them wait like that, no reactive task runs on this instance.

Give every call to another service and your own slow queries a time limit. `getDocument()` has a limit of its own: if MongoDB does not reply within 30 seconds, the request is sent once more and then fails. The option `visibilityTimeoutMs` does not limit a handler: it says how long the lock lasts after the process has died.

Not every client has an option for a time limit. This function gives one to any call:

```typescript
import { setTimeout } from 'node:timers/promises';

export function withTimeLimit<T>(work: Promise<T>, ms: number): Promise<T> {
    const limit = setTimeout(ms, undefined, { ref: false }).then(() => {
        throw new Error(`No reply within ${ms} ms`);
    });
    return Promise.race([work, limit]);
}
```

It frees the worker, but the call itself continues in the background and can still succeed. The next attempt may therefore repeat it.

With the default settings, a handler must also not block the event loop for longer than about 45 seconds. Nothing can renew the lock while a long synchronous calculation runs, so another worker would start the same task.

## Save the work and the completion together

Mongodash stores the result of a run after the handler has ended. If the process dies between your last write and that moment, the handler runs again. In a transaction, you can store both together:

```typescript
import { getCollection, reactiveTask, withTransaction } from 'mongodash';

await reactiveTask({
    task: 'count-order',
    collection: 'orders',
    // The _id never changes, so the task runs once for each order, including the existing ones
    watchProjection: { _id: 1 },
    handler: async ({ getDocument, markCompleted }) => {
        await withTransaction(async (session) => {
            const order = await getDocument({ session });
            await getCollection('customers').updateOne({ _id: order.customerId }, { $inc: { orders: 1 } }, { session });
            await markCompleted({ session });
        });
    },
});
```

Now the counter goes up once for each order, even if the process dies in the middle. Three rules apply:

- Call `markCompleted({ session })` last in the transaction, and let its errors leave the callback. It throws if another worker owns the task by now, and that error must abort the transaction.
- After `markCompleted({ session })` the lock is no longer renewed. Commit within about 45 seconds, including repeats of the transaction, or another worker may start the same task. If you need longer, raise [`visibilityTimeoutMs`](../reference/init-options.md#visibilitytimeoutms).
- If the process is killed between `markCompleted()` and the commit, MongoDB keeps the transaction open for 60 to 90 seconds, and the task runs after that. If the same document changes in this time, new changes for all tasks can wait until it is over.

`markCompleted()` without a session stores the completion immediately. After that, or after the commit of a transaction, an error goes to `onError` but does not run the task again, and a change to the document can start the next run while this one is still working.

## Lock data that several documents share

The runs of a task for one document come one after another. Two reviews of the same product are two documents, so their tasks can run in parallel. If both calculate the rating of the product, the slower one can overwrite the newer result. Lock what they share:

```typescript
import { reactiveTask, withLock } from 'mongodash';

await reactiveTask({
    task: 'update-product-rating',
    collection: 'reviews',
    watchProjection: { productId: 1, rating: 1 },
    handler: async ({ getDocument }) => {
        const { productId } = await getDocument();
        await withLock(`product-rating-${productId}`, () => recalculateRating(productId), { maxWaitForLock: 30_000 });
    },
});
```

If the lock is not free within `maxWaitForLock`, 3 seconds by default, `withLock()` throws and the run counts as a failed attempt. Choose a wait that is longer than the work of the others.

## What the handler gets

| Name | Meaning |
| :--- | :--- |
| `docId` | The `_id` of the document. |
| `getDocument(options?)` | Reads the document and checks it again. |
| `watchedValues` | The watched fields as they were when the task was planned. Can be `null`. |
| `markCompleted({ session }?)` | Stores the completion now, or as part of your transaction. |
| `deferCurrent(delay)` | [Runs this task again later.](./flow-control.md) |
| `throttleAll(delay)` | [Pauses all runs of this task on this instance.](./flow-control.md) |

With TypeScript, give the type of the document to the task, and `getDocument()` returns it. A field that the `filter` compares with `null` needs `null` in its type, for example `invoicedAt?: Date | null`.

```typescript
import { reactiveTask } from 'mongodash';

interface User {
    _id: string;
    name: string;
    email: string;
}

await reactiveTask<User>({
    task: 'sync-user-to-crm',
    collection: 'users',
    watchProjection: { name: 1, email: 1 },
    handler: async ({ getDocument }) => {
        const user = await getDocument();
        await crm.saveContact(user._id, { name: user.name, email: user.email }, { timeout: 10_000 });
    },
});
```
