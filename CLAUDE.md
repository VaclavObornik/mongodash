# CLAUDE.md — mongodash

Notes for everybody who changes this library, people and coding agents. The
code and the tests say what happens. This file says which rules are easy to
break, and why they exist.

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

Without a replica set, transactions fail and reactive tasks refuse to start.
Plain `npx jest` hangs with driver >= 7.6: the driver's dynamic `import('os')`
needs `--experimental-vm-modules`, which the npm scripts pass. `npm test` also
runs lint, coverage and the export checks and is slow. After a change of a
public type, run `npm run test:types`.

## Architecture at a glance

Both kinds of tasks use `ConcurrentRunner` as their pool of workers:

- **Cron tasks** (`src/cronTasks.ts`): jobs with a schedule, stored in the
  collection `cronTasks`. `cronTaskConcurrency` (default 1) is the number of
  workers. The lock `lockedTill` keeps two runs of one task apart.
- **Reactive tasks** (`src/reactiveTasks/`): jobs for changed documents.
  - One instance leads (`LeaderElector`). Its `ReactiveTaskPlanner` reads the
    change stream. `ReactiveTaskOps` plans in batches: it writes the records
    into `<collection>_tasks` with `$merge`. `ReactiveTaskReconciler` scans the
    collections and removes old records.
  - In every instance, `ReactiveTaskWorker` polls the records and calls the
    handlers. `ReactiveTaskRepository` claims, finishes and deletes records.
  - `index.ts` starts and stops all of it. Its instance `_scheduler` is
    `@internal`, but the dashboard and the testing helpers use it. Keep it.
- **The globals collection** has three documents: `_mongodash_planner_meta`
  (the leader lock and what 2.x and 3.x share), `_mongodash_planner_state`
  (invariant 9) and `reactive_tasks_metrics_registry` (invariant 38).

One place for each thing. Use these instead of new code:

- **A request**: `replyWithin()` for its time limit, `repeatWrite()` for a write
  that must not get lost, `isRefusedByServer()` to tell a refusal from an error
  that can go away.
- **A task record**: `createClaim.ts`, `lockExpiration.ts`.
- **Durations and CRON texts**: `parseInterval.ts`. `Duration` of the package
  `@sapphire/duration` alone reads `1M` as one minute and skips what it does
  not know.
- **Options**: `readInitOptions.ts` for `init()`, `validateTaskDefinition.ts`
  for a task, `unknownValues.ts` for "did you mean". A new option does not
  compile until it is listed there. Unknown names and impossible values are
  refused: without a mistyped `filter`, a task would run for every document. A
  task can be an instance of a class with an injected service, so there only a
  likely typo of an option is refused.
- **Conditions of the app** (a filter, a retry): `refuseUnsentParts()` refuses
  what the driver drops or changes without a word, such as a function or a
  promise. A query with a missing condition selects more.
- **Errors**: only `onError()` turns other values into an `Error`. `toFailure()`
  only replaces an empty value, because empty means "no error" in the code.
  `RepeatedFailures` reports each cause once, then every hour.

## Invariants that are easy to break

`LeaderElector.ts` refers to number 6.

### Locks, time and lost replies

1. **A lock expires only when two clocks say so**: the server and the asking
   instance. Write and compare a lock expiration only with `lockExpiration.ts`,
   never with `new Date()`: `locks.expiresAt`, `lock.expiresAt`, `lockedTill`,
   and `nextRunAt` of a task that is being processed.
   The plain field holds the client time, the only one that old versions know.
   `<field>ByServer: { value, serverTime }` holds the server time. It counts
   only while `value` equals the plain field, because an old instance changes
   only that one. `$$NOW` alone is not enough: a request that waited out a stall
   of the database would take the lock before its holder can renew it.
   The collection `locks` has a TTL index, which knows only the clock of the
   server. So there the plain field gets the later one of both times
   (`ttlIndexed`), or MongoDB deletes a lock that is still held.

2. **Give a limit to every short request that a loop, a lock or a stop waits
   for.** Otherwise the driver waits for ever on a connection that was cut
   without a word. With `replyWithin()` in the options of the operation, the
   driver closes the connection and repeats the operation once. The server does
   not carry out a repeated write twice. An own timer around the request can do
   neither. `Db.command()` needs `commandReplyWithin()`. An index needs
   `createIndexes([...], options)`: with driver 8, `createIndex()` sends the
   option to the server, which refuses it. Without a limit, because they can
   take minutes: the work of the planner (invariant 8), the indexes of the
   `_tasks` collections, and the search for the records of a retry.

3. **A claim that ended with an error counts as never made.** Its reply can get
   lost or wait for the replication, and the claim is stored all the same. So
   every claim keeps an own id and the replaced values in
   `nextRunAtByServer.claim` or `lockedTillByServer.claim`. After any error,
   `undoClaim()` (reactive) and `giveBack()` (cron) find the task by this id and
   put the values back. Otherwise the claim uses up an attempt without a run.
   A lower write concern or a second read would help only against one of these
   errors.
   - A claim has two limits, and the one of the server (`maxTimeMS`) is the
     shorter one. Otherwise the server can carry out a waiting claim after
     `undoClaim()` has looked for it. Nobody works on that task then, and it has
     lost an attempt.
   - The id stays after a renewal, because `$set` in a pipeline merges objects.
     So the filter also asks for the expiration that the claim has written.
   - One error is different: the reply has come, but JavaScript cannot read a
     value in it, such as the pattern `(?i)a` (`isUnreadableReply`). That claim
     is stored, so its record is read again with `bsonRegExp`. Never give it
     back: it would be the first in line for ever, and no other task would run.

