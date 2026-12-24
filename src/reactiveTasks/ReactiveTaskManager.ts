import { Document, Filter, ObjectId } from 'mongodb';
import { blankToUndefined, refuseBlankFields } from '../blankFilter';
import { clientError } from '../clientError';
import { processInBatches } from '../processInBatches';
import { refuseUnknownValues } from '../unknownValues';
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

const BLANK_MARK = '__mongodashBlank';

type TaskGroup = { collection: ReturnType<ReactiveTaskRegistry['getEntry']>; mongoQuery: Filter<ReactiveTaskRecord<Document>> };
type Page = { limit: number; skip: number; sortField: keyof ReactiveTaskRecord; sort: Record<string, 1 | -1> };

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

export class ReactiveTaskManager {
    constructor(private registry: ReactiveTaskRegistry) {}

    public async getTasks(query: ReactiveTaskQuery<Document>, pagination: PaginationOptions = {}): Promise<PagedResult<ReactiveTaskRecord<Document>>> {
        // In MongoDB, a negative limit means the same number of records.
        const limit = toPageNumber(Math.abs(pagination.limit ?? 50));
        if (Number(pagination.skip) < 0) throw clientError(400, 'skip must not be negative');
        const offset = toPageNumber(pagination.skip ?? 0);
        const sortField = pagination.sort?.field ?? 'nextRunAt';
        const sort = withTieBreaker(sortField, toDirection(pagination.sort?.direction ?? 1));

        const groups = await this.resolveCollectionsAndQueries(query, 'getTasks');
        const [items, ...totals] = await Promise.all([
            this.findPage(groups, { limit, skip: offset, sortField, sort }),
            ...groups.map(({ collection, mongoQuery }) => collection.repository.countTasks(mongoQuery)),
        ]);

        // The order stays the one of the queue, where these tasks come first. Sorting by the real time could not use an index.
        const now = new Date();
        for (const item of items) {
            if (item.yieldedSince && item.nextRunAt) item.nextRunAt = toRealTime(item.nextRunAt, now);
        }

        return { items, total: totals.reduce((sum, total) => sum + total, 0), limit, offset };
    }

    private async findPage(groups: TaskGroup[], { limit, skip, sortField, sort }: Page): Promise<ReactiveTaskRecord<Document>[]> {
        const [first, ...others] = groups;
        if (!first) return [];
        if (others.length === 0) {
            return first.collection.repository.findTasks(first.mongoQuery, { limit, skip, sort });
        }

        const blanksLast = { [BLANK_MARK]: 1, ...sort };
        const select = (mongoQuery: TaskGroup['mongoQuery']): Document[] => [
            { $match: mongoQuery },
            { $set: { [BLANK_MARK]: { $eq: [{ $ifNull: ['$' + sortField, null] }, null] } } },
            ...(limit ? [{ $sort: blanksLast }, { $limit: skip + limit }] : []),
        ];

        return first.collection.tasksCollection
            .aggregate<ReactiveTaskRecord<Document>>([
                ...select(first.mongoQuery),
                ...others.map(({ collection, mongoQuery }) => ({
                    $unionWith: { coll: collection.tasksCollection.collectionName, pipeline: select(mongoQuery) },
                })),
                { $sort: blanksLast },
                { $skip: skip },
                ...(limit ? [{ $limit: limit }] : []),
                { $unset: BLANK_MARK },
            ])
            .toArray();
    }

    public async countTasks(query: ReactiveTaskQuery<Document>): Promise<number> {
        const groups = await this.resolveCollectionsAndQueries(query, 'countTasks');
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

        const taskStats: Record<string, ReactiveTaskStatsResult> = {};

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

    public async retryTasks(query: ReactiveTaskQuery<Document>): Promise<{ modifiedCount: number }> {
        // Validation: Task name is required for retry if sourceDocFilter is complex
        // to identify the source collection.
        // If task name is NOT provided, we can only support simple status/id filters across ALL tasks?
        // Actually, the registry stores tasks by name.
        // If 'query.task' is missing, we might need to iterate ALL registered tasks?
        // Let's support 'task' being optional:
        // 1. If 'task' is provided: target that task's collection.
        // 2. If 'task' is NOT provided: iterate all registered tasks and apply logic.

        this.validateRetryQuery(query);
        const taskNames = this.resolveTaskNames(query.task);

        let totalModified = 0;

        for (const taskName of taskNames) {
            const entry = this.registry.getEntry(this.registry.getTask(taskName)!.sourceCollection.collectionName);
            const taskQuery = { ...query, task: taskName }; // Ensure we filter by task name in the collection

            // Handle Source Doc Filter
            // If complex filter, use batching
            if (this.isComplexSourceFilter(query.sourceDocFilter)) {
                const sourceCollection = entry.sourceCollection;
                await processInBatches(
                    sourceCollection,
                    [{ $match: query.sourceDocFilter }, { $project: { _id: 1 } }],
                    (doc) => doc._id,
                    async (batchIds) => {
                        const batchQuery = this.buildDirectQuery({ ...taskQuery, sourceDocFilter: undefined });
                        batchQuery.sourceDocId = { $in: batchIds };
                        // Safety: ensure we are targeting the right task
                        batchQuery.task = taskName;

                        const res = await entry.repository.resetTasks(batchQuery);
                        totalModified += res.modifiedCount;
                    },
                    { batchSize: 1000 },
                );
            } else {
                // Direct Update
                const mongoQuery = this.buildDirectQuery(taskQuery);
                const res = await entry.repository.resetTasks(mongoQuery);
                totalModified += res.modifiedCount;
            }
        }

        return { modifiedCount: totalModified };
    }

    private validateRetryQuery(query: ReactiveTaskQuery<Document>): void {
        refuseBlankFields(query);
        const { status, sourceDocFilter } = query;
        if (status !== undefined) refuseUnknownStatus(status);
        if (sourceDocFilter === undefined) return;
        if (typeof sourceDocFilter !== 'object' || Array.isArray(sourceDocFilter)) {
            throw clientError(400, 'sourceDocFilter must be an object');
        }
        if (sourceDocFilter._id === null) {
            throw clientError(400, 'sourceDocFilter._id must not be null');
        }
        if ('_id' in sourceDocFilter && sourceDocFilter._id === undefined) {
            throw clientError(400, 'Empty field: sourceDocFilter._id. Give it a value or leave it out');
        }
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
            ...requested,
            task: requested.task || undefined,
            status: requested.status || undefined,
            errorMessage: requested.errorMessage || undefined,
            hasError: blankToUndefined(requested.hasError),
            _id: blankToUndefined(requested._id),
        };

        // Listing/Counting does NOT support complex sourceDocFilter currently
        if (this.isComplexSourceFilter(query.sourceDocFilter)) {
            throw new Error(`Operation '${operation}' does not support complex 'sourceDocFilter'. Use simple ID filter or 'retryTasks'.`);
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
                // finalizeTask writes `lastError: null` on success, so completed
                // tasks HAVE the field. `{ $exists: false }` matched only
                // never-run tasks and hid every healthy completed task; `null`
                // matches both missing and explicit-null.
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
