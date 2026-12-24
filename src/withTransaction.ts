'use strict';

// import { ClientSession, TransactionOptions } from 'mongodb'; // TransactionOptions is unused?
// If TransactionOptions is unused, I should remove it.
import { ClientSession } from 'mongodb';
import { getMongoClient } from './getMongoClient';
import { getCurrentTransaction, isTransactionAborted, watchForAbort } from './mongoCompatibility';
import { onError } from './OnError';

export type PostCommitHook = () => void | Promise<void>;

type RegisteredHook = { hook: PostCommitHook; transaction: unknown };

const postCommitHooks = new WeakMap<ClientSession, RegisteredHook[]>();

export function registerPostCommitHook(session: ClientSession, hook: PostCommitHook): void {
    if (!session.inTransaction()) {
        throw new Error('It is not possible to register a post commit hook without active transaction.');
    }

    const hooks = postCommitHooks.get(session);

    if (!hooks) {
        throw new Error("Post-commit hooks can be registered only for sessions created by mongodash's withTransaction function.");
    }

    const transaction = getCurrentTransaction(session);
    watchForAbort(transaction);
    hooks.push({ hook, transaction });
}

/** The callback can abort and then go on with the same session, so its state at the end does not tell. */
function dropHooksOnAbort(session: ClientSession): void {
    const abortTransaction = session.abortTransaction;

    session.abortTransaction = function (...args: Parameters<typeof abortTransaction>) {
        if (session.inTransaction()) {
            const aborted = getCurrentTransaction(session);
            const hooks = postCommitHooks.get(session) ?? [];
            postCommitHooks.set(
                session,
                hooks.filter(({ transaction }) => transaction !== aborted),
            );
        }
        return abortTransaction.apply(session, args);
    } as typeof abortTransaction;
}

export async function withTransaction<T>(callback: (session: ClientSession) => Promise<T>): Promise<T> {
    const clientSession = getMongoClient().startSession();

    postCommitHooks.set(clientSession, []);
    dropHooksOnAbort(clientSession);

    try {
        let returnValue: T;

        await clientSession.withTransaction(async () => {
            // Reset the hook list at the start of EVERY attempt. The driver
            // re-invokes this callback on a TransientTransactionError (write
            // conflict, step-down); without the reset each retry re-appends
            // the same hooks and they fire once per attempt after commit.
            postCommitHooks.set(clientSession, []);
            returnValue = await callback(clientSession);
        });

        // An abort that did not go through the method of this session is visible only here.
        const hooks = postCommitHooks.get(clientSession)!.filter(({ transaction }) => !isTransactionAborted(transaction));

        if (hooks.length > 0) {
            const results = await Promise.allSettled(hooks.map(async ({ hook }) => hook()));
            results.forEach((result) => {
                if (result.status === 'rejected') {
                    onError(result.reason);
                }
            });
        }

        return returnValue!;
    } finally {
        postCommitHooks.delete(clientSession);
        await clientSession.endSession();
    }
}