4. **A renewal never takes a lost lock back.** Pass `ownerFilter` to
   `createContinuousLock` (cron, `withLock`), or `expectedInitialValue`
   (worker), which compares the last written value. The value of a failed
   renewal counts too, because it may be stored. `withLock()` reports a lost
   lock only by the `deletedCount` of its release: a renewal that arrives after
   the release finds nothing either.

5. **Do not measure time with `Date`.** Somebody can set it back, and the wait
   gets longer by that time. Use `getRealTime()` for a duration and
   `startStopwatch()` for a limit. A date that is stored, or compared with a
   stored one, stays on `Date`: due times, expirations, `keepFor`.
   The schedule of `ConcurrentRunner` uses `Date.now()` too, so that tests of
   apps with fake timers work. When the clock goes back, it plans all its
   sources for now. A poll may delay the next one only when nobody has changed
   the schedule since it began (`setNextRunAt`), or it would undo a `speedUp()`.

### The leader and its state

6. **There are two ways to give up the lead.** `forceLoseLeader()` is a restart
   on the spot, for the first failure in a row: the planner stops, the lock
   stays, and the next heartbeat usually takes it again. `resign()` is for a
   failure that comes back, a failed start and a planner without replies,
   because the problem can be in this instance alone. It also releases the lock
   and waits a whole heartbeat, so that every other instance is first in line.
   Failed flushes are counted on their own (`failedFlushesInARow`), because a
   working stream resets the counter of the stream.
   A round waits until the last planner has stopped (`losing`) before it starts
   a new one, so there are never two at work. Such a round can go on before
   `resign()` and lead again. So `resign()` gives up the lead until `_isLeader`
   stays false, and only then releases the lock.
   A restart counts in `reactive_tasks_leader_elections_total` too. The counters
   of stream errors and flush failures tell it from a real change.

7. **The leader lock belongs to one run of an instance** (`lock.runId`), not to
   the instance. A newer run has a higher number and takes the lock of an older
   run **of the same instance** at once, never the other way round. So an
   election write of a stopped run may land at any time. All instances share one
   counter, so without the check of `lock.instanceId`, every new process would
   take the lead from a leader that works.
   The number comes from `leaderRunCounter`, `lock.runId` and the server time
   together, because each of them can go back or get lost.
   The counter must not move into `lock`, which every release removes.
   An instance without tasks does not run for the lead. The leader writes its
   task names into `lock.tasks`, and the followers report a task that nobody has
   planned for 15 minutes (`UnplannedTasks.ts`).

8. **Long work of the planner runs outside the election round**, because the
   lock is not renewed during a round. The start and the cleanup go through
   `runInBackground`, one piece at a time.
   - Every step asks `isStopped()` or `shouldStop()` after each reply. This also
     notes the progress for `silentMs`, so a new await needs the question. All
     other code reads `run.stopped`: the question starts a clock that only the
     background work ends.
   - After 5 minutes without a reply (`hangLimitMs`) the instance resigns, and
     the next lead gets a new `ReactiveTaskPlanner`. Nothing waits for the old
     one. The limit doubles, so a slow operation gets the time it needs. Do not
     ask `$currentOp` whether it is only slow: a wrong guess stops all planning.
     After an ordinary restart, the new run does wait for the old operation, or
     slow queries would pile up.
   - Each request of a round has a limit of (TTL - heartbeat) / 2. The driver
     sends it twice, so a leader without replies stops planning when another
     instance can take the lock. These writes use `w: 1`: a majority that is
     behind can take longer than the limit, and then nobody could lead. A
     failover can take such a lock back, and two instances lead until the next
     heartbeat. The claim of the state (invariant 9) and the stamp (invariant
     14) cover that.

9. **2.x and 3.x do not share the state of the planner.** They select other
   documents with the same filter, so with one resume token each would skip what
   only the other one leaves out. `adoptStateOf2x` copies the state once. They
   share only the leader lock, what a worker has to know about the leader
   (invariant 28), and `tasks.<key>.handlerVersion`, the highest version whose
   reset is done. That one is about the task records, which both use. The same
   path, such as `tasks.<key>.triggerConfig`, means something else in each
   document. A write of the state cannot require the lock, which is in the
   other one. So each run of the planner claims the state before it reads
   anything that it decides with (`claimState`), and every later write goes
   through `updateState`, which requires that claim.

### The change stream

10. **Only `readChangeStream` reads the stream, and only with `next()`.** With
    the `change` and `error` events, the driver drops the error of a stream that
    is closed while it fails, so nobody would notice a lost oplog history. A
    `close` event does not mean the end: the driver may be resuming the stream.
    One flush runs at a time. When 10 full batches wait for it, the reader stops
    until it ends. Do not queue a flush per event, or a bulk write fills the
    memory.

