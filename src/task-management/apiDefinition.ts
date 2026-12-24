import type { CronTaskRun, CronTaskStatus } from '../cronTasks';
import type { ReactiveTaskStatus } from '../reactiveTasks/ReactiveTaskTypes';
import type {
    GetCronTasksRequest,
    GetCronTasksResponse,
    GetInfoResponse,
    GetReactiveTasksRequest,
    GetReactiveTasksResponse,
    ReactiveTaskRecordFilter,
    RetryReactiveTasksRequest,
    RetryReactiveTasksResponse,
    TriggerCronTaskRequest,
    TriggerCronTaskResponse,
} from './types';

/*
 * The HTTP API of the dashboard. `serveDashboard` finds its routes and checks its input by this definition,
 * and `tools/generate-openapi.ts` turns it into `dist/openapi.json`.
 */

/** Every value of a text, with its meaning. */
type Values<V extends string = string> = Readonly<Record<V, string>>;

export interface TextField {
    readonly type: 'text';
    readonly description: string;
    readonly example?: string;
    readonly values?: Values;
    /** A list of texts works too. */
    readonly list?: true;
    /** One text can have more values, separated by commas. */
    readonly commaSeparated?: true;
    /** `0` and `false` can be ids, so they are not the same as a blank value. */
    readonly isId?: true;
    readonly required?: true;
}

export interface FlagField {
    readonly type: 'flag';
    readonly description: string;
}

export interface IntegerField {
    readonly type: 'integer';
    readonly description: string;
    readonly minimum: number;
    readonly maximum?: number;
    readonly default: number;
}

export type Field = TextField | FlagField | IntegerField;
export type Fields = Readonly<Record<string, Field>>;

/** The JSON form of `T`: it must describe each property, mark the optional ones and list every value of an enum. */
type SchemaOf<T> = unknown extends T
    ? { readonly type: 'any'; readonly description: string }
    : [Extract<T, Date>] extends [never]
      ? [T] extends [string]
          ? { readonly type: 'string'; readonly description?: string } & (string extends T ? unknown : { readonly values: Values<T> })
          : [T] extends [number]
            ? { readonly type: 'integer'; readonly description?: string }
            : [T] extends [boolean]
              ? { readonly type: 'boolean'; readonly description?: string }
              : T extends readonly (infer Item)[]
                ? { readonly type: 'array'; readonly description?: string; readonly items: SchemaOf<Item> }
                : { readonly type: 'object'; readonly description?: string; readonly properties: { readonly [K in keyof T]-?: PropertyOf<T[K]> } }
      : { readonly type: 'date'; readonly description?: string };

type PropertyOf<T> = SchemaOf<Exclude<T, null | undefined>> &
    (unknown extends T
        ? { readonly optional?: true; readonly nullable?: true }
        : (undefined extends T ? { readonly optional: true } : { readonly optional?: never }) &
              (null extends T ? { readonly nullable: true } : { readonly nullable?: never }));

export type Schema = { readonly description?: string; readonly optional?: true; readonly nullable?: true } & (
    | { readonly type: 'any' | 'integer' | 'boolean' | 'date' }
    | { readonly type: 'string'; readonly values?: Values }
    | { readonly type: 'array'; readonly items: Schema }
    | { readonly type: 'object'; readonly properties: Readonly<Record<string, Schema>> }
);

export type Rule = 'ignored' | 'refused';

export interface Route {
    readonly method: 'GET' | 'POST';
    readonly path: string;
    readonly tag: string;
    readonly summary: string;
    readonly description: string;
    /** Query parameters of a GET, or fields of the JSON body of a POST. */
    readonly fields: Fields;
    readonly unknownFields: Rule;
    /** Blank is `""` or `null`. */
    readonly blankFields: Rule;
    /** For fields with `values`. An ignored value selects nothing. */
    readonly unknownValues: Rule;
    /** The request needs at least one other field, or this flag alone. */
    readonly flagInsteadOfFilter?: string;
    readonly response: { readonly description: string; readonly schema: Schema };
    /** When each error happens, by its HTTP status. */
    readonly errors: Readonly<Record<number, string>>;
}

const reactiveTaskStatuses = {
    pending: 'waits for its next run',
    processing: 'runs now',
    processing_dirty: 'runs now, and runs once more afterwards, because its source document has changed or somebody retried it',
    completed: 'the last run was successful',
    failed: 'all attempts failed',
} satisfies Values<ReactiveTaskStatus>;

