import { ClientSession, Collection } from 'mongodb';
import { createGate, getNewInstance } from './testHelpers';

describe('withTransaction - post-commit hook contract', () => {
    let instance: ReturnType<typeof getNewInstance>;
    let mongodash: typeof instance.mongodash;
    let collection: Collection;
    let errors: unknown[];
    let hookCalls: string[];

    const hook = (name: string) => () => {
        hookCalls.push(name);
    };
    /** The commit fails, and the driver repeats the callback. */
    const rollBack = async (session: ClientSession) => {
        await mongodash
            .getMongoClient()
            .db('admin')
            .command({ killSessions: [session.id] });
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

    it('changes nothing when a hook is not a function', async () => {
        const { withTransaction, registerPostCommitHook } = mongodash;
        const sendMail = async () => undefined;

        const saving = withTransaction(async (session) => {
            await collection.insertOne({}, { session });
            registerPostCommitHook(session, sendMail() as any);
        });

        await expect(saving).rejects.toThrow('registerPostCommitHook(): the hook must be a function, got Promise { undefined }.');
        expect(await collection.countDocuments()).toBe(0);
        expect(errors).toEqual([]);
    });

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

    it.each([[undefined], [null], [''], [0], [false]])('reports an error when a hook rejects with %p', async (value) => {
        const { withTransaction, registerPostCommitHook } = mongodash;

        await withTransaction(async (session: ClientSession) => {
            await collection.insertOne({}, { session });
            registerPostCommitHook(session, () => Promise.reject(value));
            registerPostCommitHook(session, hook('last'));
        });

        expect(await collection.countDocuments()).toBe(1);
        expect(hookCalls).toEqual(['last']);
        expect(errors).toEqual([new Error('A post-commit hook rejected without an error.')]);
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

    describe('when the callback ends a transaction and goes on with the session', () => {
        type Step = 'abort' | 'commit' | 'start' | 'read' | 'abortAgain' | 'abortByPrototype' | string;

        /** Every other step inserts a document and registers a hook with the name of the step. */
        async function run(steps: Step[]) {
            const { withTransaction, registerPostCommitHook } = mongodash;
            const actions: Record<string, (session: ClientSession) => unknown> = {
                abort: (session) => session.abortTransaction(),
                commit: (session) => session.commitTransaction(),
                start: (session) => session.startTransaction(),
                read: (session) => collection.findOne({}, { session }),
                abortAgain: async (session) => session.abortTransaction().catch(() => {}),
                abortByPrototype: (session) => Object.getPrototypeOf(session).abortTransaction.call(session),
            };
            await withTransaction(async (session: ClientSession) => {
                for (const step of steps) {
                    if (actions[step]) {
                        await actions[step](session);
                    } else {
                        await collection.insertOne({ step }, { session });
                        registerPostCommitHook(session, hook(step));
                    }
                }
            });
            return (await collection.distinct('step')).sort();
        }

        it.each([
            [['first', 'abort', 'start', 'second'], ['second']],
            [
                ['first', 'commit', 'start', 'second'],
                ['first', 'second'],
            ],
            [['first', 'commit', 'start', 'second', 'abort'], ['first']],
            [['first', 'abort', 'read'], []],
            [['first', 'abortByPrototype'], []],
            [['first', 'abortByPrototype', 'start', 'second'], ['second']],
            [['first', 'abortByPrototype', 'read'], []],
            [['first', 'abortByPrototype', 'read', 'start', 'second'], ['second']],
            [['first', 'commit', 'read'], ['first']],
            [['first', 'commit', 'abortAgain'], ['first']],
        ])('%j runs only the hooks of the committed parts', async (steps, committed) => {
            expect(await run(steps)).toEqual(committed);
            expect(hookCalls).toEqual(committed);
            expect(errors).toEqual([]);
        });
    });

    it('runs only the hooks of the last attempt when the driver repeats the callback after a failed commit', async () => {
        const { withTransaction, registerPostCommitHook } = mongodash;
        let attempts = 0;

        await withTransaction(async (session: ClientSession) => {
            attempts++;
            await collection.insertOne({ attempt: attempts }, { session });
            registerPostCommitHook(session, hook(`attempt ${attempts}`));
            if (attempts === 1) await rollBack(session);
        });

        expect(attempts).toBe(2);
        expect(await collection.distinct('attempt')).toEqual([2]);
        expect(hookCalls).toEqual(['attempt 2']);
    });

    it('runs the hook of a job in a shared queue, also when the job starts in the context of a rolled back attempt', async () => {
        const { withTransaction, registerPostCommitHook } = mongodash;
        const jobs: (() => Promise<unknown>)[] = [];
        // Like `p-limit`: the end of one job starts the next one.
        const runJobs = async () => {
            for (let job = jobs.shift(); job; job = jobs.shift()) await job();
        };
        const firstJob = createGate();
        let attempts = 0;

        await withTransaction(async (session: ClientSession) => {
            attempts++;
            await collection.insertOne({ attempt: attempts }, { session });
            if (attempts === 1) {
                jobs.push(firstJob.pass);
                void runJobs();
                return rollBack(session);
            }
            await new Promise<void>((resolve) => {
                jobs.push(async () => {
                    registerPostCommitHook(session, hook(`attempt ${attempts}`));
                    resolve();
                });
                firstJob.open();
            });
        });

        expect(attempts).toBe(2);
        expect(hookCalls).toEqual(['attempt 2']);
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
