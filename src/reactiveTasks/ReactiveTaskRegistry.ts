import * as _debug from 'debug';
import { Collection, Document } from 'mongodb';
import { refuseUnsentParts } from '../blankFilter';
import { getOwnCollection, getPrimaryCollection } from '../getCollection';
import { getMongoClient } from '../getMongoClient';
import { assertClientOfSameDriver, replyWithin } from '../mongoCompatibility';
import { defaultOnError, OnError } from '../OnError';
import { defaultOnInfo, OnInfo } from '../OnInfo';
import { isTooLongForDate, readDuration } from '../parseInterval';
import { withContext } from '../withContext';
import { compileWatchProjection } from './compileWatchProjection';
import { findMetaKeyCollision } from './metaDocumentKeys';
import { assertQueryFilter, findFilterRefusal, findWatchProjectionRefusal, isEmptyFilter, ServerCheckUnavailableError } from './queryFilter';
import { ReactiveTaskRepository } from './ReactiveTaskRepository';
import { ReactiveTaskRetryStrategy } from './ReactiveTaskRetryStrategy';
import { CODE_REACTIVE_TASK_INITIALIZED, EvolutionConfig, ReactiveTask, ReactiveTaskInternal, ReactiveTaskRecord, RetryPolicy } from './ReactiveTaskTypes';
import { isRefusedByServer } from './serverErrors';
import { createTriggerSignature, StoredTriggerConfig, toStoredConfig, TriggerConfig } from './triggerSignature';
import { readTaskDefinition, toHistoryLimit, validateTaskDefinition } from './validateTaskDefinition';
const debug = _debug('mongodash:ReactiveTaskRegistry');

export interface TaskMapEntry {
    sourceCollection: Collection<Document>;
    tasks: Map<string, ReactiveTaskInternal<Document>>;
    tasksCollection: Collection<ReactiveTaskRecord<Document>>;
    repository: ReactiveTaskRepository<Document>;
}

const withTaskName = <T>(task: string, read: () => T): T => withContext(`Task '${task}'`, read);

/**
 * Registry for managing reactive task definitions and their associated collections.
 *
 * Responsibilities:
 * - Stores task definitions and maps them to source and task collections.
 * - Initializes the `ReactiveTaskRepository` for each task collection.
 * - Provides lookup methods to retrieve tasks by name or collection.
 * - Ensures task uniqueness and validates configuration.
 */
export class ReactiveTaskRegistry {
    /** By the names of the source collections. */
    private entries = new Map<string, TaskMapEntry>();
    private tasksByIdentifiers = new Map<string, ReactiveTaskInternal<Document>>();
    private onInfo: OnInfo;
    private onError: OnError;
    private expressionChecks: Promise<void>[] = [];
    /** Checks that could not ask the database, by the name of the task. */
    private skippedChecks = new Map<string, () => Promise<void>>();
    private lastChecks: Promise<unknown> = Promise.resolve();

    constructor(onInfo: OnInfo = defaultOnInfo, onError: OnError = defaultOnError) {
        this.onInfo = onInfo;
        this.onError = onError;
    }

    public setCallbacks(onInfo: OnInfo, onError: OnError): void {
        this.onInfo = onInfo;
        this.onError = onError;
    }

    public get hasSkippedChecks(): boolean {
        return this.skippedChecks.size > 0;
    }

    /**
     * Matters for registrations that nobody awaited, or that ran without a connection to the database.
     * The calls run one after another, so a start waits for the checks that an earlier, stopped one has left behind.
     *
     * @returns Whether a task was taken out.
     */
    public finishExpressionChecks(): Promise<boolean> {
        const run = () => this.runSkippedChecks();
        const checks = this.lastChecks.then(run, run);
        this.lastChecks = checks;
        return checks;
    }

