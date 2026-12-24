## [3.0.0](https://github.com/VaclavObornik/mongodash/compare/v2.12.1...v3.0.0) (2026-12-25)

Read the [upgrade guide](https://vaclavobornik.github.io/mongodash/upgrade-3)
first. It has the steps, and says for each breaking change who is affected and
what to write instead. It is also in the package:
`node_modules/mongodash/docs/upgrade-3.md`.

Upgrade to the newest 2.12 before. Then 2.12 and 3.0 can run at the same time
during the deploy, and you can go back to 2.12. Do not raise a `handlerVersion`
[in this deploy](https://vaclavobornik.github.io/mongodash/upgrade-3#rolling-deploy).

### Breaking changes

Reactive tasks:

- **[The regular cleanup deletes old task records.](https://vaclavobornik.github.io/mongodash/upgrade-3#the-regular-cleanup-runs)**
  It never ran in 2.x, because of a bug. The first one runs 24 hours after the
  first start of 3.0.
- **[The `filter` is a query, exactly as in `find()`.](https://vaclavobornik.github.io/mongodash/upgrade-3#a-filter-is-a-find-query)**
  An aggregation expression goes inside `$expr`, where `$rand` and
  `$$USER_ROLES` are refused. An empty list, such as `{ $and: [] }`, a promise
  and an invalid date are refused too.
- [Ranges, arrays and paths through arrays](https://vaclavobornik.github.io/mongodash/upgrade-3#some-queries-select-other-documents)
  in a `filter` can select other documents than in 2.x.
- [A `watchProjection`](https://vaclavobornik.github.io/mongodash/upgrade-3#a-watchprojection-must-watch-fields)
  with a constant, such as `{ address: { city: 1 } }`, with overlapping keys,
  or with the time or chance is refused.
- [Unknown and wrong options](https://vaclavobornik.github.io/mongodash/upgrade-3#wrong-options-are-refused)
  of a task are refused, and so are views and time-series collections. With
  `maxAttempts: null`, a task has the default of 5 attempts, not one.
- [A run that never finished](https://vaclavobornik.github.io/mongodash/upgrade-3#a-run-that-never-finished-counts-as-an-attempt)
  uses up an attempt, and without attempts the task is `failed`.
- [A retry by hand](https://vaclavobornik.github.io/mongodash/upgrade-3#a-retry-by-hand-gives-a-task-all-its-attempts)
  and a new `handlerVersion` give a task all its attempts again.
- [The pause of `throttleAll()`](https://vaclavobornik.github.io/mongodash/upgrade-3#throttleall-holds-when-the-handler-throws)
  holds when the handler throws.
- [A wrong value in `deferCurrent()` and `throttleAll()`](https://vaclavobornik.github.io/mongodash/upgrade-3#wrong-values-in-defercurrent-and-throttleall)
  throws an error.
- [A change of the document during a run](https://vaclavobornik.github.io/mongodash/upgrade-3#a-change-during-a-run-ends-its-deferral)
  ends the deferral of that run.
- [`getDocument()`](https://vaclavobornik.github.io/mongodash/upgrade-3#getdocument-ignores-some-options)
  ignores `sort`, `skip`, `limit`, `readPreference` and `readConcern`.
- [`retryReactiveTasks()`](https://vaclavobornik.github.io/mongodash/upgrade-3#retryreactivetasks-refuses-a-query-that-is-not-exact)
  refuses an unknown field, an `undefined` value and an unknown status, instead
  of running more tasks than you wrote down.
- [Lists of tasks](https://vaclavobornik.github.io/mongodash/upgrade-3#finished-tasks-come-last-in-a-list)
  show the finished tasks last, and refuse an unknown status, an operator as the
  status, and a `hasError` that is not `true` or `false`.
- [A client from another major version of `mongodb`](https://vaclavobornik.github.io/mongodash/upgrade-3#a-client-from-mongoose-or-another-package),
  for example the one of mongoose, is refused.

Cron tasks:

- [`stopCronTasks()`](https://vaclavobornik.github.io/mongodash/upgrade-3#stopcrontasks-returns-a-promise)
  returns a promise that waits for the running tasks, and rejects each
  `runCronTask()` that has not started.
- [`runCronTask()` inside a cron task](https://vaclavobornik.github.io/mongodash/upgrade-3#runcrontask-inside-a-cron-task-is-always-refused)
  is always rejected.
- [`cronTask()`](https://vaclavobornik.github.io/mongodash/upgrade-3#crontask-refuses-a-wrong-id-or-a-wrong-task)
  refuses the id `null`, `undefined` or an object, the same id twice, and a task
  that is not a function.
- [An interval function that returns the same past date again](https://vaclavobornik.github.io/mongodash/upgrade-3#an-interval-function-that-returns-a-past-date)
  repeats the task after 5 seconds, not 5 times a second.
- [`triggerCronTask`](https://vaclavobornik.github.io/mongodash/upgrade-3#triggercrontask-is-gone)
  is gone; `scheduleCronTaskImmediately` does the same.
- [`getCronTasksList()`](https://vaclavobornik.github.io/mongodash/upgrade-3#getcrontaskslist-sorts-only-by-some-fields)
  refuses a sort by a field that cannot be sorted.

Both kinds of tasks:

- [`init()`](https://vaclavobornik.github.io/mongodash/upgrade-3#init-refuses-wrong-options)
  refuses unknown options, values that cannot work, and a client with the write
  concern `w: 0`.
- [A task caller](https://vaclavobornik.github.io/mongodash/upgrade-3#a-caller-must-call-the-task-and-return-its-promise)
  does not decide the result of a task any more, and one that skips the task is
  an error.
- [A task filter](https://vaclavobornik.github.io/mongodash/upgrade-3#a-task-filter-must-answer-at-once)
  that returns a promise is refused.
- [Durations](https://vaclavobornik.github.io/mongodash/upgrade-3#durations)
  that 2.x read only in part, such as `'1M'`, `'1,5h'` and `'1h30'`, are
  refused.
- [A cron expression](https://vaclavobornik.github.io/mongodash/upgrade-3#cron-expressions-need-all-fields)
  with fewer than 5 fields is refused; an empty one meant every minute.
- [`cronExpressionParserOptions.tz`](https://vaclavobornik.github.io/mongodash/upgrade-3#one-time-zone-for-all-cron-expressions)
  counts for the cleanup interval and the retry policy `cron` too.
- [`onError`](https://vaclavobornik.github.io/mongodash/upgrade-3#errors-and-reports)
  always gets an `Error`; another thrown value is in its `cause`.
- [`onInfo`](https://vaclavobornik.github.io/mongodash/upgrade-3#oninfo-gets-fewer-events)
  gets one event for each start, stop and interruption, not two or three. The
  events of reactive tasks have the name of the task, and
  `CODE_REACTIVE_TASK_FAILED` says with `status` whether the task runs again.

Locks and transactions:

- [`withLock()`](https://vaclavobornik.github.io/mongodash/upgrade-3#withlock-refuses-values-that-cannot-protect-anything)
  refuses the keys `undefined`, `null` and plain objects, a wrong `expireIn`,
  and waiting times that are not numbers.
- [`registerPostCommitHook()`](https://vaclavobornik.github.io/mongodash/upgrade-3#registerpostcommithook-refuses-the-result-of-a-call)
  throws when the hook is not a function, and the transaction is rolled back.
- [`withTransaction()`](https://vaclavobornik.github.io/mongodash/upgrade-3#a-closed-client-rejects-withtransaction)
  rejects when the client is closed before the commit.

Metrics:

- [Monitoring](https://vaclavobornik.github.io/mongodash/upgrade-3#monitoring-is-off-until-you-turn-it-on)
  is off until you set `monitoring.enabled: true`.
- [The counters in the `cluster` mode](https://vaclavobornik.github.io/mongodash/upgrade-3#counters-do-not-start-from-0-any-more)
  are totals in the database that never go down.
- [The gauges for the change stream lag and the last reconciliation](https://vaclavobornik.github.io/mongodash/upgrade-3#gauges-without-a-value-are-missing)
  are missing until their value is known, and the lag goes up to about 20
  seconds while nothing is written.
- [`@prometheus-io/client`](https://vaclavobornik.github.io/mongodash/upgrade-3#which-prometheus-client-is-used)
  wins over `prom-client` when both are installed.

Dashboard:

- [Only a page on the same origin](https://vaclavobornik.github.io/mongodash/upgrade-3#only-the-same-origin-can-show-the-page-in-a-frame)
  can show the dashboard in a frame, unless you set `frameAncestors`.
- [`Access-Control-Allow-Origin: *`](https://vaclavobornik.github.io/mongodash/upgrade-3#a-command-from-another-site-needs-its-exact-origin)
  no longer lets another site send commands.
- [The HTTP API](https://vaclavobornik.github.io/mongodash/upgrade-3#the-api-is-stricter-and-returns-fewer-fields)
  returns only the documented fields, gives a large int64 id as a text, and
  answers a retry with an unknown status with `400`.

Package and types:

- [The MongoDB driver](https://vaclavobornik.github.io/mongodash/upgrade-3#what-3-0-needs)
  must be 4.9 or newer, and `engines` declares Node.js 20.
- [The testing helpers](https://vaclavobornik.github.io/mongodash/upgrade-3#typescript-and-tests)
  are only in `mongodash/testing`.
- [`getPrometheusMetrics()`](https://vaclavobornik.github.io/mongodash/upgrade-3#typescript-and-tests)
  returns the type `PrometheusRegistry`, and `CODE_REACTIVE_TASK_UNKNOWN_OPTIONS`
  is gone.

Stored data, only for scripts that read it:

- [The state of the planner](https://vaclavobornik.github.io/mongodash/upgrade-3#smaller-changes) is in the document
  `_mongodash_planner_state`, and
  [the saved metrics](https://vaclavobornik.github.io/mongodash/upgrade-3#counters-do-not-start-from-0-any-more)
  in `reactive_tasks_metrics_registry` have another form.

### New features

- A `filter` accepts more query operators, such as `$elemMatch`, `$mod`, `$all`,
  `$geoWithin` and `$jsonSchema`.
- `onError` reports the tasks that nobody plans, because the leader has not
  registered them.
- `onError` reports when `withLock()` lost its lock while the callback was
  running.
- New event `CODE_REACTIVE_TASK_RUN_LOST` for a run that never finished; the
  execution history has an entry for it too.
- New event `CODE_REACTIVE_TASK_CLEANUP_SCHEDULED` with the date of the first
  cleanup.
- New option `monitoring.client` for the Prometheus client of your app.
- New options of `serveDashboard`: `frameAncestors`, and `ui: false` for the API
  without the page.
- The package contains an OpenAPI document of the dashboard API,
  `dist/openapi.json`.
- The dashboard shows the last five runs of a cron task with their errors, runs
  or retries a task from its details, and has a button **Refresh**.
- `getCronTasksList()` returns `lastRuns`, the last runs of each task.
- `processInBatches()` has the option `collation`, and its `shouldStop` can be
  async.
- `withLock()` with `maxWaitForLock: Infinity` waits until it gets the lock.
- A class instance with getters and methods works as the definition of a task.
- A reactive task can watch the records of another task, such as `orders_tasks`.
- `import mongodash from 'mongodash'` works in CommonJS TypeScript too.
- New exports: `PrometheusRegistry`, `PrometheusClient`, `CronTaskRun`,
  `ReactiveTaskScheduler`, `CODE_MANUAL_TRIGGER` and `mongodash/package.json`.

### Fixes

Lost, repeated or late work of reactive tasks:

- The last change of a document could stay unhandled without an error when a
  scan ran at the same time, or when an old leader stored its work late.
- With the write concern `w: 1`, the default of a replica set with an arbiter, a
  failover of MongoDB could lose a planned task.
- Tasks of a collection with a default collation never ran.
- Documents that came into the collection with `$out` or a rename were never
  handled.
- A task that moved to another collection did not run for the documents there.
- After a restore from data files into another cluster, changes could stay
  unhandled.
- With `reconcileOnTriggerChange: false`, a task lost the changes that were made
  while an instance without this task was the leader.
- With some connection options, such as `readConcernLevel=local`, new changes
  were not handled at all.
- A document that left the `filter` and came back while its task was being
  skipped did not get another run.
- With `reconcileOnTriggerChange: false`, tasks that were waiting when a new
  `watchProjection` was deployed ended without a run.
- In a deploy with a higher `handlerVersion`, instances with the old handler ran
  some of the tasks that had to run again. Now they leave them to the new ones.
- After such a deploy, the new handler never ran a task that was running during
  the reset, and ran tasks twice when the reset was interrupted.
- A change that could not be processed was skipped without an error; now
  `onError` gets it, and it is tried again. Until it works, later changes wait.
- Finished work could be stored as `failed` when the connection was lost at the
  end of the handler.
- A document whose `_id` is a UUID was not handled with the client option
  `promoteBuffers`.
- A task never ran for a document with a regular expression that JavaScript does
  not know, such as `(?i)^acme`, in a watched field.
- A retry by hand starts at once on the instance that got the request, not up to
  10 seconds later.

One problem that stopped all reactive tasks:

- An expression that failed on one document stopped all tasks; now only this
  document is left out and reported.
- One document with text that is not valid UTF-8 in its `_id` stopped all tasks.
- An instance that could not read the changes kept the lead, so no instance
  planned new changes.
- An instance without reactive tasks could become the leader, and then nobody
  planned any task.
- A document close to 16 MB, or the deletion of many documents with long ids,
  stopped the tasks.
- A process that was killed inside a transaction with
  `markCompleted({ session })` held up the other tasks for more than a minute.
- With a long `debounce`, the memory of the leader grew with every change.
- `await stopReactiveTasks()` inside a handler never ended.

A reply of MongoDB that never came:

- One such reply could stop the workers, the election, the start, all cron tasks
  or the metrics of an instance until its restart, or let `withLock()` hang.

Other fixes of reactive tasks:

- A run that failed because of the task caller was not reported.
- A task filter that threw for one task stopped all tasks; now only this one
  does not run on the instance.
- `withTransaction()` and `markCompleted({ session })` could fail with
  `readPreference=secondaryPreferred`.
- Several tasks that shared one `watchProjection` object watched the fields of
  the first one when the object was changed in between.
- `reactiveTask()` could not be called again after it had failed to create the
  indexes; now the error goes to `onError`, and the start creates them.
- `lastError` said only `Unknown error` for an error without a message, such as
  a refused connection.
- `H` in the retry policy `cron` was another random time at each retry.

Cron tasks:

- A task that was started with `scheduleCronTaskImmediately()` got lost when its
  process died.
- A run was repeated when the database was away for more than 30 seconds at its
  end.
- When the interval function failed, the task itself ran again every 5 seconds.
- A task could run twice in the night when the clocks go back.
- `H` in a CRON expression got a new random value after every run, so a daily
  task ran at irregular times.
- A task that failed with a very long error text ran again every 5 minutes.
- A task whose caller did not call it stayed locked on all instances.
- One long task held up a `runCronTask()` although another worker was free.
- After the clock of a machine was set back, its workers stopped looking for
  cron and reactive tasks.
- When MongoDB refused all writes, for example because of a full disk, each
  instance asked for a due task hundreds of times a second.
- A process that was suspended for minutes while it asked for a task could run
  it although another instance had it already.
- The report about a failed interval function did not name the task.
- The list of cron tasks could show a task twice and another one never.

Metrics and Grafana:

- The queue depth and the lag of a removed task could stay for ever.
- The lag of the change stream stayed near 0 when the stream was behind.
- The lag of a task that was retried by hand counted from an old change.
- An instance with a wrong clock left out the queue depth and the lag.
- The duration of a run was wrong when the clock was changed meanwhile.
- The Grafana dashboard works with every Prometheus data source, and shows
  values when all runs fail.

Dashboard and HTTP API:

- **Security:** a crafted link could make the page send its requests to another
  host.
- The process could end when your app had already answered a slow request, for
  example in a timeout middleware.
- A search or a retry by an int64 id above 2^53 found no task, or the task of
  another document; a UUID and a date were not found either.
- The list answered `500` with the client option `useBigInt64`, and for a very
  large `skip`.
- A double click on **Run Now** or **Retry now** started the task twice.
- The page did not show the end of a run without a reload, and one request
  without an answer stopped all later reloads.
- The page says that your login may have expired, and when its numbers are old.
- A task or a collection with a name such as `constructor` broke the page.
- Long names fit into the page, also in a narrow window.
- The next request on the same connection hung after a body above 1 MB.
- An error text that MongoDB cannot search answers `400`, not `500`.

`processInBatches()`, locks and the rest:

- `processInBatches()` failed when 1000 documents took longer than 30 minutes;
  a smaller `batchSize` helps now.
- `processInBatches()` returned `operationsPerformed: 0` when `executeBatch`
  emptied its array, and failed when one document gave very many operations.
- An error got lost when your `onError` failed, for example `logger.error`
  without its `this`; now both errors are printed.
- `withLock()` did not work with a client from another major version of the
  driver.
- `LockAlreadyAcquiredError` has its own `name`.
- The errors about wrong values name the function, the option and the task.
- `getReactiveTasks()` and `countReactiveTasks()` work without a query.
- The testing helpers could say that all is well too early, or time out although
  the condition was true.
- The types compile without a Prometheus client, also with
  `skipLibCheck: false`, and in an app that emits declarations.

### Performance

- A new `filter` causes a scan only when it selects a document that the last one
  did not, and a scan reads only matching documents and can use an index.
- The dashboard and the metrics count the task records without filling the
  memory of the MongoDB server.
- The list of the dashboard does not load the stored copies of your documents.
- The saved metrics do not grow with the number of instances, and a scrape in
  the `local` mode reads the records once instead of twice.
- **Auto Refresh** loads only the list that is shown.
- The npm package is much smaller, without the images and the website files.

## [2.12.1](https://github.com/VaclavObornik/mongodash/compare/v2.12.0...v2.12.1) (2026-12-23)

Reactive tasks ([#541](https://github.com/VaclavObornik/mongodash/pull/541)).

- **Documents with number-like keys were skipped without an error**, in all
  earlier versions. MongoDB keeps the keys of an object in the order in which
  they were added, but JavaScript always puts smaller numbers first. So for an
  object such as `votes: { 105: 1 }` that got the key `23` later,
  `getDocument()` found no matching document, and the task ended as skipped.
  The same happened with regular expressions with the option `x`. MongoDB
  compares the values itself now. A document that was skipped runs at its next
  change.

## [2.12.0](https://github.com/VaclavObornik/mongodash/compare/v2.11.2...v2.12.0) (2026-12-23)

Reactive tasks: no lost changes, checked filters, safe rolling deploys
([#540](https://github.com/VaclavObornik/mongodash/pull/540)).

An upgrade needs no change in your code, and no filter that runs today selects
other documents. A downgrade to 2.11 is safe.

### Planning and recovery

- **Changes are no longer lost when the client reads from secondaries**, for
  example with `readPreference=secondaryPreferred` in the connection string. A
  secondary that is behind does not have the newest change yet. So the task was
  not planned, or was finished without a run, and nothing was reported.
  Reactive tasks now read documents and task records only from the primary. The
  queries behind the metrics keep their own option.
- **A deploy that removes a task no longer stops all reactive tasks.** After
  such a deploy, or after one with a narrower filter, MongoDB can refuse the
  saved position of the change stream. The leader now goes on from the time of
  that position, without a scan. Before, it could try the same position again
  and again, and new changes were not seen any more.
- **Changes are no longer lost** in these cases:
  - They were written before the first change stream had saved its position,
    for example right after the first start.
  - MongoDB does not have them any more, because the app was stopped for longer
    than the oplog reaches back. The leader now notices this, scans the
    collections and reports it once through `onError`.
  - The scan of a collection failed in the middle. It is now repeated until it
    is complete.
- A long scan or cleanup no longer costs the leader its lock, unless one single
  query takes more than 5 minutes. Before, a second instance could start the
  same scan.
- When the leader gets no reply from MongoDB, for example because a connection
  was cut silently, it gives up the lead after about 5 minutes and starts
  again. Before, an app with only one instance could plan no tasks until its
  restart.
- A change stream that keeps failing is reported once through `onError`, with
  the names of the tasks whose filter can be the reason. Before, only `onInfo`
  told about it. With the drivers 4.1 and 4.17, some of these failures ended
  the process.
- An expression that needs a field, such as `{ $size: '$tags' }`, no longer
  stops all tasks when a document is deleted.
- A large backlog no longer fills the memory: the leader reads changes only as
  fast as it can plan them. `processInBatches` loads at most 1000 documents at
  once.
- `stopReactiveTasks()` takes at most about 2 seconds when MongoDB does not
  answer. It still waits for the running handlers, and now also until their
  results are stored, however long that takes.
- When the collection of the task records is dropped while the app runs, its
  indexes are created again. Before, nothing was planned after that.
- `markCompleted({ session })` could save the work twice when the driver
  repeated the transaction. It now completes the task once, and throws when
  another worker has taken the task, so that the transaction aborts.

### Filters and options

- `reactiveTask` refuses a filter, a `watchProjection`, a `debounce` or a task
  name that would stop all reactive tasks, for example a mistyped operator. It
  also refuses a query that takes the value of `$in`, `$nin` or `$regex` from
  the document, when 2.11 did not run that filter. Without a database
  connection, the check runs later; a task that fails it is left out and
  reported, and the other tasks go on at once.
- Filters that stopped all reactive tasks now work: `$nor`, text such as `'$'`
  or `'$5.'`, and `$regex: /x/i`.
- **A filter that is not read as written is reported once through `onError`**,
  with what it is read as and how to write it. 3.0 will read every filter
  exactly as `find()` does. Reported are, for example, an expression next to a
  query without `$expr`, `$not` with a list, regular expressions in `$in`, and
  `$type: 'number'`. The
  [configuration page of 2.12](https://github.com/VaclavObornik/mongodash/blob/v2.12.0/docs/reactive-tasks/configuration.md#filters-that-are-not-read-as-written)
  has the whole list and shows what to write instead.
- Also reported now and refused in 3.0: a wrong `cleanupPolicy`,
  `handlerVersion: NaN`, an `executionHistoryLimit` that is not a whole number,
  a missing handler, a collection of another database or without a name, and a
  task name that is not a string.
- Unknown task options are reported through `onInfo`, with the right name when
  it looks like a typo.
- A fractional `executionHistoryLimit` no longer repeats the task forever.
- After a deploy that only changes the order of the fields in a
  `watchProjection`, waiting tasks are no longer finished without a run.
- A new order of the keys in a `filter` counts as a change now and causes one
  scan, because MongoDB compares objects with the order of their fields.
- Retry delays accept numbers (milliseconds), and a `retryPolicy` object is no
  longer changed.

### Rolling deploys

- **A deploy with a changed `filter` or `watchProjection` no longer loses
  tasks.** While old and new instances run together, an instance leaves a task
  that its own filter does not select to an instance with the filter of the
  leader. Before, it finished the task without a run. This works only when
  every instance has 2.12.0, so deploy the new version first and change filters
  in a later deploy.
- When `getDocument()` finds no matching document, the task does not count as
  done. It runs when the document matches the filter again, also when the
  watched fields have the same values as before.
- When an instance without a task was the leader, the next leader that has the
  task scans its documents.

### Other

- Types: the filter types of the public signatures are exported, also from
  `mongodash/testing`; task queries and whitelists accept ids of any type.
- The package contains the license, no longer ships source maps, and has one
  dependency less.
- New event codes: `CODE_REACTIVE_TASK_YIELDED` (a task was left to an instance
  with the filter of the leader) and `CODE_REACTIVE_TASK_UNKNOWN_OPTIONS`.
- New internal fields: `triggerSignature` and `yieldedSince` in the task
  records, `yieldedRuns` and `streamState.startOperationTime` in the document
  of the planner. A task that was left to another instance has a `nextRunAt`
  50 years in the past in the database; `getReactiveTasks()` and the dashboard
  show the real time.
- Known limits:
  - With `reconcileOnTriggerChange: false`, tasks that were finished without a
    run during a rolling deploy run only after the next change of the document.
  - In a fleet with 2.11 instances, those take the tasks that were left to
    others first, and can finish them without a run.
  - A task whose `filter` or `watchProjection` contains `undefined` is scanned
    once after the upgrade. Its handler does not run again.

## [2.11.2](https://github.com/VaclavObornik/mongodash/compare/v2.11.1...v2.11.2) (2026-12-23)

Locks and cron tasks ([#538](https://github.com/VaclavObornik/mongodash/pull/538)).

- **One wrong clock can no longer let a second caller take a held lock.** This
  holds for `withLock`, cron tasks, reactive tasks and the leader of reactive
  tasks. A lock is free only when both the MongoDB server and the instance that
  asks see it as expired. The protection is complete once all instances are
  upgraded; until then a lock shared with an older instance behaves as before.
  See ["Clocks"](https://vaclavobornik.github.io/mongodash/with-lock#clocks).
- After a database outage that is longer than the lock time, a request that
  waited during the outage no longer takes the lock of a live holder. A caller
  that asks for the lock for the first time during the outage, or that tries
  again before the holder renews its lock, can still get it.
- `withLock` starts the callback only when its lock lasts until the first
  renewal. Before, the lock could expire before a late reply came, and two
  callbacks ran at once. If MongoDB answers slower than 80 % of `expireIn`,
  the call asks again and then fails with `LockAlreadyAcquiredError`, although
  nobody else holds the lock.
- A cron run or a `withLock` call that lost its lock no longer releases or
  renews the lock of the next holder. A cron run reports the loss through
  `onInfo` with the new code `CODE_CRON_TASK_LOCK_LOST`.
- A stopped run of reactive tasks cannot take the leader lock from a newer run.
  If two running processes share one `instanceId`, only the newest is the
  leader. An `instanceId` that starts with `$` can be the leader.
- `runCronTask` called by a running cron task is reported through `onError`,
  once per calling task. If the task waits for the call and no other worker is
  free, no cron task runs any more. Use `scheduleCronTaskImmediately`; 3.0
  rejects such calls.
- `cronTask` reports an id that is not a string, or a task that is not a
  function, through `onError`. Such a task never worked; 3.0 refuses it.
- A cron handler that rejects without an error now counts as failed:
  `runCronTask()` rejects and `onError` gets an error. Before, it counted as a
  success.
- `runCronTask()` rejects when `cronTaskCaller` fails before it starts the
  task. Before, it never settled.
- `isLockAlreadyAcquiredError(err, key)` with the key `0` or `''` is true only
  for that key. Before, it was true for any lock error.
- A very long `expireIn` (about 124 days or more) no longer renews the lock in
  a tight loop.
- `processInBatches` never passes an empty batch to the callback.
- A lost reply to a lock renewal no longer makes a reactive task run again.
- Lock documents have new internal fields (`expiresAtByServer`,
  `lockedTillByServer`, `nextRunAtByServer`, `lock.runId`), and the document
  of the planner has `leaderRunCounter`. The old fields keep their meaning, so
  a downgrade is safe. `withLock` and cron tasks now use update pipelines with
  `$$NOW`; every supported MongoDB server has them.

## [2.11.1](https://github.com/VaclavObornik/mongodash/compare/v2.11.0...v2.11.1) (2026-12-23)

Reactive tasks: start, stop and metrics fixes ([#537](https://github.com/VaclavObornik/mongodash/pull/537)).

- With a slow database, an older save of the metrics could replace newer
  values, also after a restart. Only one save runs at a time now, and the next
  one follows at once when a save took longer than the interval.
- `stopReactiveTasks()` saves the metrics a last time, so tasks handled shortly
  before or during the stop are counted. A stop can take up to 2 seconds
  longer when that save is slow.
- A save of the metrics that hangs is now limited by the database and reported
  once through `onError`. Before, saves piled up without any error.
- `startReactiveTasks()` no longer rejects, and no longer creates indexes, when
  it was stopped while still connecting.

## [2.11.0](https://github.com/VaclavObornik/mongodash/compare/v2.10.12...v2.11.0) (2026-12-23)

Dashboard: details of a task ([#536](https://github.com/VaclavObornik/mongodash/pull/536)).
Only the bundled page changed; the API is the same.

- **The dashboard shows the details of a task.** Click a row, or press Enter
  on its id, to see its times, the number of attempts, the full last error and
  the last runs. The open task is in the URL, so a link opens it. A cron task
  shows its last run with the full error.
- The tables fit in a window of 1024 px without sideways scrolling. Long ids
  and errors are shortened in the row, with the full text in the details.
- In a window narrower than 768 px, a button shows and hides the sidebar.

## [2.10.12](https://github.com/VaclavObornik/mongodash/compare/v2.10.11...v2.10.12) (2026-12-23)

Dashboard fixes ([#535](https://github.com/VaclavObornik/mongodash/pull/535)).
Only the bundled page changed; the API is the same.

- The page number is in the URL, so a reload and a shared link open the same
  page. A filter change loads the table once; before, it loaded three times
  and the table flashed.
- Filters and dialogs work with the keyboard: the status filters are buttons,
  `Esc` closes a dialog and the focus returns to where it was. A dialog no
  longer closes when you select text in it.
- The active filters are listed above the table and can be removed there. An
  unknown status from the URL is shown, so an empty list has a visible reason.
- Results and errors of actions appear in the page instead of browser alerts.
  The three newest are kept, a long one stays readable, and "Dismiss all"
  removes them together.
- A triggered cron task shows "Scheduled to run now" at once, in the table
  and in the sidebar.
- With a slow server, auto refresh no longer piles up requests for the
  sidebar, and a filter that is being typed is not lost by a refresh.

## [2.10.11](https://github.com/VaclavObornik/mongodash/compare/v2.10.10...v2.10.11) (2026-12-23)

Reactive task and transaction fixes ([#534](https://github.com/VaclavObornik/mongodash/pull/534)).

- **A reactive task could run again and again without ever being marked as
  `failed`.** This happened when its record became too large, for example
  after huge error messages, or when the validation of the collection refused
  it. The outcome is now stored in a short form without the execution
  history, and the reason goes to `onError`. Error texts are cut at 10,000
  characters.
- `lastError` now has a readable text when a handler rejects with a string or
  an object, or when the error message is not a string. Before, it said
  `Unknown error`. Errors inside such an object are stored without their
  stack.
- `withTransaction` runs only the post-commit hooks of transactions that were
  committed, also when the callback aborts one and goes on with the same
  session.
- Two task or collection names that would share their stored state, such as
  `orders.sync` and `orders%2Esync`, are now refused at registration.

## [2.10.10](https://github.com/VaclavObornik/mongodash/compare/v2.10.9...v2.10.10) (2026-12-23)

Dashboard server fixes ([#533](https://github.com/VaclavObornik/mongodash/pull/533)).

- **A page on another site could retry tasks or trigger cron tasks** through
  the browser of a signed-in user. The two POST requests now need
  `Content-Type: application/json` (otherwise `415`), and a request from
  another site is refused (`403`) unless your application allows its origin
  with CORS. The bundled page, scripts and servers that send JSON are not
  affected. If a page on another site uses the dashboard API,
  `Access-Control-Allow-Origin` with its origin must be set in your
  application before it calls `serveDashboard`; a header that only a reverse
  proxy adds is not enough. See
  [the dashboard docs](https://vaclavobornik.github.io/mongodash/dashboard).
- `retryReactiveTasks` refuses `_id: undefined` and
  `sourceDocFilter: { _id: undefined }` instead of retrying every task. Other
  fields with the value `undefined` count as left out, as before.
- Retry and cron trigger work in Express 4 when only another body parser, such
  as `express.urlencoded()`, runs before the dashboard. When the request body
  was read before the dashboard and is not in `req.body`, the dashboard
  answers `500` and reports it through `onError`; before, the request never
  got an answer.
- Lists of reactive tasks from several collections: the pages are in the right
  order and no row is repeated or missing between pages, `limit: 0` returns
  all records (before: none), and a negative `skip` is refused.
- When the dashboard files are missing, for example in a bundled application,
  `serveDashboard` reports it once through `onError` and still answers the API.
  It no longer serves another `index.html` that happens to be in the default
  directory. Bundles built as ES modules are supported.
- Dashboard files are looked up without blocking the event loop, at most 8
  directories deep. A file is closed when the client disconnects.
- Responses forbid caching of API answers and type guessing
  (`Cache-Control: no-store`, `X-Content-Type-Options: nosniff`), and `HEAD`
  requests are answered.

## [2.10.9](https://github.com/VaclavObornik/mongodash/compare/v2.10.8...v2.10.9) (2026-12-22)

Dashboard fixes ([#531](https://github.com/VaclavObornik/mongodash/pull/531)).
Only the bundled page changed; the API is the same.

- **The task counts did not agree.** A task that will run again after its
  current run (`processing_dirty`) was counted in the sidebar but not in the
  table header, and the "processing" filter did not show it. The filter and
  both counts now include it, and the row has a "runs again" badge.
- The counts in the sidebar stayed old after a retry or after "Run Now". Every
  action now refreshes the whole page.
- In a narrow window the table cut off the action buttons. The Actions column
  now stays in view.
- When loading failed, the page said "No tasks found" and opened an alert, with
  auto refresh a new one every few seconds. It now shows the error in the page
  and keeps the last data. While loading, an empty table says "Loading…".
- A slow older answer could replace a newer one.
- When the current page of the table disappeared, for example after retries,
  the table stayed empty. It now goes to the last page.
- A running cron task was shown as "Success" with an empty duration, and a
  running reactive task showed the end of its lock as the next run. Both now
  say "Running now". The error of a failed cron task is shown in the row, not
  only in a tooltip.
- The copy button is hidden where the browser has no clipboard (plain HTTP),
  because it did nothing there.

## [2.10.8](https://github.com/VaclavObornik/mongodash/compare/v2.10.7...v2.10.8) (2026-12-22)

Reactive task correctness fixes ([#530](https://github.com/VaclavObornik/mongodash/pull/530)).

- **Reactive tasks skipped documents with a value that starts with `$`** (for
  example a price `$10`) when the handler called `getDocument()`. The task was
  marked as completed although the handler had not got its document. By default
  all fields are watched. Tasks skipped earlier stay completed; to run them
  again, use `retryReactiveTasks`.
- **Reactive tasks with a dot in the name (`orders.sync`) were treated as new on
  every planner start**: the collection was scanned again, and `reprocess_all`
  / `reprocess_failed` ran finished tasks again. The stored state is now kept,
  also across the upgrade. Until all instances are upgraded, old ones still
  repeat the work. Task names that start with `$`, or that start or end with a
  dot, now work, and so do `orders` and `orders.sync` in one app.
- A handler error with a message that starts with `$` lost its text, or the
  task ran again and again without ever being marked as `failed`.
- A reactive task whose handler rejected without an error (for example
  `Promise.reject()`) was marked as completed. It is now retried and then
  marked as `failed`, like after any other error.
- A task filter with `$literal` now also works for live changes.
- When a reconciliation was interrupted and the task's `filter` or
  `watchProjection` changed before the next start, earlier documents could be
  missed. The scan now starts from the beginning. If the process stopped while
  the changed setting was being stored, the scan could be lost; it now runs on
  the next start. An interrupted reconciliation of a collection with a dot in
  its name continues where it stopped.
- `resetRetriesOnDataChange: false` now really keeps the attempt count when the
  document changes.
- `withTransaction` no longer throws after a successful commit when a
  post-commit hook throws. The error goes to `onError` and the other hooks run.
  Hooks no longer run when the callback aborted the transaction.
- `withLock` returns the result of your callback even if the lock cannot be
  released, and throws the original error when it cannot get the lock. The
  cleanup error goes to `onError`. A callback that rejects with an empty value
  now rejects `withLock`.
- `processInBatches` closes its cursor when a batch fails or `shouldStop` ends
  the work.

## [2.10.7](https://github.com/VaclavObornik/mongodash/compare/v2.10.6...v2.10.7) (2026-12-22)

Retry filter fixes ([#528](https://github.com/VaclavObornik/mongodash/pull/528)).

- **Retrying, listing or counting by a source document id of `0`, `false` or
  `''` ignored the id and selected every task.**
- **A retry now refuses a blank filter value (`''` or `null`) instead of
  ignoring it**, because ignoring it could retry more tasks than you asked for.
  `retryReactiveTasks` throws an error with `statusCode` 400 in that case. If
  your code forwards empty form fields to a retry, leave those fields out.
  Listing and counting still treat a blank value as "no filter".
- **The dashboard retry request refuses fields it does not know** (`400`), such
  as a misspelled filter or `sourceDocFilter`, instead of ignoring them.
- A task name listed twice in `retryReactiveTasks` is retried and counted once.
- "Retry now" in the dashboard shows why a retry failed.
- Docs: corrected the examples for sorting and for filtering by several source
  ids.

## [2.10.6](https://github.com/VaclavObornik/mongodash/compare/v2.10.5...v2.10.6) (2026-12-22)

Start and stop fixes for reactive and cron tasks ([#527](https://github.com/VaclavObornik/mongodash/pull/527)).

- **`stopReactiveTasks()` called while `startReactiveTasks()` was still running
  left workers, timers, the change stream or the leader lock active.** Nothing
  starts after a stop now.
- `startReactiveTasks()` called during a stop now waits for it, and every
  concurrent `stopReactiveTasks()` call resolves only when the shutdown is
  complete.
- After a failed `startReactiveTasks()` (for example, the database was down),
  calling it again now really starts the tasks. Before, it did nothing until
  `stopReactiveTasks()` was called.
- An instance stopped just after a change stream or flush error kept the leader
  lock for up to 30 seconds, so no other instance could take over.
- `stopReactiveTasks()` waits briefly for a metrics write in progress, so
  closing the client right after it no longer causes an error. A stop during
  startup can take up to 2 seconds when the database is slow.
- `stopCronTasks()` called while `init()` is still running now keeps cron tasks
  stopped.
- `init()` options passed as `undefined` now use their defaults. Before, an
  undefined `monitoring.pushIntervalMs` wrote metrics to the database without a
  pause, and an undefined `reactiveTaskConcurrency` started one worker instead
  of five. `monitoring.enabled: undefined` still keeps monitoring off.
- `configureForTesting()` called after `startReactiveTasks()` stopped regular
  polling, so retries and deferred tasks could hang in tests.

## [2.10.5](https://github.com/VaclavObornik/mongodash/compare/v2.10.4...v2.10.5) (2026-12-22)

Dashboard retry fix ([#526](https://github.com/VaclavObornik/mongodash/pull/526)).

- **"Retry Matching" in the dashboard could retry more tasks than it showed.**
  The collection and "has error" filters were not sent, so completed tasks
  could run again. With two or more statuses selected, nothing was retried. The
  list and the retry now always select the same tasks, and the confirmation
  shows how many.
- **New "Retry All" button** when no filter is selected. The confirmation says
  that completed tasks run again too.
- **The dashboard API refuses a retry without a filter (`400`).** To retry
  everything, send `{"all": true}`. `retryReactiveTasks({})` in code works as
  before. Reload dashboard tabs that were open during the upgrade.
- `hasError` and `errorMessage` now work together in `getReactiveTasks`,
  `countReactiveTasks` and `retryReactiveTasks`. Before, `hasError` replaced
  the message filter.
- A dashboard link with a repeated `status` parameter no longer breaks the
  view.

## [2.10.4](https://github.com/VaclavObornik/mongodash/compare/v2.10.3...v2.10.4) (2026-12-22)

Dashboard fixes.

- **The dashboard lost its filter when you moved between cron and reactive
  tasks.** A click on a cron task in the sidebar showed all cron tasks, and the
  cron search was cleared right after you typed it. The view you had left kept
  running and replaced the address of the open one. Links, the back button and
  auto refresh now keep the filter.
- The monitoring docs now say how old cluster metrics can be, how long stopped
  instances count, and what `readPreference` does.

## [2.10.3](https://github.com/VaclavObornik/mongodash/compare/v2.10.2...v2.10.3) (2026-12-22)

Security patch: the dashboard API now checks its input ([#519](https://github.com/VaclavObornik/mongodash/pull/519)).

- **The dashboard API accepted MongoDB operators in place of text.** A crafted
  request such as `{"taskId": {"$ne": null}}` could trigger a cron task without
  naming it. The `status` and `_id` filters of the reactive task retry had the
  same problem. These requests now get a `400`. `scheduleCronTaskImmediately`
  also throws when the task id is an object.
- **The dashboard searches are now plain text.** This is the cron task search
  and the error message filter for reactive tasks. They were read as regular
  expressions, so a crafted pattern could block the process or load the
  database. `getCronTasksList` and `getReactiveTasks` still accept regular
  expressions.
- **A malformed request address could stop the process.** A single request
  with a broken address made `serveDashboard` reject. Without your own error
  handling around it, Node.js exits on such an error. The dashboard now treats
  the request like any other unknown path. This also removes the `url.parse()`
  deprecation warning (`DEP0169`).
- **Unexpected dashboard errors no longer show internal details.** The response
  is `500` with the message `Internal server error`, and the original error goes
  to `onError`.
- Invalid requests keep their error messages, but the status is now `400` or
  `404` instead of `500`. The error objects carry it as `statusCode`.

## [2.10.2](https://github.com/VaclavObornik/mongodash/compare/v2.10.1...v2.10.2) (2026-12-22)

Release pipeline change ([#520](https://github.com/VaclavObornik/mongodash/pull/520)). The code is the same as in 2.10.1.

- Releases are now published from GitHub Actions with npm trusted publishing
  (OIDC) instead of a long-lived token, and npm attaches a provenance
  statement to each version.
- Every release gets a `v<version>` git tag and a GitHub release again.

## [2.10.1](https://github.com/VaclavObornik/mongodash/compare/v2.10.0...v2.10.1) (2026-12-22)

Cron scheduling fix ([#507](https://github.com/VaclavObornik/mongodash/pull/507)).

- **A cron task could start up to 5 s late with `cronTaskConcurrency` above 1.**
  Two workers can poll at the same time. When the older poll finished last,
  its outdated wake time replaced the newer one, so a task registered in
  between waited for the next regular poll. The default concurrency of 1 was
  not affected.
- A poll that takes longer than the back-off no longer triggers an immediate
  second poll. On a slow database this removes a run of back-to-back polls.

## [2.10.0](https://github.com/VaclavObornik/mongodash/compare/v2.9.2...v2.10.0) (2026-12-22)

MongoDB driver 8 support and a second Prometheus client ([#515](https://github.com/VaclavObornik/mongodash/pull/515)).

- **Reactive tasks crashed the process on `mongodb` 8.** The first change event
  threw an uncaught `TypeError: change.clusterTime.getHighBits is not a
  function`, because the `Timestamp` of bson 8 no longer extends `Long`. The
  peer range is `>=4`, so a fresh install already resolves to driver 8. Cron
  tasks, locks and transactions were not affected. Drivers 4.1 to 7.x behave as
  before.
- **`BSONVersionError` when the app has its own `bson` of another major.** The
  planner used the top-level `bson` package to serialise document ids. With
  driver 4.9 or newer it now uses the copy that ships with the driver.
- Driver 8 needs Node.js 22.24 or newer. Mongodash itself still runs on
  Node.js 20 with drivers 4.1 to 7.x.
- **`@prometheus-io/client` is a new optional peer dependency (`>=0.16`).**
  It replaces `prom-client`, which is deprecated on npm. It needs Node.js 22,
  24, or 26 and newer. Mongodash uses it only when you set
  `monitoring: { enabled: true }`, so the upgrade does not start monitoring in
  apps that already have the package installed.
- **Nothing changes for `prom-client` users.** The peer range is still `>=14`,
  monitoring stays on by default, and Mongodash uses `prom-client` when both
  packages are installed.
- You can switch with a rolling deploy. In `cluster` scrape mode, instances
  with different packages read each other's metrics.
- webpack now warns about the Prometheus package you did not install. The
  warning is harmless.
- TypeScript users with only the new package should add a small declaration
  file, see the [monitoring docs](https://vaclavobornik.github.io/mongodash/reactive-tasks/monitoring).
- CI now tests Node.js 20, 24 and 26, MongoDB server 7, 8 and 9, and drivers
  4.1, 6.x, 7.x and 8.x.
- Dev toolchain: removed the unused `coveralls` and `semantic-release`
  packages, replaced `npm-run-all` with `npm-run-all2`, and refreshed the rest.
  `npm audit` is clean. Runtime dependencies are unchanged. The bundled
  dashboard is rebuilt with the newer vue and vite.

## [2.9.2](https://github.com/VaclavObornik/mongodash/compare/v2.9.1...v2.9.2) (2026-08-20)

Security patch ([#486](https://github.com/VaclavObornik/mongodash/pull/486)).

- **Prototype pollution in `watchProjection` compilation.** A reactive-task
  `watchProjection` key containing a `__proto__`, `constructor` or `prototype`
  path segment (e.g. `{'constructor.prototype.x': 1}`) polluted
  `Object.prototype` while dotted keys were unflattened. Such keys are now
  rejected at task registration with a clear error, and the unflattening walk
  only traverses own properties. Projections are developer-supplied task
  configuration, so the practical risk is limited to apps that build projection
  keys from untrusted input — upgrading is still recommended for everyone.
  Reported by Madiba Security Lab, Concordia University (Ridwan Islam).
- Dev toolchain refresh consolidating the open dependabot bumps: sinon 22,
  @types/node 26, @commitlint/cli 21, js-yaml 4.3.1, jest 30.4.2, globals
  17.11, fast-uri 3.1.5. Runtime dependencies and peer ranges are unchanged.

## [2.9.1](https://github.com/VaclavObornik/mongodash/compare/v2.9.0...v2.9.1) (2026-07-29)

Maintenance release — no library code changes ([#477](https://github.com/VaclavObornik/mongodash/pull/477)).

- Dev toolchain refresh consolidating all open dependabot bumps: TypeScript 6,
  ESLint 10, vite 8 for the dashboard build, and transitive security updates
  (undici, shell-quote, fast-uri, tar, npm, js-yaml).
- The compiled library output is byte-identical to 2.9.0 (verified by diff).
  Only the bundled dashboard HTML is rebuilt (vite 8 / rolldown); it was
  verified end-to-end at runtime.
- Runtime dependencies and peer ranges (`mongodb >=4`, `prom-client >=14`)
  are unchanged, so there is nothing to migrate.

## [2.9.0](https://github.com/VaclavObornik/mongodash/compare/v2.8.0...v2.9.0) (2026-07-28)


Production-readiness hardening across cron tasks, reactive tasks, locks and the
dashboard. Full changes are in the PR; highlights:

### ⚠️ Upgrade notes — read before deploying

Each of these replaces a silent misbehaviour with a loud one, so an app that
appeared to work on 2.8.0 can now fail fast:

1. **Invalid intervals now throw at registration.** A non-positive `cronTask`
   interval (`0`, `'0s'`, `'-1h'`) used to busy-loop a worker; it is now
   rejected. A dynamic interval (a function) that resolves to a past date is
   *not* rejected — it is nudged to run ~200ms in the future instead of
   spinning (a legitimately near occurrence is left alone, so a per-second CRON
   does not drift). A dynamic interval that throws, or returns an Invalid Date,
   is rejected at registration the same as a bad static interval. If it throws
   or returns an Invalid Date later — while rescheduling the next run after the
   task finishes — it now reports the error via `onError` and backs off ~5s,
   instead of leaving a stale `runSince` that re-runs the just-finished handler
   on every lock expiry.
   **This also covers `reactiveTaskCleanupInterval`** — a zero or negative
   value there now throws from `init()`.
2. **Invalid reactive-task filters now throw at registration.** An unsupported
   operator nested under `$and`/`$or`/`$nor` (e.g. `$elemMatch`) used to be
   accepted and then crash-loop the shared change stream at runtime.
3. **`reactiveTaskConcurrency` misconfigurations are clamped to at least 1
   worker.** `NaN`, negative, and fractional values previously started zero
   workers and processed nothing, silently; they now clamp up to 1. An
   explicit `0` is unchanged: it still starts zero workers on that instance,
   and is the supported way to run a planner-only instance (the planner and
   leader election keep running). Cron has no such escape hatch —
   `cronTaskConcurrency` always clamps to at least 1, including an explicit
   `0`.
4. **Tasks filtering on `$regex` or `$size` reconcile once on first start.**
   Those operators now compile to type-guarded expressions (so a missing or
   mistyped field no longer aborts the whole pipeline). The compiled filter is
   what the evolution check fingerprints, so the change reads as a trigger-config
   change and queues one full source-collection reconciliation per affected
   task. It is idempotent and correctness-safe, but on very large collections
   it is a real scan — and it stacks with the leader-lock note below. To skip
   it, register those tasks with `evolution: { reconcileOnTriggerChange: false }`
   for the first 2.9.0 deploy.
5. **Dashboard/operational-API pagination is capped at 500 items per page.**
   `OperationalTaskController`'s list endpoints (used by the bundled dashboard)
   now clamp `limit` to the range 1–500, and `limit=0` no longer means
   "unlimited" — it falls back to the default page size (50) instead. The
   public `getReactiveTasks()` / `getCronTasksList()` functions are unchanged.

**Pre-2.3.1 upgraders:** task records written before 2.3.1 (`scheduledAt` /
`initialScheduledAt`) are migrated once, by the leader, to `nextRunAt` / `dueAt`
— without this they are invisible to the poller and never run again. Terminal
(completed/failed) records are explicitly parked with `nextRunAt: null` so they
are **not** replayed. The migration is tracked per task collection, so a
collection whose tasks are only registered on some instances is still migrated
once one of those instances becomes leader.

Prefer stopping pre-2.3.1 instances before starting 2.9.0 ones: during a mixed
rolling window an old instance can rewrite the legacy fields on an
already-migrated record, which the migration will not revisit. If that happens,
re-run it for a collection by removing its marker —
`db.<globals>.updateOne({ _id: '_mongodash_planner_meta' }, { $pull: { legacyMigratedCollections: '<collection>_tasks' } })`
— and restart the leader.

**Downgrading:** 2.9.0 → 2.8.x is safe (2.8.x already reads `nextRunAt`/`dueAt`).
Downgrading below 2.3.0 after the migration has run is **not** — those versions
read `scheduledAt`, which the migration removed, so every task record would be
stranded.

### Bug Fixes

* **reactive-tasks:** preserve Date/ObjectId/BSON values in the change-stream watch pipeline (new documents with such filter values were silently never planned)
* **reactive-tasks:** guard type-strict filter operators ($size/$regex) and fail fast on unsupported operators nested under $and/$or/$nor instead of crash-looping the change stream
* **reactive-tasks:** key the change-stream batch by collection+_id (cross-collection _id collisions no longer drop a task); serialize flushes so a heartbeat cannot advance the resume token past un-planned events
* **reactive-tasks:** CAS guards on finalize/defer prevent a completed task being reverted and re-run; a status-aware, leader-run migration heals pre-2.3.1 records (`scheduledAt`→`nextRunAt`) that would otherwise never run, while parking terminal records so they are never replayed
* **reactive-tasks:** `hasError:false` now matches completed tasks; queue-depth/lag gauges reset so drained queues stop firing false alerts
* **reactive-tasks:** workers never claim a task record that is already in a terminal status (`completed`/`failed`), closing a mixed-version race
* **reactive-tasks:** reconciliation self-heals a legacy (pre-2.3.1) record even after the one-time migration has already run for that collection
* **reactive-tasks:** the one-time legacy migration now reports its own `CODE_REACTIVE_TASK_LEGACY_MIGRATION` event code instead of reusing `CODE_REACTIVE_TASK_PLANNER_STARTED`
* **reactive-tasks:** a transactional `markCompleted()` followed by `deferCurrent()` no longer drops the pending success metric sample
* **leader-elector:** release the lock when leader startup fails (no cluster-wide planning halt) and synchronize stop with an in-flight election
* **cron:** a transient index-creation failure no longer permanently wedges the scheduler; reject non-positive intervals that would hot-loop a worker
* **concurrent-runner:** clamp misconfigured concurrency (NaN/negative/fractional) to at least one worker; an explicit `0` still runs no workers, unchanged
* **api:** retryable `init()`, self-healing `withLock` index setup, crash-safe async error handlers, single-fire post-commit hooks on transaction retry
* **api:** dashboard hardened against path traversal, unbounded request bodies, and file-read crashes
* **api:** `init()` failing after the point of no retry now rejects pending `cronTask`/`reactiveTask` registrations with the real error, instead of leaving them awaiting `initPromise` forever

## [1.7.1](https://github.com/VaclavObornik/mongodash/compare/v1.7.0...v1.7.1) (2025-12-27)


### Bug Fixes

* update user update handler to use docId instead of doc ([527307f](https://github.com/VaclavObornik/mongodash/commit/527307f344844f13fdd3ad2d8209193bd7e79f98))

# [1.7.0](https://github.com/VaclavObornik/mongodash/compare/v1.6.1...v1.7.0) (2025-12-27)


### Bug Fixes

* update README for improved task handler documentation ([1a3da53](https://github.com/VaclavObornik/mongodash/commit/1a3da53a973fccccdae2a556df23317d5187c9a1))


### Features

* add logo to header and update image references ([8ff1442](https://github.com/VaclavObornik/mongodash/commit/8ff144236f5742a1edf04d31ef7eb61a31995388))

## [1.6.1](https://github.com/VaclavObornik/mongodash/compare/v1.6.0...v1.6.1) (2025-12-27)


### Bug Fixes

* update docs for github ([20f7cfb](https://github.com/VaclavObornik/mongodash/commit/20f7cfb7bab22235259d12e302f698bad44eaa82))

# [1.6.0](https://github.com/VaclavObornik/mongodash/compare/v1.5.0...v1.6.0) (2025-12-27)


### Bug Fixes

* ensure post-commit hooks can only be registered within active transactions ([97dbd29](https://github.com/VaclavObornik/mongodash/commit/97dbd29763f1d8f97b1b0f85be99886840183a48))


### Features

* reactive  tasks ([601d3d3](https://github.com/VaclavObornik/mongodash/commit/601d3d3dfcc3f977451ccbe02714051b08c65067))

## [1.4.2](https://github.com/VaclavObornik/mongodash/compare/v1.4.1...v1.4.2) (2022-06-16)


### Bug Fixes

* bump minimist from 1.2.5 to 1.2.6 ([6d01a40](https://github.com/VaclavObornik/mongodash/commit/6d01a40cf96d6170e77d3461835c4ffd852fe466))

## [1.4.1](https://github.com/VaclavObornik/mongodash/compare/v1.4.0...v1.4.1) (2022-02-25)


### Bug Fixes

* **cronTask:** lower chance to stuck infinite task ([2ad6a1d](https://github.com/VaclavObornik/mongodash/commit/2ad6a1d774d76a225e68f0475d924059fa60c122))

# [1.4.0](https://github.com/VaclavObornik/mongodash/compare/v1.3.1...v1.4.0) (2022-01-29)


### Features

* **cronTask:** support of cronTaskCaller option to allow usage like correlationId ([a67226c](https://github.com/VaclavObornik/mongodash/commit/a67226cd20edb778baf5c3cf0b19f22110a8f811))

## [1.3.1](https://github.com/VaclavObornik/mongodash/compare/v1.3.0...v1.3.1) (2022-01-16)


### Bug Fixes

* bump debug from 4.3.2 to 4.3.3 ([beef1c2](https://github.com/VaclavObornik/mongodash/commit/beef1c201de003f8e2a399ba98a82fa40cfa6c3b))

# [1.3.0](https://github.com/VaclavObornik/mongodash/compare/v1.2.0...v1.3.0) (2021-12-15)


### Features

* added duration to CRON info ([5d5ff8e](https://github.com/VaclavObornik/mongodash/commit/5d5ff8e4a625002eaf3d6ba55b63051999d12381))

# [1.2.0](https://github.com/VaclavObornik/mongodash/compare/v1.1.1...v1.2.0) (2021-12-15)


### Features

* added onInfo option for convenient logging ([5f8c45a](https://github.com/VaclavObornik/mongodash/commit/5f8c45afcfbabb824310573d99231d42480a4ff5))
* typescript update ([37b466d](https://github.com/VaclavObornik/mongodash/commit/37b466db1f90d88d9f6f5aa40a616a26fb51a2ee))

## [1.1.1](https://github.com/VaclavObornik/mongodash/compare/v1.1.0...v1.1.1) (2021-12-14)


### Bug Fixes

* bump cron-parser from 3.5.0 to 4.2.0 ([0bb7e37](https://github.com/VaclavObornik/mongodash/commit/0bb7e37042d61c39e2d1287b9c4d6543b3f3827b))

# [1.1.0](https://github.com/VaclavObornik/mongodash/compare/v1.0.2...v1.1.0) (2021-12-13)


### Features

* cron task registration can be called before monogdash.init ([181747d](https://github.com/VaclavObornik/mongodash/commit/181747ddd7a1dbba7671561bc3e49ae0eddb3ee0))
* isLockAlreadyAcquiredError function introduced ([2741bff](https://github.com/VaclavObornik/mongodash/commit/2741bffbfcc7858175fbff8ea62ffb0f42af4a86))
* WithLockOptions exported ([7a6443a](https://github.com/VaclavObornik/mongodash/commit/7a6443a568bffa60fff852bf1c072938bdf20481))

## [1.0.2](https://github.com/VaclavObornik/mongodash/compare/v1.0.1...v1.0.2) (2021-12-06)


### Bug Fixes

* type update update ([c56f973](https://github.com/VaclavObornik/mongodash/commit/c56f97325131b011aa7d0e7f1b95bf5ce3dbf527))

## [1.0.1](https://github.com/VaclavObornik/mongodash/compare/v1.0.0...v1.0.1) (2021-08-27)


### Bug Fixes

* added ES Module Entrypoint ([9899de6](https://github.com/VaclavObornik/mongodash/commit/9899de6d3a93b2de915a33f9fc05ec1c2f68b1a6))

## [0.10.8](https://github.com/VaclavObornik/mongodash/compare/v0.10.7...v0.10.8) (2021-08-27)


### Bug Fixes

* typescript problems after tsc upgrade ([21262b2](https://github.com/VaclavObornik/mongodash/commit/21262b2ec1160914e8796d595c461beea828b58e))

## [0.10.7](https://github.com/VaclavObornik/mongodash/compare/v0.10.6...v0.10.7) (2021-07-31)


### Bug Fixes

* withLock can calculate last possible attempt in more accurate way ([f4dffbe](https://github.com/VaclavObornik/mongodash/commit/f4dffbe5521b0b834ddc2a4af975caa31f2ae127))

## [0.10.6](https://github.com/VaclavObornik/mongodash/compare/v0.10.5...v0.10.6) (2021-07-30)


### Bug Fixes

* run test in band to increase stability ([4c8c24a](https://github.com/VaclavObornik/mongodash/commit/4c8c24a0ab33fcc19e5c9e08ce5892dff3630980))

## [0.10.5](https://github.com/VaclavObornik/mongodash/compare/v0.10.4...v0.10.5) (2021-07-30)


### Bug Fixes

* stabilized tests and max wait time for withLock ([86c6e2d](https://github.com/VaclavObornik/mongodash/commit/86c6e2d27d153c609586731776cc5a0a8ae37d81))

## [0.10.4](https://github.com/VaclavObornik/mongodash/compare/v0.10.3...v0.10.4) (2021-07-26)


### Bug Fixes

* added tests for withLock function ([dae54b2](https://github.com/VaclavObornik/mongodash/commit/dae54b23e9a2d4ad5277b8fb43ede1c586526b40))

## [0.10.3](https://github.com/VaclavObornik/mongodash/compare/v0.10.2...v0.10.3) (2021-07-26)


### Bug Fixes

* unified readme styles ([7f153e6](https://github.com/VaclavObornik/mongodash/commit/7f153e6f09d791296793991dcfdbfab0a7d10277))
* updated Readme badges ([e0a4071](https://github.com/VaclavObornik/mongodash/commit/e0a4071cfb1f5a358bfd710bd82dc348b2ee72fa))

## [0.10.2](https://github.com/VaclavObornik/mongodash/compare/v0.10.1...v0.10.2) (2021-07-26)


### Bug Fixes

* updated Readme ([77f42e0](https://github.com/VaclavObornik/mongodash/commit/77f42e04af577225394f6223a6efec1308d45997))

## [0.10.1](https://github.com/VaclavObornik/mongodash/compare/v0.10.0...v0.10.1) (2021-07-26)


### Bug Fixes

* added package.json keywords ([c6ac7d1](https://github.com/VaclavObornik/mongodash/commit/c6ac7d11a19b72dbb58d13135be058f4430522c7))

# [0.10.0](https://github.com/VaclavObornik/mongodash/compare/v0.9.7...v0.10.0) (2021-07-24)


### Features

* **mongodb driver version:** peer dependency updated to mongodb@4 ([c4ce719](https://github.com/VaclavObornik/mongodash/commit/c4ce7193b81b80f44eb2d1033c5ed8ad07004b36))

## [0.9.7](https://github.com/VaclavObornik/mongodash/compare/v0.9.6...v0.9.7) (2021-07-14)


### Bug Fixes

* updated mongodb compatible version ([a21d549](https://github.com/VaclavObornik/mongodash/commit/a21d549d24d69f9d93f8df4fc83c13ddf6d575d3))

## [0.9.1](https://github.com/VaclavObornik/mongodash/compare/v0.9.0...v0.9.1) (2021-07-08)


### Bug Fixes

* substitute missing dependency for range-random by oneliner ([81d8e86](https://github.com/VaclavObornik/mongodash/commit/81d8e861318fbdbcc5342ad23b11700baba11e7c))
