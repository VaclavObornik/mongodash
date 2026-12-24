import { createHash } from 'crypto';
import { Document } from 'mongodb';
import { types } from 'util';
import { deserialize, serialize } from '../mongoCompatibility';
import { isEmptyFilter } from './queryFilter';
import type { StoredTriggerConfig } from './ReactiveTaskTypes';

export type { StoredTriggerConfig };

export interface TriggerConfig {
    filter?: Document;
    watchProjection?: Document;
    /** The option of the client: a condition with `undefined` is left out. Otherwise it means `null`. */
    ignoreUndefined?: boolean;
}

/** Without these options, the settings of the client could change a config that is read back. */
export const CONFIG_READ_OPTIONS = { bsonRegExp: true, promoteBuffers: false, promoteValues: true, promoteLongs: true };

/** BSON stores only these flags of a RegExp, and `g` as `s`. */
const toBsonOptions = (flags: string) =>
    ['g', 'i', 'm']
        .filter((flag) => flags.includes(flag))
        .join('')
        .replace('g', 's');

/** MongoDB compares objects with the order of their fields. Only the fields that a watchProjection lists have none. */
type KeyOrder = 'kept' | 'free' | 'free outside of expressions';

/** The text of a value is the same in 2.12 and with every driver version. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function toText(value: any, order: KeyOrder = 'kept'): string {
    if (value === undefined || value === null) return 'null';
    if (typeof value.toBSON === 'function') return toText(value.toBSON(), order);
    if (typeof value === 'string') return JSON.stringify(value);
    if (typeof value === 'function') return `code(${JSON.stringify(String(value))},{})`;
    if (typeof value !== 'object') return String(value);

    if (Array.isArray(value)) return `[${Array.from(value, (item) => toText(item, order === 'free' ? 'free' : 'kept')).join()}]`;
    if (types.isDate(value)) return `date(${value.getTime() || 0})`;
    if (types.isRegExp(value)) return toRegExpText(value.source, toBsonOptions(value.flags));
    if (types.isUint8Array(value)) return toBinaryText(value, 0);

    const type = String(value._bsontype ?? '').toLowerCase();
    switch (type) {
        case '':
            // Without its order, because the driver reads such an object back as a DBRef.
            return toObjectText(value, isReadAsReference(value) ? 'free' : order);
        case 'dbref':
            // The driver reads every stored object with $ref and $id back as a DBRef.
            return toObjectText(value.toJSON(), 'free');
        case 'int32':
        case 'double':
        case 'long':
            return String(value.valueOf());
        case 'symbol':
        case 'bsonsymbol':
            return JSON.stringify(String(value));
        case 'bsonregexp':
            return toRegExpText(value.pattern, value.options);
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

const toRegExpText = (source: string, options: string) => `regexp(${JSON.stringify(source.replace(/\\\//g, '/'))},${[...options].sort().join('')})`;

const toBinaryText = (bytes: Uint8Array, subType: number) => `binary(${subType},${Buffer.from(bytes).toString('base64')})`;

const isReadAsReference = ({ $ref, $id }: Document) => typeof $ref === 'string' && $id !== undefined && $id !== null;

function toObjectText(value: Document, order: KeyOrder): string {
    const orderInside = (key: string) => (order === 'free outside of expressions' && key.startsWith('$') ? 'kept' : order);
    // An object puts keys such as '1' first, and a stored Map is read back as an object.
    const fields = Object.entries(types.isMap(value) ? Object.fromEntries(value as Map<string, unknown>) : value)
        .filter(([, fieldValue]) => fieldValue !== undefined)
        .map(([key, fieldValue]) => `${JSON.stringify(key)}:${toText(fieldValue, orderInside(key))}`);
    return `{${(order === 'kept' ? fields : fields.sort()).join()}}`;
}

export function toStoredConfig({ filter, watchProjection, ignoreUndefined = false }: TriggerConfig): StoredTriggerConfig {
    return {
        filter: isEmptyFilter(filter) ? '' : Buffer.from(serialize(filter!, { ignoreUndefined, serializeFunctions: true })).toString('base64'),
        watchProjection: toText(watchProjection || {}, 'free outside of expressions'),
    };
}

export function readStoredFilter({ filter }: StoredTriggerConfig): Document {
    return filter === '' ? {} : deserialize(Buffer.from(filter, 'base64'), { bsonRegExp: true, promoteValues: false });
}

/**
 * Two instances have the same signature when they plan and check the documents of a task in the same way.
 * Without a filter that includes an instance of 2.12, so the text must stay the same as there.
 */
export function createTriggerSignature(config: TriggerConfig): string {
    const { filter, watchProjection } = toStoredConfig(config);
    return createHash('sha256')
        .update(`[${filter || '{}'},${watchProjection}]`)
        .digest('hex')
        .slice(0, 16);
}
