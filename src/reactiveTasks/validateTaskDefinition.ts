import { Document } from 'mongodb';
import { inspect } from 'util';
import { findUnknownOptions, isMistakenOption, isPlainObject } from '../unknownValues';
import { isContainer } from './queryFilter';
import { CleanupDeleteWhen, CleanupPolicy, EvolutionConfig, ReactiveTask, RetryPolicy } from './ReactiveTaskTypes';

type KeyOfUnion<T> = T extends unknown ? keyof T : never;

// Records, so that a new option does not compile until it is listed here.
const TASK_OPTIONS: Record<keyof ReactiveTask<Document>, true> = {
    collection: true,
    task: true,
    watchProjection: true,
    filter: true,
    handler: true,
    debounce: true,
    retryPolicy: true,
    executionHistoryLimit: true,
    evolution: true,
    cleanupPolicy: true,
};
const RETRY_POLICY_OPTIONS: Record<KeyOfUnion<RetryPolicy>, true> = {
    type: true,
    maxAttempts: true,
    maxDuration: true,
    resetRetriesOnDataChange: true,
    min: true,
    max: true,
    factor: true,
    interval: true,
    intervals: true,
    expression: true,
};
const CLEANUP_POLICY_OPTIONS: Record<keyof CleanupPolicy, true> = { deleteWhen: true, keepFor: true };
const EVOLUTION_OPTIONS: Record<keyof EvolutionConfig, true> = { handlerVersion: true, onHandlerVersionChange: true, reconcileOnTriggerChange: true };
const VERSION_CHANGE: Record<NonNullable<EvolutionConfig['onHandlerVersionChange']>, true> = { none: true, reprocess_failed: true, reprocess_all: true };
const DELETE_WHEN: Record<CleanupDeleteWhen, true> = { sourceDocumentDeleted: true, sourceDocumentDeletedOrNoLongerMatching: true, never: true };

const DEFAULT_HISTORY_LIMIT = 5;

/** The negative limit is an argument of `$slice`. With anything else than a 32-bit integer, the result of a run cannot be stored. */
export function toHistoryLimit(limit: number | undefined | null): number {
    const integer = Math.trunc(Number(limit ?? DEFAULT_HISTORY_LIMIT));
    return Number.isNaN(integer) ? DEFAULT_HISTORY_LIMIT : Math.max(0, Math.min(integer, 2 ** 31));
}

/** Keeps the values themselves: a copy of an ObjectId or of an object with its own `toBSON()` would mean something else. */
function copyContainers<T>(value: T): T {
    if (Array.isArray(value)) return value.map(copyContainers) as T;
    if (!isContainer(value) || !isPlainObject(value)) return value;
    return Object.fromEntries(Object.entries(value).map(([key, part]) => [key, copyContainers(part)])) as T;
}

/** The app can change its objects after the registration, and an option can be a getter of a class. */
export function readTaskDefinition(definition: ReactiveTask<Document>): ReactiveTask<Document> {
    const names = Object.keys(TASK_OPTIONS) as (keyof ReactiveTask<Document>)[];
    const known = Object.fromEntries(names.map((name) => [name, copyContainers(definition[name])]));
    const mistakes = Object.entries(definition).filter(([name]) => isMistakenOption(definition, name, names));
    // The validation refuses the mistakes.
    const options = { ...known, ...Object.fromEntries(mistakes) } as ReactiveTask<Document>;
    if (typeof options.handler === 'function') options.handler = options.handler.bind(definition);
    return options;
}

const isGiven = (value: unknown): boolean => value !== undefined && value !== null;

