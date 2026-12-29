# Downloader audit fixes: failure modes (written before production code)

## Audit 5.1.0-beta.3 M1-M7: media recovery, discovery and selection

Written before product edits. Add the cases to the existing orphan-sweep,
typed-formats, and native media E2E flows. Keep each run's input hashes, output
hashes, selected IDs, stream inventory, activity result, and relevant file
attributes in its normal evidence report.

### M1: same-stem artwork is not proof that a merge completed

1. Two stale stages each contain distinct, non-empty video and audio format
   streams. Add a PNG sharing the first pair's stem. Startup must recover all
   four stream files byte-for-byte; artwork must not make either stream a
   deletion candidate.
2. A control stage contains the streams plus a completed, probed media output.
   Record the output's video/audio streams and hashes. Current recovery keeps
   the output and both source streams; the probe distinguishes the real-media
   control from same-stem artwork without treating either as deletion proof.
3. A same-stem non-media file, corrupt media-looking file, empty file,
   symlink, or unrelated artwork cannot establish stream completeness.
4. A recovery-name collision must retain the pre-existing user's bytes and
   recover each file under a fresh name.

### M2: conversion must not retire a multi-audio source after losing tracks

1. Convert a local MKV containing H.264 video and AAC audio tagged `eng` and
   `spa` to MP4 with original retention disabled. If the output lacks either
   language, keep the MKV and show its retained path in Activity.
2. If conversion can preserve every stream, ffprobe must find both languages in
   the published result before the source is retired.
3. A one-audio input converted with original retention disabled still removes
   its source after a successful, stream-complete output.
4. Probe failure or incomplete inventory keeps the source and reports its
   location; a successful process exit alone is not proof of preservation.

### M3: published caption sidecars must be visible to the user

1. Download a page that advertises an English VTT as a sidecar. Confirm the
   Activity entry succeeds and the VTT appears in the destination.
2. On Windows, confirm the published VTT/SRT does not retain the Hidden file
   attribute from its temporary quarantine. On other systems, confirm normal
   publication and byte identity.
3. If publication fails, the quarantined caption remains recoverable and is
   not silently deleted or exposed under a misleading success state.

### M4: Compatible must handle split-only sources

1. For a source with combined MP4/WebM choices, keep the existing preference
   order and select a combined rendition when available.
2. For a source exposing only a supported video-only and audio-only pair,
   Compatible must merge the pair and complete successfully.
3. If no supported pair can be selected, the failure must tell the user how to
   use the explicit Best Video profile; do not leave the generic fallback promise
   misleading.

### M5: format discovery and download execution share transport policy

1. Have yt-dlp return supported HTTP/HLS/DASH formats and at least one format
   whose protocol is outside the downloader allowlist. Discovery must expose
   only supported IDs.
2. Supported formats remain listed in their correct stream group. Unsupported
   transports must not become selectable or cause any new network access.
3. A transport value with different case, whitespace, or an unknown name must
   not bypass the allowlist.

### M6: custom format choices must match the audio the finished file contains

1. A muxed video selection plus a separate audio selection is ambiguous under
   yt-dlp's default one-audio behavior. The picker must reject/disable the
   separate audio choice or the backend must explicitly replace the muxed audio.
2. A split video plus a selected commentary/audio ID must produce an output
   whose probed audio is the chosen ID's track.
3. A direct IPC request with a disallowed muxed-video/audio pair cannot report
   both IDs selected while silently omitting one.
4. Audio-only selection and muxed-video-only selection continue to work.

### M7: first-use one-time destinations must be discoverable after a crash

1. Start a download to a newly chosen Ask Every Time folder that has no prior
   Activity or Queue entry. After durable stage registration, interrupt the app
   before the first history record. The next launch must find and recover the
   staged media with its original hash.
2. Completing publication clears the registration. A later launch must not
   rescan an obsolete destination from that session.
3. Concurrent registrations survive updates and restart independently; one
   session cannot erase another session's recovery root.
4. Corrupt, oversized, stale, non-file or otherwise invalid registration data
   is bounded and ignored safely. Validation still runs before any path is
   scanned, and symlinks are never followed.

## Finding 1: no-replace install on filesystems without rename flags

Treat any terminal result for the test URL as completion. A failure must
retain its native diagnostic and the directory inventory. A previous success
for another URL must never satisfy the check. macOS may add AppleDouble
metadata on exFAT. Its presence must not mask a completed download or
authorize the deletion of a real, unreported media file.

Fallback is used only when the flagged rename reports Unsupported. ENOTSUP,
EOPNOTSUPP and ENOSYS are unsupported on their own. EINVAL is not: renameat2
and renamex_np also return it for unrelated errors, so EINVAL falls back only
when a probe confirms the flag itself is rejected. Other errors still
propagate unchanged.

Probe (EINVAL only): create an empty `.rosi-probe-<uuid>` in the destination
folder, then rename it to a fresh unused name with the same flag. If that
flagged probe succeeds, the flag works and the original EINVAL is a real error
(returned unchanged, no fallback). If the probe fails with EINVAL, ENOTSUP,
EOPNOTSUPP or ENOSYS, the flag is unsupported and the fallback runs. The probe
file is removed on every path; if it cannot be created, the original error is
returned.

Probe failure modes:
P1. Flag works and original EINVAL was unrelated: no fallback, original error.
P2. Flag rejected (exFAT-like): probe EINVAL, fallback installs the file.
P3. Probe cannot create its file (read-only folder): original error, no fallback.
P4. Probe succeeds but cleanup fails: the probe name is left; it is a
ROSI-prefixed hidden name, and the error is logged, not returned.
P5. Probe name collision: create_new fails with AlreadyExists; a new UUID is
tried, up to 8 times, then the original error is returned.

1. The flagged rename works on ext4/APFS: fallback must not run (no behavior change).
2. ENOTSUP on exFAT/FAT/SMB (macOS): fallback must still install the file.
3. EINVAL on NFS/FUSE (Linux): same as 2.
4. Destination already exists as a regular file: create_new fails with
   AlreadyExists; the existing file must be untouched; callers retry names.
5. Destination exists as a dangling symlink: create_new fails with AlreadyExists
   (O_EXCL does not follow symlinks), nothing is written through it.
