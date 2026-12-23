import { createHash } from 'crypto';
import { Code, Document } from 'mongodb';
import { types } from 'util';
import { GlobalsCollection } from '../globalsCollection';
import { toMetaKey } from './metaDocumentKeys';
import { MetaDocument, REACTIVE_TASK_META_DOC_ID } from './ReactiveTaskTypes';

export interface TriggerConfig {
    filter?: Document;
    watchProjection?: Document;
}

/** Only these flags reach the server. BSON has the flag `g` as `s`. */
const toStoredFlags = (flags: string) => ['g', 'i', 'm'].filter((flag) => flags.includes(flag)).join('');

/** The text of a value must be the same before it is stored and after it is read back, with every driver version. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function toText(value: any): string {
    if (value === undefined || value === null) return 'null';
    if (typeof value.toBSON === 'function') return toText(value.toBSON());
    if (typeof value === 'string') return JSON.stringify(value);
    if (typeof value === 'function') return `code(${JSON.stringify(String(value))},{})`;
    if (typeof value !== 'object') return String(value);

    if (Array.isArray(value)) return `[${Array.from(value, toText).join()}]`;
    if (types.isDate(value)) return `date(${value.getTime() || 0})`;
    if (types.isRegExp(value)) return toRegExpText(value.source, value.flags);
    if (types.isUint8Array(value)) return toBinaryText(value, 0);

    const type = String(value._bsontype ?? '').toLowerCase();
    switch (type) {
        case '':
        case 'dbref':
            return toObjectText(value);
        case 'int32':
        case 'double':
        case 'long':
            return String(value.valueOf());
        case 'symbol':
        case 'bsonsymbol':
            return JSON.stringify(String(value));
        case 'bsonregexp':
            return toRegExpText(value.pattern, value.options.replace('s', 'g'));
        case 'code':
            return `code(${JSON.stringify(String(value.code))},${toText(value.scope ?? {})})`;
        case 'uuid':
        case 'binary': {
            const binary = type === 'uuid' ? value.toBinary() : value;
            return toBinaryText(binary.buffer.subarray(0, binary.position), binary.sub_type);
        }
        default:
            return `${type}(${value})`;
    }
}

const toRegExpText = (source: string, flags: string) => `regexp(${JSON.stringify(source.replace(/\\\//g, '/'))},${toStoredFlags(flags)})`;

const toBinaryText = (bytes: Uint8Array, subType: number) => `binary(${subType},${Buffer.from(bytes).toString('base64')})`;

function toObjectText(value: Document): string {
    const entries: [string, unknown][] = types.isMap(value) ? Array.from(value as Map<string, unknown>) : Object.entries(value);
    const fields = entries.filter(([, fieldValue]) => fieldValue !== undefined).map(([key, fieldValue]) => `${JSON.stringify(key)}:${toText(fieldValue)}`);
    return `{${fields.sort().join()}}`;
}

/** Two instances have the same signature when they plan and check the documents of a task in the same way. */
export function createTriggerSignature({ filter, watchProjection }: TriggerConfig): string {
    let text: string;
    try {
        text = toText([filter || {}, watchProjection || {}]);
    } catch {
        // MongoDB cannot store such a value either, but the registration of the task is not the place to report it.
        text = 'unreadable';
    }
    return createHash('sha256').update(text).digest('hex').slice(0, 16);
}

/** Without this, the options of the client decide whether `undefined` and functions are stored, and the stored config can differ from the current one. */
export function toStorable(value: unknown): unknown {
    if (typeof value === 'function') return new Code(String(value));
    if (Array.isArray(value)) return value.map(toStorable);

    const prototype = value && typeof value === 'object' ? Object.getPrototypeOf(value) : undefined;
    if (prototype !== null && prototype !== Object.prototype) return value;

    return Object.fromEntries(
        Object.entries(value as Document)
            .filter(([, fieldValue]) => fieldValue !== undefined)
            .map(([key, fieldValue]) => [key, toStorable(fieldValue)]),
    );
}

/** Signature of the config the current leader plans the task with. */
export async function loadLeaderSignature(globalsCollection: GlobalsCollection, taskName: string): Promise<string | undefined> {
    const key = toMetaKey(taskName);
    const metaDoc = (await globalsCollection.findOne(
        { _id: REACTIVE_TASK_META_DOC_ID },
        // An older state could name the previous leader.
        { projection: { [`tasks.${key}.triggerConfig`]: 1 }, readPreference: 'primary' },
    )) as MetaDocument | null;
    const triggerConfig = metaDoc?.tasks?.[key]?.triggerConfig;
    return triggerConfig && createTriggerSignature(triggerConfig);
}
