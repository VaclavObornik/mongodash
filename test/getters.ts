import * as assert from 'assert';
import { noop } from 'lodash';
import { MongoClient } from 'mongodb';
import { getNewInstance } from './testHelpers';
const { cleanTestingDatabases, getConnectionString } = require('../tools/testingDatabase');

describe('getters', () => {
    describe('getCollection', function () {
        // each test has its new instance of mongodash
        let instance: ReturnType<typeof getNewInstance>;
        beforeEach(async () => {
            instance = getNewInstance();
            await instance.initInstance();
        });
        afterEach(() => instance.cleanUpInstance());

        it('should return an mongodb Collection instance', async () => {
            const collection = instance.mongodash.getCollection('someName');
            assert(collection.constructor.name === 'Collection');
            assert(collection.collectionName === 'someName');
        });

        it('should fall back to default when collectionFactory returns null', async () => {
            // Initialize a fresh instance with a collectionFactory that returns null
            const freshInstance = getNewInstance();
            await freshInstance.initInstance({
                collectionFactory: (_name: string) => null,
            } as any);

            try {
                const collection = freshInstance.mongodash.getCollection('testCollection');
                assert(collection.constructor.name === 'Collection');
                assert(collection.collectionName === 'testCollection');
            } finally {
                await freshInstance.cleanUpInstance();
            }
        });
    });

    describe('getMongoClient', function () {
        it('should return an MongoClient instance if initialized with uri', async () => {
            const instance = getNewInstance();
            try {
                await instance.mongodash.init({ uri: getConnectionString() });
                const client = instance.mongodash.getMongoClient();
                assert.strictEqual(client.constructor.name, 'MongoClient');
            } finally {
                await instance.cleanUpInstance();
            }
        });

        it('should return the MongoClient instance if initialized mongoClient', async () => {
            const instance2 = getNewInstance();
            try {
                const mongoClient = new MongoClient(getConnectionString());
                await instance2.mongodash.init({ mongoClient: mongoClient });
                const client = instance2.mongodash.getMongoClient();
                assert.strictEqual(client, mongoClient);
            } finally {
                await instance2.cleanUpInstance();
            }
        });

        it('should not be possible to init with wrong argument combination', async () => {
            const instance1 = getNewInstance();
            await assert.rejects(
                () => instance1.mongodash.init({ mongoClient: new MongoClient(getConnectionString()), uri: 'aaa' }),
                /init\(\): give either 'uri' or 'mongoClient', not both\./,
            );

            const instance2 = getNewInstance();
            await assert.rejects(
                () => instance2.mongodash.init({ mongoClient: new MongoClient(getConnectionString()), clientOptions: {} }),
                /init\(\): 'clientOptions' cannot change a ready 'mongoClient'\./,
            );

            const instance3 = getNewInstance();
            await assert.rejects(
                // @ts-ignore
                () => instance3.mongodash.init({ clientOptions: {} }),
                /init\(\): 'uri' or 'mongoClient' is required\./,
            );
        });

        it('should not be possible to call before init', async () => {
            const instance1 = getNewInstance();
            assert.throws(() => instance1.mongodash.getMongoClient(), /The mongodash.init\(\) has to be called first./);
        });
    });

    it('init() keeps the state of the library in the Collection given as globalsCollection', async () => {
        await cleanTestingDatabases();
        const mongoClient = await new MongoClient(getConnectionString()).connect();
        const globalsCollection = mongoClient.db().collection('custom_globals');
        const instance = getNewInstance();
        try {
            await instance.mongodash.init({ mongoClient, globalsCollection, onInfo: noop });
            await instance.mongodash.reactiveTask({ task: 'task', collection: 'orders', handler: async () => undefined });
            await instance.mongodash.startReactiveTasks();

            assert.ok(await globalsCollection.findOne({}), 'nothing is in the given collection');
            assert.strictEqual(await mongoClient.db().collection('_mongodash_globals').findOne({}), null);
        } finally {
            await instance.cleanUpInstance();
        }
    });
});
