# Persistence fixes: failure modes (findings 2, 3, 15, 16)

Written before the production changes. Each row names the way a fix could
fail and the check that catches it (E2E spec mode in
`persistence-acceptance.spec.js`, or a review check where E2E cannot see it).

## Finding 2: stats and activity wiped when damaged

| #   | Failure mode                                                                | Guard                                                                                                       |
| --- | --------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| 2.1 | Damaged download-stats.json is replaced by defaults without a recovery copy | `stats-damaged`: resetStats leaves a `download-stats.recovery-*.json` with the original bytes               |
| 2.2 | Unreadable download-stats.json (directory, EACCES) is overwritten           | `stats-unreadable`: resetStats returns an error and the path is still the directory                         |
| 2.3 | Oversized stats file (over 4 MB) is treated as damaged and replaced         | Review check: guard uses the loader bound (`MAX_STATS_FILE_BYTES`); the spec covers only the directory case |
| 2.4 | Damaged download-activity.json is replaced without a recovery copy          | `activity-damaged`: clearDownloadActivity leaves a recovery copy with original bytes                        |
| 2.5 | Unreadable download-activity.json is overwritten                            | `activity-unreadable`: clearDownloadActivity returns an error and bytes are unchanged                       |
| 2.6 | Recovery copy overwrites an earlier recovery copy (same name)               | Names carry a fresh uuid; review check on the name format                                                   |
| 2.7 | Recovery copy write fails but the primary is still replaced                 | Guard returns Err before the primary write; review check on `?` ordering                                    |
| 2.8 | A valid file is copied to a recovery file on every save                     | `stats-damaged`: a second save leaves exactly one recovery copy                                             |
| 2.9 | Logged error missing when a save is refused                                 | Review check: refusals go through the existing `logging::error` path                                        |

## Activity initial read failure (audit)

Written before the change. `load` used to turn every read error into an empty
list. Records accepted after an unreadable startup file then replaced the
unreadable file as soon as a write succeeded, dropping the history that was
never read. The fix keeps a retry marker until the file is read, retains the
accepted records in memory, and merges the file's records by id before a retry
or the shutdown flush.

| #   | Failure mode                                                                                  | Guard                                                                                                                                                                                                                                  |
| --- | --------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| I1  | An unreadable startup file is treated as an empty history, so the next save overwrites it     | `activity-initial-read-unavailable`: a queue cancel records a completion while `download-activity.json` is a directory; `getDownloadActivity` must contain it and the path must still be a directory, so no save happened.             |
| I2  | A retry or flush loses the records that were unreadable at startup                             | Same mode: the original file returns with one old record, then the window closes. The saved file must contain the old record once.                                                                                                      |
| I3  | The accepted record is duplicated when it is also already on disk                              | Same mode: the restored file already contains the accepted record. The saved file must contain it exactly once.                                                                                                                         |
| I4  | The merged list loses newest-first order                                                      | Same mode: the accepted record is newer than the restored record, so it must be first in the saved file.                                                                                                                                |
| I5  | A missing file is treated as unreadable and blocks every later save                           | Review check: the loader distinguishes `Ok(None)` (missing, no retry) from a bounded-read error (retry). A missing file still takes the normal write path.                                                                               |
| I6  | A damaged file is retried forever instead of getting the recovery copy and a rewrite          | Existing `activity-damaged` mode must still pass; review: invalid UTF-8/JSON and the wrong shape are loaded as damaged, not unavailable.                                                                                               |
| I7  | A newer-schema file is overwritten by the retry merge                                         | Existing `activity-newer-schema` mode must still pass; review: the merge reads but never bypasses `ensure_schema_not_newer` in `persist`.                                                                                              |
| I8  | A legacy bare-array activity file stops loading                                               | Existing `activity-legacy-array` mode must still pass; review: the loader still uses `list_items`, and the merged save writes the current `schemaVersion` envelope.                                                                      |
| I9  | Clear now succeeds over an unreadable file because a retry marker exists                      | Existing `activity-unreadable` mode must still pass, and the clear path does not merge or ignore the guard.                                                                                                                            |
| I10 | A failed retry writes the in-memory list after the file became unreadable again               | Same mode plus review: while the retry marker remains set, record and flush keep the list in memory and do not call `persist`; the marker clears only after a successful read.                                                          |
| I11 | Dropped records lose their recovery copy when the re-read drops them                          | Review: the reload uses the same `load` path, so dropped records still copy the original bytes before the next save.                                                                                                                    |
| I12 | The retry scans the file on every read instead of only after a failed startup read            | Review: the marker is set only by a failed initial read and is cleared by the first successful reload or a successful clear.                                                                                                           |