    private async runSkippedChecks(): Promise<boolean> {
        await Promise.allSettled(this.expressionChecks);
        const changes = await Promise.all(
            Array.from(this.skippedChecks, async ([taskName, check]) => {
                const { sourceCollection } = this.tasksByIdentifiers.get(taskName)!;
                try {
                    await check();
                } catch (error) {
                    if (error instanceof ServerCheckUnavailableError) return false;
                    // The entry of the collection stays, because running workers and the planner can still ask for it.
                    this.tasksByIdentifiers.delete(taskName);
                    this.getEntry(sourceCollection.collectionName).tasks.delete(taskName);
                    this.onError(error as Error);
                }
                this.skippedChecks.delete(taskName);
                return !this.tasksByIdentifiers.has(taskName);
            }),
        );
        return changes.includes(true);
    }

    public async addTask(definition: ReactiveTask<Document>): Promise<void> {
        const taskDef = readTaskDefinition(definition);
        if (this.tasksByIdentifiers.has(taskDef.task)) {
            throw new Error(`Task with name '${taskDef.task}' already exists.`);
        }
        this.refuseCollidingName('Task', taskDef.task, [...this.tasksByIdentifiers.keys()]);

        validateTaskDefinition(taskDef);
        assertClientOfSameDriver(getMongoClient());

        const { filter, watchProjection } = taskDef;
        withTaskName(taskDef.task, () => refuseUnsentParts({ filter, watchProjection }));
        assertQueryFilter(filter, taskDef.task);
        const watchExpression = withTaskName(taskDef.task, () => compileWatchProjection(watchProjection));

        const debounceMs = withTaskName(taskDef.task, () => readDuration('debounce', taskDef.debounce ?? 1000));
        if (isTooLongForDate(debounceMs)) {
            throw new Error(`Task '${taskDef.task}': 'debounce' is too long: ${debounceMs} milliseconds from now is too far for a date.`);
        }

        if (taskDef.evolution) {
            this.validateEvolutionConfig(taskDef.task, taskDef.evolution);
        }

        const retryPolicy: RetryPolicy = { ...(taskDef.retryPolicy || { type: 'exponential', min: '10s', max: '1d' }) };

        retryPolicy.resetRetriesOnDataChange ??= true;
        if (!retryPolicy.maxDuration) {
            retryPolicy.maxAttempts ??= 5;
        }

        // Parse cleanupPolicy
        const policy = taskDef.cleanupPolicy;
        const keepFor = policy?.keepFor ?? '24h';
        const isKeptForever = keepFor === Infinity;
        const deleteWhen = isKeptForever ? 'never' : (policy?.deleteWhen ?? 'sourceDocumentDeleted');
        const keepForMs = isKeptForever ? Infinity : withTaskName(taskDef.task, () => readDuration('cleanupPolicy.keepFor', keepFor));

        const retryStrategy = withTaskName(taskDef.task, () => new ReactiveTaskRetryStrategy(retryPolicy, taskDef.task));

        const sourceCollectionName = typeof taskDef.collection === 'string' ? taskDef.collection : taskDef.collection.collectionName;
        const tasksCollectionName = sourceCollectionName + '_tasks';
        this.refuseCollidingName(
            'Collection',
            sourceCollectionName,
            this.getAllEntries().map((entry) => entry.sourceCollection.collectionName),
        );
        const sourceCollection = getPrimaryCollection<Document>(sourceCollectionName);
        const requestedDb = typeof taskDef.collection === 'string' ? undefined : taskDef.collection.dbName;
        if (requestedDb && sourceCollection.dbName && requestedDb !== sourceCollection.dbName) {
            throw new Error(
                `Task '${taskDef.task}': 'collection' is in the database '${requestedDb}', but reactive tasks watch only the default database ` +
                    `of the connection, '${sourceCollection.dbName}'.`,
            );
        }

        const triggerConfig: TriggerConfig = { ...taskDef, ignoreUndefined: sourceCollection.bsonOptions?.ignoreUndefined };
        let storedConfig: StoredTriggerConfig;
        try {
            storedConfig = toStoredConfig(triggerConfig);
        } catch (e: unknown) {
            throw new Error(`Task '${taskDef.task}': MongoDB cannot store the filter or the watchProjection: ${(e as Error).message}`);
        }

        if (!this.entries.has(sourceCollectionName)) {
            const tasksCollection = getOwnCollection<ReactiveTaskRecord<Document>>(tasksCollectionName);
            const repository = new ReactiveTaskRepository(tasksCollection, this.onInfo, this.onError);
            const entry: TaskMapEntry = {
                sourceCollection,
                tasks: new Map<string, ReactiveTaskInternal<Document>>(),
                tasksCollection,
                repository,
            };
            this.entries.set(sourceCollectionName, entry);
        }

        const collectionsMapEntry = this.entries.get(sourceCollectionName)!;

        const internalTask: ReactiveTaskInternal<Document> = {
            ...taskDef,
            debounceMs,
            executionHistoryLimit: toHistoryLimit(taskDef.executionHistoryLimit),
            retryStrategy,
            storedConfig,
            triggerSignature: createTriggerSignature(triggerConfig),
            sourceCollection: collectionsMapEntry.sourceCollection,
            tasksCollection: collectionsMapEntry.tasksCollection,
            initPromise: collectionsMapEntry.repository.initPromise,
            cleanupPolicyParsed: {
                deleteWhen,
                keepForMs,
            },
            repository: collectionsMapEntry.repository,
        };

        collectionsMapEntry.tasks.set(taskDef.task, internalTask);
        this.tasksByIdentifiers.set(taskDef.task, internalTask);

        // The task is already stored: an app can call startReactiveTasks() without awaiting its registrations.
        const check = () => this.checkExpressions(internalTask, watchExpression);
        const expressionCheck = check().catch((error) => {
            if (error instanceof ServerCheckUnavailableError) {
                this.skippedChecks.set(internalTask.task, check);
                return;
            }
            this.removeTask(internalTask.task, collectionsMapEntry);
            throw error;
        });
        this.expressionChecks.push(expressionCheck);
        const indexFailure = internalTask.initPromise.then(
            () => null,
            (error: Error) => error,
        );
        await expressionCheck;
        // Not a rejection, because the task stays registered: startReactiveTasks() creates the indexes again.
        const indexError = await indexFailure;
        if (indexError) this.onError(indexError);

        this.onInfo({
            message: `Initialized ${taskDef.task}`,
            code: CODE_REACTIVE_TASK_INITIALIZED,
            task: taskDef.task,
            sourceCollection: collectionsMapEntry.sourceCollection.collectionName,
            tasksCollection: collectionsMapEntry.tasksCollection.collectionName,
        });
    }

