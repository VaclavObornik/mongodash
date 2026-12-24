# Initialization

## Installation

```bash
npm install mongodash mongodb@8
```

With Node.js older than 22.24, install `mongodb@7`. See also the [requirements](./getting-started.md).

## init(options) => Promise

Connects Mongodash to your database. Call it before you use the other functions. Only [`cronTask`](./cron-tasks.md#crontask-taskid-interval-taskfunction-promise) can be called earlier. Call `init` only once: a second call throws. If the connection to the database fails, you can call it again.

```typescript
import { init } from 'mongodash';

// Initialize with connection string
await init({
    uri: 'mongodb://localhost:27017/my-app',
    // ...other options
});

// OR initialize with existing MongoClient
await init({
    mongoClient: myExistingClient,
    // ...other options
});
```

Named imports are the recommended style. The default import (`import mongodash from 'mongodash'`) gives you an object with the same functions.

### Options Reference

`init()` throws when an option has an unknown name or a value that cannot work. `undefined` and `null` mean that the option is not given.

#### Connection Options

| Option | Type | Description |
| :--- | :--- | :--- |
| `uri` | `string` | **Required** (if `mongoClient` is not provided). The MongoDB connection string. Mongodash connects on its own. Put the name of your database in it: Mongodash works in the default database of the connection. |
| `mongoClient` | `MongoClient` | **Required** (if `uri` is not provided). An existing, connected `MongoClient` instance. |
| `clientOptions` | `MongoClientOptions` | Optional. Options of the MongoDB driver, such as `maxPoolSize`. Only together with `uri`: with `mongoClient`, `init()` throws. |

See also [Connection settings](#connection-settings).

#### General Options

| Option | Type | Description |
| :--- | :--- | :--- |
| `globalsCollection` | `string` \| `Collection` | The collection where the instances coordinate reactive tasks: the leader lock, the change stream position, the reconciliation state and the metrics. Different apps in one database need [different ones](./reactive-tasks/core-concepts.md#several-apps-or-process-types-on-one-database). Default: `_mongodash_globals`. |
| `onError` | `(err: Error) => void` | Global error handler. Default: `console.error`. |
| `onInfo` | `(info: { message: string; code: string; ... }) => void` | Called with every [event](./error-handling.md#oninfo), such as a started task. The default prints the message with `console.log`. |
| `taskCaller` | `(task) => Promise` | Wraps every run of a cron task and of a reactive task. See [Task caller](#task-caller). |

#### Cron Tasks Options

See [Cron Tasks](./cron-tasks.md#initialization-options-optional) for the options of cron tasks (e.g. `runCronTasks`, `cronExpressionParserOptions`).

#### Reactive Tasks Options

See [Reactive Tasks](./reactive-tasks/configuration.md#advanced-initialization) for the options of reactive tasks (e.g. `reactiveTaskConcurrency`, `monitoring`).

## Connection settings

### When MongoDB does not answer

A connection can be cut without a word, for example by a firewall. By default, the driver has no limit for the reply, so a call can hang for a very long time.

Mongodash has limits for its own requests, so its locks and tasks usually go on after about 30 seconds. When the leader of reactive tasks gets no reply, new changes can wait for [about 5 minutes](./reactive-tasks/guides.md#delivery-guarantees). **Your own queries have no limit**, also inside a task or in `withTransaction()`. Set one for the whole client:

```typescript
import { init } from 'mongodash';

await init({
    uri: 'mongodb://localhost:27017/my-app',
    clientOptions: { socketTimeoutMS: 10 * 60 * 1000 }, // 10 minutes
});
```

The limit must be **longer than your slowest query**, because a longer query fails. This is also true for the [scans of reactive tasks](./reactive-tasks/reconciliation.md#large-collections) in large collections.

When the time is over, the driver closes the connection and sends most requests once more. It does not repeat `updateMany`, `deleteMany` and the next batch of a long read: they fail with an error. MongoDB may have carried out such a write all the same, so make this work safe to repeat.

### Read preference

Mongodash chooses the read preference and the read concern for its own work. Tasks always see the newest data, whatever your connection string says. Your own queries are not affected.

Only the change stream of reactive tasks follows the `readPreference` of the connection. If it reads from a secondary, tasks start as late as this secondary is behind.

### Write concern

Use `w: majority`, the default of most replica sets. A replica set with an arbiter uses `w: 1` if you do not set it. With `w: 1`, a failover of MongoDB can let a second caller into a [lock](./with-lock.md) or repeat a run of a task. No reactive task gets lost, because Mongodash always waits for the majority when it plans them.

`w: 0` is refused, because Mongodash needs the answers of MongoDB to its writes.

### A client from mongoose or another package

The client must come from the same major version of `mongodb` that Mongodash uses. Otherwise `reactiveTask()` refuses it. Check it with `npm ls mongodb`, and install the major version of the other package in your app, for example `npm install mongodb@7`. Cron tasks and `withLock()` also work with another version.

### Automatic encryption

Reactive tasks do not work with a client that has `autoEncryption`, because the driver cannot open their change stream then. `onError` reports it. Give Mongodash a client that has `bypassAutoEncryption: true` in its `autoEncryption` options. It still decrypts what it reads, but it does not encrypt what it writes. Write encrypted fields with your own client.

## Task caller

The option `taskCaller` wraps every run of a cron task and of a reactive task. Use it, for example, to give every run its own correlation id for the logs:

```typescript
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { init } from 'mongodash';

const runContext = new AsyncLocalStorage<{ correlationId: string }>();

await init({
    uri: 'mongodb://localhost:27017/my-app',
    taskCaller: (task) => runContext.run({ correlationId: randomUUID() }, task),
});

// Anywhere in the code of a task, for example in your logger
const correlationId = runContext.getStore()?.correlationId;
```

To wrap only one kind of tasks, or to wrap them in different ways, use `cronTaskCaller` and `reactiveTaskCaller`. They replace `taskCaller` for their tasks.

-   **The caller must call the task and return its promise.** When it needs the result, write `const result = await task();` and then `return result;`.
-   **To leave tasks out, use a filter**, not the caller: [`cronTaskFilter`](./cron-tasks.md#initialization-options-optional) or [`reactiveTaskFilter`](./reactive-tasks/configuration.md#advanced-initialization).
-   **To log failed tasks, use [`onError`](./error-handling.md#onerror)**, not the caller. The promise of a failed cron task does not reject here.
-   **A time limit in the caller does not stop the task.** When the caller rejects, Mongodash gives the run up and can start the task again, while your code of the first run still works. So the task must stop its own work too.

## What Mongodash creates in your database

Mongodash creates these collections and indexes in the default database of the connection, when you first use the feature:

| Collection | Used by | Indexes |
| :--- | :--- | :--- |
| `<collection>_tasks`, for example `orders_tasks` | Reactive tasks. One for every collection with a reactive task. | `polling_idx`: `{ task: 1, nextRunAt: 1 }`, partial<br/>`sourceDocId_1_task_1`: `{ sourceDocId: 1, task: 1 }`, unique |
| `_mongodash_globals` | Reactive tasks. You can change the name with `globalsCollection`. | none |
| `cronTasks` | Cron tasks. | `runSinceIndex`: `{ runSince: 1, _id: 1, lockedTill: 1 }`<br/>`runImmediatelyIndex`: `{ runImmediately: 1, _id: 1, lockedTill: 1 }`, partial |
| `locks` | `withLock`, and the cleanup of reactive tasks. | `expiresAtIndex`: `{ expiresAt: 1 }`, **TTL**, documents are deleted when they expire |

The names `cronTasks`, `locks` and `<collection>_tasks` are fixed. Do not use these collections for your own data.

::: danger Does your app already have a collection named `locks`?
The TTL index on `locks.expiresAt` applies to the whole collection. MongoDB would delete **your** documents too, as soon as the date in their `expiresAt` field has passed. Documents without a date in this field stay.

Rename your collection before you use `withLock` or reactive tasks in the same database.
:::

## Database permissions

The built-in role `readWrite` on the database is enough.

If you want to give fewer permissions, create a role with these privileges:

| Resource | Actions |
| :--- | :--- |
| The database (all collections) | `find`, `changeStream` |
| Every `<collection>_tasks` | `insert`, `update`, `remove`, `createIndex` |
| `_mongodash_globals` | `insert`, `update` |
| `locks` | `insert`, `update`, `remove`, `createIndex` |
| `cronTasks` | `insert`, `update`, `createIndex` |

Reactive tasks open the change stream on the database, so `changeStream` and `find` on single collections are not enough. An app that uses no reactive tasks does not need `changeStream`. Your own code needs its own privileges on your collections.
