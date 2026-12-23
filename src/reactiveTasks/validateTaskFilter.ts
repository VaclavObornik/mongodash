import { Collection, Document } from 'mongodb';
import { inspect, isDeepStrictEqual } from 'util';
import { isComputed, OnMistake, queryToExpression, UnsupportedFieldOperatorError } from './queryToExpression';
import { findChangeEventMistake, simplifyCondition } from './simplifyCondition';

/** Valid in a query and in an aggregation expression, so only the operands show which one it is. */
const SHARED_OPERATORS = ['$and', '$or', '$not'];
const QUERY_ONLY_OPERATORS = ['$nor', '$expr'];
const LIST_OPERATORS = ['$and', '$or', '$nor'];

const isObject = (value: unknown): value is Document => typeof value === 'object' && value !== null && !Array.isArray(value);

const isExpressionOperator = (key: string): boolean => key.startsWith('$') && !SHARED_OPERATORS.includes(key) && !QUERY_ONLY_OPERATORS.includes(key);

const someOperand = (operands: unknown, test: (operand: unknown) => boolean): boolean => (Array.isArray(operands) ? operands : [operands]).some(test);

function containsQuery(node: unknown): boolean {
    return (
        isObject(node) &&
        Object.entries(node).some(
            ([key, value]) =>
                !key.startsWith('$') || QUERY_ONLY_OPERATORS.includes(key) || (SHARED_OPERATORS.includes(key) && someOperand(value, containsQuery)),
        )
    );
}

function containsExpression(node: unknown): boolean {
    if (typeof node === 'string') {
        return node.startsWith('$');
    }
    return (
        isObject(node) &&
        Object.entries(node).some(([key, value]) => isExpressionOperator(key) || (SHARED_OPERATORS.includes(key) && someOperand(value, containsExpression)))
    );
}

/** Marks the aggregation expressions between the conditions of a query with `$expr`, so that both keep their meaning. */
function markExpressions(node: unknown): unknown {
    if (!isObject(node)) {
        return typeof node === 'string' || node === true ? { $expr: node } : node;
    }
    const keys = Object.keys(node);
    if (keys.length === 1 && isExpressionOperator(keys[0])) {
        return { $expr: node };
    }

    const marked: Document = {};
    for (const [key, value] of Object.entries(node)) {
        if (key === '$not') {
            if (Array.isArray(value) && value.length !== 1) {
                throw new Error(`'$not' takes exactly one condition.`);
            }
            marked[key] = markExpressions(Array.isArray(value) ? value[0] : value);
        } else if (Array.isArray(value) && LIST_OPERATORS.includes(key)) {
            marked[key] = value.map(markExpressions);
        } else {
            marked[key] = value;
        }
    }
    return marked;
}

/** The aggregation framework has no `$nor`. */
function replaceNor(expression: unknown): unknown {
    if (!isObject(expression)) {
        return expression;
    }
    const [key] = Object.keys(expression);
    const operands = expression[key];
    if (key === '$nor') {
        return { $not: [{ $or: operands.map(replaceNor) }] };
    }
    return SHARED_OPERATORS.includes(key) && Array.isArray(operands) ? { [key]: operands.map(replaceNor) } : expression;
}

/**
 * Normalizes the task filter into a valid Aggregation Expression.
 * A query (`{ status: 'paid' }`) is converted, an expression (`{ $eq: ['$status', 'paid'] }`) is kept,
 * and `$and`, `$or`, `$nor` and `$not` can combine both.
 *
 * @param filter The filter object to normalize.
 * @param taskName The name of the task (for error context).
 */
export function normalizeTaskFilter(filter: Document | undefined, taskName: string, onMistake: OnMistake = () => {}): Document | undefined {
    if (!filter) {
        return undefined;
    }

    if (typeof filter !== 'object' || Array.isArray(filter)) {
        throw new Error(`Task '${taskName}': Invalid filter. Expected an object.`);
    }

    if (Object.keys(filter).length === 0) {
        return {};
    }

    if (containsExpression(filter) && !containsQuery(filter)) {
        return filter;
    }

    let expression: unknown;
    try {
        expression = replaceNor(queryToExpression(markExpressions(filter) as Document, onMistake));
    } catch (e) {
        throw new Error(`Task '${taskName}': Failed to convert the filter to an expression: ${(e as Error).message}`);
    }

    if (isObject(expression) && Object.keys(expression).length === 1 && expression.$expr) {
        return expression.$expr;
    }
    // A bare `false` would be mistaken for a missing filter, which matches every document.
    return expression === false ? { $literal: false } : (expression as Document);
}

/** Only for a lone condition: with another one next to it, MongoDB may never evaluate it. */
function failsForEveryDocument(expression: unknown): boolean {
    const [[operator, operands] = []] = isObject(expression) ? Object.entries(expression) : [];
    const [first, ...others]: unknown[] = Array.isArray(operands) ? operands : [operands];
    if (operator === '$in') {
        return others.length === 1 && !Array.isArray(others[0]) && !isComputed(others[0]);
    }
    return operator !== undefined && SHARED_OPERATORS.includes(operator) && others.length === 0 && failsForEveryDocument(first);
}