/** Refuses values that can never work. The values come from untyped code too. */
export function validateTaskDefinition(taskDef: ReactiveTask<Document>): void {
    const { task, collection, handler, debounce, executionHistoryLimit, cleanupPolicy, retryPolicy, evolution, watchProjection } = taskDef;

    if (typeof task !== 'string' || task.includes('\0')) {
        throw new Error(`Reactive task: invalid 'task' name: ${inspect(task)}. It must be a string without null characters.`);
    }
    const refuse = (mistake: string): never => {
        throw new Error(`Task '${task}': ${mistake}`);
    };

    if (!(typeof collection === 'string' ? collection : collection?.collectionName)) {
        refuse(`'collection' must be a collection name or a Collection, got ${inspect(collection, { depth: 0 })}.`);
    }
    if (typeof handler !== 'function') {
        refuse(`'handler' must be a function, got ${inspect(handler)}.`);
    }
    if (watchProjection && !isContainer(watchProjection)) {
        refuse(`'watchProjection' must be an object such as { status: 1 }, got ${inspect(watchProjection)}.`);
    }
    if (debounce !== undefined && typeof debounce !== 'string' && !(Number.isFinite(debounce) && debounce >= 0)) {
        refuse(`'debounce' must be a non-negative number or a duration such as '5s', got ${inspect(debounce)}.`);
    }
    if (isGiven(executionHistoryLimit) && toHistoryLimit(executionHistoryLimit) !== Number(executionHistoryLimit)) {
        refuse(`'executionHistoryLimit' must be an integer from 0 up, got ${inspect(executionHistoryLimit)}.`);
    }
    for (const [name, group] of Object.entries({ cleanupPolicy, retryPolicy, evolution })) {
        if (isGiven(group) && (typeof group !== 'object' || Array.isArray(group))) refuse(`'${name}' must be an object, got ${inspect(group)}.`);
    }
    const { deleteWhen, keepFor } = cleanupPolicy ?? {};
    if (isGiven(deleteWhen) && !Object.keys(DELETE_WHEN).includes(deleteWhen!)) {
        refuse(`'cleanupPolicy.deleteWhen' must be one of ${Object.keys(DELETE_WHEN).join(', ')}, got ${inspect(deleteWhen)}.`);
    }
    if (typeof keepFor === 'number' && !(keepFor >= 0)) {
        refuse(`'cleanupPolicy.keepFor' must be a non-negative number or a duration such as '24h', got ${keepFor}.`);
    }
    const { resetRetriesOnDataChange } = retryPolicy ?? {};
    if (isGiven(resetRetriesOnDataChange) && typeof resetRetriesOnDataChange !== 'boolean') {
        refuse(`'retryPolicy.resetRetriesOnDataChange' must be true or false, got ${inspect(resetRetriesOnDataChange)}.`);
    }
    const { handlerVersion, onHandlerVersionChange, reconcileOnTriggerChange } = evolution ?? {};
    if (handlerVersion !== undefined && !(typeof handlerVersion === 'number' && handlerVersion >= 0)) {
        refuse(`'evolution.handlerVersion' must be a non-negative integer, got ${inspect(handlerVersion)}.`);
    }
    if (isGiven(onHandlerVersionChange) && !Object.keys(VERSION_CHANGE).includes(onHandlerVersionChange!)) {
        refuse(`'evolution.onHandlerVersionChange' must be one of ${Object.keys(VERSION_CHANGE).join(', ')}, got ${inspect(onHandlerVersionChange)}.`);
    }
    if (reconcileOnTriggerChange !== undefined && typeof reconcileOnTriggerChange !== 'boolean') {
        refuse(`'evolution.reconcileOnTriggerChange' must be true or false, got ${inspect(reconcileOnTriggerChange)}.`);
    }
    // Ignored, a mistyped filter would run the task for every document, and a mistyped policy would delete records.
    const unknownOptions = [
        ...findUnknownOptions(taskDef, TASK_OPTIONS),
        ...findUnknownOptions(retryPolicy, RETRY_POLICY_OPTIONS, 'retryPolicy.'),
        ...findUnknownOptions(cleanupPolicy, CLEANUP_POLICY_OPTIONS, 'cleanupPolicy.'),
        ...findUnknownOptions(evolution, EVOLUTION_OPTIONS, 'evolution.'),
    ];
    if (unknownOptions.length > 0) {
        refuse(`unknown options: ${unknownOptions.join(', ')}.`);
    }
}
