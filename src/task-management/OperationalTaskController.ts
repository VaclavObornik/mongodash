import { ReactiveTaskScheduler } from '../reactiveTasks/index';
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore
import { Document, ObjectId } from 'mongodb';
import { blankToUndefined, refuseBlankFields } from '../blankFilter';
import { clientError } from '../clientError';
import { CronTaskQuery, getCronTasksList, scheduleCronTaskImmediately } from '../cronTasks';
import { getMongoClient } from '../getMongoClient';
import { onInfo } from '../OnInfo';
import { CODE_MANUAL_TRIGGER, ReactiveTaskQuery, ReactiveTaskStatus } from '../reactiveTasks/ReactiveTaskTypes';
import { ReactiveTaskRecordFilter } from './types';

const DEFAULT_PAGE_LIMIT = 50;
/** Upper bound for a dashboard page; the endpoint is unauthenticated by design. */
const MAX_PAGE_LIMIT = 500;

/** Floors and rejects non-finite input: `?skip=Infinity` would otherwise reach the driver. */
const toFiniteInt = (value: unknown): number => {
    const n = Math.floor(Number(value));
    return Number.isFinite(n) ? n : 0;
};
/** Note `toFiniteInt(x) || DEFAULT` also maps 0, '' and NaN to the default - and MongoDB reads `limit: 0` as unlimited. */
const clampLimit = (value: unknown): number => Math.min(Math.max(toFiniteInt(value) || DEFAULT_PAGE_LIMIT, 1), MAX_PAGE_LIMIT);
const clampSkip = (value: unknown): number => Math.max(toFiniteInt(value), 0);

/** The types do not hold for request data: an object from a JSON body would reach MongoDB as a query operator. */
function requireString(name: string, value: unknown): string {
    if (typeof value !== 'string') throw clientError(400, `${name} must be a string`);
    return value;
}
const requireStringOrList = (name: string, value: unknown): string | string[] =>
    Array.isArray(value) ? value.map((item) => requireString(name, item)) : requireString(name, value);

/** Search boxes are plain text. The programmatic API reads the same values as regular expressions. */
const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export function parseFlag(name: string, value: unknown): boolean | undefined {
    if (value === undefined) return undefined;
    if (value === true || value === 'true') return true;
    if (value === false || value === 'false') return false;
    throw clientError(400, `${name} must be true or false`);
}

function createSmartIdFilter(sourceDocId: string) {
    const input = requireString('sourceDocId', sourceDocId).trim();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const candidates: any[] = [input];

    // Smart ID Matching:
    // 1. Exact String (already added)
    // 2. ObjectId (if valid hex)
    if (/^[0-9a-fA-F]{24}$/.test(input)) {
        candidates.push(new ObjectId(input));
    }
    // 3. Number (if valid number)
    if (!isNaN(Number(input)) && input !== '') {
        candidates.push(Number(input));
    }

    return { _id: { $in: candidates } };
}

/** Shared by the list and the retry, so that both select the same records. */
function buildReactiveTaskQuery(scheduler: ReactiveTaskScheduler, filter: ReactiveTaskRecordFilter): ReactiveTaskQuery<Document> {
    const query: ReactiveTaskQuery<Document> = {};

    if (filter.task !== undefined) {
        query.task = requireStringOrList('task', filter.task);
    }
    if (filter.collection !== undefined) {
        const collection = requireString('collection', filter.collection);
        const allTasks = scheduler.getRegistry().getAllTasks();
        const inOtherCollections = new Set(allTasks.filter((t) => t.sourceCollection.collectionName !== collection).map((t) => t.task));
        const candidates = query.task === undefined ? allTasks.map((t) => t.task) : [query.task].flat();
        query.task = candidates.filter((task) => !inOtherCollections.has(task));
    }
    if (filter.status !== undefined) {
        query.status = [requireStringOrList('status', filter.status)]
            .flat()
            .flatMap((status) => status.split(','))
            .map((status) => status.trim()) as ReactiveTaskStatus[];
    }
    if (filter.errorMessage !== undefined) {
        query.errorMessage = escapeRegExp(requireString('errorMessage', filter.errorMessage));
    }
    const hasError = parseFlag('hasError', filter.hasError);
    if (hasError !== undefined) {
        query.hasError = hasError;
    }
    if (filter.sourceDocId !== undefined) {
        query.sourceDocFilter = createSmartIdFilter(filter.sourceDocId);
    }
    if (filter._id !== undefined) {
        query._id = requireStringOrList('_id', filter._id);
    }

    return query;
}

