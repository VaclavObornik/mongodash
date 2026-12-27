<img src="logo.png" alt="Mongodash" height="120" />

**Save a document, and the work starts.** Mongodash runs background jobs in your Node.js app when your data in MongoDB changes. They retry after errors, survive crashes and run on any instance of your app. MongoDB is the only service you need.

[Documentation](https://vaclavobornik.github.io/mongodash/) · [Quickstart](https://vaclavobornik.github.io/mongodash/getting-started) · [Upgrade to 3.0](https://vaclavobornik.github.io/mongodash/upgrade-3) · [Changelog](CHANGELOG.md)

[![Coverage Status](https://coveralls.io/repos/github/VaclavObornik/mongodash/badge.svg?branch=master)](https://coveralls.io/github/VaclavObornik/mongodash?branch=master)
![Types](https://badgen.net/npm/types/mongodash)

## A task is a rule about your data

"Every paid order gets an invoice." You write the rule once:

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
    // What to do. The key lets the service recognise a repeated call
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

From then on, your app only saves its data:

```typescript
await orders.updateOne({ _id }, { $set: { paidAt: new Date() } });
```

![A saved order becomes a task that one instance of the app runs: the app saves the order, the leader sees the change and stores a task in MongoDB, a worker of any instance runs it and stores the result.](docs/diagrams/change-to-task.svg)

- If the app crashes right after the save, the task still runs, because the saved order itself starts it.
- If a process dies during the handler, another instance runs it again, about a minute later.
- If no instance runs for an hour, the changes wait in MongoDB and are processed after the next start.
- If the order is cancelled before the task runs, `getDocument()` notices this and ends the run.
- If a task has used up its attempts, you find it in the dashboard with its error and can run it again.

A handler can be called twice for the same state, so a second run must do no harm. [Guarantees](https://vaclavobornik.github.io/mongodash/guarantees) lists exactly what you can rely on, and [When to use Mongodash](https://vaclavobornik.github.io/mongodash/when-to-use) says where it does not fit.

## What is in the package

| | |
| :--- | :--- |
| [Reactive tasks](https://vaclavobornik.github.io/mongodash/reactive-tasks/) | Jobs that start when a document changes |
| [Cron tasks](https://vaclavobornik.github.io/mongodash/cron-tasks) | Jobs that run at fixed times, on one instance |
| [Locks](https://vaclavobornik.github.io/mongodash/with-lock) | `withLock()`: one caller at a time, across all instances |
| [Transactions](https://vaclavobornik.github.io/mongodash/with-transaction) | `withTransaction()` with hooks that run after the commit |
| [Batch processing](https://vaclavobornik.github.io/mongodash/process-in-batches) | `processInBatches()` for large collections |
| [Dashboard](https://vaclavobornik.github.io/mongodash/dashboard) | A web page that shows all tasks and runs them again |
| [Metrics](https://vaclavobornik.github.io/mongodash/reactive-tasks/monitoring) | Prometheus metrics and a Grafana dashboard |
| [Test helpers](https://vaclavobornik.github.io/mongodash/testing) | `mongodash/testing` waits until all tasks are done |

![The dashboard with a list of reactive tasks, their status and their last error](docs/assets/dashboard.png)

## Install

```bash
npm install mongodash mongodb
```

- MongoDB server 7, 8 or 9. Reactive tasks need a replica set, and one member is enough. They do not run on a sharded cluster; cron tasks and locks do.
- Node.js 20 or newer. The newest driver, `mongodb` 8, needs Node.js 22.24; with an older Node.js, install `mongodb@7`.
- The `mongodb` driver 4.9 or newer. TypeScript types are included.

The [Quickstart](https://vaclavobornik.github.io/mongodash/getting-started) starts a local replica set in Docker and runs the first task in about five minutes.

> [!WARNING]
> Coming from 2.x? Read [Upgrade to 3.0](https://vaclavobornik.github.io/mongodash/upgrade-3) first. Version 3.0 deletes old task records of documents that no longer exist. It does this for the first time 24 hours after its first start.

## Use it with a coding agent

From 3.0.1 on, the package has a guide for agents next to the documentation of the installed version. Add this to the `AGENTS.md` or `CLAUDE.md` of your project:

```md
## mongodash
See how this project calls `init()` first. Then, before you write mongodash code,
read `node_modules/mongodash/docs/AGENTS.md` and the page it names for your task.
These docs match the installed version; your training data may describe 2.x.
```

## Contribute

[CONTRIBUTING.md](CONTRIBUTING.md) explains how to run the tests. Report bugs in the [issues](https://github.com/VaclavObornik/mongodash/issues), with your versions of Node.js, MongoDB and Mongodash. MIT license.
