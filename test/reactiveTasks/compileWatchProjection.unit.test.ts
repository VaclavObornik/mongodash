import { Int32, Long, ObjectId } from 'mongodb';
import { compileWatchProjection } from '../../src/reactiveTasks/compileWatchProjection';

describe('compileWatchProjection', () => {
    it('returns $$ROOT for a missing projection', () => {
        expect(compileWatchProjection(undefined)).toBe('$$ROOT');
    });

    it('returns $$ROOT for an empty projection object', () => {
        expect(compileWatchProjection({})).toBe('$$ROOT');
    });

    it('converts shorthand inclusion (1/true) to field paths', () => {
        expect(compileWatchProjection({ a: 1, b: true })).toEqual({ a: '$a', b: '$b' });
    });

    it('keeps computed (non-1) values as-is', () => {
        expect(compileWatchProjection({ total: { $add: ['$a', '$b'] }, label: { $literal: 'fixed' } })).toEqual({
            total: { $add: ['$a', '$b'] },
            label: { $literal: 'fixed' },
        });
    });

    it.each<[string, object]>([
        ['a nested expression', { address: { city: '$city', street: { $toLower: '$street' } } }],
        ['a list with a field in it', { pair: ['$a', 'x'] }],
        ['an undefined value next to a field', { a: '$a', b: undefined, c: { d: undefined } }],
        ['an expression in the place of the fields', { $dateToString: { date: '$createdAt', format: '%Y' } }],
        ['only a constant on purpose', { version: { $literal: 2 } }],
        ['a field whose name has a dot in it', { price: { $getField: 'price.net' } }],
    ])('accepts %s and changes nothing in it', (_, projection) => {
        expect(compileWatchProjection(projection)).toStrictEqual(projection);
    });

    it.each<[object, string, string]>([
        [{ address: { city: 1 } }, 'address.city', '1'],
        [{ address: { city: true } }, 'address.city', 'true'],
        [{ address: { city: 0 } }, 'address.city', '0'],
        [{ status: 1, address: { zip: '$zip', city: false } }, 'address.city', 'false'],
        [{ 'address.city': 2 }, 'address.city', '2'],
        [{ status: 1, version: 2 }, 'version', '2'],
        [{ status: new Int32(1) }, 'status', 'new Int32(1)'],
        [{ status: Long.fromNumber(1) }, 'status', 'new Long('],
        [{ status: 'status' }, 'status', "'status'"],
        [{ status: null }, 'status', 'null'],
        [{ status: {} }, 'status', '{}'],
        [{ status: ['a', 1] }, 'status', "[ 'a', 1 ]"],
        [{ status: new ObjectId('0123456789abcdef01234567') }, 'status', 'new ObjectId('],
        [{ status: { $toLower: 'status' } }, 'status', "{ '$toLower': 'status' }"],
        [{ status: 1, total: { $add: [1, 2] } }, 'total', "{ '$add': [ 1, 2 ] }"],
    ])('refuses the constant in %j', (projection, path, value) => {
        const compile = () => compileWatchProjection(projection);
        expect(compile).toThrow(`'${path}' in the watchProjection is the constant ${value}`);
        expect(compile).toThrow(`To watch the field, write { '${path}': 1 }, or '$${path}' in an expression.`);
    });

    it.each([{ a: undefined }, { a: { b: undefined } }, { $toLower: 'status' }])('refuses %p, which watches no field', (projection) => {
        expect(() => compileWatchProjection(projection)).toThrow(/ watches no field\. To watch the whole document, leave it out\./);
    });

    it.each([
        [{ customer: 1, 'customer.email': 1 }, `'customer.email' in the watchProjection is a part of 'customer' there. Keep only one of them.`],
        [{ 'customer.email': 1, customer: '$customer' }, `'customer.email' in the watchProjection is a part of 'customer' there. Keep only one of them.`],
        [{ a: { b: '$a.b' }, 'a.c.d': 1 }, `'a.c.d' in the watchProjection is a part of 'a' there. Put both into one object, or write both with dots.`],
        [{ sum: { $add: ['$a', '$b'] }, 'sum.tax': 1 }, `'sum.tax' in the watchProjection is a part of 'sum' there. Give one of them another name.`],
    ])('refuses %j, because one field is a part of the other', (projection, message) => {
        expect(() => compileWatchProjection(projection)).toThrow(message);
    });

    it.each([
        ['in one object', { a: { b: '$a.b', c: { d: '$a.c.d' } } }],
        ['with dots', { 'a.b': 1, 'a.c.d': 1 }],
    ])('accepts two parts of a field %s', (_, projection) => {
        expect(compileWatchProjection(projection)).toEqual({ a: { b: '$a.b', c: { d: '$a.c.d' } } });
    });

    it.each<[string, object]>([
        ['$$NOW', { 'invoice.isOverdue': { $gt: ['$$NOW', '$dueAt'] } }],
        ['$$CLUSTER_TIME', { at: '$$CLUSTER_TIME' }],
        ['$currentDate', { day: { $dateTrunc: { date: { $currentDate: {} }, unit: 'day' } } }],
        ['$rand', { status: 1, sample: { $rand: {} } }],
        ['$createObjectId', { list: ['$a', { $createObjectId: {} }] }],
        ['$createUUID', { id: { $createUUID: {} } }],
        ['$$USER_ROLES', { roles: '$$USER_ROLES.role' }],
    ])('refuses %s, which changes without the document', (name, projection) => {
        expect(() => compileWatchProjection(projection)).toThrow(`'${name}' cannot be used in the watchProjection of a task. It `);
    });

    it('accepts the same names as a text', () => {
        const projection = { note: { $literal: '$$NOW' }, hint: { $concat: ['$a', { $literal: '$$USER_ROLES' }] } };
        expect(compileWatchProjection(projection)).toEqual(projection);
    });

    it('accepts fields whose names only start in the same way', () => {
        expect(compileWatchProjection({ a: 1, ab: 1, 'ac.d': 1 })).toEqual({ a: '$a', ab: '$ab', ac: { d: '$ac.d' } });
    });

    it('unflattens dotted keys', () => {
        expect(compileWatchProjection({ 'a.b': 1 })).toEqual({ a: { b: '$a.b' } });
    });

    it('merges dotted keys sharing a prefix into one nested object', () => {
        // Second key must reuse the already-created intermediate object.
        expect(compileWatchProjection({ 'a.b': 1, 'a.c': 1, 'a.d.e': true })).toEqual({
            a: { b: '$a.b', c: '$a.c', d: { e: '$a.d.e' } },
        });
    });

    it('throws on exclusion style projection (0 and false)', () => {
        expect(() => compileWatchProjection({ a: 0 })).toThrow(/Exclusion style projection/);
        expect(() => compileWatchProjection({ a: false })).toThrow(/Exclusion style projection/);
    });

    it('rejects prototype-polluting keys without touching Object.prototype', () => {
        const keys = ['__proto__', '__proto__.polluted', 'constructor.prototype.polluted', 'a.__proto__.b', 'a.constructor', 'prototype.polluted'];
        try {
            for (const key of keys) {
                expect(() => compileWatchProjection({ [key]: 1 })).toThrow(/not allowed in watchProjection/);
                expect(() => compileWatchProjection({ [key]: '123' })).toThrow(/not allowed in watchProjection/);
            }
            expect('polluted' in {}).toBe(false);
        } finally {
            delete (Object.prototype as Record<string, unknown>).polluted;
        }
    });

    it('creates own intermediate objects instead of traversing inherited ones', () => {
        try {
            expect(compileWatchProjection({ 'toString.x': 1 })).toEqual({ toString: { x: '$toString.x' } });
            expect('x' in Object.prototype.toString).toBe(false);
        } finally {
            delete (Object.prototype.toString as unknown as Record<string, unknown>).x;
        }
    });

    it('returns the cached result for the same projection object instance', () => {
        const projection = { 'x.y': 1 };
        const first = compileWatchProjection(projection);
        const second = compileWatchProjection(projection);
        expect(second).toBe(first);
    });

    it('caches the $$ROOT result for the same empty object instance', () => {
        const projection = {};
        expect(compileWatchProjection(projection)).toBe('$$ROOT');
        expect(compileWatchProjection(projection)).toBe('$$ROOT');
    });
});
