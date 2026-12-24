import { Document } from 'mongodb';
import { inspect } from 'util';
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

/** Keeps the values themselves: a copy of an ObjectId or of an object with its own `toBSON()` would mean something else. */
function copyContainers<T>(value: T): T {
    if (Array.isArray(value)) return value.map(copyContainers) as T;
    if (!isContainer(value) || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) return value;
    return Object.fromEntries(Object.entries(value).map(([key, part]) => [key, copyContainers(part)])) as T;
}

/** The app can change its objects after the registration, and an option can be a getter of a class. */
export function readTaskDefinition(definition: ReactiveTask<Document>): ReactiveTask<Document> {
    const names = Object.keys(TASK_OPTIONS) as (keyof ReactiveTask<Document>)[];
    const known = Object.fromEntries(names.map((name) => [name, copyContainers(definition[name])]));
    // With the unknown options, which the validation refuses.
    const options = { ...definition, ...known } as ReactiveTask<Document>;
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

/** Levenshtein distance: how many letters to add, remove or replace. */
function countEdits(from: string, to: string): number {
    let previous = Array.from({ length: to.length + 1 }, (_, index) => index);
    for (let i = 1; i <= from.length; i++) {
        const current = [i];
        for (let j = 1; j <= to.length; j++) {
            current[j] = Math.min(previous[j] + 1, current[j - 1] + 1, previous[j - 1] + (from[i - 1] === to[j - 1] ? 0 : 1));
        }
        previous = current;
    }
    return previous[to.length];
}

function findSimilarKey(key: string, known: object): string | undefined {
    const [closest] = Object.keys(known)
        .map((name) => ({ name, edits: countEdits(key.toLowerCase(), name.toLowerCase()) }))
        .sort((a, b) => a.edits - b.edits);
    return closest.edits <= Math.min(2, key.length / 3) ? closest.name : undefined;
}

/** With the known option that each of them is most likely a typo of. */
function findUnknownOptions(options: object | null | undefined, known: object, prefix = ''): string[] {
    const describe = (key: string, similar = findSimilarKey(key, known)) => `${prefix}${key}` + (similar ? ` (did you mean '${similar}'?)` : '');
    return Object.entries(typeof options === 'object' ? (options ?? {}) : {})
        .filter(([key, value]) => value !== undefined && !Object.prototype.hasOwnProperty.call(known, key))
        .map(([key]) => describe(key));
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
