import { Document } from 'mongodb';
import { inspect } from 'util';
import { CleanupDeleteWhen, CleanupPolicy, ReactiveTask, RetryPolicy } from './ReactiveTaskTypes';

/** Receives a mistake that 2.x has always accepted: what is wrong and what happens now. */
export type OnMistake = (mistake: string) => void;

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

/** Refuses values that stop all the tasks, and reports those that only break this one. The values come from untyped code too. */
export function validateTaskDefinition(taskDef: ReactiveTask<Document>, onMistake: OnMistake): void {
    const { task, collection, handler, debounce, executionHistoryLimit, cleanupPolicy, evolution } = taskDef;

    if (task === undefined || task === null || String(task).includes('\0')) {
        throw new Error(`Reactive task: invalid 'task' name: ${inspect(task)}. It must be a string without null characters.`);
    }
    if (typeof task !== 'string') {
        onMistake(`'task' must be a string, got ${inspect(task)}. It is used as it is now.`);
    }

    if (collection === undefined || collection === null) {
        throw new Error(`Task '${task}': 'collection' must be a collection name or a Collection.`);
    }
    if (!(typeof collection === 'string' ? collection : collection.collectionName)) {
        onMistake(`'collection' must be a collection name or a Collection, got ${inspect(collection, { depth: 0 })}. The task never runs now.`);
    }
    if (typeof handler !== 'function') {
        onMistake(`'handler' must be a function, got ${inspect(handler)}. Every run of the task fails now.`);
    }
    if (debounce !== undefined && typeof debounce !== 'string' && !(Number.isFinite(debounce) && debounce >= 0)) {
        throw new Error(`Task '${task}': 'debounce' must be a non-negative number or a duration such as '5s'.`);
    }

    const historyLimit = toHistoryLimit(executionHistoryLimit);
    if (executionHistoryLimit !== undefined && executionHistoryLimit !== null && historyLimit !== Number(executionHistoryLimit)) {
        onMistake(`'executionHistoryLimit' must be an integer, got ${inspect(executionHistoryLimit)}. It counts as ${historyLimit} now.`);
    }
    if (cleanupPolicy !== undefined && cleanupPolicy !== null) {
        const { deleteWhen } = cleanupPolicy;
        if (typeof cleanupPolicy !== 'object') {
            onMistake(`'cleanupPolicy' must be an object, got ${inspect(cleanupPolicy)}. The default policy is used now.`);
        } else if (deleteWhen !== undefined && deleteWhen !== null && !Object.keys(DELETE_WHEN).includes(deleteWhen)) {
            onMistake(
                `'cleanupPolicy.deleteWhen' must be one of ${Object.keys(DELETE_WHEN).join(', ')}, got ${inspect(deleteWhen)}. ` +
                    `The default 'sourceDocumentDeleted' is used now.`,
            );
        }
    }
    if (Number.isNaN(evolution?.handlerVersion)) {
        onMistake(`'evolution.handlerVersion' must be a non-negative integer, got NaN. It is ignored now, so 'onHandlerVersionChange' does nothing.`);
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

export interface UnknownOption {
    name: string;
    /** The known option that the name is most likely a typo of. */
    similar?: string;
}

const findUnknownKeys = (options: object | undefined, known: object, prefix = ''): UnknownOption[] =>
    Object.entries(typeof options === 'object' ? (options ?? {}) : {})
        .filter(([key, value]) => value !== undefined && !Object.prototype.hasOwnProperty.call(known, key))
        .map(([key]) => ({ name: `${prefix}${key}`, similar: findSimilarKey(key, known) }));

/** The options that nothing reads: typos, or fields that the app keeps there for itself. */
export function findUnknownOptions(taskDef: ReactiveTask<Document>): UnknownOption[] {
    return [
        ...findUnknownKeys(taskDef, TASK_OPTIONS),
        ...findUnknownKeys(taskDef.retryPolicy, RETRY_POLICY_OPTIONS, 'retryPolicy.'),
        ...findUnknownKeys(taskDef.cleanupPolicy, CLEANUP_POLICY_OPTIONS, 'cleanupPolicy.'),
    ];
}
