# Getting Started

## 1. Connect to the Database

```typescript
import { init } from 'mongodash';

await init({
    uri: 'mongodb://localhost:27017/my-app'
});
```

Reactive tasks need a replica set. For local development, one member is enough. With Docker:

```bash
docker run -d --name my-mongo -p 27017:27017 mongo:8 --replSet rs0

# Wait some seconds, then:
docker exec my-mongo mongosh --quiet --eval \
    "rs.initiate({ _id: 'rs0', members: [{ _id: 0, host: '127.0.0.1:27017' }] })"
```

## 2. Define a Task

Say which documents the task is for, and what to do with them:

```typescript
import { reactiveTask } from 'mongodash';

await reactiveTask({
    task: 'sync-user-to-crm', // a name of your choice, a different one for every task
    collection: 'users',

    // Optional: only documents that match this query (as in find())
    filter: { status: 'active' },

    // Optional: run again only when one of these fields changes
    watchProjection: { name: 1, email: 1 },

    handler: async (context) => {
        const user = await context.getDocument();

        // Creates the contact or updates it, so a second run does no harm
        await crm.saveContact(user._id, { name: user.name, email: user.email });
    }
});
```

The task runs for every new user, and again when the name or the e-mail changes. Several tasks can watch the same collection. For all options, see [Configuration](./configuration.md).

> [!WARNING]
> - **A new task also runs for all documents that already exist** and match the `filter`. To leave the old ones out, add a condition with a fixed date, for example `createdAt: { $gte: new Date('2026-01-01') }`. [Do not use the current time](./guides.md#a-filter-must-stay-the-same) here.
> - **The handler can run more than once for one document**: after a change of a watched field, after an error and after a crash. See [Delivery guarantees](./guides.md#delivery-guarantees).
> - **Does the handler change its own document?** Then read [this part](./guides.md#a-handler-that-changes-its-own-document) first. Such a task can start itself again and again.

## 3. Start the Tasks

Start them once, after you have registered all of them:

```typescript
import { startReactiveTasks } from 'mongodash';

await startReactiveTasks();
```

See also the [rules for starting and stopping](./guides.md#starting-and-stopping).

## 4. Before Production

Go through the [checklist](./production.md).
