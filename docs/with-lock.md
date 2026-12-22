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

The key is always converted to a string internally, so `100` and `"100"` are considered as the same key.

The lock is stored in MongoDB, so it works for all instances of your app that use the same database.

The result of `withLock` is always the result of the callback: its value, or the error it threw. If the lock cannot be released afterwards, the problem goes to [`onError`](./error-handling.md#onerror), and the lock ends on its own when it expires. Until then, nobody else can get it.

## Waiting for the lock

When somebody else holds the lock, `withLock` tries again and again. The pauses between the attempts grow ([exponential backoff](https://en.wikipedia.org/wiki/Exponential_backoff)).

**By default it waits for 3 seconds.** If it does not get the lock in that time, it throws [`LockAlreadyAcquiredError`](./error-handling.md#lockalreadyacquirederror-islockalreadyacquirederror) and the callback does not run. Set `maxWaitForLock` higher when the callback can take longer.

Waiting calls do not form a queue. When the lock is free, any of them can get it.

## Options

| Option | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `maxWaitForLock` | `number` | `3000` | How long to wait for the lock, in milliseconds. With `0`, there is only one attempt. |
| `startingDelay` | `number` | `50` | The first pause between two attempts, in milliseconds. The next pauses are about two times longer each, up to a third of `maxWaitForLock`. |
| `expireIn` | `number` | `15000` | How long the lock lasts without a renewal, in milliseconds. |

```typescript
await withLock('nightly-report', createReport, { maxWaitForLock: 60 * 1000 });
```

## When the lock expires

While the callback runs, Mongodash renews the lock five times per `expireIn`, which is every 3 seconds by default. So the callback can run much longer than `expireIn`.

`expireIn` matters when the process ends without releasing the lock, for example when it is killed. The lock is then free after `expireIn` at the latest.

::: warning The lock is not a hard guarantee
If a process cannot renew the lock for longer than `expireIn`, somebody else can get the lock while the first callback still runs. This happens when the event loop is blocked, the machine sleeps, or the connection to the database is lost. The first callback is not stopped.

When two callbacks at the same time would do real damage, protect the data in the database too, for example with a unique index or a version field.
:::

The locks are in the collection `locks`, which has a TTL index. See [what Mongodash creates in your database](./initialization.md#what-mongodash-creates-in-your-database), and do not use this collection for your own data.