6. Destination exists as a directory: create_new fails with AlreadyExists.
7. Source is a file and the placeholder is reserved, then rename fails
   (for example ENOENT because the temp vanished): the placeholder must be
   removed so no empty file is left behind; the error is returned.
8. Source is a directory: reservation uses create_dir (exclusive). rename onto an
   empty directory replaces only the empty placeholder. If the placeholder got
   content (non-empty), rename fails with ENOTEMPTY/EEXIST and user data is not
   touched; the placeholder is then removed only if still empty (remove_dir).
9. Source directory rename onto a directory that is not ours: impossible because
   create_dir reserved it; if a race swaps in content, rename fails (non-empty).
10. Placeholder is replaced by another process between reservation and rename:
    residual race. The fallback cannot be made atomic without renameat2 flags.
    Accepted risk: documented; the window is a few microseconds and the name is
    a UUID-suffixed ROSI name for staging, or a user-visible media name for
    final outputs (the final output case is the residual risk, documented here).
11. Windows: the fallback is not used (MoveFileExW without replace already fails
    with ERROR_ALREADY_EXISTS on existing names). Verified by code path only.
12. Non-unix platforms with the generic hard_link path: unchanged.
13. Concurrent downloads reserving the same name: exactly one create_new wins;
    the loser gets AlreadyExists and callers pick another candidate.
14. A name containing NUL bytes: path_cstring returns InvalidInput before any
    filesystem call (unchanged behavior).

E2E acceptance (macOS only, exFAT image via hdiutil): a download completes into
the exFAT folder, and a pre-existing same-named file keeps its original bytes
(sha256 unchanged). ROSI removes the stage after it records the download, so a
listing taken at once can still show `.rosi-retire-*`. Wait up to 10 s for it to
go; a folder still there afterwards fails. The runner mounts the image and
records the case. On Linux/other, the case is recorded as `skipped` with a reason unless
ROSI_V5_FIX_EXFAT_MOUNT supplies a mount.

## Finding 4: crashes leave no trace (panic hook)

1. Hook runs before app_state::init: data_dir falls back to a temp dir; the
   message must still be written somewhere, or at least stderr.
2. Panic while LOG_LOCK is held by the same thread: logging::write_line would
   deadlock on lock(); the hook must use try_lock and write without the lock
   when it fails.
3. Panic while another thread holds LOG_LOCK: try_lock fails, the hook writes
   without the lock; a torn line is acceptable, a deadlock is not.
4. Panic inside the hook itself: must not recurse; a re-entrancy guard is used
   and the hook returns.
5. Panic message is a non-string payload: message falls back to "<non-string panic payload>".
6. Panic in a thread without a name: thread name shows "<unnamed>".
7. Previous/default hook still runs so stderr output and abort behavior stay the same.
8. Release builds use panic = "abort": the hook runs before abort, so it is
   still invoked. Verified by reading the hook sequence only.
9. Lock poisoning in logging: existing code returns early on poisoned lock; the
   hook path must not panic on poisoned lock either (try_lock returns Err).
10. Log file is unwritable: hook ignores I/O errors and never panics.
11. `.expect("download paths validated")` at on_ytdlp_exit: replaced with an
    error path; a missing final path must not panic the callback thread and must
    still complete the session with a failure outcome.
12. Empty downloaded list at that point: the session completes as failed with
    a message; no panic and no completion callback is lost.

E2E acceptance: not reliably drivable through WebDriver (panic aborts the app).
The spec verifies that after the app starts, the log file exists and contains
the startup line (proves logging path), and a unit-level check is NOT written
(per AGENTS.md). The panic path is covered by the hook code review plus a
deliberate-panic debug command only if one exists; none is added here.

## Finding 5: orphaned staging entries

Policy:

- Only top-level entries of the download folder are considered (read_dir, no
  recursion).
- Entry type is read with symlink_metadata. Symlinks are never followed and never
  deleted through (a symlink named like ROSI staging is left and logged).
- Names must match exactly one ROSI prefix and a UUID-shaped suffix:
  `.rosi-download-*`, `.rosi-convert-*`, `.rosi-retire-*`,
  `.rosi-source-retire-*`, `.rosi-caption-publish-*` (directories) and
  `.rosi-path-*.txt` (files).
- Age: mtime older than 24 hours. Newer entries are left (may belong to a
  session that is still running, or a second ROSI instance).
- Sweep runs on a background thread after startup, and skips entirely when a
  download session is active (downloader::is_busy()). A download that starts
  later creates new names; the sweep only touches entries older than 24h, so the
  race with a new session is limited to entries it did not create.
- Directory contents: a staging directory is not deleted recursively blindly.
  Inside it, regular files are inspected:
  - yt-dlp intermediates are discarded, the same as `.part`: `*.part`,
    `*.ytdl` (yt-dlp resume/control files), `*.part-Frag<N>` (fragment
    temp files) and `*.temp.<ext>` (postprocessor temp output).
  - `*.f<digits>.<ext>` format streams are recovered like other non-empty media,
    even when a same-stem merged file exists. A sibling may be artwork, a
    truncated output, or a valid merge whose provenance is unknown to recovery;
    preserving the source streams avoids treating a filename as proof.
  - Empty directories and empty files: deleted.
  - Recoverable media files (non-empty, not an intermediate, not bookkeeping):
    moved to the download folder under a non-overwriting name
    (`<stem> (recovered N).<ext>`, created with create_new), then the emptied
    directory is removed.
  - The intermediate rules only apply inside a stale ROSI staging directory
    (or as a top-level staging file); a user file such as `clip.f2.mp4` in the
    download folder itself is never touched.
  - Subdirectories or symlinks inside: left in place and logged (not recursed).
- `.rosi-path-*.txt` files: deleted only if they are regular files, size under
  64 KiB, and older than 24h (bookkeeping only). Their content is not parsed.
- If the download folder cannot be read, the sweep logs and exits.
- Settings are read without requiring app_state init to finish; if the folder
  cannot be resolved, the sweep is skipped and logged.

Failure modes:

1. Symlink named `.rosi-download-x` pointing at a user folder: must not be
   followed or removed recursively. Left and logged.