## Finding 3: schema versions and previous-generation backup

| #    | Failure mode                                                               | Guard                                                                                                                                                                                                                 |
| ---- | -------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 3.1  | Writer emits an envelope the reader cannot parse                           | `queue-legacy-array` adds an item and parses the envelope the app wrote (`schemaVersion` 1). Not guarded: no mode restarts the app and reads its own envelope back, so the reader side of the round trip is unproven. |
| 3.2  | Legacy bare-array queue is rejected after upgrade                          | `queue-legacy-array` loads a bare array and sees its items                                                                                                                                                            |
| 3.3  | Legacy bare-array activity or stats is rejected                            | `activity-legacy-array` and `stats-legacy-object` (review: loaders accept both shapes)                                                                                                                                |
| 3.4  | Newer schema file (`schemaVersion: 2`) is rewritten                        | `queue-newer-schema`, `activity-newer-schema`, `stats-newer-schema`: bytes unchanged after writes                                                                                                                     |
| 3.5  | Newer schema file is silently accepted for writes with no logged error     | Review check: guard error reaches `logging::error`                                                                                                                                                                    |
| 3.6  | Backup is still an identical copy of the primary                           | `queue-backup-previous`: after two saves, backup holds the first generation. The wait for that backup write must succeed (asserted, not ignored), or the row fails on the wait.                                       |
| 3.7  | Damaged primary is copied over the good backup                             | `queue-damaged-primary`: backup still parses and holds the last good generation                                                                                                                                       |
| 3.8  | Backup rotation runs when the primary is missing and leaves a stale backup | `queue-backup-previous` second scenario: primary removed, save, backup unchanged                                                                                                                                      |
| 3.9  | Writer and reader disagree on the size limit                               | Review check: writer and reader use the same constant and the same envelope encoder                                                                                                                                   |
| 3.10 | Admission check measures bare-array size while the file is an envelope     | Review check: admission uses `encode_list`, the same encoder as the writer                                                                                                                                            |
| 3.11 | Backup rotation fails silently and the primary is still replaced           | Review check: rotation error returns before the primary write                                                                                                                                                         |
| 3.12 | Legacy import (legacy.rs) copies a file the new reader rejects             | Review check: legacy.rs is unchanged; v4 bare arrays are accepted by `list_items`, and `queue-legacy-array` and `activity-legacy-array` seed bare arrays                                                              |
| 3.13 | Stats `schemaVersion` leaks to the renderer as a changed shape             | Review check: `DownloadStats` is unchanged, the version is added only on write                                                                                                                                        |
| 3.14 | Existing in-file Rust tests break                                          | `cargo test` run by the caller; the flush test asserts backup = previous generation (documented change)                                                                                                               |

## Finding 15: unreadable settings has no recovery path

| #    | Failure mode                                                             | Guard                                                                                                                                                                                                                                                                                                  |
| ---- | ------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 15.1 | Oversized or unreadable settings.json shows defaults with no explanation | `settings-unreadable`: saveSettings with a theme different from the current one returns an error, and getSettings afterwards still returns the theme from before the save (not the refused one). The old `typeof theme === "string"` check passed for any value. Review: the Err branch sets `problem` |
| 15.2 | Message is logged on every call instead of once per launch               | Review check: uses the existing `REPORTED` OnceLock                                                                                                                                                                                                                                                    |
| 15.3 | Message lacks the path or the action                                     | Review check: message names the path, the reason and the fix                                                                                                                                                                                                                                           |
| 15.4 | Save proceeds over an unreadable file                                    | `settings-unreadable`: settings.json (directory) unchanged after saveSettings                                                                                                                                                                                                                          |
| 15.5 | The dialog cannot be observed in E2E                                     | Known gap: only the logged warning and the refused save are checked automatically                                                                                                                                                                                                                      |

## Finding 16: broadcast parameter

