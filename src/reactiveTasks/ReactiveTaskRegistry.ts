import * as _debug from 'debug';
import { Collection, Document } from 'mongodb';
import { getPrimaryCollection } from '../getCollection';
import { defaultOnError, OnError } from '../OnError';
import { defaultOnInfo, OnInfo } from '../OnInfo';
import { prefixFilterKeys } from '../prefixFilterKeys';
import { compileWatchProjection } from './compileWatchProjection';
import { OnMistake } from './filterMistakes';
import { findMetaKeyCollision } from './metaDocumentKeys';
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
import { createTriggerSignature } from './triggerSignature';
import { findUnknownOptions, toHistoryLimit, validateTaskDefinition } from './validateTaskDefinition';
import { ExpressionCheckUnavailableError, FilterForm, findInvalidExpressionError, TranslatedFilter, translateTaskFilter } from './validateTaskFilter';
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
     * @returns Whether a task was taken out or got another filter.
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
                const task = this.tasksByIdentifiers.get(taskName)!;
                const { filter, sourceCollection } = task;
                try {
                    await check();
                } catch (error) {
                    if (error instanceof ExpressionCheckUnavailableError) return false;
                    // The entry of the collection stays, because running workers and the planner can still ask for it.
                    this.tasksByIdentifiers.delete(taskName);
                    this.getEntry(sourceCollection.collectionName).tasks.delete(taskName);
                    this.onError(error as Error);
                }
                this.skippedChecks.delete(taskName);
                return !this.tasksByIdentifiers.has(taskName) || task.filter !== filter;
            }),
        );
        return changes.includes(true);
    }

    public async addTask(taskDef: ReactiveTask<Document>): Promise<void> {
        if (this.tasksByIdentifiers.has(taskDef.task)) {
            throw new Error(`Task with name '${taskDef.task}' already exists.`);
        }
        this.refuseCollidingName('Task', taskDef.task, [...this.tasksByIdentifiers.keys()]);

        const onMistake: OnMistake = (mistake) => this.reportMistake(`Task '${taskDef.task}': ${mistake}`);
        validateTaskDefinition(taskDef, onMistake);

        const translatedFilter = translateTaskFilter(taskDef.filter, taskDef.task);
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
        const sourceCollection = getPrimaryCollection<Document>(sourceCollectionName);
        const requestedDb = typeof taskDef.collection === 'string' ? undefined : taskDef.collection.dbName;
        if (requestedDb && sourceCollection.dbName && requestedDb !== sourceCollection.dbName) {
            onMistake(
                `'collection' is in the database '${requestedDb}', but reactive tasks watch only the default database of the connection. ` +
                    `The task runs for the collection '${sourceCollectionName}' in '${sourceCollection.dbName}' now.`,
            );
        }

        if (!this.map.has(sourceCollectionName)) {
            const tasksCollection = getPrimaryCollection<ReactiveTaskRecord<Document>>(tasksCollectionName);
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

        const { filter } = (translatedFilter.established ?? translatedFilter.corrected)!;
        const internalTask: ReactiveTaskInternal<Document> = {
            ...taskDef,
            filter,
            debounceMs,
            executionHistoryLimit: toHistoryLimit(taskDef.executionHistoryLimit),
            retryStrategy,
            triggerSignature: createTriggerSignature({ filter, watchProjection: taskDef.watchProjection as Document | undefined }),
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
        const check = () => this.checkExpressions(internalTask, translatedFilter, watchExpression);
        const expressionCheck = check().catch((error) => {
            if (error instanceof ExpressionCheckUnavailableError) {
                this.skippedChecks.set(internalTask.task, check);
                return;
            }
            this.removeTask(internalTask.task, collectionsMapEntry);
            throw error;
        });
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

    /** A released version runs the established form, so another one is used only when MongoDB cannot run it. Version 3.0 reads filters as find() does. */
    private async chooseFilter(
        { established, corrected, problem }: TranslatedFilter,
        findRefusal: (filter: Document | undefined) => Promise<Error | null>,
    ): Promise<FilterForm> {
        if (established && !(await findRefusal(established.filter))) {
            return established;
        }
        const refusal = (corrected && (await findRefusal(corrected.filter))) || problem;
        if (refusal) {
            throw refusal;
        }
        return corrected!;
    }

    private async checkExpressions(task: ReactiveTaskInternal<Document>, translated: TranslatedFilter, watchExpression: Document | string): Promise<void> {
        const findRefusal = async (subject: string, expression: unknown): Promise<Error | null> => {
            const error = await findInvalidExpressionError(task.sourceCollection, expression);
            const reason = error?.message.split(' :: caused by :: ').pop();
            return error && new Error(`Task '${task.task}': MongoDB cannot run the ${subject}: ${reason}`);
        };

        const watchRefusal = task.watchProjection ? await findRefusal('watchProjection', watchExpression) : null;
        if (watchRefusal) {
            throw watchRefusal;
        }

        const { filter, mistakes } = await this.chooseFilter(translated, async (form) =>
            // The change stream reads the same filter one level deeper.
            form ? findRefusal('filter', [form, prefixFilterKeys({ $expr: form }, 'fullDocument').$expr]) : null,
        );
        task.filter = filter;
        task.triggerSignature = createTriggerSignature({ filter, watchProjection: task.watchProjection as Document | undefined });
        for (const mistake of mistakes) {
            this.onError(new Error(`Task '${task.task}': ${mistake} This stays so in 2.x. Version 3.0 will read filters exactly as find() does.`));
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
