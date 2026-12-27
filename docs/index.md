---
layout: home
description: Background jobs for Node.js that start when your data in MongoDB changes. With retries, crash recovery, cron tasks, locks and a dashboard.

hero:
  name: Mongodash
  text: Save a document, and the work starts
  tagline: Background jobs for Node.js that react to your data in MongoDB. They retry after errors, survive crashes and run on any instance of your app. MongoDB is the only service you need.
  actions:
    - theme: brand
      text: Quickstart
      link: /getting-started
    - theme: alt
      text: How it works
      link: /reactive-tasks/core-concepts
    - theme: alt
      text: GitHub
      link: https://github.com/VaclavObornik/mongodash
---

## A task is a rule about your data

"Every paid order gets an invoice." You write this rule once, as a **reactive task**. It says which documents it is for, which change matters, and what to do:

```typescript
import { init, reactiveTask, startReactiveTasks } from 'mongodash';

await init({ uri: 'mongodb://localhost:27017/shop' });

await reactiveTask({
    task: 'send-invoice',
    collection: 'orders',
    // Which documents: paid and not cancelled. The date leaves out old orders
    filter: { paidAt: { $gte: new Date('2026-01-01') }, cancelledAt: null },
    // Which change starts the work
    watchProjection: { paidAt: 1 },
    // What to do. The key lets the service recognize a repeated call
    handler: async ({ getDocument }) => {
        const order = await getDocument();
        const idempotencyKey = String(order._id);
        await billing.sendInvoice(order, { idempotencyKey, timeout: 10_000 });
    },
    // How long to keep trying: 30 attempts take almost a day
    retryPolicy: { type: 'exponential', min: '10s', max: '1h', maxAttempts: 30 },
});

await startReactiveTasks();
```

`billing` stands for your own code. From then on, your app only saves its data:

```typescript
await orders.updateOne({ _id }, { $set: { paidAt: new Date() } });
```

The invoice usually goes out one or two seconds later. If your app crashes or the invoice service is down at that moment, it goes out later, without any code from you. There is no message to send to a queue, so there is also no moment in which the order is stored but the message is lost.

## What happens after a save

1. Your app saves the order, as it always has.
2. One instance of your app, one of its running processes, is the leader. MongoDB reports the change to it through a change stream.
3. The order matches the rule, so the leader stores a task for it in the collection `orders_tasks`.
4. A free worker on any instance takes the task and calls your handler.
5. The result is stored. If the handler has failed, the task waits for its next attempt.

Only two things take part: your app and your MongoDB. Every step stores its state in the database, so any instance can stop at any moment, and another one continues from what is stored. [How reactive tasks work](./reactive-tasks/core-concepts.md) goes through the same steps in detail.

## What happens when something breaks

| Situation | Result |
| :--- | :--- |
| Your app crashes right after the save | The order is stored, so its task still runs. |
| The invoice service is down | The task is tried again with growing pauses, here for almost a day. By default it gives up after about 2.5 minutes. |
| A process dies in the middle of the handler | Another instance runs the handler again, about a minute later. |
| No instance runs for an hour | The changes wait in MongoDB and are processed after the next start. |
| No instance runs for so long that MongoDB has dropped the changes | Mongodash goes through the collection and runs what is missing. |
| The customer cancels before the task runs | `getDocument()` checks the order again and ends the run. This is no error, so there is no retry. |
| The order ships before the invoice is out | It still gets its invoice, because `paidAt` stays. A filter for `status: 'paid'` would lose it. |
| A watched field changes five times in a second | The task runs once, with the last state. |
| You add a task to a collection full of data | It also runs for the documents that are already there and match. |
| A task has used up its attempts | It waits as `failed`. You see it in the dashboard and can run it again. |

Your part is one rule: a handler can be called twice for the same state, for example after a crash, so write it so that a second run does no harm. The `idempotencyKey` above does that. [Guarantees](./guarantees.md) lists what you can rely on, and [Write a safe handler](./reactive-tasks/handlers.md) shows how to write such a handler.

## More tools on the same database

| You want | Use |
| :--- | :--- |
| Work that follows from a change in your data | [`reactiveTask()`](./reactive-tasks/index.md) |
| Work at fixed times, such as every night at 3:00, on one instance | [`cronTask()`](./cron-tasks.md) |
| Only one caller at a time in a piece of code | [`withLock()`](./with-lock.md) |
| Several writes together, or none of them | [`withTransaction()`](./with-transaction.md) |
| To go through a large collection in batches | [`processInBatches()`](./process-in-batches.md) |

The package also contains a [dashboard](./dashboard.md) that shows every task with its errors and can run it again, [Prometheus metrics](./reactive-tasks/monitoring.md) with a Grafana dashboard, and [helpers for your tests](./testing.md).

![The dashboard with a list of reactive tasks, their status and their last error](./assets/dashboard.png)

## What it needs

```bash
npm install mongodash mongodb
```

- MongoDB server 7, 8 or 9. Reactive tasks need a replica set, and one member is enough. They do not run on a sharded cluster; cron tasks and locks do.
- Node.js 20 or newer. The newest driver, `mongodb` 8, needs Node.js 22.24; with an older Node.js, install `mongodb@7`.
- The `mongodb` driver 4.9 or newer. Mongodash uses the driver of your app.

## When it does not fit

Look for another tool if one of these is true for your app:

- Your code runs only in serverless functions that stop between requests.
- You need to react to every single change to a document, or to deletes.
- One process consists of many steps that must continue after a crash where they stopped.
- Work must start within milliseconds.

[When to use Mongodash](./when-to-use.md) explains these limits and names alternatives.