11. **The saved position never moves past an open event.** An event is done when
    it is planned, noted as refused, or left to a scan (invariant 17). Each
    stream has its own `streamProgress`. Its `flushFailed` is never reset: only
    a new stream replays a failed batch, so no later flush of the old one may
    save a token. `holdsEvent` is set while an event was read but is not in a
    batch: the token of the stream is already past it, so no idle save may use
    that token. An event that cannot be processed holds the position for good
    and is reported every hour. To skip it would lose a change without a word.

12. **A finished scan is worth nothing without a stream position.** The first
    stream stores `streamState.startOperationTime` before the scan, and the
    first saved token removes it. When both exist, the start time wins: the
    token comes from a version that has not read from there. Without a position,
    everything is scanned again. So a lost position and the marks of the scans
    go in one update.
    A scan that was interrupted goes on after its last `_id`, with `$gt` inside
    `$expr`. A plain `{ _id: { $gt: lastId } }` compares only ids of one type.
    It would silently leave out all documents with other ids. The cleanup does
    the same.

13. **Only the server decides that a position is lost.** Codes 280 and 286 say
    so. Any other failure counts only when it comes twice in a row and plain
    commands without a filter pin it on the position (`isPositionRefused`). The
    text of the driver is no proof. A wrong filter, a missing privilege or a
    temporary error must never cost the position.
    - The server also refuses a token when a changed filter no longer selects
      its event. Then the stream goes on from the time in the token
      (`getTokenTime`). Never take `streamState.lastClusterTime` for that. It is
      for the metrics and can be later than the token.
    - An accepted position is no proof either: a new replica set accepts every
      older time, and every server a time from the future. So
      `isPositionOfAnotherHistory` compares it with the time of the primary, and
      looks in the oplog for a write to the globals that is not later: first in
      the minute before the position (a leader writes every few seconds), then
      from the beginning. Without such a write, or without an answer in time,
      everything is scanned. Do not add `afterClusterTime`: a set whose only
      secondary is down would lose its position at every start.

14. **The planning that has seen the newer version wins, also when it writes
    first.** `$merge` reads at once and can write much later: a transaction
    holds the record, or its leader is gone. So every planning stores a stamp in
    `planning`, and one with an older stamp changes nothing.
    The stamp is a cluster time that was known **before** the command was sent.
    A flush uses the `clusterTime` of its last event. Every other planning asks
    `hello` and reads after that time (`operationTime.ts`), because the primary
    commits in any order. Do not stamp with `$$CLUSTER_TIME`: the server sets it
    after it has begun to read. `updatedAt` and `$$NOW` can go back.
    An unchanged record gets a new stamp only while an older planning can still
    write, because a write for every event would cost too much.
    Records that were copied from a cluster with a fast clock have stamps from
    the future, and no planning could change them. So a start without a position
    removes these stamps before the scan (`forgetPlanningsAfter`), and a stamp
    more than a day ahead counts as none.
    Keep it a plain `Timestamp`, so that a later 2.12 can write the same field.

15. **The answer to an event must be as durable as the event.** The stream
    delivers only what a majority has, and nobody reads an event twice. So the
    planning, and what is stored before the position moves on (refused
    documents, a required scan, a lost position), use `surviveFailover()`.
    Nothing else asks for a majority. A set with an arbiter has the default
    `w: 1`, and there every claim, lock and heartbeat would fail while one data
    member is down.

16. **No condition that can fail or be misread goes into the change stream.**
    All tasks share one stream, so `toChangeStreamFilter` leaves out:
    - every `$expr`. It can fail on a document, and the event keeps the document
      as it was, so a repair would not help. `$$NOW` also stands still there.
    - every `$elemMatch` on plain values. The stream writes the query out and
      parses it again; that refuses `$all` there, and on servers 8 and 9
      `{ $elemMatch: { $nin: [] } }` silently selects nothing.

    Planning evaluates the whole filter, so the stream may let more through,
    never less.
    `findFilterRefusal()` asks the server at the registration about the filter
    in every form and at every depth that the stream, the planning and the scans
    use. When you change one of these pipelines, change the question too: one
    filter that the server refuses in the stream stops all tasks.

### Planning, scans and the cleanup

17. **A failed planning is either temporary or refused** (`isRefusedByServer`):
    - After a temporary error the flush fails as a whole, and a new stream
      replays it. That is safe: a record without a change stays as it is.
    - A refusal, usually an expression that fails on a document, is split per
      filter, per task and by halving the ids, until only the refused documents
      remain. They are left out: the change that repairs one of them plans it.
      The state remembers them (`hasRefusedDocuments`), so a new config scans.
      An unknown error code can count as a refusal, because there is a proof:
      the server accepts the same pipeline without ids.
    - With more than 10 of them in a batch, a scan owes the rest. `requireScan`
      removes the mark of the task before the token moves on, so also the next
      leader scans. A scan that runs at that moment stores no progress for the
      task (`tasksToScanAgain`): it may have passed the document already.

18. **Only `_id` or plain conditions may choose an index; the whole filter is
    checked behind a barrier** (`selectByIds`, `selectAll`). This holds for
    planning, scans, cleanup, `getDocument` and the check at the registration.
    Otherwise the server tries an expression on documents of another index,
    where it can fail, and MongoDB 7 crashes on some `$jsonSchema` filters. The
    barrier is a `$limit`, because neighbouring `$match` stages are merged.
    Behind it, an expression must also come after the conditions next to it
    (`withExpressionsLast`).
    **Never join two filters in one condition.** MongoDB 7.0.28 crashes on `$or`
    of a `$jsonSchema` filter and its `$nor`. Only the change stream has to join
    them, and there it is safe.

