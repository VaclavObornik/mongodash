# Reactive Tasks

A powerful, distributed task execution system built on top of [MongoDB Change Streams](https://www.mongodb.com/docs/manual/changeStreams/).

Reactive Tasks allow you to define background jobs that trigger automatically when your data changes. This enables **Model Data-Driven Flows**, where business logic is triggered by state changes (e.g., `status: 'paid'`) rather than explicit calls. The system handles **concurrency**, **retries**, **deduplication**, and **monitoring** out of the box.

## Features

-   **Reactive**: Tasks triggered instantly (near-real-time) by database changes (insert/update).
-   **Distributed**: Safe to run on multiple instances. Only one instance processes a specific task for a specific document at a time. The instances must keep running: a serverless function that stops between requests does not process tasks.
-   **Efficient Listener**: Regardless of the number of application instances, **only one instance (the leader)** listens to the MongoDB Change Stream. This keeps the database load low, though it implies that the total ingestion throughput is limited by the single leader instance.
-   **[Reliable Retries](./policy-retry.md)**: Built-in retry mechanisms (exponential backoff) and "Dead Letter Queue" logic.
-   **Efficient**: Uses MongoDB Driver for low-latency updates and avoids polling where possible.
-   **Memory Efficiency**: The system is designed to handle large datasets. During live scheduling (Change Streams), reconciliation, and periodic cleanup, the library **only loads the `_id`'s** of the source documents into memory, keeping the footprint low regardless of the collection size. Note that task *storage* size depends on your `watchProjection` configuration—see [Storage Optimization](./core-concepts.md#change-detection-and-storage-optimization).
-   **[Concurrency Control](./configuration.md)**: Limit parallel execution to protect downstream resources.
-   **[Deduplication](./guides.md#idempotency-requirement)**: Automatic debouncing ("wait for data to settle") and task merging.
-   **[Observability](./monitoring.md)**: First-class Prometheus metrics support.
-   **[Testing Support](./testing.md)**: Built-in utilities (`waitUntilReactiveTasksIdle`) to ensure your reactive flows are robust and error-free.
-   **[Dashboard](../dashboard.md)**: A visual Dashboard to monitor, retry, and debug tasks.
-   **Developer Friendly**: Local development needs only MongoDB, started as a replica set. Fully typed with TypeScript.

## Reactive vs Scheduled Tasks

It is important to distinguish between Reactive Tasks and standard schedulers (like Agenda or BullMQ).

-   **Reactive Tasks (Reactors)**: Triggered by **state changes** (data). "When Order is Paid, send email". The task sees the current data.
-   **Schedulers**: Triggered by **time**. "Send email at 2:00 PM".

Reactive Tasks support time-based operations via `debounce` (e.g., "Wait 1m after data change to settle") and `deferCurrent` (e.g., "Retry in 5m"), but they are fundamentally event-driven. If you need purely time-based jobs (e.g., "Daily Report" without any data change trigger), you can trigger them via a [Cron job](../cron-tasks.md), although you can model them as "Run on insert to 'daily_reports' collection".

## Advantages over Standard Queue systems

Using Reactive Tasks instead of a traditional message broker (RabbitMQ, Kafka) provides distinct architectural benefits:

1.  **Lean Stack & Simplified DevOps**:
    -   Eliminates the need to manage, scale, and secure external message brokers.
    -   **Simple Development**: Local testing needs only MongoDB, started as a [replica set](../getting-started.md) (one member is enough).

2.  **Transactional Consistency (Solving the "Dual Write" Problem)**:
    -   *The Problem*: In standard architectures, writing to the database and publishing an event are two separate operations. If the database write succeeds but the message flush fails (network error, crash), your system enters an inconsistent state.
    -   *The Solution*: With Reactive Tasks, the "event" **is** the database write. The task is planned from the MongoDB Oplog, which contains only the writes that were really saved. So there is no second write that could fail. See the [delivery guarantees](./guides.md#delivery-guarantees).

3.  **Inspectable State**:
    -   The task queue is stored in a standard MongoDB collection (`[collection]_tasks`), not in a hidden broker queue.
    -   You can use standard tools (MongoDB Compass, Atlas Data Explorer, simple queries) to inspect pending jobs, debug failures, and analyze queue distribution without needing specialized queue management interfaces.
