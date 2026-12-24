import { Document } from 'mongodb';
import { GlobalsCollection } from '../globalsCollection';
import { replyWithin } from '../mongoCompatibility';
import { convertConfigOf2x } from './adoptStateOf2x';
import { toMetaKey } from './metaDocumentKeys';
import { isEmptyFilter } from './queryFilter';
import { PlannerLeader, REACTIVE_TASK_META_DOC_ID, ReactiveTaskInternal } from './ReactiveTaskTypes';
import { readMetaDocument } from './readMetaDocument';
import { CONFIG_READ_OPTIONS, createTriggerSignature, StoredTriggerConfig, TriggerConfig } from './triggerSignature';

/**
 * The config of the leader is in the document that 2.x and 3.x share, because their workers have to know whom to leave a task to.
 * A leader of 3.x writes only its signature there: 2.x reads it as a config that it does not have, and scans when it leads again.
 */
type SharedConfig = TriggerConfig & { signature?: string };

export interface LeaderState {
    /** Of the config the leader plans the task with; missing when no leader has stored one. */
    signature?: string;
    /** The last time an instance with the right config started such a task after another instance had left it. */
    yieldedRunAt?: Date;
}

/** A filter of 2.x never counts as the same one, because it can select other documents than the same text in 3.x. */
function getSignature({ signature, filter, watchProjection }: SharedConfig): string {
    return signature ?? (isEmptyFilter(filter) ? createTriggerSignature({ watchProjection }) : '2.x');
}

export async function loadLeaderState(globalsCollection: GlobalsCollection, taskName: string): Promise<LeaderState> {
    const key = toMetaKey(taskName);
    const projection = { [`tasks.${key}.triggerConfig`]: 1, [`yieldedRuns.${key}`]: 1 };
    const metaDoc = await readMetaDocument(globalsCollection, REACTIVE_TASK_META_DOC_ID, { projection, ...CONFIG_READ_OPTIONS, ...replyWithin() });
    const config: SharedConfig | undefined = metaDoc?.tasks?.[key]?.triggerConfig;
    return { signature: config && getSignature(config), yieldedRunAt: metaDoc?.yieldedRuns?.[key] };
}

export async function noteYieldedRun(globalsCollection: GlobalsCollection, taskName: string): Promise<void> {
    const update = { $set: { [`yieldedRuns.${toMetaKey(taskName)}`]: new Date() } };
    await globalsCollection.updateOne({ _id: REACTIVE_TASK_META_DOC_ID }, update, replyWithin());
}

/** By the keys of the tasks. */
export async function loadSharedConfigs(globalsCollection: GlobalsCollection): Promise<Map<string, SharedConfig>> {
    const metaDoc = await readMetaDocument(globalsCollection, REACTIVE_TASK_META_DOC_ID, { projection: { tasks: 1 }, ...CONFIG_READ_OPTIONS });
    const configs = Object.entries(metaDoc?.tasks ?? {}).map(([key, state]): [string, SharedConfig] => [key, state?.triggerConfig]);
    return new Map(configs.filter(([, config]) => config));
}

/** Null when it cannot be read, undefined when no leader of 2.x planned the task last. */
export function getConfigOf2x(config: SharedConfig | undefined): StoredTriggerConfig | null | undefined {
    return config && config.signature === undefined ? convertConfigOf2x(config) : undefined;
}

/** Returns false when another leader holds the lock, which is in the same document. */
export async function shareSignatures(
    globalsCollection: GlobalsCollection,
    { instanceId, runId }: PlannerLeader,
    tasks: ReactiveTaskInternal<Document>[],
    sharedConfigs: Map<string, SharedConfig>,
): Promise<boolean> {
    const $set: Document = {};
    for (const { task, triggerSignature: signature } of tasks) {
        const key = toMetaKey(task);
        const shared = sharedConfigs.get(key);
        if (shared && getSignature(shared) === signature) continue;
        $set[`tasks.${key}.triggerConfig`] = { filter: signature, watchProjection: {}, signature };
    }
    if (Object.keys($set).length === 0) return true;
    const lock = { 'lock.instanceId': instanceId, 'lock.runId': runId };
    return (await globalsCollection.updateOne({ _id: REACTIVE_TASK_META_DOC_ID, ...lock }, { $set })).matchedCount > 0;
}