19. **A changed filter needs a scan only when it selects a document that the
    previous one did not** (`selectsUnplannedDocuments`). Everything that both
    select was planned at its last change, because the stream has no gap. That
    does not hold, so there is always a scan:
    - for a filter with the current time, after refused documents, after a
      skipped scan (`hasSkippedScan`), and for a new `watchProjection`;
    - for a task that has moved to another collection, or that the previous
      leader did not have. Such a leader removes the config of the task, and it
      moves the position past the changes of its time;
    - after `$out` or a rename onto the collection. The stream gets one `rename`
      event for all the documents, and the flush calls `scanAgain`.

    `reconcileOnTriggerChange: false` leaves out only the scans for another
    config and for a moved task. All the others are there because changes were
    missed, also the one for a task without a stored config.

    **First store what is still to do, then what says that it is done**
    (`checkEvolutionStrategies`): the records are reset for a new handler
    version, and the marks of the scans are removed. Only then the new config
    and version are stored. After a crash in between, the next leader does it
    again. The other way round, it would see no change, and nobody would do it.

    The question to the database comes before the stream opens, because the
    workers must know the config of the leader (invariant 28) before anything is
    planned with it. It can read a whole collection, so it has a time limit, and
    after that a scan answers.

20. **The cleanup checks twice before it deletes** (`deleteOrphans`). A document
    can come back at any moment, and the planner changes its record only when
    the watched values differ. So the values are cleared between the checks, and
    the deletion requires that they are still missing.
    The first cleanup runs one interval after the first start
    (`cleanupPlannedAt`), so that the user can count the records and decide.
    Until then only the deletion of a document may delete a record. The query in
    `docs/reactive-tasks/policy-cleanup.md` must count what the cleanup deletes:
    `periodicCleanup.test.ts` runs it from that file.

21. **`addTask()` works only with the copy from `readTaskDefinition()`**,
    because the app can change its objects later. Do not make this copy with
    `structuredClone` or a BSON round trip: both change values.
    A rejected `reactiveTask()` means that the task is not registered. So an
    error of the indexes goes to `onError`, and the start creates them again.

22. **The trigger config is stored only as text** (`triggerSignature.ts`). The
    driver cannot read back every regular expression that it can send, and one
    of them in the state would stop all the tasks. The order of fields has a
    meaning in a filter and in an expression. Only the fields that a
    `watchProjection` lists have none, so the worker compares the values in the
    order of its own projection (`orderFields`). The planner does not: `$merge`
    parses `whenMatched` for every record, so it must stay small.
    For a task without a filter, the signature must stay the one of 2.12. And
    the same signature must always mean the same compiled `watchProjection`, or
    a rolling deploy loses runs.

23. **The watched values may change only together with the document.** The
    worker computes them again and takes a difference for a newer version, which
    then must exist. `assertStableExpression()` refuses the expressions for time
    and chance. A new server version can bring new ones: look into
    `metrics.operatorCounters.expressions` of `serverStatus`.

### Runs of reactive tasks

24. **A run has one outcome: first decided, then reported, then stored**
    (`storeOutcome`). An error of the database in this step never makes a failed
    run, because the handler has done its work. `repeatUntilStored` repeats the
    write while the lock lasts. That is safe: the write requires the `startedAt`
    of the run and an open status. But the first write can be stored although
    its reply got lost, and then the repeated one matches nothing. So it asks
    before each repeat (`readStoredOutcome`). Only without a stored outcome does
    no match mean a lost lock. Cron does the same with `alreadyFinished`.
    Only the server knows whether the document has changed during the run, and
    with it whether a failed task runs again. So a failure is stored with
    `findOneAndUpdate()`, and `CODE_REACTIVE_TASK_FAILED` waits for its status.
    A handler that its caller has given up can still work. After `isOver`,
    `markCompleted({ session })` must throw, or its transaction would commit the
    work of a run that has failed.
    A completion in a transaction, or one that ended with an error, counts only
    when the record shows it (`isUncertain`), because the driver can repeat the
    transaction. When it was rolled back, the run has failed, also when the
    handler returned without an error: it may only have logged it.

25. **`dueAt` is the time when the newest version of the document or the newest
    retry by hand is due.** Deferrals and automatic retries do not move it. A
    record that is `processing_dirty` at the end of its run gets
    `nextRunAt = dueAt`, whatever the end is.
    A retry by hand and a deferral give all attempts back (`attempts: 0`,
    `firstErrorAt: null`), also during a run. So `finalizeTask()` keeps the
    `firstErrorAt` of the stored record, not the one of the claim.

26. **A lost run uses up an attempt.** The claim returns the record as it was
    before: any `previousStatus` but `pending` means that the last run ended
    without an outcome. When no attempt is left, the worker fails the task
    without a run. A change of the document during the lost run
    (`processing_dirty`) always gets its own run. The worker settles this before
    it can give the task back as `pending`.
    Only one claim per instance and collection may take lost runs, and when it
    fails, none for up to 30 seconds (`lostRunsPausedUntil`). The transaction of
    a killed process can hold such a record for more than a minute, and every
    worker would wait for it.

