---
description: Ten complete solutions to copy, from an invoice for a paid order to a nightly cleanup, with the reasons behind the code.
---

# Recipes

These are ten complete solutions for a shop with the collections `orders`, `users` and `products`. The text below each one says what happens after a crash and what you may want to change.

The tasks go between `init()` and `startReactiveTasks()`:

```typescript
import { init, startReactiveTasks } from 'mongodash';

await init({ uri: 'mongodb://localhost:27017/shop?replicaSet=rs0' });

// Register all your tasks here, with reactiveTask() and cronTask()

await startReactiveTasks();
```

`reactiveTask()` and `withTransaction()` need a replica set; `cronTask()` and `processInBatches()` do not. Names such as `billing`, `mailer` and `storage` stand for your own code. Any handler can run twice for the same state, so each recipe is written so that [a second run does no harm](./reactive-tasks/handlers.md#make-a-second-run-harmless).

## Send an invoice when an order is paid

Each paid order gets one invoice, even if the billing service is down for some hours.

```typescript
import { getCollection, reactiveTask } from 'mongodash';

await reactiveTask({
    task: 'send-invoice',
    collection: 'orders',
    // The day of the first deploy. Without it, all old paid orders get an invoice.
    filter: { paidAt: { $gte: new Date('2026-01-01') }, cancelledAt: null, invoicedAt: null },
    watchProjection: { paidAt: 1 },
    retryPolicy: { type: 'exponential', min: '10s', max: '1h', maxAttempts: 30 },
    handler: async ({ getDocument }) => {
        const order = await getDocument();
        await billing.sendInvoice(order, { idempotencyKey: `invoice-${order._id}`, timeout: 10_000 });
        await getCollection('orders').updateOne({ _id: order._id }, { $set: { invoicedAt: new Date() } });
    },
});
```

The filter uses `paidAt`, which stays when the order is shipped. With `status: 'paid'`, an order that ships while the billing service is down would [never get an invoice](./reactive-tasks/filters.md#the-filter-must-hold-until-the-work-is-done). With a date in `createdAt`, neither would one that was created before the date and paid after it. [Keep the date](./reactive-tasks/filters.md#a-filter-must-stay-the-same) in later deploys.

If the process dies after the call and before `invoicedAt` is stored, the handler runs again and sends the same key, so the billing service recognises the repeated request. [The 30 attempts](./reactive-tasks/policy-retry.md#policies) take about 21 hours. Check how long your service remembers a key, and do not retry for longer than that. If your invoice is only a document in the same MongoDB, [a transaction](./guarantees.md#exactly-once-inside-mongodb) stores it exactly once.

## Keep another system in sync

The CRM must have the current name, e-mail and city of every user.

```typescript
import { reactiveTask } from 'mongodash';

const contactFields = { name: 1, email: 1, city: 1 };

await reactiveTask({
    task: 'sync-user-to-crm',
    collection: 'users',
    watchProjection: contactFields,
    retryPolicy: { type: 'exponential', min: '10s', max: '1h', maxAttempts: 30 },
    handler: async ({ getDocument }) => {
        const { _id, ...contact } = await getDocument({ projection: contactFields });
        const response = await fetch(`https://crm.example.com/contacts/${_id}`, {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(contact),
            signal: AbortSignal.timeout(10_000),
        });
        if (!response.ok) throw new Error(`The CRM answered ${response.status}.`);
    },
});
```

The same object says which fields start a run and which are sent, so you cannot send a field whose changes nobody watches. `PUT` overwrites the whole contact by its id, which makes a repeated run harmless. When a user changes three times during an outage, the CRM gets only the last state.

The task has no filter on purpose: the first start sends all existing users. If that is too much for the CRM, or if it answers `429`, [pause the task](./reactive-tasks/flow-control.md) with `throttleAll()`. Users that you delete stay in the CRM, unless you [mark them first](#react-to-a-deleted-document).

## Send an e-mail one hour after the registration

New users get a message with the first steps an hour after they have registered, but only if they have not ordered anything by then.

```typescript
import { getCollection, reactiveTask } from 'mongodash';

const HOUR = 60 * 60 * 1000;

