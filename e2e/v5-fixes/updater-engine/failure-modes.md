# Updater engine: failure modes (written before the Rust engine)

Goal: `src-tauri/src/updater.rs` owns channel and target selection, the
generation fences, single-flight download and install, the Flatpak feed-only
rule, and the compact-feed fallback. The renderer only draws. Every guard that
`src/updater.ts` (572 lines, deleted by this change) encodes today is listed
below with its source line, the Rust function that replaces it, and the E2E
scenario that proves it against a real signed manifest server.

Line numbers refer to `src/updater.ts` at the start of this change.

## Status

Rows marked "(passes)" have a scenario that ran against the real engine on macOS: 32 in
`e2e/v5-fixes/updater-engine/updater-engine.spec.js`. The original scenarios cover dev-mode
refusal, retired package, candidate mismatch, restart refusal with retry, download cancel,
checking order, feed error, download error, compact routing, stale check after a channel change,
channel save failure, channel change during install, install identity stale, feed empty retry,
feed error retry, target changed during feed, feed error recheck, feed error unresolved,
installed identity reported, same candidate redownload skipped, not-available releases
candidate, event variants, download progress throttle, check timeout, download timeout,
download failure releases candidate, pre-install flush refusal with retry, and work during the
install hold. The four U4 scenarios cover manual/background supersession, a manual error whose
target cannot be re-resolved, the whole-check deadline, and the renderer failsafe surviving
native retries. Also `updater-compact-target-fallback` and
`updater-generation-retry` in `e2e/state-updater.spec.js`, `updater-channel-and-singleflight`
in `e2e/renderer-updates.spec.js`, and the four flatpak scenarios in
`e2e/v5-fixes/flatpak-updates`. G33 is proven by the pre-install flush scenario: the probe runs the plugin's before-exit hook in the plugin's order.

## Guards

