import { AggregateOptions, CollationOptions, Collection, Document, Filter } from 'mongodb';
import { EXACT_IDS } from './mongoCompatibility';

export interface ProcessInBatchesOptions {
    batchSize?: number;
    shouldStop?: () => boolean;
    collation?: CollationOptions;
}

export interface ProcessInBatchesResult {
    processedDocuments: number;
    operationsPerformed: number;
}

/** Newer drivers set no limit, and a reply of 16 MB can carry half a million small documents. */
const MAX_DOCUMENTS_IN_REPLY = 1000;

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

async function readInBatches<TDoc extends Document, TOp>(
    collection: Collection<TDoc>,
    queryOrPipeline: Filter<TDoc> | Document[],
    transform: (doc: TDoc) => TOp | TOp[] | null | undefined | Promise<TOp | TOp[] | null | undefined>,
    executeBatch: (ops: TOp[]) => Promise<void>,
    { batchSize = 1000, shouldStop, collation }: ProcessInBatchesOptions,
    readOptions: AggregateOptions = {},
): Promise<ProcessInBatchesResult> {
    const cursorOptions = { batchSize: MAX_DOCUMENTS_IN_REPLY, ...(collation && { collation }), ...readOptions };
    const cursor = Array.isArray(queryOrPipeline)
        ? collection.aggregate<TDoc>(queryOrPipeline, cursorOptions)
        : collection.find<TDoc>(queryOrPipeline, cursorOptions);

    let batch: TOp[] = [];
    let processedDocuments = 0;
    let operationsPerformed = 0;

    try {
        while (await cursor.hasNext()) {
            if (shouldStop && shouldStop()) {
                break;
            }

            const doc = (await cursor.next()) as TDoc;
            if (!doc) continue;

            processedDocuments++;
            const result = await transform(doc);

            if (result !== null && result !== undefined) {
                if (Array.isArray(result)) {
                    batch.push(...result);
                } else {
                    batch.push(result);
                }
            }

            if (batch.length > 0 && batch.length >= batchSize) {
                await executeBatch(batch);
                operationsPerformed += batch.length;
                batch = [];
            }
        }

        if (batch.length > 0) {
            await executeBatch(batch);
            operationsPerformed += batch.length;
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
