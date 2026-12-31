# Increasing Bandcamp request rates

## Why this is out of scope

A slow initial mailbox import can spend much of its time waiting for the app's own request budget.
An import with no HTTP 429 responses tells us only that those requests succeeded or failed for
other reasons. It cannot establish how much faster the app could safely go.

Keep the existing pacing, shared cooldowns and server retry deadlines. Saving progress across
restarts would let a listener leave a large import without having to repeat completed work.
Correct handling of server deadlines remains important independently of throughput.

## Prior requests

- [MAE-202](https://linear.app/floyd-haremsa/issue/MAE-202) for recovering request capacity after rate limits or idle periods
