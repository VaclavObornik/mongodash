# Reactive Tasks

A reactive task is a job that runs in the background when your data in MongoDB changes. For example: when an order gets the status `paid`, send an invoice. You write what to do with one document. Mongodash finds the changes, runs the job for each document and tries again after an error.

New here? Start with [Getting Started](./getting-started.md).

## Features

-   **It follows your data.** A new or changed document starts the task, usually within a few seconds. See [when a task starts](./core-concepts.md#when-a-task-starts). A deleted document does not start a task.
-   **It works on many instances.** For one task and one document, only one instance works at a time. The instances must keep running: a serverless function that stops between requests does not process tasks.
-   **It tries again.** After an error, the task runs again with growing pauses. See [Retry Policy](./policy-retry.md). Tasks that have failed for good wait for you, see [Finding and Retrying Tasks](./management.md).
-   **It joins quick changes.** The [`debounce`](./configuration.md#task-options) waits until a document stops changing, so ten changes in one second run the task once.
-   **It protects other services.** You choose [how many tasks run at the same time](./configuration.md#advanced-initialization), and a handler can [pause its tasks](./guides.md#flow-control-defer-throttle).
-   **You see what happens**: in the [dashboard](../dashboard.md), in the [Prometheus metrics](./monitoring.md) and in the [events](../error-handling.md#oninfo).
-   **You can test it**, with [helpers for tests](./testing.md).

Only one instance, the [leader](./core-concepts.md#the-leader-planner), reads the changes. This keeps the load of the database low, but it also means that more instances do not read the changes faster. For every document, Mongodash keeps a task record with a copy of the watched fields. See [how to keep the records small](./core-concepts.md#change-detection-and-storage-optimization).

## Reactive tasks or cron tasks?

-   A **reactive task** starts when **data changes**: "When an order is paid, send the invoice."
-   A [cron task](../cron-tasks.md) starts at a **time**: "Send the report at 6:00."

A reactive task can also wait: with `debounce` until a document stops changing, and with [`deferCurrent`](./guides.md#flow-control-defer-throttle) until a later time.

## Compared with a message queue

-   **There is no second system.** You need only MongoDB, also for the development on your machine.
-   **The saved change itself starts the task.** With a message queue, your app stores the data and then sends a message. When it crashes in between, the message is missing. Here there is no second step that could fail. See the [delivery guarantees](./guides.md#delivery-guarantees).
-   **The tasks are in a normal collection**, for example `orders_tasks`. You can look at them with any MongoDB tool.
