# Guides & Patterns

## Filters

The `filter` is a query, exactly as in `find()`: what `db.orders.find(filter)` returns is what the task handles. An [aggregation expression](https://www.mongodb.com/docs/manual/reference/operator/aggregation/) goes inside `$expr`, also as in `find()`. The filter means the same everywhere: for changes, for the [reconciliation](./reconciliation.md) scan, in `getDocument()` and for the [cleanup](./policy-cleanup.md).

| You want | Filter |
| :--- | :--- |
| A value, or no value at all | `{ status: 'paid' }`, `{ cancelledAt: null }` |
| A range of numbers or dates (other types and missing fields do not match) | `{ amount: { $gte: 100, $lt: 500 } }` |
| A value in an array, or in the documents of an array | `{ roles: 'admin' }`, `{ 'items.sku': 'A-1' }` |
| Two fields compared, or the current time | `{ $expr: { $gt: ['$spent', '$budget'] } }`, `{ $expr: { $lte: ['$dueAt', '$$NOW'] } }` |

In an expression, a missing field is smaller than every number and date. So `{ $expr: { $gt: ['$spent', '$budget'] } }` also selects documents without a `budget`. To leave them out, add a condition: `{ budget: { $type: 'number' }, $expr: { $gt: ['$spent', '$budget'] } }`.

`undefined` as a value means `null`, also as in `find()`. With `ignoreUndefined: true` in the options of the client, the condition is left out, so the task can run for every document.

### A filter must stay the same

::: warning
Do not calculate a value of the `filter` when the process starts, such as `new Date()` or `Date.now() - 7 * DAY`. Every restart would move the limit. Documents before the new limit are then skipped **without a run and without an error**: tasks that still wait, and documents that were added while no instance was running.
:::

To leave out old documents, write a fixed date: `{ createdAt: { $gte: new Date('2026-01-15') } }`. For a limit that moves with the time, such as "the last 7 days", check the age of the document in the handler.

### A filter with the current time

Mongodash checks a document only when it changes. So a task with the filter `{ $expr: { $lte: ['$dueAt', '$$NOW'] } }` does **not** start when the time comes. It starts at the next change of the document after that time, or at the next [reconciliation](./reconciliation.md), which a normal restart does not run. A [retry by hand](./management.md#retrying-tasks) does not help either, because a document that never matched has no task record.

For work that must start at a certain time, use a [cron task](../cron-tasks.md).

### Filters that are refused

`reactiveTask()` checks the filter and says why it refuses it. When the database is not available at that moment, `startReactiveTasks()` checks the filter instead and reports a wrong one through `onError`.

These filters work in `find()`, but not in a task:

| Refused | The error says |
| :--- | :--- |
| A text that starts with `$`, outside `$expr`, e.g. `{ status: '$expected' }` | `The text '$expected' for 'status' is not a field or a variable in a query.` It also shows how to write both meanings. |
| An expression in the place of a value, e.g. `{ status: { $eq: { $literal: 'paid' } } }`. `find()` accepts it and finds nothing. | `'status' is compared with the object { $literal: ... }, because a query knows only plain values here.` Write the value itself, or put the whole comparison into `$expr`. |
| `$not` around conditions, e.g. `{ $not: { status: 'paid' } }` | `'$not' does not start a query. To negate conditions, use { $nor: [{ ... }] }.` |
| A function, a promise (a missing `await`) or an invalid date as a value | `'filter.at.$gte' is Invalid Date, which cannot be sent to MongoDB. Write the value itself.` |
| `$where` | `'$where' cannot be used in the filter of a task. Use $expr instead.` |
| `$text` | `'$text' cannot be used in the filter of a task. Use $regex instead.` |
| `$near`, `$nearSphere` | `'$near' cannot be used in the filter of a task. Use $geoWithin instead.` |
| `$sampleRate`, and `$rand`, `$createObjectId` or `$createUUID` inside `$expr` | `'$rand' cannot be used in the filter of a task. It gives another result every time.` To handle only a part of the documents, decide in the handler, or store a random number in the document and compare that. |
| `$$USER_ROLES` inside `$expr` | `'$$USER_ROLES' cannot be used in the filter of a task. It describes the connection, not the document.` |
| `$jsonSchema` inside `$elemMatch` | `'$jsonSchema' cannot be used inside $elemMatch. Put it at the top level of the filter.` |
| `$alwaysTrue`, `$alwaysFalse` | `'$alwaysTrue' does not start a query.` For a task without a condition, leave the `filter` out. |
| `$meta` and `$$SEARCH_META` inside `$expr` | `MongoDB cannot run the filter:` and the reason of the server. They need a text search. |

All the filters of your tasks together must stay below about 12 MB, because Mongodash stores them in one document. A filter that several tasks use counts once for each of them. Only filters with very long lists come close to that. Above the limit, no reactive task works, and `onError` reports it.

To match a text that starts with `$`, use a regular expression: `{ currency: /^\$usd$/ }`.

Mongodash cannot check the code of a `$function`. It must always give the same result for the same document. With random numbers or the current time in it, the task can end without its work, and `onError` reports it.

### Expressions that fail on a document

`{ $expr: { $in: ['admin', '$roles'] } }` is an error for a document without the array `roles`. The query `{ roles: 'admin' }` never fails, so use a query when you can.

When you need an expression, protect it with a condition next to it. Mongodash checks such conditions first, everywhere, also inside `$or` and `$nor`:

```typescript
filter: { roles: { $type: 'array' }, $expr: { $in: ['admin', '$roles'] } }
```

The `watchProjection` can rely on the whole `filter`: it is computed only for documents that match.

When an expression in the `filter` or in the `watchProjection` still fails on a document:

-   The task does not run for this document. As soon as the document changes and the expression works, the task runs.
-   All the other documents and all the other tasks go on.
-   `onError` names the task, the reason and one such document, once and then every hour.
-   When you change the `filter` or the `watchProjection`, Mongodash scans the collection and finds these documents.

When the expression fails on many documents that change at once, the filter itself is probably wrong. Mongodash then scans the collection for this task. When this happens again and again, there is a pause of up to 10 minutes between two scans. Nothing is lost, but correct the filter soon.

### Performance

MongoDB sends Mongodash only the changes that can match the query. It cannot do that for `$expr`, and for an `$elemMatch` on plain values such as `{ scores: { $elemMatch: { $gte: 80 } } }`. Mongodash evaluates these a moment later, when it plans the task. A filter with nothing else makes Mongodash look at every change in the collection. In a busy collection, add a condition that leaves out most of the documents:

```typescript
filter: { status: 'open', $expr: { $gt: ['$spent', '$budget'] } }
```

> [!NOTE]
> The filter compares text byte by byte, also in a collection with a default [collation](https://www.mongodb.com/docs/manual/reference/collation/). There, `find()` without options can return other documents. In such a collection MongoDB cannot use the index for an `_id` that is a text. It reads the whole collection for every batch of changes, for every `getDocument()`, and for every 1000 records of a cleanup with `sourceDocumentDeletedOrNoLongerMatching`. That is slow when the collection is large.

## Filter and watchProjection

The `filter` says for **which documents** the task runs. The `watchProjection` says **which changes** of these documents run it again.

### When the filter matches

-   **For the first time**: The task runs after its `debounce`, whatever the `watchProjection` says. This is also true for the documents that already exist when you deploy a new task: it runs for **all** of them that match.
-   **Not any more**: Nothing runs. The task record stays by default, see [Cleanup Policy](./policy-cleanup.md).
-   **Again**: The task runs only when the watched values are not the same as at the last run. For example, with `filter: { status: 'paid' }` and `watchProjection: { status: 1 }`, the change `'paid'` -> `'cancelled'` -> `'paid'` runs the task only once, because the last run saw `'paid'` too. If every return must run the task, watch a field that changes every time, such as `paidAt`.

If the document left the filter before the task ran, nothing ran for it. So the task runs when the document comes back.

### Which fields to watch

Watch every field that the handler needs. This task sends paid orders to another system:

```typescript
{
    filter: { status: 'paid' },
    watchProjection: { status: 1 }
}
```

When somebody changes the `shippingAddress` of a paid order, the `status` is still `'paid'`, so the task does **not** run, and the other system keeps the old address. Add `shippingAddress: 1`, or leave the `watchProjection` out to watch the whole document.

You do not have to watch a field that has the same value in all matching documents, such as `status` here. Every watched field is stored in the task record. But watch a field that can change while the document still matches, such as `amount` with the filter `{ amount: { $gt: 100 } }`, if the handler needs it.

## Execution Model & Guarantees

A task works with the current state of a document, not with a list of its changes.

### State-based consistency (vs. event-based)

*   **States can be skipped.** When a document changes quickly from `pending` to `paid` to `refunded`, the task may never see `paid`.
*   **The check runs inside `getDocument()`.** The worker calls your `handler` for every planned task, also when the document has changed or was deleted in the meantime. Only [`context.getDocument()`](#getdocument-safety-checks) checks the document again. A handler that does not call it runs for an outdated state too.

### Delivery guarantees

**At least once for the last state.** When a document stops changing and matches the `filter`, the task runs at least once for that state. The exception is a state with the same watched values as the last run: there is nothing new to process.

| Situation | What happens |
| :--- | :--- |
| The document changes while the handler runs | The handler runs once more after it finishes. More changes during one run lead to one more run, with the last state. |
| The handler takes 10 minutes | Nothing special: the worker renews the lock of the task. But the handler uses one of the workers of this instance (5 by default) all the time. See also [handlers that never end](#set-your-own-timeouts). |
| The handler throws | It runs again according to the [Retry Policy](./policy-retry.md) (5 attempts by default). After the last attempt, the task is `failed` and does not run until the document changes or you [retry it](./policy-retry.md#retrying-a-failed-task-by-hand). |
| The process dies while the handler runs | Another worker runs the whole handler again when the lock expires, 1 minute later by default (`visibilityTimeoutMs`). The lost run counts as an attempt. When [no attempt is left](./policy-retry.md#runs-that-never-finish), the task is `failed` instead, so a handler that kills its process cannot do it again and again. |
| The process dies after the handler finished, but before the result was saved | The same: the handler runs again. |
| The leader dies | Another instance becomes the leader in about 40 seconds. New changes are planned after that. Tasks that are already planned continue to run meanwhile. |
| A worker gets no reply from MongoDB, for example because a connection was cut without a word | After 30 seconds, the driver closes the connection and sends the request again. The task is late, but not lost. |
| The leader gets no reply from MongoDB | It gives up the lead: after about 20 seconds when it cannot renew its lock, after about 5 minutes when another request gets no reply. Then the same or another instance goes on. If one query really takes 5 minutes, the instance waits twice as long the next time, and so on. |
| The leader cannot read the changes or store the tasks | It tries once more. After the second failure in a row it gives up the lead, and another instance goes on. If there is no other instance, the same one tries again after about 10 seconds. |
| No instance runs | The changes wait in the oplog of MongoDB and are processed after the next start. If the oplog does not reach back so far, a [reconciliation](./reconciliation.md) finds the documents that need a run. |

**Order.** For one task and one document, the runs do not overlap as long as the worker renews its lock, and a later run never sees an older state. There is no order between different documents, and no order between different tasks on the same document.

**Not exactly once.** The same state can be processed more than once.

### Idempotency requirement

**Your `handler` must be idempotent**: when it runs twice for the same document, the result must be the same as after one run. Otherwise a customer can get an e-mail twice, or pay twice. A second run comes when:

1.  The handler throws, or the process dies during the run. See the table above.
2.  The task record was deleted, by you or by the [cleanup](./policy-cleanup.md), and Mongodash finds the document again: with a [reconciliation](./reconciliation.md), or when the document changes and matches the `filter`.
3.  You ask for it: with [a retry by hand](./management.md#retrying-tasks), with a new `watchProjection`, or with a [new handler version](./evolution.md#a-new-handler).

#### Designing Idempotent Handlers

Store in the document that the work is done, and let the `filter` leave out such documents:

```typescript
import { getCollection, reactiveTask } from 'mongodash';

await reactiveTask({
    task: 'send-order-email',
    collection: 'orders',
    filter: { emailSent: { $ne: true } },
    handler: async (context) => {
        // 1. Get the document. This ends the run when the e-mail was already sent.
        const order = await context.getDocument();

        // 2. Do the work
        await sendEmail(order.userId, 'Order Received');

        // 3. Store that it is done
        await getCollection('orders').updateOne({ _id: order._id }, { $set: { emailSent: true } });
    },
});
```

This makes a second e-mail unlikely, not impossible: the process can die between steps 2 and 3. If the other system supports it, send it a key that is the same for every attempt, for example the id of the order.

### A handler that changes its own document

::: warning
When a handler changes its own document, this change starts the task again. If the handler writes a new value every time, such as `new Date()`, this **never ends**. The task then runs about once per second for each document. If it also sends an e-mail, it sends one every second. `onError` reports nothing, because every run is a success.
:::

To prevent it, use one of these:

-   A `watchProjection` with only the fields that matter, for example `watchProjection: { status: 1 }`. Leave out the fields that the handler writes.
-   A `filter` that the document leaves when the work is done, for example `filter: { invoicedAt: null }` for a handler that stores `invoicedAt`.

Call `getDocument()` before you write to the document. When the handler has changed a watched field, `getDocument()` throws.

### Unusual documents

Some values that MongoDB can store cause problems in your app. They are rare, for example after an import of a file in another encoding. All the other documents go on.

-   **An `_id` with text that is not valid UTF-8:** no task runs for the document, and `onError` names it. Store a copy with a valid `_id` and delete the original.
-   **Such text in another field:** `getDocument()` throws, so the task ends as `failed` after its attempts. With `getDocument({ enableUtf8Validation: false })` and in `watchedValues`, you get the character `U+FFFD` in place of the broken part.
-   **A regular expression that JavaScript does not know**, such as `(?i)^acme`: call `getDocument({ bsonRegExp: true })`, or it throws. In `watchedValues`, all regular expressions of such a document are `BSONRegExp` objects.
-   **The `_id` `null`, on MongoDB before 8.1:** no task runs for the document, and `onError` reports it.

## The Handler Context

The handler gets one object with these parts:

| Part | What it is |
| :--- | :--- |
| `docId` | The `_id` of the document. |
| `watchedValues` | The watched fields as they were when the task was planned. Can be `null`. |
| `getDocument(options?)` | Reads the document and [checks it again](#getdocument-safety-checks). |
| `deferCurrent(delay)` | Runs this task again [later](#_1-deferral-defercurrent). |
| `throttleAll(delay)` | [Pauses all tasks](#_2-throttling-throttleall) with this name on this instance. |
| `markCompleted({ session }?)` | Stores the task as completed before the handler ends, also [in a transaction](#options-and-transactions). An error after that does not run the task again. |

### `getDocument` & Safety Checks

A task can wait before it runs, and its document can change meanwhile. So `await context.getDocument()` reads the document from the primary and checks it again. It throws a `TaskConditionFailedError` when:

*   the document is gone
*   the document does not match the `filter` any more
*   a watched field has changed. The task then runs again for the new state.

Let this error leave your handler. The run then ends as **skipped**: the task is `completed`, it is not a failure, and there is no retry. For example, a task "back in stock" with the filter `{ inventory: { $gt: 0 } }` sends no message when the last piece was sold while the task was waiting.

A skipped task does not count as a run. When the document matches your `filter` again, the task runs, also when the watched fields have the same values as before. Mongodash checks this once more before the skipped run ends. The same is true when your handler catches the error and returns. The last call of `getDocument()` decides: when it found no document, the task was skipped.

#### Options and transactions

`getDocument(options)` accepts the `FindOptions` of the driver. `sort`, `skip` and `limit` are ignored, because there is only one document.

**1. A part of the document (`projection`)**

If your source document is large but you only need a few fields, use `projection`. For one item of an array, use `$elemMatch`, not a path such as `'items.$'`.

```typescript
const user = await context.getDocument({ 
    projection: { email: 1, firstName: 1 } 
});
```

**2. Transactions (`session`)**

With a MongoDB transaction, your database writes and the completion of the task are saved together, or not at all. So the **writes in the transaction** take effect exactly once. This does not cover anything outside the transaction, such as an e-mail or a call to another service.

-   `getDocument({ session })` reads the document as a part of the transaction.
-   `markCompleted({ session })` stores the task as completed in the transaction. Without it, Mongodash stores this only after your handler has finished, so a crash in between runs the handler again.

```typescript
import { getCollection, withTransaction } from 'mongodash';

handler: async ({ docId, markCompleted, getDocument }) => {
    await withTransaction(async (session) => {
        // 1. Read the document in the transaction
        const doc = await getDocument({ session });

        // 2. Do the work
        await getCollection('invoices').updateOne(
            { orderId: docId }, 
            { $set: { total: doc.total } }, 
            { session, upsert: true }
        );

        // 3. Complete the task in the same transaction
        await markCompleted({ session });
    });
}
```

Call `markCompleted` last in the transaction. If another worker has taken the task in the meantime, or your [task caller](../initialization.md#task-caller) has given the run up, `markCompleted({ session })` throws. Do not catch this error inside the transaction: it aborts the transaction, so the work is not saved twice.

After `markCompleted({ session })`, the lock of the task is not renewed any more. Everything that follows must end within about 45 seconds. This includes the repeats when the transaction runs more than once. Otherwise another worker can start the task too. The writes in the transaction are still saved only once, but other work, such as a call to another service, can happen twice. If you need more time, set a longer [`visibilityTimeoutMs`](./configuration.md#advanced-initialization).

When the process is killed between `markCompleted({ session })` and the commit, MongoDB keeps the open transaction for 60 to 90 seconds. The task runs again after that. If its document changes meanwhile, new changes of all tasks can wait just as long.

**3. Locks for shared data (`withLock`)**

Mongodash locks only the task, so tasks of two documents can run at the same time. If they change the same data, lock this data. `context.watchedValues` has the watched fields before you fetch the document:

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

### Set your own timeouts

The worker renews the lock of a task as long as its handler runs. So a handler that waits for ever keeps its task locked for ever, and it takes one worker of this instance. When all workers wait like that, no reactive task runs on this instance any more.

**Set a timeout for every call to another service and for your own slow queries.** `getDocument()` and the other requests of Mongodash have a limit of 30 seconds. `visibilityTimeoutMs` does not help here: it counts only after the process has died.

### Flow Control (Defer / Throttle)

When another service is busy or down, a handler can put off its own task, or all tasks with this name.

#### 1. Deferral (`deferCurrent`)

Runs the **current** task again later: after a number of milliseconds, or at a `Date`. It can start [up to about 10 seconds later](./core-concepts.md#when-a-task-starts) than that. Use it when a service says "try again in 30 seconds", or for a planned wait, such as an e-mail one hour after the registration.

A deferral is not a failure. The [attempts and the `maxDuration`](./policy-retry.md) of the task start again from zero.

```typescript
import { reactiveTask } from 'mongodash';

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
                context.deferCurrent(retryAfter * 1000);
                return;
            }
            throw err; // Use standard retry policy for other errors
        }
    }
});
```

-   **The task can run earlier.** A change of a watched field or a retry by hand ends the wait. So check in the handler whether the time has come, for example compare a date in the document with the clock.
-   **There is no limit.** A task that defers itself on every run never fails. Count the deferrals yourself if you need a limit. When you count them in the same document, leave this field out of the `watchProjection`.
-   **An error wins.** When the handler throws after `deferCurrent()`, the retry policy decides, and the deferral is ignored.

#### 2. Throttling (`throttleAll`)

Pauses all tasks with this name on this instance. Use it when the service that they call is down or overloaded:

```typescript
import { reactiveTask } from 'mongodash';

await reactiveTask({
    task: 'sync-to-crm',
    collection: 'users',
    handler: async (context) => {
        const user = await context.getDocument();
        try {
            await crmApi.update(user);
        } catch (err: any) {
            if (err.status !== 503) throw err;

            // Start no more tasks with this name on this instance for 1 minute
            context.throttleAll(60 * 1000);
            // Run the current task again after the pause
            context.deferCurrent(60 * 1000);
        }
    }
});
```

-   **Other instances go on.** Each of them stops when its own handler calls `throttleAll`. So the load of the service goes down step by step, not at once.
-   **The current task is not paused.** Without `deferCurrent()` or an error, it ends as completed.

## Starting and stopping

-   **Register first, then start.** Call `reactiveTask` for all tasks, and then `startReactiveTasks()` once. A registration while the tasks are running throws. After `stopReactiveTasks()` you can register more tasks and start again.
-   **`startReactiveTasks()` can take long** on the instance that becomes the leader. It resolves after the first [reconciliation](./reconciliation.md), which reads the whole collections of new tasks. The workers of this instance start after that. Do not make a health check with a short limit wait for it.
-   **A second start does nothing** while the tasks are running. A start during a stop waits for the stop to finish.
-   **After a failed start**, for example when the database is down, call `startReactiveTasks()` again.
-   **`stopReactiveTasks()` waits for the running handlers**, without a time limit. It does not interrupt them, and no new ones start. If you call it more than once, all calls wait for the same shutdown.
-   **Inside a handler and in `reactiveTaskCaller`, `stopReactiveTasks()` only begins the stop** and resolves at once, because the handler would wait for itself. So do not close the database connection there.
-   **You can stop at any time**, also while the start is still running.
-   A clean stop releases the leadership, so another instance takes over at its next check, at most about 10 seconds later.

## Graceful Shutdown

When your application ends, call `stopReactiveTasks()`, and `stopCronTasks()` if you use cron tasks. They wait until the running handlers have finished and their results are stored, however long that takes. For everything else they wait only up to 2 seconds when the database does not answer.

```typescript
import { getMongoClient, stopCronTasks, stopReactiveTasks } from 'mongodash';

const gracefulShutdown = async (signal: string) => {
  console.log(`${signal} received, shutting down...`);
  
  // End the process anyway when the shutdown takes too long
  const timeout = setTimeout(() => {
    console.error('Shutdown timeout, forcing exit');
    process.exit(1);
  }, 30000);
  
  try {
    // 1. Close your HTTP server and wait for the running requests
    await new Promise((resolve) => server.close(resolve));
    // 2. Stop the tasks and wait for the running ones
    await Promise.all([stopReactiveTasks(), stopCronTasks()]);
    // 3. Close the database connection
    await getMongoClient().close();
    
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
> Keep this order. The running requests and tasks still need MongoDB, so close the database connection last.

`server.close()` also waits for open WebSockets and event streams, here until the limit of 30 seconds. If your app has such connections, end them yourself when the shutdown starts.

When a process is killed without a stop, another instance runs its tasks again when their locks expire. See [Delivery guarantees](#delivery-guarantees).
