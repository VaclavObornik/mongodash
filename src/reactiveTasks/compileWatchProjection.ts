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

/** An expression that brings the watched values stored at the path into the order of the fields in the projection. */
export function orderFields(path: string, projection: unknown): Document | string {
    if (!hasFields(projection)) return path;

    const forEachField = (getValue: (key: string) => unknown) => Object.fromEntries(Object.keys(projection).map((key) => [key, getValue(key)]));
    const inOrder = forEachField((key) => `${path}.${key}`);
    const withOrderedParts = forEachField((key) => orderFields(`${path}.${key}`, projection[key]));
    // The first object gives the order, the last one the values. Another config can store something else than an object.
    return { $cond: [{ $eq: [{ $type: path }, 'object'] }, { $mergeObjects: [inOrder, path, withOrderedParts] }, path] };
}
