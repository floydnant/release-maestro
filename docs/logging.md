# Diagnostic logging

Settings → Support → Open log folder reveals the local logs and the [reader guide](./diagnostics/README.md).
The adjacent Copy log folder path button copies the same directory to the clipboard. The path can include your username.
Development instances use `.app-data.dev/log`. The app data override also isolates the diagnostic
files and the installation key for tests.

Electron main owns the only file writer. Named renderer calls use the desktop IPC contract and the
same sender and frame checks as the other desktop requests. DevTools receives each named event in
both builds. Electron mirrors Chromium console text, including repeats. Original exceptions go
to the console even when stdout or stderr is redirected. The desktop bridge carries up to
16,384 characters of the renderer stack separately for the terminal. The file writer receives only
the filtered entry. **Treat terminal captures and pipes as private.**
In the local files, Chromium messages
are grouped by severity, category and safe details, with at most 32 distinct groups per window
during a five-second burst. DevTools retains the original messages.
The Rust worker uses stderr for timestamped JSON and reserves stdout for its request protocol.
Use `RELEASE_MAESTRO_LOG_LEVEL=debug` for worker request correlation in a packaged build.

Choose stable event names at the operation owner. Allow only bounded scalar fields in
`diagnosticFields`. Add renderer names to the preload schema. Never supply settings, credentials,
mail contents, paths, URLs, pages or metadata as fields. Pass the original exception separately.
The writer keeps unfamiliar exception messages after targeted scrubbing. Use `ApplicationError`
for actionable application codes independently of the message. Keep payloads out of exception
messages at their source. When an external error can contain unmarked private data, suppress its
text by type as for Apple Mail and metadata errors. The scrubber cannot identify every free-form
value. Review files before sharing. Do not log individual files, scan ticks or successful request URLs.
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

## Source maps

Electron embeds the checkout revision at build time. The same revision is an Nx input for
bundling and packaging. The Build workflow archives hidden JavaScript maps separately from
installers, without embedded source contents. Use the matching commit for source text. For local
production builds keep the maps in `dist/apps/maestro-electron` and `dist/apps/maestro-renderer/browser`
alongside the exact generated bundles. See the [reader guide](./diagnostics/README.md) for lookup.
