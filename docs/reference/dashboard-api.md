---
description: The five requests behind the dashboard, with their fields, responses, errors, security rules and headers, for scripts and your own admin page.
---

# Dashboard HTTP API

[`serveDashboard()`](../dashboard.md) answers five requests with JSON. The dashboard page uses them, and so can a script, your own admin page or a coding agent. They are part of the public API of Mongodash.

| Request | Does |
| :--- | :--- |
| `GET /api/reactive/list` | [lists the records of reactive tasks](#list-reactive-tasks) |
| `POST /api/reactive/retry` | [runs reactive tasks again](#retry-reactive-tasks) |
| `GET /api/cron/list` | [lists cron tasks](#list-cron-tasks) |
| `POST /api/cron/trigger` | [starts a cron task](#start-a-cron-task) |
| `GET /api/info` | [counts the records of every task](#get-an-overview) |

The paths start after your mount path. If the dashboard is at `/dashboard`, this command retries all failed tasks with the name `send-invoice`. The API has no login of its own, so the command also has to pass the login check of your app, in this case HTTP Basic auth:

```bash
curl -X POST https://shop.example.com/dashboard/api/reactive/retry \
    -u "$ADMIN_LOGIN" \
    -H 'Content-Type: application/json' \
    -d '{ "task": "send-invoice", "status": "failed" }'
```

The response is `{"modifiedCount":3}`. The API knows only the tasks that are registered in the process that answers, and it needs `init()`. `HEAD` works like `GET`, but the response has no body. In code of the same app, call [`retryReactiveTasks()`](../reactive-tasks/management.md) directly.

## Use the OpenAPI file

The package contains an [OpenAPI 3.1](https://spec.openapis.org/oas/v3.1.0) description of these requests, `node_modules/mongodash/dist/openapi.json`. It has every field, response and error. You can generate a client from it, show it in a tool such as Swagger UI, or give it to an agent that should call the API. The build generates it from the same definition that checks the requests, so it always fits the installed version.

Set the server variable `mountPath` to your mount path. The default is `/dashboard`. In an ES module, read the file like this:

```typescript
import { readFileSync } from 'node:fs';

const file = new URL('../openapi.json', import.meta.resolve('mongodash'));
const openApiDocument = JSON.parse(readFileSync(file, 'utf8'));
```

In CommonJS the path is `path.join(path.dirname(require.resolve('mongodash')), '../openapi.json')`. `require('mongodash/dist/openapi.json')` fails, because the package does not export the file.

## Serve only the API

With `ui: false`, `serveDashboard()` answers only the five requests and returns `false` for everything else:

```typescript
app.use('/tasks', requireAdmin, async (req, res, next) => {
    const handled = await serveDashboard(req, res, { ui: false });
    if (!handled) next();
});
```

This also makes mistakes visible. With the page on, a mistyped path such as `/api/reactive/lst`, or a `GET` of a `POST` request, gets the HTML of the page with the status `200`. With `ui: false`, your app answers it with its own `404`.

## List reactive tasks

`GET /api/reactive/list` returns one page of [task records](../reactive-tasks/core-concepts.md#the-task-record). A record must match all the parameters that you send, and without any the list has all records.

| Parameter | Selects records |
| :--- | :--- |
| `task` | with this task name. An unknown name is a `400`. |
| `collection` | whose source collection has this name. |
| `status` | with this status. |
| `errorMessage` | whose last error contains this text, in upper or lower case. |
| `hasError` | with a last error (`true`) or without one (`false`). |
| `sourceDocId` | of this source document. |
| `_id` | with this id of the task record. |
| `limit` | At most this many. Default `50`, from `1` to `500`. |
| `skip` | Leaves out this many from the start. Default `0`. |

For `task`, `status` and `_id` you can repeat the parameter to select one of several values. `status` also accepts them in one string, `status=failed,pending`. The values are `pending`, `processing`, `processing_dirty`, `completed` and `failed`. A task that is running and will run once more has the status `processing_dirty`, and `status=processing` does not find it.

`errorMessage` is plain text, unlike in [`getReactiveTasks()`](../reactive-tasks/management.md#select-tasks), where it is a regular expression. A text of more than about 16 kB is refused.

Write `sourceDocId` as the list shows it. A string in the form of a number, an ObjectId, a UUID or an ISO date also finds an id of that type. Ids of other types, such as objects, are not found.

The list ignores an unknown parameter and a blank value, and a `status` that does not exist selects nothing. A `limit` or `skip` outside the allowed range becomes the nearest allowed value. `limit=0` means the default of 50, whereas in `getReactiveTasks()` it means all records.

The list is sorted by the time of the next run, the earliest first, with the tasks without a planned run last. You cannot change this order. All data is read from the primary of the replica set.

```json
{
    "items": [
        {
            "_id": "6b30df44087b07328ee26d84",
            "task": "send-invoice",
            "sourceDocId": "order-123",
            "status": "pending",
            "attempts": 1,
            "nextRunAt": "2026-12-27T09:50:07.573Z",
            "dueAt": "2026-12-27T09:49:57.406Z",
            "createdAt": "2026-12-27T09:49:56.406Z",
            "updatedAt": "2026-12-27T09:49:56.406Z",
            "startedAt": "2026-12-27T09:49:57.564Z",
            "firstErrorAt": "2026-12-27T09:49:57.573Z",
            "lastError": "The invoice service answered 503",
            "lastFinalizedAt": "2026-12-27T09:49:57.573Z",
            "executionHistory": [
                { "at": "2026-12-27T09:49:57.573Z", "status": "failed", "durationMs": 9, "error": "The invoice service answered 503" }
            ]
        }
    ],
    "total": 1,
    "limit": 50,
    "offset": 0,
    "stats": { "statuses": [{ "_id": "completed", "count": 12 }, { "_id": "pending", "count": 1 }], "errorCount": 1 }
}
```

`total` is the number of matching records on all pages. `stats` counts the records for the same filter without `status`, `errorMessage` and `hasError`, and a status without records is missing there. A record can also have `completedAt` and `lastSuccess`. `executionHistory` has the last runs, the newest one at the end. Internal fields of a record are left out.

A 64-bit number in `sourceDocId` that is too large for JavaScript, above 2^53, is a string with its digits.

## Retry reactive tasks

`POST /api/reactive/retry` plans the selected tasks to run again immediately, including completed ones. [What a retry does](../dashboard.md#what-a-retry-does) is the same as for the button of the dashboard.

The JSON body takes the same fields as the list, without `limit` and `skip`. `task`, `status` and `_id` can be a list. The response is `{ "modifiedCount": 3 }`, the number of tasks that will run, and it does not wait for the runs.

```json
{ "task": ["send-invoice", "sync-stock"], "status": "failed", "errorMessage": "503" }
```

A retry never selects more tasks than you asked for, so it is stricter than the list. An unknown field, a blank value (`""` or `null`) and a `status` that does not exist are a `400` with a message that names the mistake, and no task runs. An unknown `collection` is not an error. It selects nothing, and `modifiedCount` is `0`.

An empty body is also a `400`. To run **every** reactive task again, including the completed ones, say so with `{ "all": true }`. Together with a filter, `all` is a `400`.

## List cron tasks

`GET /api/cron/list` returns one page of the cron tasks, the earliest next run first. `filter` selects the tasks whose id contains this text, in upper or lower case. `limit` and `skip` work as in the [list of reactive tasks](#list-reactive-tasks).

```json
{
    "items": [
        {
            "_id": "daily-report",
            "status": "idle",
            "nextRunAt": "2026-12-28T03:00:00.000Z",
            "runImmediately": false,
            "lockedTill": null,
            "lastRun": { "startedAt": "2026-12-27T03:00:00.908Z", "finishedAt": "2026-12-27T03:00:01.213Z", "error": null, "durationMs": 305 },
            "lastRuns": [
                { "startedAt": "2026-12-27T03:00:00.908Z", "finishedAt": "2026-12-27T03:00:01.213Z", "error": null, "durationMs": 305 }
            ],
            "isRegistered": true
        }
    ],
    "total": 1,
    "limit": 50,
    "offset": 0
}
```

The status is `running`, `scheduled` (somebody has started it by hand and it has not begun yet), `failed` (the last run failed) or `idle`. `lastRuns` has at most five runs, the newest first. In a run, `finishedAt` is `null` while the task runs, or if its process ended before the run did.

## Start a cron task

`POST /api/cron/trigger` with the body `{ "taskId": "daily-report" }` runs a cron task as soon as possible, whatever its schedule says. The response `{ "success": true }` does not wait for the run. A task that is running runs once more afterwards.

If no cron task with this id is stored in the database, the response is a `404`. A task that only another process has registered is found, and that process runs it. An id that no process registers any more is also found, because Mongodash does not delete cron tasks. The response is then `200`, but nothing runs.

## Get an overview

`GET /api/info` returns what the dashboard shows on its left side:

```json
{
    "databaseName": "shop",
    "reactiveTasks": [
        {
            "name": "send-invoice",
            "collection": "orders",
            "stats": { "success": 12, "failed": 0, "processing": 0, "pending": 1, "error": 1 }
        }
    ],
    "cronTasks": [{ "id": "daily-report", "status": "idle", "lastRunError": null, "nextRunAt": "2026-12-28T03:00:00.000Z" }]
}
```

In `stats`, `success` counts the status `completed`, `processing` includes `processing_dirty`, and `error` counts the records that have a last error, whatever their status is. The list of cron tasks ends after 1000 tasks. `lastRunError` is missing for a task that has not run yet.

## Errors

Every error is an object with one string: `{ "error": "Task 'send-invoce' not found in registry." }`.

| Status | When |
| :--- | :--- |
| `400` | A wrong value, an unknown task name, a body that is not JSON, or a retry without a filter. |
| `403` | A browser sent a `POST` from [a page on another site](#requests-from-other-sites). |
| `404` | The cron task to start does not exist. |
| `413` | The body is larger than 1,000,000 bytes. |
| `415` | A `POST` without the header `Content-Type: application/json`. |
| `500` | Anything else, for example the database does not answer or `init()` was not called. |

For a `500` the text is always `Internal server error`. The original error goes to [`onError`](../error-handling.md).

The limit of `413` applies when `serveDashboard()` reads the body itself. A body parser that runs before it has its own limit.

## Requests from other sites

The two `POST` requests change something. A page on another site must not be able to send them with the login of your user, so they have two rules:

- The body is JSON and the request has the header `Content-Type: application/json`. Anything else gets a `415`. This stops HTML forms, and for all other requests the browser first asks your app for permission (CORS).
- A request that the browser marks as coming from another site (`Sec-Fetch-Site: cross-site`) gets a `403`, unless your app has set `Access-Control-Allow-Origin` on `res` to exactly the origin of that page before it calls `serveDashboard()`. `*` is not enough. In 2.x it was.

| Sender | Result |
| :--- | :--- |
| The dashboard page, including behind a proxy or under a sub-path | works |
| A script or a server with the JSON header, such as `curl` | works |
| Your page on another subdomain or port of the same site | works if your app allows its origin with CORS |
| A page on another site | works if your app allows exactly its origin with CORS |

To allow one of your own pages, put the CORS middleware before the dashboard and before your login check, because the browser asks for permission without the login:

```typescript
app.use('/dashboard', cors({ origin: 'https://admin.example.com', credentials: true }), requireAdmin, async (req, res, next) => {
    const handled = await serveDashboard(req, res);
    if (!handled) next();
});
```

> [!WARNING]
> Do not use `cors()` without options for this path, and no option that accepts every origin, such as `origin: true`. With `origin: true` and `credentials: true`, any site can act with the login of your user. With `cors()` alone, any site can read your tasks if only the network protects the dashboard, and over plain HTTP it can also change them, because browsers send `Sec-Fetch-Site` only over HTTPS and to `localhost`.

If a reverse proxy adds the CORS headers, `serveDashboard()` cannot see them and answers `403`. Set the header in your app too, with `res.setHeader('Access-Control-Allow-Origin', 'https://admin.example.com')` before the call. Then remove it from the proxy for the two `POST` requests, because browsers refuse a response that has the header twice. If the proxy itself answers the `OPTIONS` request of the browser, keep the header there.

These rules do not replace [the login check](../dashboard.md#protect-it).

## Headers

| Header | On |
| :--- | :--- |
| `X-Content-Type-Options: nosniff` | every response |
| `X-Frame-Options: SAMEORIGIN` | every response, unless `frameAncestors` is set |
| `Content-Security-Policy: frame-ancestors 'self' ...` | every response, if `frameAncestors` is a list |
| `Cache-Control: no-store` | responses of the API |
| `Cache-Control: no-cache` | the page and its files, unless your app has set another value |

With `frameAncestors: 'any'`, or if your app has set `X-Frame-Options` or a policy with `frame-ancestors` before the call, the dashboard adds no header about frames. A `Content-Security-Policy` of your app without `frame-ancestors` stays as it is, and a list in `frameAncestors` is sent next to it as a second policy.

## OperationalTaskController

The package exports the class that does the work behind the API, but new code should not need it. The HTTP API and the functions for [reactive tasks](../reactive-tasks/management.md) and [cron tasks](../cron-tasks.md#control-the-runs) do the same and check more. The constructor needs the scheduler, which is exported only as the internal `_scheduler`. The class does not apply the rules for other sites and ignores unknown fields, and its `retryReactiveTasks({})` runs every task again.

| Method | Returns the same as |
| :--- | :--- |
| `getReactiveTasks(filter)` | `GET /api/reactive/list` |
| `retryReactiveTasks(filter)` | `POST /api/reactive/retry` |
| `getCronTasks({ filter, limit, skip, sort })` | `GET /api/cron/list`, and `sort` works only here |
| `triggerCronTask({ taskId })` | `POST /api/cron/trigger` |
| `getInfo()` | `GET /api/info` |
