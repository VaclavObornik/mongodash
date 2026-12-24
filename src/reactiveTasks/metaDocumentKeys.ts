import { Document } from 'mongodb';
import { PlannerState } from './ReactiveTaskTypes';

type StoredTaskState = Partial<NonNullable<PlannerState['tasks']>[string]>;

/**
 * Field name for a task or collection name in the meta document. A dot would create a nested
 * field; a leading `$` and an empty name are not valid in an update path.
 */
export function toMetaKey(value: string): string {
    // Untyped code can use a number as a name.
    const name = String(value);
    if (name === '') return '%';
    if (!name.includes('.') && !name.startsWith('$')) return name;
    return name.replace(/[%.]|^\$/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
}

/** An ordinary name can look like an escaped one: `a%2Eb` and `a.b` have the same key. */
export function findMetaKeyCollision(name: string, otherNames: string[]): string | undefined {
    return otherNames.find((other) => other !== name && toMetaKey(other) === toMetaKey(name));
}

function readPath(map: unknown, path: string): unknown {
    return path.split('.').reduce<unknown>((node, field) => (node as Document | undefined)?.[field], map);
}

/**
 * Versions up to 2.10.5 store such names unescaped and never read them back. Returns the update that
 * moves what they stored about the task to its escaped key, or null when there is nothing to move.
 */
export function buildUnescapedStateMigration(metaDoc: PlannerState | null, taskName: string): Document | null {
    const key = toMetaKey(taskName);
    if (!metaDoc || key === String(taskName)) return null;

    const $set: Document = {};
    const $unset: Document = {};

    const { triggerConfig, handlerVersion } = (readPath(metaDoc.tasks, taskName) ?? {}) as StoredTaskState;
    if (triggerConfig !== undefined) {
        $set[`tasks.${key}.triggerConfig`] = triggerConfig;
        $unset[`tasks.${taskName}.triggerConfig`] = '';
    }
    if (handlerVersion !== undefined) {
        // An old instance with an older handler may have been the leader in between; that is not an upgrade.
        $set[`tasks.${key}.handlerVersion`] = Math.max(handlerVersion, metaDoc.tasks?.[key]?.handlerVersion ?? 0);
        $unset[`tasks.${taskName}.handlerVersion`] = '';
    }
    if (readPath(metaDoc.reconciliation, taskName) === true) {
        $set[`reconciliation.${key}`] = true;
        $unset[`reconciliation.${taskName}`] = '';
    }

    return Object.keys($set).length > 0 ? { $set, $unset } : null;
}
