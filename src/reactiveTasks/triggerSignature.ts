import { createHash } from 'crypto';
import { Code, Document } from 'mongodb';
import { types } from 'util';

export interface TriggerConfig {
    filter?: Document;
    watchProjection?: Document;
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

/** The text of a value must be the same before it is stored and after it is read back, with every driver version. */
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

/** Two instances have the same signature when they plan and check the documents of a task in the same way. */
export function createTriggerSignature({ filter, watchProjection }: TriggerConfig): string {
    let text: string;
    try {
        text = `[${toText(filter || {})},${toText(watchProjection || {}, 'free outside of expressions')}]`;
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
