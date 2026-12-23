import { isPlainObject } from '../prefixFilterKeys';

/** The value of a field that a document does not have. MongoDB sorts it before every other value. */
const MISSING = Symbol('missing');
const COMPARISONS_WITH_MISSING: Record<string, boolean> = { $eq: false, $ne: true, $gt: false, $gte: false, $lt: true, $lte: true };
const MIRRORED: Record<string, string> = { $gt: '$lt', $gte: '$lte', $lt: '$gt', $lte: '$gte' };

/** The parts of a path such as `$$ROOT.status`, or undefined for any other text. */
function parseDocumentPath(text: string): { variable: string; field?: string } | undefined {
    const [variable, field] = text.split('.', 2);
    return variable === '$$ROOT' || variable === '$$CURRENT' ? { variable, field } : undefined;
}

const CHANGE_EVENT_FIELDS = new Set(
    '_id clusterTime collectionUUID documentKey fullDocument lsid ns nsType operationDescription operationType txnNumber updateDescription wallTime'.split(' '),
);

const isConstant = (value: unknown): boolean =>
    typeof value === 'string' ? !value.startsWith('$') : value === null || ['number', 'boolean', 'bigint'].includes(typeof value);

/** Also a date, an id, or a list of such values. */
const isKnown = (value: unknown): boolean =>
    isConstant(value) ||
    (Array.isArray(value) ? value.every(isKnown) : typeof value === 'object' && (!isPlainObject(value) || '$literal' in (value as object)));

/** The result of a value where MongoDB expects true or false, or the value itself when the result depends on the document. */
function toCondition(value: unknown): unknown {
    if (value === MISSING || value === undefined || value === null || value === false || value === 0 || value === BigInt(0)) {
        return false;
    }
    if (isConstant(value) || Array.isArray(value) || value === '$$ROOT' || value === '$$CURRENT') {
        return true;
    }
    // An object without an operator is only a value, for example `{ status: 'active' }`.
    const isValue = isPlainObject(value) && !Object.keys(value as object).some((key) => key.startsWith('$') && key !== '$literal' && key !== '$const');
    return isValue || value;
}

function simplifyLogic(operator: '$and' | '$or', operands: unknown[]): unknown {
    const decisive = operator === '$or';
    const conditions = operands
        .map(toCondition)
        .flatMap((condition) => (isPlainObject(condition) ? ((condition as Record<string, unknown[]>)[operator] ?? [condition]) : [condition]))
        .filter((condition) => condition !== !decisive);
    if (conditions.includes(decisive)) {
        return decisive;
    }
    return conditions.length > 1 ? { [operator]: conditions } : conditions.length === 1 ? conditions[0] : !decisive;
}

function simplifyNot(operand: unknown): unknown {
    const condition = toCondition(operand);
    if (typeof condition === 'boolean') {
        return !condition;
    }
    return isPlainObject(condition) && '$not' in (condition as object) ? (condition as { $not: unknown }).$not : { $not: condition };
}

function simplifyOperator(operator: string, operands: unknown): unknown {
    const list = Array.isArray(operands) ? operands : [operands];
    const [first, second] = list;
    switch (operator) {
        case '$and':
        case '$or':
            return simplifyLogic(operator, list);
        case '$not':
            return simplifyNot(first);
        case '$expr':
            return operands;
        case '$cond': {
            const test = Array.isArray(operands) ? toCondition(first) : undefined;
            return typeof test === 'boolean' ? list[test ? 1 : 2] : { $cond: operands };
        }
        case '$ifNull': {
            const present = list.filter((value) => value !== MISSING);
            return present.length === 1 ? present[0] : { $ifNull: present };
        }
        case '$type':
            if (first === '$$ROOT' || first === '$$CURRENT') return 'object';
            return first === MISSING ? 'missing' : { $type: operands };
        case '$isArray':
        case '$isNumber':
            return first === MISSING ? false : { [operator]: operands };
        case '$regexMatch':
            return (operands as { input?: unknown } | null)?.input === MISSING ? false : { $regexMatch: operands };
        case '$in':
            return first === MISSING && isKnown(second) ? false : { $in: operands };
        default:
            if (operator in COMPARISONS_WITH_MISSING) {
                if (first === MISSING && isKnown(second)) return COMPARISONS_WITH_MISSING[operator];
                if (second === MISSING && isKnown(first)) return COMPARISONS_WITH_MISSING[MIRRORED[operator] ?? operator];
                if ((operator === '$eq' || operator === '$ne') && isConstant(first) && isConstant(second)) return (first === second) === (operator === '$eq');
            }
            return { [operator]: operands };
    }
}

