import { Collection, Document } from 'mongodb';
import { inspect } from 'util';
import { escapeRegExp } from '../escapeRegExp';
import { getMongoClient } from '../getMongoClient';
import { ANY_TEXT, commandReplyWithin, replyWithin } from '../mongoCompatibility';
import { getServerReason, isRefusedByServer } from './serverErrors';

/**
 * The `filter` of a task is a query, exactly as in `find()`. An aggregation expression goes inside `$expr`.
 * MongoDB evaluates it in every place, so nothing here interprets the query itself.
 */

const LOGICAL_OPERATORS = ['$and', '$or', '$nor'];
const TOP_LEVEL_OPERATORS = [...LOGICAL_OPERATORS, '$expr', '$jsonSchema', '$comment'];
const OPERATORS_WITH_OWN_SYNTAX = ['$regex', '$options', '$expr', '$geoWithin', '$geoIntersects', '$within'];
const REFERENCE_FIELDS = ['$ref', '$id', '$db'];
const UNSUPPORTED_OPERATORS: Record<string, string> = {
    $where: 'Use $expr instead.',
    $text: 'Use $regex instead.',
    $near: 'Use $geoWithin instead.',
    $nearSphere: 'Use $geoWithin instead.',
    $sampleRate: 'It gives another result every time.',
    $rand: 'It gives another result every time.',
    $createObjectId: 'It gives another result every time.',
    $createUUID: 'It gives another result every time.',
    $$USER_ROLES: 'It describes the connection, not the document.',
};
const CURRENT_TIME = ['$$NOW', '$$CLUSTER_TIME', '$currentDate'];
const EVENT_DOCUMENT = 'fullDocument';

/** Text is compared byte by byte in every place, because the change stream cannot use the default collation of a collection. */
export const FILTER_COLLATION = { locale: 'simple' };

export class ServerCheckUnavailableError extends Error {}

/** A BSON value, a date or a regular expression is not a container of further conditions. */
export function isContainer(value: unknown): value is Document {
    return Object.prototype.toString.call(value) === '[object Object]' && !(value as Document)._bsontype;
}

export function isLiteral(operator: string): boolean {
    return operator === '$literal' || operator === '$const';
}

/** The operators and the variables of an expression, except in what `$literal` protects. */
function getOperatorsAndVariables(expression: unknown): string[] {
    if (typeof expression === 'string') return expression.startsWith('$$') ? [expression.split('.')[0]] : [];
    if (Array.isArray(expression)) return expression.flatMap(getOperatorsAndVariables);
    if (!isContainer(expression)) return [];
    return Object.entries(expression).flatMap(([key, value]) => [key, ...(isLiteral(key) ? [] : getOperatorsAndVariables(value))]);
}

function assertSupported(operator: string, place: 'filter' | 'watchProjection' = 'filter'): void {
    if (Object.prototype.hasOwnProperty.call(UNSUPPORTED_OPERATORS, operator)) {
        throw new Error(`'${operator}' cannot be used in the ${place} of a task. ${UNSUPPORTED_OPERATORS[operator]}`);
    }
}

const isOperator = (key: string): boolean => key.startsWith('$') && !REFERENCE_FIELDS.includes(key);

/** The keys of an object with its own `toBSON()` are never sent. */
export const hasSentKeys = (value: unknown): value is Document => isContainer(value) && typeof value.toBSON !== 'function';

/** Undefined for a plain value. Like MongoDB, it looks only at the first key. */
function getFirstOperator(operand: unknown): string | undefined {
    const [firstKey] = hasSentKeys(operand) ? Object.keys(operand) : [];
    return firstKey !== undefined && isOperator(firstKey) ? firstKey : undefined;
}

/** `$elemMatch` takes a query for documents or a condition on plain values. */
function isQueryForDocuments(operand: unknown): boolean {
    const operator = getFirstOperator(operand);
    return hasSentKeys(operand) && (operator === undefined || TOP_LEVEL_OPERATORS.includes(operator));
}

/** `find()` accepts operators and expressions here, but it reads them as a plain object, which no document has. */
function assertPlainValue(value: unknown, path: string): void {
    if (typeof value === 'string' && value.startsWith('$')) {
        const pattern = new RegExp(`^${escapeRegExp(value)}$`);
        throw new Error(
            `The text '${value}' for '${path}' is not a field or a variable in a query. ` +
                `To compare with a field or a variable, use an expression, such as { $expr: { $lte: ['$dueAt', '$$NOW'] } }. ` +
                `To match the text itself, use a regular expression: { '${path}': ${pattern} } or { '${path}': { $not: ${pattern} } }. ` +
                `You can also put it into $in, $nin and $all.`,
        );
    }
    if (Array.isArray(value)) value.forEach((item) => assertPlainValue(item, path));
    if (!hasSentKeys(value)) return;
    const operator = Object.keys(value).find(isOperator);
    if (operator !== undefined) {
        throw new Error(
            `'${path}' is compared with the object { ${operator}: ... }, because a query knows only plain values here. Write the value itself. ` +
                `If ${operator} is a condition, put it directly on the field: { '${path}': { ${operator}: ... } }. An expression belongs inside $expr.`,
        );
    }
    Object.entries(value).forEach(([key, part]) => assertPlainValue(part, `${path}.${key}`));
}

