import { ClientSession, Collection } from 'mongodb';
import { getNewInstance } from './testHelpers';

describe('withTransaction - post-commit hook contract', () => {
    let instance: ReturnType<typeof getNewInstance>;
    let mongodash: typeof instance.mongodash;
    let collection: Collection;
    let errors: unknown[];
    let hookCalls: string[];

    const hook = (name: string) => () => {
        hookCalls.push(name);
    };

    beforeEach(async () => {
        errors = [];
        hookCalls = [];
        instance = getNewInstance();
        instance.setOnError((error) => errors.push(error));
        await instance.initInstance({ runCronTasks: false });
        mongodash = instance.mongodash;
        collection = await mongodash.getMongoClient().db().createCollection('hookTests');
    });
    afterEach(() => instance.cleanUpInstance());

    it('returns the value, runs the other hooks and reports the error when a hook throws synchronously', async () => {
        const { withTransaction, registerPostCommitHook } = mongodash;
        const syncError = new Error('sync hook failed');
        const asyncError = new Error('async hook failed');

        const result = await withTransaction(async (session: ClientSession) => {
            await collection.insertOne({}, { session });
            registerPostCommitHook(session, hook('first'));
            registerPostCommitHook(session, () => {
                throw syncError;
            });
            registerPostCommitHook(session, async () => {
                throw asyncError;
            });
            registerPostCommitHook(session, hook('last'));
            return 'result';
        });

        expect(result).toBe('result');
        expect(await collection.countDocuments()).toBe(1);
        expect(hookCalls).toEqual(['first', 'last']);
        expect(errors).toEqual([syncError, asyncError]);
    });

    it('does not run the hooks when the callback aborted the transaction and returned', async () => {
        const { withTransaction, registerPostCommitHook } = mongodash;

        const result = await withTransaction(async (session: ClientSession) => {
            await collection.insertOne({}, { session });
            registerPostCommitHook(session, hook('never'));
            await session.abortTransaction();
            return 'aborted';
        });

        expect(result).toBe('aborted');
        expect(await collection.countDocuments()).toBe(0);
        expect(hookCalls).toEqual([]);
        expect(errors).toEqual([]);
    });

    it('runs the hooks when the callback committed the transaction itself', async () => {
        const { withTransaction, registerPostCommitHook } = mongodash;

        await withTransaction(async (session: ClientSession) => {
            await collection.insertOne({}, { session });
            registerPostCommitHook(session, hook('committed'));
            await session.commitTransaction();
        });

        expect(await collection.countDocuments()).toBe(1);
        expect(hookCalls).toEqual(['committed']);
    });

    it('keeps the hooks of a nested transaction separate', async () => {
        const { withTransaction, registerPostCommitHook } = mongodash;

        await withTransaction(async (outer: ClientSession) => {
            await collection.insertOne({ from: 'outer' }, { session: outer });
            registerPostCommitHook(outer, hook('outer'));

            await withTransaction(async (inner: ClientSession) => {
                await collection.insertOne({ from: 'inner' }, { session: inner });
                registerPostCommitHook(inner, hook('inner'));
                registerPostCommitHook(outer, hook('outer, registered inside'));
            });
            expect(hookCalls).toEqual(['inner']);

            await outer.abortTransaction();
        });

        expect(hookCalls).toEqual(['inner']);
        expect(await collection.distinct('from')).toEqual(['inner']);
    });

    it('lets a hook run its own transaction, and reports a hook registered too late', async () => {
        const { withTransaction, registerPostCommitHook } = mongodash;

        const result = await withTransaction(async (session: ClientSession) => {
            await collection.insertOne({}, { session });
            registerPostCommitHook(session, () => registerPostCommitHook(session, hook('too late')));
            registerPostCommitHook(session, () =>
                withTransaction(async (ownSession: ClientSession) => {
                    await collection.insertOne({}, { session: ownSession });
                    registerPostCommitHook(ownSession, hook('own'));
                }),
            );
            return 'result';
        });

        expect(result).toBe('result');
        expect(hookCalls).toEqual(['own']);
        expect(await collection.countDocuments()).toBe(2);
        expect(errors).toEqual([expect.objectContaining({ message: expect.stringContaining('without active transaction') })]);
    });

    it.each([[undefined], [null], [''], [0], [false]])('rejects and rolls back when the callback rejects with %p', async (value) => {
        const { withTransaction, registerPostCommitHook } = mongodash;

        const outcome = await withTransaction(async (session: ClientSession) => {
            await collection.insertOne({}, { session });
            registerPostCommitHook(session, hook('never'));
            return Promise.reject(value);
        }).then(
            () => 'resolved',
            (reason) => ({ reason }),
        );

        expect(outcome).toEqual({ reason: value });
        expect(await collection.countDocuments()).toBe(0);
        expect(hookCalls).toEqual([]);
    });
});
