import { Document } from 'mongodb';
import { GlobalsCollection } from '../globalsCollection';
import { isContainer, isEmptyFilter } from './queryFilter';
import { PLANNER_STATE_DOC_ID, REACTIVE_TASK_META_DOC_ID } from './ReactiveTaskTypes';
import { readMetaDocument } from './readMetaDocument';
import { CONFIG_READ_OPTIONS, StoredTriggerConfig, toStoredConfig, TriggerConfig } from './triggerSignature';

/** 2.x stores the expression that it evaluates. Inside `$expr`, it means the same as a query. */
export function convertConfigOf2x({ filter, watchProjection }: TriggerConfig): StoredTriggerConfig | null {
    try {
        return toStoredConfig({ filter: isEmptyFilter(filter) ? {} : { $expr: filter }, watchProjection });
    } catch {
        // Without the config the task counts as changed, so its documents are scanned.
        return null;
    }
}

/** Versions up to 2.10.5 nest the state of a task by the dots in its name, so a config can be at any depth. */
function convertTaskState(state: Document): Document {
    return Object.fromEntries(
        Object.entries(state).map(([key, value]) => {
            if (!isContainer(value)) return [key, value];
            const isConfig = key === 'triggerConfig' && 'filter' in value;
            return [key, isConfig ? convertConfigOf2x(value) : convertTaskState(value)];
        }),
    );
}

/**
 * Continues from the state of 2.x at the first start of 3.x. The state of 2.x is only read, so that
 * an instance of 2.x can continue from it, during a rolling deploy or after a rollback.
 */
export async function adoptStateOf2x(globalsCollection: GlobalsCollection, shouldStop: () => boolean): Promise<void> {
    const ownState = await readMetaDocument(globalsCollection, PLANNER_STATE_DOC_ID, { projection: { _id: 1 } });
    if (shouldStop() || ownState) return;

    // An interrupted scan of 2.x starts again, because 2.x stores its place per collection and 3.x per task.
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    const { _id, lock, leaderRunCounter, neededVersions, yieldedRuns, tasks, reconciliationState, ...state } = ((await readMetaDocument(
        globalsCollection,
        REACTIVE_TASK_META_DOC_ID,
        CONFIG_READ_OPTIONS,
    )) ?? {}) as Document;
    if (isContainer(tasks)) {
        state.tasks = Object.fromEntries(
            Object.entries(tasks).map(([name, taskState]) => [name, isContainer(taskState) ? convertTaskState(taskState) : taskState]),
        );
    }
    if (shouldStop() || Object.keys(state).length === 0) return;

    await globalsCollection.updateOne({ _id: PLANNER_STATE_DOC_ID }, { $setOnInsert: state }, { upsert: true });
}
