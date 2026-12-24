import { Collection, Document } from 'mongodb';
import { getMongoClient } from '../getMongoClient';
import { getServerReason } from './serverErrors';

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
    $$USER_ROLES: 'It describes the connection, not the document.',
};
const EVENT_DOCUMENT = 'fullDocument';

/** Text is compared byte by byte in every place, because the change stream cannot use the default collation of a collection. */
export const FILTER_COLLATION = { locale: 'simple' };

export class ServerCheckUnavailableError extends Error {}

/** A BSON value, a date or a regular expression is not a container of further conditions. */
export function isContainer(value: unknown): value is Document {
    return Object.prototype.toString.call(value) === '[object Object]' && !(value as Document)._bsontype;
}

function isLiteral(operator: string): boolean {
    return operator === '$literal' || operator === '$const';
}

/** The operators and the variables of an expression, except in what `$literal` protects. */
function getOperatorsAndVariables(expression: unknown): string[] {
    if (typeof expression === 'string') return expression.startsWith('$$') ? [expression.split('.')[0]] : [];
    if (Array.isArray(expression)) return expression.flatMap(getOperatorsAndVariables);
    if (!isContainer(expression)) return [];
    return Object.entries(expression).flatMap(([key, value]) => [key, ...(isLiteral(key) ? [] : getOperatorsAndVariables(value))]);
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
        } else if (key === '$expr') {
            getOperatorsAndVariables(value).forEach(assertSupported);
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

type ConditionTest = (key: string, value: unknown) => boolean;

const isExpression: ConditionTest = (key) => key === '$expr';

function hasCondition(query: Document, test: ConditionTest): boolean {
    return Object.entries(query).some(([key, value]) =>
        LOGICAL_OPERATORS.includes(key) ? (value as Document[]).some((part) => hasCondition(part, test)) : test(key, value),
    );
}

/** The result selects the same documents or more. */
function withoutConditions(query: Document, test: ConditionTest): Document {
    return Object.fromEntries(
        Object.entries(query)
            .map(([key, value]): [string, unknown] => [key, key === '$and' ? (value as Document[]).map((part) => withoutConditions(part, test)) : value])
            .filter(([key, value]) => !hasCondition({ [key]: value }, test)),
    );
}

/** What a document must meet before the expressions of the filter are evaluated on it. */
export function getPrecondition(filter: Document | undefined): Document | null {
    if (!filter || !hasCondition(filter, isExpression)) return null;
    const precondition = withoutConditions(filter, isExpression);
    return isEmptyFilter(precondition) ? null : precondition;
}

/** MongoDB chooses the order of the conditions in a query, also across neighbouring `$match` stages. This stage keeps them apart. */
export const BARRIER = { $limit: Number.MAX_SAFE_INTEGER };

/** An expression can fail on a document that the other conditions exclude, so they come first. */
export function toMatchStages(filter: Document | undefined): Document[] {
    if (isEmptyFilter(filter)) return [];
    const precondition = getPrecondition(filter);
    return [...(precondition ? [{ $match: precondition }, BARRIER] : []), { $match: filter }];
}

/**
 * The change stream writes a query out and reads it again. That spoils internal operators and some conditions
 * on the plain values of an array: `{ $elemMatch: { $all: [1, 2] } }` is refused, `{ $elemMatch: { $nin: [] } }` selects nothing.
 */
function isSpoiledInChangeStream(operand: unknown): boolean {
    if (Array.isArray(operand)) return operand.some(isSpoiledInChangeStream);
    if (!isContainer(operand)) return false;
    return Object.entries(operand).some(
        ([key, value]) => key.startsWith('$_internal') || (key === '$elemMatch' && isAboutValues(value)) || isSpoiledInChangeStream(value),
    );
}

function isAboutValues(operand: unknown): boolean {
    return isContainer(operand) && Object.keys(operand).some((key) => key.startsWith('$') && !LOGICAL_OPERATORS.includes(key));
}

function moveIntoEvent(query: Document): Document {
    return Object.fromEntries(
        Object.entries(query).map(([key, value]) => {
            if (LOGICAL_OPERATORS.includes(key)) return [key, (value as Document[]).map(moveIntoEvent)];
            if (key === '$jsonSchema') return [key, { required: [EVENT_DOCUMENT], properties: { [EVENT_DOCUMENT]: value } }];
            return key === '$comment' ? [key, value] : [`${EVENT_DOCUMENT}.${key}`, value];
        }),
    );
}

/**
 * The filter for change events. It can let more events through than the task needs: planning evaluates the filter itself.
 * An expression would stop the stream of all tasks when it fails on one document, and it sees the time when the stream was opened as `$$NOW`.
 */
export function toChangeStreamFilter(filter: Document | undefined): Document {
    const query = withoutConditions(filter ?? {}, (key, value) => isExpression(key, value) || isSpoiledInChangeStream(value));
    return { $and: [{ [EVENT_DOCUMENT]: { $type: 'object' } }, moveIntoEvent(query)] };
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
    return error && getServerReason(error);
}

/** Asks MongoDB about the filter in every place where it is used, without reading any document. */
export async function findFilterRefusal(collection: Collection<Document>, filter: Document): Promise<string | null> {
    const from = collection.collectionName;
    const database = getMongoClient().db(collection.dbName);
    const nothing = { $match: { _id: { $in: [] } } };

    const parseForCollection = async (query: Document): Promise<void> => {
        // Behind a barrier the server only parses the filter: with an index, planning some of them crashes MongoDB 7.
        const stages: Document[] = [BARRIER, { $match: query }];
        await collection
            .aggregate([
                nothing,
                ...stages,
                { $lookup: { from, pipeline: stages, as: 'found' } },
                { $unionWith: { coll: from, pipeline: [nothing, ...stages] } },
            ])
            .toArray();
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
