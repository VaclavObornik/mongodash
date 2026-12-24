# CLAUDE.md — mongodash

Working notes for future Claude sessions. Written from the 2.7.0 refactor
(PR #460).

## Quick start for a fresh session

```bash
# 1. MongoDB replica set (required: change streams + transactions).
docker run -d --name mongodash-test-mongo -p 27017:27017 \
    mongo:7 --replSet rs0 --bind_ip_all
docker exec mongodash-test-mongo mongosh --quiet --eval \
    "rs.initiate({_id:'rs0',members:[{_id:0,host:'127.0.0.1:27017'}]})"

# 2. Run any test (mind the env var).
MONGODB_URI="mongodb://127.0.0.1:27017/mongodashTesting?replicaSet=rs0" \
    npm run test:simple -- --runInBand test/<path>
```

Tests fail with `TransactionError` or stream errors without a replica set.
Plain `npx jest` hangs with driver >= 7.6: the driver's dynamic `import('os')`
needs `--experimental-vm-modules`, which the npm scripts pass.
`npm test` runs lint + coverage + publint/attw and is slow; use `test:simple`
during iteration. `npm run test:types` checks the emitted typings from an app's
point of view; run it after any change of a public type.

## Architecture at a glance

Two task subsystems, both share `ConcurrentRunner` as the worker pool:

- **Cron tasks** (`src/cronTasks.ts`) — scheduled jobs keyed by `taskId`.
  - Single scheduler: `ConcurrentRunner` for all concurrencies. The
    default `cronTaskConcurrency=1` spawns one worker; higher values
    spawn more. Per-task serialisation is enforced via the DB
    `lockedTill` lock, so concurrency never causes a single task to
    double-run.
  - `runnerStopPromise` prevents rapid stop+start from leaving the runner
    wedged (runnerStarted=true but no live workers). ensureStarted chains
    on a pending stop before firing a new start.
  - `runCronTask()` inside a cron handler is rejected: it needs another
    worker and could block all of them. `src/nestedCronCalls.ts` finds such
    calls with `AsyncLocalStorage`, also after an `await`, until the handler
    ends.
  - `ConcurrentRunner.start()` resets each source's nextRunAt +
    currentBackoff, and the poll-scoped `poll.setNextRunAt()` can only
    move the next poll earlier if the schedule changed since that poll
    started (preserves a concurrent speedUp or a newer poll). `runATask`
    therefore does not need caller-side race workarounds; see the
    "refactor(concurrent-runner): close three scheduler races" commit.

- **Reactive tasks** (`src/reactiveTasks/`) — change-stream driven.
  - `LeaderElector` → `Planner` (change stream + batching + reconciliation)
    → `Worker` (polls via `ConcurrentRunner`) → `Repository` (DB).
  - `_scheduler` module export is `@internal` (dashboard uses it) — keep it.
  - `REACTIVE_TASK_META_DOC_ID` is `@internal` too.

### Key invariants that are easy to break

1. **`stopCronTasks` stops synchronously and returns the drain promise** —
   many callers do not await it, so `runCronTasks` and `runnerStarted` must
   flip before it returns, and the promise must never reject. It is the same
   `runnerStopPromise` that `ensureStarted` chains on, so a repeated call
   during the drain waits too. It also cancels a start requested meanwhile
   (`restartAfterStop`): nothing may run after the promise has resolved,
   the same as after `stopReactiveTasks()`.
   It waits without a limit only for running tasks (`runningTasks`), and 2 s
   for polls that the database does not answer. Such a poll is given up
   (`polling.isGivenUp`): its late answer gives the claimed task back.
   Inside a cron task (`isCalledByCronHandler`) the call returns a resolved
   promise, because the task would wait for itself.

2. **A poll's `setNextRunAt()` never pushes a fresher schedule later.**
   The runner hands each `tryRunATask` call a `PollContext`; its
   `setNextRunAt(now + waitMs)` fully applies only if the source's
   `scheduleVersion` is unchanged since that poll started. Otherwise it
   may only move `nextRunAt` earlier. `speedUp()`, `start()`, every poll
   start and every fully applied write bump the version, so a stale
   result can delay neither a concurrent `speedUp()` nor the schedule of
   a newer poll by another worker (that second case only happens with
   `cronTaskConcurrency > 1`). Combined with the source
   reset in `start()`, the runner absorbs the races that previously
   forced caller workarounds (see the "close three scheduler races"
   commit).

3. **`createContinuousLock` CAS mode** uses `expectedInitialValue` +
   `onLockLost`. Worker passes `taskRecord.nextRunAt`; CAS detects
   another worker stealing the visibility lock. Cron (invariant 8) and
   withLock (`lockId`) pass `ownerFilter` instead. **Without these options
   the default behavior is unchanged**: legacy unconditional-update
   semantics. Every mode also writes the server time (invariant 10); CAS
   still compares the plain field. A failed renewal may have been written,
   so CAS accepts its value too.

4. **`finalizeTask` CAS on `startedAt`** — returns `boolean` (`matchedCount > 0`).
   The worker treats `false` as a silent lock loss: bumps
   `reactive_tasks_lock_lost_total`, emits `CODE_REACTIVE_TASK_LOCK_LOST`,
   skips further writes. Metrics are still recorded eagerly **before**
   the finalize write (so scrapes between handler return and CAS are
   consistent). `markCompleted({ session })` can be called again after the
   driver repeated the transaction: the record then tells whether the first
   completion was rolled back.

5. **Planner `streamProgress`** — each change stream has its own object, and
   `flushFailed` is never reset. A later successful flush must not advance
   the resume token past events from a still-unreplayed failed batch, also
   when that flush ends after the next stream was opened.

6. **Leader re-election counter inflation** — `forceLoseLeader` flips
   `_isLeader` to false + fires `onLoseLeader`, but does NOT release the
   DB lock. The next heartbeat re-acquires, fires `onBecomeLeader`, which
   bumps `reactive_tasks_leader_elections_total`. Counted as a design
   tradeoff: cross-correlate with `stream_errors` / `flush_failures`
   counters to tell "real flapping" from restart-driven transitions.

7. **Reactive `stop()` can arrive at any point of `start()`.** `launch()`
   (`reactiveTasks/index.ts`) checks `run.stopped` after its awaits, so a new
   await there needs the check too. `start()` waits for a stop in progress,
   and concurrent `stop()` calls all wait for the same shutdown. `stop()`
   waits for in-flight database work only for a bounded time
   (`waitForInFlight`, 2 s for all steps together, see `StopLimit`): anything
   that can resume later must check for the stop itself and must not touch the
   components of a newer run. A failed `start()` stops itself, so that the next
   `start()` begins again.
   A filter check that the database could not run is repeated by
   `scheduleSkippedChecks`. It can take a task out of the registry while the
   workers run, but the entry of its collection must stay.
   A stopped `start()` resolves, even if its abandoned work fails later.
   The metrics collector stops after the workers: running handlers still
   record metrics.

8. **A cron run owns its task only while its entry is the first one in
   `runLog`.** Every claim puts its entry first, so the renewal, the finish
   and the revert filter by `runLog.0.startedAt` (`getOwnRunFilter`) and
   change nothing once another instance took the task over. Older versions
   sort the entries by time, so after a clock correction theirs can come
   second; the filter knows them by the server time, which they never write.

9. **The leader lock belongs to one run of an instance** (`lock.runId`), not
   to the instance. The first election round after a start takes the number of
   the run (a failure is a failed round, not a failed start). A newer run has
   a higher number and takes the lock of an older run of the same instance at
   once, never the other way round. The election write of a stopped run may
   therefore land at any time without harm to a newer run. The number is the
   highest of `leaderRunCounter`, `lock.runId` and the server time, plus one:
   the counter covers a server time that goes back, the other two a counter
   that got lost (dropped document, rolled back write). The counter must not
   move into `lock`, which every release removes.

10. **A lock expires only when two clocks say so**: the server and the
    asking instance. Use `src/lockExpiration.ts` to write or compare a lock
    expiration (`locks.expiresAt`, `lock.expiresAt`, `lockedTill`,
    `nextRunAt` of a task that is being processed), never `new Date()`.
    The plain field holds the client time, the only one that older versions
    know. `<field>ByServer: { value, serverTime }` next to it holds the
    server time. It counts only while `value` equals the plain field, so any
    pair with an old instance behaves like two old ones. The client time is
    the time of the request: with `$$NOW` alone, a request that waited out a
    database stall would take the lock before its holder can renew it.
    `expiresAt` of `withLock` is also never in the past of the server,
    because its TTL index would delete a held lock. The index knows only the
    server clock, so a jump of that clock by more than 4/5 of `expireIn` can
    still do it. Due times (`runSince`, `nextRunAt` of a waiting task) stay
    on the client clock: a wrong clock there only shifts the start.

11. **The planner reads the change stream with `next()`**, never with the
   `change`/`error` events. With events the driver drops the error of a
   stream that is closed while it fails (lost oplog history was never
   noticed), and some 4.x drivers throw it as an uncaught exception.
   A `close` event does not mean the end: the driver may be resuming the
   stream. Only a rejected `next()` does.

12. **The planner's memory is bounded by its reader.** One flush runs at a
   time; at most `MAX_WAITING_BATCHES` × `batchSize` documents wait for it.
   Then `readChangeStream` stops calling `next()` until the running flush
   ends. Do not read the stream anywhere else and do not queue flushes per
   event: a backlog after a bulk write is otherwise loaded into memory.

13. **Long work of the planner runs outside the election round.** The leader
   lock is not renewed while a round runs. So the whole start (legacy
   migration, handler version updates, opening the stream, reconciliation)
   and the periodic cleanup go through `ReactiveTaskPlanner.runInBackground`.
   Every step checks `run.stopped` after each await, a scan `shouldStop()`.
   One piece runs at a time, `stop()` waits for it (bounded), and the
   scheduler's `start()` waits for the first one, because users rely on it.
   A failed start must release the lock (`LeaderElector.resign`): an
   instance that cannot start its planner must not keep the leadership. After
   that, the next election round gets a new `runId`. So a round that began
   before ignores its own result, a release that lands late removes nothing,
   and no round has to wait for a release that can hang.
   A round also waits for the last `onLoseLeader()` before it starts the
   planner, so there are never two planners at once.
   The lock is renewed whatever this work does, so every heartbeat asks
   how long some work has been without a reply (`silentMs`). Each step that
   asks `isStopped()` after a reply counts as progress, so a new await needs
   that question. After `hangLimitMs` (5 minutes) the planner is abandoned:
   the instance resigns, the next leadership gets a new `ReactiveTaskPlanner`,
   and nothing waits for the old one. The limit doubles with every such end,
   so an operation that is only slow gets the time it needs. Do not try to
   recognize slow operations by `$currentOp` instead: the first read of a
   change stream and the writes of a `$merge` look different there, and a
   wrong guess stops all planning. After an ordinary restart, the new run
   waits for the operation of the old one, or slow queries would pile up.

14. **A finished scan is worth nothing without a stream position.** The first
   stream stores `streamState.startOperationTime` before it opens and before
   the scan; the first saved token removes it. When both exist, the start
   time wins: older versions do not know it and saved their token without
   reading from it. Without any position, the reconciliation marks and
   checkpoints are cleared, so everything is scanned again. A lost position
   and the marks go in one update: older versions scan only without the marks.
   A saved position is dropped only when the server itself refuses it: codes
   280 and 286, or a failure that comes twice in a row and that plain
   commands without any filter pin on the position (`isPositionRefused`). Never
   trust the driver's text alone: it reports a stream that the server has ended
   only as "ChangeStream is closed". A wrong filter, a missing privilege or a
   temporary error must never cost the position.
   A refused token is not a lost position yet: the server also refuses it when
   a narrower filter or a removed task no longer selects its event, and on an
   idle database only when the next change comes. Then the stream goes on from
   the time in the token (`getTokenTime`). Do not use
   `streamState.lastClusterTime` for that: for an idle stream it is the clock
   of the instance and can be later than the token. Only a refused time means
   that the history is lost.

15. **`stop()` waits without a limit only for running tasks**: the handler
   and the write of its outcome, because a task without a stored outcome runs
   again. Every other database call in the stop path is bounded by
   `waitForInFlight` with the one `StopLimit` of that stop, which starts again
   when the last task ends (the last metrics push follows). A poll can answer
   after the stop: then the worker gives the claimed task back
   (`refuseNewTasks`), and a late `ConcurrentRunner` worker belongs to its own
   run, so it cannot join the next one. The questions about the config of the
   leader (invariant 18) belong to the poll, so `runTask` checks for the stop
   once more; a skip that is taken back belongs to the outcome.

16. **A task finished without a run is not done.** When `getDocument` finds no
   matching document, the completion stores `lastObservedValues: null`, so the
   next planning that selects the document sees a change (an event, a scan, or
   a leader with another config; older versions too). This is the safety net
   for every task that is finished in the wrong place.
   The values of a document never go from the worker back to the server, neither
   in a query nor in an update: JavaScript changes the order of keys such as
   '105' and '23', so the document would not match any more. `getDocument`
   compares the document with the record in one pipeline
   (`createObservedValuesStages`), and a skipped task keeps its values in the
   record (`skippedValues`) as long as `takeBackSkip` can need them.
   Ids do go back, so read them with `EXACT_IDS`: with the client option
   `promoteBuffers`, a UUID comes back as plain bytes and finds nothing.

17. **The trigger config is stored only as text** (`triggerSignature.ts`): the
    filter as BSON in base64, the `watchProjection` in a canonical form. The
    driver cannot read back every regular expression that it can send, and one
    of them in the state would stop all the tasks. The order of the fields has
    a meaning in a filter and in an expression. Only the fields that a
    `watchProjection` lists have none, so the worker lets the server compare the
    watched values in the order of its own projection (`orderFields`). The
    planner compares them as they are: `$merge` parses `whenMatched` for every
    record, so nothing in it may grow with the number of tasks or fields. For a
    task without a filter, the signature must stay the one of 2.12.

18. **The config of the leader decides who may finish a task without a run.**
    A worker with another config than the record (`triggerSignature`) and the
    leader leaves a task whose document it does not select (`yieldTask`). In a
    one-way deploy no later scan would find such a task. After every skip the
    worker looks at the leader again (`takeBackSkip`). The wait ends when no
    instance has started such a task for an hour; those that start one note it
    in the meta document (`yieldedRuns`), at most once a minute.
    The config of the leader is in the 2.x document, which 2.12 reads too: a
    leader of 3.x stores its signature there (`leaderState.ts`), and any 2.x
    leader replaces it. That is how the next leader of 3.x sees that 2.x was at
    work: its workers finish what only 3.x selects, and its cleanup removes
    the records. So its filter counts as one more previous filter (invariant 24).
    The write needs the leader lock, which is in the same document.

19. **A yield looks as if the record had never been claimed**: no attempt, no
    history, a CAS on `startedAt`, and a document changed in the meantime
    wins. A yielded record gets a `nextRunAt` 50 years in the past
    (`yieldedTime.ts`), so it has its own range of the polling index. An
    instance that yielded lately claims behind that range and reads no yielded
    record, however many there are; all others take it first. Every 10 s, one
    claim of such an instance starts at the beginning again to notice another
    leader. The claim query of a healthy instance does not change.
    Such a record is `pending`, so it does not show any more that its last run
    was lost (invariant 26). The worker settles that first, before it can yield
    or return the task.

20. **Reactive tasks read documents and state from the primary**
    (`getPrimaryCollection`), whatever the client says. With
    `readPreference=secondaryPreferred`, even the planning `$merge` runs on a
    secondary (MongoDB 5+). One that is behind does not have the change yet, so
    the task was not planned, or its document did not match. The queries behind
    the metrics have their own option, and the change stream may read from a
    secondary, because it delivers only changes that the primary has.

21. **No condition that can fail or be misread goes into the change stream.**
    All tasks share one stream, so `toChangeStreamFilter` leaves out:
    - every `$expr`. It can fail on a document, and the event keeps the
      document as it was, so a repair would not help. `$$NOW` also stands
      still there: it is the time when the stream was opened.
    - every `$elemMatch` on plain values. The stream writes the query out and
      parses it again; that refuses `$all` there, and on servers 8 and 9
      `{ $elemMatch: { $nin: [] } }` silently selects nothing.
    A plain query never fails on a document. Planning evaluates the whole
    filter, so the stream may let more through, never less.
    When nothing remains of a filter, every change of its collection counts.
    All such collections share one list of names in the pipeline. A condition
    for each, even one that is always true, makes the stream of an app with
    200 collections about five times slower.

22. **Planning uses several pipelines per batch**, each with its own `$merge`
    (`ReactiveTaskOps`). What happens after a failure depends on
    `isRefusedByServer`:
    - A temporary error rejects. The flush fails as a whole and invariant 5
      replays it. A replay is safe: a record whose watched values did not
      change stays as it is.
    - A refusal (usually an expression that fails on a document) is split per
      filter, per task, and then by halving the ids (`findRefusedIds`), until
      only the refused documents remain. They are left out. No scan owes them:
      the change that repairs such a document plans it. But the state remembers
      it (`hasRefusedDocuments`), so that a new config always scans. A document
      is left out only after a proof: the server accepts the same pipeline
      without ids, and refuses the document again. That is why an unknown error
      code can count as a refusal.
    - With more than 10 of them in a batch, the search ends and a scan owes the
      rest of the batch for this task. `requireScan` removes the mark of the
      task before the token moves on: from that moment also the next leader
      scans after a crash. So the token never passes a document that is neither
      planned, refused nor owed. A scan that runs at that moment may have
      passed the document already, so it must not store its progress for such
      a task (`tasksToScanAgain`).
    - That scan searches without the limit, after all the other scans and never
      within a start. After it the task rests ten times as long, at most 10
      minutes. When the expression ends the cursor of any scan, the scan goes
      on with the plain conditions only, and planning evaluates the filter.
      When a scan fails before its first batch, it reads all the ids: a
      selective filter without an index gives no reply until the end, which can
      take longer than the `socketTimeoutMS` of the client.

    **Only `_id` or plain conditions may choose an index; the whole filter is
    checked behind a barrier** (`selectByIds`, `selectAll`). This one rule holds
    for planning, scan, probe, cleanup, `getDocument` and the check at
    registration. Without it the server tries an expression on documents of
    another index, where it can fail, and MongoDB 7 crashes on some
    `$jsonSchema` filters. The barrier is a `$limit`: neighbouring `$match`
    stages are merged. Behind it the server keeps the written order, except that
    it moves nested conditions to the end. So `withExpressionsLast` wraps the
    conditions next to an `$expr` in a double `$nor`, which stays in its place.

    **Never join the filters of two tasks (or an old and a new filter) in one
    query.** MongoDB 7.0.28 crashes on `$or` of a `$jsonSchema` filter and its
    `$nor`. Only the change stream has to join them, and there it is safe (1051
    joins tested).

23. **2.x and 3.x do not share the planner state.** 3.x keeps it in
    `_mongodash_planner_state`; `adoptStateOf2x` copies the 2.x state
    (`_mongodash_planner_meta`) once. It leaves out the
    checkpoint of an interrupted scan: 2.x stores one per collection, 3.x one
    per task (`reconciliationState.<task>`). Both versions select
    other documents with the same filter, so with a shared resume token each
    would skip what only the other one leaves out. Only the leader lock and
    the config of the leader (invariant 18) are shared: they stay in
    `_mongodash_planner_meta`.
    So a write of the state cannot require the lock in its own filter. Instead,
    each run of the planner claims the state before it reads anything
    (`leader: { instanceId, runId }`, `claimState`), and every later write goes
    through `updateState`, which requires that claim. A mismatch starts a new
    election round, but never from a run that has ended. Two claims need no
    order: a late one of an old leader makes the next write of the new one fail,
    and the new round claims again.

24. **A changed filter needs a scan only when it selects a document that the
    previous one did not** (`selectsUnplannedDocuments`). This holds because the
    change stream has no gap: everything both filters select was planned at its
    last change. It does not hold for a filter with the current time, after
    refused documents, or after a scan that `reconcileOnTriggerChange: false`
    has skipped (`hasSkippedScan`), so those always scan, like a new
    `watchProjection`.
    The question can read a whole collection, and it has to be asked before the
    change stream opens: the workers must know the config of the leader before
    anything is planned with it. So it gets 2 s, and all of them together 10 s.
    After that a scan answers, which works in the background.

25. **The cleanup checks twice before it deletes** (`deleteOrphans`). A document
    can come back at any moment, and the planner changes its record only when
    the watched values differ. So the values are cleared between the two checks:
    a planned record is not expired any more, and the deletion requires that the
    values are still missing, because `updatedAt` is the time of the server and
    the limit is the time of the leader. A running task keeps its record.
    The first cleanup waits for one interval after the first start
    (`cleanupPlannedAt`), so that the user can count the records and decide.
    Nothing else may delete records in that time, so a scan deletes none. Only
    the deletion of a document deletes its record at once.
    The regular cleanup works in rounds of about 3 seconds and stores its place
    (`cleanupProgress`), so that a missing scan does not wait for it, and it asks
    `shouldStop()` after every reply (invariant 13). The query in
    `docs/reactive-tasks/policy-cleanup.md` must count what it deletes:
    `periodicCleanup.test.ts` runs the query from that file.

26. **A lost run uses up an attempt.** The claim returns the record as it was
    before (`previousStatus`): anything else than `pending` means that the last
    run ended without an outcome. When no attempt is left, the worker fails the
    task without a run. A change of the document during the lost run
    (`processing_dirty`) always gets its own run.

## Public API surface

Keep this list in sync when adding/removing exports:

Root `mongodash`:
- Reactive: `reactiveTask`, `startReactiveTasks`, `stopReactiveTasks`,
  `getReactiveTasks`, `countReactiveTasks`, `retryReactiveTasks`,
  `getPrometheusMetrics`, plus types: `ReactiveTask`, `ReactiveTaskHandler`,
  `ReactiveTaskRecord`, `ReactiveTaskStatus`, `ReactiveTaskQuery`,
  `PrometheusClient`, `PrometheusRegistry`, `PagedResult`, `PaginationOptions`,
  `TaskConditionFailedError`, `ReactiveTaskContext`, `ReactiveTaskCaller`,
  `ReactiveTaskFilter`,
  `ReactiveTaskSchedulerOptions`, `RetryPolicy`, `EvolutionConfig`,
  `CleanupPolicy`, `CleanupDeleteWhen`, `DocumentFilter`,
  `UntypedDocumentFilter`, `AnyIdDocumentFilter`, `_scheduler` (@internal).
- Cron: `cronTask`, `startCronTasks`, `stopCronTasks` (resolves when running
  tasks finished), `runCronTask` (awaits completion, test helper),
  `scheduleCronTaskImmediately`, `getCronTasksList`,
  `getRegisteredCronTaskIds`, plus types: `Interval`,
  `IntervalFunction`, `ScalarInterval`, `StaticInterval`, `TaskFunction`,
  `TaskId`, `CronTaskCaller`, `CronTaskFilter`, `CronTaskRecord`,
  `CronTaskStatus`, `CronTaskQuery`, `CronPagedResult`.
- Lock: `withLock`, `LockAlreadyAcquiredError`, `isLockAlreadyAcquiredError`,
  `WithLockOptions`, `LockKey`, `LockCallback`.
- Transaction: `withTransaction`, `PostCommitHook`, `registerPostCommitHook`.
- Utility: `processInBatches`, `getCollection`, `getMongoClient`,
  `OperationalTaskController`, `serveDashboard`, `ServeDashboardOptions`,
  `init`, `InitOptions`, `TaskCaller`, `OnError`, `OnInfo`, `CollectionFactory`,
  `ProcessInBatchesOptions`, `ProcessInBatchesResult`.
- Export every type that a public signature uses. Otherwise a consumer with
  `declaration: true` gets TS2742 as soon as TypeScript has to name it.
- Default export: the module itself. `export default` and the assignment to
  `module.exports` at the end of `src/index.ts` belong together: without the
  second one attw reports a CJS default export problem.
- Event codes: `CODE_REACTIVE_TASK_*` (many, the newest are
  `CODE_REACTIVE_TASK_RUN_LOST` and `CODE_REACTIVE_TASK_CLEANUP_SCHEDULED`),
  `CODE_CRON_TASK_*` (5), `CODE_MANUAL_TRIGGER` (dashboard actions).
  Every emitted code must be an exported constant - do not emit bare string
  literals (2.9.0 promoted `CODE_REACTIVE_TASK_THREW_AFTER_COMPLETION` and
  `CODE_REACTIVE_TASK_DEFER_IGNORED` for exactly this reason).

Subpath `mongodash/testing` (not re-exported from the root):
- `waitUntil` (generic poller), `waitUntilReactiveTasksIdle`,
  `assertNoReactiveTaskErrors`, `configureForTesting`,
  `resolveWhitelistFilter`, `WhitelistRule`.

Package resolution tricks:
- `exports` map has both `.` and `./testing` with `types`/`import`/`default`,
  and `./package.json`, which tools ask for.
- `typesVersions` mirrors `./testing` for node10 compat (attw would fail
  otherwise).
- Metrics client: two optional peers, `@prometheus-io/client` (tried first) and
  the older `prom-client`. Neither is loaded unless the app sets
  `monitoring.enabled: true`, nor when it passes `monitoring.client`.
  `loadInstalledClient` in `MetricsCollector.ts` picks one. The new package
  declares Node >= 22, but 0.16.1 works on Node 20; if a later version does not
  load there, the fallback is `prom-client`.
- The emitted typings must not import a metrics client: apps may have either
  one or none. Public signatures use `PrometheusRegistry`; type-only imports of
  `prom-client` are fine where they do not reach `dist/types`.
- `type-tests/` is an example app that `npm run test:types` compiles against
  the packed library, for every driver line and metrics client, with
  `skipLibCheck` off. It also loads the package with `require` and `import`.
  Add new public exports to `type-tests/consumer.ts`.
- `files` ships `CHANGELOG.md` and only `docs/**/*.md`: agents and people read
  them locally, the images and the site are on the web.

## Build / ESM pitfalls

### Dashboard vue-tsc will compile your src transitively

`dashboard/tsconfig.json` has:
- `include: [..., "../src/task-management/types.ts"]`
- `paths: { "@shared/*": ["../src/task-management/*"] }`
- `moduleResolution: "bundler"`, `isolatedModules: true`

`task-management/types.ts` imports `CronTaskRecord` from `../cronTasks`,
which imports `ConcurrentRunner`, which imports `debug`. vue-tsc in
strict bundler mode **rejects** `import * as _debug from 'debug'`
(namespace object is not callable).

→ **`ConcurrentRunner.ts` uses `require('debug')` by design.** Do not
"unify" the debug import style across the codebase without checking the
dashboard build (`cd dashboard && npm run build`). Other files can keep
`import * as _debug` because they are not in the dashboard's compile
graph.

### Docs subpath (`mongodash/testing`)

Needs both the `./testing` export block and the `typesVersions` fallback
for Node10. Attw runs in `npm run test:exports` and will fail CI
otherwise.

## Driver compatibility

- Supported drivers are 4.9 to 8.x; see "CI matrix" below for what is tested.
- Version differences live in `src/mongoCompatibility.ts`. Do not import
  `bson` directly, use the driver's `BSON` export (4.9 and newer have it). Do
  not call `Long` methods on a `Timestamp`: bson 8 rejects objects of another
  bson major and its `Timestamp` is not a `Long`.
- Jest runs with `diagnostics: false`, so tests are not type-checked;
  `npm run test:ts` is. `npm run test:types` checks the emitted typings against
  the older drivers.
- The source must compile against the typings of every supported driver:
  `dashboardBuild.test.ts` type-checks part of it with the installed driver in
  each matrix job. Driver 4.x typings are the strictest about `$set` and lack
  the `BSON` export.

### CI matrix (`test-matrix.json`)

Each entry in the `include` list is one CI job. The list is not a full cross
product on purpose. In the CI history, a real break hit either every job or
all jobs of one version (one driver line, or Node 20), never one exact pair.
So each version must meet the partners that can break it, not every partner:

- **Drivers that still get releases (6.x and newer)** run once with each Node
  version they support (driver 8 does not support Node 20), and with the
  oldest and the newest server.
- **Drivers without new releases (4.9, 4.17 and 5.x)** run once, with the
  newest Node and server. Only something newer can break them. 4.9 is the
  oldest supported version. 4.17 is the last 4.x release and has about 80 % of
  the 4.x downloads; the two stand in for the versions between them.
- **Node 22** runs once, with driver 8: it is the oldest Node line that driver
  supports.
- **The middle server (8)** runs with the two most used drivers. The drivers
  do not treat servers 7, 8 and 9 differently.
- **Node and the server** never talk to each other directly, so their pairs
  carry no risk. Mix them, so that a Node 26 failure does not look like a
  server 9 failure.

When versions change:

- New driver major: add its jobs by the first rule. Move a line to the second
  rule when its releases stop.
- New server or Node major: put it in the jobs that use the newest one now,
  then check that the version it replaced still has at least two jobs.
- New oldest driver: change the one `4.9` entry and run that job locally
  first. `dashboardBuild.test.ts` type-checks part of `src/` against the
  driver's types, so a driver can fail there although it works at run time.

Required checks must point at the `engines-matrix` job, not at single matrix
jobs: its name stays the same when the list changes.

`npm run test:matrix -- --list` prints the jobs. The same command with
`--node`, `--mongo` or `--driver` runs one of them locally in Docker.

## Testing conventions

- `test/**/*.ts` is picked up by regex; `testHelpers.ts` /
  `testHelpersReactive.ts` are explicitly excluded. Some test files
  legacy-named without `.test.ts` (`LeaderElector.ts`, etc.) —
  **don't rename for "consistency"**, just churn.
- `getNewInstance()` resets modules and returns a fresh `mongodash` import
  with hooks (`setOnError`, `cleanUpInstance`, `initInstance`). Always
  `await instance.cleanUpInstance()` in `afterEach` or `afterAll`.
- `getTestingTask(handler?)` + `waitForNextRun()` is the legacy cron test
  idiom, still used by `cronTasks.races.regression.ts`.
  `createReusableWaitableStub` is the reactive-task equivalent.
- For reactive tests that need a faster debounce, pass
  `reactiveTaskConcurrency: N, minBatchIntervalMs: 10, minPollMs: 10`
  via `initInstance` (note: internal options go through `as any`).
- Replace fixed `wait(Xms)` with `waitUntil(fn, {timeoutMs})` polling.

### Cron test files (post 2.7.0 test refactor)

- `test/cronTasks.scheduling.ts` — interval / CRON / duration registration
  semantics. Pure behaviour, no fake timers.
- `test/cronTasks.behavior.ts` — public contract (registration,
  runImmediately precedence, processing, stop/start lifecycle,
  runCronTask, scheduleCronTaskImmediately, onInfo + correlationId).
  Real time, polled via `waitUntil`; no driver stubs.
- `test/cronTasks.parallel.ts` — `cronTaskConcurrency > 1` path.
  Includes a serial-baseline sanity-check and the pendingWake /
  runnerStopPromise regressions observed via public API.
- `test/cronTasks.races.regression.ts` — implementation-aware invariants
  (idle-DB, index/query-plan/projection, lock prolong + mid-prolong
  race, revert-on-cancel, DB fault tolerance). **These intentionally
  use `sandbox.useFakeTimers` + `sinon.stub(collection, …)`** — each
  `it` has a JSDoc banner describing the invariant it pins.

Before refactoring the cron scheduler, run all four files and verify
green. Behaviour files are resilient to internal timing changes;
regression file failures are a signal the change hit a known invariant
and needs analysis.

### Timing in tests and CI

- Hosted runners sometimes stall a database write for hundreds of
  milliseconds. Tests must wait for the condition they need (`waitUntil`),
  not for a fixed time, and must not assert an order that depends on how
  long a write took. Under fake timers, wait for pending queries before
  advancing the clock.
- CI starts MongoDB with the local `.github/actions/start-mongodb` action.
  It retries and prints the mongod log when the server does not start.

## Git / commit conventions

- **commitlint rules** enforce:
  - Lowercase type (`feat`, `fix`, `refactor`, `test`, `docs`, `chore`,
    `ci`, `perf`, `revert`, `style`, `build`, `breaking`).
  - Breaking changes use the `breaking` type; the `feat!:` form is rejected.
  - Lowercase scope.
  - No sentence-case/pascal-case/uppercase subject.
  - No trailing period in subject.
  - 100 char header max.
- **Scopes actually used**: `reactive-tasks`, `cron`, `deps`, `testing`,
  `docs`, `api`, `concurrent-runner`, `leader-elector`. Match existing
  scopes when possible.
- Husky pre-commit runs lint-staged (organize-imports + prettier).
- Husky commit-msg runs commitlint. If it fails, rewrite the commit
  message — don't `--no-verify`.

## Release pipeline

- Merge to `master` triggers `.github/workflows/release.yml`.
- The `build` job tests and builds. If the `package.json` version is not
  on npm yet, it packs the tarball and the `publish` job publishes it.
  Otherwise the run passes without publishing.
- Publishing uses npm
  [trusted publishing](https://docs.npmjs.com/trusted-publishers/) (OIDC),
  with plain `npm publish` and no token. It needs `id-token: write` (only
  the `publish` job has it), a GitHub-hosted runner, Node >= 22.14 and
  npm >= 11.5.1. npm adds provenance on its own.
- The npmjs.com side: the package's Settings → Trusted publishing lists
  this repository and the workflow file name `release.yml`, with
  `npm publish` ticked under "Allowed actions". Without that tick the
  workflow can only stage a version, which then waits for a manual 2FA
  approval. Renaming the workflow file or the repository breaks
  publishing (`ENEEDAUTH`) until the entry is created again. A new entry
  expires when no release goes through it within 2 days.
- Tokens cannot publish. There is no `NPM_TOKEN` secret, and the package's
  "Publishing access" on npmjs.com is set to "Require two-factor
  authentication and disallow bypass 2fa tokens". When trusted publishing
  fails, fix the entry on npmjs.com; there is no fallback.
- After a publish the job creates the tag `v<version>` on the released
  commit and a GitHub release with that version's `CHANGELOG.md` section.
  The compare links in `CHANGELOG.md` need these tags.
- Release runs do not overlap (`concurrency: release`), so two quick
  merges cannot both try to publish the same version.

## Review / CI workflow cheatsheet

Copilot review loop (works well for PRs with non-trivial surface):

```bash
# Re-request Copilot review after push
gh api repos/OWNER/REPO/pulls/NUM/requested_reviewers \
    -f "reviewers[]=copilot-pull-request-reviewer[bot]"

# List unresolved threads
gh api graphql -f query='{ repository(owner:"O",name:"R"){ pullRequest(number:N){ reviewThreads(first:50){ nodes{ id isResolved path line comments(first:1){ nodes{ body } } } } } } }' \
    --jq '.data.repository.pullRequest.reviewThreads.nodes[]
          | select(.isResolved == false) | .id'

# Resolve a thread
gh api graphql -f query='mutation{ resolveReviewThread(input:{threadId:"ID"}){ thread{ isResolved } } }'
```

Typical pattern: push → wait ~3 min → fetch unresolved threads →
evaluate each (accept/reject with reasoning) → commit fixes → resolve
threads → rerequest. Expect 5–10 rounds on large refactors; Copilot does
converge.

Flaky CI jobs: `gh run rerun <run-id> --failed` is the friend.

## Non-obvious code locations

- **Task filter**: `src/reactiveTasks/queryFilter.ts`. The filter is a find()
  query that MongoDB evaluates in every place: change stream `$match`,
  planning, `getDocument`, cleanup, reconciliation. Nothing may interpret or
  translate it. All of them use the simple collation (`FILTER_COLLATION`),
  because the stream has no other. Only the change stream needs another form
  of it (`toChangeStreamFilter`), and that form may let more events through,
  never fewer. `test/reactiveTasks/filterTruthTable.test.ts` compares every path
  with a real `find()`; `FULL_FILTER_TABLE=1` runs the full table.
- **Task option checks**: `validateTaskDefinition.ts`. A new task option does
  not compile until it is listed there. A value that cannot work is refused.
  An unknown option is refused too: without a mistyped `filter`, the task would
  run for every document.
- **Watch projection compilation**: `src/reactiveTasks/compileWatchProjection.ts`
  turns `{ foo: 1, 'bar.baz': 1 }` into `$project`-friendly paths. Memoised
  via `WeakMap` keyed on the projection object — reuse the same projection
  object instance across calls to hit the cache.
- **Reconciliation**: `ReactiveTaskReconciler.ts`. Runs on planner start
  and after oplog loss (errors 280 and 286). Uses `processIdsInBatches` to scan source
  collections and plan tasks for each match.
- **Dashboard HTTP API**: `src/task-management/apiDefinition.ts` defines the
  routes, their fields and their responses. The request checks
  (`apiInput.ts`) and `dist/openapi.json` (`tools/generate-openapi.ts`, a
  step of `npm run build`) both come from it. Do not check a field or add a
  route anywhere else; `openApiContract.test.ts` compares it with real
  responses.
- **Metrics**: `MetricsCollector.ts`. `cluster` vs `local` scrape modes.
  Leader pushes global stats to `reactive_tasks_metrics_registry` doc so
  followers can serve complete metrics during an LB scrape.

## Things I deliberately did NOT do

Recorded so nobody re-debates them next time:

1. **Did not reorganize `src/` into `/infra` vs `/features`.** Interior
   structure doesn't affect the public surface; high-risk diff for zero
   user benefit.
2. **Did not introduce `MongodashError` base class.** Existing
   `instanceof Error` checks work; adding a base class would imply moving
   `TaskConditionFailedError` and `LockAlreadyAcquiredError` which their
   users reference by exact class.
3. **Did not convert the flat API to namespaces (`CronTasks.trigger()`).**
   Breaking. No discovery win over autocomplete on flat exports.
4. **Did not remove `_scheduler` export.** The bundled
   `OperationalTaskController` uses it; external users may too. Marked
   `@internal` only.
5. **Did not rename legacy test files** without `.test.ts` suffix. Pure
   churn — the regex picks them up correctly.
6. **Did not add mutation testing to CI.** The `test:stryker` script
   exists for manual pre-release runs; wiring it into every PR would
   double or triple CI time.
