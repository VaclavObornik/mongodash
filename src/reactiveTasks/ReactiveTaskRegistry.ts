import * as _debug from 'debug';
import { Collection, Document } from 'mongodb';
import { getCollection } from '../getCollection';
import { defaultOnError, OnError } from '../OnError';
import { defaultOnInfo, OnInfo } from '../OnInfo';
import { prefixFilterKeys } from '../prefixFilterKeys';
import { compileWatchProjection } from './compileWatchProjection';
import { findMetaKeyCollision } from './metaDocumentKeys';
import { OnMistake } from './queryToExpression';
import { ReactiveTaskRepository } from './ReactiveTaskRepository';
import { ReactiveTaskRetryStrategy } from './ReactiveTaskRetryStrategy';
import {
    CODE_REACTIVE_TASK_INITIALIZED,
    CODE_REACTIVE_TASK_UNKNOWN_OPTIONS,
    EvolutionConfig,
    ReactiveTask,
    ReactiveTaskInternal,
    ReactiveTaskRecord,
    RetryPolicy,
} from './ReactiveTaskTypes';
import { findUnknownOptions, validateTaskDefinition } from './validateTaskDefinition';
import { ExpressionCheckUnavailableError, findInvalidExpressionError, normalizeTaskFilter, translateWrongFilter } from './validateTaskFilter';
const debug = _debug('mongodash:ReactiveTaskRegistry');

const { Duration } = require('@sapphire/duration');