    public getTask(taskName: string): ReactiveTaskInternal<Document> | undefined {
        return this.tasksByIdentifiers.get(taskName);
    }

    public getAllTasks(): ReactiveTaskInternal<Document>[] {
        return Array.from(this.tasksByIdentifiers.values());
    }

    public getEntry(sourceCollectionName: string): TaskMapEntry {
        const entry = this.entries.get(sourceCollectionName);
        if (!entry) {
            throw new Error(`Entry for collection '${sourceCollectionName}' not found.`);
        }
        return entry;
    }

    /** getEntry() with this name can be another entry: a task can also watch the records of other tasks. */
    public getEntryOfTasksCollection(tasksCollectionName: string): TaskMapEntry {
        const entry = this.getAllEntries().find(({ tasksCollection }) => tasksCollection.collectionName === tasksCollectionName);
        if (!entry) {
            throw new Error(`Entry for the tasks collection '${tasksCollectionName}' not found.`);
        }
        return entry;
    }

    public getAllEntries(): TaskMapEntry[] {
        return Array.from(this.entries.values());
    }

    /** Such a pair would share one state: the filter, the handler version and the reconciliation of one hide those of the other. */
    private refuseCollidingName(kind: 'Task' | 'Collection', name: string, registeredNames: string[]): void {
        const other = findMetaKeyCollision(name, registeredNames);
        if (other !== undefined) {
            throw new Error(`${kind} name '${name}' cannot be used together with '${other}': both would be stored under the same key. Rename one of them.`);
        }
    }