function assertOperand(operand: unknown, field: string): void {
    if (getFirstOperator(operand) === undefined) return assertPlainValue(operand, field);
    for (const [key, value] of Object.entries(operand as Document)) {
        assertSupported(key);
        if (OPERATORS_WITH_OWN_SYNTAX.includes(key)) continue;
        if (key === '$elemMatch' && isQueryForDocuments(value)) {
            assertQuery(value, field);
        } else if (key === '$elemMatch' || key === '$not') {
            assertOperand(value, field);
        } else if (key === '$all' && Array.isArray(value)) {
            value.forEach((item) => (getFirstOperator(item) === '$elemMatch' ? assertOperand : assertPlainValue)(item, field));
        } else {
            assertPlainValue(value, field);
        }
    }
}

/** Where MongoDB expects true or false, it takes every object, every list and every text for true. */
function assertCondition(expression: unknown): void {
    const isQuery = isContainer(expression) && Object.keys(expression).some((key) => !key.startsWith('$'));
    const isText = typeof expression === 'string' && !expression.startsWith('$');
    if (isQuery || isText || Array.isArray(expression)) {
        throw new Error(`${inspect(expression)} inside $expr would always be true. A query belongs next to $expr, not into it.`);
    }
    const parts = ['$and', '$or', '$not'].map((operator) => (expression as Document | undefined)?.[operator] ?? []);
    parts.flat().forEach(assertCondition);
}

/** Tells `{ $or: [{ status: 'paid' }] }` from the expression `{ $or: ['$paid'] }`. */
function hasOnlyConditions(value: unknown): boolean {
    if (!isContainer(value)) return false;
    return Object.entries(value).every(([key, part]) =>
        LOGICAL_OPERATORS.includes(key) ? Array.isArray(part) && part.every(hasOnlyConditions) : !key.startsWith('$') || TOP_LEVEL_OPERATORS.includes(key),
    );
}

