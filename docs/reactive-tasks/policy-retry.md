# Retry Policy

You can configure the retry behavior using the `retryPolicy` option.

Without this option, a task has 5 attempts. The pauses between them are 10, 20, 40 and 80 seconds. Each pause can be [up to about 10 seconds longer](./core-concepts.md#when-a-task-starts).

So a task gives up **about 2.5 minutes after its first error**, plus the time of the runs. Then it is `failed` and waits for a change of its document or for [a retry by hand](#retrying-a-failed-task-by-hand). If the service that your handler calls can be down for longer, set a policy with a longer time, such as the first example below.

## General Options

| Option | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `type` | `string` | **Required** | `'fixed'`, `'linear'`, `'exponential'`, `'series'`, or `'cron'` |
| `maxAttempts` | `number` | `5`* | Maximum total attempts (use `-1` for unlimited). |
| `maxDuration` | `string` | `undefined` | Stop retrying if elapsed time since the **first failure** in the current sequence exceeds this value. |
| `resetRetriesOnDataChange` | `boolean` | `true` | Reset attempt count if the source document changes. |

*\* If `maxDuration` is specified, `maxAttempts` defaults to unlimited.*

With `resetRetriesOnDataChange: false`, a change of the document does not reset the count or the time of the first failure. A success does. The change still runs the task, but it adds no new retries: when the limit is already used up, the task runs once for the change, and it is marked as `failed` again if that run fails.

### Policy Specific Settings

| Policy | Property | Default | Description |
| :--- | :--- | :--- | :--- |
| **`fixed`** | `interval` | **Required** | Delay between retries ([duration string](../cron-tasks.md#valid-values-for-interval-argument) or ms), for example `'10s'`. |
| **`linear`** | `interval` | **Required** | Base delay multiplied by `attempt` number. |
| **`exponential`** | `min` | **Required** | Delay before the first retry (duration string or ms). |
| **`exponential`** | `max` | **Required** | The longest delay (duration string or ms). |
| **`exponential`** | `factor` | `2` | Multiplication factor per attempt. |
| **`series`** | `intervals` | **Required** | Array of fixed delays (e.g., `['1m', '5m', '15m']`). |
| **`cron`** | `expression` | **Required** | Standard cron string for scheduling retries, for example `'0 * * * *'`. Write it without the `CRON ` prefix that [cron tasks](../cron-tasks.md) need. The time zone is the same as [for cron tasks](../cron-tasks.md#valid-values-for-interval-argument). |

### Examples

```typescript
// 1. Give up after 24 hours (infinite attempts within that window)
retryPolicy: {
    maxDuration: '24h',
    type: 'exponential',
    min: '10s',
    max: '1h'
}

// 2. Exact retry ladder (try after 1m, then 5m, then 15m, then fail)
retryPolicy: {
    maxAttempts: 4, // 1st run + 3 retries
    type: 'series',
    intervals: ['1m', '5m', '15m']
}

// 3. Series with last interval reuse
// Sequence: 1m, 5m, 5m, 5m ... (last one repeats)
retryPolicy: {
    maxAttempts: 10,
    type: 'series',
    intervals: ['1m', '5m']
}

// 4. Permanent retries every hour
retryPolicy: {
    maxAttempts: -1,
    type: 'fixed',
    interval: '1h'
}
```

## Retrying a failed task by hand

A retry by hand starts a new count, like a change of a watched field. The task has **all its attempts again**, and `maxDuration` counts from its next error. The last error and the history stay in the record.

This is true for [`retryReactiveTasks`](./management.md#retrying-tasks), for the [dashboard](../dashboard.md#what-a-retry-does) and for the [evolution policies](./evolution.md) `reprocess_failed` and `reprocess_all`.

Fix the cause before you retry many tasks. A task that still fails makes all its attempts again before it is `failed`.

## Runs that never finish

A run can end without a result: the process crashes, is killed, or loses the database for longer than the lock lasts. A handler that blocks the event loop for longer than the lock (1 minute by default, `visibilityTimeoutMs`) looks the same, although it finishes: while it blocks, nothing can renew the lock. Such a run counts as an attempt too.

- If an attempt is left, another worker runs the task again after the lock expires. The lost run is a `failed` entry in `executionHistory`, and `onInfo` gets the event `CODE_REACTIVE_TASK_RUN_LOST`. Alert on this event when you use `maxAttempts: -1`: a handler that kills its process repeats without a limit.
- If `maxAttempts` is used up, the task is marked as `failed` without another run. Its `lastError` starts with `Abandoned:`, and `onError` and the metrics report it like any other failure. Its `attempts` are one higher than the number of runs.
- If the document changed during the lost run, the task runs once more for the new data.

A crash costs an attempt of **every** task that ran in the process at that moment, not only of the one that caused it. So a document that kills its process again and again can use up the attempts of the tasks that run beside it.

The attempt is counted when a worker takes the task, a moment before the handler starts. When the process dies in between, the attempt is used up, although the handler did not run. When only the connection is lost, or the database does not confirm in time, the worker gives the task back and no attempt is used up.

So do not use `maxAttempts: 1`: when the process dies, the task is `failed`, perhaps without a single run. Use at least 2. Also call `stopReactiveTasks()` before the process exits, so that running tasks can finish.

Lost runs have no limit in these cases:

- `maxAttempts: -1`, or `maxDuration` alone.
- The handler changes a watched field of its own document and then its process stops. Every change of the document gets its own run, also with `resetRetriesOnDataChange: false`. Leave such fields out of the `watchProjection`.

To run abandoned tasks again:

```typescript
import { retryReactiveTasks } from 'mongodash';

await retryReactiveTasks({ status: 'failed', errorMessage: 'Abandoned:' });
```
