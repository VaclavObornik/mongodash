---
description: Prometheus metrics for reactive tasks, which instances to scrape, the alerts you need, a Grafana dashboard, and events for cron tasks.
---

# Metrics and alerts

Mongodash counts the runs, failures and retries of your reactive tasks, measures how long tasks wait, and gives the numbers to Prometheus. With them you notice that tasks fail, that they are late, or that no instance plans them. Cron tasks have no metrics, but they send [events](#cron-tasks) that you can count yourself.

## Turn the metrics on

Install a Prometheus client. With Node.js 22, 24, or 26 and newer, use `@prometheus-io/client`. It is the new name of `prom-client`, which is deprecated on npm but still the right one for Node.js 20.

```bash
npm install @prometheus-io/client
```

Then turn monitoring on in `init()`, and give Prometheus an address in your app:

```typescript
import * as client from '@prometheus-io/client'; // or 'prom-client'
import express from 'express';
import { getPrometheusMetrics, init, startReactiveTasks } from 'mongodash';

await init({
    uri: 'mongodb://localhost:27017/shop',
    monitoring: { enabled: true, client },
});

const app = express();
app.get('/metrics', async (req, res) => {
    const registry = await getPrometheusMetrics();
    if (!registry) {
        res.status(503).send('Monitoring is off, or the reactive tasks have not been started.');
        return;
    }
    res.set('Content-Type', registry.contentType);
    res.end(await registry.metrics());
});
app.listen(3000);

await registerTasks(); // your calls of reactiveTask()
await startReactiveTasks();
```

`getPrometheusMetrics()` returns `null` until `startReactiveTasks()` has been called, and always if monitoring is off. That has been the default since 3.0; in 2.x, monitoring was on.

## Scrape one instance or all of them

The option `scrapeMode` must fit the way Prometheus reaches your app.

| | `'cluster'` (default) | `'local'` |
| :--- | :--- | :--- |
| Prometheus scrapes | one instance, whichever answers | every instance |
| Runs, durations, errors | totals of all instances, kept in MongoDB | what this instance has counted since its start |
| Queue depth and lag | in every answer | only in the answer of the leader |
| After a restart | the totals stay | the counters begin at 0 |

Choose `'local'` if Prometheus finds every process on its own, as it usually does with pods in Kubernetes. Choose `'cluster'` if it knows only one address, for example a load balancer.

A wrong choice gives wrong numbers. In the `'cluster'` mode every instance answers with the same totals, so if Prometheus scrapes all of them, `sum()` and the Grafana dashboard count everything several times. In the `'local'` mode behind a load balancer, each scrape reaches a different instance, and the counters jump up and down.

Every instance that starts reactive tasks needs `enabled: true` and the same mode. The runs of an instance without it are missing from the totals. If such an instance becomes the leader, the queue depth and the lag are missing too.

## Alerts

| Alert | What it means | What to do |
| :--- | :--- | :--- |
| Any call of [`onError`](../error-handling.md) | A run has failed, or Mongodash itself has a problem. | Read the text of the error. |
| `reactive_tasks_queue_depth{status="failed"} > 0` | Tasks have used up their attempts and do not run again on their own. | Fix the cause, then [retry them](./management.md). |
| `reactive_tasks_global_lag_seconds > 300` | Tasks wait too long. | Look for slow or hanging handlers, or raise `reactiveTaskConcurrency`. |
| `reactive_tasks_change_stream_lag_seconds > 60` | The leader does not get the changes or cannot save them, so new changes start no tasks. | Look for errors of the leader and for a slow database. |
| `absent(reactive_tasks_change_stream_lag_seconds)` | There is no leader, so nobody plans tasks. | Check that your instances run and call `startReactiveTasks()`. |

Let the last three conditions be true for some minutes before they wake somebody up. After a crash of the leader, for example, it takes up to about 40 seconds until another instance takes over.

The right limit for the lag depends on your tasks. A task that waits for its next attempt or has deferred itself still counts as waiting. With the default retry policy the attempts take about 2.5 minutes, so 300 seconds leaves room for them. Longer pauses need a higher limit.

Do not use `absent()` with the queue depth or the task lag, because these two are also missing when there is nothing to count.

## Available metrics

| Metric | Type, labels | Meaning |
| :--- | :--- | :--- |
| `reactive_tasks_duration_seconds` | histogram: `task_name`, `status` | How long the runs took. `status` is `success` or `failed`. |
| `reactive_tasks_retries_total` | counter: `task_name` | Runs after the first attempt. |
| `reactive_tasks_queue_depth` | gauge: `task_name`, `status` | Number of task records in each [status](./core-concepts.md#statuses). |
| `reactive_tasks_global_lag_seconds` | gauge: `task_name` | How long the oldest `pending` task has been waiting since it was due. |
| `reactive_tasks_change_stream_lag_seconds` | gauge | How far the leader is behind the changes in the database. |
| `reactive_tasks_last_reconciliation_timestamp_seconds` | gauge | When the leader last found that no [scan](./reconciliation.md) is missing. |
| `reactive_tasks_leader_elections_total` | counter | How often an instance has become the leader. |
| `reactive_tasks_lock_lost_total` | counter: `task_name` | Runs that lost their lock, so the task may have run twice at the same time. |
| `reactive_tasks_stream_errors_total` | counter | Interruptions of the change stream, for example lost connections. |
| `reactive_tasks_flush_failures_total` | counter | How often planned tasks could not be stored and the change stream started again. |

Every run that succeeds or fails adds one value to the duration. A skipped run counts as `success`, and a run that called `deferCurrent()` adds nothing. If a transaction aborts and the handler throws, the run counts as `failed`. The largest bucket of the histogram is 10 seconds, so a quantile cannot show how much longer a run took; use the average for slow handlers.

The queue depth counts `pending`, `processing`, `processing_dirty`, `completed` and `failed` records. The `completed` ones stay in it until the [cleanup](./policy-cleanup.md) deletes the record, which by default happens only after its document has been deleted.

The task lag counts from the time when the task was due for the latest change to its document, or for the latest retry by hand. If you removed a task from the code while another one still uses the same collection, the old records count too, and the lag of a `pending` one never stops growing. Delete them, for example with `db.orders_tasks.deleteMany({ task: 'old-name' })`.

A change stream lag of up to about 20 seconds is normal when nothing is written. The leader checks for missing scans at each of its starts, so the time of the last reconciliation also moves when there was nothing to scan.

If the number of elections grows quickly, the leader changes often, which points to a slow database or a bad network. A slow handler alone never loses its lock, because the lock is renewed. If `reactive_tasks_lock_lost_total` grows, look for a handler that blocks the event loop, or for a database that did not answer for longer than [`visibilityTimeoutMs`](../reference/init-options.md). A filter expression that fails on a document is counted nowhere; it goes to `onError`.

A gauge without a value is missing from the output, so it never shows a misleading 0. The queue depth and the task lag are missing when there is nothing to count, the last reconciliation until the first scan has ended, and the change stream lag until the leader has saved its first position.

## How fresh the numbers are

In the `'local'` mode an instance answers with its current counts. In the `'cluster'` mode the totals are in the database, and each instance adds its new counts every minute (`pushIntervalMs`), before it answers a scrape, and when it stops. The counts of the other instances are therefore up to a minute old, and a process that crashes loses what it has counted since its last save.

These totals never go down, not even after a deploy. Use `rate()` or `increase()`, because an alert on the raw number, such as "more than 10 failures", would never stop.

Only the leader measures the queue depth, the two lags and the last reconciliation. If another instance answers in the `'cluster'` mode, you get the values that the leader saved last. They disappear from the output when no leader has saved any for two intervals, 2 minutes by default. This also happens for a moment if one save takes longer than that.

If the totals cannot be read, the output is empty, Prometheus shows a gap, and `onError` gets the error. A save that hangs is reported there too.

The totals of a removed task stay. To start all totals from zero, delete the document `reactive_tasks_metrics_registry` from the collection `_mongodash_globals`, or from your own `globalsCollection`.

## Load on the database

The queue depth and the task lag cost a query over all task records. The leader runs it with every scrape that it answers, and in the `'cluster'` mode also with every save. With millions of records this is a noticeable load.

Keep the [cleanup](./policy-cleanup.md) on, so that old records do not accumulate. If the load is still too high, scrape less often and raise `pushIntervalMs`; in the `'local'` mode only the scrape interval matters. By default these queries go to a secondary if there is one. If the query gets no reply for 30 seconds, it is sent once more. Then `onError` gets an error, and the last values stay.

## Configuration

The options below belong to `monitoring` in `init()`. An unknown option throws.

| Option | Default | Allowed values |
| :--- | :--- | :--- |
| `enabled` | none, required | `true` or `false`. A string such as `'true'` throws. |
| `client` | the installed package | The whole module `@prometheus-io/client` (0.16 or newer) or `prom-client` (14 or newer). |
| `scrapeMode` | `'cluster'` | `'cluster'` or `'local'` |
| `pushIntervalMs` | `60000` | Milliseconds between two saves, from 1. Used only in the `'cluster'` mode. |
| `readPreference` | `'secondaryPreferred'` | `'primary'`, `'primaryPreferred'`, `'secondary'`, `'secondaryPreferred'` or `'nearest'` |

`readPreference` applies to the queries behind the queue depth, the lags and the last reconciliation. The totals always come from the primary.

### Which client is used

Pass your client in the option `client`, as in the first example. Mongodash then uses exactly this module. Without the option it looks for an installed package, `@prometheus-io/client` first and then `prom-client`, and another dependency may have brought in either of them. `npm ls @prometheus-io/client prom-client` shows what you have. Version 2.x preferred `prom-client`.

If monitoring is on and no usable client is found, `startReactiveTasks()` reports it to `onError` and the metrics stay off. Your tasks run as usual.

The metrics are the same with both packages. Instances with different ones can work together, so you can change the package in a rolling deploy. Webpack warns that it cannot find the package that you did not install, even if you pass `client`. You can ignore this warning.

## Merge with your own metrics

`getPrometheusMetrics()` returns a real `Registry` of your client. Its TypeScript type has only `contentType` and `metrics()`, because Mongodash does not know which client you use. Pass the type of your client to get the rest:

```typescript
import { register, Registry } from '@prometheus-io/client'; // or 'prom-client'
import { getPrometheusMetrics } from 'mongodash';

async function getAllMetrics() {
    const taskRegistry = await getPrometheusMetrics<Registry>();
    return taskRegistry ? Registry.merge([register, taskRegistry]) : register;
}
```

Merge again for every scrape. `Registry.merge()` accepts registries of both packages, but TypeScript cannot check that the type you pass belongs to the package that Mongodash uses.

Your own metrics describe one process, so Prometheus has to scrape every instance to see them. Use `scrapeMode: 'local'` with a merged route.

## Cron tasks

Cron tasks have no Prometheus metrics of their own. They send events to `onInfo`, and you can count these:

```typescript
import { Counter, Gauge } from '@prometheus-io/client';
import { CODE_CRON_TASK_FAILED, CODE_CRON_TASK_FINISHED, init } from 'mongodash';

const runs = new Counter({ name: 'cron_task_runs_total', help: 'Finished runs of cron tasks.', labelNames: ['task_id', 'status'] });
const duration = new Gauge({ name: 'cron_task_last_duration_seconds', help: 'Duration of the last run.', labelNames: ['task_id'] });

await init({
    uri: 'mongodb://localhost:27017/shop',
    onInfo: (info) => {
        if (info.code !== CODE_CRON_TASK_FINISHED && info.code !== CODE_CRON_TASK_FAILED) return;

        const task_id = String(info.taskId);
        runs.inc({ task_id, status: info.code === CODE_CRON_TASK_FINISHED ? 'success' : 'failed' });
        duration.set({ task_id }, Number(info.duration) / 1000);
    },
});
```

Both metrics are in the default registry of the client, so the merged route above includes them. Your `onInfo` replaces the default one, which prints every event to the console. [Events of onInfo](../reference/events.md) lists all codes and their fields.

The error of a failed cron task also goes to `onError`, but without the id of the task. The id is in the event `CODE_CRON_TASK_FAILED`, together with the text of the error in `reason`.

A task that does not run at all sends no event. To notice that, ask [`getCronTasksList()`](../cron-tasks.md#list-cron-tasks) from time to time: a `nextRunAt` far in the past while the `status` is not `running` means that no instance runs the task.

## Grafana dashboard

The package contains a dashboard for Grafana, "Reactive Tasks - System Overview". It shows the lag, the queue, the number and the duration of the runs, the failures and the retries. Import the file `node_modules/mongodash/grafana/reactive_tasks.json` into Grafana and choose your Prometheus data source at the top of the dashboard.