/** @param arrayField The field with the documents when the query stands in its `$elemMatch`. */
function assertQuery(query: unknown, arrayField?: string): void {
    if (!isContainer(query)) {
        throw new Error(`${inspect(query)} is not a query. An aggregation expression belongs inside $expr.`);
    }
    for (const [key, value] of Object.entries(query)) {
        assertSupported(key);
        if (key === '$not' && [value].flat().every(hasOnlyConditions)) {
            throw new Error(`'$not' does not start a query. To negate conditions, use { $nor: [{ ... }] }.`);
        }
        if (arrayField !== undefined && key === '$jsonSchema') {
            // MongoDB 7 can crash on it, even when it only parses the filter for a change stream.
            throw new Error(`'$jsonSchema' cannot be used inside $elemMatch. Put it at the top level of the filter.`);
        }
        if (arrayField !== undefined && REFERENCE_FIELDS.includes(key)) {
            assertPlainValue(value, `${arrayField}.${key}`);
            continue;
        }
        if (key.startsWith('$') && !TOP_LEVEL_OPERATORS.includes(key)) {
            throw new Error(`'${key}' does not start a query. An aggregation expression belongs inside $expr: { $expr: { ${key}: ... } }.`);
        }
        if (LOGICAL_OPERATORS.includes(key)) {
            // The server never sees `undefined` when the client has the option `ignoreUndefined`.
            if (!Array.isArray(value)) throw new Error(`'${key}' needs a list of queries, not ${inspect(value)}.`);
            value.forEach((part) => assertQuery(part, arrayField));
        } else if (key === '$expr') {
            getOperatorsAndVariables(value).forEach((name) => assertSupported(name));
            assertCondition(value);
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

/** The worker computes the watched values again. When they differ, it leaves the document to the run for a newer version, which must exist. */
export function assertStableExpression(expression: unknown): void {
    for (const name of getOperatorsAndVariables(expression)) {
        if (CURRENT_TIME.includes(name)) {
            throw new Error(
                `'${name}' cannot be used in the watchProjection of a task. It changes without a change of the document. ` +
                    `Watch the stored date, and compare it with the time in the handler or in a cron task.`,
            );
        }
        assertSupported(name, 'watchProjection');
    }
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

/** An expression can fail on a document, and MongoDB 7 can crash when it chooses an index for a `$jsonSchema`. */
const needsBarrier: ConditionTest = (key) => key === '$expr' || key === '$jsonSchema';

/** They select the same documents or more, never fail, and can use every index. */
export function getPlainConditions(filter: Document | undefined): Document {
    return withoutConditions(filter ?? {}, needsBarrier);
}

/** With such a condition, a document can start to match without a change. */
export function dependsOnTime(filter: Document | undefined): boolean {
    const isTime = (name: string) => CURRENT_TIME.includes(name);
    return hasCondition(filter ?? {}, (key, value) => key === '$expr' && getOperatorsAndVariables(value).some(isTime));
}

/** MongoDB checks what follows only on the documents that come out of the stages before, and in the order in which it is written. */
export const BARRIER = { $limit: Number.MAX_SAFE_INTEGER };

function getConditions(query: Document): Document[] {
    return Object.entries(query).flatMap(([key, value]) => (key === '$and' ? (value as Document[]).flatMap(getConditions) : [{ [key]: value }]));
}

/** MongoDB moves nested conditions to the end of the outer ones, but not out of this form. */
const keepInPlace = (query: Document): Document => ({ $nor: [{ $nor: [query] }] });

function putExpressionsLast(parts: Document[], operator: '$and' | '$or'): Document[] {
    const plain = parts.filter((part) => !hasCondition(part, isExpression));
    const mixed = parts.filter((part) => !plain.includes(part) && Object.keys(part).join() !== '$expr');
    const expressions = parts.filter((part) => !plain.includes(part) && !mixed.includes(part));
    return [...(plain.length > 0 ? [keepInPlace({ [operator]: plain })] : []), ...mixed.map(withExpressionsLast).map(keepInPlace), ...expressions];
}

/** An expression can rely on the conditions next to it, because `find()` checks them first. A `$match` keeps the written order. */
function withExpressionsLast(query: Document): Document {
    if (!hasCondition(query, isExpression)) return query;
    const conditions = getConditions(query);
    if (conditions.length > 1) return { $and: putExpressionsLast(conditions, '$and') };
    const [[key, value]] = Object.entries(conditions[0]);
    return { [key]: key === '$expr' ? value : putExpressionsLast(value as Document[], '$or') };
}

/** Only the `_id` chooses an index here. Otherwise MongoDB would also try an expression on other documents, where it can fail. */
export function selectByIds(ids: unknown[], filter: Document | undefined): Document[] {
    return [{ $match: { _id: { $in: ids } } }, BARRIER, ...(isEmptyFilter(filter) ? [] : [{ $match: withExpressionsLast(filter!) }])];
}

/** The first stages can use every index. The other ones belong behind a `$sort`. */
export function selectAll(filter: Document | undefined): [indexed: Document[], rest: Document[]] {
    if (isEmptyFilter(filter)) return [[], []];
    const plain = getPlainConditions(filter);
    const isWhole = !hasCondition(filter!, needsBarrier) || (isEmptyFilter(plain) && !hasCondition(filter!, (key) => key === '$jsonSchema'));
    return isWhole ? [[{ $match: filter }], []] : [[{ $match: plain }], [BARRIER, { $match: withExpressionsLast(filter!) }]];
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
 *
 * @returns An empty query when every event has to get through.
 */
export function toChangeStreamFilter(filter: Document | undefined): Document {
    const query = withoutConditions(filter ?? {}, (key, value) => isExpression(key, value) || isSpoiledInChangeStream(value));
    return getConditions(query).length > 0 ? moveIntoEvent(query) : {};
}

/** The driver cannot send some values at all. */
const isRefused = (error: Error): boolean => isRefusedByServer(error) || error.name.startsWith('BSON') || error instanceof RangeError;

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
    const error = otherError ?? (await findError(value));
    if (!error) return null;
    if (otherError || !isRefused(error)) {
        throw new ServerCheckUnavailableError(error.message);
    }
    return getServerReason(error);
}

/** Asks MongoDB about the filter in every form and at every depth in which it is used, without reading any document. */
export async function findFilterRefusal(collection: Collection<Document>, filter: Document): Promise<string | null> {
    const from = collection.collectionName;
    const client = getMongoClient();
    const database = client.db(collection.dbName);
    // Together with a `$project`, the server refuses names of fields such as '' and '$x'.
    const projection = { $project: { _id: 1 } };

    const parseForCollection = async (query: Document): Promise<void> => {
        const planned = [...selectByIds([], query), projection];
        // An empty `$and` next to an expression is missing in the planned form, but a scan sends it.
        const pipeline = [...selectByIds([], undefined), { $match: query }, projection, { $unionWith: { coll: from, pipeline: planned } }];
        await collection.aggregate(pipeline, { ...ANY_TEXT, ...replyWithin() }).toArray();
    };
    const parseForChangeStream = async (query: Document): Promise<void> => {
        const condition = { 'ns.coll': from, $or: [toChangeStreamFilter(query), { operationType: 'delete' }] };
        const pipeline = [{ $changeStream: {} }, { $match: { $or: [condition] } }];
        const options = { promoteLongs: false, ...ANY_TEXT, ...commandReplyWithin(client) };
        const { cursor } = await database.command({ aggregate: from, pipeline, cursor: { batchSize: 0 } }, options);
        await database.command({ killCursors: from, cursors: [cursor.id] }, commandReplyWithin(client));
    };
    return (await findRefusal(parseForCollection, filter, {})) ?? (await findRefusal(parseForChangeStream, filter, {}));
}

export function findWatchProjectionRefusal(collection: Collection<Document>, watchExpression: Document | string): Promise<string | null> {
    const parse = (expression: unknown) =>
        collection.aggregate([{ $match: { _id: { $in: [] } } }, { $project: { parsed: [expression] } }], { ...ANY_TEXT, ...replyWithin() }).toArray();
    return findRefusal<unknown>(parse, watchExpression, true);
}