await reactiveTask({
    task: 'send-first-steps',
    collection: 'users',
    filter: { firstOrderAt: null, firstStepsSentAt: null, createdAt: { $gte: new Date('2026-01-01') } },
    watchProjection: { createdAt: 1 },
    handler: async ({ getDocument, deferCurrent }) => {
        const user = await getDocument();

        const sendAt = new Date(user.createdAt.getTime() + HOUR);
        if (sendAt > new Date()) {
            deferCurrent(sendAt);
            return;
        }

        await mailer.send('first-steps', user.email, { idempotencyKey: `first-steps-${user._id}`, timeout: 10_000 });
        await getCollection('users').updateOne({ _id: user._id }, { $set: { firstStepsSentAt: new Date() } });
    },
});
```

The handler normally runs twice for each user. The first run only puts the task off. The second one reads the user again, so a user who has ordered in the meantime, and has `firstOrderAt` now, no longer matches the filter and gets nothing. The wait is stored in the database and survives a restart.

Keep the comparison with the clock, because a retry by hand or a change to a watched field ends the wait early. The second run can start up to about 10 seconds late. Do not put the time into the filter, for example as `createdAt: { $lte: ... }`: a task starts when a document changes, and nothing changes when an hour has passed.

## Recalculate a statistic from many documents

A product shows the average of its reviews, and the calculation is too slow for the request that saves a review.

```typescript
import { getCollection, reactiveTask, withLock } from 'mongodash';

await reactiveTask({
    task: 'update-product-rating',
    collection: 'reviews',
    watchProjection: { productId: 1, rating: 1, deletedAt: 1 },
    debounce: '5s',
    handler: async ({ getDocument }) => {
        const { productId } = await getDocument();

        await withLock(
            `product-rating-${productId}`,
            async () => {
                const [result] = await getCollection('reviews')
                    .aggregate(
                        [
                            { $match: { productId, deletedAt: null } },
                            { $group: { _id: null, rating: { $avg: '$rating' }, reviewCount: { $sum: 1 } } },
                        ],
                        { maxTimeMS: 10_000 },
                    )
                    .toArray();
                const { rating = null, reviewCount = 0 } = result ?? {};
                await getCollection('products').updateOne({ _id: productId }, { $set: { rating, reviewCount } });
            },
            { maxWaitForLock: 30_000 },
        );
    },
});
```

Two reviews of one product are two documents, so their runs can overlap, and the slower one could store an older average. The lock prevents that. The handler calculates everything again instead of adding to a counter, so a repeated run changes nothing. A review is deleted by setting `deletedAt`, because a deleted document starts no task. Create an index on `productId` in `reviews`.

The `debounce` joins quick edits of one review, not the reviews of one product. While runs wait for the same lock, they also keep the workers of the instance busy. If a product can get many reviews within a minute, let the code that saves a review also set `reviewsChangedAt` on the product, in one transaction, and move the task to `products` with `watchProjection: { reviewsChangedAt: 1 }`. Then one run covers all reviews of the last seconds, and no lock is needed. Keep the `debounce` short there, because each further change starts the wait again.

## React to a deleted document

The images of a product must disappear from the file storage when the product is deleted. A deleted document starts no task, so something else has to start it. The usual way is to mark the product and let the task delete it:

```typescript
import type { ObjectId } from 'mongodb';
import { getCollection, reactiveTask } from 'mongodash';

export async function deleteProduct(productId: ObjectId) {
    await getCollection('products').updateOne({ _id: productId }, { $set: { deletedAt: new Date() } });
}

await reactiveTask({
    task: 'delete-product',
    collection: 'products',
    filter: { deletedAt: { $ne: null } },
    watchProjection: { deletedAt: 1 },
    handler: async ({ getDocument }) => {
        const product = await getDocument();
        await storage.deleteFolder(`products/${product._id}`, { timeout: 10_000 });
        await getCollection('products').deleteOne({ _id: product._id });
    },
});
```

The product goes last. If the process dies before that, the next run finds the product and deletes the folder again, so `deleteFolder()` must accept a folder that is already gone. All queries of your app have to leave out products with `deletedAt`. Products that were marked before the first deploy are deleted too.

If the document has to be deleted immediately, store an event in the same transaction and let the task watch the events:

```typescript
import type { ObjectId } from 'mongodb';
import { getCollection, reactiveTask, withTransaction } from 'mongodash';

export async function deleteProduct(productId: ObjectId) {
    await withTransaction(async (session) => {
        const { deletedCount } = await getCollection('products').deleteOne({ _id: productId }, { session });
        if (deletedCount === 0) return;
        await getCollection('product_events').insertOne({ type: 'deleted', productId, createdAt: new Date() }, { session });
    });
}

