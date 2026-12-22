import { Document } from 'mongodb';
import { inspect } from 'util';
import { OnMistake } from './queryToExpression';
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

/** The name is part of update paths in the meta document, where these segments are invalid or have a special meaning. */
const isUsableTaskName = (name: string): boolean =>
    !name.startsWith('$') && !name.includes('\0') && name.split('.').every((segment) => segment !== '' && segment !== '$' && !segment.startsWith('$['));

/** Refuses values that stop all the tasks, and reports those that only break this one. The values come from untyped code too. */
export function validateTaskDefinition(taskDef: ReactiveTask<Document>, onMistake: OnMistake): void {
    const { task, collection, handler, debounce, executionHistoryLimit, cleanupPolicy, evolution } = taskDef;

    if (task === undefined || task === null || !isUsableTaskName(String(task))) {
        throw new Error(
            `Reactive task: invalid 'task' name: ${JSON.stringify(task)}. It must be a non-empty string that does not start with '$' and has no empty part between dots.`,
        );
    }

    if (collection === '') {
        onMistake(`'collection' is an empty name. The task never runs now.`);
    } else if (!collection || (typeof collection !== 'string' && typeof collection !== 'object')) {
        throw new Error(`Task '${task}': 'collection' must be a collection name or a Collection.`);
    }
    if (typeof handler !== 'function') {
        onMistake(`'handler' must be a function, got ${inspect(handler)}. Every run of the task fails now.`);
    }
    if (debounce !== undefined && typeof debounce !== 'string' && !(Number.isFinite(debounce) && debounce >= 0)) {
        throw new Error(`Task '${task}': 'debounce' must be a non-negative number or a duration such as '5s'.`);
    }

    // The negative limit is an argument of $slice, which takes only 32-bit integers.
    const sliceSize = -Number(executionHistoryLimit ?? 0);
    if (sliceSize !== (sliceSize | 0)) {
        onMistake(
            `'executionHistoryLimit' must be an integer, got ${inspect(executionHistoryLimit)}. The task never finishes now, and its handler runs again and again.`,
        );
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

const unknownKeys = (options: object | undefined, known: object, prefix = ''): string[] =>
    Object.entries(typeof options === 'object' ? (options ?? {}) : {})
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
