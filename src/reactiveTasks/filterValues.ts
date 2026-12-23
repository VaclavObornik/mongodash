import { isPlainObject } from '../prefixFilterKeys';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function parseRegExp(value: any): { source: string; flags: string } | null {
    if (value instanceof RegExp) {
        return { source: value.source, flags: value.flags };
    }
    return value?._bsontype === 'BSONRegExp' ? { source: value.pattern, flags: value.options } : null;
}

/** MongoDB allows the fields of a DBRef (`$id`, `$ref`, `$db`) in a path, but not as its first part. */
const FIELD_PATH = /^\$[^$.\0][^.\0]*(\.(\$(id|ref|db)|[^$.\0][^.\0]*))*$/;
/** Also an unknown one: the server then refuses it, so a typo in `'$$NOW'` does not turn into text. */
const VARIABLE = /^\$\$[a-z\u0080-\uffff]/i;

/** `'$otherField'`, `'$$NOW'` or `{ $operator: ... }`: the value is known only when the filter runs. */
export function isComputed(value: unknown): boolean {
    if (typeof value === 'string') {
        return FIELD_PATH.test(value) || VARIABLE.test(value);
    }
    return typeof value === 'object' && value !== null && Object.keys(value).some((key) => key.startsWith('$'));
}

const isConstant = (value: unknown): value is object => {
    const keys = isPlainObject(value) ? Object.keys(value as object) : [];
    return keys.length === 1 && (keys[0] === '$literal' || keys[0] === '$const');
};

const unwrapConstant = (value: unknown): unknown => (isConstant(value) ? Object.values(value)[0] : value);

/** With such a value, `$in` fails for every document. */
export const isKnownAsNoList = (value: unknown): boolean => !Array.isArray(unwrapConstant(value)) && (isConstant(value) || !isComputed(value));

/**
 * Whether MongoDB can fail to compute the value for some document. A field path, a variable and a constant are always safe.
 * A function or an unknown class is not, because the driver can turn it into anything.
 */
function canFail(value: unknown): boolean {
    if (Array.isArray(value)) {
        return value.some(canFail);
    }
    if (typeof value !== 'object' || value === null) {
        return typeof value === 'function';
    }
    if (!isPlainObject(value)) {
        return !(value instanceof Date || value instanceof RegExp || value instanceof Uint8Array || '_bsontype' in value);
    }
    return Object.entries(value).some(([key, item]) => key !== '$literal' && key !== '$const' && (key.startsWith('$') || canFail(item)));
}

/** The part of a condition for a field that fails for some documents, for example `'$in'` with a path to a field that is no array. */
export function findFalliblePart(condition: unknown): string | undefined {
    const operators = isPlainObject(condition) ? Object.entries(condition as object) : [];
    if (operators.length === 0 || !operators.every(([key]) => key.startsWith('$'))) {
        return canFail(condition) ? 'the value' : undefined;
    }
    const fallible = operators.find(([operator, value]) => {
        switch (operator) {
            case '$in':
            case '$nin':
                return !Array.isArray(unwrapConstant(value)) || canFail(value);
            case '$regex':
            case '$options':
                return !isConstant(value) && (isComputed(value) || canFail(value));
            default:
                return canFail(value);
        }
    });
    return fallible && `'${fallible[0]}'`;
}