await reactiveTask({
    task: 'delete-product-images',
    collection: 'product_events',
    filter: { type: 'deleted' },
    watchProjection: { _id: 1 },
    handler: async ({ getDocument }) => {
        const { productId } = await getDocument();
        await storage.deleteFolder(`products/${productId}`, { timeout: 10_000 });
    },
});
```

The transaction stores both changes or neither, so every deleted product has its event. You can remove old events with a TTL index, but leave enough time for the retries, because an event that is gone before its run is skipped.

If another task sends the same documents to the same system, handle the deletion in that task. Mongodash gives no order between two tasks of one document, so a late update could bring back what was just deleted. For the CRM above, watch `deletedAt` too and send `DELETE` instead of `PUT` when it is set.

## Start a job by hand with a payload

An admin clicks a button and gets an export of the orders of one month. A document in the collection `jobs` takes the place of a message in a queue:

```typescript
import { getCollection, reactiveTask } from 'mongodash';

export async function orderExport(month: string) {
    const { insertedId } = await getCollection('jobs').insertOne({ type: 'export-orders', payload: { month }, createdAt: new Date() });
    return insertedId;
}

await reactiveTask({
    task: 'export-orders',
    collection: 'jobs',
    filter: { type: 'export-orders' },
    watchProjection: { _id: 1 },
    debounce: 0,
    handler: async ({ getDocument }) => {
        const job = await getDocument();
        const url = await createExport(job.payload.month, `exports/${job._id}.csv`);
        await getCollection('jobs').updateOne({ _id: job._id }, { $set: { url, finishedAt: new Date() } });
    },
});
```

The task watches only the `_id`, which never changes, so writing the result into the job does not start it again. A repeated run overwrites the same file. `debounce: 0` leaves out the usual pause of one second, which only makes sense for documents that change several times. Give the work in `createExport()` a time limit, because a job that hangs keeps a worker busy.

The admin page can ask for the job until it has `finishedAt`. To see a failure, read the task record with [`getReactiveTasks()`](./reactive-tasks/management.md) and `sourceDocFilter: { _id: jobId }`. For another type of job, register another task on the same collection. If a second click must not start a second export, choose the `_id` yourself, for example `export-2026-01`, and MongoDB refuses the duplicate.

## Tell the team about failed tasks

A task that has used up its attempts stays `failed` until a watched field of its order changes or somebody retries it, so somebody has to be told. The task records of `orders` are documents in `orders_tasks`, and another task can watch them:

```typescript
import { reactiveTask } from 'mongodash';

await reactiveTask({
    task: 'report-failed-order-tasks',
    collection: 'orders_tasks',
    filter: { status: 'failed', lastFinalizedAt: { $gte: new Date('2026-01-01') } },
    watchProjection: { lastFinalizedAt: 1 },
    // Nobody reports the failure of the reporter, so it never gives up
    retryPolicy: { type: 'exponential', min: '10s', max: '10m', maxAttempts: -1 },
    handler: async ({ getDocument }) => {
        const record = await getDocument();
        await chat.postMessage({
            text: `${record.task} failed for the order ${record.sourceDocId}: ${record.lastError}`,
            idempotencyKey: `${record._id}-${record.lastFinalizedAt.getTime()}`,
            timeout: 10_000,
        });
    },
});
```

`lastFinalizedAt` is the end of the last run. It changes with every new failure, so a task that you retry and that fails again is reported again. `onError` gets the error of every single attempt, while this task reports only the final failure, and its message is not lost when the process dies.

> [!WARNING]
> The handler must only read the record. A change to a task record from outside can repeat or stop the work of the other task.

Register one such task for each collection with tasks. Cron tasks have no records like these: their failures arrive in `onError`, and in [`onInfo`](./error-handling.md) as the event `CODE_CRON_TASK_FAILED` with the id of the task.

You get one message for each failed task. If a broken service can fail a thousand orders at once, use [alerts on the metrics](./reactive-tasks/monitoring.md) instead. The error text can contain personal data, so think about who reads the channel.

## Clean up every night

At 3:00 in the time zone of the shop, orders that nobody has paid within a week are cancelled.

```typescript
import { cronTask, getCollection, init } from 'mongodash';

await init({
    uri: 'mongodb://localhost:27017/shop?replicaSet=rs0',
    cronExpressionParserOptions: { tz: 'Europe/Prague' },
});

