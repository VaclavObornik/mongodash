# Testing

Reactive tasks and cron tasks work in the background, so a test must wait for them. A fixed `setTimeout` makes tests slow, and on a busy machine it can still be too short. The helpers on this page wait for a condition.

::: tip Jest and MongoDB driver 7.6+
Driver 7.6.0 and newer load a Node.js module with a dynamic `import()`. Jest
only allows that when Node.js runs with `--experimental-vm-modules`. Without
it, the driver cannot connect and every test times out. Start Jest like this:

```bash
node --experimental-vm-modules node_modules/jest/bin/jest.js
```
:::

## Generic

### `waitUntil`

Calls a function again and again until it returns `true`. An error of the function means "not yet". A pause of more than a second, for example at a breakpoint, does not count as waiting.

```typescript
import { waitUntil } from 'mongodash/testing';

await waitUntil(
    async () => (await getBalance(userId)) === 100,
    { timeoutMs: 5000, pollIntervalMs: 50, stabilityDurationMs: 100 },
);
```

| Option (ms) | Default | Description |
| :--- | :--- | :--- |
| `timeoutMs` | `10000` | How long to wait before it throws. When the last check threw an error, the timeout error contains it. |
| `pollIntervalMs` | `50` | The pause between two checks. |
| `stabilityDurationMs` | `0` | How long the condition must _stay_ true. |

## Reactive tasks

See [**Testing Reactive Tasks**](./reactive-tasks/testing.md). It shows how to test a handler alone and the whole flow, with these helpers:

-   `waitUntilReactiveTasksIdle` waits until all tasks are done.
-   `assertNoReactiveTaskErrors` throws when a handler has failed. Mongodash catches these errors, so your test does not see them on its own.
-   `configureForTesting` makes the waiting times short.

## Cron tasks

### Run a task and wait for it

```typescript
import { runCronTask } from 'mongodash';

it('processes pending invoices', async () => {
    await runCronTask('invoice-sweep');
    const processed = await invoices.countDocuments({ status: 'processed' });
    expect(processed).toBeGreaterThan(0);
});
```

[`runCronTask`](./cron-tasks.md#runcrontask-taskid-promise) resolves when the task is done, and rejects when it fails. Do not call it inside another cron task.

### Do not run tasks in the background

A cron task that starts on its own in the middle of a test can change its data. Switch the automatic runs off. `runCronTask` still works:

```typescript
await init({ uri, runCronTasks: false });
```

If you cannot change the options, call `stopCronTasks()` after `init()` and before you register the first task. A call before `init()` has no effect. [`startCronTasks()`](./cron-tasks.md#startcrontasks-void) starts the tasks again.