const cronTaskStatuses = {
    idle: 'waits for its next run',
    scheduled: 'someone triggered it, and it starts soon',
    running: 'runs now',
    locked: 'reserved. The API does not return it now',
    failed: 'the last run failed',
} satisfies Values<CronTaskStatus>;

export const taskFilterFields = {
    task: { type: 'text', list: true, description: 'Tasks with this name.', example: 'send-welcome-email' },
    collection: { type: 'text', description: 'Tasks whose source collection has this name.', example: 'users' },
    status: {
        type: 'text',
        list: true,
        commaSeparated: true,
        values: reactiveTaskStatuses,
        description: 'Tasks with this status, or with one of several statuses.',
        example: 'failed',
    },
    errorMessage: {
        type: 'text',
        description: 'Tasks whose last error contains this text, in any letter case. A text longer than about 16 kB is an error.',
        example: 'timeout',
    },
    hasError: { type: 'flag', description: 'Tasks with a last error (true) or without one (false).' },
    sourceDocId: {
        type: 'text',
        isId: true,
        description:
            'Tasks of the source document with this id. Text in the form of an ObjectId, a number, a UUID or an ISO date, as the list shows them, also finds an id of that type.',
        example: '6b2ae07d1f0c4a0012345678',
    },
    _id: { type: 'text', list: true, isId: true, description: 'Task records with this id. It is the _id from the list.', example: '6b2ae07d1f0c4a0087654321' },
} as const satisfies Record<keyof ReactiveTaskRecordFilter, Field>;

export const pageFields = {
    limit: {
        type: 'integer',
        minimum: 1,
        maximum: 500,
        default: 50,
        description: 'The largest number of items to return. A value out of the range is changed to the nearest allowed one. 0 means the default.',
    },
    skip: { type: 'integer', minimum: 0, default: 0, description: 'The number of items to leave out from the start.' },
} as const satisfies Fields;

const pageSchemas = {
    total: { type: 'integer', description: 'The number of all items that match, on all pages.' },
    limit: { type: 'integer', description: 'The limit that was used.' },
    offset: { type: 'integer', description: 'The number of items that were left out from the start.' },
} as const;

export const reactiveTaskSchema = {
    type: 'object',
    description: 'One task record: one reactive task for one source document.',
    properties: {
        _id: { type: 'string', description: 'The id of the task record.' },
        task: { type: 'string', description: 'The name of the task.' },
        sourceDocId: {
            type: 'any',
            description:
                'The id of the source document. An ObjectId is a string here, and so is a whole number that is too large for a JSON number. Any other id keeps its JSON form.',
        },
        status: { type: 'string', values: reactiveTaskStatuses },
        attempts: { type: 'integer', description: 'The number of attempts since the last change of the source document, retry by hand or deferral.' },
        nextRunAt: { type: 'date', nullable: true, description: 'When the task can run next. null when no run is planned.' },
        dueAt: { type: 'date', description: 'When the task is due for the latest change of its source document, or for the latest retry by hand.' },
        createdAt: { type: 'date', description: 'When the record was created.' },
        updatedAt: { type: 'date', description: 'When the task was last planned because of a change or a retry.' },
        startedAt: { type: 'date', optional: true, nullable: true, description: 'When the last run started.' },
        completedAt: { type: 'date', optional: true, nullable: true, description: 'When the last successful run ended.' },
        firstErrorAt: { type: 'date', optional: true, nullable: true, description: 'When the first of the current errors happened.' },
        lastError: { type: 'string', optional: true, nullable: true, description: 'The error of the last run. null after a success. A very long text is cut.' },
        lastFinalizedAt: { type: 'date', optional: true, nullable: true, description: 'When the last run ended.' },
        lastSuccess: {
            type: 'object',
            optional: true,
            nullable: true,
            description: 'The last successful run.',
            properties: {
                at: { type: 'date', description: 'When it ended.' },
                durationMs: { type: 'integer', description: 'How long it took, in milliseconds.' },
            },
        },
        executionHistory: {
            type: 'array',
            optional: true,
            description: 'The last runs, the newest one at the end.',
            items: {
                type: 'object',
                properties: {
                    at: { type: 'date', description: 'When the run ended, or when it was found that it never finished.' },
                    status: { type: 'string', values: { completed: 'the run was successful', failed: 'the run failed' } },
                    durationMs: { type: 'integer', description: 'How long it took, in milliseconds.' },
                    error: { type: 'string', optional: true, description: 'The error, if the run failed. A long text is cut.' },
                },
            },
        },
    },
} as const satisfies SchemaOf<GetReactiveTasksResponse['items'][number]>;

