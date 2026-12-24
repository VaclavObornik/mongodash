import { Document, Filter, ObjectId } from 'mongodb';
import { blankToUndefined, refuseBlankFields, refuseUndefinedParts, refuseUnsentParts } from '../blankFilter';
import { clientError } from '../clientError';
import { ANY_TEXT, getNumberOptions, replyWithin } from '../mongoCompatibility';
import { processIdsInBatches } from '../processInBatches';
import { refuseUnknownFields, refuseUnknownValues } from '../unknownValues';
import { isContainer } from './queryFilter';
import { ReactiveTaskRegistry } from './ReactiveTaskRegistry';
import {
    PagedResult,
    PaginationOptions,
    ReactiveTaskQuery,
    ReactiveTaskRecord,
    ReactiveTaskStatsResult,
    ReactiveTaskStatus,
    reactiveTaskStatuses,
} from './ReactiveTaskTypes';
import { toRealTime } from './yieldedTime';

// A record, so that a new field does not compile until it is listed here.
const queryFields: Record<keyof ReactiveTaskQuery, true> = {
    task: true,
    _id: true,
    status: true,
    sourceDocFilter: true,
    errorMessage: true,
    hasError: true,
};
const queryFieldNames = Object.keys(queryFields) as (keyof ReactiveTaskQuery)[];

const BLANK_MARK = '__mongodashBlank';

const BATCHES = { batchSize: 1000 };

type TaskGroup = { collection: ReturnType<ReactiveTaskRegistry['getEntry']>; mongoQuery: Filter<ReactiveTaskRecord<Document>> };
type RecordField = keyof ReactiveTaskRecord;
type Page = { limit: number; skip: number; sortField: RecordField; sort: Record<string, 1 | -1>; omittedFields: readonly RecordField[] };

/** `NaN` means 0, because `find()` reads it so and callers rely on it for a missing query parameter. */
const toPageNumber = (value: number): number => Math.trunc(Math.min(Number(value), Number.MAX_SAFE_INTEGER)) || 0;

/** The driver accepts these forms in a `find()`, but an aggregation takes only 1 and -1. */
function toDirection(direction: unknown): 1 | -1 {
    const name = String(direction).toLowerCase();
    if (['1', 'asc', 'ascending'].includes(name)) return 1;
    if (['-1', 'desc', 'descending'].includes(name)) return -1;
    throw clientError(400, `Invalid sort direction: ${JSON.stringify(direction)}`);
}

/** Many records share one value, such as `nextRunAt: null`. MongoDB may order those differently for each page. */
const withTieBreaker = (field: string, direction: 1 | -1): Record<string, 1 | -1> => (field === '_id' ? { _id: direction } : { [field]: direction, _id: 1 });

export function refuseUnknownStatus(status: ReactiveTaskQuery<Document>['status']): void {
    refuseUnknownValues('status', [status].flat(), reactiveTaskStatuses);
}

function refuseUnclearHasError(hasError: unknown): void {
    if (hasError !== undefined && typeof hasError !== 'boolean') throw clientError(400, 'hasError must be true or false');
}

export class ReactiveTaskManager {
    constructor(
        private registry: ReactiveTaskRegistry,
        private onTasksDue: (tasksCollectionName: string) => void,
    ) {}

    public async getTasks(
        query: ReactiveTaskQuery<Document>,
        pagination: PaginationOptions & { omittedFields?: readonly RecordField[] } = {},
    ): Promise<PagedResult<ReactiveTaskRecord<Document>>> {
        // In MongoDB, a negative limit means the same number of records.
        const limit = toPageNumber(Math.abs(pagination.limit ?? 50));
        if (Number(pagination.skip) < 0) throw clientError(400, 'skip must not be negative');
        const offset = toPageNumber(pagination.skip ?? 0);
        const sortField = pagination.sort?.field ?? 'nextRunAt';
        const sort = withTieBreaker(sortField, toDirection(pagination.sort?.direction ?? 1));

        const groups = await this.resolveCollectionsAndQueries(query, 'getReactiveTasks()');
        const [items, ...totals] = await Promise.all([
            this.findPage(groups, { limit, skip: offset, sortField, sort, omittedFields: pagination.omittedFields ?? [] }),
            ...groups.map(({ collection, mongoQuery }) => collection.repository.countTasks(mongoQuery)),
        ]);

        // The order stays the one of the queue, where these tasks come first. Sorting by the real time could not use an index.
        const now = new Date();
        for (const item of items) {
            if (item.yieldedSince && item.nextRunAt) item.nextRunAt = toRealTime(item.nextRunAt, now);
        }

        return { items, total: totals.reduce((sum, total) => sum + total, 0), limit, offset };
    }

