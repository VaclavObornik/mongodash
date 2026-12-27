---
description: Let only one caller at a time run a piece of code, across all instances of your app, with a lock stored in MongoDB.
---

# Locks

`withLock()` runs a function while no other call with the same key runs, on any instance of your app. Use it when two callers must not change the same thing at the same time.

```typescript
import { getCollection, withLock } from 'mongodash';

async function addToCart(userId: string, item: { sku: string; amount: number }) {
    return withLock(`cart-${userId}`, async () => {
        const cart = await getCollection('carts').findOne({ userId });
        const items = mergeItems(cart?.items ?? [], item);
        await getCollection('carts').updateOne({ userId }, { $set: { items } }, { upsert: true });
        return items;
    });
}
```

Two requests from the same user run one after another. Requests from different users have different keys and do not wait for each other. `withLock()` returns what the callback returns, or throws its error.

The lock is a document in the collection `locks`, so it works for all instances that use the same database. No other service is needed.

## A lock does not mean once

<Diagram name="lock">

![Three instances call withLock with the same key. One callback runs at a time, and in the end all three have run.](./diagrams/lock.svg)

</Diagram>

A lock makes callers wait for each other. When the first callback has ended, the next caller gets the lock and runs its own, unless it has [waited too long](#wait-for-the-lock). With a lock, a short job that three instances start at 3:00 runs three times, one after another.

For a job that one instance must do at a planned time, use a [cron task](./cron-tasks.md). If callers should give up while somebody else is working, use `maxWaitForLock: 0` and check inside the lock whether the work is still needed:

```typescript
import { getCollection, isLockAlreadyAcquiredError, withLock } from 'mongodash';

async function refreshExchangeRates() {
    try {
        await withLock('exchange-rates', async () => {
            const stored = await getCollection('settings').findOne({ key: 'exchange-rates' });
            if (stored && Date.now() - stored.updatedAt.getTime() < 60_000) return; // still fresh

            const rates = await fetchRates();
            await getCollection('settings').updateOne({ key: 'exchange-rates' }, { $set: { rates, updatedAt: new Date() } }, { upsert: true });
        }, { maxWaitForLock: 0 });
    } catch (error) {
        if (!isLockAlreadyAcquiredError(error)) throw error;
        // Another caller is refreshing the rates right now
    }
}
```

## Wait for the lock

If the lock is taken, `withLock()` tries again after 50 milliseconds, and each further pause is about twice as long as the last. After 3 seconds it gives up: it throws `LockAlreadyAcquiredError` and the callback does not run. `isLockAlreadyAcquiredError(error)` recognises this error. With a key as the second argument, it recognises only the error of that lock.

Raise `maxWaitForLock` if the callback can take longer than 3 seconds. Waiting callers do not form a queue, so any of them can be next.

A lock is not reentrant. If the callback calls `withLock()` with the same key again, the inner call waits for a lock that its own outer call holds, and throws after `maxWaitForLock`.

## Options

`withLock(key, callback, options)` takes these options. All times are in milliseconds.

| Option | Default | Meaning |
| :--- | :--- | :--- |
| `maxWaitForLock` | `3000` | How long to wait for the lock. `0` tries once, `Infinity` waits as long as needed. |
| `expireIn` | `15000` | How long the lock lasts without a renewal, for example after a crash. |
| `startingDelay` | `50` | The first pause between two attempts. Later pauses are at most a third of `maxWaitForLock` and never longer than 20 seconds. |

The key is a string, a number or an `ObjectId`. It is stored as a string, so `100` and `'100'` are the same lock. `undefined`, `null` and plain objects throw, because all such calls would share one lock. The same mistake inside a string, such as `cart-undefined`, cannot be detected, so check the values that you put into a key.

All apps in one database share the collection `locks`. Two apps that use the same key exclude each other.

> [!WARNING]
> The TTL index applies to the whole collection `locks`. If your app already has a collection with this name, MongoDB would delete your documents when the date in their field `expiresAt` has passed. Rename your collection before you use Mongodash in the same database.

## When a lock is lost

While the callback runs, Mongodash renews the lock every fifth of `expireIn`, which is every 3 seconds. The callback can therefore run much longer than `expireIn`. That option matters when the process dies: the lock is free after this time.

> [!WARNING]
> If a process is alive but cannot renew the lock for longer than `expireIn`, another caller can get it while the first callback still works. This happens when the event loop is blocked, the machine sleeps, the database is unreachable, or the callback uses all connections of the pool.

The first callback is not interrupted. After it ends, `onError` gets `The lock '<key>' was lost while its callback was running, so another callback may have run at the same time.` With the write concern `w: 1`, a failover of MongoDB can lose a lock too, so use [`w: majority`](./initialization.md#write-concern). If two callbacks at once would do real damage, protect the data itself, with a unique index or a version field.

If the lock cannot be released after the callback, `onError` gets that error, and nobody else can get the lock until it expires.

## When MongoDB does not answer

Each request that takes or releases a lock has a limit of 6 seconds with the default `expireIn`, and the driver sends it at most twice. If it cannot take the lock after that, `withLock()` rejects with the driver's error, and the callback does not run. In total this can take half a minute, or more than a minute if MongoDB does not answer at all. `maxWaitForLock: Infinity` does not change this.

## Clocks

This section matters only if the clock of a machine is wrong.

A lock expires only when two clocks say so: that of the MongoDB server and that of the instance that wants the lock. One wrong clock therefore cannot let a second caller in. The same rule protects cron tasks, reactive tasks and the leader of reactive tasks.

A wrong clock can delay a takeover after a crash. The delay is about as long as the clocks differ.

There is one exception. MongoDB itself deletes expired documents from `locks` with a TTL index and uses only its own clock. If that clock jumps ahead by more than four fifths of `expireIn` (12 seconds), a lock that is still held can disappear. This can happen when a member of the replica set with a wrong clock becomes the primary, so keep the clocks of the members synchronised.

A wrong clock can also move the next run of a task far into the future. [Troubleshooting](./troubleshooting.md#a-task-waits-although-its-time-has-come) shows how to find and repair that.
