# withLock

Utility function to control concurrency.

## withLock(key, callback [, options]) => Promise

```typescript
withLock(key, callback [, options]) => Promise
```

The `withLock` function ensures only one process steps into the [critical section](https://en.wikipedia.org/wiki/Critical_section) (callback).

```typescript
import { withLock } from 'mongodash';

function updateUser (userId, data) {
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

The `withLock` function uses [busy wait](https://en.wikipedia.org/wiki/Busy_waiting) with a combination of sleep if the lock is occupied. The sleep time is determined by the [exponential backoff](https://en.wikipedia.org/wiki/Exponential_backoff) strategy.

The key is always converted to a string internally, so `100` and `"100"` are considered as the same key. For the same reason, all plain objects share one lock, and `undefined` is the same key as the text `"undefined"`. Use a string, a number or an `ObjectId`.

The lock is acquired for an amount of time (see expireIn option). If the callback lasts too long, the lock is prolonged automatically.

The callback starts only when MongoDB confirmed the lock in less than 80 % of `expireIn` (12 seconds by default). After a slower answer, the lock would expire before its first renewal arrives, so `withLock` asks again, up to three times and not longer than `maxWaitForLock`. If MongoDB stays that slow, the promise is rejected with [`LockAlreadyAcquiredError`](./error-handling.md), although nobody else holds the lock.

The result of `withLock` is always the result of the callback: its value, or the error it threw. If the lock cannot be released afterwards, the problem goes to [`onError`](./error-handling.md#onerror), and the lock ends on its own when it expires. Until then, nobody else can get it.

## Usable even in scalable (multi-instance) applications

Usable even in scalable (multi-instance) applications thanks to lock registration in MongoDB.
Mongodash will ensure only one execution process step into the callback.

## Clocks

A lock expires only when two clocks say so: the clock of the MongoDB server and the clock of the application server that wants the lock. One wrong clock therefore cannot let a second caller in. This is true for `withLock`, cron tasks, reactive tasks and the leader of reactive tasks.

A wrong clock can delay the moment when another process takes over the lock of a process that crashed. The delay is about as long as the clocks differ: with a difference of one hour, it can take an hour longer. The lock of `withLock` is free sooner when the clock of the MongoDB server is ahead, because MongoDB deletes expired locks about once a minute.

A holder must also reach MongoDB to renew its lock. If the database does not respond for longer than the lock time, a caller that asks for the lock for the first time during that outage can get it, although the holder still runs. Callers that were already waiting are refused at first, but their next attempt can still win when it arrives before the holder renews its lock.

There is one more exception. MongoDB deletes expired locks of `withLock` on its own, and it looks only at its own clock. If that clock jumps ahead by more than four fifths of `expireIn` (12 seconds by default), MongoDB can delete a lock that is still held. This can happen when a member of the replica set with a wrong clock becomes the primary, so keep the clocks of the members synchronised.

Versions before 2.11.2 compare only the clocks of the application servers. If you upgrade one instance after another, those clocks matter until all instances are upgraded.

## Options

| Option | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `maxWaitForLock` | `number` | `3000` | How long to wait for an occupied lock, in milliseconds. After that, the promise is rejected with [`LockAlreadyAcquiredError`](./error-handling.md). |
| `startingDelay` | `number` | `50` | The first delay between two attempts, in milliseconds. The next delays are longer. |
| `expireIn` | `number` | `15000` | After this time, in milliseconds, other callers can take over the lock of a process that crashed. While the callback runs, the lock is prolonged. It must be a positive finite number: with other values the lock protects nothing. |
