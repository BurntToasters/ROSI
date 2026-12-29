# State and updater failure modes

Enumerate these cases before changing production code. The E2E spec covers
renderer-visible contracts; temporary-directory native tests cover filesystem
replacement rules that cannot be exercised safely against an installed app.

## F02: settings revisions and save callers

1. A save response for revision A arrives after the user changes a control to
   revision B while B still waits behind it. The live control and final disk
   settings must both retain B.
2. Several control changes coalesce while a save is in flight. Every caller
   awaiting the superseded save must settle with the final save result.
3. Backend responses arrive out of order. An older snapshot must never become
   the last persisted state or replace newer in-memory settings.
4. A backend response normalizes or adds fields. It may reconcile those fields
   only when its saved revision is still current; newer edits and presets must
   survive reconciliation.
5. Close, import, setup completion, reset, preset save/delete, queue submission,
   and restart must wait for the same latest-revision flush.
6. A failed latest save must settle every waiting caller as failure and retain
   the user's unsaved controls for retry.
7. A successful save must reconcile backend-normalized values without
   replacing the settings object captured by an open setup wizard or Deno
   reminder. If another settings save completes between wizard completion and
   the Deno reminder action, the reminder mutation must remain in the next
   immutable snapshot and on disk.
8. A lifecycle flush captures revision A and holds its backend response while a
   control mutation creates revision B. Close/restart/update acknowledgement
   must remain pending until B, not just A, is durably saved; a failed B save
   must refuse the dependent lifecycle action.
9. A media action joins a normal save in flight. Its reply can reveal a
   different proxy or cookie choice after settings recovery. The ordinary
   save must still succeed, but the media waiter must fail. The renderer must
   display the restored setting, invalidate old metadata, and keep any newer
   edit. `settings-patch-preserves-backend-values` changes the proxy on disk
   and verifies both results and the displayed proxy in the same turn.

## F11: Compatible profile wording

1. A source with MP4 formats may produce MP4 while retaining the existing fast
   selection path.
2. A source offering only WebM must not be described as guaranteed MP4 output.
3. Split audio/video and codecs unsupported by a target container must not make
   the profile imply a codec or playback guarantee that was not verified.
4. Preset and queue summaries must use the same qualified description as the
   profile selector.

## F12: queue persistence ordering and acknowledgement

1. A background writer pauses after capturing revision A; a later flush of
   revision B completes; then A resumes. Primary and backup must remain B.
2. Concurrent mutations and flushes must be serialized by one owner and flush
   must acknowledge the latest revision visible when called.
3. The backup must be atomically replaced and must never contain a partial
   primary snapshot.
4. A primary write or backup write can fail, including disk-full and rename
   failure. The failure must be returned to the flush caller and logged without
   claiming durability.
   A newer partially failed attempt must still prevent a delayed older
   snapshot from overwriting its primary file; a skipped flush must report an
   error unless an equal or newer revision was durably committed.
5. Process interruption during temp write, primary rename, or backup rename
   must leave a readable prior primary or backup.
6. An updater pre-install flush failure must abort before installer launch,
   leave the downloaded update available for retry, and leave active app state
   intact.
7. A renderer settings flush that remains pending beyond the close deadline
   must leave the app open; a later acknowledgement for that expired close
   generation must not destroy the window.
8. A backup path replaced with a directory must cause the real profile queue
   flush to fail visibly. Close and restart must be refused, and the latest
   primary queue snapshot must remain readable and available through the app.
9. Repeated close requests after a flush deadline must not create a stack of
   native timeout dialogs. One warning may remain visible until dismissed;
   stale timeout callbacks and later close attempts must not create duplicate
   warnings for the same unresolved save state.
10. Rapid add then clear must persist the latest, empty queue. An empty
    `download-queue.json` left by an earlier clear must not satisfy the wait.
    The check first waits for the three-item snapshot on disk, then clears,
    waits for the empty file, and re-reads once more after the 300 ms debounce
    to confirm the file stays empty. Checked by
    `persists an empty queue after rapid queue mutation` in
    `state-updater.spec.js`.
