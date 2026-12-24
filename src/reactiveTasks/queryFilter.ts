import { Collection, Document } from 'mongodb';
import { getMongoClient } from '../getMongoClient';

/**
 * The `filter` of a task is a query, exactly as in `find()`. An aggregation expression goes inside `$expr`.
 * MongoDB evaluates it in every place, so nothing here interprets the query itself.
 */

const LOGICAL_OPERATORS = ['$and', '$or', '$nor'];
const TOP_LEVEL_OPERATORS = [...LOGICAL_OPERATORS, '$expr', '$jsonSchema', '$comment'];
const OPERATORS_WITH_OWN_SYNTAX = ['$regex', '$options', '$expr'];
const UNSUPPORTED_OPERATORS: Record<string, string> = {
    $where: 'Use $expr instead.',
    $text: 'Use $regex instead.',
    $near: 'Use $geoWithin instead.',
    $nearSphere: 'Use $geoWithin instead.',
    $sampleRate: 'It gives another result every time.',
    $rand: 'It gives another result every time.',
};
const EVENT_DOCUMENT = 'fullDocument';

export class ServerCheckUnavailableError extends Error {}

/** A BSON value, a date or a regular expression is not a container of further conditions. */
export function isContainer(value: unknown): value is Document {
    return Object.prototype.toString.call(value) === '[object Object]' && !(value as Document)._bsontype;
}

function isLiteral(operator: string): boolean {
    return operator === '$literal' || operator === '$const';
}

/** Tests every key and every text of an expression, except what `$literal` protects. */
function someInExpression(expression: unknown, test: (part: string) => boolean): boolean {
    if (typeof expression === 'string') return test(expression);
    if (Array.isArray(expression)) return expression.some((item) => someInExpression(item, test));
    if (!isContainer(expression)) return false;
    return Object.entries(expression).some(([key, value]) => test(key) || (!isLiteral(key) && someInExpression(value, test)));
}

function assertSupported(operator: string): void {
    if (Object.prototype.hasOwnProperty.call(UNSUPPORTED_OPERATORS, operator)) {
        throw new Error(`'${operator}' cannot be used in the filter of a task. ${UNSUPPORTED_OPERATORS[operator]}`);
    }
}

function assertOperand(operand: unknown, field: string): void {
    if (typeof operand === 'string' && operand.startsWith('$')) {
        throw new Error(
            `The text '${operand}' for '${field}' is not a field or a variable in a query. ` +
                `To compare with a field or a variable, use an expression, such as { $expr: { $lte: ['$dueAt', '$$NOW'] } }. ` +
                `To match the text itself, use { $expr: { $eq: ['$${field}', { $literal: '${operand}' }] } }.`,
        );
    }
    if (Array.isArray(operand)) {
        operand.forEach((item) => assertOperand(item, field));
    } else if (isContainer(operand)) {
        for (const [key, value] of Object.entries(operand)) {
            assertSupported(key);
            if (!OPERATORS_WITH_OWN_SYNTAX.includes(key)) {
                assertOperand(value, field);
            }
        }
    }
}

function assertQuery(query: unknown): void {
    if (!isContainer(query)) {
        throw new Error(`${JSON.stringify(query)} is not a query. An aggregation expression belongs inside $expr.`);
    }
    for (const [key, value] of Object.entries(query)) {
        assertSupported(key);
        if (key.startsWith('$') && !TOP_LEVEL_OPERATORS.includes(key)) {
            throw new Error(`'${key}' does not start a query. An aggregation expression belongs inside $expr: { $expr: { ${key}: ... } }.`);
        }
        if (LOGICAL_OPERATORS.includes(key) && Array.isArray(value)) {
            value.forEach(assertQuery);
        } else if (key === '$expr' && someInExpression(value, (part) => part === '$rand')) {
            assertSupported('$rand');
        } else if (!key.startsWith('$')) {
            assertOperand(value, key);
        }
    }
}

/** Refuses what a query cannot mean in every place where the filter is used, and what 2.x read as an expression. */
export function assertQueryFilter(filter: Document | undefined, taskName: string): void {
    if (filter === undefined || filter === null) return;
    try {
        assertQuery(filter);
    } catch (error) {
        throw new Error(`Task '${taskName}': Invalid filter. ${(error as Error).message}`);
    }
}

export function isEmptyFilter(filter: Document | undefined): boolean {
    return !filter || Object.keys(filter).length === 0;
}

/** The parts of the filter that can fail on a document. */
export function getExpressions(filter: Document | undefined): unknown[] {
    return Object.entries(filter ?? {}).flatMap(([key, value]) => {
        if (key === '$expr') return [value];
        return LOGICAL_OPERATORS.includes(key) ? (value as Document[]).flatMap(getExpressions) : [];
    });
}

