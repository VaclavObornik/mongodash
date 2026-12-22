# Retry Policy

You can configure the retry behavior using the `retryPolicy` option.

Without this option, a task has 5 attempts. The pauses between them are 10, 20, 40 and 80 seconds.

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
| **`fixed`** | `interval` | **Required** | Delay between retries (e.g., `'10s'`). |
| **`linear`** | `interval` | **Required** | Base delay multiplied by `attempt` number. |
| **`exponential`** | `min` | **Required** | Delay before the first retry (duration string or ms). |
| **`exponential`** | `max` | **Required** | The longest delay (duration string or ms). In JavaScript you can leave it out, and the delay then grows without a limit. |
| **`exponential`** | `factor` | `2` | Multiplication factor per attempt. |
| **`series`** | `intervals` | **Required** | Array of fixed delays (e.g., `['1m', '5m', '15m']`). |
| **`cron`** | `expression` | **Required** | Standard cron string for scheduling retries, for example `'0 * * * *'`. Write it without the `CRON ` prefix that [cron tasks](../cron-tasks.md) need. In JavaScript you can leave it out, and the task then tries again every minute. |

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

A manual retry of a `failed` task gives it **exactly one attempt**. This is true for [`retryReactiveTasks`](./management.md#retrying-tasks), for the dashboard and for the [evolution policies](./evolution.md) `reprocess_failed` and `reprocess_all`.

They do not reset the attempt count. When the attempt fails, the limit is already used up, so the task is `failed` again at once.

A change of a watched field starts a new count, so the task has all its attempts again.
