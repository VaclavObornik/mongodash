import { Document } from 'mongodb';
import { inspect } from 'util';
import { assertStableExpression, isContainer, isLiteral } from './queryFilter';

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

    refuseOverlappingKeys(projection);

    const expression: Document = {};
    for (const [key, value] of Object.entries(projection)) {
        let targetValue: unknown;
        if (value === 1 || value === true) {
            targetValue = `$${key}`;
        } else if (value === 0 || value === false) {
            throw new Error(`'${key}' in the watchProjection is ${value}, but it cannot leave fields out. List the fields to watch, such as { status: 1 }.`);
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
                if (!Object.prototype.hasOwnProperty.call(current, part)) {
                    current[part] = {};
                }
                current = current[part];
            }
        }
    }

    assertStableExpression(expression);
    assertWatched(expression);
    if (!canChange(expression)) {
        throw new Error(`The watchProjection ${inspect(projection)} watches no field. To watch the whole document, leave it out.`);
    }

    projectionCache.set(projection, expression);
    return expression;
}

function refuseOverlappingKeys(projection: Document): void {
    for (const [outerKey, value] of Object.entries(projection)) {
        const innerKey = Object.keys(projection).find((key) => key.startsWith(`${outerKey}.`));
        if (innerKey === undefined) continue;
        const isWholeField = value === 1 || value === true || value === `$${outerKey}`;
        const adviceForParts = hasFields(value) ? 'Put both into one object, or write both with dots.' : 'Give one of them another name.';
        const advice = isWholeField ? 'Keep only one of them.' : adviceForParts;
        throw new Error(`'${innerKey}' in the watchProjection is a part of '${outerKey}' there. ${advice}`);
    }
}

/** In an expression, a number or a text is a constant, also where `find()` reads it as a field. Only `$getField` takes a plain name. */
function canChange(value: unknown): boolean {
    if (typeof value === 'string') return value.startsWith('$');
    if (Array.isArray(value)) return value.some(canChange);
    return isContainer(value) && Object.entries(value).some(([key, part]) => isLiteral(key) || key === '$getField' || canChange(part));
}

function assertWatched(value: unknown, path = ''): void {
    if (hasFields(value)) {
        Object.entries(value).forEach(([key, part]) => assertWatched(part, path ? `${path}.${key}` : key));
    } else if (path && value !== undefined && !canChange(value)) {
        throw new Error(
            `'${path}' in the watchProjection is the constant ${inspect(value)}, so it never changes with the document. ` +
                `To watch the field, write { '${path}': 1 }, or '$${path}' in an expression. For a constant, write { $literal: ... }.`,
        );
    }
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
