import { GlobalsCollection } from '../globalsCollection';
import { toMetaKey } from './metaDocumentKeys';
import { REACTIVE_TASK_META_DOC_ID } from './ReactiveTaskTypes';
import { readMetaDocument } from './readMetaDocument';
import { CONFIG_READ_OPTIONS, createTriggerSignature, TriggerConfig } from './triggerSignature';

export interface LeaderState {
    /** Of the config the leader plans the task with; missing when no leader has stored one. */
    signature?: string;
    /** The last time an instance with the right config started such a task after another instance had left it. */
    yieldedRunAt?: Date;
}

export async function loadLeaderState(globalsCollection: GlobalsCollection, taskName: string): Promise<LeaderState> {
    const key = toMetaKey(taskName);
    const projection = { [`tasks.${key}.triggerConfig`]: 1, [`yieldedRuns.${key}`]: 1 };
    const metaDoc = await readMetaDocument(globalsCollection, REACTIVE_TASK_META_DOC_ID, { projection, ...CONFIG_READ_OPTIONS });
    const triggerConfig = metaDoc?.tasks?.[key]?.triggerConfig as TriggerConfig | undefined;
    return { signature: triggerConfig && createTriggerSignature(triggerConfig), yieldedRunAt: metaDoc?.yieldedRuns?.[key] };
}

export async function noteYieldedRun(globalsCollection: GlobalsCollection, taskName: string): Promise<void> {
    await globalsCollection.updateOne({ _id: REACTIVE_TASK_META_DOC_ID }, { $set: { [`yieldedRuns.${toMetaKey(taskName)}`]: new Date() } });
}
