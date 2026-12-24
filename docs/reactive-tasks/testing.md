# Testing Reactive Tasks

You can test the handler alone, or the whole way from the change of a document to the result of the task.

## Test the handler alone

A handler is a normal function. Export it, and call it with the parts of the context that it uses. You need no database:

```typescript
import type { ReactiveTaskContext } from 'mongodash';
import { syncUser } from '../src/tasks/syncUser';

it('sends the user to the CRM', async () => {
    const user = { _id: 'user-1', name: 'Joe', email: 'joe@example.com' };

    await syncUser({ docId: user._id, getDocument: async () => user } as ReactiveTaskContext<typeof user>);

    expect(crm.saveContact).toHaveBeenCalledWith('user-1', { name: 'Joe', email: 'joe@example.com' });
});
```

This does not test the `filter`, the `watchProjection` and the retries.

## Test the whole flow

This needs a MongoDB replica set. One member is enough.

```typescript
import { getMongoClient, init, startReactiveTasks, stopReactiveTasks } from 'mongodash';
import { configureForTesting } from 'mongodash/testing';
import { registerTasks } from '../src/tasks'; // your code that calls reactiveTask()

beforeAll(async () => {
    // Jest runs test files in parallel, so give every file its own database
    await init({ uri: 'mongodb://localhost:27017/my-app-test-users' });
    configureForTesting(); // short waiting times
    await registerTasks();
    await startReactiveTasks();
});

afterAll(async () => {
    await stopReactiveTasks();
    await getMongoClient().close(); // an open connection keeps Jest running
});
```

A test changes a document, waits until the tasks are done, and looks at the result:

```typescript
import { assertNoReactiveTaskErrors, waitUntilReactiveTasksIdle } from 'mongodash/testing';

it('sends a new user to the CRM', async () => {
    const startTime = new Date();

    await users.insertOne({ name: 'Joe', email: 'joe@example.com', status: 'active' });
    await waitUntilReactiveTasksIdle();

    await assertNoReactiveTaskErrors({ since: startTime });
    expect(crm.saveContact).toHaveBeenCalledTimes(1);
});
```

If your app also has cron tasks, see [Testing: Cron tasks](../testing.md#cron-tasks). With the MongoDB driver 7.6 or newer, Jest needs an [option of Node.js](../testing.md).

> [!WARNING]
> Do not set `Date` to the past and do not freeze it while reactive tasks run. MongoDB plans the tasks with its own clock, so for your app they are not due and never run. `waitUntilReactiveTasksIdle` then ends with a timeout.

## `waitUntilReactiveTasksIdle`

Waits until all reactive tasks are done, also the ones that were started by other tasks. It goes on when all of this is true for `stabilityDurationMs`:

1.  The leader has no changes that it has not planned yet.
2.  No worker of this process runs a task.
3.  No task record is `processing`, or `pending` and due soon. A task that is due only after `timeoutMs`, for example a retry in one hour, does not hold up the test. But a task that has failed is due again after 10 seconds by default, so the wait then ends with a timeout. In a test that expects an error, give the task a policy with short pauses, for example `retryPolicy: { type: 'fixed', interval: '100ms', maxAttempts: 2 }`.

```typescript
await waitUntilReactiveTasksIdle({
    timeoutMs: 30000,         // default: 10000
    stabilityDurationMs: 500, // default: 200
});
```

When the time is over, it throws an error that says what it was waiting for, for example `Unfinished tasks in 'orders_tasks': 2.`

If a test sometimes goes on too early, before the change has reached the leader, use a longer `stabilityDurationMs`.

### Wait only for the tasks of one test

When tests run in parallel on one database, use `whitelist` to wait only for some documents or tasks. Running workers are then not checked, so the tasks of other tests do not hold up this one. But the leader must still have planned all changes.

```typescript
await waitUntilReactiveTasksIdle({
    whitelist: [
        { collection: 'users', filter: { _id: userId } }, // the tasks of one document
        { collection: 'orders', task: 'process-order' },  // one task
    ],
});
```

Each rule is a `WhitelistRule`:

-   Without `filter` and `task`, it means every task of the collection.
-   A `filter` that finds no document selects no task.
-   With several rules for one collection, a task must fit only one of them.

## `assertNoReactiveTaskErrors`

Throws when a handler has failed since a given time. Mongodash catches the errors of handlers, so without this check your test does not see them.

```typescript
await assertNoReactiveTaskErrors({
    since: startTime, // required
    whitelist: [{ collection: 'users', filter: { _id: userId } }], // the same rules as above
    excludeErrors: [
        'Expected Failure',   // the whole message
        /authorization/i,     // a part of the message
    ],
});
```

It knows only the last runs of each task record, 5 by default (`executionHistoryLimit`). It does not see a handler that throws after `markCompleted()`, because this task is completed.

## `configureForTesting`

By default, a task waits 1 second after a change. `configureForTesting` sets this wait and the shortest pauses of the workers and the leader to 10 ms, for all tasks. Call it once, before or after you register the tasks.

```typescript
configureForTesting({
    debounce: 0,            // the wait after a change (ms)
    minPollMs: 50,          // the shortest pause between two looks of a worker for tasks (ms)
    minBatchIntervalMs: 50, // the shortest time that the leader collects changes (ms)
});
```