11. A scenario that asserts on close or flush log lines must read only the
    bytes appended after it starts. `<ROSI_E2E_DATA_DIR>/logs/rosi.log`
    persists across launches, and the WebdriverIO Tauri launcher can restart the
    app mid-run (for example when the embedded WebDriver port is unreachable).
    The earlier instance's normal close then leaves a "Settings and download
    queue flushed; closing main window." line before the scenario's own work,
    so a whole-file read can satisfy a wait or fail a negative assertion while
    the product behaved correctly. Record the file size (0 when missing) at
    scenario start, read from that offset, and fall back to 0 if the file is now
    shorter than the offset. Checked by
    `keeps the app open when a renderer close flush outlives its deadline` in
    `state-updater.spec.js`.
12. A reset or restart flushes queue state successfully, then the settings
    write fails and the app stays open. The completed shutdown marker must be
    released so a later Deno install can start; a later close/restart must run
    the real flush again instead of joining a stale completion. Checked by
    `releases the shutdown marker when the reset save fails after its preflush`
    in `state-updater.spec.js`, which reads `e2e_updater_probe.shutdownStarted`
    after a reset whose `settings.json` path is a directory.
13. Two operations share one completed shutdown: a held install owns a claim,
    and a reset joins and then fails its save. Releasing the reset's claim must
    leave the marker set for the install; the nested plugin-hook join must not
    add a claim. When the install fails and releases the last claim, the marker
    clears. Checked by `shutdown-claim-overlap` in `state-updater.spec.js`:
    the marker stays true after the failed reset and turns false only after the
    held install's refused restart.

## F13: macOS updater bundle safety

1. Two different apps in one parent directory must resolve different backup
   paths; two copies of the same-named app in different directories must also
   resolve different paths.
2. A truncated `Contents`, missing `Info.plist`, missing executable, or missing
   resources must be incomplete and cannot trigger backup deletion.
3. A complete staged bundle with a different bundle identifier or executable
   must be rejected before the live bundle moves.
4. Two installs of the same app must serialize their replacement and recovery
   transitions.
5. A failed move, permission failure, or cross-device move must retain a
   complete known-good bundle and recovery metadata.
6. Recovery may remove only a partial live bundle at the exact owned install
   path and may restore only a complete backup with the expected app identity.
7. An unrelated or identity-mismatched backup must remain untouched.
8. The privileged shell validator must reject symlinked bundle components,
   empty executables, and bundles missing the required Resources tree just as
   the unprivileged validator does.
9. A complete live app and a complete identity-matched sibling backup may both
   be protected by `/Applications` permissions. Recovery must preserve both
   entries, validate the staged update, then let the privileged path remove
   only the matching backup; it must not abort while trying to delete that
   backup before validation.
10. A partial live app with a complete identity-matched protected backup must
    retain the backup and partial live entry until the staged update passes
    identity validation. The privileged path may then restore the matching
    backup and continue replacement; an unrelated or incomplete backup remains
    untouched and fails closed.
11. A writable complete live app plus a complete identity-matched backup must
    recover and install without requesting administrator privileges. A
    PermissionDenied result at the recovery boundary may route to the
    privileged installer only after staged-bundle validation.
12. A writable partial live app plus a complete identity-matched backup must
    restore and install without administrator privileges. If partial recovery
    fails with PermissionDenied, the complete backup must remain available for
    the privileged retry; non-permission failures must be returned safely.
13. A Windows installer launch must preserve Tauri resources when launch fails,
    then run Tauri cleanup immediately before the successful launch path exits
    the process. Removing cleanup entirely leaves resource and window state
    behind during the direct installer exit.

## F03: download completion session ownership

1. A completion, legacy status event, progress event, or idle event from an
   earlier session arriving after a new manual download starts must not clear
   the current button, progress, or file result.
2. A completion for the current session must produce its own structured file
   result; legacy progress text must not overwrite the structured output path.
3. The prior completion's delayed result/hide timer must not reset a newly
   started download. Activity must retain both sessions' completion records.

## F14: updater check/download generations

1. Concurrent checks may finish out of order. Only the latest check generation
   may change pending update, status, or target.
