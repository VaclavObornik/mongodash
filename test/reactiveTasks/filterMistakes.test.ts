import { BSONRegExp, Document } from 'mongodb';
import { findChangeEventMistake, simplifyCondition } from '../../src/reactiveTasks/simplifyCondition';
import { translateTaskFilter } from '../../src/reactiveTasks/validateTaskFilter';

describe('reactiveTasks - reports about filters', () => {
    const reportsOf = (filter: Document) => translateTaskFilter(filter, 'tested').established!.mistakes;

    describe('that are not read as written', () => {
        const counts = `in which a query such as { status: 'active' } is only an object and counts as true.`;
        it.each<[string, Document, string]>([
            [
                'an expression next to a query',
                { $or: [{ a: 1 }, { $eq: ['$b', 1] }] },
                `Operator '$eq' is not supported in a query. Put every expression into '$expr'. ` +
                    `Now the whole filter is used as the expression { '$or': [ { a: 1 }, { '$eq': [ '$b', 1 ] } ] }, ${counts}`,
            ],
            [
                '$and without a list',
                { $and: { a: 1 } },
                `Value for '$and' must be an array. Write '$and' with a list of conditions. ` +
                    `Now the whole filter is used as the expression { '$and': { a: 1 } }, ${counts}`,
            ],
            [
                'an unsupported operator under $not',
                { $not: { a: { $mod: [4, 2] } } },
                `Operator '$mod' on field 'a' is not supported in simple filter conversion. Write this condition as an expression inside '$expr'. ` +
                    `Now the whole filter is used as the expression { '$not': { a: { '$mod': [ 4, 2 ] } } }, ${counts}`,
            ],
            [
                '$and in a list of $not',
                { $not: [{ $and: [{ a: 1 }] }] },
                `'$not' with a list is not supported in a query. Write '$not' without a list. ` +
                    `Now the whole filter is used as the expression { '$not': [ { '$and': [ { a: 1 } ] } ] }, ${counts}`,
            ],
            [
                '$expr with false',
                { $expr: false },
                `It ignores the filter, so every document matches. To match no document, write { $expr: { $literal: false } }.`,
            ],
            [
                '$not with a list',
                { $not: [{ a: 1 }] },
                `A list in '$not' is read as fields named '0', '1' and so on. Write '$not' without a list. ` +
                    `It uses the expression { '$not': [ { '$eq': [ { '$ifNull': [ '$0', null ] }, { a: 1 } ] } ] } now.`,
            ],
            [
                '$not with an empty list',
                { $not: [] },
                `'$not' takes exactly one condition. With an empty list it never matches. It uses the expression { '$not': [ {} ] } now.`,
            ],
            [
                'a text in the place of a condition',
                { $or: [{ a: { $exists: false } }, 'b'] },
                `The text 'b' in the place of a condition is read as fields named '0', '1' and so on. Write it as { $expr: 'b' }. ` +
                    `It uses the expression { '$or': [ { '$eq': [ { '$type': '$a' }, 'missing' ] }, { '$eq': [ { '$ifNull': [ '$0', null ] }, 'b' ] } ] } now.`,
            ],
        ])('%s', (_name, filter, report) => {
            expect(reportsOf(filter)).toEqual([`2.x does not read this filter as written. ${report}`]);
        });

        it.each<[string, Document, string]>([
            [
                '$not with two conditions',
                { $not: [{ a: 1 }, { b: 1 }] },
                `'$not' takes exactly one condition. A list in '$not' is read as fields named '0', '1' and so on. ` +
                    `Write '$not' without a list, or use '$nor' for more conditions.`,
            ],
            [
                '$in without a list next to another condition',
                { a: 1, b: { $in: 'x' } },
                `Invalid value for '$in' on field 'b': it must be an array. All the tasks stop when MongoDB has to check it for a document. ` +
                    `Write '$in' with a list of values.`,
            ],
            [
                '$nin with a constant next to another condition',
                { a: 1, b: { $nin: { $literal: 'x' } } },
                `Invalid value for '$nin' on field 'b': it must be an array. All the tasks stop when MongoDB has to check it for a document. ` +
                    `Write '$nin' with a list of values.`,
            ],
            [
                'a pattern that starts with a dollar sign',
                { a: /$|x/i },
                `The pattern on field 'a' starts with '$', so it is read as a field path. Write it as { $regex: /$|x/i }.`,
            ],
            [
                'a BSONRegExp',
                { a: new BSONRegExp('^x') },
                `The BSONRegExp on field 'a' is only compared with the field and not used as a pattern. Write it as { $regex: /pattern/ }.`,
            ],
        ])('%s', (_name, filter, reason) => {
            const [report, ...others] = reportsOf(filter);
            expect(report.startsWith(`2.x does not read this filter as written. ${reason} It uses the expression {`)).toBe(true);
            expect(others).toEqual([]);
        });
    });

    it('that name only the misread condition, not the correct ones next to it', () => {
        const [report] = reportsOf({ a: 1, $and: [true, { $not: [{ b: 1 }] }] });
        expect(report).toMatch(/as written\. A list in '\$not' is read as fields named '0', '1' and so on\. Write '\$not' without a list\. It uses the/);
    });

    it.each([false, null, undefined, 0, BigInt(0)])('that %s counts as true in the place of a condition', (value) => {
        const reason = `2.x does not read this filter as written. The value ${value} in the place of a condition counts as true. Write it as { $expr: ${value} }.`;
        for (const filter of [{ $and: [value, { a: 1 }] }, { $or: [value, { a: 1 }] }, { $and: [{ $not: value }, { a: 1 }] }]) {
            expect(reportsOf(filter)).toEqual([expect.stringContaining(reason)]);
        }
    });

    it.each([true, 5, -1, BigInt(1), NaN, '', {}, []])('but not when %p is true in both meanings', (value) => {
        expect(reportsOf({ $and: [value, { a: 1 }] })).toEqual([]);
        expect(reportsOf({ $or: [{ a: 1 }, value] })).toEqual([]);
    });

    it.each<[string, Document]>([
        ['a variable that has the same value everywhere', { at: { $lte: '$$NOW' } }],
        ['a text with two dollar signs in $const', { a: { $eq: { $const: '$$NOW' } } }],
        ['a text without a dollar sign in $const', { a: { $eq: { $const: 'usd' } } }],
        ['a text in $literal', { a: { $in: { $literal: ['$usd'] } } }],
    ])('but not %s', (_name, filter) => {
        expect(reportsOf(filter)).toEqual([]);
    });

    it.each<[string, Document, string]>([
        [
            '$$ROOT',
            { $eq: ['$$ROOT.a', 1] },
            `When a document changes, '$$ROOT' means the change event and not the document, so a change never matches. Use field paths such as '$status'.`,
        ],
        [
            'more variables',
            { $eq: ['$$CURRENT.a', { $getField: 'b' }] },
            `When a document changes, '$$CURRENT' and '$getField' without 'input' mean the change event and not the document, ` +
                `so a change can be missed. Use field paths such as '$status'.`,
        ],
        [
            'a text in $const',
            { a: { $eq: { $const: '$active' } } },
            `When a document changes, 2.x reads the text '$active' in '$const' as another text, so a change can be missed. Use '$literal'.`,
        ],
        [
            'texts inside a $const',
            { a: { $in: { $const: ['$usd', '$$eur', { sign: '$czk' }] } } },
            `When a document changes, 2.x reads the text '$usd' and '$czk' in '$const' as another text, so a change can be missed. Use '$literal'.`,
        ],
    ])('that a change is compared with something else because of %s', (_name, filter, report) => {
        expect(reportsOf(filter)).toEqual([report]);
    });
});

