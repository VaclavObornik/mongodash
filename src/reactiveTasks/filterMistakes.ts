import { inspect } from 'util';
import { isPlainObject } from '../prefixFilterKeys';
import { isComputed, isKnownAsNoList, parseRegExp } from './filterValues';
import { ChangeEventMistake } from './simplifyCondition';

/** Receives a mistake that 2.x has always accepted: what is wrong and what happens now. */
export type OnMistake = (mistake: string) => void;

export class InvalidOperandError extends Error {}

export class UnsupportedFieldOperatorError extends Error {
    constructor(
        operator: string,
        public readonly field: string,
    ) {
        super(`Operator '${operator}' on field '${field}' is not supported in simple filter conversion. Write this condition as an expression inside '$expr'.`);
    }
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
export function checkOperand(field: string, op: string, value: any, onMistake: OnMistake): void {
    const subject = `'${op}' on field '${field}'`;
    if ((op === '$in' || op === '$nin') && isKnownAsNoList(value)) {
        throw new InvalidOperandError(
            `Invalid value for ${subject}: it must be an array. All the tasks stop when MongoDB has to check it for a document. ` +
                `Write '${op}' with a list of values.`,
        );
    }
    if (isComputed(value)) {
        return;
    }
    if ((op === '$type' || op === '$size') && typeof value === 'string' && value.startsWith('$')) {
        throw new Error(`Invalid value for ${subject}: ${inspect(value)}.`);
    }

    switch (op) {
        case '$in':
        case '$nin':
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

function explainNotList(conditions: unknown[]): string {
    if (conditions.length === 0) {
        return `'$not' takes exactly one condition. With an empty list it never matches.`;
    }
    const reading = `A list in '$not' is read as fields named '0', '1' and so on.`;
    return conditions.length === 1
        ? `${reading} Write '$not' without a list.`
        : `'$not' takes exactly one condition. ${reading} Write '$not' without a list, or use '$nor' for more conditions.`;
}

/** The conditions that 2.x translates into something else than they say. */
function explainConditions(node: unknown): string[] {
    if (typeof node === 'string' && node !== '') {
        return [`The text ${inspect(node)} in the place of a condition is read as fields named '0', '1' and so on. Write it as { $expr: ${inspect(node)} }.`];
    }
    if (Array.isArray(node) && node.length > 0) {
        return [`A list in the place of a condition is read as fields named '0', '1' and so on. Write { $and: [...] } instead of the list.`];
    }
    if (node === null || node === undefined || node === false || node === 0 || node === BigInt(0)) {
        return [`The value ${node} in the place of a condition counts as true. Write it as { $expr: ${node} }.`];
    }
    if (!isPlainObject(node)) {
        return [];
    }
    return Object.entries(node as object).flatMap(([key, value]) => {
        if (key === '$not') {
            return Array.isArray(value) ? explainNotList(value) : explainConditions(value);
        }
        if (key.startsWith('$')) {
            return key !== '$expr' && Array.isArray(value) ? value.flatMap(explainConditions) : [];
        }
        if (value instanceof RegExp) {
            return value.source.startsWith('$')
                ? `The pattern on field '${key}' starts with '$', so it is read as a field path. Write it as { $regex: ${inspect(value)} }.`
                : [];
        }
        return parseRegExp(value)
            ? `The BSONRegExp on field '${key}' is only compared with the field and not used as a pattern. Write it as { $regex: /pattern/ }.`
            : [];
    });
}

/** In a list of `$not`, the position of a condition is taken for the name of a field. */
function explainRawUse(filter: unknown, reason: Error): string {
    const isPosition = reason instanceof UnsupportedFieldOperatorError && /^\d+$/.test(reason.field) && explainConditions(filter).length > 0;
    return isPosition ? `'$not' with a list is not supported in a query. Write '$not' without a list.` : reason.message;
}

const show = (expression: unknown): string => {
    const text = inspect(expression, { depth: 8, breakLength: Infinity, compact: true });
    return text.length > 500 ? `${text.slice(0, 500)}...` : text;
};

/**
 * @param expression What 2.x makes of the filter.
 * @param reasonForRawUse Why 2.x does not translate the filter and uses it as it is.
 * @param problem Why the filter has no correct translation.
 */
export function explainMisreadFilter(filter: unknown, expression: unknown, reasonForRawUse?: Error, problem?: Error): string {
    const start = '2.x does not read this filter as written.';
    if (!expression) {
        return `${start} It ignores the filter, so every document matches. To match no document, write { $expr: { $literal: false } }.`;
    }
    if (reasonForRawUse) {
        return (
            `${start} ${explainRawUse(filter, reasonForRawUse)} Now the whole filter is used as the expression ${show(expression)}, ` +
            `in which a query such as { status: 'active' } is only an object and counts as true.`
        );
    }
    const reasons = new Set(explainConditions(filter));
    if (problem instanceof InvalidOperandError) {
        reasons.add(problem.message);
    }
    return [start, ...reasons, `It uses the expression ${show(expression)} now.`].join(' ');
}

export function explainChangeEvent({ effect, variables, texts }: ChangeEventMistake): string[] {
    const explanations: string[] = [];
    if (variables.length > 0) {
        explanations.push(
            `When a document changes, ${variables.join(' and ')} mean${variables.length > 1 ? '' : 's'} the change event and not the document, ` +
                `so a change ${effect}. Use field paths such as '$status'.`,
        );
    }
    if (texts.length > 0) {
        explanations.push(
            `When a document changes, 2.x reads the text ${texts.join(' and ')} in '$const' as another text, so a change ${effect}. Use '$literal'.`,
        );
    }
    return explanations;
}