/** What 2.x has always made of the filter. Undefined when 2.x refuses it or when the result fails for every document. */
function translateLikeAlways(filter: Document): { expression: unknown; isUntranslated: boolean } | undefined {
    if (typeof filter !== 'object' || Array.isArray(filter)) {
        return undefined;
    }
    const operators = Object.keys(filter);
    const hasOnlyOperators = operators.every((key) => key.startsWith('$'));
    let expression: unknown;
    let isUntranslated = false;
    try {
        expression = queryToExpression(filter, null);
        if (hasOnlyOperators && isObject(expression) && Object.keys(expression).length === 1 && expression.$expr) {
            expression = expression.$expr;
        }
    } catch (error) {
        const isMisuse = error instanceof UnsupportedFieldOperatorError && operators.every((key) => LIST_OPERATORS.includes(key));
        if (isMisuse || !hasOnlyOperators) {
            return undefined;
        }
        expression = filter;
        isUntranslated = true;
    }
    return failsForEveryDocument(expression) ? undefined : { expression, isUntranslated };
}

export interface FilterForm {
    filter: Document | undefined;
    /** What the author of the filter should know, one message for each problem. */
    mistakes: string[];
}

export interface TranslatedFilter {
    /** The form that a released 2.x version runs. It must not change, even when it is wrong: the matching documents would change. */
    established?: FilterForm;
    /** What the filter says, for a filter that never worked. */
    corrected?: FilterForm;
    /** Why there is no corrected form. */
    problem?: Error;
}

const describe = (expression: unknown): string => {
    const text = inspect(expression, { depth: 8, breakLength: Infinity, compact: true });
    return text.length > 500 ? `${text.slice(0, 500)}...` : text;
};

function explainEstablishedForm(expression: unknown, isUntranslated: boolean, problem?: Error): string {
    const reading = !expression
        ? 'It ignores the filter, so every document matches.'
        : `It uses the expression ${describe(expression)}` +
          (isUntranslated ? `, in which a query such as { status: 'active' } is only an object and counts as true.` : '.');
    return (
        `2.x does not read this filter as written. ${problem ? `${problem.message.replace(/^Task '.*?': /, '').replace(/\.?$/, '.')} ` : ''}${reading} ` +
        `To get what it says, put every expression into '$expr', write '$not' without a list, and a regular expression as { $regex: /pattern/ }.`
    );
}

function explainChangeEvent(expression: unknown): string[] {
    const effect = findChangeEventMistake(expression);
    return effect === undefined
        ? []
        : [
              `'$$ROOT', '$$CURRENT' and '$getField' without 'input' mean the change event and not the document when a document changes, ` +
                  `so a change ${effect}. Use field paths such as '$status'.`,
          ];
}

/** Throws when neither form exists. */
export function translateTaskFilter(filter: Document | undefined, taskName: string): TranslatedFilter {
    if (!filter) {
        return { established: { filter: undefined, mistakes: [] } };
    }

    const mistakes: string[] = [];
    let corrected: Document | undefined;
    let problem: Error | undefined;
    try {
        corrected = normalizeTaskFilter(filter, taskName, (mistake) => mistakes.push(mistake));
        if (failsForEveryDocument(corrected)) {
            problem = new Error(`Task '${taskName}': The filter fails for every document: '$in' needs an array.`);
        }
    } catch (error) {
        problem = error as Error;
    }

    const always = translateLikeAlways(filter);
    if (!always) {
        if (problem) {
            throw problem;
        }
        return { corrected: { filter: corrected, mistakes: [...mistakes, ...explainChangeEvent(corrected)] } };
    }

    const { expression, isUntranslated } = always;
    const isAsWritten = !problem && isDeepStrictEqual(simplifyCondition(expression || {}), simplifyCondition(corrected));
    return {
        established: {
            filter: expression as Document,
            mistakes: [...(isAsWritten ? mistakes : [explainEstablishedForm(expression, isUntranslated, problem)]), ...explainChangeEvent(expression)],
        },
        corrected: problem ? undefined : { filter: corrected, mistakes: [...mistakes, ...explainChangeEvent(corrected)] },
        problem,
    };
}

export class ExpressionCheckUnavailableError extends Error {}

// BadValue, FailedToParse, TypeMismatch, Overflow, InvalidPipelineOperator and ConversionFailure
const PARSE_ERROR_CODES = [2, 9, 14, 15, 168, 241];

/** Every other error is a problem of the server or of the connection. The numbered assertions of the parser have names like `Location15983`. */
function isAboutExpression({ name, code, codeName }: Error & { code?: unknown; codeName?: string }): boolean {
    if (typeof code !== 'number') {
        return name.startsWith('BSON') || name === 'RangeError';
    }
    return PARSE_ERROR_CODES.includes(code) || codeName === `Location${code}`;
}

/**
 * Lets the server parse an expression without reading any document. One invalid
 * filter would stop the change stream that all tasks share.
 *
 * @returns The error of the server, or null when it accepts the expression.
 * @throws ExpressionCheckUnavailableError when the server could not be asked.
 */
export async function findInvalidExpressionError(collection: Collection<Document>, expression: unknown): Promise<Error | null> {
    const parse = async (parsed: unknown): Promise<Error | null> => {
        try {
            await collection.aggregate([{ $match: { _id: { $in: [] } } }, { $project: { parsed: [parsed] } }]).toArray();
            return null;
        } catch (error) {
            if (!isAboutExpression(error as Error)) {
                throw new ExpressionCheckUnavailableError((error as Error).message);
            }
            return error as Error;
        }
    };

    if (!(await parse(expression))) {
        return null;
    }
    // Tells a wrong expression from a temporary error, such as a change of the primary.
    const otherError = await parse(true);
    if (otherError) {
        throw new ExpressionCheckUnavailableError(otherError.message);
    }
    return parse(expression);
}
