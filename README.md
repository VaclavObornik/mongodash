<br>

<img src="logo.png" alt="Mongodash" height="150" />

A modern JavaScript & Typescript MongoDB-based utility library. Includes [**Reactive Tasks**](https://vaclavobornik.github.io/mongodash/reactive-tasks), [**Cron Tasks**](https://vaclavobornik.github.io/mongodash/cron-tasks), [**Distributed Locks**](https://vaclavobornik.github.io/mongodash/with-lock), [**Transactions**](https://vaclavobornik.github.io/mongodash/with-transaction), and a [**Dashboard**](https://vaclavobornik.github.io/mongodash/dashboard).

[![Coverage Status](https://coveralls.io/repos/github/VaclavObornik/mongodash/badge.svg?branch=master)](https://coveralls.io/github/VaclavObornik/mongodash?branch=master)
![Types](https://badgen.net/npm/types/mongodash)


See full documentation [here](https://vaclavobornik.github.io/mongodash/getting-started)

---

<br>

Installation:
```bash
npm install mongodash mongodb@8
```
Mongodash uses the `mongodb` driver of your app. With Node.js older than 22.24, install `mongodb@7`. If you do not install a driver, npm adds the newest version.

Requirements:
- MongoDB server 7, 8 or 9.
  - Reactive tasks need a replica set. They do not work on a sharded cluster: `startReactiveTasks()` throws there. A single server works when you start it as a replica set with one member.
  - `withTransaction` needs a replica set or a sharded cluster.
  - Cron tasks, `withLock` and the rest work with every type of deployment.
- MongoDB Node.js driver 4.9 or newer (tested with 4.9, 4.17, 5.x, 6.x, 7.x and 8.x).
- Node.js 20 or newer. Driver 8 itself needs Node.js 22.24 or newer, and driver 7 needs 20.19.

**Upgrading from 2.x?** Read [Upgrading to 3.0](https://vaclavobornik.github.io/mongodash/upgrade-3) first. 3.0 deletes old task records, by default for the first time 24 hours after its first start.

Initialization
```typescript
import { init } from 'mongodash';

await init({
    uri: 'mongodb://mongodb0.example.com:27017/myDatabase' 
});
```
See more initialization options [here](https://vaclavobornik.github.io/mongodash/initialization).

The examples are ES modules. In a CommonJS file, put the code into an `async` function.

<br>

## Reactive Tasks

```typescript
import { reactiveTask, startReactiveTasks } from 'mongodash';

// Runs for every new or changed user, and once for the users that already exist
await reactiveTask({
    task: 'on-user-change',
    collection: 'users',
    handler: async ({ docId }) => {
        console.log('User changed:', docId);
    }
});

// Call it once, after you have registered all tasks
await startReactiveTasks();
```
See detailed description [here](https://vaclavobornik.github.io/mongodash/reactive-tasks).

<br>

## cronTask
```typescript
import { cronTask } from 'mongodash';

await cronTask('my-task-id', '5m 20s', async () => {
  
    console.log('Hurray the task is running!');

});
```
See detailed description and more cron tasks methods [here](https://vaclavobornik.github.io/mongodash/cron-tasks).

<br>

## withLock

```typescript
import { withLock } from 'mongodash';

await withLock('my-lock-id', async () => {
  
  // only one callback with this key runs at a time, on all your instances
  const data = await loadFromDatabase();
  data.counter += 1;
  await saveToDatabase(data);
  
});
```
See detailed description [here](https://vaclavobornik.github.io/mongodash/with-lock).

<br>

## withTransaction
```typescript
import { withTransaction, getCollection } from 'mongodash';

const createdDocuments = await withTransaction(async (session) => {
    
  const myDocument1 = { value: 1 };
  const myDocument2 = { value: 2 };
  
  const collection = getCollection('myCollection');
  await collection.insertOne(myDocument1, { session });
  await collection.insertOne(myDocument2, { session });
  
  return [myDocument1, myDocument2];
});
```
See detailed description [here](https://vaclavobornik.github.io/mongodash/with-transaction).

<br>

## getCollection
```typescript
import { getCollection } from 'mongodash';

const myCollection = getCollection('myCollectionName');
```
See detailed description [here](https://vaclavobornik.github.io/mongodash/getters).

<br>

## getMongoClient
```typescript
import { getMongoClient } from 'mongodash';

const mongoClient = getMongoClient();
```
See detailed description [here](https://vaclavobornik.github.io/mongodash/getters).

<br>

## processInBatches

```typescript
import { getCollection, processInBatches } from 'mongodash';

await processInBatches(
    getCollection('users'), 
    { status: 'active' }, 
    async (user) => {
        // Transform user data
        return {
            updateOne: {
                filter: { _id: user._id },
                update: { $set: { processed: true } }
            }
        };
    },
    async (batchOps) => {
        // Execute batch
        await getCollection('users').bulkWrite(batchOps);
    }
);
```
See detailed description [here](https://vaclavobornik.github.io/mongodash/process-in-batches).

<br>

## Dashboard

![Dashboard Screenshot](docs/assets/dashboard.png)

```typescript
import express from 'express';
import { serveDashboard } from 'mongodash';
import { requireAdmin } from './auth'; // your own login check

const app = express();

app.use('/dashboard', requireAdmin, async (req, res, next) => {
    // Check if Mongodash handled the request
    const handled = await serveDashboard(req, res);
    if (!handled) {
        next();
    }
});

app.listen(3000);
```

**The dashboard has no login of its own.** Always put it behind the login check of your application. Anyone who can open it can read your tasks and run them again.

The dashboard also has an HTTP API. The package contains its OpenAPI document: `node_modules/mongodash/dist/openapi.json`.

See detailed description [here](https://vaclavobornik.github.io/mongodash/dashboard).

<br>

## getPrometheusMetrics

Install `prom-client` or `@prometheus-io/client` and turn monitoring on with `monitoring: { enabled: true }` in the `init` options.

```typescript
import { getPrometheusMetrics } from 'mongodash';

app.get('/metrics', async (req, res) => {
    const registry = await getPrometheusMetrics();
    if (!registry) {
        // monitoring is off, or startReactiveTasks() has not been called yet
        res.status(503).end();
        return;
    }
    res.set('Content-Type', registry.contentType);
    res.end(await registry.metrics());
});
```
See detailed description [here](https://vaclavobornik.github.io/mongodash/reactive-tasks/monitoring).

<br>

## Contributing

### Running the test suite locally

The test suite talks to a real MongoDB — a replica set is required for
change-stream-backed features (reactive tasks, transactions). The quickest
way to get one running is Docker:

```bash
docker run -d --name mongodash-test-mongo -p 27017:27017 \
    mongo:7 --replSet rs0 --bind_ip_all

# Wait a moment, then initiate the replica set:
docker exec mongodash-test-mongo mongosh --quiet --eval \
    "rs.initiate({_id:'rs0',members:[{_id:0,host:'127.0.0.1:27017'}]})"
```

Then install, build and run the suite:

```bash
npm ci
npm run build
npm test
```

The export checks need the built package. For a first quick run, `npm run test:simple` is enough.

By default the tests connect to `127.0.0.1:27017` and every Jest worker uses
its own database. To use another replica set, set `MONGODB_URI`. All workers
then share that one database, so run Jest serially:

```bash
MONGODB_URI='mongodb://127.0.0.1:27017/mongodashTesting?replicaSet=rs0' \
    npm run test:simple -- --runInBand
```

### Useful scripts

| Command | What it does |
| :--- | :--- |
| `npm test` | Full suite: lint, coverage, export checks (needs a build). |
| `npm run test:simple` | Jest only (fastest inner loop). |
| `npm run test:watch` | Jest watch mode with coverage. |
| `npm run test:lint` | ESLint. |
| `npm run test:ts` | Type-check both `src/` and `test/`. |
| `npm run test:types` | Type-check an example app against the packed library with every supported driver line. |
| `npm run docs:dev` | Run the VitePress docs on `localhost:5173`. |
| `npm run test:stryker` | Mutation testing (slow — run before major releases). |

### Reporting issues

File issues at https://github.com/VaclavObornik/mongodash/issues. Include
the Node version, MongoDB server version, and a minimal reproduction.
