---
name: rxjs-streams
description: How Release Maestro uses RxJS for asynchronous pipelines, in BOTH the Electron main process (`apps/maestro-electron`) and the Angular renderer (`apps/maestro-renderer`). Covers when a stream beats async/await, choosing flattening operators, wrapping callback and child-process sources, batching, cancellation, and subscription lifetime. Use for any work on scan/import progress streams, IPC event streams, or anything that arrives over time. For renderer state and component structure see angular-patterns.
---

# RxJS Streams

This repo uses RxJS deliberately and narrowly: **for work where time is part of the problem.** Streams
that arrive over time, work that must be cancelled or sequenced, several sources combined,
backpressure. Everywhere else, plain `async`/`await` is correct and shorter.

That test applies identically on both sides of the IPC boundary. The main process streams scan and
import progress; the renderer consumes those streams and turns them into state.

## When RxJS, when async/await

**Use a stream** when any of these is true: values arrive more than once, the consumer may need to
cancel, order or concurrency between operations matters, two sources must be combined, or a producer
outpaces its consumer.

**Use `async`/`await`** for a single request/response — most IPC handlers, most repository reads. A
one-shot wrapped in an `Observable` is noise. `firstValueFrom` exists for the seam where a stream API
has to be consumed once.

**Don't use RxJS for synchronous derived values.** In the renderer that is `computed()`; on the backend
it is a function.

## Choosing the flattening operator

This is the decision that matters most, because it is behavior rather than style, and the wrong choice
produces bugs that pass every test.

- **`switchMap`** — cancel the in-flight one, latest wins. Supersedable work: search, navigation, a
  re-triggered load.
- **`concatMap`** — queue, preserve order, drop nothing. Sequential writes, ordered persistence,
  batched inserts.
- **`exhaustMap`** — ignore new work while busy. Idempotent triggers: submit buttons, "start scan".
- **`mergeMap`** — full concurrency, no ordering guarantee. Only when order and cancellation genuinely
  do not matter.

A `mergeMap` where `exhaustMap` belonged starts two of something on a fast double-click, and
[ADR 0001](../../../docs/adr/0001-main-process-owns-scan-lifecycle.md) says exactly one scan runs
app-wide — so this is a live correctness constraint here, not a style preference. Never nest
subscribes to avoid the choice; flatten and pick.

## Patterns already in this codebase

Read these before inventing a new shape.

**Wrapping a non-Rx source.** `apps/maestro-electron/src/app/services/email/apple-mail.repository.ts`
turns a spawned AppleScript process into an `Observable` via a `Subject`: `next()` per parsed message,
`complete()` once the process has exited and every queued message is handled, and the `AbortSignal`
tears it down. When wrapping a source that
emits, this is the shape — a `Subject` you own and complete, not a bare `new Observable` with manual
bookkeeping.

**Desktop events.** Declare each notification with `defineIpcEvent` in the core IPC contract.
Use an event name such as `scanStatus`. The renderer exposes it as a shared, readonly observable
property, `electronService.api.scanStatus$`. See `LibraryService` for how to combine events with
request results using `scan` and expose the reconciled state through `toSignal`.
[`ElectronService`](../../../apps/maestro-renderer/src/app/core/services/electron/electron.service.ts)
adapts preload callbacks with `fromEventPattern` and `share`. The first subscriber attaches the
listener and the last unsubscribe removes it. Services own any state that late subscribers need.

**Sharing one source between branches.** Use `connect`, which subscribes the source only after the
selector's result is subscribed. Branches that result subscribes at once, as `merge` does, see every
value; `concat` subscribes its later branches only after the earlier ones complete, so with a cold or
synchronous source they miss what has already gone by. Subscribing to a cold source twice runs it twice, and `share()` does not help
with a synchronous one: it completes before the second branch subscribes. `feed/email-import-pass.ts`
shares its export this way.

**Parallel preparation, ordered persistence.** Prepare items concurrently with a bounded `mergeMap`,
hold them in a plain queue that releases them in source order, and persist with `concatMap` so writes
keep that order. Wrap the `concatMap` in `materialize`/`dematerialize` when an error or completion
must wait behind the writes already queued. The email import pass is the worked example.

**Batching a fast producer.** Write batches with `concatMap`, so they land in order. When items
already arrive in order, `bufferCount(n)` then `concatMap` is the idiom; when readiness depends on
earlier items, let the ordering queue cut the batches, as the import pass does.

**Carrying errors across a boundary.** The import pass turns a failure into state and an ordinary
terminal progress update (`completed`, `cancelled` or `error`), so the outcome survives the IPC hop.
A raw error thrown inside a stream does not cross `ipcRenderer` intact.

**Combining independent progress sources.** The pass `merge()`s its export and save progress into
one stream, then `concat`s the terminal update after both, so the renderer subscribes once.

## Cancellation

Cancellation is explicit here, and it is usually an `AbortSignal` arriving from an IPC call rather than
an unsubscribe. When a stream owns a resource — a child process, a file handle, a worker — wire the
signal to tear that resource down and complete the stream. Do not rely on the consumer unsubscribing;
in the main process there may not be one.

A cancelled stream must still terminate cleanly. See
[ADR 0003](../../../docs/adr/0003-unreachable-folders-make-their-tracks-missing.md) for why a
cancelled scan's partial results are treated differently from a completed one — cancellation changes
the meaning of the data, not just the control flow.

## Subscription lifetime

- Tie renderer subscriptions to `takeUntilDestroyed()` so stream teardown removes the preload
  listener when the component or service is destroyed.
- In the main process, complete the `Subject` you created. A `Subject` that never completes is a leak
  with a long fuse.
- **Manual `.subscribe()` needs a reason.** Prefer landing a stream in state — see angular-patterns
  for `toSignal`/`toObservable` — over subscribing to assign.

## Testing streams

`apps/maestro-renderer/src/test/mocks.ts` uses `NEVER` and `Subject` to hold a stream open or drive it
by hand. Renderer E2E covers progress-stream UI through the scenario harness's `emit` helper rather
than through real observables — see `docs/testing.md`.
