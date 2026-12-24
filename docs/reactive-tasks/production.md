# Before Production

A checklist for your first deploy with reactive tasks. Every point has a link to the details.

**The tasks**

1.  A handler does no harm when it runs twice: [Idempotency](./guides.md#idempotency-requirement).
2.  A new task also runs for the documents that already exist. You want that, or the `filter` has a fixed date: [Getting Started](./getting-started.md#_2-define-a-task).
3.  No `filter` has a value that is calculated at the start, such as `new Date()`: [A filter must stay the same](./guides.md#a-filter-must-stay-the-same).
4.  Every call to another service has a timeout: [Set your own timeouts](./guides.md#set-your-own-timeouts).
5.  The retries last long enough. By default, a task gives up about 2.5 minutes after its first error: [Retry Policy](./policy-retry.md).
6.  Tasks on large documents have a `watchProjection`: [Storage](./core-concepts.md#change-detection-and-storage-optimization).

**The app**

7.  Every process that calls `startReactiveTasks()` registers the same tasks, or every app has its own `globalsCollection`: [Several apps on one database](./core-concepts.md#several-apps-or-process-types-on-one-database).
8.  The app stops the tasks when it gets `SIGTERM`: [Graceful Shutdown](./guides.md#graceful-shutdown).
9.  The dashboard is behind your login: [Integration](../dashboard.md#integration).
10. Your database has no other data in collections with the names `locks` and `cronTasks`: [What Mongodash creates](../initialization.md#what-mongodash-creates-in-your-database).

**The alerts**

11. `onError` sends the errors to your alerts: [Error handling](../error-handling.md#onerror).
12. The metrics are on, and you have alerts for them: [Alerts](./monitoring.md#alerts).
