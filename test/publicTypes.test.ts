import { Collection, Document, Filter, ObjectId } from 'mongodb';
import { countReactiveTasks, getReactiveTasks, reactiveTask, ReactiveTask, ReactiveTaskQuery, retryReactiveTasks } from '../src';
import { assertNoReactiveTaskErrors, waitUntilReactiveTasksIdle, WhitelistRule } from '../src/testing';

interface Order {
    _id: string;
    isVip: boolean;
}
interface User {
    _id: ObjectId;
    email: string;
}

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

    async genericWrapper<T extends Document>(collection: Collection<T>, filter: Filter<T>, task: ReactiveTask<T>) {
        await reactiveTask<T>({ task: 'f', collection, filter, handler: async () => {} });
        await reactiveTask(task);
    },
};

describe('public types', () => {
    it('are checked by the compiler', () => {
        expect(Object.values(compiled).every((check) => typeof check === 'function')).toBe(true);
    });
});
