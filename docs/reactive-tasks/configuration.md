# Configuration & API

## Task Options

When defining a task via `reactiveTask`,

```typescript
await reactiveTask({
    task: 'process-order',
    collection: 'orders',
    // ...
});
```

you can use the following options:

| Option | Type | Description |
| :--- | :--- | :--- |
| `task` | `string` | **Required**. Primary Unique Identifier. <br/> **⚠️ Do NOT change** after deployment, otherwise all existing tasks will be re-executed as new tasks (Double Execution risk). |
| `collection` | `string \| Collection` | **Required**. The MongoDB collection to watch. It must be in the default database of the connection. |
| `handler` | `(context) => Promise<void>` | **Required**. Async function to process the task. Use `context.getDocument()` to get the document. |
| `filter` | `Document` | Query as in `find()`, e.g. `{ status: 'pending' }`. An aggregation expression goes inside `$expr`, e.g. `{ $expr: { $lte: ['$dueAt', '$$NOW'] } }`. See [Filters](./guides.md#filters). |
| `watchProjection` | `Document` | MongoDB Projection. Task only re-triggers if the projected result changes. If you change the order of the fields, the task can run once more for each document at its next change. Supports inclusion `{ a: 1 }` and computed fields. Exclusion style (`{ a: 0 }`) is rejected, as are keys with `__proto__`, `constructor` or `prototype` path segments. |
| `debounce` | `number \| string` | How long to wait after a change (ms or duration string). Every further change starts the wait again. Default: `1000`. Useful to group rapid updates. |
| `retryPolicy` | `RetryPolicy` | Configuration for retries on failure. See [Retry Policy](./policy-retry.md). |
| `cleanupPolicy` | `CleanupPolicy` | Configuration for automatic cleanup of orphaned task records. See [Cleanup Policy](./policy-cleanup.md). |
| `executionHistoryLimit` | `number` | An integer. Number of past execution entries to keep in `_tasks` doc. Default: `5`. |
| `evolution` | `EvolutionConfig` | Configuration for handling task logic updates (versioning, reconciliation policies). See [Task Evolution](./evolution.md). |

`reactiveTask` throws when an option has a value that cannot work, for example a mistyped operator in the `filter` or an unknown `cleanupPolicy.deleteWhen`. See also [the filters that are refused](./guides.md#filters-that-are-refused). An unknown option is ignored. [`onInfo`](../error-handling.md#oninfo) reports it once for each task, with the code `CODE_REACTIVE_TASK_UNKNOWN_OPTIONS`.

MongoDB checks the `filter` and the `watchProjection` during the registration. If the database is not reachable at that moment, `startReactiveTasks()` runs the check. A task that fails it there is left out, the error goes to `onError`, and the other tasks start. If the check is not possible at the start either, the tasks start without it, and mongodash repeats it in the background until it has run; a task that fails it then is taken out in the same way.

## Advanced Initialization

You can customize the scheduler behavior via `init`:

```typescript
await init({
    uri: '...',
    
    // Instance ID: Identifier for this scheduler instance.
    // Used for leader election, metrics aggregation, and debugging.
    // If not provided, a random ObjectId hex string will be generated.
    // It must be DIFFERENT in every running process, see below.
    instanceId: `worker-${process.env.HOSTNAME}-${process.pid}`,
    
    // Concurrency: Number of parallel workers on the *current instance* (default: 5)
    // Total system concurrency = (reactiveTaskConcurrency * number of instances)
    // Set to 0 to run no workers on this instance - the planner and leader
    // election still run, so it can act as a planner-only instance.
    reactiveTaskConcurrency: 10,
    
    // Globals Collection: Used for coordination and leadership (default: '_mongodash_globals')
    globalsCollection: 'my_custom_globals',
    
    // Filter: Run ONLY specific tasks on this instance (e.g. for scaling or time-based windows).
    // This function is called in every poll cycle for every registered task.
    // Example: Time-Based Filtering (e.g. only run 'nightly-job' during night hours)
    reactiveTaskFilter: ({ task }) => {
        if (task === 'nightly-job') {
             const hour = new Date().getHours();
             return hour >= 0 && hour < 6; // Only process between 00:00 - 06:00
        }
        return true; // Process all other tasks normally
    },
    
    // Caller: Wrap execution to add context, logging, or error handling.
    // Example: Generating a Correlation ID for distributed tracing
    reactiveTaskCaller: async (taskFn) => {
        const correlationId = crypto.randomUUID();
        return AsyncContext.run({ correlationId }, async () => {
             console.log(`[${correlationId}] Starting task...`);
             try {
                 await taskFn();
                 console.log(`[${correlationId}] Task finished.`);
             } catch (e) {
                 console.error(`[${correlationId}] Task failed:`, e);
                 throw e;
             }
        });
    },
    
    // Prometheus metrics, off by default. See the Monitoring page.
    monitoring: {
        enabled: true,
        pushIntervalMs: 60000
    },
    
    // Cleanup Interval: How often to run periodic cleanup of orphaned tasks.
    // Accepts duration strings ('24h'), milliseconds, or cron expressions ('CRON 0 3 * * *').
    // Default: '24h'
    reactiveTaskCleanupInterval: '24h',

    // Visibility Timeout: How long (in ms) a task stays locked when its process dies.
    // After that, another worker runs the task again. While the handler runs,
    // the lock is renewed, so a handler can take longer than this.
    // Default: 60000 (1 minute)
    visibilityTimeoutMs: 60000
});
```

> [!CAUTION]
> **`instanceId` must be unique for every running process.** When two processes have the same `instanceId`, the one that starts later takes the lead away from the other one, and their metrics overwrite each other. Do not use a constant or only the name of the app. If you do not need readable names, leave the option out.

The polling, the batching and the leader lock (30 seconds, renewed every 10 seconds) have no options.
