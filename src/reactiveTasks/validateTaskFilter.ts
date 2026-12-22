import { Collection, Document } from 'mongodb';
import { OnMistake, queryToExpression, UnsupportedFieldOperatorError } from './queryToExpression';

/** Valid in a query and in an aggregation expression, so only the operands show which one it is. */
const SHARED_OPERATORS = ['$and', '$or', '$not'];
const QUERY_ONLY_OPERATORS = ['$nor', '$expr'];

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
        } else if (Array.isArray(value) && (key === '$and' || key === '$or' || key === '$nor')) {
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

/**
 * What 2.x has always made of a filter that is refused now, or null when 2.x refuses the filter too.
 * The result does not do what the filter says, but it can be a valid expression, so an app that has such a filter must still start.
 */
export function translateWrongFilter(filter: Document): Document | null {
    if (typeof filter !== 'object' || Array.isArray(filter)) {
        return null;
    }
    try {
        return queryToExpression(filter);
    } catch (error) {
        const operators = Object.keys(filter);
        const isRefused = error instanceof UnsupportedFieldOperatorError && !operators.includes('$not');
        return operators.every((key) => key.startsWith('$')) && !isRefused ? filter : null;
    }
}

export class ExpressionCheckUnavailableError extends Error {}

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
            const isServerError = !(error as Error).name.startsWith('Mongo') || typeof (error as { code?: unknown }).code === 'number';
            if (!isServerError) {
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