27. **A task finished without a run is not done.** When `getDocument` has found
    no matching document, `settleSkip()` first moves `lastObservedValues` to
    `skippedValues`, so every planning from now on sees a change. Then it plans
    the document once more (`planAgain`): it can have come back during the run,
    and its event was compared with the old values. Only after that, the outcome
    is stored. This is the safety net for every task that is finished in the
    wrong place.
    - `planAgain` replaces only the planning that the worker has seen
      (`updatedAt`, `triggerSignature`). Newer ones stay, also those of 2.x,
      which have no stamp.
    - `plannedAgain` keeps the version of the document. A second skip of the
      same version ends the task with a report, or random numbers in a
      `$function` would repeat it without end.

    The values of a document never go from the worker back to the server:
    JavaScript changes the order of keys such as `'105'` and `'23'`, and the
    document would not match any more. `getDocument` compares it with the record
    in one pipeline (`createObservedValuesStages`). Ids do go back, so read them
    with `EXACT_IDS`: `promoteBuffers` makes plain bytes of a UUID.

28. **The config of the leader decides who may finish a task without a run.** In
    a rolling deploy the filters differ, and no later scan would find a task
    that the wrong instance has finished.
    - A worker with another config than the record (`triggerSignature`) and the
      leader leaves a task whose document it does not select (`yieldTask`), as
      if it had never claimed it. After a skip it asks again, before the outcome
      is stored (`settleSkip`). When a question fails, it leaves the task to
      others too. The task of a deleted document must end, or it would come back
      without end.
    - Such a record gets a `nextRunAt` 50 years in the past (`yieldedTime.ts`),
      so it has its own range in the polling index. An instance that has yielded
      claims behind that range for 10 s. All others take these records first.
      The wait ends when nobody has started such a task for an hour.
    - A worker with the config of the leader plans a record of another config
      again before the handler starts (`planWithOwnConfig`). Otherwise the
      values of the old `watchProjection` never equal its own, and the task is
      skipped.
    - A poll claims only the tasks of its own entry (`entry.tasks`), never all
      registered ones. A task that has moved still has records in the old
      collection, and their documents are not in the new one.
    - The config of the leader is in the 2.x document, because 2.12 reads it
      too (`leaderState.ts`). A leader of 2.x replaces it. So the next leader of
      3.x sees that 2.x was at work, and counts the filter of 2.x as one more
      previous one (invariant 19).

29. **A record says itself which handler it needs, and whether that one has
    run** (`handlerUpgrade: { version, resetAt, ranAt }`). So a reset for a new
    `handlerVersion` stores no place (`resetTasksForUpgrade`). An interrupted
    one begins again and leaves out what the new handler has done. A stored
    place would lose the tasks before it that an old handler has run after a
    rollback.
    - `ranAt` counts only while it equals `lastFinalizedAt`, which 2.x writes
      too. A skipped run does not set it.
    - A waiting task only gets the mark, so it keeps the time of its retry. The
      mark is never removed.
    - A worker with an older handler leaves such a task to others, but only
      while the leader has a newer one (`runOrYield`). Never put the version
      into the filter of the claim: after a rollback nobody could take the task.
      2.12 does not know the mark, so the upgrade guide forbids a higher
      `handlerVersion` in the deploy to 3.0.
    - The order is `neededVersions` in the shared document, the reset, the own
      `handlerVersion` and `resetVersion`, then the shared version
      (`shareTasks`). A shared version that comes earlier would hide an
      interrupted reset. When 2.x or an older handler has led in between, the
      marked tasks without `ranAt` are reset again (`isRepair`).

30. **Mongodash chooses the read options of its own work, never the client.** A
    secondary may not have the change yet, and a majority read does not see a
    write with `w: 1` at once. Then a task is not planned, or its document does
    not match. `getOwnCollection` opens the collections of Mongodash: primary,
    `local`, plain numbers. `getPrimaryCollection` opens the source collections:
    the same, but with values as the client reads them.
    In a transaction, the read preference of the transaction counts, so
    `withTransaction()` sets `primary`. An app can pass its own
    `globalsCollection`, so reads of it state all the options, and counts from
    it go through `Number()`. The change stream may read from a secondary: one
    that is behind only makes tasks late.
    Every read that can meet text of the app needs `ANY_TEXT` (a part of
    `EXACT_IDS`). MongoDB also stores text that is not valid UTF-8, and it cuts
    characters in its error messages. The driver would then refuse the whole
    reply, and the planner would ask for it for ever. Only `getDocument()` does
    without: a handler must not get changed text. An id with a replaced
    character is never stored as the place of a scan, because it sorts elsewhere
    (`unreadableIds.ts`).

### Cron tasks

31. **A cron run owns its task only while its entry is the first one in
    `runLog`.** Every claim puts its entry first, so the renewal and the outcome
    use `getOwnRunFilter`. Old versions sort the entries by time, so after a
    wrong clock theirs can come second; the filter knows them by the server
    time, which they never write.