| #    | Failure mode                                                | Guard                                                                                                              |
| ---- | ----------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| 16.1 | A call site still passes a snapshot                         | Compile error (`cargo check`)                                                                                      |
| 16.2 | A caller broadcasts while holding the queue lock (deadlock) | Review check: every call site drops the guard first                                                                |
| 16.3 | Emitted queue-update is stale                               | `queue-backup-previous`: the queue read back after each add contains the new item, the state the broadcast carries |

## Refused writes must be visible (re-audit, written before the change)

R1. A newer ROSI version wrote the queue, activity or stats file. This build
refuses to overwrite it, but the refusal is only logged, so queue edits made
in this session silently vanish on restart. Expected: the first refusal per
file kind shows one warning dialog naming the file and the remedy (reopen the
newer version), and the log records that the user was told.
R2. Every later edit in the same session raises the dialog again. Expected: one
dialog per file kind per launch; later refusals are logged only.
R3. The dialog fires from the background queue writer while a modal is already
open or before the window exists. Expected: the dialog is non-blocking and
the write path never waits on it.
R4. A refused write is reported for a file that was not newer (damaged or
unreadable). Expected: those keep their own handling (recovery copy or the
unreadable-file refusal); only the newer-version case uses this dialog.

## Queue fixes Q2 and Q3: backup generation and cancelled recovery errors

Written before the change. Q2 is the idle close, which flushes the queue
twice. Q3 is the recovery error of a cancelled row.

| #    | Failure mode                                                                               | Guard                                                                                                                                                                                                                            |
| ---- | ------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Q2.1 | An unchanged flush rotates the primary into the backup, so the backup equals the primary   | `queue-idle-close-backup`: the spec adds B to a queue saved as A, records the backup hash, and closes the window. The runner hashes the backup again after the app exits. The hashes must match and the backup must hold only A. |
| Q2.2 | The prior distinct generation is lost after an idle close                                  | `queue-idle-close-backup` (same check): the backup URLs are exactly A after the close.                                                                                                                                           |
| Q2.3 | The close path finishes before the backup is compared, so the check passes on a stale file | The spec waits for `Main window closed.` in the log before it ends, so both flushes have run when the runner reads the backup.                                                                                                   |
| Q2.4 | A damaged or missing backup is left as is when the primary is unchanged                    | Review check: an unchanged primary rewrites the backup only when the backup is not a good generation.                                                                                                                            |
| Q2.5 | The unchanged check reads the primary without the size bound                               | Review check: the comparison uses `read_bounded_bytes` with `MAX_QUEUE_FILE_BYTES`.                                                                                                                                              |
| Q2.6 | The guard before replace is skipped for an unchanged snapshot                              | Review check: the newer-schema and size guards still run before the unchanged early return.                                                                                                                                      |
| Q3.1 | A cancelled row's recovery error is dropped on reload                                      | `queue-cancelled-error`: a seeded cancelled row with an error keeps that error in `getQueue` after the load.                                                                                                                     |
| Q3.2 | The error survives the load but is dropped on the next save                                | `queue-cancelled-error`: after a second add, the primary file still holds the cancelled row's error.                                                                                                                             |
| Q3.3 | The cancelled error is unbounded on reload and save                                        | `queue-cancelled-error`: a seeded 2,500-character error reads back as exactly 2,000 characters, the cap used for failed rows.                                                                                                    |
| Q3.4 | The cap cuts the recovery path, which is at the end of the message                         | Known gap: the cap keeps the start of the message. Only messages over 2,000 characters lose the path. yt-dlp errors are far shorter. Recorded, not guarded.                                                                      |
| Q3.5 | Failed rows change shape on save because the same cap now applies to them                  | Review check: the cap value equals the loader's cap for failed rows, so a live failed row and its reloaded copy match.                                                                                                           |
| Q1.6 | Two rows with one URL and differing destinations are lost on reopen (Q1 reopen case)       | `queue-retry-duplicate`: a seeded cancelled row and pending row for one URL both survive the load, and a retry of the cancelled row is refused.                                                                                  |

## Queue fixes Q4: newer-schema backup with a current primary

Written before the change. The primary queue is current, so this version may
save it. The backup belongs to a newer ROSI version and holds bytes this build
cannot reproduce. Q4.2 seeds a v2 shape this build cannot read as a list, so
both the changed save and the unchanged close flush must preserve it.

