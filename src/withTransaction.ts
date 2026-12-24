'use strict';

import { ClientSession, TransactionOptions } from 'mongodb';
import { inspect, types } from 'util';
import { getMongoClient } from './getMongoClient';
import { getCurrentTransaction, isTransactionAborted, watchForAbort } from './mongoCompatibility';
import { onError } from './OnError';
import { toFailure } from './toFailure';

export type PostCommitHook = () => void | Promise<void>;

type RegisteredHook = { hook: PostCommitHook; transaction: unknown };

const postCommitHooks = new WeakMap<ClientSession, RegisteredHook[]>();

/** Runs the hook after the commit. Works only in the callback of `withTransaction()` of mongodash. An error of the hook goes to `onError`. */
export function registerPostCommitHook(session: ClientSession, hook: PostCommitHook): void {
    // After the commit, it would be too late to notice it.
    if (typeof hook !== 'function') {
        throw new TypeError(`registerPostCommitHook(): the hook must be a function, got ${types.isPromise(hook) ? 'a Promise' : inspect(hook)}.`);
    }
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

/**
 * Runs the callback in a transaction and returns its result. The driver can call it more than once, so put e-mails and calls of other
 * services into `registerPostCommitHook()`.
 */
export async function withTransaction<T>(callback: (session: ClientSession) => Promise<T>): Promise<T> {
    // MongoDB allows no other read preference in a transaction, so the one of the client must not get into it.
    const clientSession = getMongoClient().startSession({ defaultTransactionOptions: { readPreference: 'primary' } as unknown as TransactionOptions });

    let endedInTransaction = false;
    const endSession = clientSession.endSession;
    clientSession.endSession = function (this: ClientSession, ...args: Parameters<typeof endSession>) {
        endedInTransaction ||= this.inTransaction();
        return endSession.apply(this, args);
    } as typeof endSession;

    try {
        let returnValue: T;
        let hooks: RegisteredHook[] = [];

        await clientSession.withTransaction(async () => {
            // The driver repeats this after a write conflict, and then only the hooks of the last attempt count.
            hooks = [];
            postCommitHooks.set(clientSession, hooks);
            returnValue = await callback(clientSession);
        });

        // The driver takes the abort by a closed client for a decision of the callback.
        if (endedInTransaction && isTransactionAborted(getCurrentTransaction(clientSession))) {
            throw new Error('The session ended before the transaction was committed, so its changes were not stored. Was the MongoDB client closed?');
        }

        // The callback can abort and then go on with the same session, so the state of the session does not tell.
        const committedHooks = hooks.filter(({ transaction }) => !isTransactionAborted(transaction));
        const results = await Promise.allSettled(committedHooks.map(async ({ hook }) => hook()));
        results.forEach((result) => {
            if (result.status === 'rejected') {
                onError(toFailure(result.reason, 'A post-commit hook'));
            }
        });

        return returnValue!;
    } finally {
        postCommitHooks.delete(clientSession);
        await clientSession.endSession();
    }
}