const cronRunProperties = {
    startedAt: { type: 'date', description: 'When it started.' },
    finishedAt: { type: 'date', nullable: true, description: 'When it ended. null while the task runs, or when the process ended before the run did.' },
    error: { type: 'string', nullable: true, description: 'The error. null when there was none. A very long text is cut.' },
    durationMs: { type: 'integer', optional: true, description: 'How long it took, in milliseconds. Missing while "finishedAt" is null.' },
} as const satisfies SchemaOf<CronTaskRun>['properties'];

export const cronTaskSchema = {
    type: 'object',
    description: 'One cron task.',
    properties: {
        _id: { type: 'string', description: 'The id of the cron task.' },
        status: { type: 'string', values: cronTaskStatuses },
        nextRunAt: { type: 'date', description: 'When the task runs next. After an interval function that gave no time, when that function is asked again.' },
        runImmediately: { type: 'boolean', description: 'true when someone triggered the task and it has not started yet.' },
        lockedTill: { type: 'date', nullable: true, description: 'While the task runs, no other process can start it before this time.' },
        lastRun: {
            type: 'object',
            nullable: true,
            description: 'The last run. null when the task has not run yet.',
            properties: cronRunProperties,
        },
        lastRuns: {
            type: 'array',
            description: 'The last runs, at most 5, the newest one first.',
            items: { type: 'object', properties: cronRunProperties },
        },
        isRegistered: { type: 'boolean', description: 'true when the process that answers has this task registered.' },
    },
} as const satisfies SchemaOf<GetCronTasksResponse['items'][number]>;

export const errorSchema = {
    type: 'object',
    description: 'Every error of the API has this form.',
    properties: { error: { type: 'string', description: 'What is wrong. For the status 500, it is always "Internal server error".' } },
} as const satisfies SchemaOf<{ error: string }>;

const unexpectedError = {
    500: 'The server failed, for example because the database is not available. The application gets the original error in its onError handler.',
};

const commandErrors = {
    ...unexpectedError,
    403: 'A browser sent the request from a page on another site, and the application does not name the origin of that page in Access-Control-Allow-Origin. "*" is not enough.',
    413: 'The body is larger than 1 MB.',
    415: 'The request does not have the header "Content-Type: application/json".',
};