| #     | Failure mode                                                                                | Guard                                                                                                                                                                                                                                                                 |
| ----- | ------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Q4.1  | A changed save rotates the current primary over a newer-schema backup                       | `queue-newer-schema-backup`: after adding B and C, the backup SHA-256 equals the seeded v2 bytes.                                                                                                                                                                     |
| Q4.2  | An unchanged close flush rewrites a newer-schema backup whose shape this build cannot parse | `queue-newer-schema-backup`: the runner compares the backup hash after the app exits. Review check: the newer check runs before both `write_backup` calls.                                                                                                            |
| Q4.3  | The current primary stops saving because the backup is newer                                | `queue-newer-schema-backup`: the primary still has schema 1 and both new URLs after the adds.                                                                                                                                                                         |
| Q4.4  | Flush or close is refused or blocked because the backup is newer                            | `queue-newer-schema-backup`: both adds succeed, the log reaches `Main window closed.`, and the runner exits 0.                                                                                                                                                        |
| Q4.5  | The notice claims the session's changes were not kept, or never appears                     | `queue-newer-schema-backup`: exactly one recorded warning says the backup was kept unchanged and the current queue was saved; it must not contain `will not be kept`.                                                                                                 |
| Q4.6  | Every save repeats the newer-backup notice instead of once per launch                       | `queue-newer-schema-backup`: exactly one recorded notice after two adds.                                                                                                                                                                                              |
| Q4.7  | Recovery from a newer backup loses its bytes or the damaged primary's recovery copy         | `queue-newer-schema-backup-damaged-primary`: the v2 backup loads best-effort, the add saves the current primary, the backup hash is unchanged, and the damaged primary's recovery copy equals the seeded bytes.                                                       |
| Q4.8  | The newer backup is moved or copied away, so the newer version loses its original file      | Review check: the newer path is only read; no recovery copy or replacement is written for it.                                                                                                                                                                         |
| Q4.9  | An unreadable or oversized backup is treated as missing or damaged, then replaced           | Review check: `BackupFile::read` retains the bounded-read error and `persist_queue_files` returns it without calling `write_backup`; a changed primary is written first. `queue-flush-backup-failure` covers a blocked directory; oversized bytes fail the same read. |
| Q4.10 | A blocked backup stops the changed primary from being saved                                 | `queue-flush-backup-failure`: the primary still holds the latest id and close/restart are refused. Review check: the primary write precedes the retained backup error.                                                                                                |

## H5: startup queue I/O unavailability and the stale fallback

The startup read used to map an I/O error, a missing file and damaged bytes to
the same `None`. A fallback from the backup, or an empty list, could then be
saved over a primary that was merely unavailable at that moment, and the forced
close flush could do the same after access returned. The fix records the I/O
failure separately, refuses and notifies on mutation, retries the read on the
caller's thread, and reconciles the file's items before the next change.

