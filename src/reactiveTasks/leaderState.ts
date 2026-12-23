import { GlobalsCollection } from '../globalsCollection';
import { toMetaKey } from './metaDocumentKeys';
import { MetaDocument, REACTIVE_TASK_META_DOC_ID } from './ReactiveTaskTypes';
import { CONFIG_READ_OPTIONS, createTriggerSignature } from './triggerSignature';

export interface LeaderState {
    /** Of the config the leader plans the task with; missing when no leader has stored one. */
    signature?: string;
    /** The last time an instance with the right config started such a task after another instance had left it. */
    yieldedRunAt?: Date;
}

export async function loadLeaderState(globalsCollection: GlobalsCollection, taskName: string): Promise<LeaderState> {
    const key = toMetaKey(taskName);
    const metaDoc = (await globalsCollection.findOne(
        { _id: REACTIVE_TASK_META_DOC_ID },
        // An older state could name the previous leader.
        { projection: { [`tasks.${key}.triggerConfig`]: 1, [`yieldedRuns.${key}`]: 1 }, readPreference: 'primary', ...CONFIG_READ_OPTIONS },
    )) as MetaDocument | null;
    const triggerConfig = metaDoc?.tasks?.[key]?.triggerConfig;
    return { signature: triggerConfig && createTriggerSignature(triggerConfig), yieldedRunAt: metaDoc?.yieldedRuns?.[key] };
}

export async function noteYieldedRun(globalsCollection: GlobalsCollection, taskName: string): Promise<void> {
    await globalsCollection.updateOne({ _id: REACTIVE_TASK_META_DOC_ID }, { $set: { [`yieldedRuns.${toMetaKey(taskName)}`]: new Date() } });
}
