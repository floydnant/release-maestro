---
status: accepted
---

# Diagnostics keeps Bandcamp request details in memory

Even public release URLs can reveal which artists a listener follows. Diagnostics keeps individual
Bandcamp requests in memory so the listener can inspect a slow import without creating a permanent
record of every release lookup. Import summaries and aggregate traffic statistics survive restarts
for 30 days so the listener can compare local queue delays with server rate limits across imports.

## Recognizing the same URL again

A listener investigating a failed lookup may restart the app and send a second report. Give the
same normalized release URL a stable diagnostic ID across sessions and reports from one installation.
Derive it with HMAC using a random key kept outside the log directory and all exports. Each
installation generates its own key. A public, unkeyed hash would let readers match known release
URLs against every report.

Use the feed's release URL normalization for public album and track links. Exclude credentials,
queries and fragments before deriving an ID. A track and its parent album keep distinct IDs, as do
different addresses in a redirect chain. The request history shows how those addresses relate.

## Consequences

- The local request view holds the latest 1,000 requests and can show public release URLs without
  query strings or fragments. The rotating logs and persisted summaries omit those URLs. The
  release feed retains its own data.
- The rotating logs include URL IDs only for incidents such as HTTP 429 responses and failed
  lookups. Aggregate statistics omit URL IDs. An explicit export can include IDs for all the
  selected requests still in memory, including successful ones.
- These IDs are pseudonyms. If someone identifies a release in one report, they can recognize it
  in other reports from the same installation. Explain this in the export preview.
- A user who needs individual redirects and timings for support can export a report before the
  request leaves memory. Restarting the app clears the request history.
