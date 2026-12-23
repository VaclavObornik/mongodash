import { Document, ObjectId } from 'mongodb';
import { inspect } from 'util';
import { isPlainObject } from '../prefixFilterKeys';

/** Receives a mistake that 2.x has always accepted: what is wrong and what happens now. */
export type OnMistake = (mistake: string) => void;

export class UnsupportedFieldOperatorError extends Error {}

/**
 * Converts a standard MongoDB query object into an Aggregation Expression.
 * strict support for:
 * - Implicit Equality: { a: 1 }
 * - Comparisons: $eq, $ne, $gt, $gte, $lt, $lte, $in, $nin
 * - Logical: $and, $or, $nor, $not
 * - Regex: /pattern/, $regex
 * - Existence: $exists
 *
 * THROWS error on unsupported operators (like $elemMatch, $all, $xyz) to avoid silent failures.
 *
 * @param onMistake With null, the values are not checked and stay as they are, which is what 2.x has always done.
 */
export function queryToExpression(query: Document, onMistake: OnMistake | null = () => {}): Document {
    if (!query || Object.keys(query).length === 0) {
        return {};
    }

    const conditions: Document[] = [];

    for (const key of Object.keys(query)) {
        const value = query[key];

        if (key.startsWith('$')) {
            // Logical Operators
            if (key === '$or' || key === '$and' || key === '$nor') {
                if (!Array.isArray(value)) {
                    throw new Error(`Value for '${key}' must be an array.`);
                }
                const mapped = value.map((item) => queryToExpression(item, onMistake));
                conditions.push({ [key]: mapped });
            } else if (key === '$not') {
                conditions.push({ $not: [queryToExpression(value, onMistake)] });
            } else if (key === '$expr') {
                // If the user mixes $expr into a query, trust it (it's already an expression)
                conditions.push(value);
            } else {
                throw new Error(`Top-level operator '${key}' is not supported in simple filter conversion. Use Aggregation syntax.`);
            }
        } else {
            // Field condition
            const fieldCondition = parseFieldCondition(key, value, onMistake);
            if (fieldCondition) {
                conditions.push(fieldCondition);
            }
        }
    }

    if (conditions.length === 0) {
        return {};
    }
    if (conditions.length === 1) {
        return conditions[0];
    }
    return { $and: conditions };
}

/**
 * $regexMatch errors when its `input` is not a string. Guard so a document
 * whose field is missing or non-string degrades to "no match" rather than
 * throwing server-side and killing the reconciliation / change-stream
 * pipeline for every scanned document.
 */
function regexMatchGuarded(rawFieldPath: string, regex: string | Document, options: string): Document {
    return {
        $cond: [{ $eq: [{ $type: rawFieldPath }, 'string'] }, { $regexMatch: { input: rawFieldPath, regex, options } }, false],
    };
}

/** A pattern such as /$^/ would be read as a field path. */
const literalPattern = (source: string): string | Document => (source.startsWith('$') ? { $literal: source } : source);

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function parseRegExp(value: any): { source: string; flags: string } | null {
    if (value instanceof RegExp) {
        return { source: value.source, flags: value.flags };
    }
    return value?._bsontype === 'BSONRegExp' ? { source: value.pattern, flags: value.options } : null;
}

/** All results of the aggregation `$type`. It never returns a number or 'number', which the query `$type` accepts. */
const TYPE_NAMES = [
    'missing',
    'double',
    'string',
    'object',
    'array',
    'binData',
    'undefined',
    'objectId',
    'bool',
    'date',
    'null',
    'regex',
    'dbPointer',
    'javascript',
    'symbol',
    'javascriptWithScope',
    'int',
    'timestamp',
    'long',
    'decimal',
    'minKey',
    'maxKey',
];

const BSON_NUMBERS = ['Int32', 'Long', 'Double', 'Decimal128'];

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