await cronTask('cancel-unpaid-orders', 'CRON 0 3 * * *', async () => {
    const weekAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
    await getCollection('orders').updateMany(
        { paidAt: null, cancelledAt: null, createdAt: { $lt: weekAgo } },
        { $set: { cancelledAt: new Date() } },
        { maxTimeMS: 10 * 60 * 1000 },
    );
});
```

The time zone is an option of `init()` and applies to all cron expressions. Without it, they count in the time zone of the process, which is often UTC in a container. One instance runs the task, and it needs no start call. If the process dies during the run, the run is repeated when its lock expires, after 5 minutes at most.

A cron task that throws is [not retried](./cron-tasks.md#when-a-run-fails). That does no harm here: the query selects everything older than a week, not only the orders of one day, so the next night makes up for a failed one.

If the work has to be done the same night, let the cron task only insert a [job](#start-a-job-by-hand-with-a-payload), and do the work in a reactive task, which has retries:

```typescript
import { cronTask, getCollection, reactiveTask } from 'mongodash';

await cronTask('order-daily-report', 'CRON 0 3 * * *', async () => {
    const day = new Date().toISOString().slice(0, 10);
    await getCollection('jobs').updateOne(
        { type: 'daily-report', day },
        { $setOnInsert: { createdAt: new Date() } },
        { upsert: true },
    );
});

await reactiveTask({
    task: 'create-daily-report',
    collection: 'jobs',
    filter: { type: 'daily-report' },
    watchProjection: { _id: 1 },
    retryPolicy: { type: 'fixed', interval: '10m', maxAttempts: 12 },
    handler: async ({ getDocument }) => {
        const { day } = await getDocument();
        await createDailyReport(day);
    },
});
```

The report gets up to 12 attempts in about two hours. The `upsert` finds the job of the same day, so a repeated cron run does not order a second report. `createDailyReport()` has to overwrite the report of that day.

## Refresh a cache on one instance

The exchange rates come from a paid service, so one instance asks for them every 10 minutes and all instances read the stored result.

```typescript
import { cronTask, getCollection, scheduleCronTaskImmediately } from 'mongodash';

await cronTask('refresh-exchange-rates', '10m', async () => {
    const response = await fetch('https://rates.example.com/latest', { signal: AbortSignal.timeout(10_000) });
    if (!response.ok) throw new Error(`The rate service answered ${response.status}.`);

    const rates = await response.json();
    await getCollection('settings').updateOne({ key: 'exchange-rates' }, { $set: { rates, updatedAt: new Date() } }, { upsert: true });
});

const stored = await getCollection('settings').findOne({ key: 'exchange-rates' });
if (!stored) await scheduleCronTaskImmediately('refresh-exchange-rates');
```

The first run of a new cron task comes after the first interval, so the last two lines fill an empty cache at the first deploy. Store the result in the database and not in a variable: the task runs on one instance, and the others would never see it. If a refresh fails, the old rates stay until the next run in 10 minutes. Check `updatedAt` where you use the rates if old ones are a problem.

Do not build this from `setInterval()` and `withLock()`. [A lock does not mean once](./with-lock.md#a-lock-does-not-mean-once): it only makes the callers wait for each other, so three instances would ask the service three times.

## Process a large collection once

A new field needs a value in all existing documents, and the value comes from JavaScript code, so one `updateMany()` is not enough. Run this as a script:

```typescript
import { getCollection, getMongoClient, init, processInBatches } from 'mongodash';

await init({ uri: 'mongodb://localhost:27017/shop' });
const users = getCollection('users');

const { processedDocuments } = await processInBatches(
    users,
    [{ $match: { phone: { $type: 'string' }, phoneE164: { $exists: false } } }, { $sort: { _id: 1 } }, { $project: { phone: 1 } }],
    (user) => ({
        updateOne: {
            filter: { _id: user._id, phone: user.phone },
            // null for a number that cannot be read
            update: { $set: { phoneE164: normalizePhone(user.phone) } },
        },
    }),
    async (operations) => {
        await users.bulkWrite(operations);
    },
);

console.log(`Processed ${processedDocuments} users`);
await getMongoClient().close();
```

[The sort by `_id`](./process-in-batches.md) makes sure that the script processes each document once. Without it, MongoDB can return a document again after its indexed field has changed. The update repeats the old `phone` in its filter, so it does not touch a user whose number has changed since the script read it.

The query selects only users without the new field. After an error or a crash, start the script again, and it continues with the rest. A last run that processes 0 users tells you that nobody was left out. Reactive tasks on `users` see all these changes, so check that each of them has a `watchProjection` without the new field, or it runs for every user that its filter selects.
