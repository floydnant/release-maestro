---
status: accepted
---

# Diagnostics keeps Bandcamp request details in memory

Even public release URLs can reveal which artists a listener follows. The request journal keeps
only counts by second. An opt-in console trace holds details in memory for the duration of a
request and prints them when it finishes. The rotating logs record import summaries, sampled waits and HTTP 429 responses
so a reader can distinguish time in the queue from a server rejection. File rotation determines
how much of this evidence survives a restart.

## Recognizing the same URL again

A listener investigating a failed lookup may restart the app. Give the same normalized release
URL a stable diagnostic ID across sessions and any reports from one installation.
Derive it with HMAC using a random key kept outside the log directory and all exports. Each
installation generates its own key. A public, unkeyed hash would let readers match known release
URLs against every log.

Use the feed's release URL normalization for public album and track links. Exclude credentials,
queries and fragments before deriving an ID. A track and its parent album keep distinct IDs, as do
different addresses in a redirect chain.

## Consequences

- The rotating logs omit release URLs. The release feed retains its own data.
- The rotating logs include URL IDs only for incidents such as HTTP 429 responses and failed
  lookups. Aggregate statistics omit URL IDs.
- These IDs are pseudonyms. If someone identifies a release in one log, they can recognize it
  in other logs from the same installation.

## Constraints on any future viewer or report export

The app ships the local files and their reader guide. If a viewer is added, limit its request
history to the latest 1,000 requests in memory and strip query strings and fragments from
displayed URLs. Keep any separate history of import summaries and aggregate traffic statistics
for 30 days. An explicit export may include IDs for selected requests still in memory, including
successful ones. Explain the linkability of those IDs in the export preview.