32. **A cron record says why it is due.** The claim of an ordered run sets
    `runSince` to its start, so the order stays due until its end is stored.
    While `intervalRetry.at` equals `runSince`, only the interval function is
    due, not the task. `pastDate` says that the last date of the function was a
    past one, and since when. The same date again runs the task after 5 s, also
    after a success: a queue of items with equal times must not stand still.
    Only after failed runs does the pause grow (up to 5 min).
    Next to a change of the clocks, `cron-parser` can throw or give an earlier
    time. Never ask it only with the stored times (`getNextCronTime`): they stay
    the same, so the task would stand still for ever.

33. **`stopCronTasks()` stops at once and returns the promise of the end.** Many
    callers do not await it, so `runCronTasks` and `polling.isStopping` must
    change before it returns, and the promise must never reject. A new start
    waits for the same promise (`runnerStopPromise`), and a later stop cancels
    that start.
    - A claim that is answered after the stop is given back. `runATask()` must
      read the queue without an `await` before it, or a stopped worker takes a
      call that came later.
    - A waiting `runCronTask()` is rejected through `rejectBeforeStart()`, which
      adds an empty catch. Without it, a call that nobody awaits ends the
      process while other tasks still run.

### Start, stop and callers

34. **A reactive `stop()` can arrive at any point of `start()`.** So a new await
    in `launch()` needs the question `run.stopped` after it. What can go on
    later must ask for itself, and must not touch the parts of a newer run. A
    failed `start()` stops itself, so that the next one begins again. A stopped
    `start()` resolves, also when its abandoned work fails.

35. **A stop waits without a limit only for running tasks**: the handler and the
    write of its outcome, because a task without an outcome runs again. Even
    that write is not repeated until the database is back. Everything else has 2
    seconds together (`StopLimit`). They start again when the last reactive task
    ends, because the last push of the metrics follows. A claim that is answered
    after the stop is given back (`refuseNewTasks`).

36. **The result of a run is the result of the handler** (`callTask.ts`). A
    caller (`cronTaskCaller`, `reactiveTaskCaller`) that rejects ends the run at
    once, because nobody may wait for a handler that hangs. One that resolves
    ends it with the last call of the task, and one that never calls it fails.
    Mongodash itself sets no limit for a handler. Only the app knows how long
    its work may take, and its caller can set one.
    After its caller has ended, a reactive handler does not start any more,
    because the outcome is decided. Cron lets it run and stores its outcome.
    Ask the task filters only through `TaskFilter`: it never throws in a poll,
    and a filter that fails leaves out only its own task.

37. **A handler must not wait for something that waits for handlers.**
    `nestedCalls.ts` finds such calls until the handler ends. A stop, or a start
    of the reactive tasks, then only begins and resolves at once. In a cron
    task, `runCronTask()` is rejected. Cron and reactive tasks have separate
    scopes, because a cron task can really wait for `stopReactiveTasks()`.

### Metrics, HTTP API and transactions

38. **In the `cluster` mode, a scrape shows only the saved totals, and totals
    only grow** (`clusterTotals.ts`). An instance adds its new counts with
    `$inc` and then answers from the registry document. Never add a live counter
    to the answer, and never answer with a part: Prometheus takes a lower value
    for a restart. When the read fails, the answer is empty. `null` means that
    monitoring is off or that the tasks have not started.
    - A failed save is sent again with its old id before newer counts, so it
      never counts twice (`saves`).
    - An instance removes what it cannot read in `totals`, so a new stored form
      needs a new field. Other buckets of the histogram need a new key: the old
      and the new ones would mix in one series.
    - `instances` belongs to 2.x. Do not add it to the totals, because its
      entries disappear later.

39. **A retry must never drop a part of its query**, or it runs more tasks than
    the caller wrote down. So unknown fields, and `undefined` at any depth, are
    refused. The lists stay tolerant: a blank value means "no filter" there.
    Never send only `Number(text)` as an id: it rounds an int64 to the id of
    another document (`createSmartIdFilter`). Answers of the HTTP API go through
    `toJson()`, because `JSON.stringify` cannot write an int64.

40. **A post-commit hook belongs to the current attempt of its session.** The
    driver repeats the callback after a conflict, and then only the hooks of the
    last attempt run. Do not find the attempt by the async context: a queue such
    as p-limit runs a job in the context of an older one, and a lost hook is
    worse than a doubled one.
    `withTransaction()` must reject when the client is closed before the commit.
    The driver takes this for an abort by the callback and resolves, although
    nothing is stored. So `withTransaction()` wraps `endSession()` and notes
    that the session has ended inside the transaction.

## Public API surface

Keep this list in sync when adding/removing exports:

Root `mongodash`:
- Reactive: `reactiveTask`, `startReactiveTasks`, `stopReactiveTasks`,
  `getReactiveTasks`, `countReactiveTasks`, `retryReactiveTasks`,
  `getPrometheusMetrics`, `TaskConditionFailedError`, plus types:
  `ReactiveTask`, `ReactiveTaskHandler`, `ReactiveTaskContext`,
  `ReactiveTaskCaller`, `ReactiveTaskFilter`, `ReactiveTaskRecord`,
  `ReactiveTaskStatus`, `ReactiveTaskQuery`, `ReactiveTaskSchedulerOptions`,
  `RetryPolicy`, `EvolutionConfig`, `CleanupPolicy`, `CleanupDeleteWhen`,
  `DocumentFilter`, `UntypedDocumentFilter`, `AnyIdDocumentFilter`,
  `PagedResult`, `PaginationOptions`, `PrometheusClient`, `PrometheusRegistry`.
  `@internal`: `_scheduler` and its type `ReactiveTaskScheduler`.