2. Entry deleted between read_dir and metadata: ignored (NotFound).
3. Permission denied on a child: logged, sweep continues with other entries.
4. Media recovery name collision: create_new loop with counter; never overwrite.
5. Recovered media move fails (cross-device): fall back is not attempted; the
   media is left in place and the directory retained, logged.
6. A running session's staging dir that is older than 24h (very long download):
   skipped while downloader::is_busy() is true; if not busy, a stale dir is
   only what a crash left behind.
7. Sweep races a new download reserving a fresh name: new names are fresh mtime,
   so they are skipped.
8. Windows: directories/files created by ROSI get FILE_ATTRIBUTE_HIDDEN; the
   sweep still matches on names, so older unhidden leftovers are still swept.
9. Download folder equals the app data dir or is `/`: the sweep only matches
   ROSI prefixes; no other entries are touched.
10. Hidden-attribute call failing (for example on a network share): ignored,
    logged once, staging still works.
11. Non-UTF-8 names: compared through OsStr prefix/suffix; non-matching names skipped.
12. Staging holds `clip.f137.mp4` plus `clip.f251.webm` and a complete `clip.mp4`:
    both streams and the merged file are recovered with identical bytes.
    12a. Staging holds only `song.f137.mp4` and `song.f251.webm` (merge failed, no
    merged sibling): both streams are also recovered with identical bytes.
13. Staging holds `clip.temp.mp4` (postprocessor temp) or `clip.mp4.part-Frag2`
    (fragment) or `clip.ytdl`: discarded.
14. Staging holds a corrupt same-stem media-looking file next to
    `clip.f137.mp4`: both non-empty files are recovered; names alone do not
    establish stream completeness.
15. A stale `.rosi-path-<session>-<uuid>.txt` whose session part is not digits
    is not bookkeeping and is left in place (name never produced by ROSI).
16. A top-level `.rosi-path-<session>-<uuid>.txt` that is a real ROSI name (numeric
    session) is deleted; the fixture must use that exact shape.

E2E acceptance: create a stale `.rosi-download-<uuid>/` with a `.part` file, a
stale `.rosi-path-<uuid>.txt`, a stale media file inside a staging dir, and a
symlink named like staging. After startup, the spec waits for the sweep marker
and asserts: `.part` and bookkeeping gone, media recovered under a new name with
identical sha256, symlink target untouched, and fresh entries untouched.

Registered first-use stages are swept by their validated absolute stage path,
even when younger than 24 hours. This does not disable the age check for other
staging directories in the same destination. The registration is removed only
after its own stage is recovered or no longer exists; a retained stage keeps
its registration for the next launch.

## Finding 12: split downloader.rs into staging.rs

1. Moved item visibility not widened beyond pub(crate) / pub(super).
2. Drop order of DownloadStage and ConversionTemp unchanged.
3. Lock discipline comments stay with the code that uses them.
4. In-file #[cfg(test)] module still compiles and passes.
5. No behavior change: a diff of moved bodies must be identical apart from
   module paths and visibility.
6. Missing `use` after move causes compile errors, not silent changes.

## Sweep coverage (re-audit, written before the change)

17. A download saved to a per-download or per-preset folder crashes. Its staging
    leftovers live outside the default folder and are never swept. Expected: the
    sweep also covers folders that recorded activity (output, failed and request
    output paths) and queued requests point at.
18. A recorded folder no longer passes download-path validation (moved, now a
    system folder, or tampered activity file). Expected: it is skipped; the sweep
    never reads a folder that a new download could not use.
19. Many records name the same folder, or hundreds name different folders.
    Expected: folders are deduplicated and capped, so startup cost stays bounded.
20. A stale empty `.rosi-probe-<uuid>` file is left when the app dies during a
    rename-flag probe. Expected: removed like other bookkeeping; a non-empty file
    with that name is retained.

## Wave 1 A2: cancel ownership (queue and manual sessions)

Every cancel names the owner whose session it may end. `cancel_download` ends
only a manual session. Queue cancel and queue clear end only a queue session.
App stop and shutdown still end any session. A cancel that names an owner
never waits on a session it did not match: that session belongs to the other
owner, or has already left the slot and is routed by its own finish.

Before this change, every cancel used the current session, so the manual
Cancel button could end a queue item, and queue cancel or clear could end a
manual download that held the slot.

Failure modes:

C1. Manual Cancel (`cancel_download`) during a queue item: the queue item keeps
downloading and completes; no queue outcome is cancelled. Fails on the
pre-fix code (the queue item became cancelled). E2E: cancel-ownership
spec, case (a).
C2. Manual Cancel during a manual download: the manual download is cancelled
with outcome `cancelled`. Guards the positive case: a filter that matches
nothing would also pass C1. Fails if `cancel_download` does not end the manual
session (no `cancelled` outcome; the 60 s wait times out) or if the download
finishes first (outcome `success`; same timeout). E2E: case (a2).
C2a. The start reply is the IPC envelope `{ok, data: {started, sessionId}}`
(`renderer-globals.d.ts` `RosiIpcResult`; `ipc.rs` `IpcResult`). The check must
read `data`. Reading `value` gives `undefined` and fails at the start assertion
before any cancel is sent. That is a spec defect, not a product result; it is
the failure in the 2026-11-13 Windows run (spec line 185).
C2b. The check passes on leftover state only if an activity entry for the
manual URL already exists before the start. The check asserts that no such
entry exists before it starts the download, so a stale entry fails it.
C3. Manual Cancel with no session in the slot: returns at once and waits for
nothing (no await on the queue or on finished sessions). Covered by C1: the
command is fire-and-forget, and the queue run continues afterwards.
C4. Queue cancel while a manual download holds the slot: the manual download
keeps running and completes. E2E: case (b). Not discriminating: the queue
cannot start while a manual session is in the slot (`start` refuses through
`can_start`), and `download_video` refuses while the queue runs. The only
state where the pre-fix code could hit the manual session is the race at
`queue.rs` "A manual download that was accepted just before the queue
started" (the runner's `blocking_session` branch). IPC ordering cannot
reach that race deterministically, so the case is a regression guard.
C5. Queue clear while a manual download holds the slot: same as C4. E2E: case (b).
C6. Queue cancel or clear while the queue session is in the slot: that session
is cancelled, its item gets one outcome, and the call returns after the
terminal result is routed. Covered by the existing `cancels a running queue
    with one outcome per item` scenario in `e2e/specs/main.spec.js`.
