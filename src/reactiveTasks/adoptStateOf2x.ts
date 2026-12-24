import { Document } from 'mongodb';
import { GlobalsCollection } from '../globalsCollection';
import { PLANNER_STATE_DOC_ID, REACTIVE_TASK_META_DOC_ID } from './ReactiveTaskTypes';
import { readMetaDocument } from './readMetaDocument';

function isObject(value: unknown): value is Document {
    return Object.prototype.toString.call(value) === '[object Object]' && !(value as Document)._bsontype;
}

/** 2.x stores the expression that it evaluates. Inside `$expr`, it means the same as a query. */
function toQuery(filter: unknown): Document {
    const isEmpty = !filter || (isObject(filter) && Object.keys(filter).length === 0);
    return isEmpty ? {} : { $expr: filter };
}

/** Versions up to 2.10.5 nest the state of a task by the dots in its name, so a config can be at any depth. */
function convertTaskState(state: Document): Document {
    return Object.fromEntries(
        Object.entries(state).map(([key, value]) => {
            if (!isObject(value)) return [key, value];
            const isConfig = key === 'triggerConfig' && 'filter' in value;
            return [key, isConfig ? { ...value, filter: toQuery(value.filter) } : convertTaskState(value)];
        }),
    );
}

/**
 * Continues from the state of 2.x at the first start of 3.x. The state of 2.x is only read, so that
 * an instance of 2.x can continue from it, during a rolling deploy or after a rollback.
 */
export async function adoptStateOf2x(globalsCollection: GlobalsCollection): Promise<void> {
    if (await readMetaDocument(globalsCollection, PLANNER_STATE_DOC_ID, { projection: { _id: 1 } })) return;

    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    const { _id, lock, tasks, ...state } = ((await readMetaDocument(globalsCollection, REACTIVE_TASK_META_DOC_ID)) ?? {}) as Document;
    if (isObject(tasks)) {
        state.tasks = Object.fromEntries(
            Object.entries(tasks).map(([name, taskState]) => [name, isObject(taskState) ? convertTaskState(taskState) : taskState]),
        );
    }
    if (Object.keys(state).length === 0) return;

    await globalsCollection.updateOne({ _id: PLANNER_STATE_DOC_ID }, { $setOnInsert: state }, { upsert: true });
}