- Cron: `cronTask`, `startCronTasks`, `stopCronTasks`, `runCronTask`,
  `scheduleCronTaskImmediately`, `getCronTasksList`, `getRegisteredCronTaskIds`,
  plus types: `Interval`, `IntervalFunction`, `ScalarInterval`,
  `StaticInterval`, `TaskFunction`, `TaskId`, `CronTaskCaller`,
  `CronTaskFilter`, `CronTaskRecord`, `CronTaskRun`, `CronTaskStatus`,
  `CronTaskQuery`, `CronPagedResult`.
- Lock: `withLock`, `LockAlreadyAcquiredError`, `isLockAlreadyAcquiredError`,
  `WithLockOptions`, `LockKey`, `LockCallback`.
- Transaction: `withTransaction`, `PostCommitHook`, `registerPostCommitHook`.
- Utility: `processInBatches`, `getCollection`, `getMongoClient`,
  `OperationalTaskController`, `serveDashboard`, `ServeDashboardOptions`,
  `init`, `InitOptions`, `TaskCaller`, `OnError`, `OnInfo`, `CollectionFactory`,
  `ProcessInBatchesOptions`, `ProcessInBatchesResult`.
- Event codes: `CODE_REACTIVE_TASK_*`, `CODE_CRON_TASK_*` (5) and
  `CODE_MANUAL_TRIGGER`. Every emitted code must be an exported constant.
  Send one event for each thing that happens, because apps count them, and use
  `debug` for notes. Only `reportInterruption()` tells an interruption of the
  change stream.
- Default export: the module itself. `export default` and the assignment to
  `module.exports` at the end of `src/index.ts` belong together, or attw reports
  a problem.

Subpath `mongodash/testing` (not re-exported from the root):
- `waitUntil`, `waitUntilReactiveTasksIdle`, `assertNoReactiveTaskErrors`,
  `configureForTesting`, `resolveWhitelistFilter`, plus types: `WhitelistRule`,
  `WhitelistResolution`, `WaitUntilOptions`,
  `WaitUntilReactiveTasksIdleOptions`, `AssertNoReactiveTaskErrorsOptions`,
  `ConfigureForTestingOptions`, and again `DocumentFilter`,
  `UntypedDocumentFilter`, `AnyIdDocumentFilter`, `ReactiveTaskScheduler`.

Rules:
- Export every type that a public signature uses, from the same entry point.
  Otherwise an app with `declaration: true` gets TS2742 as soon as TypeScript
  has to name it.
- `type-tests/` is an example app that `npm run test:types` compiles against the
  packed library, for every driver line and metrics client, with `skipLibCheck`
  off. It also loads the package with `require` and `import`. Add new public
  exports to `type-tests/consumer.ts`.
- `./testing` stands in `exports` and again in `typesVersions`, for apps with
  the old `node10` resolution.
- The metrics client is an optional peer: `@prometheus-io/client` (tried first)
  or the older `prom-client`. An app may have none, so the emitted typings must
  not import one.

## Build pitfalls

- **The dashboard compiles a part of `src/`**: `task-management/types.ts` and
  everything that it imports, such as `cronTasks.ts` and `ConcurrentRunner.ts`.
  Its `vue-tsc` is stricter and rejects `import * as _debug from 'debug'`. So
  `ConcurrentRunner.ts` uses `require('debug')`. Files that the dashboard does
  not compile can keep the import. After a change of imports, run
  `npm run build --prefix dashboard`.
- `src/` may import only what npm installs with the library: `dependencies` and
  `peerDependencies`. `lodash` is for tests only.

## Driver compatibility

- Supported drivers are 4.9 to 8.x; see "CI matrix" below for what is tested.
- Version differences live in `src/mongoCompatibility.ts`. Do not import `bson`
  directly, use the driver's `BSON` export. The `Timestamp` of bson 8 is not a
  `Long`: use `getTimestampSeconds()`.
- A driver refuses BSON values of another major version. So `reactiveTask()`
  refuses a client of another one. Cron tasks and `withLock()` work with it, as
  long as they send no BSON value of our own driver. So the ids of locks and
  claims are texts.
- Jest runs with `diagnostics: false`, so tests are not type-checked;
  `npm run test:ts` is.
- The source must compile against the typings of every supported driver. Those
  of 4.x are the strictest about `$set` and lack the `BSON` export.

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
- **The middle server (8)** runs once with each driver that still gets
  releases. The drivers do not treat servers 7, 8 and 9 differently.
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
`--node`, `--mongo` or `--driver` runs one of them locally in Docker, in a copy
of your checkout.

## Testing conventions

- Jest picks up every file in `test/` but `testHelpers*.ts`, also the older ones
  without `.test.ts` in the name (`LeaderElector.ts`, etc.).
- `getNewInstance()` resets modules and returns a fresh `mongodash` with hooks
  (`initInstance`, `setOnError`, `cleanUpInstance`). Always
  `await instance.cleanUpInstance()` in `afterEach` or `afterAll`. It rejects
  after an unexpected error: a test that expects errors calls `setOnError()`.