/** In a change stream these variables keep the time when the stream was opened. */
function dependsOnTime(condition: unknown): boolean {
    return someInExpression(condition, (part) => part === '$$NOW' || part === '$$CLUSTER_TIME');
}

function withoutTimeConditions(query: Document): Document {
    return Object.fromEntries(
        Object.entries(query)
            .map(([key, value]): [string, unknown] => [key, key === '$and' ? (value as Document[]).map(withoutTimeConditions) : value])
            .filter(([, value]) => !dependsOnTime(value)),
    );
}

function moveRoot(expression: unknown): unknown {
    if (typeof expression === 'string') {
        return /^\$\$ROOT(\.|$)/.test(expression) ? `$$ROOT.${EVENT_DOCUMENT}${expression.slice('$$ROOT'.length)}` : expression;
    }
    if (Array.isArray(expression)) return expression.map(moveRoot);
    if (!isContainer(expression)) return expression;
    return Object.fromEntries(Object.entries(expression).map(([key, value]) => [key, isLiteral(key) ? value : moveRoot(value)]));
}

function moveIntoEvent(query: Document): Document {
    return Object.fromEntries(
        Object.entries(query).map(([key, value]) => {
            if (LOGICAL_OPERATORS.includes(key)) return [key, (value as Document[]).map(moveIntoEvent)];
            if (key === '$jsonSchema') return [key, { required: [EVENT_DOCUMENT], properties: { [EVENT_DOCUMENT]: value } }];
            if (key === '$comment') return [key, value];
            if (key !== '$expr') return [`${EVENT_DOCUMENT}.${key}`, value];
            // Many operators fail on a missing field, and $cond evaluates only the branch that applies.
            const hasDocument = { $eq: [{ $type: `$${EVENT_DOCUMENT}` }, 'object'] };
            return [key, { $cond: [hasDocument, { $let: { vars: { CURRENT: `$${EVENT_DOCUMENT}` }, in: moveRoot(value) } }, false] }];
        }),
    );
}

/** The filter for change events. It can let more events through than the task needs: planning evaluates the filter itself. */
export function toChangeStreamFilter(filter: Document | undefined): Document {
    return { $and: [{ [EVENT_DOCUMENT]: { $type: 'object' } }, moveIntoEvent(withoutTimeConditions(filter ?? {}))] };
}

/**
 * Lets MongoDB parse a value.
 *
 * @returns The reason why the server refuses it, or null.
 * @throws ServerCheckUnavailableError when the server cannot be asked.
 */
async function findRefusal<T>(parse: (value: T) => Promise<unknown>, value: T, harmlessValue: T): Promise<string | null> {
    const findError = (tried: T): Promise<Error | null> =>
        parse(tried).then(
            () => null,
            (error) => error as Error,
        );
    if (!(await findError(value))) return null;
    // Tells a wrong value from a server that cannot be asked now.
    const otherError = await findError(harmlessValue);
    if (otherError) {
        throw new ServerCheckUnavailableError(otherError.message);
    }
    const error = await findError(value);
    return error && error.message.split(' :: caused by :: ').pop()!;
}

/** Asks MongoDB about the filter in every place where it is used, without reading any document. */
export async function findFilterRefusal(collection: Collection<Document>, filter: Document): Promise<string | null> {
    const from = collection.collectionName;
    const database = getMongoClient().db(collection.dbName);
    const nothing = { $match: { _id: { $in: [] } } };

    const parseForCollection = async (query: Document): Promise<void> => {
        const stages: Document[] = [
            nothing,
            { $match: query },
            { $lookup: { from, pipeline: [{ $match: query }], as: 'found' } },
            { $unionWith: { coll: from, pipeline: [nothing, { $match: query }] } },
        ];
        await collection.aggregate(stages).toArray();
    };
    const parseForChangeStream = async (query: Document): Promise<void> => {
        const pipeline = [{ $changeStream: {} }, { $match: toChangeStreamFilter(query) }];
        const { cursor } = await database.command({ aggregate: from, pipeline, cursor: { batchSize: 0 } }, { promoteLongs: false });
        await database.command({ killCursors: from, cursors: [cursor.id] });
    };
    return (await findRefusal(parseForCollection, filter, {})) ?? (await findRefusal(parseForChangeStream, filter, {}));
}

export function findWatchProjectionRefusal(collection: Collection<Document>, watchExpression: Document | string): Promise<string | null> {
    const parse = (expression: unknown) => collection.aggregate([{ $match: { _id: { $in: [] } } }, { $project: { parsed: [expression] } }]).toArray();
    return findRefusal<unknown>(parse, watchExpression, true);
}
