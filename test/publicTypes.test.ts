import { Collection, Document, Filter, ObjectId } from 'mongodb';
import {
    AnyIdDocumentFilter,
    CleanupDeleteWhen,
    CleanupPolicy,
    CollectionFactory,
    countReactiveTasks,
    CronTaskCaller,
    CronTaskFilter,
    DocumentFilter,
    EvolutionConfig,
    getReactiveTasks,
    IntervalFunction,
    LockCallback,
    LockKey,
    OnInfo,
    reactiveTask,
    ReactiveTask,
    ReactiveTaskCaller,
    ReactiveTaskContext,
    ReactiveTaskFilter,
    ReactiveTaskQuery,
    ReactiveTaskScheduler,
    ReactiveTaskSchedulerOptions,
    RetryPolicy,
    retryReactiveTasks,
    ScalarInterval,
    ServeDashboardOptions,
    StaticInterval,
    UntypedDocumentFilter,
} from '../src';
import * as testing from '../src/testing';
import { assertNoReactiveTaskErrors, waitUntilReactiveTasksIdle, WhitelistRule } from '../src/testing';

/** A consumer that emits declarations needs a name for every type that a public signature uses. */
export type ImportableTypes = [
    AnyIdDocumentFilter<Order>,
    CleanupDeleteWhen,
    CleanupPolicy,
    CollectionFactory,
    CronTaskCaller,
    CronTaskFilter,
    DocumentFilter<Order>,
    EvolutionConfig,
    IntervalFunction,
    LockCallback<void>,
    LockKey,
    OnInfo,
    ReactiveTaskCaller,
    ReactiveTaskContext<Order>,
    ReactiveTaskFilter,
    ReactiveTaskScheduler,
    ReactiveTaskSchedulerOptions,
    RetryPolicy,
    ScalarInterval,
    ServeDashboardOptions,
    StaticInterval,
    UntypedDocumentFilter,
];
/** The same for a consumer that uses only `mongodash/testing`. */
export type ImportableTestingTypes = [
    testing.AnyIdDocumentFilter<Order>,
    testing.DocumentFilter<Order>,
    testing.ReactiveTaskScheduler,
    testing.UntypedDocumentFilter,
];

interface Order {
    _id: string;
    isVip: boolean;
}
interface User {
    _id: ObjectId;
    email: string;
}
interface LooseOrder extends Document {
    total: number;
}
type OrderWithAnyId = { _id: any; total: number };
type OrderWithUnknownId = { _id: unknown; total: number };

// `npm run test:ts` checks these functions. They are never called.
const compiled = {
    async queriesOfUnknownDocuments(objectId: ObjectId, ids: string[]) {
        await getReactiveTasks({ task: 'sync-order', sourceDocFilter: { _id: 'order-123' } });
        await getReactiveTasks({ sourceDocFilter: { _id: { $in: ids } } });
        await countReactiveTasks({ sourceDocFilter: { _id: 5 } });
        await retryReactiveTasks({ sourceDocFilter: { _id: objectId } });
        await retryReactiveTasks({ sourceDocFilter: { $or: [{ region: 'EU' }, { _id: 'order-123' }] } });

        const query: ReactiveTaskQuery = { sourceDocFilter: { _id: 'order-123' } };
        const readBack: Filter<Document> | undefined = query.sourceDocFilter;
        await retryReactiveTasks({ sourceDocFilter: readBack });

        // @ts-expect-error a list of conditions is needed
        await retryReactiveTasks({ sourceDocFilter: { $or: 5 } });
        // @ts-expect-error an unknown status
        await retryReactiveTasks({ status: 'waiting' });
    },

    async queriesOfKnownDocuments(objectId: ObjectId, filter: Filter<Order>) {
        const orders: ReactiveTaskQuery<Order> = { sourceDocFilter: { _id: 'order-123', isVip: true } };
        await getReactiveTasks(orders);
        await countReactiveTasks(orders);
        await retryReactiveTasks(orders);
        await retryReactiveTasks({ sourceDocFilter: filter });

        const users: ReactiveTaskQuery<User> = { sourceDocFilter: { _id: objectId } };
        await retryReactiveTasks(users);

        // @ts-expect-error the id of an order is a string
        const wrongId: ReactiveTaskQuery<Order> = { sourceDocFilter: { _id: 5 } };
        // @ts-expect-error the id of a user is an ObjectId
        const wrongUserId: ReactiveTaskQuery<User> = { sourceDocFilter: { _id: 'user-1' } };
        return [wrongId, wrongUserId];
    },

    async whitelists(userId: string, objectId: ObjectId, filter: Filter<Order>) {
        const whitelist: WhitelistRule[] = [
            { collection: 'users', filter: { _id: userId } },
            { collection: 'users', filter: { _id: objectId } },
            { collection: 'counters', filter: { _id: 5 } },
            { collection: 'orders', filter },
        ];
        await waitUntilReactiveTasksIdle({ whitelist });
        await assertNoReactiveTaskErrors({ since: new Date(), whitelist });
        return whitelist[0].filter satisfies Filter<Document> | undefined;
    },

    async tasks(orders: Collection<Order>) {
        const handler = async () => {};
        await reactiveTask({ task: 'a', collection: 'orders', filter: { _id: 'order-123' }, handler });
        await reactiveTask({ task: 'b', collection: 'orders', filter: { $eq: ['$status', 'paid'] }, handler });
        await reactiveTask<Order>({ task: 'c', collection: 'orders', filter: { _id: 'order-123' }, handler });
        await reactiveTask({
            task: 'd',
            collection: orders,
            filter: { isVip: true },
            handler: async ({ docId, getDocument }) => {
                docId satisfies string;
                (await getDocument()) satisfies Order;
            },
        });

        // @ts-expect-error the id of an order is a string
        await reactiveTask<Order>({ task: 'e', collection: 'orders', filter: { _id: 5 }, handler });
    },

    async documentsWithoutAKnownId(anyId: Collection<OrderWithAnyId>, loose: Collection<LooseOrder>) {
        const handler = async () => {};
        await reactiveTask({ task: 'g', collection: anyId, filter: { _id: 'order-123', total: { $gt: 5 } }, handler });
        await reactiveTask({ task: 'h', collection: loose, filter: { _id: 'order-123', total: 5, note: 'x' }, handler });
        const unknownId: ReactiveTaskQuery<OrderWithUnknownId> = { sourceDocFilter: { $or: [{ _id: 5 }, { total: 5 }] } };
        const untyped: UntypedDocumentFilter | AnyIdDocumentFilter<LooseOrder> = { _id: 5 };

        // @ts-expect-error the total is a number
        await reactiveTask({ task: 'i', collection: anyId, filter: { total: 'x' }, handler });
        // @ts-expect-error the total is a number
        await reactiveTask({ task: 'j', collection: loose, filter: { _id: 5, total: { $gt: 'x' } }, handler });
        // @ts-expect-error the total is a number
        const wrongTotal: ReactiveTaskQuery<OrderWithUnknownId> = { sourceDocFilter: { total: 'x' } };
        return [unknownId, untyped, wrongTotal];
    },

    async genericWrapper<T extends Document>(collection: Collection<T>, filter: Filter<T>, task: ReactiveTask<T>) {
        await reactiveTask<T>({ task: 'f', collection, filter, handler: async () => {} });
        await reactiveTask(task);
        return { filter: task.filter satisfies Filter<T> | undefined };
    },
};

describe('public types', () => {
    it('are checked by the compiler', () => {
        expect(Object.values(compiled).every((check) => typeof check === 'function')).toBe(true);
    });
});
