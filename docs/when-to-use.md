---
description: Choose between a reactive task, a cron task and a lock, see the limits of Mongodash, and compare it with queues, triggers and workflow engines.
---

# When to use Mongodash

Mongodash fits a Node.js app that already stores its data in MongoDB and needs background work without another service to run. This page helps you choose the right tool inside Mongodash, and tells you when to use a different product.

## Reactive task, cron task or lock

| Question | Reactive task | Cron task | `withLock()` |
| :--- | :--- | :--- | :--- |
| What starts the work | A document is saved | The time | Your code calls it |
| Who does it | Any instance | Any instance | The caller itself |
| If three instances try at once | One does it | One does it | All three, one after another. A wait of over 3 seconds throws |
| After an error | It is tried again | The next planned time | Your code decides |
| Typical use | Send an invoice, update a search index, call a webhook | Nightly cleanup, a report every Monday | Change a shared counter or file safely |

The third row is often misunderstood. A lock means "not at the same time". It does not mean "only once". For a job that must not be repeated by every instance, use a cron task.

The tools work together. A cron task can insert one document for each customer, and a reactive task then does the work for each of them, with retries. A handler can use a lock for data that several documents share.

## Limits

These limits come from the design, so it is better to know them before you start.

- Reactive tasks need a replica set and refuse to start on a sharded cluster. Cron tasks and locks work on every deployment.
- The instances must keep running. A serverless function that stops between requests cannot process tasks.
- One leader reads the changes for all tasks. More instances run more tasks but do not read faster. We have not measured a limit, so test with your own load if you expect thousands of changes per second.
- A task sees the last state of a document, not every step, and not its deletion.
- A handler can run more than once for the same state. Work outside MongoDB needs an idempotency key or another protection.
- A task usually starts one or two seconds after the change. If the workers of the leader are busy, another instance starts it up to about 10 seconds later. That is too slow for work that a user is waiting for.
- A document whose watched fields change more often than the `debounce`, 1 second by default, gets its run only when it comes to rest.
- Concurrency limits apply to each instance. There are no priorities, and no rate limit across all instances.
- There is no order between different documents.
- All tasks watch one database, the default one of the connection. Views and time-series collections cannot be watched.
- Every task stores one record for each document that it handles, with a copy of the watched fields.

## Compared with other tools

They differ in what starts the work, where its state is stored, and how much of it you have to build yourself.

### Your own change stream

The driver gives you the changes, and the rest is up to you: storing the position, a leader so that not every instance does the same work, retries, locks, and what to do when MongoDB no longer has the changes that you missed. Mongodash does these parts for you.

### Atlas Triggers

Atlas Triggers run your function on the servers of Atlas, outside your app, and they can react to deletes. When the stored position is lost, a trigger is suspended, and a restart skips the events in between ([MongoDB documentation](https://www.mongodb.com/docs/atlas/atlas-ui/triggers/database-triggers/)). Mongodash runs inside your app with your own code, on any replica set, and scans the collection in that situation.

### A job queue such as BullMQ or Agenda

With a queue, your code creates each job, with any payload. That is better for work without a document, for priorities and, with BullMQ, for a rate limit across instances. On the other hand, saving the data and creating the job are two steps, and a crash between them loses the job unless both are in one database transaction.

### A workflow engine such as Temporal or Inngest

A workflow engine remembers each step of a long process and continues after a crash where it stopped. Mongodash repeats the whole handler. If your process has two or three steps, you can store each result in the document and let one task follow the other. For a process with many steps, branches and waits of weeks, use a workflow engine.

### A cron library such as node-cron

node-cron runs in memory, so with three instances every job runs three times unless you add a coordinator, and a restart forgets what was due. A cron task of Mongodash runs on one instance and remembers its next time in the database.
