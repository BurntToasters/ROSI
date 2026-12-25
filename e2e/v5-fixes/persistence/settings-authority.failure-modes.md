# Settings authority: failure modes

Rust owns settings ordering, derived rules, presets and privacy checks
(`src-tauri/src/settings/`). Checks in quotes are `it` titles in
`settings-authority.spec.js`, run by `run.mjs` in two launches that share one
profile (`live`, then `relaunch`). "Review" means no scenario can provoke the
failure without a seam this suite does not have.

## Ordering and clients

| Failure | Check |
| --- | --- |
| An edit and another writer both read the old file, and one write is lost | "keeps both of two concurrent writes" |
| A repeated, older or zero `seq` is applied, or a refusal changes state | "refuses a repeated or older seq without changing anything" |
| A renderer from before a reload overwrites a newer edit | "refuses an edit from before a reload" |
| A barrier accepts a ticket from a replaced or never opened client | "refuses an edit from before a reload", "refuses a barrier without an open client" |
| A barrier waits for a `seq` that is never sent and hangs | "times out a barrier for an edit that never arrives" |
| A barrier returns settings before a slow save landed | "waits for a slow save before answering" |
| A barrier wakes on another client's edit and passes, or waits out the full timeout | "wakes a waiting barrier when a new client opens" |

## Failed and refused saves

| Failure | Check |
| --- | --- |
| A barrier passes although the latest edit failed to save | "fails closed after a failed save until a later save succeeds" |
| A later successful save does not clear the failure | same |
| A refused privacy value blocks the other keys of the patch | "raises the privacy epoch for a refused privacy value and saves the rest" |
| A refused or failed privacy edit leaves the old privacy epoch valid | that case, and "raises the privacy epoch only for unaccepted privacy changes" |
| A failed edit without privacy keys raises the epoch | "fails closed after a failed save until a later save succeeds" |
| An accepted privacy edit by the current client raises the epoch | "raises the privacy epoch only for unaccepted privacy changes" |
| A malformed change is applied, or raises the epoch | "refuses a malformed change without writing" |

## Changes that arrive from elsewhere

| Failure | Check |
| --- | --- |
| Another command changes the proxy between a click and its barrier | "raises the privacy epoch only for unaccepted privacy changes" |
| An import changes the cookie or proxy choice between a click and its barrier | same |
| The file is edited on disk and the barrier serves it as confirmed | same |
| A newer ROSI owns the file and media proceeds, or close is blocked | "treats a newer file as durable for lifecycle and refuses media" |
| A damaged file makes media continue with default (direct) network settings | "refuses media on a damaged file and repairs it with a new privacy epoch" |

## Derived rules, presets, sections

| Failure | Check |
| --- | --- |
| Turning conversion off discards originals on the next conversion | "keeps originals when conversion is turned off" |
| A profile leaves stale flags, or Audio keeps conversion on | "applies each download profile" |
| A Windows save stores a browser other than Firefox | "keeps the platform browser rule" |
| Setup finishes in two writes, or a bad field blocks `firstLaunch=false` | "completes and skips setup in one write" |
| Skip resets settings the wizard never asked about | same |
| A preset copies on-screen state instead of stored settings, or formats without Custom | "saves presets from the stored settings" |
| A name differing only in case adds a second preset or changes the ID | same |
| A slug collision produces a duplicate ID | same |
| A 21st preset is accepted, or an overwrite at 20 is refused | "enforces the preset limit and name rules" |
| An invalid name or format ID is stored | same |
| Delete removes the wrong preset or fails on a repeat | "deletes a preset by id" |
| A section reset misses a key or resets another section's key | "resets each section and nothing else" |

## Updater channel

| Failure | Check |
| --- | --- |
| Resetting Application leaves the updater on the old channel | "tells the updater about a channel reset" |
| A reset that leaves the channel alone starts an update check | same |
| A slow Application reset overwrites a channel chosen after it | "keeps a newer channel choice over an earlier section reset" |

## Events

| Failure | Check |
| --- | --- |
| A writer changes settings without `settings-changed` | "announces every writer with a new revision" |
| An older snapshot arrives after a newer one with no way to tell | same (revisions are strictly increasing) |

## Lifecycle

| Failure | Check |
| --- | --- |
| Close finishes while an edit is still pending, losing it | "keeps a pending edit across close" (live), "has the pending edit at the next launch" (relaunch) |
| Close destroys the window although the edit failed | "stays open when the close barrier fails" (relaunch) |
| Restart or install proceeds although the latest edit failed | "refuses restart and install after a failed save" |
| A lifecycle barrier is blocked by a privacy epoch mismatch | "ignores the privacy epoch for lifecycle barriers" |
| A reset races a save and the save lands over the defaults | Review: `update_settings` holds `SAVE_FENCE` for read across its write, as `save_settings` does. The existing `settings-reset-all` scenario covers reset itself |
| `SAVE_FENCE`, the channel turn and the state lock are taken in opposite orders | Review: the order is fence, channel turn, state lock; a barrier takes only the state lock. "keeps a newer channel choice over an earlier section reset" runs all three concurrently |
| A barrier holds the state lock while it waits, so the edit cannot apply | "waits for a slow save before answering" |
| A panic while the state lock is held makes every later command fail | Review: every lock and wait recovers a poisoned guard |

## Seams (E2E builds only)

- `e2e-settings-save.json` in the data directory: `{"delayMs": n, "fail": bool}`.
  The next `update_settings` removes it, sleeps before taking any lock, then
  fails its write when `fail` is true.
- `update_settings` change `{"type": "e2eBarrier", "ticket", "lifecycle"}` runs
  `barrier_for_media` or `barrier_for_lifecycle` on the blocking pool. It has no
  client or `seq` of its own and writes nothing.
