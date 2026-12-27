---
description: How often and how long a failed reactive task is tried again, the five kinds of retry policies, and what happens to runs that never finish.
---

# Retry failed runs

When a handler throws, the task runs again. By default it has 5 attempts, with pauses of 10, 20, 40 and 80 seconds between them, so it gives up about 2.5 minutes after the first error. Then it is `failed` and waits until a watched field of its document changes or until you [retry it](./management.md).

If your handler calls another service, 2.5 minutes is often too short. This policy keeps trying for almost a day:

```typescript
import { reactiveTask } from 'mongodash';

await reactiveTask({
    task: 'sync-order-to-erp',
    collection: 'orders',
    filter: { paidAt: { $ne: null } },
    watchProjection: { items: 1, shippingAddress: 1 },
    retryPolicy: { type: 'exponential', min: '10s', max: '1h', maxAttempts: 30 },
    handler: async ({ getDocument }) => {
        const order = await getDocument();
        await erp.putOrder(order._id, order, { timeout: 10_000 });
    },
});
```

## Policies

The `type` is required and says how long the pauses are.

| `type` | Its options | Pauses |
| :--- | :--- | :--- |
| `'exponential'` | `min`, `max`, `factor` (default `2`) | `min`, then each one `factor` times longer, up to `max` |
| `'linear'` | `interval` | `interval`, twice `interval`, three times `interval`, ... |
| `'fixed'` | `interval` | Always `interval` |
| `'series'` | `intervals`, such as `['1m', '5m', '15m']` | One after another. The last one repeats |
| `'cron'` | `expression`, such as `'0 * * * *'` | Until the next time that matches |

Times are strings with a unit, such as `'500ms'`, `'10s'`, `'5m'` or `'1h'`. The cron expression has no `CRON ` prefix here, unlike in a cron task, and it uses the time zone from `cronExpressionParserOptions`.

The limits are the same for all types:

| Option | Default | Meaning |
| :--- | :--- | :--- |
| `maxAttempts` | `5`, or no limit if `maxDuration` is set | Runs in total, including the first one. `-1` is no limit |
| `maxDuration` | no limit | Give up when this time has passed since the first error |
| `resetRetriesOnDataChange` | `true` | A change to a watched field starts the count from zero |

With both limits, the one that is reached first applies. `maxDuration` is checked when a run has failed, so the last run can start up to one pause later. Each pause can be up to about 10 seconds longer than it says, because a worker has to find the task.

Here are two more examples. The first one tries four times and then gives up; the second one never gives up:

```typescript
retryPolicy: { type: 'series', intervals: ['1m', '5m', '15m'], maxAttempts: 4 }
retryPolicy: { type: 'fixed', interval: '1h', maxAttempts: -1 }
```

## When the document changes in the meantime {#when-the-document-changes-meanwhile}

A change to a watched field is new work, so the task runs for the new state after its `debounce`, with all its attempts.

With `resetRetriesOnDataChange: false`, the count and the time of the first error stay until a run succeeds. Use it when a changed document fails for the same reason as before. If the limit is already used up, each change still gets one run.

## Retry a failed task by hand

A `failed` task keeps its last error and its last runs. After you have fixed the cause, run it again from the [dashboard](../dashboard.md) or with [`retryReactiveTasks()`](./management.md):

```typescript
import { retryReactiveTasks } from 'mongodash';

const { modifiedCount } = await retryReactiveTasks({ task: 'sync-order-to-erp', status: 'failed' });
console.log(`${modifiedCount} tasks will run again`);
```

Each of them has all its attempts again, and `maxDuration` counts from its next error.

## Runs that never finish

A run can end without a result: the process crashes or is killed, or the handler blocks the event loop for longer than the lock lasts. The lost run counts as an attempt, because Mongodash counts when a worker claims the task.

While attempts are left, another worker runs the task again after the lock has expired, and `onInfo` gets the event `CODE_REACTIVE_TASK_RUN_LOST`. When no attempt is left, the task becomes `failed` without another run. Its `lastError` then starts with `Abandoned:`. This stops a document that kills every process that touches it.

Four things follow from this:

- Use at least 2 attempts. With `maxAttempts: 1`, a crash makes the task `failed`, perhaps before your handler has started.
- With `maxAttempts: -1` or with `maxDuration` alone, lost runs have no limit. Set an alert on `CODE_REACTIVE_TASK_RUN_LOST` then.
- A crash costs an attempt of every task that was running in the process, not only of the one that caused it.
- A change to a watched field during a lost run always gets its own run, even if no attempt is left. A handler that changes a watched field of its own document and then kills its process is therefore repeated without end. Leave such fields out of the `watchProjection`.

To run the abandoned tasks again after you have fixed the crash:

```typescript
import { retryReactiveTasks } from 'mongodash';

await retryReactiveTasks({ status: 'failed', errorMessage: '^Abandoned:' });
```
