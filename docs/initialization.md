# Initialization

## Installation

```bash
npm install mongodash
```

## init(options) => Promise

Initializes the `mongodash` library. This method must be called before using any other features. Call it only once: a second call throws. If the connection to the database fails, you can call it again.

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

#### Connection Options

| Option | Type | Description |
| :--- | :--- | :--- |
| `uri` | `string` | **Required** (if `mongoClient` is not provided). The MongoDB connection string. `mongodash` will connect automatically. Put the name of your database in it: Mongodash works in the default database of the connection. |
| `mongoClient` | `MongoClient` | **Required** (if `uri` is not provided). An existing, connected `MongoClient` instance. |
| `clientOptions` | `MongoClientOptions` | Optional. Used only when `uri` is provided. Options passed to the MongoDB driver. |

#### General Options

| Option | Type | Description |
| :--- | :--- | :--- |
| `globalsCollection` | `string` \| `Collection` | The collection where the instances coordinate reactive tasks: the leader lock, the change stream position, the reconciliation state and the metrics. It holds three documents. Default: `_mongodash_globals`. |
| `onError` | `(err: Error) => void` | Global error handler. Default: `console.error`. |
| `onInfo` | `(info: { message: string; code: string; ... }) => void` | Called with every [event](./error-handling.md#oninfo), such as a started task. The default prints the message with `console.log`. |
| `taskCaller` | `(task) => Promise` | Wraps every run of a cron task and a reactive task, for example to set a correlation id. `cronTaskCaller` and `reactiveTaskCaller` replace it for one kind of tasks. |

#### Cron Tasks Options

See [Cron Tasks](./cron-tasks.md#initialization-options-optional) for the options of cron tasks (e.g. `runCronTasks`, `cronExpressionParserOptions`).

#### Reactive Tasks Options

See [Reactive Tasks](./reactive-tasks/configuration.md#advanced-initialization) for the options of reactive tasks (e.g. `reactiveTaskConcurrency`, `monitoring`).

#### Testing Options

| Option | Type | Description |
| :--- | :--- | :--- |
| `collectionFactory` | `Function` | **Internal**. Used for injecting mock collections during testing. |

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
