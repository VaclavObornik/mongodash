---
description: Store several writes together or not at all, and run work such as e-mails only after the transaction is committed.
---

# Transactions

`withTransaction()` runs your code in a MongoDB transaction: all its writes are stored together, or none of them. It opens the session, commits, and closes the session even if your code throws. It needs a replica set or a sharded cluster.

```typescript
import { getCollection, withTransaction } from 'mongodash';

const order = { customerId: 'c-1', items: [{ sku: 'A-1', amount: 2 }], total: 40 };

const orderId = await withTransaction(async (session) => {
    const { insertedId } = await getCollection('orders').insertOne(order, { session });
    await getCollection('products').updateOne({ sku: 'A-1' }, { $inc: { stock: -2 } }, { session });
    return insertedId;
});
```

Pass the `session` to every operation. An operation without it is not part of the transaction and stays even if the rest is rolled back. `withTransaction()` returns what the callback returns, and rejects with its error.

## The callback can run more than once

The driver repeats the callback after a temporary error, for example when another write changed the same document at the same moment. The callback must therefore contain only work with the database. An e-mail or a call to another service would also be repeated.

Await everything that you start in the callback. Otherwise, work of the first attempt can still be running during the second one.

## Work after the commit

`registerPostCommitHook()` stores a function that runs after the commit, and only then:

```typescript
import { getCollection, registerPostCommitHook, withTransaction } from 'mongodash';

await withTransaction(async (session) => {
    await getCollection('users').updateOne({ email: 'joe@example.com' }, { $set: { plan: 'pro' } }, { session });

    registerPostCommitHook(session, async () => {
        await cache.delete('user:joe@example.com');
    });
});
```

Hooks do not run if the transaction is rolled back. If the callback was repeated, only the hooks of the last attempt run. All hooks start at the same time, and `withTransaction()` returns after the last one has ended.

By then the transaction is committed, so an error in a hook changes nothing: it goes to [`onError`](./error-handling.md), the other hooks continue, and `withTransaction()` still returns its value.

> [!WARNING]
> A hook lives only in the memory of the process. If the process dies after the commit, the hook does not run and nothing repeats it. For work that must not be lost, let a [reactive task](./reactive-tasks/index.md) watch the document that you have stored.

## Transactions in a reactive task

A handler can store its writes and the completion of its task in one transaction, so that they take effect exactly once. [Write a safe handler](./reactive-tasks/handlers.md#save-the-work-and-the-completion-together) shows how.

## When the connection is lost

If the connection breaks during the commit, `withTransaction()` can reject although MongoDB has committed. The hooks do not run then. Check the stored data before you repeat the work.

The driver sets no limit for a reply by default. If a firewall drops the connection silently, `withTransaction()` can hang for a very long time. With [`socketTimeoutMS`](./initialization.md#when-mongodb-does-not-answer) set, the driver asks again and returns the real result.

If your app closes the client during a transaction, none of its writes are stored and `withTransaction()` rejects.

`withTransaction()` has no options. It always reads from the primary.
