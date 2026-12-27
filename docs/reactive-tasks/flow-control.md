---
description: Put off the current task with deferCurrent(), for example until a time in the document, or pause all runs of a task with throttleAll().
---

# Delay and pause tasks

A handler can decide that now is not the right time. `deferCurrent()` runs the current task again later, and `throttleAll()` stops the instance from starting more runs of this task for a while. Neither counts as an error.

## Run the current task later

Call `deferCurrent()` with a number of milliseconds or with a `Date`, and return. The task waits as `pending` and then calls the handler again. This is how you do something at a time that depends on a document, such as an e-mail one hour after the registration:

```typescript
import { reactiveTask } from 'mongodash';

const HOUR = 60 * 60 * 1000;

await reactiveTask({
    task: 'send-first-steps',
    collection: 'users',
    filter: { createdAt: { $gte: new Date('2026-01-01') } },
    watchProjection: { _id: 1 },
    handler: async ({ getDocument, deferCurrent }) => {
        const user = await getDocument();

        const sendAt = new Date(user.createdAt.getTime() + HOUR);
        if (sendAt > new Date()) {
            deferCurrent(sendAt);
            return;
        }
        await mailer.sendFirstSteps(user.email, { idempotencyKey: `first-steps-${user._id}`, timeout: 10_000 });
    },
});
```

The handler compares the time itself, and this check is needed: a change to a watched field or a retry by hand ends the wait early. The run can also start up to about 10 seconds after the given time.

A delay resets the attempts and the `maxDuration` of the [retry policy](./policy-retry.md), so a task that defers itself in every run never fails. If you need a limit, count the delays. Leave the counter out of the `watchProjection` if it is in the same document.

If the handler throws after `deferCurrent()`, the error counts: the retry policy decides whether the task runs again, and when. After `markCompleted()`, the delay is ignored.

## Wait as long as a service asks

Services that limit their callers often say when to come back. Defer the task by that time:

```typescript
import { reactiveTask } from 'mongodash';

await reactiveTask({
    task: 'send-webhook',
    collection: 'events',
    filter: { createdAt: { $gte: new Date('2026-01-01') } },
    watchProjection: { _id: 1 },
    handler: async ({ getDocument, deferCurrent }) => {
        const event = await getDocument();
        const response = await fetch(event.url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'Idempotency-Key': String(event._id) },
            body: JSON.stringify(event.payload),
            signal: AbortSignal.timeout(10_000),
        });
        if (response.status === 429) {
            // A number of seconds or a date
            const retryAfter = response.headers.get('retry-after') ?? '30';
            deferCurrent(/^\d+$/.test(retryAfter) ? Number(retryAfter) * 1000 : new Date(retryAfter));
            return;
        }
        if (!response.ok) throw new Error(`The webhook answered ${response.status}`);
    },
});
```

## Pause all runs of a task

If a service is down, every waiting task would call it and fail. `throttleAll()` tells this instance to start no more runs of the task until the time is over:

```typescript
import { reactiveTask } from 'mongodash';

await reactiveTask({
    task: 'sync-user-to-crm',
    collection: 'users',
    watchProjection: { name: 1, email: 1 },
    handler: async ({ getDocument, deferCurrent, throttleAll }) => {
        const user = await getDocument();
        try {
            await crm.saveContact(user._id, { name: user.name, email: user.email }, { timeout: 10_000 });
        } catch (error: any) {
            if (error.status !== 503) throw error;
            throttleAll(60_000);
            deferCurrent(60_000);
        }
    },
});
```

The current run is not repeated by `throttleAll()` alone. Without `deferCurrent()` or an error, the task would end here as `completed`, although nothing was sent.

The pause belongs to one instance and is kept in its memory. Other instances continue until their own handler calls `throttleAll()`, so the load on the service drops step by step. Runs that have already started are not stopped, and a restart forgets the pause.

## Limit how many run at once

An instance runs up to 5 reactive tasks at the same time in total. Set [`reactiveTaskConcurrency`](../reference/init-options.md#reactivetaskconcurrency) to change that. The limit applies to each instance: with 4 instances and the default, a service can get 20 calls at once. Mongodash has no limit for all instances together and no priorities between tasks. If a service allows only one call at a time, put the call into [`withLock()`](../with-lock.md) with a `maxWaitForLock` that is long enough.
