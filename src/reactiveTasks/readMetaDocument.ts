import { FindOptions } from 'mongodb';
import { OWN_COLLECTION_OPTIONS } from '../getCollection';
import { GlobalsCollection } from '../globalsCollection';
import { EXACT_IDS } from '../mongoCompatibility';
import type { PLANNER_STATE_DOC_ID, PlannerState, REACTIVE_TASK_META_DOC_ID, SharedDocument } from './ReactiveTaskTypes';

type MetaDocuments = { [PLANNER_STATE_DOC_ID]: PlannerState; [REACTIVE_TASK_META_DOC_ID]: SharedDocument };

/** With all options, because an app can pass its own `globalsCollection`. An old state would name the wrong scans or leader. */
export async function readMetaDocument<TId extends keyof MetaDocuments>(
    globalsCollection: GlobalsCollection,
    id: TId,
    options?: FindOptions,
): Promise<MetaDocuments[TId] | null> {
    return (await globalsCollection.findOne({ _id: id }, { ...OWN_COLLECTION_OPTIONS, ...EXACT_IDS, ...options })) as MetaDocuments[TId] | null;
}