| #    | Failure mode                                                                                             | Guard                                                                                                                                                                                                                                                                                     |
| ---- | -------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| H5.1 | Startup I/O unavailability is treated as an absent or damaged file, so writes are allowed                | Review check: `QueueRead::Unavailable` is separate from `MissingOrDamaged`; `QueueLoad.unavailable` pauses saves. The mutation paths fail until a retry succeeds.                                                                                                                          |
| H5.2 | A forced or regular close writes the backup-derived or empty fallback over an unread primary             | Review check: the serialized writer checks the unavailable state when it serves a flush and acknowledges without writing; `commit` does not schedule a save. `queue-startup-unavailable` closes after the fix and the runner compares the primary hash.                                  |
| H5.3 | An unread valid primary is replaced by the fallback before anyone reads it                               | `queue-startup-unavailable`: the primary is restored with item D; the first clear is refused after publishing D, and the later add of B proceeds over D, which survives in memory and on disk.                                                                                            |
| H5.4 | Only the backup exists and is unreadable, so an empty queue replaces it                                   | `queue-startup-unavailable-only-backup`: the blocked add leaves the backup directory; after restoring A, adding B writes A + B to the primary and leaves the backup holding exactly A. The runner compares the backup hash after close.                                                   |
| H5.5 | A permanently unreadable queue traps close even though the session changed nothing                       | `queue-startup-unavailable` review: the close is reached with one refused add and no accepted change; `flush` returns `Ok`. The spec records `Main window closed.`.                                                                                                                       |
| H5.6 | The retry accepts a still-unreadable file                                                                | Review check: `ensure_queue_writable` re-reads both paths and returns an error until `QueueLoad.unavailable` is `None`; it shows the reason once per launch.                                                                                                                              |
| H5.7 | A damaged primary (invalid JSON or UTF-8) is misclassified as unavailable and pauses every change         | Review check: `read_queue_file` reads bytes first and classifies invalid UTF-8 as `MissingOrDamaged`; `queue-damaged-primary` still writes the recovery copy and saves. The spec also asserts no unavailable notice was shown.                                                           |
| H5.8 | A truly missing queue is treated as unavailable and blocks the first add                                 | Review check: `read_bounded_bytes` returns `Ok(None)` for a missing file and `load_persisted` leaves `unavailable` unset. `settings-unreadable` adds nothing, but the H6 add refusal is not a queue block.                                                                                 |
| H5.9 | Reconcile bypasses the newer-schema guard                                                                | Review check: reconcile only replaces in-memory items and publishes; the next save still runs `guard_before_replace` and `ensure_schema_not_newer`. `queue-newer-schema` and the backup modes still pass.                                                                                 |
| H5.10 | A newer-schema backup is replaced during the post-reconcile save                                        | Review check: `persist_queue_files` is unchanged; `queue-newer-schema-backup` still compares the backup hash.                                                                                                                                                                            |
| H5.11 | The coordinator thread reads disk while retrying                                                         | Review check: `read_persisted_files` and `ensure_queue_writable` run on the handler or writer caller; the coordinator only replies to `LoadStatus` and applies `Reconcile`.                                                                                                              |
| H5.12 | A mutation is accepted in memory while writes are paused, then lost on close                             | Review check: add, remove, retry, reorder, clear, clear-finished, start and cancel call `ensure_queue_writable` before their command; the coordinator also refuses admission and start and skips clear/cancel transitions while paused.                                                     |
| H5.13 | A queued item is stranded as downloading when settings become unreadable during a run                   | Review check: `run_queue` pauses the claimed item back to pending and ends the run; it does not fail the item or leave it downloading.                                                                                                                                                    |
| H5.14 | Reconcile regresses the queue revision or publishes stale items                                          | Review check: reconcile bumps `revisioned_snapshot` once and publishes without persisting; later commits keep increasing revisions.                                                                                                                                                      |
| H5.15 | Two retries reconcile twice and one drops the other's result                                             | Review check: `Reconcile` clears the flag under the coordinator's single ownership and replies `false` to a late caller.                                                                                                                                                                 |
| H5.16 | The startup failure is in the backup while the primary is readable                                       | Review check: a valid primary returns before the backup is read, so the queue is not paused; backup read errors still fail a changed flush as before.                                                                                                                                     |
| H5.17 | A destructive command acts on the reconciled replacement queue before the user sees it                   | `queue-startup-unavailable`: the first `clearQueue` after restoring D is refused with the review message, the published queue still holds D, and only the later append runs.                                                                                                             |
| H5.18 | An idle close after the primary becomes readable writes the fallback or rotates the backup                | `queue-startup-unavailable-idle-close`: D is restored and no queue command runs; the runner compares both the restored primary and original backup hashes after close. The three H5 modes are seeded in `run.mjs`; the persistence mode budget counts all 22 seeds.                    |
| H5.19 | The batch-level unavailable check acknowledges a post-reconcile change that arrived later                 | Review check: `writer_loop` gathers the batch first, then checks `load_status`; a request arriving after the check gets its own check. A missing coordinator returns, or acks the batch with an error, and never reaches `persist`.                                                       |

## H6: settings read failure and defaults-based requests

The settings UI keeps its documented defaults for a damaged or unreadable file.
Network-facing paths now use `settings::load_for_network`: a missing file keeps
the documented defaults, while an unreadable or damaged file fails closed so a
saved proxy or browser choice can never be silently replaced by a direct
connection. The patch save reads under `SETTINGS_LOCK` and propagates I/O errors
instead of merging into defaults and replacing the file.