    private async findPage(groups: TaskGroup[], { limit, skip, sortField, sort, omittedFields }: Page): Promise<ReactiveTaskRecord<Document>[]> {
        const [first, ...others] = groups;
        if (!first) return [];

        const omit = omittedFields.length > 0 ? [{ $unset: omittedFields }] : [];
        // An `_id` is never blank, and without the mark MongoDB can sort by its index.
        const canBeBlank = sortField !== '_id';
        const order = canBeBlank ? { [BLANK_MARK]: 1, ...sort } : sort;
        const markBlanks = canBeBlank ? [{ $set: { [BLANK_MARK]: { $eq: [{ $ifNull: ['$' + sortField, null] }, null] } } }] : [];
        const select = (mongoQuery: TaskGroup['mongoQuery']): Document[] => [
            { $match: mongoQuery },
            ...omit,
            ...markBlanks,
            ...(limit ? [{ $sort: order }, { $limit: skip + limit }] : []),
        ];

        return first.collection.tasksCollection
            .aggregate<ReactiveTaskRecord<Document>>(
                [
                    ...select(first.mongoQuery),
                    ...others.map(({ collection, mongoQuery }) => ({
                        $unionWith: { coll: collection.tasksCollection.collectionName, pipeline: select(mongoQuery) },
                    })),
                    { $sort: order },
                    { $skip: skip },
                    ...(limit ? [{ $limit: limit }] : []),
                    { $unset: BLANK_MARK },
                ],
                // Everything in the first reply, because newer drivers do not limit the wait for the next ones.
                { ...getNumberOptions(first.collection.sourceCollection), ...ANY_TEXT, ...replyWithin(), ...(limit && { batchSize: limit + 1 }) },
            )
            .toArray();
    }

    public async countTasks(query: ReactiveTaskQuery<Document>): Promise<number> {
        const groups = await this.resolveCollectionsAndQueries(query, 'countReactiveTasks()');
        const counts = await Promise.all(groups.map((g) => g.collection.repository.countTasks(g.mongoQuery)));
        return counts.reduce((sum, c) => sum + c, 0);
    }

    public async getAllTaskStats(): Promise<Record<string, ReactiveTaskStatsResult>> {
        const groups = await this.resolveCollectionsAndQueries({}, 'getAllTaskStats');
        const results = await Promise.all(
            groups.map((g) =>
                g.collection.repository.getStatistics(g.mongoQuery, {
                    includeStatusCounts: true,
                    includeErrorCount: true,
                    groupByTask: true,
                }),
            ),
        );

        // In a plain object, a task with the name 'constructor' would find a built-in property.
        const taskStats: Record<string, ReactiveTaskStatsResult> = Object.create(null);

        for (const res of results) {
            for (const s of res.statuses) {
                const { task, status } = s._id as { task: string; status: string };
                if (!taskStats[task]) {
                    taskStats[task] = { statuses: [], errorCount: 0 };
                }
                taskStats[task].statuses.push({ _id: status as ReactiveTaskStatus, count: s.count });
            }
            // Extract per-task error counts from errorCounts array
            if (res.errorCounts) {
                for (const ec of res.errorCounts) {
                    const task = ec._id;
                    if (!taskStats[task]) {
                        taskStats[task] = { statuses: [], errorCount: 0 };
                    }
                    taskStats[task].errorCount = (taskStats[task].errorCount || 0) + ec.count;
                }
            }
        }

        return taskStats;
    }

    public async getTaskStats(query: ReactiveTaskQuery<Document>): Promise<ReactiveTaskStatsResult> {
        const groups = await this.resolveCollectionsAndQueries(query, 'getTaskStats');
        const results = await Promise.all(
            groups.map((g) =>
                g.collection.repository.getStatistics(g.mongoQuery, {
                    includeStatusCounts: true,
                    includeErrorCount: true,
                    groupByTask: false,
                }),
            ),
        );

        const statusMap = new Map<string, number>();
        let errorCount = 0;

        for (const res of results) {
            errorCount += res.errorCount || 0;
            for (const s of res.statuses) {
                // When groupByTask is false, _id is string (status)
                const status = s._id as string;
                const current = statusMap.get(status) || 0;
                statusMap.set(status, current + s.count);
            }
        }

        const statuses = Array.from(statusMap.entries()).map(([id, count]) => ({ _id: id as ReactiveTaskStatus, count }));
        return { statuses, errorCount };
    }

