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
 * A leader of 3.x writes only its signature there, and the version of its handler: 2.x reads it as a config that it does not have,
 * and scans when it leads again.
 */
type SharedConfig = TriggerConfig & {
    signature?: string;
    /** The version of the handler that the leader has. Missing after a leader of 2.x. */
    handlerVersion?: number;
};

export interface SharedTask {
    triggerConfig?: SharedConfig;
    /** The highest version whose reset is done. It is about the task records, which 2.x and 3.x share. */
    handlerVersion?: number;
}

export interface LeaderState {
    /** Of the config the leader plans the task with; missing when no leader has stored one. */
    signature?: string;
    handlerVersion: number;
    /** The last time an instance with the right config started such a task after another instance had left it. */
    yieldedRunAt?: Date;
}

/** A filter of 2.x never counts as the same one, because it can select other documents than the same text in 3.x. */
function getSignature({ signature, filter, watchProjection }: SharedConfig): string {
    return signature ?? (isEmptyFilter(filter) ? createTriggerSignature({ watchProjection }) : '2.x');
}

export async function loadLeaderState(globalsCollection: GlobalsCollection, taskName: string): Promise<LeaderState> {
    const key = toMetaKey(taskName);
    const projection = { [`tasks.${key}.triggerConfig`]: 1, [`neededVersions.${key}`]: 1, [`yieldedRuns.${key}`]: 1 };
    const metaDoc = await readMetaDocument(globalsCollection, REACTIVE_TASK_META_DOC_ID, { projection, ...CONFIG_READ_OPTIONS, ...replyWithin() });
    const config: SharedConfig | undefined = metaDoc?.tasks?.[key]?.triggerConfig;
    return {
        signature: config && getSignature(config),
        handlerVersion: metaDoc?.neededVersions?.[key] ?? getVersionOfLeader(config),
        yieldedRunAt: metaDoc?.yieldedRuns?.[key],
    };
}

export async function noteYieldedRun(globalsCollection: GlobalsCollection, taskName: string): Promise<void> {
    const update = { $set: { [`yieldedRuns.${toMetaKey(taskName)}`]: new Date() } };
    await globalsCollection.updateOne({ _id: REACTIVE_TASK_META_DOC_ID }, update, replyWithin());
}

/** By the keys of the tasks. */
export async function loadSharedTasks(globalsCollection: GlobalsCollection): Promise<Map<string, SharedTask>> {
    const metaDoc = await readMetaDocument(globalsCollection, REACTIVE_TASK_META_DOC_ID, { projection: { tasks: 1 }, ...CONFIG_READ_OPTIONS });
    return new Map(Object.entries(metaDoc?.tasks ?? {}));
}

/** Null when it cannot be read, undefined when no leader of 2.x planned the task last. */
export function getConfigOf2x(config: SharedConfig | undefined): StoredTriggerConfig | null | undefined {
    return config && config.signature === undefined ? convertConfigOf2x(config) : undefined;
}

export const getHandlerVersion = ({ evolution }: ReactiveTaskInternal<Document>): number => evolution?.handlerVersion ?? 1;

export const getVersionOfLeader = (config: SharedConfig | undefined): number => config?.handlerVersion ?? 1;

/** The lock is in the same document. */
const ownedBy = ({ instanceId, runId }: PlannerLeader) => ({ _id: REACTIVE_TASK_META_DOC_ID, 'lock.instanceId': instanceId, 'lock.runId': runId });

/** Tells instances with an older handler to leave the tasks to others that a reset marks from now on. Returns false when another leader holds the lock. */
export async function shareNeededVersion(
    globalsCollection: GlobalsCollection,
    leader: PlannerLeader,
    taskDef: ReactiveTaskInternal<Document>,
): Promise<boolean> {
    const update = { $set: { [`neededVersions.${toMetaKey(taskDef.task)}`]: getHandlerVersion(taskDef) } };
    return (await globalsCollection.updateOne(ownedBy(leader), update)).matchedCount > 0;
}

/** After the resets. Returns false when another leader holds the lock. */
export async function shareTasks(
    globalsCollection: GlobalsCollection,
    leader: PlannerLeader,
    tasks: ReactiveTaskInternal<Document>[],
    sharedTasks: Map<string, SharedTask>,
): Promise<boolean> {
    const $set: Document = {};
    const $max: Document = {};
    for (const taskDef of tasks) {
        const { triggerSignature: signature } = taskDef;
        const key = toMetaKey(taskDef.task);
        const handlerVersion = getHandlerVersion(taskDef);
        $max[`tasks.${key}.handlerVersion`] = handlerVersion;
        const config = sharedTasks.get(key)?.triggerConfig;
        if (config && getSignature(config) === signature && getVersionOfLeader(config) === handlerVersion) continue;
        $set[`tasks.${key}.triggerConfig`] = { filter: signature, watchProjection: {}, signature, handlerVersion };
    }
    const update = { $set, $max, $unset: { neededVersions: '' } };
    return (await globalsCollection.updateOne(ownedBy(leader), update)).matchedCount > 0;
}
