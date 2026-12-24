import { MongoClient, MongoClientOptions } from 'mongodb';
import { getNewInstance, Instance } from './testHelpers';
const { getConnectionString } = require('../tools/testingDatabase');

describe('init - write concern of the client', () => {
    const uri = getConnectionString();
    const uriWithoutReplies = new URL(uri);
    uriWithoutReplies.searchParams.set('w', '0');
    let instance: Instance;

    beforeEach(() => {
        instance = getNewInstance();
    });
    afterEach(() => instance.cleanUpInstance());

    it.each([
        ['the uri', { uri: uriWithoutReplies.href }],
        ['clientOptions', { uri, clientOptions: { w: 0 } }],
        ['clientOptions.writeConcern', { uri, clientOptions: { writeConcern: { w: 0 } } }],
        ['a ready client', { mongoClient: new MongoClient(uri, { writeConcern: { w: 0 } }) }],
    ])('refuses w: 0 in %s, and init can be called again', async (_name, options) => {
        await expect(instance.mongodash.init(options)).rejects.toThrow("write concern 'w: 0' is not supported");
        expect(() => instance.mongodash.getMongoClient()).toThrow('init() has to be called first');

        await instance.initInstance();

        await expect(instance.mongodash.withLock('key', async () => 'done')).resolves.toBe('done');
    });

    it.each<[MongoClientOptions]>([[{ w: 1 }], [{ w: 'majority' }], [{ writeConcern: { journal: true } }]])('accepts %j', async (clientOptions) => {
        await instance.initInstance({ clientOptions });

        await expect(instance.mongodash.withLock('key', async () => 'done')).resolves.toBe('done');
    });
});