export function buildRetryQuery(scheduler: ReactiveTaskScheduler, filter: ReactiveTaskRecordFilter): ReactiveTaskQuery<Document> {
    refuseBlankFields(filter);
    return buildReactiveTaskQuery(scheduler, filter);
}

export class OperationalTaskController {
    constructor(private scheduler: ReactiveTaskScheduler) {}

    public async getReactiveTasks(params: ReactiveTaskRecordFilter & { limit?: number; skip?: number }) {
        const query = buildReactiveTaskQuery(this.scheduler, {
            task: params.task || undefined,
            collection: params.collection || undefined,
            status: params.status || undefined,
            errorMessage: params.errorMessage || undefined,
            hasError: blankToUndefined(params.hasError),
            sourceDocId: blankToUndefined(params.sourceDocId),
            _id: blankToUndefined(params._id),
        });

        // Resolved once so the empty short-circuit below and the real query
        // cannot drift apart. Clamped, because this endpoint has no built-in
        // auth and MongoDB treats `limit: 0` as UNLIMITED - `?limit=0` (or an
        // empty `?limit=`) would otherwise buffer the whole tasks collection.
        const limit = clampLimit(params.limit);
        const skip = clampSkip(params.skip);

        if (Array.isArray(query.task) && query.task.length === 0) {
            return {
                items: [],
                total: 0,
                limit,
                offset: skip,
                stats: { statuses: [], errorCount: 0 },
            };
        }

        const statsQuery: ReactiveTaskQuery<Document> = { ...query };
        delete statsQuery.status;
        delete statsQuery.errorMessage;
        delete statsQuery.hasError;

        const [result, stats] = await Promise.all([
            this.scheduler.getTaskManager().getTasks(query, {
                limit,
                skip,
                sort: { field: 'nextRunAt', direction: 1 },
            }),
            this.scheduler.getTaskManager().getTaskStats(statsQuery),
        ]);

        // Hide sensitive internal data
        result.items.forEach((item) => {
            delete item.lastObservedValues;
            delete item.nextRunAtByServer;
        });

        return { ...result, stats };
    }

    public async retryReactiveTasks(body: ReactiveTaskRecordFilter) {
        const result = await this.scheduler.getTaskManager().retryTasks(buildRetryQuery(this.scheduler, body));
        onInfo({
            message: `Manual intervention via Dashboard: Retry tasks matching ${JSON.stringify(body)}`,
            code: CODE_MANUAL_TRIGGER,
            action: 'retry',
            params: body,
            modifiedCount: result.modifiedCount,
        });
        return result;
    }

    public async getCronTasks(params: CronTaskQuery) {
        return getCronTasksList({
            filter: params.filter ? escapeRegExp(requireString('filter', params.filter)) : undefined,
            limit: clampLimit(params.limit),
            skip: clampSkip(params.skip),
            sort: params.sort,
        });
    }

    public async triggerCronTask(body: { taskId: string }) {
        if (!body.taskId) throw clientError(400, 'taskId is required');
        await scheduleCronTaskImmediately(requireString('taskId', body.taskId));
        onInfo({
            message: `Manual intervention via Dashboard: Triggered Cron Task '${body.taskId}'`,
            code: CODE_MANUAL_TRIGGER,
            action: 'triggerCron',
            taskId: body.taskId,
        });
        return { success: true };
    }

    public async getInfo() {
        const [allStats, cronPaged] = await Promise.all([this.scheduler.getTaskManager().getAllTaskStats(), getCronTasksList({ limit: 1000 })]);

        const allTasks = this.scheduler.getRegistry().getAllTasks();
        const reactiveTasks = allTasks
            .map((t) => {
                const stats = allStats[t.task] || { statuses: [], errorCount: 0 };
                const counts = {
                    success: 0,
                    failed: 0,
                    processing: 0,
                    pending: 0,
                    error: stats.errorCount || 0,
                };
                for (const s of stats.statuses) {
                    const status = s._id as string;
                    if (status === 'completed' || status === 'success') counts.success += s.count;
                    if (status === 'failed') counts.failed += s.count;
                    if (status === 'processing' || status === 'processing_dirty') counts.processing += s.count;
                    if (status === 'pending') counts.pending += s.count;
                }
                return {
                    name: t.task,
                    collection: t.sourceCollection.collectionName,
                    stats: counts,
                };
            })
            .sort((a, b) => a.name.localeCompare(b.name));

        const cronTasks = cronPaged.items.map((t) => ({
            id: t._id,
            status: t.status,
            lastRunError: t.lastRun?.error,
            nextRunAt: t.nextRunAt,
        }));

        return {
            databaseName: getMongoClient().db().databaseName,
            reactiveTasks,
            cronTasks,
        };
    }
}