| ID  | Guard                                                                                                                                                                                                                                                                                                                  | Source (src/updater.ts)                                   | Rust home                                                                          | E2E scenario                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------- | ---------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| G01 | Dev-mode refusal: an unpackaged build returns `dev-mode` before any feed request                                                                                                                                                                                                                                       | L282-289                                                  | `check_flow`, `platform::is_packaged`                                              | `updater-engine-dev-mode-refusal` (passes)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| G02 | Retired Linux deb/rpm target refuses the check with a fixed message, before any feed request                                                                                                                                                                                                                           | L195-199, L293-295                                        | `retired_package_message`                                                          | `updater-engine-retired-linux-package` (passes)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| G03 | Flatpak builds read the feed but never download or install; the candidate carries `manualInstall: true`                                                                                                                                                                                                                | L290-292, L385, L415, L522-525                            | `check_flow`, `download_update`, `install_update`                                  | `flatpak-newer-release-prompt` (passes)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| G04 | A check result from before a channel change is discarded; the check restarts for the new channel                                                                                                                                                                                                                       | L169, L274-275, L314-317, L327-333                        | `CheckGen` fence in `Command::TargetKnown` and `Command::Decide`                   | `updater-engine-stale-check-after-channel-change` (passes)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| G05 | Channel save must succeed before revalidation; a failed save refuses the target and reports a feed error, not a silent result                                                                                                                                                                                          | L129-137, L166                                            | `set_update_channel` saves first; `resolve_target` refuses while `channel_unsaved` | `updater-engine-channel-save-failure` (passes)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| G06 | Channel change during a download cancels it, emits one `cancelled`, and rechecks at once (U2-5)                                                                                                                                                                                                            | L178-188                                                  | `Command::SetChannel`                                                              | `updater-generation-retry (state-updater.spec.js)` (passes)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| G07 | Channel change during install waits for the install; it releases the identity only before the install started                                                                                                                                                                                                          | L170-176                                                  | `Command::SetChannel` (`recheck_after_install`)                                    | `updater-engine-channel-change-during-install` (passes)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| G08 | A download that completes after cancel is discarded; no `downloaded` event, no bytes kept                                                                                                                                                                                                                              | L440-443, L466-469, L509-519                              | `Command::FinishDownload` (`is_current`)                                           | `updater-engine-download-cancel-discards` (passes)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| G09 | The effective target is confirmed after the download; a target change releases the candidate and rechecks                                                                                                                                                                                                              | L470-478                                                  | `Command::FinishDownload`                                                          | `updater-generation-retry (state-updater.spec.js)` (passes)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| G10 | Single-flight: a second download is refused while one runs; install is refused while a download runs                                                                                                                                                                                                                   | L421, L536                                                | `Command::BeginDownload`, `Command::BeginInstall`                                  | `updater-channel-and-singleflight (renderer-updates.spec.js)` (passes)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| G11 | A download for a candidate that is not the pending one is cancelled silently                                                                                                                                                                                                                                           | L417-419                                                  | `Command::BeginDownload`                                                           | `updater-engine-candidate-mismatch` (passes)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| G12 | Install of a candidate that was not downloaded refuses with an error; a stale candidate id is ignored                                                                                                                                                                                                                  | L527-535                                                  | `Command::BeginInstall`                                                            | `updater-engine-candidate-mismatch` (passes)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| G13 | Install revalidates the pending identity and target after the await; a stale identity exits without effects                                                                                                                                                                                                            | L544, L552                                                | `Command::ConfirmInstallTarget`, `Command::FinishInstall`                          | `updater-engine-install-identity-stale` (passes)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| G14 | Install target changed since download releases the candidate and rechecks                                                                                                                                                                                                                                              | L545-549                                                  | `Command::ConfirmInstallTarget`                                                    | `updater-channel-and-singleflight (renderer-updates.spec.js)` (passes)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| G15 | Restart refusal keeps the installed identity so the next install only restarts; the user sees an install error                                                                                                                                                                                                         | L553, L555-559, L561-563, L542                            | `Command::FinishInstall`, `restart_failed`                                         | `updater-engine-restart-refusal-retry` (passes)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| G16 | Checks do not start while a download or install runs                                                                                                                                                                                                                                                                   | L276, L300, L312                                          | `Command::BeginCheck`                                                              | `updater-generation-retry (state-updater.spec.js)` (passes)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| G17 | Compact `-app-zst` target: one check with no in-place retry, then the legacy `-beta-` target without `-zst`                                                                                                                                                                                                            | L147-153, L205-216                                        | `check_feed`, `legacy_target`                                                      | `updater-compact-target-fallback` (passes)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| G18 | The compact failure is logged; logging never changes the check                                                                                                                                                                                                                                                         | L219-228                                                  | `check_feed` (`logging::warn`)                                                     | `updater-compact-target-fallback` (passes)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| G19 | A feed that answers with no update is retried once when a target was requested (beta manifests are renamed in two steps)                                                                                                                                                                                               | L257-259                                                  | `check_target`                                                                     | `updater-engine-feed-empty-retry` (passes)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| G20 | A feed error is retried once in place for explicit targets (non-compact)                                                                                                                                                                                                                                               | L246-252                                                  | `check_target`                                                                     | `updater-engine-feed-error-retry` (passes)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| G21 | A check whose target changed during the feed request is discarded and restarted                                                                                                                                                                                                                                        | L322-333                                                  | `Command::Decide`                                                                  | `updater-engine-target-changed-during-feed` (passes)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| G22 | A feed error re-resolves the target; a changed target restarts the check; a failed resolve ends silently                                                                                                                                                                                                               | L388-402                                                  | `Command::CheckFailed`                                                             | `updater-engine-feed-error-recheck` and `updater-engine-feed-error-unresolved` (passes)                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| G23 | A feed error is emitted only while the check is current                                                                                                                                                                                                                                                                | L403-405                                                  | `Command::CheckFailed`                                                             | `updater-engine-feed-error` (passes)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| G24 | Installed identity still pending: a check reports `downloaded` without touching the feed                                                                                                                                                                                                                               | L301-308                                                  | `Command::TargetKnown`                                                             | `updater-engine-installed-identity-reported` (passes)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| G25 | Same version, same target, already downloaded: the feed result is closed and `downloaded` is reported with the existing candidate id                                                                                                                                                                                   | L357-370                                                  | `Command::Decide`                                                                  | `updater-engine-same-candidate-redownload-skipped` (passes)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| G26 | No update for the same target while downloaded: `downloaded`; otherwise the pending identity is released and `not-available` is emitted                                                                                                                                                                                | L335-355                                                  | `Command::Decide`                                                                  | `updater-engine-not-available-releases-candidate` (passes)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| G27 | `not-available` and `available` carry `isBeta` computed from the version string, not from the renderer                                                                                                                                                                                                                 | L23, L353, L384                                           | `is_beta_version`                                                                  | `updater-engine-event-variants` (passes)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| G28 | Download progress is emitted only for the current download, and at most every 100 ms; percent is clamped to 100                                                                                                                                                                                                        | L38, L447, L454, L458                                     | `Command::DownloadProgress`                                                        | `updater-engine-download-progress-throttle` (passes)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| G29 | Each feed request times out at 30 s, one whole check (retries, second lookup, compact fallback) at 90 s, and a download at 30 min                                                                                                                                                                                                                       | L35-37, L244, L464                                        | `check_target`, `check_deadline`, `download_worker`                                | `updater-engine-check-timeout` (30 s, no override), `updater-engine-check-deadline` (whole-check override) and `updater-engine-download-timeout` (override) (passes)                                                                                                                                                                                                                                                                                                                                                                                          |
| G30 | A download that fails after completing releases the candidate; one that fails before completing keeps it                                                                                                                                                                                                               | L486-491                                                  | `Command::FinishDownload`                                                          | `updater-engine-download-timeout` (fails before completing keeps it) and `updater-engine-download-failure-releases-candidate` (fails after completing releases it) (passes)                                                                                                                                                                                                                                                                                                                                                                                   |
| G31 | Finally block: a download that held the candidate releases it on cancel or recheck, and clears the single-flight lock                                                                                                                                                                                                  | L492-506                                                  | `Command::FinishDownload`                                                          | `updater-engine-download-cancel-discards` (passes)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| G32 | Install failure keeps the candidate only while it is still pending; the error is an `install` error                                                                                                                                                                                                                    | L560-563                                                  | `Command::FinishInstall`                                                           | `updater-engine-restart-refusal-retry` (passes)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| G33 | The plugin's `on_before_exit` flush can refuse before an install; the candidate and its bytes are kept for retry                                                                                                                                                                                                       | vendored `updater.rs` (`run_preinstall_flush`), `main.rs` | `install_flow` (plugin `install`)                                                  | (passes) `updater-engine-pre-install-flush-retry`: the install probe runs the same hook main.rs registers (`crate::window::shutdown`) after the signature check and before it records the install, which is the plugin's order (`install`: verify, `run_preinstall_flush`, install). A refused flush (queue backup path blocked) records no install and no restart, and the candidate stays pending; with the fault removed the retry installs the kept bytes (no new download) and restarts. Also `updater-generation-retry` in `e2e/state-updater.spec.js`. |
| G34 | Compact routing: a stable compact target is asked once and used; a failed compact feed falls back to the default target once (no in-place retry); a compact feed that answers with no update is asked again but never falls back; with no compact target, stable asks the default target and beta asks the beta target | L147-153, L205-216, L257-259                              | `resolve_target`, `check_feed`, `check_target`                                     | `updater-engine-compact-routing` (passes)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| G35 | A completed preflush latches the shutdown marker for every operation that owns a claim; a refused restart, failed install, or failed post-shutdown save releases only its own claim, while a claim-less join (plugin hook, final Exit) does not extend the marker and a concurrent real shutdown joins instead of flushing again (G36 covers the settle a join runs) | `main.rs` (`on_before_exit`), `window::shutdown` | `ShutdownClaim`, `shutdown_with_close_generation`, `join_shutdown`, `install_flow` | `updater-engine-channel-change-during-install` (marker true during the hold), `updater-engine-restart-refusal-retry` (false after refusal and retry), `updater-engine-pre-install-flush-retry`, `shutdown-claim-overlap` (a failed reset cannot clear a held install's claim), and the settings-reset failure case in `e2e/state-updater.spec.js` |
| G36 | A claim-less join of a completed shutdown settles work started after the preflush: it stops active work, then flushes the queue and Activity again, and returns Err when a flush fails; it never changes the marker, the claim count, the epoch, or `shutdownStarted`, and a real shutdown cannot interleave with it | `main.rs` (`on_before_exit`, `RunEvent::Exit`), `restart_with` | `join_shutdown`, `stop_active_work`, `install_flow` | `updater-engine-work-during-install-hold` (a queue run started in the hold is stopped, requeued on disk and recorded in Activity by the hook's join; `shutdownStarted` follows the claim rules) |

## G35: shutdown marker ownership after a completed preflush

Written before the fix. A successful preflush latches the process-wide shutdown
marker so no Deno install can start while the app is leaving. Every operation
that may decide to stay open owns a separate claim on that run. The marker
clears only when the last live claim is released, so releasing a failed reset or
install cannot clear a claim held by an overlapping close or install. The plugin
before-exit hook and the final `RunEvent::Exit` join without a claim: a nested
call must not outlive the operation that owns the marker.

1. **Refused restart after a successful preflush.** The install's flush
   succeeds, then the restart probe refuses (the production analogue is a
   failed installer launch or restart). The app stays open, so the install's
   claim is released; the next Deno install must be able to start. The
   downloaded candidate and its bytes stay pending for the retry. Check
   `updater-engine-restart-refusal-retry`: `shutdownStarted` is false after the
   refusal and after the retry; `updater-engine-channel-change-during-install`
   observes it true while an install holds.
2. **Failed install after a successful preflush.** The install step fails after
   the before-exit hook (permissions, package launch, signature-at-install).
   The install reports an error, keeps the candidate, and releases its claim
   so the app remains usable. The probe calls the same claim-less join the hook
   uses, so a retained hook claim would fail the marker assertions.
3. **Overlapping claims.** A held install owns a claim while a reset joins the
   completed preflush, then fails its save. The reset releases only its claim;
   the marker must stay set until the install's refused restart releases the
   last claim. Check `shutdown-claim-overlap`.
4. **Concurrent real shutdown.** `RunEvent::Exit` can request shutdown after
   the close flow already completed one. It joins without a claim and runs the G36
   settle instead of the full steps, so a failure there cannot clear a marker
   owned by the first run (the exit then skips the clean-exit notice). A failed first run still
   clears its own marker and stays retryable.
5. **Failed preflush.** No marker or claim is left set (existing behavior);
   ROSI can install Deno again while it stays open. Covered by
   `updater-engine-pre-install-flush-retry`.
6. **E2E probe keeps the process.** The install probe's simulated restart
   leaves the app running, so both the restart join and the install claim are
   released after recording the restart; later close/restart scenarios still
   run the real flush instead of joining a stale completion.

## G36: settle pass when a join finds a completed shutdown

Written before the fix. `install_flow` takes a shutdown claim before it writes
the update bundle, and the "Update Ready" modal closes when Restart Now is
pressed, so the window stays usable for as long as the write takes (unbounded
on macOS with an administrator prompt). The plugin before-exit hook,
`restart_with` and the final `RunEvent::Exit` then call `join_shutdown`, which
used to return at once because a shutdown had completed. Work started in that
gap was never stopped gracefully: the watchdog killed it at exit, no Activity
record was written, staging went through crash recovery, and queue edits inside
the persist debounce were lost. A join of a completed shutdown now runs a settle
pass: `stop_active_work`, then the queue flush, then the Activity flush, under
the same state lock the real steps use.

1. **Work started during the install hold is still running after the hook.**
   A queue run or download started between the claim and the hook's join must be
   cancelled by the join. Check `updater-engine-work-during-install-hold`: the
   downloader is idle after the install is recorded.
2. **A queue edit made in the hold is not on disk.** The queue file must carry
   the stopped state of the item after the join (an interruption requeues it
   as pending), not `downloading` from before the debounce fired.
3. **No Activity record for the stopped download.** The record must exist on
   disk after the join, written by the settle's Activity flush.
4. **A settle failure clears a marker or claim another operation owns.** The
   settle returns Err on a failed flush and nothing else: it does not touch the
   completed run, the claim count or the epoch, so the install's own claim
   release (after an aborted hook) and an overlapping reset keep the G35 rules.
5. **The settle runs when no shutdown completed (double flush).** With no
   completed run a join runs the real shutdown steps once and only that; the
   settle is for the completed branch alone.
6. **The settle path changes `shutdownStarted`.** It must not set or clear the
   marker: it stays true while the install holds its claim and false after a
   refused restart releases it (the G35 assertions are unchanged).
7. **A concurrent real shutdown interleaves with the settle.** The settle holds
   the state lock like `run_shutdown_steps`, so a close or install that arrives
   meanwhile waits and then joins the completed run with its claim.

## Ordering rules that carry over

1. A channel change, a cancel, a check, a download and an install all bump or
   read the same generations as before (`checks`, `downloads`, `sequence`).
   Every async step re-checks its generation before it commits.
2. The state thread never performs I/O. It decides and emits. Workers perform
   I/O (feed requests, settings reads, downloads, installs) and report back.
3. Events are emitted from the state thread only, so their order follows the
   order of decisions.

## C5: explicit-target "no update" answer

`check_target` runs a second lookup when an explicit target answers "no
update", to cover the beta-to-stable asset rename window.

1. A transient error in the second lookup must not turn "no update" into a
   feed error. The first answer (`None`) is kept. Not automated in E2E yet. The
   guard is `.ok().flatten()` on the second lookup; a feed that fails only on
   its second request would cover it.
2. A second lookup that succeeds with an update must still be used. Guard:
   `.ok().flatten()` keeps `Ok(Some(update))`. Not automated in E2E yet.
3. The generation fence is unchanged. The `is_current` check before the second
   lookup still returns `None` for a superseded check, and the state thread
   still discards late results by generation. Covered by the existing
   `updater-generation-retry` and stale-check scenarios.
4. A broken feed that fails only the second lookup now reads as "up to date"
   and is not logged. This is accepted: the first lookup already got a valid
   answer, and the next check repeats both lookups. Not automated in E2E.

## Notes on what cannot be exercised as-is

- A real macOS or Linux install replaces the app bundle. E2E builds therefore
  run with an install probe (`e2e_configure_updater` `installProbe: true`):
  signature verification is real (`Update::verify` runs on the downloaded
  bytes), and the replacement step is recorded instead of run.
- Restart is never performed in an E2E build. The probe answers restart with a
  configurable number of refusals, then success.
- The E2E build also takes `checkTimeoutMs`, `checkDeadlineMs`,
  `downloadTimeoutMs`, `installConfirmHoldMs` and `installWriteHoldMs`
  (`E2eUpdaterConfig`). They shorten the timeouts or hold an install at one
  point, so G07, G13, G29 and U4-5 can be exercised without races. Production
  never sets them.
- The E2E install probe runs the same before-exit flush the plugin hook runs
  (`window::shutdown()`), after the signature check and before it records the
  install, so G33 is exercised. The install owns the flush claim, and the probe
  calls the hook's claim-less `join_shutdown()` as the plugin does; a refused
  simulated restart can release the claim while the process stays alive. Only
  the bundle replacement itself is skipped.
- Signatures come from a minisign key generated at test time into the
  scenario's temporary directory (`e2e/helpers/updater-signing.js`). No private
  key is committed.

## U1-U3: self-update hardening (2026-12)

Written before the change. Proof column: `U2-*`, `U3-*` rows are checked by
`transfer-stop.spec.js` and `cancelled-busy.spec.js`; `U1-*` rows are platform
cases in `transfer-stop.spec.js`. The install probe skips the bundle or AppImage
replacement in E2E builds, so the replacement itself (U1-1 to U1-5) is not
exercised end to end. Those rows are proven by reading the code and by the
vendored crate's own `cargo test` run on the target platform, not by E2E.

| ID    | Failure mode                                                                                                                                                 | Guard                                                                                                                                                                  | Proof                                                                                                              |
| ----- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| U1-1  | macOS loses Contents on interruption | Exchange Contents with the sibling recovery bundle atomically | macOS Dock tests, including interrupted administrator script |
| U1-2  | macOS exchange unsupported | Defer installation with live Contents unchanged | `macos_unsupported_exchange_defers_installation` |
| U1-3  | macOS rollback is unconfirmed | The old Contents land in the recovery directory in the initial exchange | `macos_failed_rollback_keeps_backup` |
| U1-4  | Linux AppImage: the installed path is absent between the two renames of the old implementation (`rename(live, backup)` then `rename(stage, live)`)          | Temp file beside the live image, fsync, recovery copy (hard link, else copy and fsync), then one `rename(temp, live)`. The live path is never removed                  | Not in E2E (probe skips replacement). Vendored `appimage_install` test `validates_replacement_...` on Linux.       |
| U1-5  | Linux AppImage: a failed rename leaves the temp file behind or loses the old image                                                                           | A failed rename removes the temp file and keeps the live image untouched; a failed post-rename validation restores the recovery copy with one more rename               | Not in E2E. Vendored `appimage_install` swap-failure test on Linux.                                                |
| U1-6  | macOS and Linux: the install path stops being reached after the change (the probe never records the install)                                                 | `install_bytes` still verifies, runs the before-exit flush, and records the install                                                                                    | `transfer-stop.spec.js` U1 case: one install recorded with a candidate that was downloaded (macOS and Linux only). |
| U2-1  | Cancel does not stop the transfer: the artifact connection stays open until the server ends it                                                              | A oneshot stop wakes the transfer worker, which drops the download future and so closes the connection                                                                | `transfer-stop.spec.js` U2 case: the slow server records a client abort within 10 s of cancel.                     |
| U2-2  | Old behaviour, replaced: a check or download right after cancel was refused as "still stopping" because the engine held the aborted transfer                                  | `cancel_download` and a channel change release `active` and the candidate at once; the aborted task's report is for a stale generation and changes nothing          | `cancelled-busy.spec.js` CB1 and CB2: a check starts and a feed request is made right after cancel (replaces the old stopping rows CB1 to CB4).               |
| U2-3  | The aborted task reports late and takes a newer download's state (`active`), ending a transfer it does not own                                             | `finish_download` takes `active` only when its generation matches; otherwise it returns `cancelled` without touching state                                            | `cancelled-busy.spec.js` CB5: a download after cancel completes and is not ended by the old report.               |
| U2-4  | The cancelled download reports an error or a `downloaded` event, or opens a prompt                                                                           | Stale report returns `DownloadOutcome::cancelled()` and emits nothing (G08 unchanged)                                                                                  | `cancelled-busy.spec.js` CB4 and `transfer-stop.spec.js` U2 case.                                                 |
| U2-5  | Cancel leaves the engine stuck: the aborted task never reports and `active` is never cleared                                                                | Release happens in the state thread at cancel time, not when the task reports, so a stuck task cannot hold the engine                                                 | `cancelled-busy.spec.js` CB1 (the check starts), and the refused-download path in CB3.                            |
| U3-1  | Unknown download size is sent as `total = transferred`, so the UI shows "X / X" and 0%                                                                       | `download_progress` sends `total: 0` when the server sent no Content-Length                                                                                             | `transfer-stop.spec.js` U3 case: progress events with no Content-Length carry `total: 0` and `transferred > 0`.   |
| U3-2  | The banner shows a determinate bar at 0% and "X / X" while the size is unknown                                                                              | Unknown size: the bar pulses (Web Animations, no `aria-valuenow`), the info line shows received bytes and speed, with no total                                         | `transfer-stop.spec.js` U3 case: the info text has `/s` and no ` / `; the bar has a running animation.              |
| U3-3  | A total that becomes known mid-transfer keeps the pulse running                                                                                             | The first event with a total stops the pulse, restores width and `aria-valuenow`                                                                                       | Not automated: the server sends a length or not for a whole transfer. Code review.                                 |

## U4: manual check ownership and bounded retries (2026-12)

Written before the change. A manual check owns the renderer's Check button and
failsafe timer until one manual-origin outcome arrives. Background checks
(startup delay, channel recheck, download recheck) start through the same
`BeginCheck` generation counter, so before this change any of them invalidated
a manual check in flight. The manual check then returned with no event, and the
button stayed loading until the independent 30 s renderer timer. The native
side also retries explicit targets, repeats a "no update" lookup and falls back
from a compact feed; those attempts legitimately outlive 30 s, so the renderer
could report a timeout while Rust was still checking and then report a second
outcome.

1. **A startup or channel check starts while the manual feed is in flight.**
   `BeginCheck` bumps `checks`, the manual generation stops being current, and
   every later manual decision is dropped. Guard: the state thread tracks a
   waiting manual check; a background `BeginCheck` that arrives while it waits
   adopts the manual origin, and its single terminal event settles the button.
   Proof: `updater-engine-manual-background-supersede` (at least two manual
   `checking` events; exactly one manual terminal event; button not loading).
2. **The adopted check ends without a report.** A refused recheck, or a feed
   error whose target cannot be re-resolved, used to return silently. Guard:
   `Command::CheckEnded` emits one manual feed error when the waiting manual
   check adopted a check that cannot report, and a failed re-resolve is no
   longer silent for a manual wait. Background waits keep their silence.
   Proof: `updater-engine-manual-feed-error-unresolved` (one manual feed error
   and the button released, while `updater-engine-feed-error-unresolved` stays
   silent).
3. **A stale command reply settles the next manual check.** The command from a
   manual check that already timed out can resolve after the user has started a
   new check; its refusal would clear the new spinner and show a toast/modal.
   Guard: the renderer keeps an epoch per accepted manual check; an old reply
   is ignored unless it still owns the epoch. Proof: DOM guard
   `updater-old-reply-cannot-settle-new-check`.
4. **A terminal event from before the manual check settles it.** A late
   manual-origin event, or a `downloaded` event (which carries no origin), must
   not end a newer wait. The renderer settles only after the current check's own
   `checking` event, so event order fences the old terminal. The background
   event guard `updater-background-status-keeps-manual-check` is unchanged.
5. **The renderer failsafe fires while native retries are still running.** One
   explicit-target check can retry in place, repeat a no-update lookup, and
   fall back from a compact target; with the production endpoint list this is
   several 30 s requests. Guard: `CHECK_DEADLINE` bounds one whole check to
   90 s and emits one feed error; the renderer timer is a 105 s failsafe above
   that bound and is re-armed by every manual `checking` event, so a recheck
   near the bound gets its own window. Proof:
   `updater-engine-check-deadline` (retry cut at the deadline, one manual feed
   error) and `updater-engine-manual-timeout-covers-native-retries` (a held
   successful check survives past 30 s, no timeout modal, then settles).
6. **Adoption disturbs the candidate identity.** Taking over the origin must
   not release a pending candidate, change a sequence, or forget an installed
   identity. Guard: only `check_origin`/`manual_waiting` change; `TargetKnown`,
   `Decide`, `CheckFailed`, `FinishDownload` and the sequence comparisons are
   untouched. Proof: the existing `updater-engine-installed-identity-reported`,
   `updater-engine-same-candidate-redownload-skipped`,
   `updater-engine-not-available-releases-candidate` and
   `updater-engine-stale-check-after-channel-change` rows still pass.
7. **A channel change during a manual wait is not adopted.** The old channel
   check is fenced by `channel_changed` and a new background check starts; that
   new check must adopt the wait, while the old transfer/candidate release
   rules stay exactly as before. Proof: the adoption scenario above with a
   channel-free background `BeginCheck`, plus the existing
   `updater-generation-retry` and `updater-engine-channel-change-during-install`
   rows for the release rules.

## U5: a download or install supersedes a manual wait (2026-12)

Written before the change. `Restart Now` awaits the settings flush before it
calls `install_update`, and the macOS menu starts the same manual check as the
Check button. A check accepted during that flush retires the ready prompt and
sets `updaterCandidateId` to null, but the old action still installed the
retired identity when the flush returned true. If that install found the same
pending candidate, `BeginInstall` bumped `checks` and fenced the manual check;
its worker emitted nothing, `manual_waiting` stayed set, and the Check button
waited for the 105 s failsafe. A later install error carries `origin: null`, so
it cannot settle that wait either.

1. **The flush outlives the prompt.** `Restart Now` must revalidate the prompt's
   candidate after the flush and before it dispatches `install_update`; a
   retired candidate installs nothing, and the check can report the still
   pending candidate again. Proof: DOM guard
   `updater-restart-revalidates-after-flush`.
2. **An install or download bumps the check generation while a manual wait is
   accepted.** Both actions start without a replacement check, so no adopted
   outcome can arrive. Guard: `State::settle_manual_check` runs before the
   `checks` bump in `begin_download` and `begin_install` and emits one
   manual-origin feed outcome with the existing busy message; the fenced worker
   still emits nothing. The renderer diagnostic drives that outcome for the
   install case in `updater-install-supersede-keeps-install-ui`; it cannot run
   the state thread, so the native emission itself is checked by manager
   integration.
3. **The settled wait reports a second, stale error.** The old worker's
   `TargetKnown`, `Decide`, `CheckFailed` and `CheckEnded` all keep their
   generation checks, so the late feed result is dropped. A recheck that was
   already accepted before the install re-enters `BeginCheck`, is refused as
   busy, and must not report again: `check_ended` emits a manual refusal only
   while the manual wait is still recorded. The one outcome from rule 2 stands.
4. **The busy outcome opens a prompt or closes an active download banner.** A
   download or install can start just after a manual check is accepted. The
   renderer leaves the install and download UI, and the candidate that action
   owns, alone when the check's `checking` event or its manual-origin busy
   outcome arrives while `updateInstallActive` or `updateDownloadActive` is
   true; the action's own result still owns the UI. Proof: DOM guards
   `updater-install-supersede-keeps-install-ui` and
   `updater-download-supersede-keeps-banner`.
5. **Cancellation releases or double-settles the wait.** A cancelled transfer
   already releases its candidate and emits one `cancelled`; the settled manual
   check must not add another terminal or keep the engine busy. `cancel_download`
   is unchanged.
6. **Channel changes stop adopting the wait.** `channel_changed` still spawns a
   background check, which adopts only while `manual_waiting` is set. Settling
   before a download/install bump does not touch that path or the channel claim
   and save ordering.
7. **Installed retries install twice or skip verification.** `begin_install`
   keeps its `already_installed` retry, `ConfirmInstall`, verify-before-flush,
   shutdown claim, write and restart order. Only the manual wait is settled
   before the generation bump.
8. **The same candidate id is downloaded again while the retired prompt's
   flush is pending.** Native reuses the pending download's candidate id:
   `decide` re-emits `downloaded` with the stored sequence
   (`src-tauri/src/updater.rs:533,555`), so a reissued `downloaded` event
   restores `updaterCandidateId` to the id the retired Restart Now already
   captured. If the reissued prompt is then dismissed with Later, the
   candidate-only check after the flush still passes and the retired action
   installs an update with no prompt on screen. Guard: `setupAutoUpdater` keeps
   one identity per ready prompt (`currentReadyPrompt`); `showUpdateReadyPrompt`
   captures it in its Restart Now action, and the action checks identity and
   candidate before the flush, after it, before re-prompting, and before
   reporting a failure, so only the prompt currently on screen can act. Proof:
   DOM guard `updater-restart-revalidates-after-flush` (`reissued` details):
   the reissued prompt appears before the held flush resolves, Later dismisses
   it, and releasing the flush adds no `install_update` call and opens no
   prompt. With the candidate fence alone the same diagnostic records one
   extra install.

## 5.2 Beta 2 audit regressions

- U1. A pending add or manual start can reach its native owner after the
  install's last settle. A concurrent remove, retry, reorder, clear, cancel,
  queue start or settings write can be acknowledged and lost at direct exit.
  Keep G36's earlier hold, then pause after the last join, assert refusals and
  compare queue, Activity and settings bytes. Simulate launch refusal, confirm
  admission resumes and retry the same verified package.
- U2. A failed channel patch must block checks against the old channel. Retry
  must clear that fence only on commit. A redundant save or import echo can
  fail independently, overwrite a newer reset or leave the updater blocked.
  Exercise the real selector, Retry and Check controls. Trap any second IPC.
- U3. An empty, next-only, partial, non-executable, corrupt or unrelated
  recovery entry can displace the only usable AppImage. The downloader sweep
  fixture checks the surviving image hash and pruning of an older completed
  capture. Ambiguous legacy backups must survive.
- U4. A new renderer can miss a transfer or its completion. Restore after
  subscribing, even with zero new chunks, ignore stale snapshots and scope
  cancellation to the observed transfer. Check disconnect and reuse the
  engine. A verified completion during the listener gap must restore Restart.
- U5. An explicit target already includes its architecture. Running both
  production templates duplicates it. Assert request order for compact,
  no-update, fallback, generic stable and beta feeds against the local server.
- U6. A two-step fallback or privileged move can leave Contents absent.
  Exercise unavailable exchange and interrupted replacement on disposable
  bundles. Failure to confirm the reverse exchange must retain the previous
  Contents and report its path. Check the Dock file reference in the existing
  macOS integration harness, including the privileged script without elevation.

## Prompt cleanup between scenarios

The fixture can fail, or hide a failure, without a fault in ROSI:

- C1. A prompt that is closing stays `active` with its old buttons during the
  200 ms fade. The queued prompt then takes its place in the same turn. A
  cleanup that reads the buttons during the fade looks for OK on a prompt that
  offers Later. Wait until the fade ends before the buttons are read.
- C2. The fade ends with no prompt queued. Cleanup must not wait for one.
- C3. An error thrown in cleanup replaces the scenario's own error. Read the
  recorded check before blaming the scenario.
