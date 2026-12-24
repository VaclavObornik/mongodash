# withLock

Runs a function while no other call with the same key runs, on all instances of your app.

## withLock(key, callback [, options]) => Promise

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

// The calls come at the same time, but their callbacks run one after another
await Promise.all([
    updateUser(1, { name: 'Joe' }),
    updateUser(1, { surname: 'Doe' }),
    updateUser(1, { nick: 'J' }),
]);
```

The lock is stored in MongoDB, so it works for all instances that use the same database.

**The key** is a string, a number or an `ObjectId`. It is always changed to a text, so `100` and `"100"` are the same key. `undefined`, `null` and plain objects are refused, because all such calls would share one lock.

**The result** is what the callback returns, or the error that it throws. When the lock cannot be released after that, the problem goes to [`onError`](./error-handling.md#onerror). Then nobody else can get the lock until it expires.

## Waiting for the lock

When somebody else holds the lock, `withLock` tries again and again, with longer and longer pauses.

**By default it waits for 3 seconds.** If it does not get the lock in that time, it throws [`LockAlreadyAcquiredError`](./error-handling.md#lockalreadyacquirederror-islockalreadyacquirederror) and the callback does not run. Set `maxWaitForLock` higher when the callback can take longer.

Waiting calls do not form a queue. When the lock is free, any of them can get it.

**When MongoDB is slow or does not answer**, `withLock` does not wait for ever. With the default `expireIn`, a request may take 6 seconds, and the driver sends it twice. After that, `withLock` rejects with the error of the driver, not with `LockAlreadyAcquiredError`, and the callback does not run. This can take half a minute, or more than a minute when MongoDB does not answer at all.

## Options

| Option | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `maxWaitForLock` | `number` | `3000` | How long to wait for the lock, in milliseconds. With `0`, there is only one attempt. `Infinity` waits until it gets the lock, but an error of the database still ends the call. |
| `startingDelay` | `number` | `50` | The first pause between two attempts, in milliseconds. The next pauses are about two times longer each, up to a third of `maxWaitForLock` and at most 20 seconds. |
| `expireIn` | `number` | `15000` | How long the lock lasts without a renewal, in milliseconds. |

Values that are not numbers and `NaN` are refused. `expireIn` must also be positive and finite.

```typescript
await withLock('nightly-report', createReport, { maxWaitForLock: 60 * 1000 });
```

## When the lock expires

While the callback runs, Mongodash renews the lock five times per `expireIn`, which is every 3 seconds by default. So the callback can run much longer than `expireIn`.

`expireIn` matters when the process ends without releasing the lock, for example when it is killed. The lock is then free after `expireIn`, or later when the [clocks](#clocks) differ.

::: warning The lock is not a hard guarantee
If a process cannot renew the lock for longer than `expireIn`, somebody else can get the lock while the first callback still runs. This happens when the event loop is blocked, the machine sleeps, the connection to the database is lost, or the callback keeps all connections of the pool busy. The first callback is not stopped. After it has ended, [`onError`](./error-handling.md#onerror) gets an error with the key of the lock.

With the write concern `w: 1`, a failover of MongoDB can lose a lock too, see [Write concern](./initialization.md#write-concern).

When two callbacks at the same time would do real damage, protect the data in the database too, for example with a unique index or a version field.
:::

The locks are in the collection `locks`, which has a TTL index. See [what Mongodash creates in your database](./initialization.md#what-mongodash-creates-in-your-database), and do not use this collection for your own data.

## Clocks

A lock expires only when two clocks say so: the clock of the MongoDB server and the clock of the application server that wants the lock. One wrong clock therefore cannot let a second caller in. This is true for `withLock`, cron tasks, reactive tasks and the leader of reactive tasks.

A wrong clock can delay the moment when another process takes over the lock of a process that crashed. The delay is about as long as the clocks differ: with a difference of one hour, it can take an hour longer. The lock of `withLock` is free sooner when the clock of the MongoDB server is ahead, because MongoDB deletes expired locks about once a minute.

There is one exception. MongoDB deletes expired locks of `withLock` on its own, and it looks only at its own clock. If that clock jumps ahead by more than four fifths of `expireIn` (12 seconds by default), MongoDB can delete a lock that is still held. This can happen when a member of the replica set with a wrong clock becomes the primary, so keep the clocks of the members synchronised.

### The time of the next run

A wrong clock can also move runs. Mongodash stores the time of the next run with the clock of the instance that has ended the last one. If this clock is far ahead, for example for a few seconds after the start of a server, the next run is far in the future too. It stays there when the clock is right again, and nothing reports it. To repair it:

| What waits | What to do |
| :--- | :--- |
| A cron task | [`scheduleCronTaskImmediately('my-task-id')`](./cron-tasks.md#schedulecrontaskimmediately-taskid-promise) |
| A reactive task that waits for its next attempt or was deferred | [`retryReactiveTasks({ task: 'my-task', status: 'pending' })`](./reactive-tasks/management.md#retrying-tasks) |
| The [regular cleanup](./reactive-tasks/policy-cleanup.md#when-the-cleanup-runs) | Remove its stored time with the command below, and restart your instances. The next cleanup comes one interval later. If you have set `globalsCollection`, use its name in the command. |

```javascript
db.getCollection('_mongodash_globals').updateOne(
    { _id: '_mongodash_planner_state' },
    { $unset: { lastCleanupAt: '', cleanupPlannedAt: '' } },
);
```

When the clock of MongoDB is ahead of the clocks of your instances, all reactive tasks start later by this difference.
