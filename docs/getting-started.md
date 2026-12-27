---
description: Start MongoDB, write one file, and watch a reactive task handle an order. Then kill an instance and see another one take over.
---

# Quickstart

In about five minutes you will have a task that reacts to orders, and you will have seen what happens when a process dies. You need Node.js 20 or newer and Docker, which has to be running. The commands are for bash or zsh.

## Start MongoDB

Mongodash learns about new and changed documents from MongoDB itself. MongoDB reports them only when it runs as a replica set, which is a group of servers with a shared list of all changes. A group of one server is enough:

```bash
docker run -d --name shop-mongo -p 27017:27017 mongo:8 --replSet rs0
```

If Docker says that the port 27017 is already in use, another MongoDB is running on your computer. Stop it for this quickstart.

The server needs a few seconds to start. Then turn it into a replica set:

```bash
docker exec shop-mongo mongosh --quiet --eval "rs.initiate({ _id: 'rs0', members: [{ _id: 0, host: '127.0.0.1:27017' }] }).ok"
```

This prints `1`. If you get a connection error, wait a moment and repeat the command.

## Install the packages

```bash
mkdir shop && cd shop && npm init -y && npm install mongodash mongodb
```

With Node.js older than 22.24, install `mongodb@7` instead of `mongodb`.

## Write a task

Save this as `shop.mjs`:

```typescript
import { init, reactiveTask, startReactiveTasks } from 'mongodash';

// Mongodash reports what it does through onInfo. It is off here, so that you see only your own lines.
await init({ uri: 'mongodb://127.0.0.1:27017/shop', onInfo: () => {} });

await reactiveTask({
    task: 'send-invoice',
    collection: 'orders',
    filter: { paidAt: { $ne: null } },
    watchProjection: { paidAt: 1 },
    handler: async ({ getDocument }) => {
        const order = await getDocument();
        console.log(`Invoice for order ${order.number}`);
    },
});

await startReactiveTasks();
console.log('Waiting for orders');
```

Start it and leave it running. It prints `Waiting for orders`:

```bash
node shop.mjs
```

## Save an order

Open a second terminal and store a paid order. This command does not use your app at all:

```bash
docker exec shop-mongo mongosh shop --quiet --eval "db.orders.insertOne({ number: 1, paidAt: new Date() })"
```

About a second later, the first terminal shows the work of your handler:

```text
Waiting for orders
Invoice for order 1
```

Now store an order that is not paid yet. Nothing happens, because it does not match the `filter`:

```bash
docker exec shop-mongo mongosh shop --quiet --eval "db.orders.insertOne({ number: 2 })"
```

When somebody pays it, it gets its invoice too:

```bash
docker exec shop-mongo mongosh shop --quiet --eval "db.orders.updateOne({ number: 2 }, { \$set: { paidAt: new Date() } })"
```

## Kill an instance

Open a third terminal in the folder `shop` and run `node shop.mjs` there as well. You now have two instances of your app. Stop the first one with Ctrl+C, and store another order immediately:

```bash
docker exec shop-mongo mongosh shop --quiet --eval "db.orders.insertOne({ number: 3, paidAt: new Date() })"
```

At this moment nobody is planning tasks, because the first instance was the leader. Within about 40 seconds, the second instance notices that, takes over and prints:

```text
Waiting for orders
Invoice for order 3
```

The order was stored while nobody was looking, and its invoice was not lost.

Everything that Mongodash knows is in your database. There is one record for each order:

```bash
docker exec shop-mongo mongosh shop --quiet --eval "db.orders_tasks.find({}, { _id: 0, task: 1, status: 1, attempts: 1 })"
```

```text
[
  { task: 'send-invoice', status: 'completed', attempts: 1 },
  { task: 'send-invoice', status: 'completed', attempts: 1 },
  { task: 'send-invoice', status: 'completed', attempts: 1 }
]
```

When you are done, remove the container with `docker rm -f -v shop-mongo`.

## What to read next

- [How reactive tasks work](./reactive-tasks/core-concepts.md) explains what you have just seen, step by step.
- [Write a safe handler](./reactive-tasks/handlers.md) has the rules for real work, such as sending a real invoice.
- [Recipes](./recipes.md) contains complete solutions to copy.

If a coding agent writes your code, [tell it where the documentation is](./ai-agents.md).
