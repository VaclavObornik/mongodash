# withLock

Utility function to control concurrency.

## withLock(key, callback [, options]) => Promise

```typescript
withLock(key, callback [, options]) => Promise
```

The `withLock` function ensures only one process steps into the [critical section](https://en.wikipedia.org/wiki/Critical_section) (callback). It returns what the callback returns.

```typescript
import { withLock } from 'mongodash';

function updateUser(userId: number, data: object) {
    return withLock(`user-update-${userId}`, async () => {
        const user = await getUserFromDatabase(userId);
        user.setData(data);
        await saveUserToDatabase(user);
        return user;
    });
}

// all calls are triggered in parallel,
// the withLock ensures they will be processed one by one
updateUser(1, { name: 'Joe' });
updateUser(1, { surname: 'Doe' });
updateUser(1, { nick: 'J' });
```

The key is always converted to a string internally, so `100` and `"100"` are considered as the same key. Use a string, a number or an `ObjectId`. A key that has no text of its own (`undefined`, `null` or a plain object) is refused with an error, because all such calls would share one lock.

The lock is stored in MongoDB, so it works for all instances of your app that use the same database.

The callback starts only when MongoDB confirmed the lock in less than 80 % of `expireIn` (12 seconds by default). After a slower answer, the lock would expire before its first renewal arrives, so `withLock` asks again, up to three times and not longer than `maxWaitForLock`. If MongoDB stays that slow, the promise is rejected with [`LockAlreadyAcquiredError`](./error-handling.md), although nobody else holds the lock.

The result of `withLock` is always the result of the callback: its value, or the error it threw. If the lock cannot be released afterwards, the problem goes to [`onError`](./error-handling.md#onerror), and the lock ends on its own when it expires. Until then, nobody else can get it.

## Waiting for the lock

When somebody else holds the lock, `withLock` tries again and again. The pauses between the attempts grow ([exponential backoff](https://en.wikipedia.org/wiki/Exponential_backoff)).

**By default it waits for 3 seconds.** If it does not get the lock in that time, it throws [`LockAlreadyAcquiredError`](./error-handling.md#lockalreadyacquirederror-islockalreadyacquirederror) and the callback does not run. Set `maxWaitForLock` higher when the callback can take longer.

Waiting calls do not form a queue. When the lock is free, any of them can get it.

## Clocks

A lock expires only when two clocks say so: the clock of the MongoDB server and the clock of the application server that wants the lock. One wrong clock therefore cannot let a second caller in. This is true for `withLock`, cron tasks, reactive tasks and the leader of reactive tasks.

A wrong clock can delay the moment when another process takes over the lock of a process that crashed. The delay is about as long as the clocks differ: with a difference of one hour, it can take an hour longer. The lock of `withLock` is free sooner when the clock of the MongoDB server is ahead, because MongoDB deletes expired locks about once a minute.

A holder must also reach MongoDB to renew its lock. If the database does not respond for longer than the lock time, a caller that asks for the lock for the first time during that outage can get it, although the holder still runs. Callers that were already waiting are refused at first, but their next attempt can still win when it arrives before the holder renews its lock.

There is one more exception. MongoDB deletes expired locks of `withLock` on its own, and it looks only at its own clock. If that clock jumps ahead by more than four fifths of `expireIn` (12 seconds by default), MongoDB can delete a lock that is still held. This can happen when a member of the replica set with a wrong clock becomes the primary, so keep the clocks of the members synchronised.

Versions before 2.11.2 compare only the clocks of the application servers. If you upgrade one instance after another, those clocks matter until all instances are upgraded.

## Options

| Option | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `maxWaitForLock` | `number` | `3000` | How long to wait for the lock, in milliseconds. With `0`, there is only one attempt. |
| `startingDelay` | `number` | `50` | The first pause between two attempts, in milliseconds. The next pauses are about two times longer each, up to a third of `maxWaitForLock`. |
| `expireIn` | `number` | `15000` | How long the lock lasts without a renewal, in milliseconds. Other values than a positive, finite number are refused with an error. |

```typescript
await withLock('nightly-report', createReport, { maxWaitForLock: 60 * 1000 });
```

## When the lock expires

While the callback runs, Mongodash renews the lock five times per `expireIn`, which is every 3 seconds by default. So the callback can run much longer than `expireIn`.

`expireIn` matters when the process ends without releasing the lock, for example when it is killed. The lock is then free after `expireIn`, or later when the [clocks](#clocks) differ.

::: warning The lock is not a hard guarantee
If a process cannot renew the lock for longer than `expireIn`, somebody else can get the lock while the first callback still runs. This happens when the event loop is blocked, the machine sleeps, or the connection to the database is lost. The first callback is not stopped.

When two callbacks at the same time would do real damage, protect the data in the database too, for example with a unique index or a version field.
:::

The locks are in the collection `locks`, which has a TTL index. See [what Mongodash creates in your database](./initialization.md#what-mongodash-creates-in-your-database), and do not use this collection for your own data.
