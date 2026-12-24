import { Binary, Decimal128, Document, ObjectId } from 'mongodb';
import { clientError } from '../clientError';
import { CronTaskQuery, getCronTasksList, scheduleCronTaskImmediately } from '../cronTasks';
import { escapeRegExp } from '../escapeRegExp';
import { getMongoClient } from '../getMongoClient';
import { onInfo } from '../OnInfo';
import { ReactiveTaskScheduler } from '../reactiveTasks/index';
import { CODE_MANUAL_TRIGGER, ReactiveTaskQuery, ReactiveTaskStatus } from '../reactiveTasks/ReactiveTaskTypes';
import { apiRoutes, pageFields, reactiveTaskSchema, Route, taskFilterFields } from './apiDefinition';
import { applyBlankRule, readFields } from './apiInput';
import { ReactiveTaskRecordFilter } from './types';

/** MongoDB 7 refuses a longer regular expression. */
const MAX_PATTERN_BYTES = 16_384;

/** Search boxes are plain text. The programmatic API reads the same values as regular expressions. */
function toErrorPattern(errorMessage: string): string {
    const pattern = escapeRegExp(errorMessage);
    if (Buffer.byteLength(pattern) > MAX_PATTERN_BYTES) throw clientError(400, 'errorMessage is too long');
    return pattern;
}

const OBJECT_ID = /^[\da-f]{24}$/i;
const UUID = /^[\da-f]{8}(-[\da-f]{4}){3}-[\da-f]{12}$/i;
const WHOLE_NUMBER = /^[+-]?\d+$/;
const MAX_DECIMAL128_LENGTH = 34;

function toNumericIds(text: string): unknown[] {
    const number = Number(text);
    if (text === '' || isNaN(number)) return [];
    if (!WHOLE_NUMBER.test(text) || Number.isSafeInteger(number)) return [number];

    // The rounded number can be the id of another document. Only the text that the list shows for a large double means that number.
    const ids: unknown[] = String(number) === text ? [number] : [];
    // MongoDB compares a Decimal128 with an int64 by the exact value.
    if (text.length <= MAX_DECIMAL128_LENGTH) ids.push(Decimal128.fromString(text));
    return ids;
}

/** Finds an id by the text that the list shows for it. */
function createSmartIdFilter(sourceDocId: string) {
    const text = sourceDocId.trim();
    const candidates: unknown[] = [text, ...toNumericIds(text)];
    if (OBJECT_ID.test(text)) candidates.push(new ObjectId(text));
    // The drivers before version 6 do not export the class `UUID`.
    if (UUID.test(text)) candidates.push(new Binary(Buffer.from(text.replace(/-/g, ''), 'hex'), 4));
    const date = new Date(text);
    if (date.toJSON() === text) candidates.push(date);
    return { _id: { $in: candidates } };
}

const publicFields = Object.keys(reactiveTaskSchema.properties);

/** A stored record also has internal fields, and `lastObservedValues` can contain sensitive data. */
const toPublicRecord = <T extends object>(record: T): T => Object.fromEntries(Object.entries(record).filter(([name]) => publicFields.includes(name))) as T;

/** They can hold whole source documents, so the list does not even load them. */
const snapshotFields = ['lastObservedValues', 'skippedValues'] as const;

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
    if (errorMessage !== undefined) query.errorMessage = toErrorPattern(errorMessage);
    if (sourceDocId !== undefined) query.sourceDocFilter = createSmartIdFilter(sourceDocId);

    return query;
}

export function buildRetryQuery(scheduler: ReactiveTaskScheduler, filter: ReactiveTaskRecordFilter): ReactiveTaskQuery<Document> {
    return buildReactiveTaskQuery(scheduler, apiRoutes.retryReactiveTasks, filter);
}

/** Does the work behind the dashboard. Prefer `getReactiveTasks()`, `retryReactiveTasks()` or the HTTP API, which check more. */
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
                omittedFields: snapshotFields,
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