    public async retryTasks(requested: ReactiveTaskQuery<Document>): Promise<{ modifiedCount: number }> {
        const query = this.readRetryQuery(requested);
        const taskNames = this.resolveTaskNames(query.task);

        let totalModified = 0;

        for (const taskName of taskNames) {
            const { sourceCollection, tasksCollection, repository } = this.registry.getEntry(this.registry.getTask(taskName)!.sourceCollection.collectionName);
            const isAboutDocuments = this.isComplexSourceFilter(query.sourceDocFilter);
            const recordQuery = this.buildDirectQuery({ ...query, task: taskName, ...(isAboutDocuments && { sourceDocFilter: undefined }) });

            // The driver does not repeat such a write after a lost reply. One write for all records could take longer than the limit.
            const resetBatch = async (batch: Filter<ReactiveTaskRecord<Document>>) => {
                const { modifiedCount } = await repository.resetTasks({ $and: [recordQuery, batch] }, replyWithin());
                totalModified += modifiedCount;
                if (modifiedCount > 0) this.onTasksDue(tasksCollection.collectionName);
            };
            if (isAboutDocuments) {
                const documents = [{ $match: query.sourceDocFilter }];
                await processIdsInBatches(sourceCollection, documents, '_id', (ids) => resetBatch({ sourceDocId: { $in: ids } }), BATCHES);
            } else {
                // Sorted, because an index on a changed field would give the same record again.
                const records = [{ $match: recordQuery }, { $sort: { _id: 1 } }];
                await processIdsInBatches(tasksCollection, records, '_id', (ids) => resetBatch({ _id: { $in: ids } }), BATCHES);
            }
        }

        return { modifiedCount: totalModified };
    }

    /** Returns a plain copy, because a spread of the original would lose a condition that is a getter of a class. */
    private readRetryQuery(requested: ReactiveTaskQuery<Document>): ReactiveTaskQuery<Document> {
        if (!isContainer(requested)) {
            throw clientError(400, 'The query must be an object, such as { task: "send-email" }');
        }
        refuseUnknownFields(requested, queryFieldNames);
        const givenNames = queryFieldNames.filter((name) => name in requested);
        const query: ReactiveTaskQuery<Document> = Object.fromEntries(givenNames.map((name) => [name, requested[name]]));
        refuseBlankFields(query);
        refuseUndefinedParts(query);
        refuseUnsentParts(query);
        const { _id, status, sourceDocFilter, hasError } = query;
        if (status !== undefined) refuseUnknownStatus(status);
        refuseUnclearHasError(hasError);
        if ([_id].flat().some(isContainer)) {
            throw clientError(400, '_id must be an id or a list of ids, not an operator');
        }
        if (sourceDocFilter !== undefined && !isContainer(sourceDocFilter)) {
            throw clientError(400, 'sourceDocFilter must be an object');
        }
        if (sourceDocFilter?._id === null) {
            throw clientError(400, 'sourceDocFilter._id must not be null');
        }
        return query;
    }

    private resolveTaskNames(taskInput?: string | string[]): string[] {
        if (taskInput !== undefined) {
            const inputs = [...new Set(Array.isArray(taskInput) ? taskInput : [taskInput])];
            // Validate exist
            for (const t of inputs) {
                if (!this.registry.getTask(t)) {
                    throw clientError(400, `Task '${t}' not found in registry.`);
                }
            }
            return inputs;
        }
        // If no task specified, target ALL tasks
        return this.registry.getAllTasks().map((t) => t.task);
    }