| #    | Failure mode                                                                                                   | Guard                                                                                                                                                                                                                                                                                     |
| ---- | -------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| H6.1 | A transient settings read failure makes `save_patch` merge the patch into defaults and replace the file        | Review check: `save_patch` reads under `SETTINGS_LOCK`, returns the read error before merging, and only missing or damaged files take the defaults path. `settings-unreadable` still refuses the save and leaves the directory.                                                          |
| H6.2 | An absent settings file stops every request even though the documented defaults apply                         | Review check: `read_settings_file` returns `Missing`, `load_for_network` returns `default_settings()`, and `save_patch` writes the first file normally.                                                                                                                                    |
| H6.3 | An unreadable settings file silently resolves request options, starts queued work or lists formats with defaults | Review check: `load_for_network` returns `Err`; `download_options` (resolve and preset), `queue` (add, start, per-item run) and `media_info` (formats and video info) use it. `settings-unreadable` asserts `resolveDownloadOptions` and `addToQueue` fail with the settings message. |
| H6.4 | A damaged settings file is overwritten or treated as an absent file by the network path                         | Review check: `read_settings_file` returns `Damaged` for invalid UTF-8, non-object JSON or parse errors; `load_for_network` fails closed and does not write. The normal save keeps the recovery-copy guard.                                                                                |
| H6.5 | A newer-schema settings file is overwritten because the network path now reads it                               | Review check: `load_for_network` only reads and migrates; `check_schema` still runs before every write, and `settings_file_is_newer` still reports the refusal.                                                                                                                          |
| H6.6 | Invalid UTF-8 settings lose the existing damage recovery and get refused as unavailable                         | Review check: `read_settings_file` reads bytes and classifies invalid UTF-8 as damaged, so `save_patch` still merges defaults and `guard_before_replace` keeps a recovery copy.                                                                                                          |
| H6.7 | An oversized or directory settings path is treated as damaged and replaced                                     | Review check: `read_bounded_bytes` returns an error for both; `save_patch` propagates it before the guard, and `settings-unreadable` leaves the directory.                                                                                                                               |
| H6.8 | A queued item is failed permanently because settings were unreadable for one run                               | Review check: `start_queue_blocking` refuses to start; `run_queue` pauses the claimed item to pending and ends the run, so a later start retries it.                                                                                                                                       |
| H6.9 | Cancelling a queue becomes impossible while settings are unreadable                                            | Review check: `cancel_queue` only falls back to documented defaults for the activity snapshot; it does not start media or replace settings.                                                                                                                                                |
| H6.10 | `load_for_network` deadlocks with a settings save                                                              | Review check: it takes only `SETTINGS_LOCK` for the bounded read, no caller holds it, and no coordinator or writer wait runs under that lock.                                                                                                                                             |
| H6.11 | The settings UI stops showing documented defaults for an unreadable file                                       | Review check: `load` and `get_settings_blocking` are unchanged in behavior; only network paths use `load_for_network`.                                                                                                                                                                   |
| H6.12 | The save failure is hidden and the user believes the settings were replaced                                    | `settings-unreadable`: `saveSettings` returns an error, the theme read back is unchanged, and the path stays a directory.                                                                                                                                                                 |
| H6.13 | Startup defaults are lost or replaced while network paths fail closed                                          | `settings-unreadable`: the first `getSettings` still reports the documented `theme: "system"` and empty `downloadFolder` while request resolution and queue add fail with the settings message.                                                                                            |

## H6 follow-up: one settings snapshot for validation and merge

Written before the change. `save_settings_blocking` read the stored settings
with the infallible `load`, which falls back to the documented defaults on a
transient I/O error. `save_patch` then read the file again for the merge. When
only the first read failed, `check_setting` saw `hookBrowser: false` (the
documented default), skipped it as an unchanged privacy setting, and the second
read merged the remaining patch into the real file. The old `hookBrowser: true`
survived while the command reported success, so cookies stayed enabled after
the user turned them off. Validation and the merge now share one fallible
snapshot taken under `SETTINGS_LOCK`; `save_patch` (the updater path) uses the
same snapshot read.

