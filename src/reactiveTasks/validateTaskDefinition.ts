import { Document } from 'mongodb';
import { CleanupDeleteWhen, CleanupPolicy, ReactiveTask, RetryPolicy } from './ReactiveTaskTypes';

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

const MAX_INT32 = 2 ** 31 - 1;

/** The name is part of update paths in the meta document, where these segments are invalid or have a special meaning. */
const isUsableTaskName = (name: string): boolean =>
    !name.startsWith('$') && !name.includes('\0') && name.split('.').every((segment) => segment !== '' && segment !== '$' && !segment.startsWith('$['));

/** Refuses values that can never work. The values come from untyped code too, so nothing is taken for granted. */
export function validateTaskDefinition(taskDef: ReactiveTask<Document>): void {
    const { task, collection, handler, debounce, executionHistoryLimit, cleanupPolicy } = taskDef;

    if (task === undefined || task === null || !isUsableTaskName(String(task))) {
        throw new Error(
            `Reactive task: invalid 'task' name: ${JSON.stringify(task)}. It must be a non-empty string that does not start with '$' and has no empty part between dots.`,
        );
    }
    const refuse = (message: string): never => {
        throw new Error(`Task '${task}': ${message}`);
    };

    const collectionName: unknown = typeof collection === 'string' ? collection : collection?.collectionName;
    if (typeof collectionName !== 'string' || collectionName === '') {
        refuse(`'collection' must be a collection name or a Collection.`);
    }
    if (typeof handler !== 'function') {
        refuse(`'handler' must be a function.`);
    }
    if (debounce !== undefined && typeof debounce !== 'string' && !(Number.isFinite(debounce) && debounce >= 0)) {
        refuse(`'debounce' must be a non-negative number or a duration such as '5s'.`);
    }
    // The limit is an argument of $slice, which fails for other numbers. The task would then never finish.
    const historyLimit = Number(executionHistoryLimit ?? 0);
    if (!Number.isInteger(historyLimit) || Math.abs(historyLimit) > MAX_INT32) {
        refuse(`'executionHistoryLimit' must be an integer.`);
    }
    if (cleanupPolicy !== undefined && cleanupPolicy !== null) {
        if (typeof cleanupPolicy !== 'object') {
            refuse(`'cleanupPolicy' must be an object.`);
        }
        const { deleteWhen } = cleanupPolicy;
        if (deleteWhen !== undefined && deleteWhen !== null && !Object.keys(DELETE_WHEN).includes(deleteWhen)) {
            refuse(`'cleanupPolicy.deleteWhen' must be one of ${Object.keys(DELETE_WHEN).join(', ')}, got ${JSON.stringify(deleteWhen)}.`);
        }
    }
}

const unknownKeys = (options: object | undefined, known: object, prefix = ''): string[] =>
    Object.entries(options ?? {})
        .filter(([key, value]) => value !== undefined && !Object.prototype.hasOwnProperty.call(known, key))
        .map(([key]) => `${prefix}${key}`);

/** Names of the options that nothing reads, most likely typos. */
export function findUnknownOptions(taskDef: ReactiveTask<Document>): string[] {
    return [
        ...unknownKeys(taskDef, TASK_OPTIONS),
        ...unknownKeys(taskDef.retryPolicy, RETRY_POLICY_OPTIONS, 'retryPolicy.'),
        ...unknownKeys(taskDef.cleanupPolicy, CLEANUP_POLICY_OPTIONS, 'cleanupPolicy.'),
    ];
}