- The `collectionFactory` of `initInstance` ignores the options of the library,
  such as the read concern. A test about them passes `collectionFactory: null`.
- Internal options are no options of `init()`. For short waiting times, use
  `configureForTesting()` or `_scheduler.updateInternalOptions()`.
- Helpers: `createGate()` holds code at one point,
  `createReusableWaitableStub()` waits for the next call,
  `createPlanningProbe()` proves that a change caused nothing,
  `interceptWrites()` disturbs the outcome of a run, `FaultyProxy` cuts or
  silences a connection, `shiftClientClock()` moves the clock.
- Wait with `waitUntil()` for the condition that the test needs, not for a fixed
  time. Hosted runners sometimes stall a database write for hundreds of
  milliseconds, so do not assert an order that depends on how long a write took.
  Under fake timers, wait for pending queries before advancing the clock.
- Do not `expect()` inside a handler: a failed one only fails the run, and one
  that never runs proves nothing. Let the handler record, and compare outside.
- A write that changes nothing causes no change event. To test that equal
  watched values cause no run, change an unwatched field in the same update.
- Do not compare a sent `ObjectId` with `toEqual()`: with drivers 4.x, equal ids
  can differ. Use text ids.
- `filterTruthTable.test.ts` compares every use of a filter with a real
  `find()`. `FULL_FILTER_TABLE=1` runs the full table.
- `cronTasks.races.regression.ts` is coupled to the implementation on purpose:
  it uses fake timers and stubs of the collection, and a comment says which
  invariant each test pins. A failure there needs analysis. The other
  `cronTasks.*` files test behaviour. Run all of them before a refactor of the
  scheduler.

## Git / commit conventions

- **commitlint** (`commitlint.config.js`) wants type and scope in lower case, a
  subject without a capital letter at the start and without a period at the
  end, and at most 100 characters in the first line.
- Breaking changes use the type `breaking`; the `feat!:` form is rejected.
- Scopes in use: `reactive-tasks`, `api`, `cron`, `dashboard`, `release`,
  `deps`, `leader-elector`, `testing`, `concurrent-runner`.
- Husky pre-commit runs lint-staged (organize-imports + prettier) and
  type-checks `src/`. commit-msg runs commitlint. If it fails, rewrite the
  message, never use `--no-verify`.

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
  The compare links in `CHANGELOG.md` need these tags. If only this step
  fails, use "Re-run failed jobs": the job finds the version on npm and goes on.
- Release runs do not overlap (`concurrency: release`), so two quick
  merges cannot both try to publish the same version.
- A flaky CI job: `gh run rerun <run-id> --failed`.

## Non-obvious code locations

- **Task filter** (`queryFilter.ts`): a `find()` query that MongoDB evaluates in
  every place. Nothing may interpret or translate it. Everything uses the
  simple collation (`FILTER_COLLATION`), because the change stream has no other.
  Only the stream needs another form of the filter (invariant 16).
- **Dashboard HTTP API** (`task-management/apiDefinition.ts`): defines the
  routes, their fields and their responses. The checks of the requests
  (`apiInput.ts`) and `dist/openapi.json` (`npm run build:openapi`) come from
  it. Do not check a field or add a route anywhere else.
  `openApiContract.test.ts` compares it with real responses.

## Documentation

`docs/` is a VitePress site and is also shipped in the package, so each page
must make sense as plain Markdown. `CONTRIBUTING.md` says how to build and check
it. `docs/AGENTS.md` is for agents of our users, not for work on this repository.

- **One idea carries the docs**: a reactive task is a rule about the data that
  Mongodash keeps true. New pages build on it and on the same example, the
  invoice for a paid order.
- **A rule is explained in one place.** Guides give the short answer and link to
  it; every option and export is in `docs/reference/`.
- **Write paragraphs.** No lists with bold labels, no "See X" sentences, at most
  two callouts per page, sentence case in headings, no marketing words.
- **An example must be safe to copy**: a fixed date in the `filter` when old
  documents must not be handled, idempotent work, a time limit for each call.
- **Addresses are public.** Error messages of released versions and the
  changelog link to pages and headings. Move one only with an entry in
  `docs/.vitepress/redirects.ts`. The headings `#koa` and
  `#bundled-applications` of the dashboard page must stay.

## Things I deliberately did NOT do

Recorded so nobody re-debates them next time:

1. **Did not reorganize `src/` into `/infra` vs `/features`.** High-risk diff
   for zero user benefit.
2. **Did not introduce a `MongodashError` base class.** Existing `instanceof`
   checks work, and users refer to `TaskConditionFailedError` and
   `LockAlreadyAcquiredError` by their exact class.
3. **Did not convert the flat API to namespaces (`CronTasks.trigger()`).**
   Breaking. No discovery win over autocomplete on flat exports.
4. **Did not remove the `_scheduler` export.** `OperationalTaskController`
   needs it; external users may too.
5. **Did not rename legacy test files** without `.test.ts`. Pure churn.
6. **Did not add mutation testing to CI.** The `test:stryker` script
   exists for manual pre-release runs; wiring it into every PR would
   double or triple CI time.
