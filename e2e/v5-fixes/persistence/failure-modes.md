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
