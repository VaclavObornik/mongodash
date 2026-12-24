# withTransaction

Runs your code in a transaction of MongoDB: all its writes are stored together, or none of them. It needs a replica set or a sharded cluster.

## withTransaction(callback) => Promise

```typescript
import { withTransaction, getCollection } from 'mongodash';
import { ClientSession } from 'mongodb';

const createdDocuments = await withTransaction(async (session: ClientSession) => {
    const collection = getCollection('myCollection');
    const myDocument1 = { value: 1 };
    const myDocument2 = { value: 2 };
    
    await collection.insertOne(myDocument1, { session });
    await collection.insertOne(myDocument2, { session });
    
    return [myDocument1, myDocument2];
});
```

It starts a session, runs the callback in a transaction, commits it and ends the session, also after an error. It returns what the callback returns.

::: warning The callback can run more than once
The driver runs the callback again after a temporary error, for example when another write changed the same document. Do not send e-mails or call other services from the callback. Use a [post commit hook](#post-commit-hooks) for that.

Await everything that you start in the callback. Otherwise work of an earlier run can still go on in the next run. Its hooks then run too, so an e-mail can be sent twice.
:::

## Post Commit Hooks

You can register hooks that will be executed **only after the transaction successfully commits**.

### registerPostCommitHook(session, callback) => void

```typescript
registerPostCommitHook(session: ClientSession, callback: () => void | Promise<void>) => void
```

Use them for work that belongs outside the transaction and makes sense only when it was committed, such as:
- Sending emails
- Invalidating caches
- Triggering webhooks

::: warning A hook can get lost
A hook exists only in the memory of the process. When the process ends after the commit, the hook does not run, and nothing repeats it. For work that must not get lost, use a [reactive task](./reactive-tasks/index.md) on the stored document.
:::

```typescript
import { getCollection, withTransaction, registerPostCommitHook } from 'mongodash';

await withTransaction(async (session) => {
    // 1. Modify DB inside transaction
    await getCollection('orders').insertOne({ status: 'created' }, { session });
    
    // 2. Register side-effect
    registerPostCommitHook(session, async () => {
        // This runs ONLY if transaction commits successfully
        await emailService.sendOrderConfirmation();
    });
});
```

When a hook fails:

- The transaction is already committed, so `withTransaction` still returns the value from the callback. It does not throw.
- The error goes to [`onError`](./error-handling.md#onerror). It does not matter whether the hook throws or returns a rejected promise.
- The other hooks still run.

Hooks do not run when the transaction is aborted. This includes a callback that calls `session.abortTransaction()` itself and then returns.

## When the connection is lost

-   **During the commit**: `withTransaction` can reject although the transaction was committed. The hooks do not run then. So check the stored data before you repeat the work.
-   **Without a word**, for example because a firewall drops the connection: `withTransaction` can hang for a very long time, because the driver has no limit for the reply by default. Set [`socketTimeoutMS`](./initialization.md#when-mongodb-does-not-answer). The driver then asks again, and `withTransaction` returns the real result.
-   **Because your app closes the client**: nothing of a running transaction is stored, and `withTransaction` rejects.