    /** For reading only: values from an empty form field mean "no filter" here. */
    private async resolveCollectionsAndQueries(requested: ReactiveTaskQuery<Document>, operation: string): Promise<TaskGroup[]> {
        const query: ReactiveTaskQuery<Document> = {
            task: requested.task || undefined,
            status: requested.status || undefined,
            errorMessage: requested.errorMessage || undefined,
            hasError: blankToUndefined(requested.hasError),
            _id: blankToUndefined(requested._id),
            sourceDocFilter: requested.sourceDocFilter,
        };
        refuseUnclearHasError(query.hasError);

        if (this.isComplexSourceFilter(query.sourceDocFilter)) {
            throw new Error(`${operation} can filter the source documents only by '_id'. Other fields of sourceDocFilter work only in retryReactiveTasks().`);
        }

        const taskNames = this.resolveTaskNames(query.task);
        if (taskNames.length === 0) {
            return [];
        }

        // Group tasks by collection
        const groups = new Map<string, string[]>(); // collectionName -> taskNames[]

        for (const tName of taskNames) {
            const t = this.registry.getTask(tName)!;
            const entry = this.registry.getEntry(t.sourceCollection.collectionName);
            const colName = entry.tasksCollection.collectionName;
            if (!groups.has(colName)) {
                groups.set(colName, []);
            }
            groups.get(colName)!.push(tName);
        }

        const result: TaskGroup[] = [];

        for (const [, groupTaskNames] of groups) {
            // We need to find the entry associated with this collection.
            // Since we grouped by tasksCollection name, any task in the group points to the same entry (collection-wise).
            const firstTaskInGroup = groupTaskNames[0];
            const t = this.registry.getTask(firstTaskInGroup)!;
            const entry = this.registry.getEntry(t.sourceCollection.collectionName);

            // Build query for this group
            // We must filter by the tasks in this group
            const mongoQuery = this.buildDirectQuery({ ...query, task: groupTaskNames });

            result.push({ collection: entry, mongoQuery });
        }

        return result;
    }

    private buildDirectQuery(query: ReactiveTaskQuery<Document>): Filter<ReactiveTaskRecord<Document>> {
        const mongoQuery: Filter<ReactiveTaskRecord<Document>> = {};

        if (query.task !== undefined) {
            if (Array.isArray(query.task)) {
                mongoQuery.task = { $in: query.task };
            } else {
                mongoQuery.task = query.task;
            }
        }

        if (query.status !== undefined) {
            if (Array.isArray(query.status)) {
                mongoQuery.status = { $in: query.status };
            } else {
                mongoQuery.status = query.status;
            }
        }

        const lastErrorFilters: Filter<ReactiveTaskRecord<Document>>[] = [];

        if (query.errorMessage !== undefined) {
            if (query.errorMessage instanceof RegExp) {
                lastErrorFilters.push({ lastError: query.errorMessage });
            } else {
                if (typeof query.errorMessage !== 'string') throw clientError(400, 'errorMessage must be a text or a RegExp');
                lastErrorFilters.push({ lastError: { $regex: query.errorMessage, $options: 'i' } });
            }
        }

        // Should be simple filter here
        const sourceDocId = query.sourceDocFilter?._id;
        if (sourceDocId !== undefined && sourceDocId !== null) {
            mongoQuery.sourceDocId = sourceDocId;
        }

        if (query._id !== undefined) {
            // Convert string _id to ObjectId if it's a valid 24-char hex string
            const id = query._id;
            if (typeof id === 'string' && /^[a-fA-F0-9]{24}$/.test(id)) {
                mongoQuery._id = new ObjectId(id);
            } else if (Array.isArray(id)) {
                mongoQuery._id = {
                    $in: id.map((i) => (typeof i === 'string' && /^[a-fA-F0-9]{24}$/.test(i) ? new ObjectId(i) : i)),
                };
            } else {
                // eslint-disable-next-line @typescript-eslint/no-explicit-any
                mongoQuery._id = id as any;
            }
        }

        if (query.hasError !== undefined) {
            if (query.hasError) {
                lastErrorFilters.push({ lastError: { $exists: true, $ne: null } });
            } else {
                // `null` also matches a missing field.
                lastErrorFilters.push({ lastError: null });
            }
        }

        return lastErrorFilters.length > 0 ? ({ ...mongoQuery, $and: lastErrorFilters } as Filter<ReactiveTaskRecord>) : mongoQuery;
    }

    private isComplexSourceFilter(filter?: Filter<Document>): boolean {
        if (!filter) return false;
        // Simple if ONLY _id is present
        const keys = Object.keys(filter);
        if (keys.length === 0) return false;
        if (keys.length === 1 && keys[0] === '_id') return false;
        return true;
    }
}
