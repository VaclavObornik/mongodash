---
description: Go through many documents of a collection with little memory and write the results in batches, with processInBatches().
---

# Batch processing

`processInBatches()` reads the documents of a query one after another, calls your function for each of them, and writes the results in batches. The memory holds only a small part of the collection, so the job can go through millions of documents.

```typescript
import { getCollection, processInBatches } from 'mongodash';

await processInBatches(
    getCollection('users'),
    { phone: { $exists: true }, phoneNormalized: null },
    (user) => ({ updateOne: { filter: { _id: user._id }, update: { $set: { phoneNormalized: normalizePhone(user.phone) } } } }),
    async (operations) => {
        await getCollection('users').bulkWrite(operations);
    },
);
```

The third argument, `transform`, gets one document and returns an operation for the batch. The fourth, `executeBatch`, gets the collected operations, 1000 by default, and stores them. An operation can be anything: here it is an entry for `bulkWrite()`, but it can also be a line of a file or a message for another service.

## When to use it

It suits work on many documents that needs your code or another service: a migration, a nightly recalculation inside a [cron task](./cron-tasks.md), an export.

If MongoDB can calculate the new values itself, `updateMany()` with an update pipeline is faster, because the documents never leave the database. Use a [reactive task](./reactive-tasks/index.md) if the work must also happen for every document that is saved later. It handles the existing documents too, and it repeats what has failed.

## Jobs that change an indexed field

> [!WARNING]
> A job that changes an indexed field can process the same document many times. The change moves the document to another place in the index, and MongoDB can find it there again.

Two examples show the damage. A job that raises all prices below 100 by 10 percent can raise a price of 10 up to 25 times, until it is over 100. A job that selects by `updatedAt` and also sets `updatedAt` to the current time can run without end. With only a few documents neither of these happens, so a small test does not show the mistake.

A job is safe if it changes only fields that are in no index. It is also safe if the change takes the document out of the query, as in the first example: `phoneNormalized` is no longer `null`, so the document does not match any more.

In all other cases, pass a pipeline that sorts by `_id`. The `_id` never changes, so the job processes each document once:

```typescript
import { getCollection, processInBatches } from 'mongodash';

await processInBatches(
    getCollection('products'),
    [{ $match: { updatedAt: { $gte: new Date('2026-01-01') } } }, { $sort: { _id: 1 } }],
    async (product) => {
        const stock = await warehouse.getStock(product.sku, { timeout: 10_000 });
        return { updateOne: { filter: { _id: product._id }, update: { $set: { stock, updatedAt: new Date() } } } };
    },
    async (operations) => {
        await getCollection('products').bulkWrite(operations);
    },
);
```

MongoDB may sort all the documents before your code gets the first one. In a long job, the document that you get can then be older than the one in the collection. Change single fields with operators such as `$set` and `$inc`, and do not write the whole document back.

## Errors

If `transform` or `executeBatch` throws, the job stops and `processInBatches()` rejects with that error. The batches before it are stored, and the operations collected since the last batch are dropped. Nothing is repeated, and there is no saved position.

Write the job in such a way that you can start it again from the beginning. The first example does this with its query: a second start finds only the users that are not done yet.

## Slow jobs

The job works on one document at a time and waits for each `transform` and each `executeBatch`. If a call to another service takes 200 milliseconds, 10,000 documents take more than half an hour.

To work on several documents at the same time, pass them on unchanged and do the work in `executeBatch`. The `batchSize` then says how many run in parallel, 10 here:

```typescript
import { getCollection, processInBatches } from 'mongodash';

await processInBatches(
    getCollection('users'),
    { status: 'active', avatarUrl: null },
    (user) => user,
    async (users) => {
        await Promise.all(users.map(createAvatar));
    },
    { batchSize: 10 },
);
```

If one call fails, `Promise.all()` ends the job while the other calls of that batch are still running.

There is also a time limit. MongoDB sends the documents in replies of `batchSize`, but at least 100 and at most 1000, and it closes a cursor that nobody reads for 30 minutes. The work on one reply must therefore take less than 30 minutes. With the default of 1000, that is less than 2 seconds per document on average. If yours take longer, set `batchSize` to 100 or less, which allows about 18 seconds.

## Options

`processInBatches(collection, queryOrPipeline, transform, executeBatch, options)` takes these arguments:

| Argument | Meaning |
| :--- | :--- |
| `collection` | The collection to read, with its own settings such as the read preference. |
| `queryOrPipeline` | A query as in `find()`, or an array with the stages of an aggregation. |
| `transform(document)` | Returns one operation, an array of them, or `null` or `undefined` for none. Can be async. |
| `executeBatch(operations)` | Stores one batch and returns a promise. Never gets an empty array. |

| Option | Default | Meaning |
| :--- | :--- | :--- |
| `batchSize` | `1000` | Number of operations for one call of `executeBatch`. Also sets the size of the replies, as described above. |
| `shouldStop` | none | A function that is called before every document, sync or async. `true` ends the job. |
| `collation` | that of the collection | The collation of the query, for example to ignore upper and lower case. |

A batch can be larger than `batchSize` if `transform` returns arrays, because an array is never split. The last batch holds the rest and is usually smaller.

When `shouldStop` returns `true`, no more documents are read. The operations collected so far still go to `executeBatch`, and the job resolves normally. This lets a long job inside a cron task end early when your app shuts down: pass `shouldStop: () => stopping`, and set `stopping = true` before you call [`stopCronTasks()`](./production.md#stop-before-the-process-ends), which waits for the running job.

`processInBatches()` resolves with `{ processedDocuments, operationsPerformed }`: the number of documents that went through `transform`, and the number of operations that `executeBatch` got.
