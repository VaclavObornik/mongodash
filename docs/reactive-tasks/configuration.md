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
| `filter` | `Document` | Standard Query (e.g., `{ status: 'pending' }`) OR Aggregation Expression (e.g., `{ $eq: ['$status', 'pending'] }`). Not every query operator is supported, and some behave differently than in `find()`. See [Filter syntax](./guides.md#filter-syntax). |
| `watchProjection` | `Document` | MongoDB Projection. Task only re-triggers if the projected result changes. If you change the order of the fields, the task can run once more for each document at its next change. Supports inclusion `{ a: 1 }` and computed fields. Exclusion style (`{ a: 0 }`) is rejected, as are keys with `__proto__`, `constructor` or `prototype` path segments. |
| `debounce` | `number \| string` | How long to wait after a change (ms or duration string). Every further change starts the wait again. Default: `1000`. Useful to group rapid updates. |
| `retryPolicy` | `RetryPolicy` | Configuration for retries on failure. See [Retry Policy](./policy-retry.md). |
| `cleanupPolicy` | `CleanupPolicy` | Configuration for automatic cleanup of orphaned task records. See [Cleanup Policy](./policy-cleanup.md). |
| `executionHistoryLimit` | `number` | Number of past execution entries to keep in `_tasks` doc. Default: `5`. |
| `evolution` | `EvolutionConfig` | Configuration for handling task logic updates (versioning, reconciliation policies). See [Task Evolution](./evolution.md). |

`reactiveTask` throws when a value would stop all the tasks, for example when the `filter` has a mistyped operator. An unknown option is ignored. [`onInfo`](../error-handling.md#oninfo) reports it once for each task, with the code `CODE_REACTIVE_TASK_UNKNOWN_OPTIONS`.

MongoDB checks the `filter` and the `watchProjection` during the registration. If the database is not reachable at that moment, `startReactiveTasks()` runs the check. A task that fails it there is left out, the error goes to `onError`, and the other tasks start. If the check is not possible at the start either, the tasks start without it, and mongodash repeats it in the background until it has run; a task that fails it then is taken out in the same way.

### Filters that are not read as written

2.x translates a filter in its own way, and some filters do not get the meaning that they seem to have. A change of the meaning would change the matching documents of a running app, so **2.x keeps it** and reports the filter once at registration through [`onError`](../error-handling.md#onerror). **Version 3.0 will read filters exactly as `find()` does.**

| Filter | What 2.x does | Write this instead |
| :--- | :--- | :--- |
| `{ $or: [{ status: 'paid' }, { $gt: ['$amount', 5] }] }`: an expression next to a query | The query part is not checked and counts as true. | `{ $or: [{ status: 'paid' }, { $expr: { $gt: ['$amount', 5] } }] }` |
| `{ $not: [{ status: 'paid' }] }`: `$not` with a list | Mostly, every document matches. | `{ $not: { status: 'paid' } }` |
| `{ $not: { amount: { $mod: [4, 2] } } }`: an unsupported operator of a field under `$not` | The fields are not checked. | `{ $ne: [{ $mod: ['$amount', 4] }, 2] }` |
| `{ $and: { status: 'paid' } }`: `$and` or `$or` without a list | Every document matches. | `{ $and: [{ status: 'paid' }] }` |
| `{ $expr: false }` | Every document matches. | `{ $expr: { $literal: false } }` |
| `{ $and: [false, { status: 'paid' }] }`: `false`, `null` or `0` in the place of a condition | It counts as true. | `{ $and: [{ $expr: false }, { status: 'paid' }] }` |
| `{ status: { $in: [/^act/] } }`, or `$gt` and `$gte` with a regular expression | The regular expression never matches. | `{ status: /^act/ }` |
| `{ status: { $nin: [/^act/] } }`, or `$ne`, `$lt` and `$lte` with a regular expression | The condition matches every document. | `{ $nor: [{ status: /^act/ }] }` |
| `{ status: 'paid', role: { $in: 'admin' } }`: `$in` or `$nin` without a list, next to another condition | **All the tasks stop** when MongoDB has to check it for a document. Without another condition, `reactiveTask` throws. | `{ status: 'paid', role: { $in: ['admin'] } }` |
| `{ n: { $type: 'number' } }`, `2` or a list | The condition never matches. | `{ $isNumber: '$n' }`, or `$or` with one type name in each condition |
| `{ tags: { $size: 1.5 } }`: anything else than a non-negative integer | The condition never matches. | |
| `{ email: /$|x/ }`: a pattern that starts with `$`, and a `BSONRegExp` as the value | The condition never matches. | `{ email: { $regex: /$|x/ } }` |
| `{ $eq: ['$$ROOT.status', 'paid'] }`: `$$ROOT`, `$$CURRENT` or `$getField` without `input` | A change is compared with the change event and not with the document, so it is missed. A [reconciliation](./reconciliation.md) finds the document. | `{ $eq: ['$status', 'paid'] }` |
| `{ currency: { $eq: { $const: '$usd' } } }`: text that starts with `$` in `$const` | A change is compared with another text, so it is missed. | `{ currency: { $eq: { $literal: '$usd' } } }` |

### Options that are only reported

These mistakes break only the task that has them. 2.x reports them through `onError`. **Version 3.0 will throw.**

| Mistake | What happens now |
| :--- | :--- |
| `cleanupPolicy` that is not an object, unknown `cleanupPolicy.deleteWhen` | The default is used. |
| `evolution.handlerVersion: NaN` | It is ignored. |
| `executionHistoryLimit` that is not an integer | The integer part is used, or the default when it is not a number. |
| `handler` that is not a function | Every run fails. |
| `collection` from another database | The task runs for the collection of the same name in the default database. |
| `collection` with an empty name, or a value without a name | The task never runs. |
| `task` that is not a string | It is used as it is. |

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