function simplifyValue(value: unknown, isInChangeEvent: boolean): unknown {
    if (typeof value === 'string') {
        const field = isInChangeEvent ? parseDocumentPath(value)?.field : undefined;
        return field !== undefined && !CHANGE_EVENT_FIELDS.has(field) ? MISSING : value;
    }
    if (Array.isArray(value)) {
        return value.map((item) => simplifyValue(item, isInChangeEvent));
    }
    if (!isPlainObject(value)) {
        return value;
    }
    const entries = Object.entries(value as object);
    const [operator, operands] = entries[0] ?? [];
    if (operator === '$literal' || operator === '$const') {
        return isConstant(operands) && !(typeof operands === 'string') ? operands : value;
    }
    if (isInChangeEvent && operator === '$getField' && typeof operands === 'string' && !CHANGE_EVENT_FIELDS.has(operands)) {
        return MISSING;
    }
    if (entries.length === 1 && operator.startsWith('$')) {
        return simplifyOperator(operator, simplifyValue(operands, isInChangeEvent));
    }
    return Object.fromEntries(entries.map(([key, item]) => [key, simplifyValue(item, isInChangeEvent)]));
}

/** The same condition in a form that can be compared: true, false, or an expression without the parts that have no effect. */
export const simplifyCondition = (expression: unknown): unknown => toCondition(simplifyValue(expression, false));

export interface ChangeEventMistake {
    effect: 'never matches' | 'can be missed';
    /** `$$ROOT`, `$$CURRENT` and a short `$getField`, which the change stream does not translate. */
    variables: string[];
    /** Text in `$const`, which the change stream takes for a field path and changes. */
    texts: string[];
}

/** The change stream takes a text such as `$usd` in `$const` for a field path. It leaves `$$usd` as it is. */
function collectChangedTexts(constant: unknown, texts: Set<string>): void {
    if (typeof constant === 'string') {
        if (constant.startsWith('$') && !constant.startsWith('$$')) texts.add(`'${constant}'`);
    } else if (Array.isArray(constant) || isPlainObject(constant)) {
        Object.values(constant as object).forEach((item) => collectChangedTexts(item, texts));
    }
}

function collectUntranslated(value: unknown, variables: Set<string>, texts: Set<string>): void {
    if (typeof value === 'string') {
        const path = parseDocumentPath(value);
        if (path) variables.add(`'${path.variable}'`);
        return;
    }
    if (typeof value !== 'object' || value === null) {
        return;
    }
    for (const [key, item] of Object.entries(value)) {
        if (key === '$literal') continue;
        if (key === '$const') {
            collectChangedTexts(item, texts);
            continue;
        }
        if (key === '$getField' && !(isPlainObject(item) && 'input' in (item as object))) {
            variables.add(`'$getField' without 'input'`);
        }
        collectUntranslated(item, variables, texts);
    }
}

/**
 * What the expression says about a change, when that differs from what it says about the document: 2.x evaluates `$$ROOT` with the
 * change event there. A result of true is harmless, because the document is checked once more after that.
 */
export function findChangeEventMistake(expression: unknown): ChangeEventMistake | undefined {
    const variables = new Set<string>();
    const texts = new Set<string>();
    collectUntranslated(simplifyCondition(expression), variables, texts);
    const condition = toCondition(simplifyValue(expression, true));
    if (variables.size + texts.size === 0 || condition === true) {
        return undefined;
    }
    return { effect: condition === false ? 'never matches' : 'can be missed', variables: [...variables], texts: [...texts] };
}
