---
description: The idea behind reactive tasks, their three parts, and what follows from the fact that a task is a rule about your data.
---

# Reactive tasks

A reactive task is a rule about your documents, and Mongodash does the work that keeps it true. "Every paid order has an invoice." "Every active user is in the CRM with the current e-mail address." "Every uploaded photo has a thumbnail." You write the rule once. Your app then only saves its data, and the work follows from it.

## The three parts of a rule

```typescript
import { reactiveTask } from 'mongodash';

await reactiveTask({
    task: 'sync-user-to-crm',
    collection: 'users',

    filter: { status: 'active' },
    watchProjection: { name: 1, email: 1 },
    handler: async ({ getDocument }) => {
        const user = await getDocument();
        await crm.saveContact(user._id, { name: user.name, email: user.email }, { timeout: 10_000 });
    },
});
```

The `filter` says which documents the rule is for. It is a query as in `find()`. The task above is about active users and nobody else. When a user becomes inactive, nothing runs, and the contact in the CRM stays as it is.

The `watchProjection` says which fields matter. When the name or the e-mail address changes, the task runs again. A change to `lastLogin` starts nothing. Without a `watchProjection`, every change to the document counts.

The `handler` makes the rule true for one document. It gets the current document from `getDocument()` and does the work that this document needs. If the document no longer matches the rule by then, `getDocument()` throws and the run ends without any work.

## Think in states, not in events

A message queue delivers a list of events, and each of them must be handled. A reactive task looks at the document as it is now and asks one question: has the work been done for this state?

<Diagram name="changes-to-runs">

![Three quick changes lead to one run. A change during the run leads to one more run. A change to a field that is not watched leads to none.](../diagrams/changes-to-runs.svg)

1. Your app changes a document three times in quick succession.
2. The task waits until the watched fields have not changed for one second. This wait is the `debounce`.
3. The handler runs once and sees the last state.
4. The document changes again while the handler works.
5. When the first run has ended, the handler runs once more, so the last state is never left out.
6. A field that the task does not watch changes. Nothing runs.

</Diagram>

A new rule also applies to the documents that already exist. When you deploy a task for the first time, Mongodash goes through the collection and runs the task for every document that matches. For a CRM that is what you want. For invoices it is not, so give such a filter a fixed date: `paidAt: { $gte: new Date('2026-01-01') }`.

For each document, Mongodash remembers the watched values that it has handled. After a crash, a deploy or an outage it compares them with the documents and runs what is missing. A user who becomes inactive and later active again, with the same name and e-mail address, starts nothing, because this state has been handled.

If the handler fails, the task is tried again. By default it gives up after 5 attempts in about 2.5 minutes and waits as `failed`, so give it [more time](./policy-retry.md) if it depends on another service.

A deleted document starts nothing, because the rule is about documents that exist. Steps that a document went through too quickly are not seen either. If you need every step or a deletion, [store it as a document of its own](../recipes.md).

Mongodash repeats the work when it cannot be sure that the work was done. If a process dies after it has sent the e-mail and before that is stored, the handler runs a second time. Your handler must be ready for this, and [Write a safe handler](./handlers.md) shows how.

## Compared with a message queue

With a queue, your app does two things: it saves the order, and it sends a message. If the process dies between the two, the order is paid and nobody ever learns about it. The usual solution is an outbox: the app stores the message next to the order, and another process sends it.

A reactive task has no second step. The saved order itself starts the work, so there is no gap between the two. You also run no other server, and developers need only MongoDB on their own machines.

A queue is the better choice for work that has no document behind it, for a strict order of messages, for priorities, and for a rate limit across all instances. [When to use Mongodash](../when-to-use.md) compares the options.

## Where to go from here

Read these in order when you build your first task:

1. [Quickstart](../getting-started.md): a running task in five minutes.
2. [How reactive tasks work](./core-concepts.md): leader, workers, and what is stored.
3. [Choose documents and changes](./filters.md): the `filter` and the `watchProjection` in detail.
4. [Write a safe handler](./handlers.md): second runs, time limits, transactions.
5. [Retry failed runs](./policy-retry.md): how often and for how long.
6. [Go to production](../production.md): the checklist before the first deploy.

After the first deploy, [Change a deployed task](./evolution.md) says what runs again when you edit a task, and [Find and retry tasks](./management.md) helps with failed ones.
