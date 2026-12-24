import { AggregateOptions, CollationOptions, Collection, Document, Filter } from 'mongodb';
import { EXACT_IDS } from './mongoCompatibility';

export interface ProcessInBatchesOptions {
    /**
     * The number of operations for one call of `executeBatch`, 1000 by default.
     * MongoDB also sends the documents in replies of this size, but never less than 100 or more than 1000.
     * It closes a cursor that nobody reads for 30 minutes, so the work on one reply must be shorter.
     */
    batchSize?: number;
    /** Asked before every document. After `true`, only the operations that are collected already are executed. */
    shouldStop?: () => boolean | Promise<boolean>;
    collation?: CollationOptions;
}

export interface ProcessInBatchesResult {
    processedDocuments: number;
    operationsPerformed: number;
}

/** Smaller replies make a job that skips most documents many times slower. */
const MIN_DOCUMENTS_IN_REPLY = 100;
/** Newer drivers set no limit, and a reply of 16 MB can carry half a million small documents. */
const MAX_DOCUMENTS_IN_REPLY = 1000;

/** Calls `transform` for every document that matches, and `executeBatch` with every `batchSize` of its results. */
export async function processInBatches<TDoc extends Document, TOp>(
    collection: Collection<TDoc>,
    queryOrPipeline: Filter<TDoc> | Document[],
    transform: (doc: TDoc) => TOp | TOp[] | null | undefined | Promise<TOp | TOp[] | null | undefined>,
    executeBatch: (ops: TOp[]) => Promise<void>,
    options: ProcessInBatchesOptions = {},
): Promise<ProcessInBatchesResult> {
    return readInBatches(collection, queryOrPipeline, transform, executeBatch, options);
}

/** For ids that are sent back to the server. */
export async function processIdsInBatches<TDoc extends Document, TField extends keyof TDoc & string>(
    collection: Collection<TDoc>,
    pipeline: Document[],
    idField: TField,
    executeBatch: (ids: TDoc[TField][]) => Promise<void>,
    options: ProcessInBatchesOptions,
): Promise<void> {
    const stages = [...pipeline, { $project: { _id: 0, [idField]: 1 } }];
    await readInBatches(collection, stages, (doc) => [doc[idField]], executeBatch, options, EXACT_IDS);
}

function getReplySize(batchSize: number): number {
    return batchSize < MAX_DOCUMENTS_IN_REPLY ? Math.max(MIN_DOCUMENTS_IN_REPLY, Math.ceil(batchSize)) : MAX_DOCUMENTS_IN_REPLY;
}

async function readInBatches<TDoc extends Document, TOp>(
    collection: Collection<TDoc>,
    queryOrPipeline: Filter<TDoc> | Document[],
    transform: (doc: TDoc) => TOp | TOp[] | null | undefined | Promise<TOp | TOp[] | null | undefined>,
    executeBatch: (ops: TOp[]) => Promise<void>,
    { batchSize = 1000, shouldStop, collation }: ProcessInBatchesOptions,
    readOptions: AggregateOptions = {},
): Promise<ProcessInBatchesResult> {
    const cursorOptions = { batchSize: getReplySize(batchSize), ...(collation && { collation }), ...readOptions };
    const cursor = Array.isArray(queryOrPipeline)
        ? collection.aggregate<TDoc>(queryOrPipeline, cursorOptions)
        : collection.find<TDoc>(queryOrPipeline, cursorOptions);

    let batch: TOp[] = [];
    let processedDocuments = 0;
    let operationsPerformed = 0;

    const sendBatch = async () => {
        // executeBatch may empty the array that it gets.
        const { length } = batch;
        await executeBatch(batch);
        operationsPerformed += length;
        batch = [];
    };

    try {
        while (await cursor.hasNext()) {
            if (shouldStop && (await shouldStop())) {
                break;
            }

            const doc = (await cursor.next()) as TDoc;
            if (!doc) continue;

            processedDocuments++;
            const result = await transform(doc);

            if (result !== null && result !== undefined) {
                if (Array.isArray(result)) {
                    // Not `push(...result)`: Node.js allows only about 100 000 arguments.
                    for (const operation of result) batch.push(operation);
                } else {
                    batch.push(result);
                }
            }

            if (batch.length > 0 && batch.length >= batchSize) {
                await sendBatch();
            }
        }

        if (batch.length > 0) {
            await sendBatch();
        }
    } finally {
        try {
            await cursor.close();
        } catch {
            // The server ends an idle cursor by itself, so this must not replace the outcome above.
        }
    }

    return { processedDocuments, operationsPerformed };
}
