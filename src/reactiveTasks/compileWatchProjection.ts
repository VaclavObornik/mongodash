import { Document } from 'mongodb';

const projectionCache = new WeakMap<object, Document | string>();

// These segments would let the unflattening walk into (and mutate) the prototype chain.
const FORBIDDEN_KEY_SEGMENTS = new Set(['__proto__', 'constructor', 'prototype']);

/**
 * Compiles a user-friendly watchProjection into a strict Aggregation Expression.
 * This handles:
 * 1. Unflattening dotted keys (e.g. {'a.b': 1} -> {a: {b: '$a.b'}})
 * 2. Converting shorthand inclusion (1/true) to field paths ('$key')
 * 3. Validating that no unsupported features (like exclusion) are used.
 *
 * @param projection The user-provided projection.
 * @returns An aggregation expression or string '$$ROOT'.
 */
export function compileWatchProjection(projection?: Document): Document | string {
    if (!projection) {
        return '$$ROOT';
    }

    if (projectionCache.has(projection)) {
        return projectionCache.get(projection)!;
    }

    if (Object.keys(projection).length === 0) {
        const result = '$$ROOT';
        projectionCache.set(projection, result);
        return result;
    }

    const expression: Document = {};
    for (const [key, value] of Object.entries(projection)) {
        let targetValue: unknown;
        if (value === 1 || value === true) {
            targetValue = `$${key}`;
        } else if (value === 0 || value === false) {
            throw new Error('Exclusion style projection (0) is not supported in watchProjection yet. Use explicit inclusion or computed fields.');
        } else {
            targetValue = value;
        }

        // Handle dotted keys by unflattening them
        const parts = key.split('.');
        for (const part of parts) {
            if (FORBIDDEN_KEY_SEGMENTS.has(part)) {
                throw new Error(`Field name '${part}' is not allowed in watchProjection (key '${key}').`);
            }
        }
        let current = expression;
        for (let i = 0; i < parts.length; i++) {
            const part = parts[i];
            if (i === parts.length - 1) {
                current[part] = targetValue;
            } else {
                if (!Object.prototype.hasOwnProperty.call(current, part) || typeof current[part] !== 'object' || current[part] === null) {
                    current[part] = {};
                }
                current = current[part];
            }
        }
    }

    projectionCache.set(projection, expression);
    return expression;
}

const isPlainObject = (value: unknown): value is Document => !!value && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype;

/** False for a value and for an expression like `{ $add: [...] }`. */
function hasFields(projection: unknown): projection is Document {
    const keys = isPlainObject(projection) ? Object.keys(projection) : [];
    return keys.length > 0 && !keys.some((key) => key.startsWith('$'));
}

/** The order matters in a comparison of MongoDB, but it only says how somebody wrote the watchProjection. */
export function hasOrderOfFields(projection: unknown): boolean {
    return hasFields(projection) && (Object.keys(projection).length > 1 || Object.values(projection).some(hasOrderOfFields));
}

/** An expression that is true when both paths have the same watched values, in any order of the fields. */
export function createSameValuesExpression(projection: unknown, first: string, second: string): Document {
    if (!hasFields(projection)) return { $eq: [first, second] };

    const isObject = (path: string) => ({ $eq: [{ $type: path }, 'object'] });
    // `$objectToArray` fails for other types, and MongoDB may evaluate it although the check before it in `$and` is false.
    const getKeys = (path: string) => ({ $map: { input: { $objectToArray: { $cond: [isObject(path), path, {}] } }, in: '$$this.k' } });
    return {
        $and: [
            isObject(first),
            { $setEquals: [getKeys(first), getKeys(second)] },
            ...Object.entries(projection).map(([key, value]) => createSameValuesExpression(value, `${first}.${key}`, `${second}.${key}`)),
        ],
    };
}

/** Brings stored watched values into the order of the fields in the projection. */
export function orderFields<T>(values: T, projection: unknown): T {
    if (!isPlainObject(values) || !hasFields(projection)) return values;

    const known = Object.keys(projection).filter((key) => Object.prototype.hasOwnProperty.call(values, key));
    const others = Object.keys(values).filter((key) => !known.includes(key));
    return Object.fromEntries([...known, ...others].map((key) => [key, known.includes(key) ? orderFields(values[key], projection[key]) : values[key]])) as T;
}