2. A channel/target change while a check is in flight must invalidate that
   result and close its resource.
3. A download can begin while an older check is pending; that old check must
   not release or replace the resource being downloaded.
4. Download completion is bound to the immutable update identity and target
   captured at start. It cannot mark a replacement update as downloaded.
5. Cancellation, feed removal, stale errors, and stale not-available results
   must settle without mutating current status or leaking update resources.
6. Install must use only the exact downloaded identity.
7. A check requested during an active download must not issue a second feed
   request, replace the update being downloaded, or change its eventual status.
8. If an update download is cancelled and its captured identity is replaced,
   the old download resolving afterward must not mark the replacement as
   downloaded or installable; the old resource must be closed.
   The cancel resolves the download at once with
   `{success: false, cancelled: true, error: null}` and drops its transfer, so
   there is no longer a window where a cancelled transfer is still stopping.
   The spec releases the fixture's held response after that result only so
   nothing is left hanging. The old resource and lock must still be closed
   before checking the replacement target.
9. If installation is refused because the actual profile queue backup cannot
   be written, the app must stay open and the downloaded bytes must remain
   attached to the same update identity. After removing the disk fault, retry
   must reach the installer path and retire the resource.

## F15: compact updater target (5.1 packaged macOS feed)

Enumerated before the spec changes. A packaged build asks
`get_compact_updater_target` before `get_beta_updater_target`. The compact
target is `darwin[-beta]-{arch}-app-zst` whenever Tauri reports bundle type
`App`, which includes an unbundled macOS E2E binary. The legacy target is the
compact target without `-zst` (`darwin-beta-aarch64-app`). A stable compact
target has no legacy target and falls back to the default target.

1. A compact feed check throws (no per-arch zstd archive, network error, or
   manifest miss). The renderer makes exactly one more feed request, for the
   legacy target, with no in-place retry of the compact target, and emits
   `available` from that feed. Covered by `updater-compact-target-fallback`.
2. Both feed records are audited in order: the compact target marked as
   thrown, then the legacy target marked as returned. A skipped compact request
   or an extra retry must fail the scenario. Covered by
   `updater-compact-target-fallback`.
3. The fallback warning names the compact target, the legacy target, and the
   error. Logging must never change the check result. Covered by
   `updater-compact-target-fallback`.
4. A compact check that throws after the check generation has moved on (channel
   change or newer check) returns `null` with no legacy feed request and no feed
   error. Not covered by a scenario yet; the guard is `isCurrent()` in
   `checkFeed`.
5. The legacy target also throws: the error surfaces once as a `feed` error and
   there is no third request. Not covered by a scenario yet.
6. A stable compact target (`darwin-aarch64-app-zst`) has no legacy target, so
   the fallback requests the default target (`undefined`). Not covered by a
   scenario yet.
7. The compact target must not replace the beta target in the beta-generation
   fencing scenario (`updater-generation-retry`) or in Flatpak feed-only mode
   (`flatpak-update-notice`). Both adapters return `null` for
   `get_compact_updater_target`, so their targets stay
   `darwin-beta-e2e-app`, `darwin-beta-round2-app` and `linux-beta-x86_64`, and
   their existing target assertions still prove what they were written for.
8. The compact path is never requested on a Flatpak build by these specs, so
   Flatpak refusals (no download, no install) stay proven only with the compact
   target stubbed to `null`. Compact-on-Flatpak is not covered.

## E2E-only native command access

1. A native E2E command present in the invoke handler but absent from the
   generated command manifest or the E2E capability permission list is denied
   before its bounded test behavior runs. Cover stale-download event injection,
   close cancellation, updater-install probing, and the fixed network probe.
   Register these commands only in the E2E build manifest and E2E config so
   production capabilities and commands remain unchanged.

## State E2E fixture contracts

1. Setting a preview URL with JavaScript alone does not trigger URL validation
   or enable the Preview button. The test must dispatch the same input event as
   a user before clicking; remote-thumbnail rejection and bounded data-image
   assertions remain mandatory.
