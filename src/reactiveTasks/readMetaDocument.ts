import { FindOptions } from 'mongodb';
import { GlobalsCollection } from '../globalsCollection';
import { MetaDocument, REACTIVE_TASK_META_DOC_ID } from './ReactiveTaskTypes';

/** An app can pass a `globalsCollection` that reads from secondaries, and an old state would name the wrong scans or leader. */
export async function readMetaDocument(
    globalsCollection: GlobalsCollection,
    options?: FindOptions,
    id = REACTIVE_TASK_META_DOC_ID,
): Promise<MetaDocument | null> {
    return (await globalsCollection.findOne({ _id: id }, { ...options, readPreference: 'primary' })) as MetaDocument | null;
}
