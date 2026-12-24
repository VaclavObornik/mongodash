# Configuration & API

## Task Options

The options of `reactiveTask()`:

| Option | Type | Description |
| :--- | :--- | :--- |
| `task` | `string` | **Required**. The name of the task. Every task needs its own. **Do not change it later**: with a new name it is a new task, and it runs again for all documents that match. |
| `collection` | `string \| Collection` | **Required**. The MongoDB collection to watch. It must be in the default database of the connection. When a task moves to another collection, give it a new name. |
| `handler` | `(context) => Promise<void>` | **Required**. Async function that does the work. It gets the document from [`context.getDocument()`](./guides.md#getdocument-safety-checks). It can run more than once for one change, see [Idempotency](./guides.md#idempotency-requirement). |
| `filter` | `Document` | The task runs only for documents that match this query. A new task also runs for all matching documents that **already exist**. The query is the same as in `find()`, e.g. `{ status: 'paid' }`. An aggregation expression goes inside `$expr`, e.g. `{ $expr: { $gt: ['$spent', '$budget'] } }`. See [Filters](./guides.md#filters). |
| `watchProjection` | `Document` | The fields that matter to the task, e.g. `{ status: 1 }`. The task runs again only when one of them changes. Without it, every change of the document counts, also [a change made by the handler](./guides.md#a-handler-that-changes-its-own-document). See [Watched fields](#watched-fields). |
| `debounce` | `number \| string` | How long to wait after a change (ms or [duration string](../cron-tasks.md#valid-values-for-interval-argument)). Every further change starts the wait again. Default: `1000`. Useful to group rapid updates. |
| `retryPolicy` | `RetryPolicy` | When to try again after an error. Default: 5 attempts within about 2.5 minutes. See [Retry Policy](./policy-retry.md). |
| `cleanupPolicy` | `CleanupPolicy` | When to delete the task records of documents that are gone. See [Cleanup Policy](./policy-cleanup.md). |
| `executionHistoryLimit` | `number` | How many of the last runs to keep in the task record. `0` keeps none. Default: `5`. |
| `evolution` | `EvolutionConfig` | What happens with existing tasks after a change of the code. See [Changing a Task](./evolution.md). |

`reactiveTask` throws when an option has a value that cannot work, for example a mistyped operator in the `filter` or an option with an unknown name. See also [the filters that are refused](./guides.md#filters-that-are-refused).

MongoDB checks the `filter` and the `watchProjection` when you register the task. If the database is not reachable then, the check runs in `startReactiveTasks()`, or later in the background. A task that fails such a late check is taken out, and `onError` gets the reason. The other tasks go on.

`reactiveTask()` also creates the indexes for the task records. When this fails, the error goes to `onError` and the task stays registered. `startReactiveTasks()` creates the indexes again, and rejects when that fails too.

### Watched fields

A `watchProjection` lists the fields that the task depends on:

```typescript
watchProjection: {
    status: 1,                     // a field
    'address.city': 1,             // a nested field
    email: { $toLower: '$email' }, // an expression, here to ignore upper and lower case
}
```

-   **The result must depend only on the document.** A constant such as `{ status: 2 }` is refused, and so are `$$NOW` and `$rand`. You cannot leave fields out with `{ a: 0 }`: list the fields that you want. The error says what is wrong.
-   **For fields in an array, watch the whole array**: `{ items: 1 }`. With `{ 'items.price': 1 }`, Mongodash sees only the list of the prices, not to which item each price belongs. When a price moves from one item to another, the list stays the same and the task does not run. A number does not select an item: with `{ 'items.0.price': 1 }`, no change of a price runs the task.
-   **To watch two parts of one field**, write both with dots: `{ 'customer.email': 1, 'customer.name': 1 }`. A field together with a part of it, such as `{ customer: 1, 'customer.email': 1 }`, is refused.
-   **Do not change the order of the fields without a reason.** The task can then run once more for each document, at its next change.

## Advanced Initialization

These options of `init` belong to reactive tasks:

```typescript
import { init } from 'mongodash';

await init({
    uri: '...',
    
    // The name of this process, for the election of the leader and for the metrics.
    // It must be DIFFERENT in every running process, see below. Default: a random id
    instanceId: `worker-${process.env.HOSTNAME}-${process.pid}`,
    
    // How many tasks this instance runs at the same time. Default: 5
    // With 0, it runs no tasks. It can still be the leader, which plans them for the others.
    reactiveTaskConcurrency: 10,
    
    // The collection where the instances elect the leader and store its state.
    // Different apps in one database need different ones. Default: '_mongodash_globals'
    globalsCollection: 'my_custom_globals',
    
    // Chooses the tasks that run on this instance. The leader plans the others too.
    // It is called for every registered task each time a worker looks for a task.
    // Here, 'nightly-job' runs only at night:
    reactiveTaskFilter: ({ task }) => {
        if (task === 'nightly-job') {
             const hour = new Date().getHours();
             return hour >= 0 && hour < 6;
        }
        return true;
    },
    
    // Wraps every run of a reactive task, for example to set a correlation id.
    // It must call the task and return its promise.
    reactiveTaskCaller: (task) => task(),
    
    // Prometheus metrics, off by default. See the Monitoring page.
    monitoring: {
        enabled: true,
        pushIntervalMs: 60000
    },
    
    // How often to delete the task records of documents that are gone.
    // A duration string, milliseconds or a cron expression ('CRON 0 3 * * *'). Default: '24h'
    reactiveTaskCleanupInterval: '24h',

    // How long (in ms) a task stays locked when its process dies. After that, another
    // worker runs it again. A handler can take longer than this. Default: 60000
    visibilityTimeoutMs: 60000,
});
```

> [!CAUTION]
> **`instanceId` must be unique for every running process.** When two processes have the same `instanceId`, the one that starts later takes the lead away from the other one, and their metrics overwrite each other. Do not use a constant or only the name of the app. If you do not need readable names, leave the option out.

-   An example of a caller is in [Task caller](../initialization.md#task-caller).
-   More about `globalsCollection` and `reactiveTaskFilter` is in [Several apps or process types on one database](./core-concepts.md#several-apps-or-process-types-on-one-database).
-   When the leader has `reactiveTaskConcurrency: 0`, tasks can start up to about 10 seconds later, see [When a task starts](./core-concepts.md#when-a-task-starts). In a rolling deploy, [update the instances with workers first](./evolution.md#rolling-deploys).

The polling, the batching and the leader lock (30 seconds, renewed every 10 seconds) have no options.