2. `get_queue` returns a bare queue array, while fallible IPC commands return
   an `{ ok, data, error }` result. Queue assertions must use the direct array
   returned by the renderer API and still verify both the live and persisted
   snapshots.
3. The updater-generation scenario must establish whether the controlled feed
   emitted an `available` status before waiting for its modal. A missing modal
   must report the check result/status so a broken mock contract cannot hide
   behind a timeout; the available-modal and identity assertions remain
   mandatory.

The native E2E controls updater IPC at the renderer boundary to make feed and
download races deterministic. The Tauri invoke bridge may be read-only, so a
plain property assignment or object clone cannot be assumed to install the
mock; verify the bridge descriptor and prove the packaged check reaches the
controlled feed before waiting for UI state. When the host bridge is frozen,
use a `VITE_ROSI_E2E`-gated adapter around only updater IPC/feed calls; it must
be absent from production builds and preserve the real updater state machine.
Its fake update install still calls the native `window::shutdown()` E2E probe
against a real profile backup-path fault, then allows the retry to pass once
that fault is removed.

## F08 renderer handoff for guarded thumbnails

1. A remote extractor thumbnail URL must never be assigned to `img.src`.
2. Only a bounded backend-produced `data:image/...;base64,...` thumbnail is
   renderable; absent, malformed, or remote values clear the old thumbnail.
3. A late preview response must not restore a thumbnail after the preview target
   changes or is cleared.

## B3 default settings come from Rust only

1. `get_settings` rejects at renderer startup. The renderer takes its defaults
   from `get_default_settings`, never from a copy in `src/rosiEngine.ts`, and
   shows the "Settings Error" modal. The E2E gate cannot inject an IPC rejection
   into the startup path without a test hook, so this row is verified by the
   code path and typecheck, not by the gate.
2. `get_settings` rejects and `get_default_settings` also rejects or returns
   `ok: false`. The renderer uses only `{ settingsVersion, theme: 'system' }`,
   the modal names the defaults failure, and the app still starts. Same
   limitation as row 1.
3. `settings.json` is corrupt. `get_settings` answers with Rust defaults and no
   IPC error, so the sidebar controls must show exactly the values that
   `get_default_settings` returns, field by field. The scenario corrupts the
   file, reloads the renderer so startup reads it again, and compares every
   sidebar control with the live Rust defaults.
4. Defaults drift between Rust and the renderer. A renderer copy of the defaults
   can disagree with `default_settings()` and only shows up when a load fails.
   Because the renderer no longer holds a copy, a changed Rust default reaches
   the sidebar without a renderer edit, and the scenario reads the Rust values
   at run time instead of comparing against a fixed table.
5. Section reset and Reset All keep their existing paths: section reset reads
   `loadDefaultSettings()` (Rust, cached), and Reset All is handled by the Rust
   `reset_settings` command. Neither reads the startup fallback.
6. A pre-download settings flush treats damaged JSON as a new profile. Even an
   empty patch can then replace a configured proxy with direct access before
   the download reads settings. `settings-corrupt-defaults` runs the renderer's
   media flush before reloading. It must fail and preserve the exact damaged
   bytes. A media waiter can have token zero, which still requires this guard.

## E2E profile isolation

With the real app running in its isolated profile, launch the same binary
without an override, with an empty one and with a relative one. Require exit
code 2 before Tauri initialization. Check a temporary home profile sentinel
for changed bytes, and ensure it acquired no sibling files.

## Closing with an unfinished settings field (5.2 Beta 2 audit UI-1)

Written before the repair. A title bar click or shortcut does not blur the
field, so close sends its text first.

- Subtitle text that is not a language list never becomes a setting, but it
  stops the close with a message about a save. Focus the field with such text
  and close. Require the acknowledgement, no toast, no native notice and the
  stored value unchanged.
- A proxy that Rust refuses does the same on the first attempt. Require the
  same result on the first attempt.
- A valid edit in the focused field must still be saved before the close, and a
  save that fails must still keep the window open. The existing close cases
  cover both.
- Restart, reset and update installation still stop at a refused value,
  because the user is in the window and can see the field.
