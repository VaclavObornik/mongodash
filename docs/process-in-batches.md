# Process In Batches

Goes through many documents and writes the results in batches. Only a small part of the documents is in the memory at a time.

## processInBatches

```typescript
import { getCollection, processInBatches } from 'mongodash';

// 1. Fetch users
// 2. Transform them (e.g. enrich data)
// 3. Save them (e.g. bulk write)
await processInBatches(
    // 1. Collection
    getCollection('users'), 
    
    // 2. Filter or Pipeline
    { status: 'active' }, 
    // OR: [{ $match: { status: 'active' } }]
    
    // 3. Transform: Return an operation, or null to skip
    async (user) => {
        const enrichment = await fetchEnrichment(user._id);
        return {
            updateOne: {
                filter: { _id: user._id },
                update: { $set: { enrichment } }
            }
        };
    },
    
    // 4. Execute Batch: Receives array of operations
    async (batchOps) => {
        if (batchOps.length > 0) {
            await getCollection('users').bulkWrite(batchOps);
        }
    },
    
    // 5. Options
    { batchSize: 500 }
);
```

### When the job changes a field with an index

::: warning
A job can meet the same document **many times** when it changes a field that is in an index. The change moves the document in the index, and MongoDB can find it there again.

-   A job that raises all prices below 100 by 10 % can raise the same price 25 times.
-   A job that selects by `updatedAt` and sets `updatedAt` to the current time can run for ever.

You see this only with many documents, so a small test does not show it.
:::

A job is safe in two cases:

-   It changes only fields that are in no index, such as `enrichment` in the first example.
-   The change takes the document out of the query, for example from `status: 'pending'` to `status: 'done'`.

In all other cases, use a pipeline that sorts by `_id`. The `_id` never changes, so the job meets each document only once:

```typescript
import { getCollection, processInBatches } from 'mongodash';

await processInBatches(
    getCollection('products'),
    [{ $match: { price: { $lt: 100 } } }, { $sort: { _id: 1 } }],
    (product) => ({ updateOne: { filter: { _id: product._id }, update: { $mul: { price: 1.1 } } } }),
    async (batchOps) => {
        await getCollection('products').bulkWrite(batchOps);
    },
);
```

MongoDB may sort all the documents before the job gets the first one. In a long job, a document can then be older than the one in the collection. So change single fields with operators such as `$mul` or `$set`, and do not write the whole document back.

### Signature

```typescript
function processInBatches<TDoc, TOp>(
    collection: Collection<TDoc>, 
    queryOrPipeline: Filter<TDoc> | Document[], 
    transform: (doc: TDoc) => TOp | TOp[] | null | undefined | Promise<...>, 
    executeBatch: (ops: TOp[]) => Promise<void>, 
    options?: { batchSize?: number; shouldStop?: () => boolean | Promise<boolean>; collation?: CollationOptions }
): Promise<{ processedDocuments: number, operationsPerformed: number }>
```

### Parameters

| Parameter | Type | Description |
| :--- | :--- | :--- |
| `collection` | `Collection` | The source MongoDB collection. |
| `queryOrPipeline` | `Filter` \| `Document[]` | Standard query object OR Aggregation Pipeline. |
| `transform` | `Function` | Function called for **each document**. Returns an operation (to be batched), an array of operations, or `null`/`undefined` to skip. |
| `executeBatch` | `Function` | Function called when `batchSize` is reached. Receives the array of accumulated operations. It is called once more at the end with the rest, if there is any. |
| `options` | `Object` | Optional configuration. |

### Options

| Option | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `batchSize` | `number` | `1000` | Number of operations after which `executeBatch` is called. A batch can be larger when `transform` returns arrays. See also [slow jobs](#slow-jobs). |
| `shouldStop` | `() => boolean \| Promise<boolean>` | `undefined` | Asked before every document. When it returns `true`, no more documents are read, and the operations collected so far are still passed to `executeBatch`. |
| `collation` | `CollationOptions` | `undefined` | Collation of the query. Without it, MongoDB uses the default collation of the collection. |

### Errors

When `transform` or `executeBatch` throws, the job stops and `processInBatches` rejects with this error. The batches before it stay executed. The operations that were collected since then are not executed. So write the job so that you can start it again from the beginning.

### Slow jobs

MongoDB closes a cursor that nobody reads for 30 minutes. The documents come in replies of `batchSize` documents, but at least 100 and at most 1000, and the work on one reply must take less than this time. So with the default `batchSize`, a document may take less than 2 seconds on average. If yours take longer, set `batchSize: 100` or less. Then a document may take about 18 seconds.