export const apiRoutes = {
    listReactiveTasks: {
        method: 'GET',
        path: '/api/reactive/list',
        tag: 'Reactive tasks',
        summary: 'List task records',
        description:
            'Returns one page of task records, sorted by the time of the next run, tasks without a planned run last. ' +
            'A record must match all the parameters you send.',
        fields: { ...taskFilterFields, ...pageFields } satisfies Record<keyof GetReactiveTasksRequest, Field>,
        unknownFields: 'ignored',
        blankFields: 'ignored',
        unknownValues: 'ignored',
        response: {
            description: 'One page of task records.',
            schema: {
                type: 'object',
                properties: {
                    items: { type: 'array', items: reactiveTaskSchema },
                    ...pageSchemas,
                    stats: {
                        type: 'object',
                        description: 'Counts for the same filter, but without status, errorMessage and hasError.',
                        properties: {
                            statuses: {
                                type: 'array',
                                description: 'The number of records with each status, in any order. A status without records is missing.',
                                items: {
                                    type: 'object',
                                    properties: {
                                        _id: { type: 'string', values: reactiveTaskStatuses },
                                        count: { type: 'integer', description: 'The number of records.' },
                                    },
                                },
                            },
                            errorCount: { type: 'integer', description: 'The number of records with a last error.' },
                        },
                    },
                },
            } satisfies SchemaOf<GetReactiveTasksResponse>,
        },
        errors: { ...unexpectedError, 400: 'A parameter has a wrong value, or no task has the name in "task".' },
    },
    retryReactiveTasks: {
        method: 'POST',
        path: '/api/reactive/retry',
        tag: 'Reactive tasks',
        summary: 'Run tasks again',
        description:
            'Plans the matching tasks to run again now, also the completed ones. A task must match all the fields you send. ' +
            'Send at least one field of the filter. To run every task again, send only {"all": true}. ' +
            'A retry never selects more tasks than you wrote down.',
        fields: {
            ...taskFilterFields,
            all: { type: 'flag', description: 'true runs every task again. You cannot send it together with a filter.' },
        } satisfies Record<keyof RetryReactiveTasksRequest, Field>,
        unknownFields: 'refused',
        blankFields: 'refused',
        unknownValues: 'refused',
        flagInsteadOfFilter: 'all',
        response: {
            description: 'The tasks are planned.',
            schema: {
                type: 'object',
                properties: { modifiedCount: { type: 'integer', description: 'The number of task records that run again.' } },
            } satisfies SchemaOf<RetryReactiveTasksResponse>,
        },
        errors: {
            ...commandErrors,
            400: 'The body is not JSON, the filter is empty, a field is blank, unknown or has a wrong value, or no task has the name in "task". No task runs.',
        },
    },
    listCronTasks: {
        method: 'GET',
        path: '/api/cron/list',
        tag: 'Cron tasks',
        summary: 'List cron tasks',
        description: 'Returns one page of the cron tasks that are registered in the process that answers, sorted by the time of the next run.',
        fields: {
            filter: { type: 'text', description: 'Tasks whose id contains this text, in any letter case.', example: 'report' },
            ...pageFields,
        } satisfies Record<keyof GetCronTasksRequest, Field>,
        unknownFields: 'ignored',
        blankFields: 'ignored',
        unknownValues: 'ignored',
        response: {
            description: 'One page of cron tasks.',
            schema: {
                type: 'object',
                properties: { items: { type: 'array', items: cronTaskSchema }, ...pageSchemas },
            } satisfies SchemaOf<GetCronTasksResponse>,
        },
        errors: { ...unexpectedError, 400: 'A parameter has a wrong value.' },
    },
    triggerCronTask: {
        method: 'POST',
        path: '/api/cron/trigger',
        tag: 'Cron tasks',
        summary: 'Run a cron task now',
        description: 'Plans the cron task to run as soon as possible. The answer does not wait for the end of the run.',
        fields: {
            taskId: { type: 'text', required: true, description: 'The id of the cron task.', example: 'nightly-report' },
        } satisfies Record<keyof TriggerCronTaskRequest, Field>,
        unknownFields: 'ignored',
        blankFields: 'refused',
        unknownValues: 'ignored',
        response: {
            description: 'The task is planned.',
            schema: {
                type: 'object',
                properties: { success: { type: 'boolean', description: 'Always true.' } },
            } satisfies SchemaOf<TriggerCronTaskResponse>,
        },
        errors: {
            ...commandErrors,
            400: 'The body is not JSON, or "taskId" is missing or is not a text.',
            404: 'The database has no cron task with this id. A task that only another process has registered is found.',
        },
    },
    getInfo: {
        method: 'GET',
        path: '/api/info',
        tag: 'Overview',
        summary: 'Get an overview of all tasks',
        description: 'Returns the counts for each reactive task and the state of each cron task. The dashboard shows them in its sidebar.',
        fields: {},
        unknownFields: 'ignored',
        blankFields: 'ignored',
        unknownValues: 'ignored',
        response: {
            description: 'The overview.',
            schema: {
                type: 'object',
                properties: {
                    databaseName: { type: 'string', description: 'The name of the database.' },
                    reactiveTasks: {
                        type: 'array',
                        items: {
                            type: 'object',
                            properties: {
                                name: { type: 'string', description: 'The name of the task.' },
                                collection: { type: 'string', description: 'The name of the source collection.' },
                                stats: {
                                    type: 'object',
                                    description: 'The number of task records in each state.',
                                    properties: {
                                        success: { type: 'integer', description: 'With the status completed.' },
                                        failed: { type: 'integer', description: 'With the status failed.' },
                                        processing: { type: 'integer', description: 'With the status processing or processing_dirty.' },
                                        pending: { type: 'integer', description: 'With the status pending.' },
                                        error: { type: 'integer', description: 'With a last error, in any status.' },
                                    },
                                },
                            },
                        },
                    },
                    cronTasks: {
                        type: 'array',
                        items: {
                            type: 'object',
                            properties: {
                                id: { type: 'string', description: 'The id of the cron task.' },
                                status: { type: 'string', values: cronTaskStatuses },
                                lastRunError: {
                                    type: 'string',
                                    optional: true,
                                    nullable: true,
                                    description: 'The error of the last run. null when there was none, missing when the task has not run yet.',
                                },
                                nextRunAt: { type: 'date', description: 'When the task runs next.' },
                            },
                        },
                    },
                },
            } satisfies SchemaOf<GetInfoResponse>,
        },
        errors: unexpectedError,
    },
} as const satisfies Record<string, Route>;

export type RouteName = keyof typeof apiRoutes;

export function findRoute(method: string, path: string): RouteName | undefined {
    return (Object.keys(apiRoutes) as RouteName[]).find((name) => apiRoutes[name].method === method && apiRoutes[name].path === path);
}
