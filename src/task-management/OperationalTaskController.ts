import { ReactiveTaskScheduler } from '../reactiveTasks/index';
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore
import { Document, ObjectId } from 'mongodb';
import { CronTaskQuery, getCronTasksList, scheduleCronTaskImmediately } from '../cronTasks';
import { getMongoClient } from '../getMongoClient';
import { onInfo } from '../OnInfo';
import { CODE_MANUAL_TRIGGER, ReactiveTaskQuery, ReactiveTaskStatus } from '../reactiveTasks/ReactiveTaskTypes';
import { apiRoutes, pageFields, reactiveTaskSchema, Route, taskFilterFields } from './apiDefinition';
import { applyBlankRule, readFields } from './apiInput';
import { ReactiveTaskRecordFilter } from './types';

/** Search boxes are plain text. The programmatic API reads the same values as regular expressions. */
const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function createSmartIdFilter(sourceDocId: string) {
    const input = sourceDocId.trim();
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

const publicFields = Object.keys(reactiveTaskSchema.properties);

/** A stored record also has internal fields, and `lastObservedValues` can contain sensitive data. */
const toPublicRecord = <T extends object>(record: T): T => Object.fromEntries(Object.entries(record).filter(([name]) => publicFields.includes(name))) as T;

/** Shared by the list and the retry, so that both select the same records. */
function buildReactiveTaskQuery(scheduler: ReactiveTaskScheduler, route: Route, filter: object): ReactiveTaskQuery<Document> {
    const { collection, status, errorMessage, sourceDocId, ...fields } = readFields(taskFilterFields, applyBlankRule(route, filter), route.unknownValues);
    const query: ReactiveTaskQuery<Document> = fields;

    if (collection !== undefined) {
        const allTasks = scheduler.getRegistry().getAllTasks();
        const inOtherCollections = new Set(allTasks.filter((t) => t.sourceCollection.collectionName !== collection).map((t) => t.task));
        const candidates = query.task === undefined ? allTasks.map((t) => t.task) : [query.task].flat();
        query.task = candidates.filter((task) => !inOtherCollections.has(task));
    }
    if (status !== undefined) query.status = status as ReactiveTaskStatus[];
    if (errorMessage !== undefined) query.errorMessage = escapeRegExp(errorMessage);
    if (sourceDocId !== undefined) query.sourceDocFilter = createSmartIdFilter(sourceDocId);

    return query;
}

export function buildRetryQuery(scheduler: ReactiveTaskScheduler, filter: ReactiveTaskRecordFilter): ReactiveTaskQuery<Document> {
    return buildReactiveTaskQuery(scheduler, apiRoutes.retryReactiveTasks, filter);
}

export class OperationalTaskController {
    constructor(private scheduler: ReactiveTaskScheduler) {}

    public async getReactiveTasks(params: ReactiveTaskRecordFilter & { limit?: number; skip?: number }) {
        const query = buildReactiveTaskQuery(this.scheduler, apiRoutes.listReactiveTasks, params);
        const { limit, skip } = readFields(pageFields, params);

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

        return { ...result, items: result.items.map(toPublicRecord), stats };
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
        const { filter, limit, skip } = readFields(apiRoutes.listCronTasks.fields, applyBlankRule(apiRoutes.listCronTasks, params));
        return getCronTasksList({ filter: filter && escapeRegExp(filter), limit, skip, sort: params.sort });
    }

    public async triggerCronTask(body: { taskId: string }) {
        const { taskId } = readFields(apiRoutes.triggerCronTask.fields, body);
        await scheduleCronTaskImmediately(taskId);
        onInfo({
            message: `Manual intervention via Dashboard: Triggered Cron Task '${taskId}'`,
            code: CODE_MANUAL_TRIGGER,
            action: 'triggerCron',
            taskId,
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