    /** One expression that MongoDB refuses would stop the change stream or the planning of all tasks. */
    private async checkExpressions(
        { task, sourceCollection, filter, watchProjection }: ReactiveTaskInternal<Document>,
        watchExpression: Document | string,
    ): Promise<void> {
        await this.checkCollectionType(task, sourceCollection);
        const refusals = [
            { subject: 'watchProjection', reason: watchProjection ? await findWatchProjectionRefusal(sourceCollection, watchExpression) : null },
            { subject: 'filter', reason: isEmptyFilter(filter) ? null : await findFilterRefusal(sourceCollection, filter as Document) },
        ];
        for (const { subject, reason } of refusals) {
            if (reason !== null) {
                throw new Error(`Task '${task}': MongoDB cannot run the ${subject}: ${reason}`);
            }
        }
    }

    /** MongoDB sends no changes of a view or a time-series collection, so the task would handle only the documents of the first scan. */
    private async checkCollectionType(taskName: string, { dbName, collectionName }: Collection<Document>): Promise<void> {
        const options = { nameOnly: true, ...replyWithin() };
        const findCollection = async () => getMongoClient().db(dbName).listCollections({ name: collectionName }, options).toArray();
        const [found] = await findCollection().catch((error) => {
            // A user without the privilege to list them can still have a good collection.
            if (isRefusedByServer(error)) return [];
            throw new ServerCheckUnavailableError(error.message);
        });
        const type = found?.type ?? 'collection';
        if (type === 'collection') return;
        const kind = type === 'view' ? 'a view' : `a collection of the type '${type}'`;
        throw new Error(`Task '${taskName}': '${collectionName}' is ${kind}. MongoDB does not report changes of it, so a reactive task cannot work there.`);
    }

    private removeTask(taskName: string, entry: TaskMapEntry): void {
        entry.tasks.delete(taskName);
        this.tasksByIdentifiers.delete(taskName);
        if (entry.tasks.size === 0) {
            this.entries.delete(entry.sourceCollection.collectionName);
        }
    }

    private validateEvolutionConfig(taskName: string, config: EvolutionConfig) {
        debug(`[DEBUG] Validating config for ${taskName}:`, config);
        if (typeof config.handlerVersion !== 'undefined') {
            if (typeof config.handlerVersion !== 'number' || config.handlerVersion < 0) {
                debug(`[DEBUG] Validation failed for handlerVersion: ${config.handlerVersion}`);
                throw new Error(`ReactiveTask [${taskName}]: evolution.handlerVersion must be a non-negative integer.`);
            }
        }

        if (config.onHandlerVersionChange) {
            if (!['none', 'reprocess_failed', 'reprocess_all'].includes(config.onHandlerVersionChange)) {
                throw new Error(`ReactiveTask [${taskName}]: evolution.onHandlerVersionChange must be one of ['none', 'reprocess_failed', 'reprocess_all'].`);
            }
        }

        if (typeof config.reconcileOnTriggerChange !== 'undefined') {
            if (typeof config.reconcileOnTriggerChange !== 'boolean') {
                throw new Error(`ReactiveTask [${taskName}]: evolution.reconcileOnTriggerChange must be a boolean.`);
            }
        }

        const knownKeys = ['handlerVersion', 'onHandlerVersionChange', 'reconcileOnTriggerChange'];
        const unknownKeys = Object.keys(config).filter((k) => !knownKeys.includes(k));
        if (unknownKeys.length > 0) {
            throw new Error(`ReactiveTask [${taskName}]: Unknown keys in evolution config: ${unknownKeys.join(', ')}`);
        }
    }
}