describe('simplifyCondition', () => {
    it.each([
        ['with one long part', `$$ROOT.${'-'.repeat(100_000)}.\n`],
        ['with many parts', `$$CURRENT${'.a'.repeat(50_000)}\n`],
        ['of a field', `$a${'.b-'.repeat(33_000)}.`],
    ])('reads a path of 100,000 characters %s in no time', (_name, path) => {
        const start = performance.now();
        translateTaskFilter({ $eq: [path, 1] }, 'tested');
        translateTaskFilter({ a: path }, 'tested');
        expect(performance.now() - start).toBeLessThan(500);
    });

    const test = { $eq: ['$a', 1] };

    it.each<[string, unknown, unknown]>([
        ['true in $and', { $and: [true, test] }, test],
        ['false in $and', { $and: [false, test] }, false],
        ['true in $or', { $or: [true, test] }, true],
        ['false in $or', { $or: [false, test] }, test],
        ['an empty $and', { $and: [] }, true],
        ['an empty $or', { $or: [] }, false],
        ['a nested $and', { $and: [{ $and: [test, '$b'] }, '$c'] }, { $and: [test, '$b', '$c'] }],
        ['a double $not', { $not: [{ $not: [test] }] }, test],
        ['an object without operators', { $not: { a: 1 } }, false],
        ['$expr', { $expr: test }, test],
    ])('simplifies %s', (_name, expression, simple) => {
        expect(simplifyCondition(expression)).toEqual(simple);
    });

    // '$$ROOT.a' is a missing field of the change event. MongoDB sorts a missing field before every value.
    it.each<[string, unknown, 'never matches' | 'can be missed' | undefined]>([
        ['$eq', { $eq: ['$$ROOT.a', 1] }, 'never matches'],
        ['$ne', { $ne: ['$$ROOT.a', 1] }, undefined],
        ['$lt', { $lt: ['$$ROOT.a', 1] }, undefined],
        ['$lte', { $lte: ['$$ROOT.a', 1] }, undefined],
        ['$gt', { $gt: ['$$ROOT.a', 1] }, 'never matches'],
        ['$gte', { $gte: ['$$ROOT.a', 1] }, 'never matches'],
        ['$lt with the field on the right', { $lt: [1, '$$ROOT.a'] }, 'never matches'],
        ['$gt with the field on the right', { $gt: [1, '$$ROOT.a'] }, undefined],
        ['$eq with a date', { $eq: ['$$ROOT.a', new Date(0)] }, 'never matches'],
        ['$eq with another field', { $eq: ['$$ROOT.a', '$b'] }, 'can be missed'],
        ['$in with a list of constants', { $in: ['$$ROOT.a', [1, { $literal: '$x' }]] }, 'never matches'],
        ['$in with a list that has a field', { $in: ['$$ROOT.a', [1, '$b']] }, 'can be missed'],
        ['$type', { $eq: [{ $type: '$$ROOT.a' }, 'string'] }, 'never matches'],
        ['$type missing', { $eq: [{ $type: '$$ROOT.a' }, 'missing'] }, undefined],
        ['$type of the whole document', { $eq: [{ $type: '$$ROOT' }, 'object'] }, undefined],
        ['$isArray', { $isArray: ['$$ROOT.a'] }, 'never matches'],
        ['$regexMatch', { $regexMatch: { input: '$$ROOT.a', regex: '^x' } }, 'never matches'],
        ['$ifNull', { $ifNull: ['$$ROOT.a', false] }, 'never matches'],
        ['$ifNull with more values', { $ifNull: ['$$ROOT.a', '$b', '$c'] }, 'can be missed'],
        ['a false condition of $cond', { $cond: [{ $eq: ['$$ROOT.a', 1] }, true, false] }, 'never matches'],
        ['a true condition of $cond', { $cond: [{ $ne: ['$$ROOT.a', 1] }, true, false] }, undefined],
        ['an unknown condition of $cond', { $cond: [{ $eq: ['$$ROOT.a', '$b'] }, true, false] }, 'can be missed'],
        ['a $cond with names', { $cond: { if: { $eq: ['$$ROOT.a', 1] }, then: true, else: false } }, 'can be missed'],
        ['$getField of another object', { $eq: [{ $getField: { field: 'a', input: '$b' } }, 1] }, undefined],
    ])('knows the result of %s with a missing field', (_name, expression, effect) => {
        expect(findChangeEventMistake(expression)?.effect).toBe(effect);
    });
});
