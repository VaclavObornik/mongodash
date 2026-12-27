---
description: Test a handler alone, a reactive task with a real MongoDB, failed runs and cron tasks, with helpers that wait for the tasks to finish.
---

# Test your tasks

A handler is a normal function, so you can test it without a database. To test that a saved document really starts its task, run the test against MongoDB and wait for the task with the helpers of `mongodash/testing`. They wait for a condition; a fixed pause makes tests slow, and on a busy machine it can still be too short.

## Test a handler alone

Export the handler, and call it with the parts of the context that it uses:

```typescript
import type { ReactiveTaskContext } from 'mongodash';
import { syncUser } from '../src/tasks';

it('sends the user to the CRM', async () => {
    const saveContact = jest.spyOn(crm, 'saveContact').mockResolvedValue(undefined);
    const user = { _id: 'user-1', name: 'Joe', email: 'joe@example.com' };

    await syncUser({ docId: user._id, getDocument: async () => user } as ReactiveTaskContext<typeof user>);

    expect(saveContact).toHaveBeenCalledWith('user-1', { name: 'Joe', email: 'joe@example.com' });
});
```

This says nothing about the `filter`, the `watchProjection` and the retries. A mistake there means that the task does not run at all, or runs too often, so also test the whole flow of an important task.

## Prepare Jest

Tests with MongoDB need two settings if you use Jest.

The MongoDB driver 7.6 or newer loads a Node.js module with a dynamic `import()`. Jest allows that only when Node.js runs with `--experimental-vm-modules`. Without this option the driver cannot connect, and every test ends with a timeout. Start Jest like this:

```bash
node --experimental-vm-modules node_modules/jest/bin/jest.js
```

Jest also stops a test after 5 seconds. The helpers wait for up to 10 seconds and then tell you what is not finished, so raise the limit of Jest with `jest.setTimeout(30_000)` or the setting `testTimeout`. Otherwise you never see that message.

## Test the whole flow

Reactive tasks need a replica set, and one member is enough. The [Quickstart](./getting-started.md) shows how to start one in Docker.

```typescript
import { getCollection, getMongoClient, init, startReactiveTasks, stopReactiveTasks } from 'mongodash';
import { assertNoReactiveTaskErrors, configureForTesting, waitUntilReactiveTasksIdle } from 'mongodash/testing';
import { registerTasks } from '../src/tasks'; // calls reactiveTask()

jest.setTimeout(30_000);

beforeAll(async () => {
    // Jest runs test files in parallel, so each file has its own database
    await init({ uri: 'mongodb://localhost:27017/shop-test-users', runCronTasks: false });
    // Removes the documents, tasks and locks of the last test run
    await getMongoClient().db().dropDatabase();

    configureForTesting();
    await registerTasks();
    await startReactiveTasks();
});

afterEach(() => jest.restoreAllMocks());

afterAll(async () => {
    await stopReactiveTasks();
    await getMongoClient().close();
});

it('sends a new user to the CRM', async () => {
    const saveContact = jest.spyOn(crm, 'saveContact').mockResolvedValue(undefined);
    const since = new Date();

    await getCollection('users').insertOne({ name: 'Joe', email: 'joe@example.com', status: 'active' });
    await waitUntilReactiveTasksIdle();

    await assertNoReactiveTaskErrors({ since });
    expect(saveContact).toHaveBeenCalledTimes(1);
});
```

A task normally starts 1 second after the change. `configureForTesting()` shortens this and other pauses to 10 milliseconds. `waitUntilReactiveTasksIdle()` waits until all tasks are done, including tasks that were started by the work of other tasks. `assertNoReactiveTaskErrors()` throws if a handler has failed; Mongodash catches these errors, so your test would not notice them.

Keep the line that drops the test database. When a test run is killed, the lock of its leader stays for about 30 seconds. The next run then has no leader, plans nothing, and `waitUntilReactiveTasksIdle()` returns before the task has run. A dropped database has no such lock.

Leave the clock alone while reactive tasks run: no fake timers, and no `Date` that is frozen or set to the past. The tasks are planned with the clock of MongoDB, so in such a test they are not due and never run.

An open connection keeps Jest running, which is why `afterAll` closes the client.

## Test a failed run

By default, a failed task tries again after 10 seconds, and `waitUntilReactiveTasksIdle()` gives up while it waits for that. `configureForTesting()` does not change these pauses, because they belong to the retry policy of each task. So let your code take the policy as an argument, and pass short pauses in the test:

```typescript
import { reactiveTask, type RetryPolicy } from 'mongodash';

export async function registerTasks(retryPolicy?: RetryPolicy) {
    await reactiveTask({
        task: 'sync-user-to-crm',
        collection: 'users',
        filter: { status: 'active' },
        watchProjection: { name: 1, email: 1 },
        retryPolicy, // undefined means the default
        handler: syncUser,
    });
}
```

With `registerTasks({ type: 'fixed', interval: '100ms', maxAttempts: 2 })` in `beforeAll`, the test takes less than a second:

```typescript
import { countReactiveTasks, getCollection } from 'mongodash';
import { waitUntilReactiveTasksIdle } from 'mongodash/testing';

it('gives up after two attempts', async () => {
    const saveContact = jest.spyOn(crm, 'saveContact').mockRejectedValue(new Error('CRM is down'));

    const { insertedId } = await getCollection('users').insertOne({ name: 'Jane', email: 'jane@example.com', status: 'active' });
    await waitUntilReactiveTasksIdle();

    expect(saveContact).toHaveBeenCalledTimes(2);
    expect(await countReactiveTasks({ status: 'failed', sourceDocFilter: { _id: insertedId } })).toBe(1);
});
```

## Cron tasks

[`runCronTask()`](./cron-tasks.md#control-the-runs) runs a registered cron task now and waits for its end. It rejects with the error of the task if the task fails.

```typescript
import { getCollection, runCronTask } from 'mongodash';

it('processes the waiting invoices', async () => {
    await getCollection('invoices').insertOne({ status: 'waiting' });

    await runCronTask('invoice-sweep');

    expect(await getCollection('invoices').countDocuments({ status: 'processed' })).toBe(1);
});
```

A cron task that starts on its own in the middle of a test can change its data. Pass `runCronTasks: false` to `init()`, as in the example above. Then the tasks run only when you call `runCronTask()`.

If you cannot change the options of `init()`, call `stopCronTasks()` after `init()` and before you register the first cron task. A call before `init()` has no effect. `startCronTasks()` lets the tasks run on their own again.

`runCronTask()` is refused inside a cron task. To test a task that schedules another one, call each of them from the test.

## Tests that share a database

If several tests run at the same time on one database, let each of them wait only for its own tasks. The option `whitelist` takes a list of rules, and a task counts if one of them fits:

```typescript
import { waitUntilReactiveTasksIdle } from 'mongodash/testing';

await waitUntilReactiveTasksIdle({
    whitelist: [
        { collection: 'users', filter: { _id: userId } }, // the tasks of one document
        { collection: 'orders', task: 'send-invoice' }, // one task for all orders
    ],
});
```

A rule with only a `collection` means all tasks of that collection. The `filter` is a query for the documents as they are now, so a deleted document selects no task. A rule that finds nothing is not an error. Check the spelling, because with a mistyped `collection` or `task` the helper waits for nothing.

With a `whitelist`, the workers may be busy with tasks of other tests, but the leader must still have planned all changes. `assertNoReactiveTaskErrors()` accepts the same rules.

## Options of the helpers

All helpers come from `mongodash/testing`. The root package `mongodash` has not exported them since 3.0. They know only the tasks that are registered in the process of the test, and only the leader and the workers of this process. If your tasks run in another process, wait for their result with `waitUntil()`.

### waitUntil

Calls a function until it returns `true`. An error in the function means "not yet", and the last one is part of the timeout error.

```typescript
import { waitUntil } from 'mongodash/testing';

await waitUntil(async () => (await getBalance(userId)) === 100, { timeoutMs: 5000 });
```

| Option (milliseconds) | Default | Meaning |
| :--- | :--- | :--- |
| `timeoutMs` | `10000` | How long to wait before it throws. |
| `pollIntervalMs` | `50` | The pause between two checks. |
| `stabilityDurationMs` | `0` | How long the condition must stay true. |

If the whole process stands still between two checks for more than a second, for example at a breakpoint, this time does not count.

### waitUntilReactiveTasksIdle

Takes a `whitelist` and the options of `waitUntil()`, with 200 milliseconds as the default for `stabilityDurationMs`. It resolves when all of this has been true for that time:

- the leader has planned all changes,
- no worker is busy,
- no task is running, or due before the time limit of the helper is over.

So a task that is due in an hour does not hold up a test. After the timeout, the error says what was missing, for example `Unfinished tasks in 'orders_tasks': 2.` If a test sometimes continues before the change has reached the leader, raise `stabilityDurationMs`.

### assertNoReactiveTaskErrors

Throws an error that lists every failed run since a given time.

| Option | Default | Meaning |
| :--- | :--- | :--- |
| `since` | required | A `Date`. Take the time at the start of the test. |
| `whitelist` | all tasks | Checks only the tasks that [these rules](#tests-that-share-a-database) select. |
| `excludeErrors` | `[]` | Errors to ignore: a string is the whole message, a regular expression a part of it. |

It reads the last runs of each task record, 5 by default (`executionHistoryLimit`). An error that a handler throws after `markCompleted()` is not among them, because the task is completed by then.

### configureForTesting

Shortens the pauses of all reactive tasks. Call it once, before or after you register the tasks.

| Option (milliseconds) | Default | Replaces |
| :--- | :--- | :--- |
| `debounce` | `10` | The wait after a change, normally 1 second. It also replaces the `debounce` of your tasks. |
| `minPollMs` | `10` | The shortest pause between two checks of a worker for tasks, normally 200. |
| `minBatchIntervalMs` | `10` | The shortest time for which the leader collects changes, normally 50. |
