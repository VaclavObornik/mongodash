# Guides & Patterns

## Understanding Logic: Filter vs WatchProjection

It is important to understand the relationship between `filter` and `watchProjection`. You can think of them as **"The Gatekeeper"** and **"The Trigger"**.

### 1. `filter` (The Gatekeeper)
Decides **IF** the task should exist at all.
-   **Enters the filter for the first time**: If a document changes to match the filter (e.g., `status` changes from `'pending'` -> `'paid'`), the task is created and runs after its `debounce`, regardless of `watchProjection`.
-   **Leaves the filter**: Nothing runs and, by default, the task record stays. See the [Cleanup Policy](./policy-cleanup.md) for other options.
-   **Enters the filter again**: The task runs only when the result of the `watchProjection` differs from the last run. For example, with `filter: { status: 'paid' }` and `watchProjection: { status: 1 }`, the change `'paid'` -> `'cancelled'` -> `'paid'` runs the task only once, because the last run saw `'paid'` too. If the document left the filter before the task could run, there was [no run](#getdocument-safety-checks), so the return runs it. If every return must run the task, watch a field that changes every time, such as `paidAt`.

### 2. `watchProjection` (The Trigger)
Decides **WHEN** to re-run the task *if it already exists*.
-   Once the task matches the filter and is active, `watchProjection` determines which future updates matter.
-   **Example**: You have a task to sync paid orders to ERP.
    ```typescript
    {
        filter: { status: 'paid' },
        watchProjection: { status: 1 } // Only watch status
    }
    ```
    -   **Scenario**: User updates `shippingAddress` on a `paid` order.
    -   **Result**: The system sees `status` didn't change (still `'paid'`). It **IGNORES** the address update. The ERP sync **does not re-run** (potentially leaving ERP with stale address).
    -   **Fix**: If you need to re-sync on address changes, include `shippingAddress` in `watchProjection` (or omit it to watch everything).

> [!TIP]
> **Best Practice**: If you use a field in `filter` (like `status: 'paid'`), you implicitly don't need to put it in `watchProjection` unless the value can change while remaining valid (e.g., `amount > 100`). However, adding it is harmless and can improve clarity and storage efficiency.

## Filter syntax

You can write a `filter` in two ways:

-   **As a query**, like in `find()`: `{ status: 'paid', amount: { $gt: 100 } }`
-   **As an [aggregation expression](https://www.mongodb.com/docs/manual/reference/operator/aggregation/)**: `{ $eq: ['$status', 'paid'] }`

To combine both, put the expression into `$expr`: `{ $and: [{ status: 'paid' }, { $expr: { $gt: ['$amount', '$limit'] } }] }`. Without `$expr`, the query part is [not checked](./configuration.md#filters-that-are-not-read-as-written).

Mongodash translates a query to an aggregation expression. These query operators are supported:

-   for a field: `$eq`, `$ne`, `$gt`, `$gte`, `$lt`, `$lte`, `$in`, `$nin`, `$exists`, `$type`, `$size`, `$regex` with `$options`, and a regular expression as the value
-   at the top level: `$and`, `$or`, `$nor`, `$not`, `$expr`

`reactiveTask` refuses all other query operators, for example `$elemMatch`, `$all`, `$mod`, `$not` inside a field, `$text` or `$where`. Write such a condition as an aggregation expression. It also refuses an expression that MongoDB cannot run. The exception is a top-level `$not`, for example `{ $not: { amount: { $mod: [4, 2] } } }`: it is accepted, but [not read as written](./configuration.md#filters-that-are-not-read-as-written).

### How it differs from `find()`

A query in a `filter` does **not** always match the same documents as the same query in `find()`. The examples for arrays use this small helper:

```typescript
// a field that is not an array counts as an empty array
const arrayOf = (path: string) => ({ $cond: [{ $isArray: path }, path, []] });
```

| Filter | `find()` matches | The task matches | Write this instead |
| :--- | :--- | :--- | :--- |
| `{ n: { $lt: 5 } }`, `$lte` | numbers only | also documents where `n` is **missing** or `null` | `{ $and: [{ $expr: { $isNumber: '$n' } }, { n: { $lt: 5 } }] }` |
| `{ n: { $gt: 5 } }`, `$gte` | numbers only | also strings, objects, arrays, booleans and dates | `{ $and: [{ $expr: { $isNumber: '$n' } }, { n: { $gt: 5 } }] }` |
| `{ at: { $lt: date } }`, `$lte` | dates only | also a **missing** field, `null`, numbers, strings and most other types | `{ at: { $type: 'date', $lt: date } }` |
| `{ s: { $gt: 'a' } }` and other comparisons of strings | strings only | also other types, as above | `{ s: { $type: 'string', $gt: 'a' } }` |
| `{ roles: 'admin' }`, where `roles` is an array, and `$in` | when one element matches | only when the **whole array** is equal | `{ $in: ['admin', arrayOf('$roles')] }` |
| `{ scores: { $gt: 5 } }`, where `scores` is an array, and `$gte` | when one element matches | **every** array, also an empty one | `{ $anyElementTrue: [{ $map: { input: arrayOf('$scores'), as: 'n', in: { $gt: ['$$n', 5] } } }] }` |
| `{ scores: { $lt: 5 } }`, where `scores` is an array, and `$lte` | when one element matches | **never** | the same with `$lt` |
| `{ roles: /^a/ }` or `{ roles: { $type: 'string' } }`, where `roles` is an array | when one element matches | **never** | an expression with `$map`, as above |
| `{ roles: { $ne: 'admin' } }`, where `roles` is an array, and `$nin` | arrays without this element | every array | `{ $not: { $in: ['admin', arrayOf('$roles')] } }` |
| `{ 'items.sku': 'A' }`, where `items` is an array of objects | when one item matches | **never** | `{ $in: ['A', arrayOf('$items.sku')] }` |
| `{ 'items.0.sku': 'A' }` | the first item | **never** | `{ $eq: [{ $let: { vars: { first: { $arrayElemAt: [arrayOf('$items'), 0] } }, in: '$$first.sku' } }, 'A'] }` |
| `{ name: { $in: [/^a/, 'b'] } }` | the pattern and the value | only the value `'b'` ([reported](./configuration.md#filters-that-are-not-read-as-written)) | `{ $or: [{ name: /^a/ }, { name: 'b' }] }` |
| `{ currency: '$usd' }`, some [strings that start with `$`](#strings-that-start-with-a-dollar-sign) | the text `$usd` | the value of the **field** `usd` | `{ currency: { $eq: { $literal: '$usd' } } }` |
| `{ n: { $type: 2 } }`, `'number'`, a list of types | the type | **never** ([reported](./configuration.md#filters-that-are-not-read-as-written)) | `{ n: { $type: 'string' } }`, `{ $isNumber: '$n' }`, `$or` |
| `{ name: { $nin: [/^a/] } }` | all other names | every document ([reported](./configuration.md#filters-that-are-not-read-as-written)) | `{ $nor: [{ name: /^a/ }] }` |

### Strings that start with a dollar sign

In a filter written as a query, a string that starts with `$` can mean a field, a variable or plain text:

| String | Examples | Meaning |
| :--- | :--- | :--- |
| `$` and a valid field path | `'$limit'`, `'$price.usd'`, but also `'$100'` and `'$5.00'` | The value of this **field** in the same document. `{ amount: { $gt: '$limit' } }` compares two fields. |
| `$$` and a letter | `'$$NOW'` | A **variable** of MongoDB. `{ dueAt: { $lte: '$$NOW' } }` compares with the current time. An unknown variable is refused. Do not use `$$ROOT` and `$$CURRENT`, see [below](./configuration.md#filters-that-are-not-read-as-written). |
| Anything else | `'$'`, `'$$'`, `'$$$'`, `'$5.'` | **Text**, as in `find()`. |

The rule is the same inside `$in`, `$nin`, lists and objects.

Use `$literal` for text that looks like a field or a variable. Use it always when the text does not come from your code, for example from a configuration:

```typescript
filter: { currency: { $in: ['$', { $literal: '$usd' }] } }
```

A regular expression such as `/^\$usd/` is a pattern. Only when the pattern itself starts with `$`, write it with `$regex`: `{ currency: { $regex: /$|usd/ } }`.

### Expressions must not fail

> [!CAUTION]
> **An expression that fails for one document stops all reactive tasks**, because they share one change stream. For example, `{ $gt: [{ $size: '$tags' }, 0] }` fails when `tags` is not an array.

It also fails for a document without `tags`. Always write expressions that work without the field and with a value of another type:

```typescript
filter: { $gt: [{ $size: arrayOf('$tags') }, 0] }
```

A filter written as a query with plain values is safe: `{ tags: { $size: 1 } }` does not match a document without `tags`, and it does not fail. A value from the document can fail: `{ status: { $in: '$tags' } }` needs an array in `tags`. Write `{ $in: ['$status', arrayOf('$tags')] }` instead. Inside `$nor` or next to an expression, `reactiveTask` refuses such a query.

## Execution Model & Guarantees

The system follows a **Reactive (State-Based)** execution model. It works with the current state of a document, not with a log of its changes.

### State-based consistency (vs. event-based)

*   **States can be skipped**: If a document changes multiple times rapidly (e.g., `pending` -> `paid` -> `refunded` in milliseconds), the task may never see `paid`.
*   **The check runs inside `getDocument()`**: The worker calls your `handler` for every planned task, also when the document has changed or was deleted in the meantime. Only `context.getDocument()` compares the document with the task `filter` and with the watched fields. If something does not match, it throws, and the task ends as skipped. A handler that does not call `getDocument()` runs for an outdated state too.

### Delivery guarantees

**At least once for the last state.** When a document stops changing and matches the `filter`, the task runs at least once for that state. The exception is a state with the same watched values as the last run: there is nothing new to process.

| Situation | What happens |
| :--- | :--- |
| The document changes while the handler runs | The handler runs once more after it finishes. More changes during one run lead to one more run, with the last state. |
| The handler throws | It runs again according to the [Retry Policy](./policy-retry.md) (5 attempts by default). After the last attempt, the task is `failed` and does not run until the document changes or you [retry it](./policy-retry.md#retrying-a-failed-task-by-hand). |
| The process dies while the handler runs | Another worker runs the whole handler again when the lock expires, 1 minute later by default (`visibilityTimeoutMs`). |
| The process dies after the handler finished, but before the result was saved | The same: the handler runs again. |
| The leader dies | Another instance becomes the leader in about 40 seconds. New changes are planned after that. Tasks that are already planned continue to run meanwhile. |
| The leader gets no reply from MongoDB, for example because a connection was cut silently | It gives up the lead after 20 to 30 seconds. Then the same or another instance goes on. A slow query that MongoDB still works on does not cause this. Where `$currentOp` is not allowed, for example on some shared clusters, it takes 3 to 4 minutes. |
| No instance runs | The changes wait in the oplog of MongoDB and are processed after the next start. If the oplog does not reach back so far, a [reconciliation](./reconciliation.md) finds the documents that need a run. |

**Order.** For one task and one document, the runs do not overlap as long as the worker can renew its lock, and a later run never sees an older state. There is no order between different documents, and no order between different tasks on the same document.

**Not exactly once.** The same state can be processed more than once.

### Idempotency requirement

Because of the "At-Least-Once" guarantee, **your `handler` must be idempotent**.
This means it should be safe to run the same handler multiple times for the same document without producing incorrect side effects (like sending duplicate emails or charging a card twice).

#### Common Re-execution Scenarios

1.  **Failures ([Retries](./policy-retry.md))**: The handler throws, or the process dies during a run (see the table above).
2.  **[Reconciliation](./reconciliation.md) Recovery**: If task records are deleted (e.g. manual cleanup) but source documents remain, once a reconciliation runs, it recreates them as `pending`.
3.  **Filter Re-matching**: If the record of a task was deleted by the **[sourceDocumentDeletedOrNoLongerMatching](./policy-cleanup.md)** cleanup policy and the document changes back to match the filter, the task is created again as `pending`.
4.  **Explicit Reprocessing**: You might trigger re-execution manually (via `retryReactiveTasks`) or through [Task Evolution policies](./evolution.md) (`reprocess_all`).

#### Designing Idempotent Handlers

Ensure your handler allows multiple executions without adverse side effects.


**Example**:
```typescript
handler: async (context) => {
    // 1. Fetch document (with verification)
    const order = await context.getDocument();

    // 2. Check if the work is already done
    if (order.emailSent) return;
    
    // 3. Perform the side-effect
    await sendEmail(order.userId, "Order Received");
    
    // 4. Mark as done (using atomic update)
    await getCollection('orders').updateOne(
        { _id: order._id }, 
        { $set: { emailSent: true } }
    );
}
```

This makes a second e-mail unlikely, not impossible: the process can die between steps 3 and 4. If the other system supports it, send it a key that is the same for every attempt, for example the id of the order.


## The Handler Context

### `getDocument` & Safety Checks

The library performs a **runtime check** when you call `await context.getDocument()` inside your handler. Without this call there is no check.

1.  **Lock Task**: The worker locks the task.
2.  **Fetch & Verify**: When you call `await context.getDocument()`, it performs an atomic fetch that ensures:
    *   **Filter Match**: The document still matches your `filter` configuration.
    *   **Data Consistency**: The watched fields (`watchProjection`) have NOT changed since the task was triggered (Optimistic Locking).
    *   **Existence**: The document still exists.

    If any of these conditions fail, `getDocument` throws a `TaskConditionFailedError`. If you let the error leave your handler, the worker **skips** the task and marks it as `completed`. It is not a failure, and there is no retry.

    A skipped task does not count as a run. When the document matches your `filter` again later, the task runs, also when the watched fields have the same values as before. This is the same when your handler catches the error itself and returns: the last `getDocument()` found no document, so the task was skipped, whatever else the handler did.

**Why is this important?**
*   **Race Conditions**: Imagine a "Back-In-Stock" task triggered when `inventory > 0`. If the item sells out immediately (`inventory` returns to `0`) *while* the task is waiting in the queue, this check prevents sending a false notification.
*   **Optimistic Concurrency**: If the data changed significantly (e.g. `status` changed from `paid` to `refunded`) between trigger and execution, the task is skipped to effectively "cancel" the stale operation. If the new state matches the filter, the task runs again for it.

#### Advanced Usage: Options & Transactions

The `getDocument(options)` method accepts standard MongoDB `FindOptions`, allowing you to optimize performance or ensure consistency.

**1. Projections (Partial Fetch)**
If your source document is large but you only need a few fields, use `projection`.

```typescript
const user = await context.getDocument({ 
    projection: { email: 1, firstName: 1 } 
});
```

**2. Transactions (`session`)**

With a MongoDB transaction, your database writes and the completion of the task are saved together, or not at all. So the **writes in the transaction** take effect exactly once. This does not cover anything outside the transaction, such as an e-mail or a call to another service.

**a) Snapshot Isolation**
Pass a `session` to `getDocument` to ensure the document fetch is part of your transaction snapshot.

**b) Atomic Completion**
By default, the library updates the task status to `completed` *after* your handler finishes. If a crash occurs in between, the task might re-run (At-Least-Once).
To prevent this, use `markCompleted({ session })` to include the task status update within your business transaction.

```typescript
import { getCollection, withTransaction } from 'mongodash';

handler: async ({ docId, markCompleted, getDocument }) => {
    await withTransaction(async (session) => {
        // 1. Consistent Read (Optional but recommended)
        const doc = await getDocument({ session });

        // 2. Business Logic (Updates, etc.)
        await getCollection('invoices').updateOne(
            { orderId: docId }, 
            { $set: { total: doc.total } }, 
            { session, upsert: true }
        );

        // 3. Commit the task status with the transaction
        await markCompleted({ session });
    });
}
```
When `markCompleted` is called, the library skips its automatic finalization. If another worker has taken the task in the meantime, `markCompleted({ session })` throws. Do not catch this error inside the transaction: it aborts the transaction, so the work is not saved twice.

**3. Locking Resources (`withLock`)**
While the *task itself* is locked (ensuring only one worker processes this specific task instance), you might need to lock shared resources if your handler accesses data outside the source document.

You can use `context.watchedValues` to get IDs needed for locking *before* you fetch the document.

```typescript
import { withLock } from 'mongodash';

handler: async (context) => {
    // Use watchedValues to get the ID for locking
    const accountId = context.watchedValues?.accountId;

    // Lock a shared resource
    await withLock(`account-update-${accountId}`, async () => {
        // Now it is safe to fetch and process
        const doc = await context.getDocument();
        // ... safe exclusive access to the account ...
    });
}
```

### Flow Control (Defer / Throttle)

Sometimes you need dynamic control over task execution speed based on external factors (e.g., rate limits of a 3rd party API) or business logic.

The `handler` receives a `context` object that exposes flow control methods.

#### 1. Deferral (`deferCurrent`)

Delays the **current** task execution. The task is put back into the queue specifically for this document and will not be picked up again until the specified time.

This is useful for:
*   **Rate Limits**: "API returned 429, try again in 30 seconds."
*   **Business Waits**: "Customer created, but wait 1 hour before sending first email."

```typescript
await reactiveTask({
    task: 'send-webhook',
    collection: 'events',
    handler: async (context) => {
        const doc = await context.getDocument();
        try {
            await sendWebhook(doc);
        } catch (err: any) {
            if (err.status === 429) {
                const retryAfter = Number(err.headers['retry-after']) || 30; // seconds
                
                // Defer THIS task only. 
                // It resets status to 'pending' and schedules it for future.
                // It is not a failure: the attempt count goes back to 0.
                context.deferCurrent(retryAfter * 1000); 
                return;
            }
            throw err; // Use standard retry policy for other errors
        }
    }
});
```

> [!WARNING]
> A task that defers itself on every run never fails, because the retry limit never applies. Count the deferrals yourself if you need a limit.

#### 2. Throttling (`throttleAll`)

Pauses all FUTURE tasks of this type for a specified duration. This serves as a "Circuit Breaker" when an external system (e.g., CRM, Payment Gateway) is unresponsive or returns overload errors (503, 429).

```typescript
context.throttleAll(60 * 1000); // Pause this task type for 1 minute
```

> [!IMPORTANT]
> **Cluster Behavior (Instance-Local)**
> `throttleAll` operates only in the memory of the current instance (worker).
> In a distributed environment (e.g., Kubernetes with multiple pods), other instances will not know about the issue immediately. They will continue processing until they independently encounter the error and trigger their own `throttleAll`.
>
> **Result**: The load on the external service will not drop to zero immediately but will decrease gradually as individual instances hit the "circuit breaker".

> [!NOTE]
> **Current Task**
> `throttleAll` does not affect the currently running task. If you want to postpone the current task (so it counts as pending and retries after the pause), you must explicitly call `deferCurrent()`.

**Example (Service Down):**

```typescript
await reactiveTask({
    task: 'sync-to-crm',
    collection: 'users',
    handler: async (context) => {
        // Note: You can throttle even before fetching the doc if you know the service is down!
        try {
            const doc = await context.getDocument();
            await crmApi.update(doc);
        } catch (err: any) {
            // If service is unavailable (503) or circuit breaker is open
            if (err.status === 503 || err.isCircuitBreakerOpen) {
                console.warn('CRM is down, pausing tasks for 1 minute.');

                // 1. Stop processing future tasks of this type on this instance
                context.throttleAll(60 * 1000);

                // 2. Defer the CURRENT task so it retries after the pause
                context.deferCurrent(60 * 1000);
                return;
            }
            throw err; // Standard retry policy for other errors
        }
    }
});
```

## Starting and stopping

-   **Register first, start then.** Call `reactiveTask` for all tasks, and then `startReactiveTasks()` once. A registration while the tasks are running throws. After `stopReactiveTasks()` you can register more tasks and start again.
-   **`startReactiveTasks()` can take long** on the instance that becomes the leader. It resolves after the first [reconciliation](./reconciliation.md), which reads the whole collections of new tasks. The workers of this instance start after that. Do not make a health check with a short limit wait for it.
-   **A second start does nothing** while the tasks are running. A start during a stop waits for the stop to finish.
-   **After a failed start**, for example when the database is down, call `startReactiveTasks()` again.
-   **`stopReactiveTasks()` waits for the running handlers**, without a time limit. It does not interrupt them, and no new ones start. If you call it more than once, all calls wait for the same shutdown.
-   **You can stop at any time**, also while the start is still running.
-   A clean stop releases the leadership, so another instance takes over at its next check, at most about 10 seconds later.

## Graceful Shutdown

When shutting down your application, call `stopReactiveTasks()` in your termination signal handlers to ensure in-progress tasks complete and resources are released cleanly.

It waits until the running handlers have finished and their outcomes are stored, however long that takes. For everything else it waits only up to 2 seconds when the database does not answer.

**Recommended Pattern:**

```typescript
import { getMongoClient, stopReactiveTasks } from 'mongodash';

const gracefulShutdown = async (signal: string) => {
  console.log(`${signal} received, shutting down...`);
  
  // Set timeout to force exit if shutdown hangs
  const timeout = setTimeout(() => {
    console.error('Shutdown timeout, forcing exit');
    process.exit(1);
  }, 30000);
  
  try {
    await stopReactiveTasks();  // Stop tasks BEFORE closing DB
    server.close();              // Close your HTTP server
    await getMongoClient().close(); // Close database connection
    
    clearTimeout(timeout);
    process.exit(0);
  } catch (err) {
    console.error('Shutdown error:', err);
    process.exit(1);
  }
};

process.on('SIGTERM', () => gracefulShutdown('SIGTERM')); // Docker, K8s
process.on('SIGINT', () => gracefulShutdown('SIGINT'));   // Ctrl+C
```

> [!IMPORTANT]
> Always call `stopReactiveTasks()` **before** closing database connections, as the stop process needs to communicate with MongoDB.

> [!NOTE]
> **Self-Healing Design**: While graceful shutdown is recommended best practice, the system is designed to be resilient. If your application crashes or is forcefully terminated, task locks will automatically expire after a timeout (default: 1 minute), allowing other instances to pick up and process the unfinished tasks. Similarly, leadership locks expire, ensuring another instance takes over. See the [delivery guarantees](#delivery-guarantees).

## Testing

Testing asynchronous, event-driven workflows can be challenging. Mongodash provides dedicated test utilities to make this easier.

Use `waitUntilReactiveTasksIdle` to wait for all side-effects (including retries and cascading tasks) to finish before making assertions.

See **[Testing Reactive Tasks](./testing.md)** for detailed usage and examples.