| #     | Failure mode                                                                                                          | Guard                                                                                                                                                                                                                                                                                                                    |
| ----- | --------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| H6.14 | A transient first read falls back to defaults, so a privacy edit back to a default is skipped and the stored value wins | Review check: `save_settings_blocking` takes one fallible `settings_snapshot` under `SETTINGS_LOCK` and passes the same `existing` to `validate_settings_patch` and `save_patch_locked`; a read error fails the save before validation. `settings-unreadable` sends `hookBrowser: false` while the path is still a directory and the save is refused. |
| H6.15 | A read failure defaults again for the unchanged check                                                                 | Review check: `settings_snapshot` propagates `Err` and is the only source for `stored`; `load` remains the display/defaults path only.                                                                                                                                                                                   |
| H6.16 | Holding `SETTINGS_LOCK` across validation and merge recurses (validator or merge re-enters the lock) and deadlocks      | Review check: the locked section calls `save_patch_locked` and the validator directly, which never touch `load`/`save_patch`; `save_patch` takes the lock only at its own boundary, and the updater calls it without holding it.                                                                                           |
| H6.17 | The repaired file is replaced by defaults, or the retry drops the unrelated values                                    | `settings-unreadable` restores a valid file with `hookBrowser: true`, `theme: "dark"`, `notifications: false` and a profile download folder, checks `getSettings` loads those values, then retries `hookBrowser: false`. `getSettings` and `settings.json` must show cookies off with the three values unchanged. |
| H6.18 | The refused unreadable save writes a recovery copy or partial settings anyway                                         | `settings-unreadable` keeps the seed path a directory and asserts the post-refusal `getSettings` still reports the startup defaults; review check: the read error returns before `write_unlocked`.                                                                                                                       |
| H6.19 | Reusing the snapshot skips the write guard or the newer-schema refusal                                                | Review check: `save_patch_locked` still writes through `write_unlocked` → `guard_before_replace`, and the `settings_file_is_newer` branch is unchanged. The updater G05 newer-schema mode must still pass.                                                                                                               |
| H6.20 | A failed read no longer reaches the save-error notification                                                           | Review check: read failures take the same `logging::error` + `show_save_error` branch as a failed write; only the newer-schema refusal uses `notify_newer_once`.                                                                                                                                                        |

## H6 media flush: damaged settings must not be repaired before a request

Written before the change. The GUI persists settings immediately before a
Download, queue add, or replay so the native request reads the same privacy
choices from disk. That save was an ordinary save: damaged JSON took the
defaults recovery path, wrote a valid defaults file, and `load_for_network`
then accepted it, so the request could connect without the saved proxy or
browser cookies. The same `save_settings` command now takes an optional
`forMedia` flag. A media flush shares one locked snapshot with validation,
requires a missing file or a parseable JSON object, and fails closed on damaged
or unreadable bytes. Ordinary saves keep their recovery path.

| #     | Failure mode                                                                                                      | Guard                                                                                                                                                                                                                                                                                                 |
| ----- | ----------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| H6.21 | A pre-request media save repairs damaged settings from defaults, so `load_for_network` accepts a valid defaults file | `settings-unreadable` writes damaged JSON, calls `saveSettings({}, true)`, and expects the settings read error, unchanged bytes, no recovery copy, and a refused `resolveDownloadOptions`. Review check: `snapshot_from(..., for_media)` returns the damaged error before validation and `write_unlocked`. |
| H6.22 | The media flag also stops ordinary saves from recovering damaged bytes                                            | Same mode: after the media refusal, an ordinary `saveSettings({ theme: "light" })` succeeds and leaves exactly one recovery copy equal to the damaged bytes.                                                                                                                                          |
| H6.23 | A media flush refuses a missing file or a valid settings file and breaks ordinary requests                         | Review check: missing files still take `default_settings()` and a parseable object validates and merges as before; only the damaged and unreadable branches differ.                                                                                                                                    |
| H6.24 | The media snapshot re-reads through `load_for_network` and deadlocks with the save lock                            | Review check: `save_settings_blocking` reads once and calls `snapshot_from`; `load_for_network` calls the same helper under its own `SETTINGS_LOCK`, so no snapshot call acquires the lock.                                                                                                           |
| H6.25 | A newer-schema refusal or partial validation behaves differently for a media flush                                | Review check: the valid-object path is unchanged through `write_unlocked` → `guard_before_replace` and `settings_file_is_newer`; rejected fields still save the valid ones. The updater G05 mode remains.                                                                                              |
| H6.26 | Existing `api.saveSettings(patch)` callers now send `forMedia` or stop compiling                                   | Review check: the second argument and `forMedia` are optional, omitted unless true, and Rust reads `Option<bool>`.                                                                                                                                                                                     |
| H6.27 | The media refusal is reported as saved or its error notification disappears                                        | `settings-unreadable` asserts the media save fails with the settings message and the file is unchanged; review check: the read error takes the existing `show_save_error` branch.                                                                                                                      |

