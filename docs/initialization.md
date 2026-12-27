---
description: Call init() with a connection string or your own client, see what each feature needs from MongoDB, and what Mongodash stores there.
---

# Connect to MongoDB

`init()` connects Mongodash to your database and sets the options of the whole process. Call it once, before the other functions of Mongodash. Only `cronTask()` can be called earlier.

```typescript
import { init } from 'mongodash';

await init({
    uri: 'mongodb://localhost:27017/shop?replicaSet=rs0',
    onError: (error) => logger.error(error),
});
```

The examples in this documentation are ES modules, which allow `await` at the top level. In a CommonJS file, put the code into an `async` function.

Put the name of your database into the connection string. Mongodash works in this one database, with its own collections and with yours. Without a name, the driver uses the database `test`.

If your app already has a client, pass it in, and both share one connection pool:

```typescript
import { init } from 'mongodash';
import { MongoClient } from 'mongodb';

const client = new MongoClient('mongodb://localhost:27017/shop?replicaSet=rs0');
await client.connect();

await init({ mongoClient: client });
```

After that, `getCollection('orders')` and `getMongoClient()` give you the same connection anywhere in your code, so no other module needs a client of its own. Mongodash never closes the client. Close it yourself with `await getMongoClient().close()`, after [the tasks have stopped](./production.md#stop-before-the-process-ends).

A process has one connection and one set of options: a second `init()` throws. An option with a wrong name or value throws too, before anything has happened. [Options of init()](./reference/init-options.md) describes all of them.

## What each feature needs

Mongodash runs on Node.js 20 or newer, with the `mongodb` driver 4.9 or newer, and on MongoDB server 7, 8 or 9. The tests run with the drivers 4.9, 4.17, 5.x, 6.x, 7.x and 8.x. Driver 8 itself needs Node.js 22.24, and driver 7 needs 20.19. What you can use also depends on how your MongoDB is deployed:

| Feature | Single server | Replica set | Sharded cluster |
| :--- | :--- | :--- | :--- |
| Reactive tasks | no | yes | no |
| `withTransaction()` | no | yes | yes |
| Cron tasks, `withLock()`, `processInBatches()` | yes | yes | yes |

A replica set with one member is enough. Without a replica set, `startReactiveTasks()` throws `Reactive tasks can only be started when connected to a MongoDB Replica Set.` The other features keep working in that process.

Mongodash is tested only with MongoDB itself. Services that imitate its protocol, such as Amazon DocumentDB or Azure Cosmos DB, are not tested.

## A replica set for local development

With Docker, start one server and make it a replica set. The second command is needed only once. Give the server a few seconds to start before you run it.

```bash
docker run -d --name shop-mongo -p 27017:27017 mongo:8 --replSet rs0

docker exec shop-mongo mongosh --quiet --eval \
    "rs.initiate({ _id: 'rs0', members: [{ _id: 0, host: '127.0.0.1:27017' }] })"
```

The driver connects to the `host` that you write here, whatever the connection string says. `127.0.0.1` is right for an app that runs directly on your computer. For an app in another container, use the name of the MongoDB container, such as `shop-mongo:27017`.

## MongoDB Atlas

Copy the connection string from Atlas and add the name of your database to it: `mongodb+srv://user:password@cluster0.example.mongodb.net/shop`.

Free and Flex clusters are replica sets and cannot be sharded, so they meet the needs of all features. A dedicated cluster does too, unless you turn on sharding, because reactive tasks cannot start then. Atlas slows down a [Free cluster](https://www.mongodb.com/docs/atlas/reference/free-shared-limitations/) above 100 operations per second and a [Flex cluster](https://www.mongodb.com/docs/atlas/reference/flex-limitations/) above 500. Many tasks that run at the same time can reach these limits.

## When MongoDB does not answer

With `uri`, `init()` rejects with the driver's error if it finds no server within 30 seconds. You can call `init()` again after that. With `mongoClient`, it sends no request, so an outage shows only in the first call that needs the database. Connect your client before you pass it, because a client whose first request fails stays unusable until you call its `connect()`.

A connection can also break silently, for example when a firewall drops it. The driver then waits for the reply without any limit by default. Mongodash limits the requests for its locks and tasks to 30 seconds, so they continue after that time. If the leader of the reactive tasks gets no reply, new changes can wait for [about 5 minutes](./guarantees.md#when-mongodb-is-slow-or-away).

**Your own queries have no such limit**, even inside a handler or `withTransaction()`. Set one for the whole client:

```typescript
import { init } from 'mongodash';

await init({
    uri: 'mongodb://localhost:27017/shop?replicaSet=rs0',
    clientOptions: { socketTimeoutMS: 10 * 60 * 1000 }, // 10 minutes
});
```

The time must be longer than your slowest query, because a slower one fails. This includes the [scans of large collections](./reactive-tasks/reconciliation.md#large-collections), which Mongodash does not limit itself.

After this time, the driver closes the connection and sends most requests once more. It does not repeat `updateMany`, `deleteMany` and the next batch of a long read, so these fail with an error. MongoDB may have done such a write anyway, so make it safe to repeat.

## Read preference

Mongodash reads its own state and the documents of your tasks from the primary, whatever the connection string says. Your own queries keep their setting.

The change stream of reactive tasks is an exception, because it follows the `readPreference` of the client. If it reads from a secondary, tasks are delayed by as much as this secondary is behind the primary. The queries for the metrics have [an option of their own](./reference/init-options.md#monitoring).

## Write concern

Use `w: majority`. MongoDB does so by default, except in most replica sets with an arbiter, where the default is `w: 1`.

With `w: 1`, a failover can undo a write that MongoDB has already confirmed. A second caller can then get a [lock](./with-lock.md) that is still held, and a run of a task can be repeated. No reactive task is lost, because Mongodash waits for the majority whenever it plans one, even if your client uses `w: 1`.

This has a drawback in a replica set of two data members and an arbiter. While one of the two data members is down, no write reaches a majority, so MongoDB reports no changes and reactive tasks wait until it is back. A third data member instead of the arbiter avoids this.

`w: 0` is refused, because Mongodash needs the answers to its writes.

## A client from mongoose or another package

You can use the client of another package:

```typescript
import { init } from 'mongodash';
import mongoose from 'mongoose';

await mongoose.connect('mongodb://localhost:27017/shop?replicaSet=rs0');
await init({ mongoClient: mongoose.connection.getClient() });
```

For reactive tasks, this client must come from the same major version of `mongodb` that Mongodash uses; otherwise `reactiveTask()` throws. `npm ls mongodb` shows both versions. If they differ, install the major version of the other package in your app, for example `npm install mongodb@7`. Cron tasks and `withLock()` accept a client from any version.

Mongodash works in the default database of this client. Mongoose keeps its option `dbName` to itself, so the client does not know it. If you use this option, put the name into the connection string too.

## Automatic encryption

Reactive tasks do not work with a client that has `autoEncryption`, because the driver cannot open the change stream that they need. `onError` reports this.

Give Mongodash a separate client that has `bypassAutoEncryption: true` in its `autoEncryption` options. It decrypts what it reads but does not encrypt what it writes. Your handlers must therefore write encrypted fields with your own client.

## What Mongodash creates

Mongodash creates its collections and indexes in the same database, each when you first use the feature:

| Collection | Used by | Indexes |
| :--- | :--- | :--- |
| `<collection>_tasks`, such as `orders_tasks` | Reactive tasks on that collection | `polling_idx` `{ task: 1, nextRunAt: 1 }`, partial<br/>`{ sourceDocId: 1, task: 1 }`, unique |
| `_mongodash_globals` | The leader of reactive tasks, metrics | none |
| `cronTasks` | Cron tasks | `runSinceIndex` `{ runSince: 1, _id: 1, lockedTill: 1 }`<br/>`runImmediatelyIndex` `{ runImmediately: 1, _id: 1, lockedTill: 1 }`, partial |
| `locks` | `withLock()`, cleanup of reactive tasks | `expiresAtIndex` `{ expiresAt: 1 }`, TTL |

Do not store anything else in them. You can rename only `_mongodash_globals`, with the option `globalsCollection`. All apps in one database share `cronTasks` and `locks`, so [several apps](./production.md#several-apps-on-one-database) need different names for their tasks and lock keys.

The largest of them is usually `<collection>_tasks`. It has one record for each document and task, with a copy of the watched fields, and the [cleanup policy](./reactive-tasks/policy-cleanup.md) says when a record is deleted.

> [!WARNING]
> If your app already has a collection named `locks`, rename it before you use `withLock()` or reactive tasks in the same database. The TTL index applies to the whole collection, so MongoDB would delete your documents when the date in their field `expiresAt` has passed.

## Permissions

The built-in role `readWrite` on the database is enough. For a role with fewer rights, use these privileges:

| Resource | Actions |
| :--- | :--- |
| The database, all collections | `find`, `changeStream` |
| Every `<collection>_tasks` | `insert`, `update`, `remove`, `createIndex` |
| `_mongodash_globals` | `insert`, `update` |
| `locks` | `insert`, `update`, `remove`, `createIndex` |
| `cronTasks` | `insert`, `update`, `createIndex` |

Reactive tasks open one change stream for the whole database, so `find` and `changeStream` on single collections are not enough. Without reactive tasks, `changeStream` is not needed. Add the privileges that your own code needs on your collections.

`reactiveTask()` refuses a view, because MongoDB reports no changes for it. To recognise a view, Mongodash needs the action `listCollections`, which `readWrite` contains. Without this action, a task on a view is accepted, but later changes do not start it.
