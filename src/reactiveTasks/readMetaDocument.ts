import { FindOptions } from 'mongodb';
import { GlobalsCollection } from '../globalsCollection';
import { EXACT_IDS } from '../mongoCompatibility';
import { MetaDocument, PLANNER_STATE_DOC_ID, REACTIVE_TASK_META_DOC_ID } from './ReactiveTaskTypes';

/** An app can pass a `globalsCollection` that reads from secondaries, and an old state would name the wrong scans or leader. */
export async function readMetaDocument(
    globalsCollection: GlobalsCollection,
    id: typeof PLANNER_STATE_DOC_ID | typeof REACTIVE_TASK_META_DOC_ID,
    options?: FindOptions,
): Promise<MetaDocument | null> {
    return (await globalsCollection.findOne({ _id: id }, { ...EXACT_IDS, ...options, readPreference: 'primary' })) as MetaDocument | null;
}