## Queue destination repair

In the legacy-array launch a row with a saved destination outside the allowed
roots must never become a URL-only row. Keep its folder, format, preset and
range on disk. Show a folder action, refuse an invalid replacement and validate
the chosen replacement while keeping the original media choices. Legacy rows
without any request remain eligible for the normal settings fallback.

## Mixed history, totals and legacy source recovery (H4–H7, C2, C3)

The records spec uses two temporary profiles in this runner.

- H4. A list containing rejected records is overwritten if a recovery copy
  fails. Force that fault, verify unchanged bytes, then allow writes and check
  that both the old and new records survive alongside one exact backup.
  Repeated idle starts must not make additional private copies.
- C2. Exact or whitespace-equivalent IDs select another entry's source, folder
  or options. Require unique IDs, replay the second row via the panel, and
  compare the actual request on disk and after restart.
- C3. An inactive Audio profile appears instead of Compatible. Compare both
  migrated request and row against an enabled Audio control.
- H5. A partial result loses its class or invents a count when reloaded.
  Verify the unknown count and persisted saved total on a bounded sample.
- H6. An unreadable file looks like zero downloads. A malformed counter,
  a transient read error, or a write error before or after rename can lose
  increments or count them twice. Hide and restore the file, use real jobs,
  retry reads, close and reopen, and check reset clears pending increments.
  Keep the newer-schema and damaged-file controls.
- H7. A transient source read error clears import intent and an idle close
  creates an empty replacement. Require the notice and retry marker, no idle
  queue file, and one recovered item. After a deliberate edit, keep the v5
  queue. Verify the restored source bytes in either case.
- Q2. A saved queue row can restore permission after a restart. Add a row
  with browser integration on, turn it off and close. On relaunch, verify
  both the saved opt-in and the current opt-out. Start the row against the
  local fixture and check the native flag recorder before accepting success.

## 5.2 Beta 2 audit Q-1 and Q-3

Written before the repair.

- Q-1. A statistics file that can be read but holds no statistics keeps the
  last increment pending for the whole session, and close, reset, restart and
  update installation then refuse to go on. Finish a real download over such a
  file and close the window. Require a normal close, the same bytes on disk, a
  log entry, and the queue and Activity saved. Reset Stats must still recover.
  A write that a retry can fix must still settle at close (the `before` fault).
- Q-3. A pending row whose folder is unavailable offers only Choose Folder. It
  cannot be removed or moved, and each run stops at it. In the legacy-array
  launch, use the buttons on the row, not the API: Remove one such row, and
  move the other with its button and with Alt+Arrow. Require the usual focus
  after each action, and the folder repair must still work afterwards.

## The end of a macOS session (5.2 Beta 2 audit LIFE-1)

macOS asks each app to quit before a logout, restart or shutdown and waits for
the answer. An immediate "cancel" ends the logout with no reason shown, even
when ROSI is idle and quits a moment later.

- The answer comes before ROSI has decided. Hold the settings reply and check
  that the sender has heard nothing.
- ROSI stays open, but macOS keeps waiting. End the close and require the
  error -128 in the reply, a usable window and an editable queue.
- ROSI quits, but macOS was told that the user canceled. Require that the
  process ends, the window closed through the normal flow and the queue is
  saved. Test it with the window open and with ROSI only in the Dock.
- The settings reply, dialogs and window events stop while AppKit waits in its
  own run loop. The same close then never finishes, so the process stays.
- A quit from the menu or the Dock changes. It has no reason, gets the
  immediate cancel as before, and keeps its existing case in `cancel.spec.js`.
- ROSI is already restarting for an update. That restart owns the exit and
  never answers, so ROSI answers "cancel" at once instead of blocking macOS.
- Manual: one real logout, once idle and once with a download running.
