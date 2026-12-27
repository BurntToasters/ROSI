# ROSI 5.2.0 Beta 2 verification map

The [Beta 1 audit](AUDIT-5.2.0-beta.1.md) reported **103 findings** across 14 areas. This map links every finding to its change and the check that exercises it. The nine high-severity findings come first.

## What to verify before publishing

- Run `npm run test:all` in a stable checkout with working FFmpeg and ffprobe. The full native report goes to `e2e/artifacts/e2e-report-<platform>-<arch>.json`. A modified checkout cannot provide clean release proof.
- Run the installed platform matrix in [the stable runbook](RELEASE-STABLE.md). macOS fixtures can exercise shared code, simulated installers and helper arguments. They cannot establish Windows packaging, Linux grants, physical GPU behavior or an actual signed public upgrade.
- On the trusted signing VM, follow [the archive migration](../build-setup.md#one-time-migration-for-v510) before the first Beta 2 sync. It requires explicit publication authority. The offline rehearsal uses the original 5.1.0 checksums and a separate QA signing key.
- Use `APPLE_NOTARY_PROFILE` or App Store Connect API credentials for both Mac finalizers. Review older signing logs and rotate an affected credential if exposure is confirmed.

## Nine high-severity findings

| Finding | Change | Check and scope |
| --- | --- | --- |
| [D1](AUDIT-5.2.0-beta.1-findings.md#d1) | Apply a preset only after saving it. Preserve later selection and retention changes. | Exercise a 21st name, a failed overwrite, queue replay and a delayed success after a new edit. [Check](../e2e/v5-fixes/ui-polish/settings-view.spec.js) |
| [D2](AUDIT-5.2.0-beta.1-findings.md#d2) | Check every remaining plain media file before retiring a cancelled stage, even after publishing earlier entries. | Cancel during the first or second metadata step, then close during the second. Compare published bytes, recovered bytes and history. [Check](../e2e/download-process-targeted.spec.js) |
| [D3](AUDIT-5.2.0-beta.1-findings.md#d3) | Treat incomplete scans and omitted reported outputs as recovery cases. Keep unaccounted media. | Inject an inspection error, omit a path, then check [normal exFAT publication](../e2e/v5-fixes/downloader/install-fallback.spec.js). [Check](../e2e/download-process-targeted.spec.js) |
| [S1](AUDIT-5.2.0-beta.1-findings.md#s1) | Keep failed resets out of automatic retries. Discard older failed edits covered by an accepted reset. | Enter a URL after reset failure. Check later proxy edits and reset browser and channel settings after repeated write failures. [Check](../e2e/v5-fixes/ui-polish/settings-view.spec.js) |
| [Q1](AUDIT-5.2.0-beta.1-findings.md#q1) | Use the approved first snapshot. Revalidate later queue claims against the settings authority. | Change routing, refuse a save or load a newer schema during the first transfer. [Check](../e2e/v5-fixes/submit/notify.spec.js) |
| [Q2](AUDIT-5.2.0-beta.1-findings.md#q2) | Permit stored browser access only when the current and saved opt-ins and browser agree. | Check helper arguments after opt-out, retry, a browser change, Activity replay and [relaunch](../e2e/v5-fixes/persistence/records.spec.js). [Check](../e2e/v5-fixes/submit/rows.spec.js) |
| [L10](AUDIT-5.2.0-beta.1-findings.md#l10) | Constrain Current video and stop before transferring collection entries. Require explicit playlist selection. | Compare local GETs and published bytes for current, default, range, all and direct video with and without list parameters. [Check](../e2e/v5-fixes/submit/submit.spec.js) |
| [B1](AUDIT-5.2.0-beta.1-findings.md#b1) | Use a Keychain profile or App Store Connect API credentials. Print stage and exit status only. | A failing notary stub carries a marker. Check terminal output and thrown error. [Check](../scripts/round2-release-updater.test.mjs) |
| [R1](AUDIT-5.2.0-beta.1-findings.md#r1) | Share the beta callout validator with stable promotion and restore the required callout. | Rehearse version sync and the seven-file metadata change in a disposable Git clone. [Check](../scripts/check-stable-metadata-pr.mjs) |

## Downloads, conversion and file recovery

| Finding | Change | Check and scope |
| --- | --- | --- |
| [D4](AUDIT-5.2.0-beta.1-findings.md#d4) | Keep the chosen directory spelling through storage and replay. | Download to a directory ending in a space, replay and queue. [Check](../e2e/v5-fixes/submit/dialog.spec.js) |
| [D5](AUDIT-5.2.0-beta.1-findings.md#d5) | Preserve the requested retention policy across audio mode. | Return to conversion after a reload and verify both files. [Check](../e2e/v5-fixes/ui-polish/settings-view.spec.js) |
| [D6](AUDIT-5.2.0-beta.1-findings.md#d6) | Require a complete successful stream inventory before deleting a converted original. | Feed incomplete probe output and verify source retention. [Check](../e2e/download-process-targeted.spec.js) |
| [D7](AUDIT-5.2.0-beta.1-findings.md#d7) | Retain a recent recovery registration while the registered stage is unavailable. | Run a sweep against an empty destination, restore the stage and repeat. [Check](../e2e/v5-fixes/downloader/orphan-sweep.spec.js) |
| [D8](AUDIT-5.2.0-beta.1-findings.md#d8) | Keep track of interrupted subtitle publication during recovery. | Recover after interruption during caption publication. [Check](../e2e/v5-fixes/downloader/orphan-sweep.spec.js) |

## Settings, presets and reset

| Finding | Change | Check and scope |
| --- | --- | --- |
| [S2](AUDIT-5.2.0-beta.1-findings.md#s2) | Hold settings tickets across refusal events until the originating response settles. | Request a ticket between rejection event and reply. [Check](../e2e/v5-fixes/ui-polish/settings-view.spec.js) |
| [S3](AUDIT-5.2.0-beta.1-findings.md#s3) | Check for recognizable ROSI settings before import and migration. | Reject unrelated JSON and accept a ROSI 4 backup. [Check](../e2e/v5-fixes/ui-polish/settings-view.spec.js) |
| [S4](AUDIT-5.2.0-beta.1-findings.md#s4) | Reject export when the saved settings cannot be read. | Compare a good backup before and after a failed export. [Check](../e2e/v5-fixes/ui-polish/settings-view.spec.js) |
| [S5](AUDIT-5.2.0-beta.1-findings.md#s5) | Expose profile availability and require explicit repair for a damaged profile. | A media retry leaves the damaged file unchanged. [Check](../e2e/v5-fixes/ui-polish/settings-view.spec.js) |
| [S6](AUDIT-5.2.0-beta.1-findings.md#s6) | Order channel selection, reset and import through one settings writer. | Verify one write per action and the final channel. [Check](../e2e/v5-fixes/ui-polish/settings-view.spec.js) |

## Queue, consent and replay

| Finding | Change | Check and scope |
| --- | --- | --- |
| [Q3](AUDIT-5.2.0-beta.1-findings.md#q3) | Keep invalid-folder rows and their options pending for repair. | Load a missing destination and check the persisted request. [Check](../e2e/v5-fixes/persistence/persistence-acceptance.spec.js) |
| [Q4](AUDIT-5.2.0-beta.1-findings.md#q4) | Restore queue items and runner state together at the current revision. | Check running, paused and between-item state with the same queue revision. [Check](../e2e/v5-fixes/submit/notify.spec.js) |
| [Q5](AUDIT-5.2.0-beta.1-findings.md#q5) | Revalidate a saved FFmpeg path during replay. | Remove the executable before Download Again. Verify immediate replay and [replay after restart](../e2e/v5-fixes/typed-formats/typed-stored.spec.js) with the default tool. [Check](../e2e/v5-fixes/submit/rows.spec.js) |
| [Q6](AUDIT-5.2.0-beta.1-findings.md#q6) | Signal cancellation before waiting for settings persistence. | Hold a save, check child exit and verify [concurrent cancellation records](../e2e/v5-fixes/queue-coordinator/cancel-records.spec.js). [Check](../e2e/v5-fixes/submit/cancel.spec.js) |

## Preview, formats and playlists

| Finding | Change | Check and scope |
| --- | --- | --- |
| [L1](AUDIT-5.2.0-beta.1-findings.md#l1) | Give an Audio preset precedence over stale video selectors in the request and replay. | Check extraction plus [preview, resolution and queued options](../e2e/v5-fixes/typed-formats/typed-requests.spec.js) with stale video and valid audio IDs. [Check](../e2e/v5-fixes/typed-formats/typed-formats.spec.js) |
| [L2](AUDIT-5.2.0-beta.1-findings.md#l2) | Show the preset playlist range until the user explicitly edits it. | Compare effective range, an override and a new URL. [Check](../e2e/v5-fixes/network/preview-cookies.spec.js) |
| [L3](AUDIT-5.2.0-beta.1-findings.md#l3) | Retire selected formats when the browser or proxy changes. | Change context after a successful format check. [Check](../e2e/v5-fixes/network/preview-cookies.spec.js) |
| [L4](AUDIT-5.2.0-beta.1-findings.md#l4) | Check for withdrawn previews after awaiting settings. | Cancel before a delayed proxy save completes. [Check](../e2e/v5-fixes/network/preview-cookies.spec.js) |
| [L5](AUDIT-5.2.0-beta.1-findings.md#l5) | Assign client-scoped lookup IDs and process cancellation regardless of command order. | Cancel before admission and start another lookup. [Check](../e2e/v5-fixes/network/lookup-context.spec.js) |
| [L6](AUDIT-5.2.0-beta.1-findings.md#l6) | Keep multi-link input out of single-link format inspection. | Submit a batch and inspect lookup calls. [Check](../e2e/v5-fixes/network/preview-cookies.spec.js) |
| [L7](AUDIT-5.2.0-beta.1-findings.md#l7) | Invalidate previews and in-flight results when privacy settings change. | Change browser or proxy and observe a fresh lookup. [Check](../e2e/v5-fixes/network/lookup-context.spec.js) |
| [L8](AUDIT-5.2.0-beta.1-findings.md#l8) | Clear both range fields when the playlist URL changes. | Switch playlists after editing the range. [Check](../e2e/v5-fixes/network/preview-cookies.spec.js) |
| [L9](AUDIT-5.2.0-beta.1-findings.md#l9) | Apply the confirmed settings snapshot on import and refresh dependent controls. | Check summary and preview after importing a proxy. [Check](../e2e/v5-fixes/network/preview-cookies.spec.js) |

## Session ownership, network, startup and shutdown

| Finding | Change | Check and scope |
| --- | --- | --- |
| [E1](AUDIT-5.2.0-beta.1-findings.md#e1) | Settle an accepted cancellation before reporting a terminal outcome. | Cancel between publication and finalization and inspect the terminal result. [Check](../e2e/v5-fixes/submit/cancel.spec.js) |
| [E2](AUDIT-5.2.0-beta.1-findings.md#e2) | Watch helper output and staged file growth. Stop the process tree after 15 minutes of inactivity. | Use a shorter test deadline with a stalled and a growing postprocessor. [Check](../e2e/download-process-targeted.spec.js) |
| [E3](AUDIT-5.2.0-beta.1-findings.md#e3) | Invalidate pending submit work on close and check admission after dialogs. | Close during a folder prompt and cancel an admitted batch. [Check](../e2e/v5-fixes/submit/cancel.spec.js) |
| [E4](AUDIT-5.2.0-beta.1-findings.md#e4) | Fence close and restart behind pending edits and the lifecycle flush. | Hold the settings writer and verify close waits. [Check](../e2e/v5-fixes/ui-polish/settings-view.spec.js) |
| [E5](AUDIT-5.2.0-beta.1-findings.md#e5) | Route native AppKit termination into ROSI’s asynchronous quit flow. | Call native termination in the isolated macOS app. Foreground Dock Quit and logout require installed QA. [Check](../e2e/v5-fixes/submit/cancel.spec.js) |
| [E6](AUDIT-5.2.0-beta.1-findings.md#e6) | Start the reveal timer before slow storage work. Load queue state off the UI thread. | Hold queue and Activity restoration until the window is ready. A real hung mount remains unmeasured. [Check](../e2e/v5-fixes/persistence/persistence-acceptance.spec.js) |
| [E7](AUDIT-5.2.0-beta.1-findings.md#e7) | Restore the active manual session, request ID and progress on reload. | Reload during a transfer and recover Cancel. [Check](../e2e/v5-fixes/submit/cancel.spec.js) |
| [E8](AUDIT-5.2.0-beta.1-findings.md#e8) | Retry transient resolver startup and proxy accept failures. Cache successful initialization only. | Inject one startup and one accept failure and check later connections. [Check](../e2e/v5-fixes/async-proxy/async-proxy.spec.js) |
| [E9](AUDIT-5.2.0-beta.1-findings.md#e9) | Defer old Activity path probes to a requested action and bound shutdown waits for pending writers. | Close with the Activity load held and check the retained queue generation. Physical disconnected storage remains an external check. [Check](../e2e/v5-fixes/persistence/persistence-acceptance.spec.js) |
| [E10](AUDIT-5.2.0-beta.1-findings.md#e10) | Queue Mac menu actions until renderer readiness. Clear on teardown and deliver once. | Simulate a delayed handshake following fallback reveal. [Check](../e2e/v5-fixes/submit/cancel.spec.js) |

## History, notifications and diagnostics

| Finding | Change | Check and scope |
| --- | --- | --- |
| [H1](AUDIT-5.2.0-beta.1-findings.md#h1) | Check confirmed, readable notification settings at completion time. | Change or make settings unavailable during manual and queue runs. [Check](../e2e/v5-fixes/submit/notify.spec.js) |
| [H2](AUDIT-5.2.0-beta.1-findings.md#h2) | Remove query strings before shortening failure notifications. | Inspect the recorded notification with a sensitive query. [Check](../e2e/v5-fixes/submit/notify.spec.js) |
| [H3](AUDIT-5.2.0-beta.1-findings.md#h3) | Discard incomplete diagnostic lines and split URL tokens at buffer boundaries. | Split a URL across a helper line and stderr tail. Check [intact words on either side](../e2e/download-process.spec.js). [Check](../e2e/v5-fixes/submit/notify.spec.js) |
| [H4](AUDIT-5.2.0-beta.1-findings.md#h4) | Back up the exact original at replacement time. Retry on write failure. | Force a backup failure, recover storage and reopen. [Check](../e2e/v5-fixes/persistence/records.spec.js) |
| [H5](AUDIT-5.2.0-beta.1-findings.md#h5) | Keep partial playlist status and saved totals during compaction. Leave unknown failure counts unspecified. | Check partial Activity, published streams and the [compacted record after reopen](../e2e/v5-fixes/persistence/records.spec.js). [Check](../e2e/v5-fixes/downloader/retained-format-stream.spec.js) |
| [H6](AUDIT-5.2.0-beta.1-findings.md#h6) | Reconcile uncertain statistics writes by completion ID. Retry pending increments and flush on shutdown. | Recover after a refused write and check totals after relaunch. Forced termination during an unresolved write can still lose memory-only increments. [Check](../e2e/v5-fixes/persistence/records.spec.js) |
| [H7](AUDIT-5.2.0-beta.1-findings.md#h7) | Retain pending legacy import until recovery or a deliberate v5 edit. | Reopen after an unreadable v4 queue with and without a subsequent v5 edit. [Check](../e2e/v5-fixes/persistence/records.spec.js) |

## Controls, access and feedback

| Finding | Change | Check and scope |
| --- | --- | --- |
| [W1](AUDIT-5.2.0-beta.1-findings.md#w1) | Validate legacy history entries independently so one bad row cannot stop startup. | Reload twice with damaged history and keep controls usable. [Check](../e2e/v5-fixes/ui-polish/interface.spec.js) |
| [W2](AUDIT-5.2.0-beta.1-findings.md#w2) | Protect the queue’s scroll area and action controls at minimum size. | Check reachability of the last action at 900 × 560. [Check](../e2e/v5-fixes/ui-polish/interface.spec.js) |
| [W3](AUDIT-5.2.0-beta.1-findings.md#w3) | Include long message content in modal focus traversal and restore the opener. | Tab from OK into a long error, scroll and close. [Check](../e2e/v5-fixes/ui-polish/interface.spec.js) |
| [W4](AUDIT-5.2.0-beta.1-findings.md#w4) | Differentiate matching redacted queue labels without exposing query contents. | Compare two links that differ only in the query. [Check](../e2e/v5-fixes/ui-polish/interface.spec.js) |
| [W5](AUDIT-5.2.0-beta.1-findings.md#w5) | Reserve progress for independent streams and reset indeterminate states. | Inspect split-stream progress and unknown totals in the interface. [Check](../e2e/v5-fixes/downloader/retained-format-stream.spec.js) |
| [W6](AUDIT-5.2.0-beta.1-findings.md#w6) | Clear a previous clipboard success when a later copy fails. | Allow one copy and then refuse clipboard access. [Check](../e2e/v5-fixes/queue-coordinator/queue-coordinator.spec.js) |
| [W7](AUDIT-5.2.0-beta.1-findings.md#w7) | Deliver a Deno result once even when setup advances before it arrives. | Settle detection on the next step and finish setup. [Check](../e2e/v5-fixes/ui-polish/wave3-renderer.spec.js) |
| [W8](AUDIT-5.2.0-beta.1-findings.md#w8) | Use stream information to avoid promising video acceleration for audio input. | Check an audio stream and cover art. [Check](../e2e/download-process.spec.js) |

## Runtime dependencies and operating systems

| Finding | Change | Check and scope |
| --- | --- | --- |
| [T1](AUDIT-5.2.0-beta.1-findings.md#t1) | Hold a Linux profile lock from before migration through shutdown. | Second-session fixture uses an independent bus against an active stage. Linux-only, not run on this Mac. [Check](../e2e/v5-fixes/submit/dialog.spec.js) A forced exit is followed by a relaunch of the same profile, on a separate bus on Linux. [Check](../e2e/v5-fixes/downloader/forced-exit-recovery.spec.js) |
| [T2](AUDIT-5.2.0-beta.1-findings.md#t2) | Check available Linux encoders and probe VA-API with its render device and frame upload settings. | Check the renderer list and simulated encoder inventory. Linux drivers require hardware QA. [Check](../e2e/download-process.spec.js) |
| [T3](AUDIT-5.2.0-beta.1-findings.md#t3) | Require a writable XDG mount or current portal grant, at `/run/flatpak/doc` or its `$XDG_RUNTIME_DIR/doc` alias. Reprompt or leave the affected queue item pending. | Test granted, revoked and ungranted folders with a mount fixture on Linux and macOS. Live Flatpak grants require Linux. [Check](../e2e/v5-fixes/submit/dialog.spec.js) |
| [T4](AUDIT-5.2.0-beta.1-findings.md#t4) | Interpret paths using host syntax. Prompt for a new local folder after an incompatible import. | Import a Windows drive path on macOS and check the selected destination. [Check](../e2e/v5-fixes/submit/dialog.spec.js) |
| [T5](AUDIT-5.2.0-beta.1-findings.md#t5) | Probe Deno again after a successful package-manager exit. | Simulate absent, old and accepted runtimes without installing software. [Check](../e2e/v5-fixes/deno-installer/deno-installer.spec.js) |
| [T6](AUDIT-5.2.0-beta.1-findings.md#t6) | Choose VideoToolbox on macOS even after importing another vendor. Retain CPU fallback. | Inspect the encoder arguments and fallback in a helper fixture. [Check](../e2e/download-process.spec.js) |
| [T7](AUDIT-5.2.0-beta.1-findings.md#t7) | Offer automated Deno installation only with positive platform support. | Fail the app-info request and inspect the wizard and settings guidance. [Check](../e2e/renderer-dom-checks/appinfo.cjs) |

## Updater and installation

| Finding | Change | Check and scope |
| --- | --- | --- |
| [U1](AUDIT-5.2.0-beta.1-findings.md#u1) | Fence new queue, download and settings work during the final installation flush. Release the fence on failure. | Hold launch, try competing work, refuse the launch and retry. The Windows installer itself is outside the probe. [Check](../e2e/v5-fixes/updater-engine/updater-engine.spec.js) |
| [U2](AUDIT-5.2.0-beta.1-findings.md#u2) | Block checks for an unconfirmed channel and revalidate the latest saved channel after Retry. | Fail a channel write and check one revalidation with no renderer echo. [Check](../e2e/v5-fixes/updater-engine/updater-engine.spec.js) |
| [U3](AUDIT-5.2.0-beta.1-findings.md#u3) | Require a completed, matching AppImage capture before pruning. Preserve unmarked backups. | Exercise matched and incomplete backup fixtures. Actual Linux execution requires a Linux host. [Check](../e2e/v5-fixes/downloader/appimage-sweep.spec.js) |
| [U4](AUDIT-5.2.0-beta.1-findings.md#u4) | Restore the current transfer and its scoped Cancel action after renderer replacement. | Recover downloading and downloaded state and count payload requests. [Check](../e2e/v5-fixes/updater-engine/updater-engine.spec.js) |
| [U5](AUDIT-5.2.0-beta.1-findings.md#u5) | Use target-only URLs for explicit installer keys and retain ordinary stable target resolution. | Observe requests generated with production URL templates. [Check](../e2e/v5-fixes/updater-engine/updater-engine.spec.js) |
| [U6](AUDIT-5.2.0-beta.1-findings.md#u6) | Exchange macOS Contents atomically. Defer unsupported replacements and preserve an uncertain rollback copy. | Check the bundle inode, relaunch and rollback in fixtures. Privileged installation remains an installed QA check. [Check](../scripts/e2e-macos-update-dock.mjs) |

## Long-running sessions and scale

| Finding | Change | Check and scope |
| --- | --- | --- |
| [P1](AUDIT-5.2.0-beta.1-findings.md#p1) | Reuse queue DOM nodes by ID and update changed fields only. | Reorder rows, compare redacted labels and preserve an [open failure message](../e2e/specs/main.spec.js) while adding another row. [Check](../e2e/v5-fixes/ui-polish/interface.spec.js) |
| [P2](AUDIT-5.2.0-beta.1-findings.md#p2) | Coalesce pending preview cache queries while typing. | Count cache requests during a delayed save. [Check](../e2e/v5-fixes/network/preview-cookies.spec.js) |
| [P3](AUDIT-5.2.0-beta.1-findings.md#p3) | Index staged captions once per operation. | Publish 100, 1,000 and 10,000 synthetic media files with a caption for the last entry. [Check](../e2e/download-process-targeted.spec.js) |
| [P4](AUDIT-5.2.0-beta.1-findings.md#p4) | Queue event diagnostics on a bounded worker path outside state owners. | Drop completion, hold the log writer and measure state, cancellation and queue replies before releasing it. [Check](../e2e/v5-fixes/submit/cancel.spec.js) |
| [P5](AUDIT-5.2.0-beta.1-findings.md#p5) | Limit repeated conversion diagnostics while retaining the failure result. | Repeat conversion errors and bound retained diagnostics. [Check](../e2e/download-process-targeted.spec.js) |
| [P6](AUDIT-5.2.0-beta.1-findings.md#p6) | Count published outputs before limiting stored paths and avoid repeated original-path scans. | Verify saved totals with 5,000 and 5,001 inputs. [Check](../e2e/v5-fixes/submit/rows.spec.js) |
| [P7](AUDIT-5.2.0-beta.1-findings.md#p7) | Retire removed queue IDs and carry only aggregate counts across removals. | Remove completed rows within a run and check the final counts. [Check](../e2e/v5-fixes/submit/notify.spec.js) |

## Build tools, packaging and maintenance

| Finding | Change | Check and scope |
| --- | --- | --- |
| [B2](AUDIT-5.2.0-beta.1-findings.md#b2) | Roll back only after the prior directory moved. Preserve both trees when a concurrent writer takes the destination. | Fail each rename and inject a competing directory. [Check](../scripts/ffmpeg-fetch.test.mjs) |
| [B3](AUDIT-5.2.0-beta.1-findings.md#b3) | Disable ad hoc checksum generation. Fetch against trusted checksums and require the authenticated update workflow for a new pin. | Attempt to pin a mixed local tool pair. [Check](../scripts/ffmpeg-fetch.test.mjs) |
| [B4](AUDIT-5.2.0-beta.1-findings.md#b4) | Run dependency resolution in isolation. Compare live bytes before promotion and before Cargo rollback. | An external writer edits or creates each lock during failure. A second fixture races final verification. [Check](../scripts/cargo-safe-update.test.mjs) |
| [B5](AUDIT-5.2.0-beta.1-findings.md#b5) | Bind Store executable receipts to the same source tree and complete version for both architectures. Separate local outputs. | Mix builds across source or beta versions and require refusal before packaging. [Check](../scripts/msstore-pack.test.mjs) |
| [B6](AUDIT-5.2.0-beta.1-findings.md#b6) | Verify the extracted Store app and compare the shipped helpers with the approved upstream bytes. | Simulate both SDK packages and reject a changed helper or app. Actual Store signing requires Windows. [Check](../scripts/msstore-pack.test.mjs) |
| [B7](AUDIT-5.2.0-beta.1-findings.md#b7) | Use the same explicit artifact list for Windows signing and verification. | Place an unrelated executable beside the expected set and then omit a required installer. [Check](../scripts/msstore-pack.test.mjs) |
| [B8](AUDIT-5.2.0-beta.1-findings.md#b8) | Read the yt-dlp source and bundled binary license labels from the shipped notice. | Open the licenses iframe and compare the two labels. [Check](../e2e/specs/main.spec.js) |

## Release and promotion

| Finding | Change | Check and scope |
| --- | --- | --- |
| [R2](AUDIT-5.2.0-beta.1-findings.md#r2) | Sign stable snapshots under immutable names and verify alias equality on the draft. Provide an explicit signed migration for earlier lists. | Rehearse two swaps, a failure and recovery. Reconstruct all 12 original 5.1.0 files against signed digests. Live migration requires the release signer. [Check](../scripts/release-promotion-pr.test.mjs) |
| [R3](AUDIT-5.2.0-beta.1-findings.md#r3) | Document a signed, installed draft rehearsal on isolated machines and a separate public beta upgrade. | Review endpoint templates, key retention, real installer and evidence fields. Installed draft and public upgrade still require signed artifacts. [Check](../docs/RELEASE-STABLE.md) |
| [R4](AUDIT-5.2.0-beta.1-findings.md#r4) | Recheck the latest stable identity and target versions under lock. Allow explicit rollback only from the named beta above the stable floor. | Reject a delayed older beta, mismatched recovery and a version below stable. [Check](../scripts/release-promotion-pr.test.mjs) |
| [R5](AUDIT-5.2.0-beta.1-findings.md#r5) | Check actual direct and transitive npm versions on every proof and resume, including partial platform builds. | Change installed versions with unchanged lockfiles and reject the stale build. [Check](../scripts/security-release-repairs.test.mjs) |
| [R6](AUDIT-5.2.0-beta.1-findings.md#r6) | Reject inconsistent signatures for one payload URL in either manifest order. | Swap conflicting alias order and check failure. [Check](../scripts/round2-release-updater.test.mjs) |
| [R7](AUDIT-5.2.0-beta.1-findings.md#r7) | Stage and read back all changed YAML assets. Keep an ID journal and verify the live set before cleanup. | Fail each platform switch and interrupt recovery. Restore the old four-file set in a disposable service. [Check](../scripts/legacy-v4-feed.test.mjs) |

## Verification and reproducibility

| Finding | Change | Check and scope |
| --- | --- | --- |
| [V1](AUDIT-5.2.0-beta.1-findings.md#v1) | Fail before accessing the normal profile when an E2E launch lacks an isolated path. | Launch without a value, with an empty value, relative path and filesystem root. Check exit status and empty home. [Check](../scripts/e2e/build.js) |
| [V2](AUDIT-5.2.0-beta.1-findings.md#v2) | Compare the initial source, working tree and tool identity around each stage and before recording proof. | Change to another clean checkout during the gate and refuse attribution. [Check](../scripts/test-all.test.js) |
| [V3](AUDIT-5.2.0-beta.1-findings.md#v3) | Retain each repeated run and its evidence separately, then verify hashes and shared input identity. | Replace evidence and change repeated inputs. Check that the original copy survives. [Check](../scripts/test-e2e-core.test.mjs) |
| [V4](AUDIT-5.2.0-beta.1-findings.md#v4) | Provision runnable FFmpeg and ffprobe copies for the debug E2E app when development sidecars are stubs. | Exercise the native conversion fallback and record both sidecar hashes. [Check](../e2e/v5-fixes/media-dispatch/ffmpeg-path-fallback.spec.js) |
| [V5](AUDIT-5.2.0-beta.1-findings.md#v5) | Require actual passed cases for every selected spec and explicit title. | Reject empty selection, missing titles and duplicate execution. Check the native focused report. [Check](../scripts/e2e-runners.test.mjs) |
| [V6](AUDIT-5.2.0-beta.1-findings.md#v6) | Bind binary reuse to source, dependencies, executable and sidecar hashes in the selected target directory. | Set another Cargo target directory. Change an input, require a stale verdict and recheck after restoring it. [Check](../scripts/e2e/build.js) |
| [V7](AUDIT-5.2.0-beta.1-findings.md#v7) | Match the exact request-specific URL in cancellation checks. | Use a unique query per native request and check the selected process. [Check](../e2e/v5-fixes/submit/cancel.spec.js) |
| [V8](AUDIT-5.2.0-beta.1-findings.md#v8) | Start a fresh AppImage report before file discovery and capture early failures. | Simulate a missing input after a successful check and inspect the new failed report. [Check](../scripts/security-release-repairs.test.mjs) |

## IPC and compatibility

| Finding | Change | Check and scope |
| --- | --- | --- |
| [C1](AUDIT-5.2.0-beta.1-findings.md#c1) | Check live profile availability and onboarding state before writing setup defaults. | Recover a completed profile before Skip or Finish. [Check](../e2e/v5-fixes/ui-polish/settings-view.spec.js) |
| [C2](AUDIT-5.2.0-beta.1-findings.md#c2) | Replace duplicate Activity IDs so each row selects the intended request. | Reopen duplicate rows and check their identities and replay. [Check](../e2e/v5-fixes/persistence/records.spec.js) |
| [C3](AUDIT-5.2.0-beta.1-findings.md#c3) | Derive imported Activity profiles from the normalized download request. | Check the displayed profile for contradictory legacy fields. [Check](../e2e/v5-fixes/persistence/records.spec.js) |
| [C4](AUDIT-5.2.0-beta.1-findings.md#c4) | Reconcile manual terminal snapshots when an event listener misses completion. | Drop the completion subscription and check the idle controls. [Check](../e2e/v5-fixes/submit/cancel.spec.js) |
| [C5](AUDIT-5.2.0-beta.1-findings.md#c5) | Require valid outgoing TypeScript shapes while retaining native rejection of malformed envelopes. | Check both reorder fields and null success data, then typecheck consumers. [Check](../e2e/v5-fixes/submit/submit.spec.js) |
