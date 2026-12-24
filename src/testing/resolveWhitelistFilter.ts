import { Collection, Document, Filter } from 'mongodb';
import { ReactiveTaskRecord } from '../reactiveTasks';
import { DocumentFilter } from '../reactiveTasks/ReactiveTaskTypes';

/** Selects tasks for the testing helpers. A task counts when at least one rule selects it. */
export interface WhitelistRule {
    /** The name of the source collection. */
    collection: string;
    /** Only the tasks of the documents that match now. Default: of all documents. */
    filter?: DocumentFilter<Document>;
    /** Only the task with this name. Default: all tasks. */
    task?: string;
}

/** `'skip'`: the rules select no task of the collection. `'matchAll'`: they select all its tasks. Otherwise a query for the task records. */
export type WhitelistResolution = 'skip' | 'matchAll' | Filter<ReactiveTaskRecord>;

/** Finds out which task records of one source collection the rules select. */
export async function resolveWhitelistFilter(
    whitelist: WhitelistRule[],
    sourceCollection: Pick<Collection<Document>, 'collectionName' | 'find'>,
): Promise<WhitelistResolution> {
    const rules = whitelist.filter((rule) => rule.collection === sourceCollection.collectionName);
    if (rules.length === 0) {
        return 'skip';
    }

    const criteria: Array<Filter<ReactiveTaskRecord>> = [];

    for (const rule of rules) {
        let ruleIds: unknown[] | null = null;

        if (rule.filter) {
            const matchingDocs = (await sourceCollection.find(rule.filter, { projection: { _id: 1 } }).toArray()) as Document[];
            ruleIds = matchingDocs.map((d) => d._id);
        }

        if (ruleIds === null && !rule.task) {
            return 'matchAll';
        }

        if (ruleIds !== null && ruleIds.length === 0) {
            continue;
        }

        const ruleCriteria: Filter<ReactiveTaskRecord> = {};
        if (rule.task) {
            ruleCriteria.task = rule.task;
        }
        if (ruleIds !== null) {
            ruleCriteria.sourceDocId = { $in: ruleIds as ReactiveTaskRecord['sourceDocId'][] };
        }
        criteria.push(ruleCriteria);
    }

    if (criteria.length === 0) {
        return 'skip';
    }

    return { $or: criteria };
}
