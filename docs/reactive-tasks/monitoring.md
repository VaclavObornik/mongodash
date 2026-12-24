# Monitoring

Mongodash has built-in Prometheus metrics for reactive tasks. Cron tasks have no metrics, but they have [events](../cron-tasks.md#monitoring).

Monitoring is off by default. To turn it on:

1. Install a Prometheus client. This one needs Node.js 22, 24, or 26 and newer:
   ```bash
   npm install @prometheus-io/client
   ```
   With Node.js 20, install `prom-client`. It works too, but it is deprecated on npm.
2. Set `monitoring: { enabled: true }` in the [`init` options](#configuration).

## Choosing a Prometheus Client

`@prometheus-io/client` is the new name of `prom-client`. The metrics are the same with both.

- **Pass your client** (recommended): Set the `client` option. Mongodash uses exactly this module and does not look for another one.
  ```typescript
  import * as client from '@prometheus-io/client'; // or 'prom-client'

  await init({
      // ...
      monitoring: { enabled: true, client },
  });
  ```
- **Without the `client` option**: Mongodash looks for an installed package. It tries `@prometheus-io/client` first, then `prom-client`. Another dependency can bring in either of them; check with `npm ls @prometheus-io/client prom-client`.
- **No usable client**: With monitoring on, Mongodash reports one error at start through `onError` and turns monitoring off. Your tasks keep running.
- **Switching a running cluster**: You can use a rolling deploy. Instances with different packages can share one cluster.
- **webpack**: The build warns that it cannot find the package you did not install. You can ignore this warning, also with the `client` option.

## Configuration

Monitoring is configured in the initialization options under the `monitoring` key:

```typescript
import * as client from '@prometheus-io/client'; // or 'prom-client'
import { init } from 'mongodash';

await init({
    uri: '...',
    monitoring: {
        enabled: true,           // Required. Without it, init() throws.
        client,                  // Optional, see above
        scrapeMode: 'cluster',   // 'cluster' (default) or 'local'
        pushIntervalMs: 60000,   // How often the instances save their metrics (default: 1 minute). Only for the 'cluster' mode.
        readPreference: 'secondaryPreferred' // 'primary', 'secondaryPreferred' etc.
    }
});
```

- **scrapeMode**:
    - `'cluster'` (default): Every instance answers with the metrics of all instances. Use it when a scrape reaches any one of your instances, for example behind a load balancer. Do not let Prometheus scrape every instance in this mode. They all answer with the same totals, so `sum()` and the [Grafana dashboard](#grafana-dashboard) would count everything several times.
    - `'local'`: Every instance answers with what it has counted itself since its start. Only the leader adds the queue depth and the lag, so they come once. Use it when Prometheus scrapes every instance, for example every pod in Kubernetes.
- **readPreference**: For the queries behind the queue depth, the lag and the last reconciliation. The default `'secondaryPreferred'` keeps this load off the primary when a secondary is available. The totals always come from the primary.

### How Fresh the Metrics Are

This applies to the `'cluster'` mode. The database holds the totals of all instances together. Each instance adds its new counts every `pushIntervalMs`, before it answers a scrape, and when it stops. When a save hangs, `onError` reports it.

- **Counters and durations**: The counts of other instances can be up to one `pushIntervalMs` old. A total does not go down, also not after a restart or a deploy, so use `rate()` or `increase()` and not the raw value. A process that crashes loses the counts since its last save.
- **Queue depth, lag and last reconciliation**: The leader measures these. When the leader answers the scrape, they are fresh. When another instance answers, you get the last values that the leader has saved.
- **No leader**: The saved values of the leader are used for two intervals (2 minutes by default). After that these gauges are missing until a leader saves new ones. This also happens for a moment when one save takes longer than two intervals.
- **No database**: When the saved values cannot be read, the output is empty, and `onError` gets the error. Prometheus then shows a gap.

The totals of a removed task stay. To start all totals from zero, delete the document `reactive_tasks_metrics_registry` from the collection `_mongodash_globals`, or from your own `globalsCollection`.

## Retrieving Metrics

Give Prometheus an address in your app, here with Express. `getPrometheusMetrics()` returns `null` when monitoring is off, and before you call `startReactiveTasks()`.

```typescript
import { getPrometheusMetrics } from 'mongodash';

app.get('/metrics', async (req, res) => {
    const registry = await getPrometheusMetrics();
    
    if (registry) {
        res.set('Content-Type', registry.contentType);
        return res.end(await registry.metrics());
    }
    
    res.status(503).send('No metrics: monitoring is off, or the tasks have not been started');
});
```

### Using the Full Registry

`getPrometheusMetrics()` returns a real `Registry` of the client you installed. In TypeScript, its type has only `contentType` and `metrics()`, because Mongodash does not know which client you use. To call other methods, or to merge the metrics with your own registry, pass the `Registry` type of your client:

```typescript
import { getPrometheusMetrics } from 'mongodash';
import { Registry } from '@prometheus-io/client'; // or 'prom-client'

const taskRegistry = await getPrometheusMetrics<Registry>();
const registry = taskRegistry ? Registry.merge([myRegistry, taskRegistry]) : myRegistry;
```

Merge again on every scrape. `Registry.merge` works with both packages, even if the two registries come from different ones. TypeScript cannot check that the type you pass matches the package that Mongodash loaded.

## Available Metrics

| Metric Name | Type | Labels | Description |
| :--- | :--- | :--- | :--- |
| `reactive_tasks_duration_seconds` | Histogram | `task_name`, `status` | How long the runs took. `status` is `success` or `failed`. Every run that ends as a success or a failure adds one value. A run that calls `deferCurrent()` adds none. When a transaction aborts and the handler throws, the run counts as failed. |
| `reactive_tasks_retries_total` | Counter | `task_name` | Number of runs after the first attempt. |
| `reactive_tasks_queue_depth` | Gauge | `task_name`, `status` | Number of task records in each status (`pending`, `processing`, `processing_dirty`, `completed`, `failed`). `completed` records stay in this count until the cleanup policy removes them. |
| `reactive_tasks_global_lag_seconds` | Gauge | `task_name` | How long the oldest `pending` task has been waiting. It counts from the time when the task was due for the latest change of its document, or for the latest retry by hand. Deferrals and automatic retries do not start it again. |
| `reactive_tasks_change_stream_lag_seconds` | Gauge | *none* | How far the leader is behind the changes in the database. Up to about 20 seconds is normal when nothing is written. |
| `reactive_tasks_last_reconciliation_timestamp_seconds` | Gauge | *none* | When the leader last checked that no [scan](./reconciliation.md) is missing. It does this at every start, also when there is nothing to scan. |
| `reactive_tasks_leader_elections_total` | Counter | *none* | Number of times that this instance became the leader. A high rate means that the lead moves often, for example because of a slow database or a bad network. |
| `reactive_tasks_lock_lost_total` | Counter | `task_name` | Number of runs that lost their lock, so the task may have run twice. A slow handler alone does not cause it, because the lock is renewed. Look for a handler that blocks the event loop, or for a database that did not answer for longer than `visibilityTimeoutMs`. If you cannot avoid that, raise [`visibilityTimeoutMs`](./configuration.md#advanced-initialization). |
| `reactive_tasks_stream_errors_total` | Counter | *none* | Number of errors of the change stream on this instance, for example lost connections. |
| `reactive_tasks_flush_failures_total` | Counter | *none* | Number of times that this instance could not store planned tasks and started the change stream again. An expression that fails on a document is not counted here, `onError` reports it. |

In the `cluster` mode, the counters are the totals of all instances. In the `local` mode, each instance reports what it has counted since its start.

A gauge without a value is missing in the output. `reactive_tasks_queue_depth` and `reactive_tasks_global_lag_seconds` are missing when there is nothing to count. The last reconciliation is missing until the first scan has finished, and the change stream lag until the first position in the change stream is saved.

> [!NOTE]
> **The queue depth and the lag cost a query over all task records.** The leader runs it with every save in the `cluster` mode, and with every scrape that it answers, in both modes. With millions of records this is a load for the database. After 30 seconds without a reply, the query is sent once more. Then `onError` gets an error, and the last values stay. Keep the [cleanup](./policy-cleanup.md) on, so that old records do not pile up, and make the scrape interval and `pushIntervalMs` longer if you need to. In the `local` mode, only a longer scrape interval helps.

## Alerts

| Alert | What it means | What to do |
| :--- | :--- | :--- |
| Every call of [`onError`](../error-handling.md#onerror) | Something needs your attention. This includes failed runs, a lost history and tasks that nobody plans. | Read the text of the error. |
| `reactive_tasks_queue_depth{status="failed"}` grows | Tasks have used up their attempts and do not run again on their own. | Fix the cause, then [retry them](./management.md#retrying-tasks). |
| `reactive_tasks_global_lag_seconds` grows | Tasks wait too long. There are too few workers, or handlers are slow or hang. Tasks that defer themselves count too. | Check the [timeouts](./guides.md#set-your-own-timeouts) in your handlers, or raise `reactiveTaskConcurrency`. |
| `reactive_tasks_change_stream_lag_seconds` is above 60 for some minutes | The leader does not get the changes, or cannot save them. New changes do not start tasks. | Look for errors of the leader and for a slow database. |
| `absent(reactive_tasks_change_stream_lag_seconds)` for some minutes | There is no leader, so nobody plans new tasks. | Check that your instances run and call `startReactiveTasks()`. |

Do not use `absent()` with `reactive_tasks_queue_depth` or `reactive_tasks_global_lag_seconds`. They are also missing when there is nothing to do.

## Grafana Dashboard

The package contains a dashboard for Grafana, "Reactive Tasks - System Overview". It shows the lag, the queue, the number and the duration of the runs, the errors and the retries.

The file is `node_modules/mongodash/grafana/reactive_tasks.json`. Import it into Grafana and choose your Prometheus data source at the top of the dashboard.
