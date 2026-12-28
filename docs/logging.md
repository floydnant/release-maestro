# Diagnostic logging

Settings → Support → Open log folder reveals the local logs and the [reader guide](./diagnostics/README.md).
Development instances use `.app-data.dev/log`. The app data override also isolates the diagnostic
files and the installation key for tests.

Electron main owns the only file writer. Named renderer calls use the desktop IPC contract and the
same sender and frame checks as the other desktop requests. DevTools receives each named event in
both builds. Chromium warnings are recognized by category without retaining arbitrary console text.
The Rust worker uses stderr for timestamped JSON and reserves stdout for its request protocol.
Use `RELEASE_MAESTRO_LOG_LEVEL=debug` for worker request correlation in a packaged build.

Choose stable event names at the operation owner. Allow only bounded scalar fields in
`diagnosticFields`. Add renderer names to the preload schema and main event names, worker
events and scopes to `logging/report-events.ts`. Main loggers and the worker decoder use this
same vocabulary. The report reader skips unrecognized names and marks a gap. Omit settings, credentials, message
text, mail contents, paths, raw URLs, pages and metadata. Keep error types, safe codes and stack
positions. Do not log individual files, scan ticks or successful request URLs.
[ADR 0008](./adr/0008-diagnostics-keeps-bandcamp-request-details-in-memory.md) governs URL IDs.

`localRecord` assigns a session and sequence number. `toLogRecord` maps the compact record to
OpenTelemetry semantics offline. No exporter runs. Normal writes batch for up to 100 ms and drain
early at 64 KiB. Pending and in-flight batches are bounded independently. A write failure leaves
the app running. The next successful batch reports lost data. Shutdown flushes inside the shared
ten-second deadline. If cleanup is still running with 250 ms left, the app records the current
step and requests an asynchronous flush. A stalled disk can prevent that record from reaching the file.
Only the uncaught exception monitor attempts a synchronous append. If Electron continues running,
subsequent events resume ordinary batching.

The installation key stays in the configuration directory. First launch publishes a completed
private file with a hard link so concurrent launches use the same key. If the filesystem cannot
create that link or the existing key is unsafe, logging continues without release IDs and records
`diagnostics.identity.unavailable`. Keep the configuration directory out of support reports.

## Watch a running operation

Open Settings → Support → Diagnostics or press Cmd/Ctrl+Shift+D. Overview reads the current
scan and import from their owners. In Logs, Cmd/Ctrl+F focuses search. Scrolling away from the
newest row, inspecting an event or choosing Pause holds the current view. Resume catches up.

Diagnostics has a separate preload and root component. Only the main window receives mail progress
and artwork. macOS keeps Diagnostics open when the main window closes. Other platforms close both.
The viewer reads the newest page first. It tracks live appends and older history separately across rotation, prioritizing live delivery. It checks
for changes every 250 ms when caught up. Closing the window stops delivery. No reader timer runs
in main. A gap means some events could not be retained, saved or read.

## Investigate Bandcamp traffic

After five seconds without visible progress, the title bar and Apple Mail settings explain the
current wait. A cooldown affecting an import appears immediately. For known deadlines, the app shows
the local date and time for waits of at least two minutes, then counts down in seconds. The gate can still be waiting on another constraint. Details opens
the import in Diagnostics.

Bandcamp reads gate state, traffic, imports and recent requests once a second while selected.
A revision avoids retransmitting unchanged history. The observer never loads a release.
The main process batches changes to `bandcamp.jsonl` for ten seconds and flushes on shutdown.
The [local reader guide](./diagnostics/README.md) defines counts, intervals and retention.

A full export and the next small import share one request gate. The gate restores
capacity after successful background responses. It keeps the reduced rolling allowance
and respects the entire server cooldown, even when it exceeds a single timer.

In fake-clock replays, shortening spacing after idle time or skipping admissions for
cached pages could trigger extra rejections. An empty feed automatically loads new
releases when the import completes. Even finishing only the cached lookups early can
move that load inside a previous burst. The gate therefore preserves the pacing of
queued lookups. The replay limits are synthetic. Neither the observer nor stored history
participates in admission.
See [pacing changes](./diagnostics/README.md#interpret-pacing-changes) for the recorded reasons.

## Prepare a support report

Select Reports in Diagnostics, or Create report on an import. Main reads the two bounded files,
copies in-memory measurements and revalidates the records. The preview and save share one immutable
sequence of JSON Lines pages. Switching sections during a save leaves the write active. Closing or
reloading Diagnostics releases its preview. New events belong to the next preview.

Use a private local folder outside app storage. The save dialog chooses the path. The app writes a
private sibling file and replaces the destination after the write succeeds. On Windows this requires
Windows PowerShell and a local drive with file permissions. The Windows helper creates a protected
file for the current user, checks the access rules and then copies the report bytes from standard
input. An unavailable helper or unsupported filesystem fails the save. See the [reader guide](./diagnostics/README.md)
for the record order, selection boundaries and privacy implications.