export interface TaskMapEntry {
    sourceCollection: Collection<Document>;
    tasks: Map<string, ReactiveTaskInternal<Document>>;
    tasksCollection: Collection<ReactiveTaskRecord<Document>>;
    repository: ReactiveTaskRepository<Document>;
}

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
    private map = new Map<string, TaskMapEntry>();
    private tasksByIdentifiers = new Map<string, ReactiveTaskInternal<Document>>();
    private onInfo: OnInfo;
    private onError: OnError;
    private expressionChecks: Promise<void>[] = [];
    /** Checks that could not ask the database, by the name of the task. */
    private skippedChecks = new Map<string, () => Promise<void>>();

    constructor(onInfo: OnInfo = defaultOnInfo, onError: OnError = defaultOnError) {
        this.onInfo = onInfo;
        this.onError = onError;
    }

    public setCallbacks(onInfo: OnInfo, onError: OnError): void {
        this.onInfo = onInfo;
        this.onError = onError;
    }

    /** Matters for registrations that nobody awaited, or that ran without a connection to the database. */
    public async finishExpressionChecks(): Promise<void> {
        await Promise.allSettled(this.expressionChecks);
        const skippedChecks = Array.from(this.skippedChecks.values());
        this.skippedChecks.clear();
        await Promise.all(skippedChecks.map((check) => check().catch(this.onError)));
    }

    public async addTask(taskDef: ReactiveTask<Document>): Promise<void> {
        if (this.tasksByIdentifiers.has(taskDef.task)) {
            throw new Error(`Task with name '${taskDef.task}' already exists.`);
        }
        this.refuseCollidingName('Task', taskDef.task, [...this.tasksByIdentifiers.keys()]);

        const onMistake: OnMistake = (mistake) => this.reportMistake(`Task '${taskDef.task}': ${mistake}`);
        validateTaskDefinition(taskDef, onMistake);

        let normalizedFilter: Document | undefined;
        let refusal: Error | null = null;
        try {
            normalizedFilter = normalizeTaskFilter(taskDef.filter, taskDef.task, onMistake);
        } catch (error) {
            refusal = error as Error;
            normalizedFilter = translateWrongFilter(taskDef.filter!) ?? undefined;
            if (!normalizedFilter) {
                throw refusal;
            }
        }
        let watchExpression: Document | string;
        try {
            watchExpression = compileWatchProjection(taskDef.watchProjection);
        } catch (e: unknown) {
            throw new Error(`Task '${taskDef.task}': ${(e as Error).message}`);
        }

        // Parse debounce (Fail Fast)
        let debounceMs = 1000;
        if (taskDef.debounce !== undefined) {
            if (typeof taskDef.debounce === 'number') {
                debounceMs = taskDef.debounce;
            } else {
                const parsed = new Duration(taskDef.debounce).offset;
                if (parsed === null || parsed === undefined || parsed < 0 || Number.isNaN(parsed)) {
                    throw new Error(
                        `Task '${taskDef.task}': Invalid duration format for 'debounce': '${taskDef.debounce}'. Use formats like '100ms', '1s', '5m'.`,
                    );
                }
                debounceMs = parsed;
            }
        }

        if (taskDef.evolution) {
            this.validateEvolutionConfig(taskDef.task, taskDef.evolution);
        }

        const retryPolicy: RetryPolicy = { ...(taskDef.retryPolicy || { type: 'exponential', min: '10s', max: '1d' }) };

        if (retryPolicy.resetRetriesOnDataChange === undefined) {
            retryPolicy.resetRetriesOnDataChange = true;
        }

        if (retryPolicy.maxAttempts === undefined && !retryPolicy.maxDuration) {
            retryPolicy.maxAttempts = 5;
        }

        // Parse cleanupPolicy
        const policy = taskDef.cleanupPolicy;
        const deleteWhen = policy?.deleteWhen ?? 'sourceDocumentDeleted';
        const keepForInput = policy?.keepFor ?? '24h';
        let keepForMs: number;

        if (typeof keepForInput === 'number') {
            keepForMs = keepForInput;
        } else {
            const parsed = new Duration(keepForInput).offset;
            if (parsed === null || parsed === undefined || parsed < 0 || Number.isNaN(parsed)) {
                throw new Error(
                    `Task '${taskDef.task}': Invalid duration format for 'cleanupPolicy.keepFor': '${keepForInput}'. Use formats like '100ms', '1s', '5m', '1h', '24h'.`,
                );
            }
            keepForMs = parsed;
        }

        const retryStrategy = new ReactiveTaskRetryStrategy(retryPolicy);

        const sourceCollectionName = typeof taskDef.collection === 'string' ? taskDef.collection : taskDef.collection.collectionName;
        const tasksCollectionName = sourceCollectionName + '_tasks';
        this.refuseCollidingName(
            'Collection',
            sourceCollectionName,
            this.getAllEntries().map((entry) => entry.sourceCollection.collectionName),
        );
        const sourceCollection = getCollection<Document>(sourceCollectionName);
        const requestedDb = typeof taskDef.collection === 'string' ? undefined : taskDef.collection.dbName;
        if (requestedDb && sourceCollection.dbName && requestedDb !== sourceCollection.dbName) {
            onMistake(
                `'collection' is in the database '${requestedDb}', but reactive tasks watch only the default database of the connection. ` +
                    `The task runs for the collection '${sourceCollectionName}' in '${sourceCollection.dbName}' now.`,
            );
        }

        if (!this.map.has(sourceCollectionName)) {
            const tasksCollection = getCollection<ReactiveTaskRecord<Document>>(tasksCollectionName);
            const repository = new ReactiveTaskRepository(tasksCollection, this.onInfo, this.onError);
            const entry: TaskMapEntry = {
                sourceCollection,
                tasks: new Map<string, ReactiveTaskInternal<Document>>(),
                tasksCollection,
                repository,
            };
            // store in both directions for easy lookup
            this.map.set(sourceCollectionName, entry);
            this.map.set(tasksCollectionName, entry);
        }

        const collectionsMapEntry = this.map.get(sourceCollectionName)!;

        const internalTask: ReactiveTaskInternal<Document> = {
            ...taskDef,
            filter: normalizedFilter,
            debounceMs,
            executionHistoryLimit: taskDef.executionHistoryLimit ?? 5,
            retryStrategy,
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

        const unknownOptions = findUnknownOptions(taskDef);
        if (unknownOptions.length > 0) {
            const names = unknownOptions.map(({ name, similar }) => (similar ? `${name} (did you mean '${similar}'?)` : name));
            this.onInfo({
                message: `Task '${taskDef.task}': unknown options are ignored: ${names.join(', ')}.`,
                code: CODE_REACTIVE_TASK_UNKNOWN_OPTIONS,
                task: taskDef.task,
                options: unknownOptions.map(({ name }) => name),
            });
        }

        // The task is already stored: an app can call startReactiveTasks() without awaiting its registrations.
        const check = (): Promise<void> =>
            this.checkExpressions(internalTask, taskDef.filter, refusal, watchExpression).catch((error) => {
                if (error instanceof ExpressionCheckUnavailableError) {
                    this.skippedChecks.set(internalTask.task, check);
                    return;
                }
                this.removeTask(internalTask.task, collectionsMapEntry);
                throw error;
            });
        const expressionCheck = check();
        this.expressionChecks.push(expressionCheck);
        await Promise.all([expressionCheck, internalTask.initPromise]);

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

    public getEntry(collectionName: string): TaskMapEntry {
        const entry = this.map.get(collectionName);
        if (!entry) {
            throw new Error(`Entry for collection '${collectionName}' not found.`);
        }
        return entry;
    }

    public getAllEntries(): TaskMapEntry[] {
        // Filter out duplicates (map has entries for both source and tasks collection names)
        // We can iterate over source collection names if we knew them, or filter by unique tasksCollection
        const uniqueEntries = new Set<TaskMapEntry>();
        for (const entry of this.map.values()) {
            uniqueEntries.add(entry);
        }
        return Array.from(uniqueEntries);
    }

    /** Such a pair would share one state: the filter, the handler version and the reconciliation of one hide those of the other. */
    private refuseCollidingName(kind: 'Task' | 'Collection', name: string, registeredNames: string[]): void {
        const other = findMetaKeyCollision(name, registeredNames);
        if (other !== undefined) {
            throw new Error(`${kind} name '${name}' cannot be used together with '${other}': both would be stored under the same key. Rename one of them.`);
        }
    }

    /** An app that has always run with a mistake must still start after an upgrade within 2.x. Version 3.0: throw the error here. */
    private reportMistake(mistake: string): void {
        this.onError(new Error(`${mistake} Version 3.0 will refuse it.`));
    }

    /** Uses the expression of a wrong filter only when MongoDB accepts it: otherwise it would stop the change stream that all tasks share. */
    private async checkExpressions(
        task: ReactiveTaskInternal<Document>,
        originalFilter: Document | undefined,
        refusal: Error | null,
        watchExpression: Document | string,
    ): Promise<void> {
        const findRefusal = async (subject: string, expression: unknown): Promise<Error | null> => {
            const error = await findInvalidExpressionError(task.sourceCollection, expression);
            const reason = error?.message.split(' :: caused by :: ').pop();
            return error && new Error(`Task '${task.task}': MongoDB cannot run the ${subject}: ${reason}`);
        };

        // The change stream reads the same filter one level deeper.
        const findFilterRefusal = (filter: Document) => findRefusal('filter', [filter, prefixFilterKeys({ $expr: filter }, 'fullDocument').$expr]);

        const [filterRefusal, watchRefusal] = await Promise.all([
            refusal ?? (task.filter ? findFilterRefusal(task.filter) : null),
            task.watchProjection ? findRefusal('watchProjection', watchExpression) : null,
        ]);
        const wrongFilter = filterRefusal && translateWrongFilter(originalFilter!);
        if (filterRefusal && (!wrongFilter || (await findFilterRefusal(wrongFilter)))) {
            throw filterRefusal;
        }
        if (watchRefusal) {
            throw watchRefusal;
        }
        if (filterRefusal) {
            task.filter = wrongFilter!;
            this.reportMistake(
                `${filterRefusal.message.replace(/\.?$/, '.')} The filter does not check the fields as written now, so too many documents can match, or none.`,
            );
        }
    }

    private removeTask(taskName: string, entry: TaskMapEntry): void {
        entry.tasks.delete(taskName);
        this.tasksByIdentifiers.delete(taskName);
        if (entry.tasks.size === 0) {
            this.map.delete(entry.sourceCollection.collectionName);
            this.map.delete(entry.tasksCollection.collectionName);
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
