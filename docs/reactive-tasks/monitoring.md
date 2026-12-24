# Monitoring

Mongodash provides built-in Prometheus metrics to monitor your reactive tasks.

Monitoring is off by default. To turn it on:

1. Install a Prometheus client. Either package works. Both are optional peer dependencies.
   ```bash
   npm install prom-client            # deprecated on npm, works on Node.js 20 too
   npm install @prometheus-io/client  # needs Node.js 22, 24, or 26 and newer
   ```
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
await init({
    // ...
    monitoring: {
        enabled: true,           // Required. Without it, init() throws.
        client: require('@prometheus-io/client'), // Optional, see above
        scrapeMode: 'cluster',   // 'cluster' (default) or 'local'
        pushIntervalMs: 60000,   // How often instances synchronize metrics (default: 1m). Relevant only if scrapeMode is 'cluster'.
        readPreference: 'secondaryPreferred' // 'primary', 'secondaryPreferred' etc.
    }
});
```

- **scrapeMode**:
    - `'cluster'` (Default): Returns aggregated system-wide metrics. Any instance can respond to this request (by fetching state from the DB). It aggregates metrics from all other active instances. (Recommended for Load Balancers / Heroku)
    - `'local'`: Returns local metrics for THIS instance. If this instance is the Leader, it ALSO includes Global System Metrics (Queue Depth, Lag) so they are reported exactly once in the cluster. (Recommended for K8s Pod Monitors)
- **readPreference**: Used for the database reads behind the metrics. The default `'secondaryPreferred'` keeps this load off the primary when a secondary is available.

### How Fresh the Metrics Are

This applies to the `'cluster'` mode. Each instance saves its metrics to the database every `pushIntervalMs`, and the instance that answers the scrape adds them up. If a save takes longer than the interval, the next one starts as soon as it is done. The database ends a save that runs longer than five intervals. If a save still does not end, `onError` gets one error after seven intervals. For these two limits, an interval counts as at least one second.

- **Counters and durations**: The values of the other instances can be up to one `pushIntervalMs` old. An instance saves its values a last time when it stops. A stopped instance stays in the sums for 20 intervals (20 minutes by default). Then its values are dropped and the sums go down. Prometheus reads this as a counter reset, so `rate()` can show a short spike.
- **Queue depth, lag and last reconciliation**: The leader measures these. If the leader answers the scrape, the values are fresh. If another instance answers, you get the last values the leader saved.
- **No leader**: Saved leader values are used for two intervals (2 minutes by default). After that these gauges are missing from the output until a leader saves new ones. This also happens for a moment when one save takes longer than two intervals. Use `absent()` in Prometheus to get an alert for it.

## Retrieving Metrics

Expose the metrics endpoint (e.g., in Express):

```typescript
import { getPrometheusMetrics } from 'mongodash';

app.get('/metrics', async (req, res) => {
    const registry = await getPrometheusMetrics();
    
    if (registry) {
        res.set('Content-Type', registry.contentType);
        return res.end(await registry.metrics());
    }
    
    res.status(503).send('Monitoring disabled');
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

The system exposes the following metrics with standardized labels:

| Metric Name | Type | Labels | Description |
| :--- | :--- | :--- | :--- |
| `reactive_tasks_duration_seconds` | Histogram | `task_name`, `status` | Distribution of task processing time. `status` is `success` or `failed`. Each execution records exactly one sample. For a transactional `markCompleted({ session })`, the success sample is held back until the handler returns - i.e. until the transaction has actually committed. If the transaction aborts, only the retry's outcome is recorded, not a success. |
| `reactive_tasks_retries_total` | Counter | `task_name` | Total number of retries attempted. |
| `reactive_tasks_queue_depth` | Gauge | `task_name`, `status` | Current number of tasks in the queue, grouped by status (`pending`, `processing`, `processing_dirty`, `completed`, `failed`). `completed` records stay in this count until the cleanup policy removes them. |
| `reactive_tasks_global_lag_seconds` | Gauge | `task_name` | Age of the oldest `pending` task, measured from `dueAt`. This ensures deferred tasks still reflect their true waiting time. |
| `reactive_tasks_change_stream_lag_seconds` | Gauge | *none* | Time difference between now and the last processed Change Stream event. |
| `reactive_tasks_last_reconciliation_timestamp_seconds` | Gauge | *none* | Timestamp when the last full reconciliation (recovery) finished. |
| `reactive_tasks_leader_elections_total` | Counter | *none* | Number of times this instance became leader. A high rate indicates leader flapping (clock skew, slow heartbeats, network partitions). |
| `reactive_tasks_lock_lost_total` | Counter | `task_name` | Number of tasks whose execution lock was stolen by another worker (detected via CAS). A non-zero value means work was duplicated; usually a signal to increase `visibilityTimeoutMs` or investigate slow handlers. |
| `reactive_tasks_stream_errors_total` | Counter | *none* | Number of change-stream errors observed by this instance (disconnects, oplog lost, etc.). |
| `reactive_tasks_flush_failures_total` | Counter | *none* | Number of planner batches that failed and required a stream restart. Distinct from stream errors: the DB was reachable but the upsert pipeline rejected a batch. An expression that fails on a document is not counted here: it needs no restart, and `onError` reports it. |

> [!NOTE]
> All new counters are **per-instance** (exported via the instance's local registry). In `cluster` mode they are summed across instances at scrape time; in `local` mode each instance reports its own value.

> [!NOTE]
> **Queue-depth / lag metrics scan the tasks collection.** The gauges
> (`reactive_tasks_queue_depth`, `reactive_tasks_global_lag_seconds`) are
> computed by the leader with an aggregation over the whole `[collection]_tasks`
> collection each push interval (default 60s) and on each cluster-mode scrape.
> That grouping is not index-covered, so on collections that retain millions of
> records the periodic scan adds proportional load on the queried replica. Keep
> the cleanup policy active so terminal records don't accumulate, and increase
> `monitoring.pushIntervalMs` (and scrape interval) if the scan cost becomes
> significant.

## Grafana Dashboard

A comprehensive **Grafana Dashboard** ("Reactive Tasks - System Overview") is included with the package.

It provides real-time visibility into:
- System Health & Global Lag
- Throughput & Latency Heatmaps
- Queue Depth & Composition
- Error Rates & Retries

You can find the dashboard JSON file at:
`node_modules/mongodash/grafana/reactive_tasks.json`

Import this file directly into Grafana to get started.
