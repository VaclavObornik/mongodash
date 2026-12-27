# mongodash: notes for coding agents

These files describe the installed version. Paths are relative to this directory. Read the page for your task before you write code.

| Task | Read |
| :--- | :--- |
| Run work when a document changes | `reactive-tasks/index.md`, then `reactive-tasks/handlers.md` |
| Write a `filter` or a `watchProjection` | `reactive-tasks/filters.md` |
| Do something at a time that is stored in a document | `reactive-tasks/flow-control.md` |
| Retry or pause a task | `reactive-tasks/policy-retry.md`, `reactive-tasks/flow-control.md` |
| Run work at fixed times | `cron-tasks.md` |
| Let one caller at a time run some code | `with-lock.md` |
| Copy a complete solution | `recipes.md` |
| Look up a signature or an option | `reference/api.md`, `reference/init-options.md`, `reference/reactive-task-options.md` |
| Change a task that is already deployed | `reactive-tasks/evolution.md` |
| Test tasks | `testing.md` |
| Find the reason for an error or for a task that does not run | `troubleshooting.md` |
| Upgrade from 2.x | `upgrade-3.md` |

## Rules

1. Call `init()` once per process, register all tasks with `await reactiveTask(...)`, then call `await startReactiveTasks()` once. Cron tasks need no start call.
2. A new reactive task also runs for all documents that already match. If they must be left out, put a fixed date into the `filter`: `createdAt: { $gte: new Date('2026-01-01') }`. Never compute a filter value at start, such as `new Date()`. The filter is checked again in every attempt, so filter by facts that stay true (`paidAt`), not by a status that moves on (`status: 'paid'`).
3. A handler can run more than once for the same state. Make it idempotent: overwrite by id, or send an idempotency key made from the `_id`.
4. Set a `watchProjection`. Without one, every change to the document runs the task again, including a change that the handler makes, which can become an endless loop.
5. Read the document with `await getDocument()` from the context, and let its `TaskConditionFailedError` leave the handler.
6. Give every call to another service a time limit, in cron tasks too. Mongodash does not end a handler that hangs.
7. A lock means "not at the same time", not "once". For a job that one instance must do at a fixed time or interval, use `cronTask()`.
8. A cron expression needs the prefix in `cronTask()`: `'CRON 0 3 * * *'`. In a `retryPolicy` it has no prefix. It uses the time zone of the process unless `cronExpressionParserOptions: { tz }` is set in `init()`.
9. A reactive task has 5 attempts in about 2.5 minutes by default. A failed cron task is not retried.
10. Call `stopReactiveTasks()` and `stopCronTasks()` before the process ends, then close the client.

## Different from 2.x

- A `filter` is always a `find()` query. An aggregation expression goes inside `$expr`.
- `init()` and `reactiveTask()` throw for unknown options.
- `triggerCronTask()` was removed. Use `scheduleCronTaskImmediately()`.
- `stopCronTasks()` returns a promise.
- Prometheus metrics are off until `monitoring: { enabled: true }`.