/** Text such as `'$'` or `'$$$'` is no path or variable, and the server would refuse the whole filter because of it. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function quoteText(value: any): any {
    if (isComputed(value)) {
        return value;
    }
    if (typeof value === 'string') {
        return value.startsWith('$') ? { $literal: value } : value;
    }
    if (Array.isArray(value)) {
        return value.map(quoteText);
    }
    return isPlainObject(value) ? Object.fromEntries(Object.entries(value).map(([key, item]) => [key, quoteText(item)])) : value;
}

const REGEXP_OPERAND_RESULT: Record<string, string> = {
    $ne: 'matches every document',
    $gt: 'never matches',
    $gte: 'never matches',
    $lt: 'matches every document',
    $lte: 'matches every document',
    $in: 'never matches',
    $nin: 'matches every document',
};

/** Refuses values that fail on every document and so stop the shared change stream, and reports those that only make no sense. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function checkOperand(field: string, op: string, value: any, onMistake: OnMistake): void {
    if (isComputed(value)) {
        return;
    }
    const subject = `'${op}' on field '${field}'`;
    if ((op === '$type' || op === '$size') && typeof value === 'string' && value.startsWith('$')) {
        throw new Error(`Invalid value for ${subject}: ${inspect(value)}.`);
    }

    switch (op) {
        case '$in':
        case '$nin':
            if (!Array.isArray(value)) {
                throw new Error(`Invalid value for ${subject}: it must be an array. All the tasks stop when MongoDB has to check it for a document.`);
            }
            if (value.some(parseRegExp)) {
                const result = value.every(parseRegExp) ? `The condition ${REGEXP_OPERAND_RESULT[op]} now` : 'It uses only the other values now';
                onMistake(
                    `${subject} does not support regular expressions, although find() does. ` +
                        `${result}. Use $or or $nor with one regular expression for the field in each condition.`,
                );
            }
            break;
        case '$ne':
        case '$gt':
        case '$gte':
        case '$lt':
        case '$lte':
            if (parseRegExp(value)) {
                onMistake(`${subject} does not support a regular expression. The condition ${REGEXP_OPERAND_RESULT[op]} now.`);
            }
            break;
        case '$type':
            if (!TYPE_NAMES.includes(value)) {
                onMistake(
                    `${subject} got ${inspect(value)}, but it supports only one type name: ${TYPE_NAMES.join(', ')}. ` +
                        `find() also accepts 'number', type numbers and lists. The condition never matches now. For more types use $or.`,
                );
            }
            break;
        case '$size': {
            const isCount = typeof value === 'number' ? Number.isInteger(value) && value >= 0 : typeof value === 'bigint';
            if (!isCount && !BSON_NUMBERS.includes(value?._bsontype)) {
                onMistake(`${subject} must be a non-negative integer, got ${inspect(value)}. The condition never matches now.`);
            }
            break;
        }
    }
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function parseFieldCondition(field: string, value: any, onMistake: OnMistake | null): Document | null {
    const rawFieldPath = `$${field}`;
    const ifNullFieldPath = { $ifNull: [rawFieldPath, null] };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const quote = (operand: any) => (onMistake ? quoteText(operand) : operand);

    const regExp = parseRegExp(value);
    if (regExp && (onMistake || value instanceof RegExp)) {
        return regexMatchGuarded(rawFieldPath, onMistake ? literalPattern(regExp.source) : regExp.source, regExp.flags);
    }

    // 1. Equality / Direct Value
    if (
        typeof value !== 'object' ||
        value === null ||
        Array.isArray(value) ||
        value instanceof Date ||
        value instanceof ObjectId ||
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (value as any)._bsontype === 'ObjectId' // Handling different ObjectId implementations
    ) {
        return { $eq: [ifNullFieldPath, quote(value)] };
    }

    const valueKeys = Object.keys(value);

    // Check if it's an object with operators: { age: { $gt: 18 } }
    const isOperatorObject = valueKeys.length > 0 && valueKeys.every((k) => k.startsWith('$'));

    if (isOperatorObject) {
        const fieldConditions: Document[] = [];
        for (const op of valueKeys) {
            if (onMistake) {
                checkOperand(field, op, value[op], onMistake);
            }
            const opVal = quote(value[op]);

            switch (op) {
                case '$eq':
                    fieldConditions.push({ $eq: [ifNullFieldPath, opVal] });
                    break;
                case '$ne':
                    fieldConditions.push({ $ne: [ifNullFieldPath, opVal] });
                    break;
                case '$gt':
                    fieldConditions.push({ $gt: [ifNullFieldPath, opVal] });
                    break;
                case '$gte':
                    fieldConditions.push({ $gte: [ifNullFieldPath, opVal] });
                    break;
                case '$lt':
                    fieldConditions.push({ $lt: [ifNullFieldPath, opVal] });
                    break;
                case '$lte':
                    fieldConditions.push({ $lte: [ifNullFieldPath, opVal] });
                    break;
                case '$in':
                    fieldConditions.push({ $in: [ifNullFieldPath, opVal] });
                    break;
                case '$nin':
                    fieldConditions.push({ $not: [{ $in: [ifNullFieldPath, opVal] }] });
                    break;
                case '$exists':
                    // { field: { $exists: true } } -> { $ne: [{ $type: "$field" }, "missing"] }
                    if (opVal) {
                        fieldConditions.push({ $ne: [{ $type: rawFieldPath }, 'missing'] });
                    } else {
                        fieldConditions.push({ $eq: [{ $type: rawFieldPath }, 'missing'] });
                    }
                    break;
                case '$regex': {
                    // { name: { $regex: 'val', $options: 'i' } }
                    const pattern = parseRegExp(opVal);
                    if (pattern?.flags && onMistake) {
                        // $regexMatch refuses flags in the pattern when there is an `options` argument.
                        fieldConditions.push(regexMatchGuarded(rawFieldPath, literalPattern(pattern.source), value['$options'] || pattern.flags));
                    } else {
                        fieldConditions.push(regexMatchGuarded(rawFieldPath, opVal, value['$options'] || ''));
                    }
                    break;
                }
                case '$options':
                    // Handled in $regex
                    break;
                case '$type':
                    fieldConditions.push({ $eq: [{ $type: rawFieldPath }, opVal] });
                    break;
                case '$size':
                    // $size errors on a non-array value in the aggregation
                    // framework. Guard so a document whose field is missing or
                    // not an array degrades to "no match" instead of aborting
                    // the whole reconciliation / change-stream pipeline.
                    fieldConditions.push({ $cond: [{ $isArray: rawFieldPath }, { $eq: [{ $size: rawFieldPath }, opVal] }, false] });
                    break;

                default:
                    throw new UnsupportedFieldOperatorError(
                        `Operator '${op}' on field '${field}' is not supported in simple filter conversion. Use Aggregation syntax.`,
                    );
            }
        }

        if (fieldConditions.length === 0) {
            return null;
        }
        if (fieldConditions.length === 1) {
            return fieldConditions[0];
        }
        return { $and: fieldConditions };
    } else {
        return { $eq: [ifNullFieldPath, quote(value)] };
    }
}
