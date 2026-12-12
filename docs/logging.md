# Diagnostic logging

The Electron main process writes diagnostic events to `appPaths.log/main.log`. The file rotates to
`main.old.log` at 5 MiB, so an installation keeps about 10 MiB of logs. Development worktrees use
their own `.app-data.dev/log` directory. `RELEASE_MAESTRO_APP_DATA_DIR` overrides that root for
tests and isolated instances.

If the backup cannot be replaced, rotation keeps complete recent records from the last 256 KiB
of the current file. Preview and export skip malformed lines left by older rotations or interrupted
writes. At startup the logger separates an unfinished last line from the new session and restricts
existing logs to the current user on POSIX systems.

The main process uses the Node transport from `electron-log` to avoid its generic Electron IPC listener.
`createMainLogger` writes main-process events, and the typed
`diagnostics:log` IPC channel accepts renderer events. `createRendererLogger` writes every event to
the browser console before sending it to main. The web build keeps the console sink. The Rust
metadata worker writes JSON diagnostics to stderr; the main process reads them one line at a time.
In debug mode, match `worker.request.started` to `protocol.request-received` by `requestId`.
The worker's stdout remains reserved for the JSONL request protocol.

Unhandled main-process promise rejections and uncaught exceptions pass through the shared sanitizer
before reaching the diagnostic file.

Production files contain `info`, `warn`, and `error` events. Development files also contain `debug`.
Set `RELEASE_MAESTRO_LOG_LEVEL=debug` to include debug events in a packaged app and the Rust worker.
The main-process terminal and renderer DevTools show every level in either mode.

Use a stable event name and scalar fields. Record operation IDs, counts, durations, outcomes, and
error codes at the owner of an operation. Do not log each scan file or import progress tick. Never
pass settings, email content, metadata payloads, whole domain objects, full paths, or URLs to a
logger. The shared logger removes common paths, URLs, and email addresses from strings as a second
line of defense. Review any new string field for private content before adding it.

A scan uses its existing `scanId`. Each email import keeps one `importId` when a manual request
takes over an automatic import. Switching mailboxes starts a separate import with a new ID.
For import errors, record the error type and code with `diagnosticErrorSummary`. Apple Mail error
messages can contain the configured mailbox name; the full message remains available to the UI.

Settings → Support → Diagnostics shows the latest 20 events, newest first. Search this preview by
event, source, scope, level, or field name and value. The warnings and errors filter works alongside
search. Expand a row to inspect the timestamp and fields or copy that event as JSON.

Open the log folder or export both bounded files as JSONL in chronological order. Preview filters
do not affect the export. The export adds the app
version and platform. It excludes the database and settings. Review the export before sharing it.
No log is uploaded automatically.

Use `pnpm exec nx test maestro-core`, `pnpm exec nx test maestro-electron`, and the Electron
diagnostics E2E spec to check sanitization, the IPC hop, file output, worker forwarding, and export.
The packaged Electron suite checks the production path and file URL build.
