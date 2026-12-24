import {
    Binary,
    BSONRegExp,
    Code,
    Collection,
    DBRef,
    Decimal128,
    Document,
    Double,
    Int32,
    Long,
    MaxKey,
    MinKey,
    MongoClient,
    ObjectId,
    Timestamp,
} from 'mongodb';
import { isDeepStrictEqual } from 'util';
import { loadLeaderState } from '../../src/reactiveTasks/leaderState';
import { CONFIG_READ_OPTIONS, createTriggerSignature, readStoredFilter, toStoredConfig } from '../../src/reactiveTasks/triggerSignature';

const { getConnectionString } = require('../../tools/testingDatabase');

const sign = (value: unknown) => createTriggerSignature({ watchProjection: { value } });
const signFilter = (value: unknown) => createTriggerSignature({ filter: { value } });

describe('Signature of a trigger config', () => {
    class Money {
        constructor(private amount: number) {}
        toBSON() {
            return { cents: this.amount * 100 };
        }
    }

    const VALUES: [string, unknown][] = [
        ['a string', 'a "quoted" $text'],
        ['numbers', [0, -0, 1, -1.5, 1e21, 2 ** 53, NaN, Infinity]],
        ['number wrappers', [new Int32(5), new Double(5), new Double(1.5), Long.fromNumber(5), Long.fromString('9223372036854775807')]],
        ['a decimal', Decimal128.fromString('1.50')],
        ['booleans and null', [true, false, null]],
        ['undefined', { a: undefined, b: [undefined], c: 1 }],
        ['dates', [new Date(0), new Date('1969-01-01T00:00:00.001Z'), new Date(NaN)]],
        ['regular expressions', [/a/, /a/i, /a/g, /a\/b\n/gim, new RegExp('a', 's'), /a/u, /a/y, new RegExp('')]],
        ['an ObjectId', new ObjectId('65a000000000000000000001')],
        ['patterns of BSON', [new BSONRegExp('a/b', 'ilmsux'), new BSONRegExp('^a', 'x')]],
        ['bytes', [Buffer.from('ab'), new Uint8Array([1, 2]), new Binary(Buffer.from('ab')), new Binary(Buffer.from('ab'), 128)]],
        ['a UUID', new Binary(Buffer.from('0123456789abcdef'), Binary.SUBTYPE_UUID)],
        ['a timestamp', new Timestamp({ t: 5, i: 7 })],
        ['key bounds', [new MinKey(), new MaxKey()]],
        ['code', new Code('return 1')],
        ['a function', { $function: { body: (a: number) => a + 1, args: ['$a'], lang: 'js' } }],
        ['a reference', new DBRef('users', new ObjectId('65a000000000000000000001'))],
        ['a reference written as an object', { $ref: 'users', $id: new ObjectId('65a000000000000000000001'), $db: 'other', note: 1 }],
        ['an object that converts itself', new Money(5)],
        ['nested objects', { b: { d: [{ y: 1, x: 2 }], c: 1 }, a: 'x' }],
    ];

    describe('stored and read back', () => {
        let client: MongoClient;
        let collection: Collection;

        beforeAll(async () => {
            client = await new MongoClient(getConnectionString()).connect();
            collection = client.db().collection('trigger_configs');
        });
        afterAll(async () => {
            await collection.drop();
            await client.close();
        });

        it.each([{}, { ignoreUndefined: true }, { serializeFunctions: true }, { promoteValues: false }, { promoteBuffers: true }, { bsonRegExp: true }])(
            'is the same with the options %j of the client',
            async (options) => {
                const differing: string[] = [];
                for (const [name, value] of VALUES) {
                    const config = toStoredConfig({ filter: { value }, watchProjection: { value } });
                    const { insertedId } = await collection.insertOne({ config }, options);
                    const stored = await collection.findOne({ _id: insertedId }, options);
                    if (!isDeepStrictEqual(stored!.config, config)) differing.push(name);
                    readStoredFilter(stored!.config);
                }
                expect(differing).toEqual([]);
            },
        );

        it('selects the same documents', async () => {
            const filter = { $or: [{ s: { $regex: '^A', $options: 'i', $ne: 'abd' } }, { s: /b.d/g }, { s: new BSONRegExp('(?i)^x') }] };
            await collection.insertMany(['abc', 'abd', 'b\nd', 'Xy', 'z'].map((s) => ({ s })));

            const found = await collection.find(readStoredFilter(toStoredConfig({ filter })), { projection: { _id: 0 } }).toArray();

            expect(found).toEqual([{ s: 'abc' }, { s: 'b\nd' }, { s: 'Xy' }]);
        });
    });

    it('is the same as in 2.12 for a task without a filter', () => {
        // The compiler and the coverage tool change the text of a function.
        const values = VALUES.filter(([name]) => name !== 'a function').map(([, value]) => value);
        expect(createTriggerSignature({ watchProjection: { values } })).toBe('8a05eceddb3b1aba');
        expect(createTriggerSignature({ filter: {}, watchProjection: { values } })).toBe('8a05eceddb3b1aba');
    });

    it('depends on the order of keys in a filter, because MongoDB compares objects with it', () => {
        expect(signFilter({ b: 1, c: 2 })).not.toBe(signFilter({ c: 2, b: 1 }));
    });

    it('is the same without a filter and with an empty one', () => {
        expect(createTriggerSignature({})).toBe(createTriggerSignature({ filter: {}, watchProjection: {} }));
    });

    it('depends on the order of keys inside an expression of the watchProjection, which can build the watched value', () => {
        const project = (fields: Document) => ({ watchProjection: { total: 1, items: { $map: { input: '$items', in: fields } } } });

        expect(createTriggerSignature(project({ a: '$$this.a', b: '$$this.b' }))).not.toBe(createTriggerSignature(project({ b: '$$this.b', a: '$$this.a' })));
        const list = (fields: Document) => createTriggerSignature({ watchProjection: { pairs: [fields] } });
        expect(list({ a: '$a', b: '$b' })).not.toBe(list({ b: '$b', a: '$a' }));
        expect(list({ $literal: { $ref: 'a', b: 1 } })).not.toBe(list({ $literal: { b: 1, $ref: 'a' } }));
        const { total, items } = project({ a: '$$this.a' }).watchProjection;
        expect(createTriggerSignature({ watchProjection: { items, total } })).toBe(createTriggerSignature(project({ a: '$$this.a' })));
    });

    it.each<[string, unknown, unknown]>([
        ['text and number', '1', 1],
        ['order in an array', [1, 2], [2, 1]],
        ['null and a missing key', { a: 1, b: null }, { a: 1 }],
        ['dates', new Date(1), new Date(2)],
        ['patterns', /a/, /b/],
        ['flags', /a/, /a/i],
        ['options of a BSON pattern', new BSONRegExp('a', 'x'), new BSONRegExp('a', '')],
        ['ObjectIds', new ObjectId('65a000000000000000000001'), new ObjectId('65a000000000000000000002')],
        ['bytes', Buffer.from('a'), Buffer.from('b')],
        ['functions', () => 1, () => 2],
    ])('differs for different values: %s', (_, first, second) => {
        expect(sign(first)).not.toBe(sign(second));
        expect(signFilter(first)).not.toBe(signFilter(second));
    });

    it('differs when only the watchProjection differs', () => {
        expect(createTriggerSignature({ watchProjection: { a: 1 } })).not.toBe(createTriggerSignature({ watchProjection: { b: 1 } }));
        expect(createTriggerSignature({ watchProjection: { a: 1 } })).not.toBe(createTriggerSignature({ filter: { a: 1 } }));
    });

    it.each<[string, Document, string]>([
        ['3.x', { filter: 'abc', watchProjection: {}, signature: 'abc' }, 'abc'],
        ['2.x without a filter', { filter: {}, watchProjection: { a: 1 } }, createTriggerSignature({ watchProjection: { a: 1 } })],
        ['2.x with a filter', { filter: { $eq: ['$a', 1] }, watchProjection: {} }, '2.x'],
    ])('of a leader of %s is read from the primary, because a secondary could still know the previous one', async (_, triggerConfig, signature) => {
        const findOne = jest.fn().mockResolvedValue({ tasks: { task: { triggerConfig } } });

        expect(await loadLeaderState({ findOne } as any, 'task')).toEqual({ signature, handlerVersion: 1 });
        expect(findOne).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ readPreference: 'primary', ...CONFIG_READ_OPTIONS }));
    });
});