C7. Queue cancel or clear with no session of any owner in the slot: returns
without awaiting every registered session (the pre-fix code awaited all of
them, so a manual download could block a queue cancel). Not reachable
deterministically through IPC; checked by code review only.
C8. A cancel that lands while the runner is starting its session
(`SessionStarted`) ends only that queue session. Race-dependent; checked by
code review only.
C9. App stop and shutdown (`cancel_active_session` with no owner filter,
`kill_all_processes`) still end whichever session is current. Unchanged by
this fix; not separately added. Checked by code review only.
C10. An owner-filtered cancel in the slot-empty case may let a queue session
that has already left the slot finish routing after a queue clear or cancel
snapshot. The item is removed or recorded by its own runner; no outcome is
lost. Accepted; checked by code review.
C11. Manual Cancel of a streamed manual download whose origin response is
delayed (`security-release-checks.spec.js`, "closes a delayed guarded HTTP
response promptly when its download is cancelled"): the origin socket closes
within 3 s, then the download must settle as `cancelled` with `completedAt`
within 10 s. When the manual session holds the slot, the owner-filtered cancel
builds the same `CancelPlan` as the pre-A2 cancel (same notify flags, same
termination order, same `await_finalized` on the session it matched). A2 must
not drop the kill, the reader wait, or finalization for that session. Fails
if the cancelled session never finalizes after yt-dlp is killed (no terminal
result, no `completedAt`). Covered by the security spec; not reproducible by
the cancel-ownership spec alone.
C12. Windows only. The reader thread waits on yt-dlp through
`ManagedChild::wait_timeout`, which holds the child's state lock for each
50 ms poll and retakes it at once after releasing it. Windows mutexes are
not fair, so the waiter can win every time and `terminate_tree`, which takes
the same lock before it kills the job, waits until yt-dlp exits by itself.
The network cancellation still closes the origin socket within milliseconds,
so the symptom is a cancel that closes sockets but settles seconds late or
never: C11 times out after 10 s with no activity entry, and
"cancels metadata and manual-download IPC during delayed connection DNS"
settles after about 3 s instead of under 1 s. Fix: `terminate_tree` kills the
Windows job before it takes the state lock (TerminateJobObject is safe to
call concurrently with a wait and is a no-op on an empty job), and the
Windows poll loop yields between polls so other lock users are not starved.
Proof: the security spec run alone five times in a row with both cases
passing, then the full gate.

## Wave 1 A4: post-install directory sync (Unix only)

`install_download_output_named` no-replace installs the file, then syncs the
download folder. Before this fix a sync error returned `Err`, so the caller
reported the download as failed with the now-missing staging path, and the
installed file was not recorded. The fix logs a warning and returns the
installed path. Conversion already treats a post-install sync failure as
installed (`publication.rs` `publish_staged_source`).

Failure modes:

D1. Sync fails after install (Unix): the download completes with the installed
path, `completedPaths` and `outputPath` name that file, a warning is logged,
and the staging directory is removed. NOT E2E-tested: there is no fault seam
for `fsync` on a directory, and `sync_directory` on Windows always returns
`Ok`, so this path cannot run on Windows. Unproven on Windows and on Linux
CI; needs a Unix run with a fault injected at the sync call (not available
without a new seam).
D2. Install itself fails (destination exists or no-replace refused): unchanged;
the staged original is preserved and the download fails. Covered by the
Finding 1 install-fallback case on exFAT.
D3. Caption sidecar install after a media sync failure: the media path is
recorded as installed, and caption handling runs as before. Covered by D1's
reasoning, not separately tested.

## Wave 1 A6: long paths on Windows

ROSI's output template is `%(title).150B [%(id)s].%(ext)s`. The staging
directory is `<download folder>\.rosi-download-<uuid>`, 52 characters after the
folder. The Windows binary has no `longPathAware` manifest (tauri-build's
default manifest only declares common controls), so Win32 calls on plain paths
are limited to MAX_PATH (260 UTF-16 units, including the terminator).

Reading the code: no `\?\` or verbatim conversion exists anywhere in
`src-tauri/src`. Paths reach `file_identity` (`CreateFileW`) and
`install_no_replace` (`MoveFileExW`) as they are resolved (`resolve_path` keeps
a prefix only when the input has one, and settings paths are plain). A
150-byte title plus `" [id].mp4"` in a 120-character folder gives a final path
near 282 characters (120 folder, a separator, 150 title bytes, " [page].mp4"), so `MoveFileExW` fails with `ERROR_FILENAME_EXCED_RANGE`.
The staged file path (about 335 characters) also fails `CreateFileW`, which
makes `snapshot_stage_entries` report "Could not verify staged entry". Both
calls therefore need a verbatim path when the path is long.

Failure modes:

L1. Final destination over 260 characters (current code): `install_no_replace`
fails and the download fails. This is the case the E2E discriminates on.
E2E: long-path spec, case (c). Expected to fail on the pre-fix code; not
run on Windows at the time of writing.
L2. Staged file over 260 characters (current code): `file_identity` returns
`None`, the stage snapshot fails, and the download fails. Fixed by the same
conversion. Covered by case (c).
L3. Path under 260 units: passed to the Win32 call unchanged (no prefix). Covered
by every existing downloader case that runs on Windows.
L4. Relative path: unchanged (a verbatim prefix needs an absolute path). Not
reachable from settings; code review only.
L5. UNC download folder (`\server\share\...`): converted to `\?\UNC\server\share`.
NOT E2E-tested: no network share in the gate. Unproven.
L6. Destination collision on a long path: the existing file keeps its bytes
and the new file takes a numbered name (no-replace semantics survive the
prefix). Code review only; the existing exFAT case covers the no-replace
behavior on macOS.
L7. yt-dlp itself cannot create a file over 260 characters (the sidecar may not
be long-path aware). If it fails, case (c) fails for a reason outside
ROSI's staging code. The activity error and rosi.log must show which side
failed; the spec records the activity error in its report.
L8. `hide_on_windows` on the staging directory uses a raw call too. The stage
directory is about 177 characters, so the call is below MAX_PATH; its
failure is already ignored. Not changed.

## Audit 5.1 H: convert handoff after a cancel (on_ytdlp_exit)

The convert branch reads the staged paths, deletes the yt-dlp path file, then
checks the handoff. A cancel that lands between the read and the check takes
the not-handed-off branch. That branch must install the paths it already read,
not re-read the deleted path file.

Failure modes:

H1. Cancel lands after the paths are read and before the handoff check
(convert enabled): the staged downloads are installed and the session completes
as `cancelled` with the installed paths, as every other cancel path does. Before
the fix the re-read found no path file, the fallback found nothing, and the
files stayed in staging with "Staging retained". Guard:
`install_downloaded_file_paths(staged_downloads, ...)` in the not-handed-off
branch. Not automated in E2E: the window is a few lines of code with no seam.
Checked by code review of that branch.
H2. Cancel before the paths are read: the top `if cancelled` branch runs and
recovers from the path file as before. Unchanged. Not separately added.
H3. Cancel after the handoff (conversion already taken): `run_conversion`
receives the paths and owns the cancel. Unchanged. Checked by code review.
H4. Handoff check and `session.ytdlp_exit_pending` / `conversion_pending` update
stay in one `with_session` call, so a cancel cannot fall between them. Checked
by code review.
H5. `cleanup()` on the handed-off path still runs before `run_conversion`, so
conversion never sees a path file that a later step could read. Unchanged.
H6. A staged file vanished before the not-handed-off install: the install reports
it in `failed_paths` and `errors` (the same as the other install paths). The
session still completes as `cancelled`, with the error text. Checked by code
review; not E2E-tested (race only).
H7. `cancel_notify` false (no progress message, `suppress_legacy_complete`):
the not-handed-off completion keeps the same metadata flags. Checked by code
review.

## Audit 5.1 S: on_ytdlp_exit simplification

Failure modes:

S1. Removing the format/file_path fallback after `completion_meta_for_paths`:
the fallback runs only when `meta.format` is `None`. That happens only when
the final path has no extension, and then the fallback also gets `None`. Its
`file_path` is the same `downloaded.last()` that `completion_meta_for_paths`
already set. The output is identical for every input. Checked by reading.
S2. The removed `final_path` and `format` bindings are no longer needed, and the
`let Some(final_path) ... else` branch is unreachable: `downloaded.is_empty()`
already returns earlier in the same block. Removing it changes no path.
Checked by reading.
S3. Removing `&& !cancelled` from the playlist partial-failure condition: the
earlier `if cancelled { return; }` exits before this check, so `cancelled` is
always false here. The playlist partial-failure path still runs for a non-zero
exit. Checked by reading; the partial-failure message is covered by
`e2e/download-process.spec.js` (existing).
S4. Removing the same condition must not drop the `exit.code.is_some()` check or
the `playlist_run` check. Both stay. Checked by reading.

## Audit 5.1 R5: cancel discards fragment and format-stream staging

Before the change, a cancelled download discards its staging only when every
entry ends in `.part`. Fragmented (`.part-FragN`, `.ytdl`) and multi-format
(`name.fNNN.ext`) cancels keep staging and report a recovery error.

1. Fragment files or `.ytdl` control files are the only entries beside `.part`
   files. Expected: discarded. Matching reuses `staging::is_ytdlp_intermediate`.
2. Per-format stream files (`name.f137.mp4`) from a cancelled merge. Expected:
   discarded. Matching reuses `staging::format_stream_stem`.
3. A cancelled download that left a plain file such as `clip.mp4`. Expected:
   staging is kept, since a non-intermediate entry is not discardable.
4. A directory or symlink named like an intermediate. Expected: kept, because
   only regular files are discardable (the existing file-type check stays).
5. Not a cancel (diagnostics incomplete or no cancel flag). Expected: unchanged,
   only `path_output_file` is discardable, so a failed download still keeps its
   staging for recovery.
6. The destructor still verifies identity and contents on removal, so a file
   that appeared after the snapshot is not deleted.

E2E: not added. The local media server fixtures serve plain MP4 files, so yt-dlp
writes only `.part` there and never `.part-FragN`, `.ytdl`, or `.fNNN` files.
Observing cases 1 and 2 needs an HLS or DASH fixture that the suite does not
have. Existing cancel specs (`cancel-ownership.spec.js`) cover the `.part` case.

## Beta.3 backend: A8 process watchdog (POSIX, kill ROSI hard)

Written before the runner case `process-watchdog` and its spec. The watchdog
is a private `--rosi-process-watchdog` child of ROSI. ROSI writes `+<pgid>`
when a child process group starts, `-<pgid>` when it ends, and `q` on a clean
exit. When the pipe closes (ROSI gone), every group still registered gets
SIGTERM, then SIGKILL after 5 s. The case runs on macOS and Linux only.

Observable proof: the runner SIGKILLs the ROSI process (the parent of the
watchdog) while a slow download is in flight, then checks the yt-dlp process
group with `ps`.

1. Watchdog not started (`start()` fails): ROSI logs a warning and runs
   without protection. Case check "watchdog child of ROSI" fails.
2. Watchdog started but yt-dlp's group is not registered (`register_group`
   write fails or is skipped): yt-dlp survives ROSI's death. Case check
   "registered group ends" fails with the surviving pid.
3. ROSI dies and the watchdog reads EOF: it must SIGTERM the group. A missing
   EOF path (watchdog blocked on read) leaves yt-dlp alive. Caught by the
   group-empty check within 15 s (5 s grace plus margin).
4. yt-dlp ignores SIGTERM: the watchdog must SIGKILL after the grace period.
   Not exercised: yt-dlp exits on SIGTERM here. Documented gap.
5. The watchdog exits before the group is empty (the stop loop returns early):
   yt-dlp survives. Caught by the group-empty check; the watchdog-exit check
   records whether it exited.
6. Clean exit `q` path: not in this case (the case kills ROSI). The normal
   close flow runs in main.spec.js; the clean-exit marker is not separately
   proven here.
7. A finished child's group is unregistered (`-<pgid>`) and not signalled
   later. NOT PROVABLE from outside: the registered set lives only inside the
   watchdog process, and a signal to an empty group is invisible. Left as an
   open item; recorded in the case report as `unproven`, never as a pass.
8. PGID reuse after a child exits while still registered. Needs a pid reuse
   that the test cannot force. Not covered.
9. A child that calls `setsid` leaves its group; it is not in the registered
   group and is not signalled. Out of scope for this case.
10. Watchdog and ROSI share a process group (the watchdog did not `setsid`):
    a signal to ROSI's group would also reach the watchdog. The watchdog calls
    `setsid` first, so the case expects the watchdog's `ps` pgid to differ
    from ROSI's. Checked by reading `process_watchdog::run`.
11. A registered group id of 0, 1 or ROSI's own group is ignored by `apply`.
    Not exercised by this case; covered by reading.
12. Windows: the watchdog is `cfg(unix)`. Windows children use Job Objects
    instead. The case is recorded as skipped on win32 with an allowance; the
    Job Object path has no case here.

### Relaunch after a forced exit (5.2 Beta 2 T1), written before the check

The same case relaunches ROSI on the profile that the killed process left
behind. On Linux the relaunch runs under its own session bus, so only the
profile lock can tell the two sessions apart.

1. The profile lock outlives ROSI, for example through a helper that inherited
   its descriptor. The next launch then refuses a profile that nobody owns.
   The runner waits for the helpers to end, then requires the app to start.
2. The lock file is treated as the lock. The file stays after a crash, so its
   presence alone must not refuse the relaunch. Linux checks that it is there.
3. The killed session's stage is never recovered, or its partial file is
   published as a finished download. A complete file placed in the live stage
   must arrive with its exact bytes, and no `.part` file may leave the stage.
4. The recovery record stays behind and is processed again on every launch.
5. The pending queue row is lost, duplicated or started by the relaunch.
6. The relaunched session cannot write. A new download must finish.

## Beta.3 backend: C6 AppImage update backup sweep (Linux only)

Written before the runner case `appimage-backup-sweep` and its spec. The sweep
runs on a spawned startup thread on Linux when `APPIMAGE` is set. It scans
three roots (the AppImage's parent, `$XDG_CACHE_HOME` or `$HOME/.cache`, and
the temp dir) for `.tauri-appimage-update-<pid>-<seq>` directories. It keeps the
newest recovery copy across all roots and removes the others.

The case plants fixtures in roots it owns before the app starts (the runner
sets `APPIMAGE` and `HOME` to its profile), then waits for the sweep.

1. Older stale directory holding only `current_app.AppImage` is removed.
   Case check "older recovery copy removed".
2. Newest directory is kept as the recovery copy. Check "newest copy kept".
3. A directory with any other file (user data) is retained. Check
   "unexpected contents retained".
4. A symlink named like an update directory is not followed or removed. Check
   "symlink retained".
5. This process's own pid is never removed. Not planted (the app pid is not
   known before launch); documented.
6. Another live ROSI updating at the same time loses its staging file (no pid
   liveness check). Open product risk from the lifecycle inventory (row 27); not
   tested.
7. One directory reached through two roots counted once. Not planted; the
   (device, inode) set is covered by reading only.
8. A non-digit pid or sequence is not matched. Planted as
   `.tauri-appimage-update-pid-1`; check "non-numeric name retained".
9. macOS and Windows never call the sweep. The case is skipped there with an
   allowance; the Linux-only code path is not executed on the macOS host.
   THIS SPEC HAS NOT BEEN RUN ON LINUX in this session.
10. The sweep runs asynchronously after startup. The spec polls with a bounded
    wait (30 s) and fails if the removal never happens.

### Stage files (`.tauri-appimage-stage-<pid>-<seq>`), written before the code

The vendored updater writes a full-size hidden file
`.tauri-appimage-stage-<pid>-<seq>` beside the AppImage and renames it over the
AppImage. A crash or kill during the write leaves it behind. The sweep removes
such files in the AppImage's parent folder only. Same case and spec as above.

1. A stage file of the running process is removed. Not planted (the app pid is
   not known before launch); the pid comparison is the same one the directory
   rule uses.
2. A symlink with a stage name is removed or followed. Planted, with a target
   file elsewhere. Checks "stage symlink retained" (link still a link, target
   untouched).
3. A directory with a stage name is removed. Planted with a file inside. Check
   "stage directory retained".
4. Another user's file is removed. Cannot be seeded without root; not tested.
   The owner check (`uid` equals the effective uid) is the same one the
   directory rule uses.
5. A name with a non-numeric pid or sequence, or an extra suffix, is matched.
   Planted as `-pid-1`, `-900011-x` and `-900012-1.part`. Check "malformed
   stage names retained".
6. A stage-named file in the cache or temp root is touched. Planted in both.
   Check "stage files outside the AppImage folder retained".
7. A stale stage file beside the AppImage is left in place. Planted as
   `.tauri-appimage-stage-900010-1`. Check "stale stage file removed" (bounded
   30 s wait, the sweep is asynchronous).
8. The case runs on Linux only, so its proof comes from the CI native E2E run;
   macOS only compiles the sweep.

## Beta.3 backend: stale session id on cancel_download

Covered in `cancel-ownership.spec.js`, case (c). `cancel_download({sessionId})`
with an id that is not the live manual session must leave the live session
running (the Rust side cancels only by id that the owner still holds).

1. A stale id (live id minus one, and an id far outside the range) must not
   end the manual download. Check: no outcome recorded for 3 s, and the
   download completes with its own sha256.
2. The live id cancels that session. Check: the cancelled outcome is recorded
   for the live session id.
3. `cancelDownload` returns no reply (`fire`). The spec observes activity, not
   a return value.

## Audit C-H1: identity fallback on non-persistent volumes (macOS AppleDouble)

Written before the staging.rs change. Covers `DownloadStage::drop` and
`stage_entries_match` when `persistent_identity` is false.

1. An AppleDouble sidecar `._<name>` in the quarantined stage, where `<name>`
   is a recorded owned entry, is allowed. Verification passes and the stage is
   removed with it. Check: "no placeholder left behind".
2. An AppleDouble sidecar `._<name>` where `<name>` is a ROSI-created
   (`.rosi-*`) entry present in the same directory is allowed.
3. An AppleDouble sidecar whose target is neither owned nor a present ROSI name
   still fails verification. The stage is preserved, not removed.
4. A non-sidecar unexpected entry (for example `notes.txt`, or `._` on a name
   that is not `._<name>`) still fails verification and is preserved.
5. A directory named `._<name>` is not treated as a sidecar.
6. Off macOS the allowance is off: a `._<name>` entry that is not owned still
   fails verification on Linux and Windows.
7. After a verified removal, `._<quarantine name>` in the download folder is
   removed too (macOS only). A directory `._<quarantine>` is not removed.
8. The quarantine removal failure path is unchanged: a failed remove keeps the
   log message and does not delete the sidecar.
9. Identity mismatch on the root quarantine (persistent identity true) still
   restores or retains the stage; the sidecar allowance does not change the root
   check.
10. The probe writes one byte before the rename. A zero-length probe reported a
    changing identity on exFAT, which selected the weaker fallback checks. With
    the byte, the strict identity path runs again. Check: the focused runner
    passes "no placeholder left behind". Forcing the fallback with the allowance
    still passes, so the fallback itself is not the failing part.

## Audit 5.1.0 pre-stable: recovery record lifecycle

Written before the staging.rs change. Covers `registered_stages` and
`sweep_registered_stage`. Records live in the private `staging-recovery`
directory and point at a stage folder inside a download folder. Covered in
`orphan-sweep.spec.js`; the fixtures are planted by `run.mjs` before launch.

### N2: a missing download folder must not delete its recovery record

A download folder on a removable or network drive can be absent at launch. The
record is the only route back to the hidden staging files, so it must outlive
the absence.

1. Stage folder missing, parent download folder missing, marker modified 2 days
   ago. The record survives the launch and the absent folder is not created.
   Check: "record survives while its download folder is missing".
2. Stage folder missing, parent download folder missing, marker modified 45
   days ago. The record is removed. Check: "expired record with missing folder
   removed".
3. Stage folder missing, parent download folder present. The record is removed
   (existing behavior). Check: "record with missing stage removed".
4. A removed-drive record that returns is recovered: the record is kept while
   the folder is absent, and the sweep recovers its stage once the folder
   exists. This is covered by the first-use recovery flow, not a launch case.

### N3: never-recoverable records must not block registration

`register_recovery_stage` refuses new records at 32 matching records, so dead
records can block every download. Records that can never be recovered are
removed at launch.

1. Corrupt JSON, an unsupported record version (`version: 0`), relative
   `stagePath`, and an invalid stage name each are removed at launch. Check:
   "never-recoverable records removed".
2. A ROSI-named record file larger than 4096 bytes can never be read, so it is
   removed. Check: the same invariant.
3. A directory with a record name is not a file. It is left as it is. Check:
   "non-file record kept".
4. A record whose parent folder fails `validate_download_path` (here a system
   folder) is kept while its marker is recent. Check: "recent invalid-parent
   record kept".
5. The same invalid-parent record with a marker older than 30 days is removed.
   Check: "expired invalid-parent record removed".
6. A zero-length record file is never recoverable and is removed. Unreadable
   records whose open or read fails with an I/O error are kept, because the
   error can be transient (for example a Windows sharing violation).
7. A record with an integer version greater than 1 was written by a newer ROSI.
   It is kept intact at launch so a downgrade never deletes it. Version 0, a
   missing version, or a non-integer version is removed. Check: "recent newer-
   version record kept".

### N4: the recovery record cap must not block downloads

`register_recovery_stage` stops accepting records after 32. A failed download
that keeps its stage makes one record, so repeated network failures in one
session can reach the cap and, before the fix, fail every later download and
queue row. Covered by `staging-cap.spec.js` and
`retained-format-stream.spec.js`; the 32 records are planted by `run.mjs` before
launch.

1. 32 valid recent records point at absent download folders. The launch keeps
   every record. A new download started while the cap is reached must not fail:
   registration degrades to a warning, the stage runs unregistered, and the
   download completes. Check: "download succeeds at the recovery record cap".
2. The unregistered stage still retires on success: no `.rosi-download-*` folder
   is left and the planted count stays 32. Check: the same case.
3. A non-cancelled failed exit with complete helper diagnostics whose stage
   holds only the path-output file and yt-dlp intermediates (`.part`, `.ytdl`,
   `.part-Frag<N>`, `.temp.*`) is discarded, so its stage is retired and its own
   record removed. Check: "failed mid-transfer download leaves no stage or
   record".
4. A failed merge can leave completed `.f<id>.<ext>` format streams (for
   example `.f137.mp4` and `.f140.m4a`) with no merged output. Those streams are
   finished user data (audit M1) and keep the whole stage and its record for
   recovery; the failed path discards only intermediates. Check: "failed merge
   retains a completed format stream", in `retained-format-stream.spec.js`.
5. Embed sidecars and any other non-intermediate file have the same effect: one
   entry that is not an intermediate keeps the whole stage. Recovery of finished
   media from a preserved stage remains covered by `orphan-sweep.spec.js`.
6. A failed exit whose pipes stayed open (`diagnostics_complete == false`) keeps
   its stage, because the partial listing may be incomplete. Existing
   `finish_pipes_open_exit` behavior; no new E2E case.
7. A cancelled exit keeps its existing discard behavior: after diagnostics
   drain, intermediates, format streams, and embed sidecars may be discarded.
   The failed path is stricter and never discards a completed stream.
8. Identity and ownership checks in `DownloadStage::drop` must still run for an
   unregistered or discarded stage: a changed entry or a changed directory
   identity keeps the files.
9. Any other registration error (unwritable app data, unreadable record
   directory, oversized path) also logs a warning and proceeds unregistered.
   The download must not fail because its recovery aid is unavailable. Not
   automated: the E2E profile's app data stays writable.
10. A stage with no owned entries, or only the path-output file, is removed.
11. A stage that cannot be retired is preserved as today; the destructor never
    deletes entries that do not match its snapshot.

### N5: failed-exit diagnostics and console output must not show raw URLs

`finish_failed_exit` logs the last stderr lines. yt-dlp can name the full source
URL, including a signed query string, in its `ERROR:` line. The renderer also
echoes stderr to the console, so both surfaces are redacted. Covered by
`log-redaction.spec.js`.

1. A failing download whose URL carries unique query and fragment markers
   leaves both absent from `<data dir>/logs/rosi.log`. Check: "failure log
   redacts the source URL".
2. The backend `progress` event still carries both raw markers in its
   `[yt-dlp stderr]` line, but the console text is redacted. The stderr line
   still shows the host, path, and `?<redacted>#<redacted>`, so the console
   keeps useful context while the renderer, not the stored request, owns
   redaction. Check: "console redacts the source URL at the render boundary".
3. The exit log line still exists and still carries the exit code, the URL
   host and path, both redaction markers, and the non-URL tail text, so the log
   stays useful. Check: the first case.
4. The activity entry keeps the canonical request URL (the app drops the
   fragment before storing it), and replaying that stored URL starts another
   attempt, so redaction never mutates the stored request. The replay also
   leaves the console redacted. Check: "replay keeps the stored URL and stays
   out of the log".
5. A URL that does not parse is replaced as a whole with `<redacted-url>` in
   both Rust and TypeScript. The renderer probe feeds a malformed URL with
   credentials and a token through `appendConsoleOutput`; the Rust log path uses
   the same fixed marker. Check: "console is idempotent and replaces malformed
   URLs with a fixed marker".
6. The failure URL carries both a query marker and a fragment marker. Neither
   reaches the log or console, both become `?<redacted>#<redacted>`, and the
   URL host, path, exit code, and non-URL tail stay readable. Check: the first
   three console/log cases.
7. Redaction is idempotent. Backend progress lines and command echoes already
   contain `?<redacted>` or `#<redacted>`; re-rendering them must not produce
   `?<redacted>?<redacted>` or `#<redacted>#<redacted>`. The renderer probe
   covers query-only, fragment-only, both, and trailing punctuation. Check:
   "console is idempotent and replaces malformed URLs with a fixed marker".
8. Several URLs on one stderr line are each redacted; non-URL words between
   them survive. The renderer probe includes two links separated by punctuation.
   Check: "console is idempotent and replaces malformed URLs with a fixed
   marker".
9. Successful downloads log nothing through this path, so their diagnostics are
   unchanged.
10. Only http(s) URL tokens in console text are redacted; status emoji,
    progress summaries, file paths, and non-URL words are unchanged.

### N5a: an apostrophe must not split a URL token (written before the change)

Both tokenizers ended a token at `'`, so a valid URL such as
`ERROR: https://example.org/O'Brien?token=...` was matched only through `O` and
left `'Brien?token=...` raw. The scanners below now keep apostrophes inside a
token, stop before an apostrophe that opens the next http(s) scheme, and still
strip a trailing apostrophe with the existing punctuation. Covered by
`log-redaction.spec.js`.

1. Path apostrophe: the reported line keeps host and path `O'Brien`, replaces
   the query, and leaves no `token=` text in either surface.
2. Credential apostrophe (`https://user:pa'ss@host/...?token=...`): the whole
   token is matched, so userinfo is dropped rather than printed after the quote.
3. Query and fragment apostrophes stay inside the token; both parts become
   markers and no suffix after the quote survives.
4. Surrounding single quotes stay outside the redacted link:
   `'https://...'` becomes `'https://...?<redacted>'`. A closing quote with
   `.,;)]}` keeps its existing position.
5. Several apostrophe links on one line are each redacted and the text between
   them survives. An apostrophe immediately before a new http(s) scheme ends
   the first token, so adjacent quoted links cannot expose the next userinfo.
6. An unparsable URL containing an apostrophe becomes `<redacted-url>` as a
   whole; an unbalanced quote cannot leave a raw suffix.
7. Re-rendering an already marked apostrophe URL is unchanged and does not
   double `?<redacted>` or `#<redacted>`.
8. Queue and Activity requests keep the full URL and destination validation is
   unchanged; only display text is redacted. An apostrophe followed by a letter
   is absorbed into the token, so a possessive after a host can over-redact to
   `<redacted-url>`, but no suffix leaks.

E2E: the console probe adds path, credential, query, fragment, quoted,
punctuated, multiple, malformed, and idempotent apostrophe lines. The spec also
fails a download whose path is `/o'brien.html` and asserts the log and console
lose the unique markers while keeping the path and redaction markers. The
report records whether yt-dlp echoed `o'brien.html` raw or percent-encoded.

## First-use destination and interrupted caption recovery

- D7. An existing directory may be the empty mount point of another
  filesystem. Keep a missing-stage marker for the 30-day grace period
  unless the destination identity agrees. Legacy markers lack identity
  and need the same grace. An expired missing-stage record remains
  removable. Move a one-time folder aside, launch at its empty replacement,
  restore the folder and launch again. Check the stage hash and marker at
  both launches. The 32-record cap must not block new downloads.
- D8. A crash after quarantine must leave the subtitle title, language and
  extension recoverable next to the published media. Recover the exact name
  if free, resolve collisions without replacing existing bytes, and assign
  a visible name to any old nameless caption. Keep nested recovery shallow
  and never follow links.

## Activity for a partial playlist (H5)

- A missing playlist entry has no failed path, so the saved sibling can look
  wholly failed or the failed count can look like zero. Exercise actual direct
  and converted partial downloads. Require a partial row with a revealable
  output and unknown failed total, also visible under Failed.
- Multiple stderr lines for one failed entry can produce a false count. Only
  independently known counts should be numeric. Path compaction must retain
  original totals, including after reload.

- W5. Compatible fallback to separate video and audio can report 100% before audio or move back during conversion. Capture the phase percentages of an actual two-stream HLS conversion and verify that none of the determinate values regress or reach 100% before conversion.

### 5.2 Beta 2 U3

Newer abandoned work must never evict a completed Linux recovery copy. Seed
empty, next-only, truncated, corrupted, foreign-installation and unmarked
directories alongside two completed captures. Record the SHA-256 of the newest
usable capture and require the prior completed capture to be pruned.

### 5.2 Beta 2 audit DL-1

Written before the repair. macOS flushes a finished file with
`F_FULLFSYNC`. Many network shares refuse it with ENOTSUP, and the finished
download then stays hidden in staging. No share is available here, so an E2E
hook answers the full flush with that error and records that it was used.

- A direct download and a converted one must both be published with the served
  bytes, and no staging folder may remain.
- Only "not supported" may fall back to the ordinary flush. Any other error
  must still stop the publication.
- The same flush writes settings, the queue and the staging marker, so those
  files need the fallback too.
- A download to a real share is still a manual check.
