import { Document } from 'mongodb';
import { inspect } from 'util';
import { describeUnknownNames, findSimilarName } from '../unknownValues';
import { isContainer } from './queryFilter';
import { CleanupDeleteWhen, CleanupPolicy, ReactiveTask, RetryPolicy } from './ReactiveTaskTypes';

const { Duration } = require('@sapphire/duration');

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
const DELETE_WHEN: Record<CleanupDeleteWhen, true> = { sourceDocumentDeleted: true, sourceDocumentDeletedOrNoLongerMatching: true, never: true };

const DEFAULT_HISTORY_LIMIT = 5;

/** The negative limit is an argument of `$slice`. With anything else than a 32-bit integer, the result of a run cannot be stored. */
export function toHistoryLimit(limit: number | undefined | null): number {
    const integer = Math.trunc(Number(limit ?? DEFAULT_HISTORY_LIMIT));
    return Number.isNaN(integer) ? DEFAULT_HISTORY_LIMIT : Math.max(1 - 2 ** 31, Math.min(integer, 2 ** 31));
}

const isPlainObject = (value: object): boolean => [Object.prototype, null].includes(Object.getPrototypeOf(value));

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
    // An instance of a class can have fields of its own, such as an injected service. Only a likely typo of an option is a mistake there.
    const isMistake = (name: string) => isPlainObject(definition) || (!name.startsWith('_') && findSimilarName(name, names) !== undefined);
    const mistakes = Object.entries(definition).filter(([name]) => !Object.keys(known).includes(name) && isMistake(name));
    // The validation refuses the mistakes.
    const options = { ...known, ...Object.fromEntries(mistakes) } as ReactiveTask<Document>;
    if (typeof options.handler === 'function') options.handler = options.handler.bind(definition);
    return options;
}

/** Refuses values that can never work. The values come from untyped code too. */
export function validateTaskDefinition(taskDef: ReactiveTask<Document>): void {
    const { task, collection, handler, debounce, executionHistoryLimit, cleanupPolicy, evolution, watchProjection } = taskDef;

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
        refuse(`'debounce' must be a non-negative number or a duration such as '5s'.`);
    }
    if (executionHistoryLimit !== undefined && executionHistoryLimit !== null && toHistoryLimit(executionHistoryLimit) !== Number(executionHistoryLimit)) {
        refuse(`'executionHistoryLimit' must be an integer, got ${inspect(executionHistoryLimit)}.`);
    }
    if (cleanupPolicy !== undefined && cleanupPolicy !== null) {
        const { deleteWhen, keepFor } = cleanupPolicy;
        if (typeof cleanupPolicy !== 'object' || Array.isArray(cleanupPolicy)) {
            refuse(`'cleanupPolicy' must be an object, got ${inspect(cleanupPolicy)}.`);
        }
        if (deleteWhen !== undefined && deleteWhen !== null && !Object.keys(DELETE_WHEN).includes(deleteWhen)) {
            refuse(`'cleanupPolicy.deleteWhen' must be one of ${Object.keys(DELETE_WHEN).join(', ')}, got ${inspect(deleteWhen)}.`);
        }
        if (typeof keepFor === 'number' && !(keepFor >= 0)) {
            refuse(`'cleanupPolicy.keepFor' must be a non-negative number or a duration such as '24h', got ${keepFor}.`);
        }
    }
    // Ignored, a mistyped filter would run the task for every document, and a mistyped policy would delete records.
    const unknownOptions = [
        ...findUnknownOptions(taskDef, TASK_OPTIONS),
        ...findUnknownOptions(taskDef.retryPolicy, RETRY_POLICY_OPTIONS, 'retryPolicy.'),
        ...findUnknownOptions(cleanupPolicy, CLEANUP_POLICY_OPTIONS, 'cleanupPolicy.'),
    ];
    if (unknownOptions.length > 0) {
        refuse(`unknown options: ${unknownOptions.join(', ')}.`);
    }
    if (Number.isNaN(evolution?.handlerVersion)) {
        refuse(`'evolution.handlerVersion' must be a non-negative integer, got NaN.`);
    }
}

function findUnknownOptions(options: unknown, known: object, prefix = ''): string[] {
    if (typeof options !== 'object' || options === null) return [];
    const names = Object.entries(options).flatMap(([name, value]) => (value === undefined ? [] : name));
    return describeUnknownNames(names, Object.keys(known)).map((description) => prefix + description);
}

/**
 * Strict, because the cleanup deletes records for good: `Duration` alone reads '3M' as 3 minutes and leaves out what it does not know.
 *
 * @returns NaN when the text is not a list of numbers with their units.
 */
export function parseKeepFor(text: string): number {
    const parts = /^(\s*(\d+|\d*\.\d+)\s*[a-zµμ]+)+\s*$/i.test(text) ? text.match(/[\d.]+\s*[a-zµμ]+/gi)! : [];
    const isKnown = (part: string) => !/\dM$/.test(part.replace(/\s/g, '')) && new Duration(part.replace(/[\d.]+/, '1')).offset > 0;
    return parts.length > 0 && parts.every(isKnown) ? new Duration(text).offset : NaN;
}
