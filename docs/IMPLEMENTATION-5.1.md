# ROSI 5.1 implementation and evidence ledger

## Current state

- Source baseline: `5ef194a` on branch `next-5.1.0`, plus the stable audit fixes
  described below.
- Version metadata: `5.1.0` (package, lockfile, Cargo, Tauri config, AppStream
  release entry). Beta.7 and beta.8 were scrapped. Beta.6 is the last published
  beta.
- Scope: `5.1.0` is a lean stabilization release. The items it defers are in
  [Deferred beyond 5.1.0](#deferred-beyond-510). The roadmap status for each
  item is in [ROADMAP-5.1.md](ROADMAP-5.1.md).

Evidence is tied to the commit that produced it. Anything recorded at an older
commit says so, and it is not evidence for the 5.1.0 candidate. The historical
macOS arm64 full gate at `9e60f970d2a62d636a019d7b15975c9814364dde` passed 120
expected scenarios; it is retained as history. The full-gate result for the
candidate belongs in the promotion pull request, because recording it here would
change the commit it proves.

### Stable audit and soak waiver (2026-12-22)

The maintainer waived the soak gate in [RELEASE-STABLE.md](RELEASE-STABLE.md) for
5.1.0 on 2026-12-22 and promotes `next-5.1.0` to `main` in one pull request. The
reason is that 5.1.0 had been in beta since 2026-11-08.

Runtime changes since beta.6, none of which a published beta has carried:

- The macOS relaunch helper waits for the old process to exit before it reopens
  ROSI, and it retries when macOS refuses to open the app.
- Cargo dependency updates, and `vite` 8.3.8 for the frontend build.
- Hiding the preview card keeps the selected playlist scope.
- Changing cookies or the proxy during a format lookup resets the format lists.
- Selected labels are readable in Windows contrast themes.
- Two download error messages no longer start with garbled characters.

The audit read the download pipeline, state and lifecycle code, updater and
release tooling, renderer, and release metadata at `5ef194a`. It found no data
loss, crash, or security blocker in the app. The network policy code was not
reviewed again, because it has not changed since beta.3.

Not proven when the candidate was frozen:

- Native E2E on Windows and Linux. Hosted CI compiles, lints, and runs the Rust
  tests there.
- The visible Dock result of the relaunch helper in a signed build.
- A real Windows contrast theme. The label fix was checked in Chromium with
  forced colors emulated.
- The five-run stability gate.

Minor issues deferred to 5.1.1: statistics stop updating after their file is
damaged until Reset Stats is used, a "Download failed" card can stay visible
after it is out of date, a preset's playlist scope can differ from the visible
choice, and closing ROSI can wait on a network folder that no longer responds.

### Beta.4 verification

The candidate includes fixes beyond `0f7f9c9`. The downloader suite checks
that a partially successful playlist preserves completed streams both with and
without conversion. The persistence suite covers unreadable queue and settings
files. The network, UI, and renderer suites cover cookie and proxy changes,
delayed link extraction, and overlapping update actions.

`workspace:bootstrap` refreshes all five pinned yt-dlp binaries before checking
them. Full E2E evidence now records installed versions by lockfile path,
including nested dependencies, at the start and end of the run. Reports with
only direct dependency versions cannot prove this candidate.

Run `npm run test:all -- --require-clean-proof` on the clean candidate. A
working-tree run can verify behavior, but cannot supply release proof.
`release:prepare` skips native E2E. Record platform runs and packaged-artifact
checks separately as described in [RELEASE-STABLE.md](RELEASE-STABLE.md).

## Accepted delivery

The following six milestones are accepted for ROSI 5.1. Acceptance is scope,
not a completion claim. Each row states what the source shows and what proof is
still missing.

| #   | Milestone                                                                 | Evidence status                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| --- | ------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 1   | Baseline evidence and E2E organization                                    | The E2E manifest (`e2e/suites.json`) and the feature-group selector are implemented. A current inventory capture is retained on Windows x64. It records discovered scenarios separately from execution. The initial full baseline report was overwritten while the shared artifact tree was changing; that report is unavailable and has not been reconstructed. Runtime measurements are not recorded (see [Runtime benchmark gate](#runtime-benchmark-gate-retired)). A macOS arm64 full-suite E2E report at `9e60f970d2a62d636a019d7b15975c9814364dde` passed 120 expected scenarios (see the proof matrix).                                                                                              |
| 2   | Native macOS distribution and artifact verification                       | Native packages are named `ROSI-MacOS-{arm64,x64,universal}.{dmg,zip}`. `release:mac:continue` builds them, converts the DMGs to ULMO, builds the per-architecture updater archives (`ROSI-{aarch64,x86_64}.app.tar.zst`), and runs `test:e2e:macos-native-packages` and `e2e-updater-zst.mjs` with `--require-real-builds`. None of that has run at HEAD. On macOS arm64, `npm run test:e2e:updater-zst` (without `--require-real-builds`) passed 12/12 on 2026-11-07 using derived per-architecture archives; the commit for that run is not recorded here. The signed `--require-real-builds` run, signing, notarization, and the package size comparison have not run, so the size saving is unmeasured. |
| 3   | Typed formats, shared option resolution, structured lifecycle consumption | Typed formats, shared option resolution, and preset preview are implemented: format lists are built from structured backend data, and preset Apply resolves through the backend (`resolve_preset_options` in `download_options.rs`). The `DownloadStarted` and job-progress payloads carry `expectMerge` and `expectConvert`, so the renderer no longer infers phases from global settings. The macOS arm64 full gate passed at `9e60f970d2a62d636a019d7b15975c9814364dde`. Lifecycle acceptance, integration, and cross-platform proof remain outstanding.                                                                                                                                                  |
| 4   | Queue/session coordinator migration                                       | Implemented: `coordinator.rs` owns queue state and transitions (one command thread, reply channels, revisioned `queue-update`), and `downloader/session_owner.rs` owns session state. The former `QUEUE`, `ACTIVE`, `STARTUP`, and `EVENT_PUBLISH` globals are removed. Outside tests, `queue.rs` and `downloader.rs` have no global `Mutex` or `Condvar`; the remaining `Mutex` values are per-call buffers. The macOS arm64 full gate that passed at `9e60f970d2a62d636a019d7b15975c9814364dde` predates HEAD; full-gate proof at HEAD is outstanding on every platform. See [ROADMAP-5.1.md](ROADMAP-5.1.md) (B7).                                                                                        |
| 5   | Async proxy migration                                                     | Implemented with residue: the Tokio relay in `network_security_async.rs` serves 256 active and 128 pending clients. The relay wakes on a cancellation watch channel and DNS replies arrive over oneshot channels, so it has no polling sleeps. Residue: the DNS pool (`network_security.rs`, `DnsResolverPool`) still uses blocking worker threads with a condvar, and its blocking caller, `resolve_system_dns_with_cancel`, checks the reply every 25 ms (`DNS_RESOLUTION_POLL_INTERVAL`). The DNS rewrite is deferred to 5.1.x. The relay's own DNS lookups await the reply instead. Required-platform full-gate proof is still outstanding.                                                              |
| 6   | Full-app polish and integrated release candidate                          | Accepted; the integrated candidate and full required-platform E2E proof remain outstanding. The macOS arm64 full gate passed at `9e60f970d2a62d636a019d7b15975c9814364dde`. No other platform has a build or app E2E run at HEAD.                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |

Milestone 6 keeps ROSI's visual identity and layout while improving downloads,
queue management, settings, onboarding, and accessibility. It does not add the
major features listed under [Deferred beyond 5.1.0](#deferred-beyond-510).

## Required support and proof matrix

ROSI 5.1 must retain the current supported platforms: macOS 15 and newer, Linux
x64, and Windows x64 and arm64. A Windows x64 inventory capture does not prove
the app or release artifacts. Windows x64 E2E results on the uncommitted tree
are in the 5.1 audit section below.

Window mode: local macOS and Windows E2E runs use background mode by default
(`ROSI_E2E_BACKGROUND=1`, set by `scripts/test-e2e.js`). CI and Linux run in the
foreground, and `ROSI_E2E_FOREGROUND=1` opts a local run out of background mode.
The E2E report does not record the window mode, so a release record must state
the mode that produced the evidence. The macOS run below was background.

| Platform      | Evidence from this foundation                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| ------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| macOS 15+     | Apple silicon (arm64), macOS 27.2. Full gate `npm run test:all -- --require-clean-proof` passed at commit `9e60f970d2a62d636a019d7b15975c9814364dde`, completed 2026-11-08T00:01:02Z. Every check passed. The full-suite E2E report passed with 120 expected scenarios and 26 screenshots, and a release quality-gate proof was recorded. Window mode was background (`ROSI_E2E_BACKGROUND=1`). Report: `e2e/artifacts/e2e-report-darwin-arm64.json`, SHA-256 prefix `687e91abd3249ec8`. `npm run test:e2e:updater-zst` passed 12/12 on 2026-11-07 using derived per-architecture archives, without `--require-real-builds`. Not run: the `--require-real-builds` updater run with signed per-architecture builds, signing, notarization, and native package size comparison. No macOS x64 result is recorded. |
| Linux x64     | No build or app E2E performed at HEAD. Linux children get `PR_SET_PDEATHSIG` in code, which no Linux run has exercised. AppImage zstd size and the Flatpak build and run are unmeasured.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| Windows x64   | Benchmark inventory captured on this host. E2E on the uncommitted tree based on `8e63cd8`: core three runs passed 3 of 3, and `test:all` passed with 120 E2E scenarios passed and 4 allowed platform skips. Not a clean release proof. See the 5.1 audit section. No release artifact verification performed.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| Windows arm64 | No build or app E2E performed.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |

Public macOS downloads use the same names in the README, the CHANGELOG download
table, and `scripts/verify-release-draft.js`. Release verification requires all
of them on the draft.

Hosted CI (`.github/workflows/ci.yml`) runs the fast checks on push and pull
request. The native E2E matrix (`native-e2e`) runs only from a manual
`workflow_dispatch` and is not used: hosted runners have no access to the
FFmpeg download server, and the matrix costs too many hosted minutes. Hosted CI
is not proof of a native app run. Full-gate proof comes from local
`npm run test:e2e` runs on Windows x64 and macOS.

Existing archived reports are recorded as references only. This work does not
claim that historical baseline runs passed or that their results correspond to
the saved clean snapshot.

## Runtime benchmark gate (retired)

The five-metric runtime benchmark gate is retired for 5.1.0. The gate covered
startup time, idle CPU, peak memory, queue latency, and proxy throughput.

Why it was retired: no runtime value for any of the five metrics was ever
measured. The retained inventory has none, and the initial runtime baseline
cannot be rebuilt from the saved source snapshot. A regression gate needs a
baseline to compare against, so without one it could not show a regression and
was not usable as an acceptance criterion. It also was not wired into
`test:all` or the release scripts.

What replaces it:

- The 5.1 artifact acceptance is that the native macOS packages get smaller.
  That comparison has not been measured, so no saving is claimed.
- No runtime-regression claim is made for 5.1.0.
- `scripts/benchmark-51.mjs` remains in the repository. It can record runtime
  values with `--runtime-metrics <file>`, but its output is not a gate and does
  not change any release result.

The earlier wording and the historical baseline notes are kept below, under
[Historical record: benchmark gate](#historical-record-benchmark-gate), so this
change does not erase the earlier decision.

## Deferred beyond 5.1.0

The following are outside 5.1.0 and move to 5.1.x or 5.2. Items marked "5.2"
are not planned for 5.1.x.

- Rebuilding `BurntToasters/ffmpeg-static-builds` as a trimmed and/or
  shared-library FFmpeg (5.1.x / 5.2). See [FFMPEG-SIZE-5.1.md](FFMPEG-SIZE-5.1.md).
- Larger TS-to-Rust migrations: `get_app_info()`, preset CRUD,
  `reset_settings_section()`, OS notifications in Rust, `SaveSettingsOutcome`,
  the activity partial DTO, and the playlist URL heuristic (5.1.x / 5.2).
- The `DnsResolverPool` rewrite, which removes the 25 ms blocking-poll residue
  in `network_security.rs` (5.1.x).
- macOS `entitlements.sidecar.plist` pipeline redesign, the vendored macOS
  privileged root-install redesign (`S-M8`), and Linux `PR_SET_PDEATHSIG`
  as a Linux-verified feature (5.1.x). The code in `process_util.rs` already
  requests `PR_SET_PDEATHSIG`; no Linux run has proved it.
- The `.url-input-container` flex-well rewrite, dead CSS and HTML class sweeps,
  the TS circular-import and `initializeRenderer` factory refactor, renaming the
  12 `ui-polish` `*audit*` files, and trimming `scripts/test-e2e.js` under 800
  lines (5.1.x).
- An independent yt-dlp update channel, updater key rotation, the macOS
  entitlement redesign, new Flatpak hosting, Linux arm64 support, and major
  product features (beyond 5.1).

Existing Flatpak packaging and the current supported platforms remain in the
required release-verification scope.

## Named Windows gaps

- **Windows Job Object leader exit (not proven).** The record
  `windows-job-object-leader-exit` in `e2e/native-downloads.spec.js` is
  skipped on every platform and reports `invariantPassed: null`. The suite does
  not force a real app helper leader to exit while a descendant keeps an
  inherited pipe open. The native gate requires the record to stay skipped with
  a reason. The Job Object kill-on-close in `src-tauri/src/process_util.rs` is
  therefore unproven for helper-leader exit ordering. Out of reach for 5.1.
- **Process-repair probes skip on Windows.** `download-process-repairs` and
  `audit3-native-targeted` skip on `win32` because their wrapper helpers are
  POSIX and Python shims. Signal and oversized-output handling is not exercised
  on Windows. See `e2e/README.md`.
- **Termination probes run on macOS only.** `audit-v5-beta2` skips on Linux and
  Windows.

## IPC changes in this revision

These are the bug-driven command and payload changes for 5.1.0. The generated
types in `src/generated/ipc-types.ts` were regenerated from Rust.

- `cancel_download` takes an optional `sessionId`, so a stale cancel cannot stop
  a newer session.
- `check_for_updates` takes `{ manual? }`. A refused check returns a typed
  `CheckRefusal` with reason `busy`, `dev-mode`, or `message`.
- `updater-status` events carry the check origin (`manual` or `background`).
- `DownloadStarted` and the job-progress payload carry `expectMerge` and
  `expectConvert`.

## 5.1 audit: fixed findings and Windows x64 proof

Finding IDs refer to the 5.1 audit notes, which are not in the repository. The
fixes were uncommitted on top of `8e63cd8` when the runs below were made. The
commits after `8e63cd8` include this work, but the exact tree of those runs is
not recorded. Waves 1 to 3 are verified by the Windows x64 runs below. Each fix
has its own failure-mode file and E2E spec.

Audit IDs are not unique across the notes. `C6` names both the UI modal-height
item (`e2e/v5-fixes/ui-polish/contrast-layout.failure-modes.md`) and the AppImage
update backup sweep (`e2e/v5-fixes/lifecycle-cleanup.failure-modes.md`). Read an
ID together with its failure-mode file.

- **Backend:** A1 (legacy v4 import never overwrites ROSI 5 data), A2 (manual
  cancel, queue cancel, and clear act only on their own owner), A3 (a cancelled
  update transfer refuses Check and Download while it stops), A4 (a failed
  directory sync after install is a warning), A5 (option resolution commands are
  async), A6 (long Windows paths use verbatim paths), A7 (preview and format
  listing use the request's cookie choice; presets and request overrides carry
  no cookie fields yet, so the renderer wiring is review-only), A10 (cancelled
  export and import dialogs return `ok` without an error).
- **Renderer, downloads and queue:** B1 (Enter starts a download only from the
  idle Download state), B2 and T2 (the queue run hides the progress bar; the
  cancel scenario waits for the yt-dlp process), B3 (Download and Activity replay
  are gated during a queue run), B4 (Escape ignores busy prompts), B5 (updater
  modal actions catch errors), B6 (Windows browser choice defaults to Firefox;
  channel changes reach the backend on reset and import), B7 (import marks the
  settings saved), B8 (an invalid playlist range warns only on Download and Add
  to queue), B9 (the result button handles a failed open), B10 (dead settings
  parameter and field removed), B11 (error toasts stay 8 s), B12 (Flatpak cookie
  toggle), B13 (failure details stay open across queue renders), C3 (Start is
  disabled while the queue runs), C4 (one notification after a drained queue and
  one after a manual failure).
- **UI and wording:** C1 (one name for Cancel queue), C2 (one message for an
  invalid URL), C5 (proxy field moved to Application), C6 (modal height limit),
  C7 (licenses frame in the focus trap), C8 (settings search clears
  `aria-hidden`), C9 (profile hint and newer-version wording), C10 (status text
  tokens meet contrast in all themes), C11 (plain wording), C12 (ARIA fixes),
  C13 (queue textarea and toast placement), C14 (`--url-actions-width` defined),
  C15 (wording, icon helper, and version fallback).
- **Tests and harness:** T5 (E2E seams for export, import, and Remove finished),
  F1 (updater arch from `process.arch` in the state spec), F2 (root of B6),
  F3 (WebDriver port wait between specs), F4 (clipboard fallback when the window
  is unfocused).
- **Security cancel:** a yt-dlp kill could be starved by the waiter's lock on
  Windows, so cancel left yt-dlp running. Fixed in `process_util.rs` (failure-mode
  row C12 in `e2e/v5-fixes/downloader/failure-modes.md`; that row ID is not the
  audit finding C12).
- **Package 10 (this change):** T3 (win32 skip reasons recorded), T6 (skipped
  native records report `invariantPassed: null`), T7 (WebDriver-unprovable checks
  recorded as not proven, exact window size where the window resizes), T12
  (persistence row corrected), T13 (doc drift).

### Status of the lifecycle and backend items at e0e2a0f

Checked against source in this revision (not against the earlier notes):

- **A8:** The POSIX watchdog is in source (`process_watchdog.rs`, started from
  `main.rs`). The session-owner comment about `catch_unwind` is corrected in
  `downloader/session_owner.rs`. The Linux `PR_SET_PDEATHSIG` spawner is also in
  source (`process_util.rs`, the `rosi-spawner` thread). No Linux run has
  exercised it. The plan defers PDEATHSIG to 5.1.x, and
  `e2e/v5-fixes/lifecycle-cleanup.failure-modes.md` still records it as
  deferred, so the Linux path is unproven and its status needs a decision.
- **A11:** `activity::flush_pending` runs in the close and forced-close paths in
  `window.rs`. The format
  listing and video info check `stdout_truncated` and report an error instead of
  parsing a cut buffer. The format cap is 10 MB. `sanitize_filename` trims before
  the reserved-name test.
- **A12:** The misplaced comment above `parse_status_code` is gone.
- **C6 (AppImage backup sweep):** `staging::sweep_appimage_update_backups` runs on
  a spawned thread on Linux when `APPIMAGE` is set (`main.rs`). It is not
  automated in E2E.
- **C16 and T8:** Not checked in this revision. Their rows are in
  `src/tests/dead-code.failure-modes.md`.
- **Still needs a Mac run:** A13, and the macOS paths of A4 and A8.

Windows x64 proof before the audit commit (uncommitted tree on `8e63cd8`, not
reproducible at HEAD `e0e2a0f`):

- `npm run test:e2e:core -- --repeat 3` after wave 3: 3 of 3 passed, no flaky
  runs.
- `npm run test:all` after wave 3: all checks passed. E2E: 120 passed, 4
  allowed platform skips. SHA-256
  `8bf5ae682b4af58cc64e43f0de0888d055fc377575dcb02b15dec679e9712440`.
- `npm run test:all` after wave 4: every non-E2E check passed; E2E 119 passed,
  4 allowed skips, 1 failed (`round2-native`: its Deno assertion still required
  `true` from a probe that T6 now reports as skipped with `null` on Windows).
  The assertion was fixed; `npm run test:e2e -- --group downloads` then passed.
- The release proof for the audit commit comes from
  `npm run test:all -- --require-clean-proof` on the committed tree.
- Not run at this tree: macOS arm64, Linux x64, Windows arm64.

## Historical record: benchmark gate

The text below is the earlier ledger wording for the retired benchmark gate. It
is kept unchanged for the record. Its acceptance rule is no longer in force; see
[Runtime benchmark gate (retired)](#runtime-benchmark-gate-retired).

> Performance and artifact acceptance (retired): there is no numeric performance
> target. Before and after evidence must show smaller native macOS package
> artifacts. Startup, CPU and memory use, queue latency, proxy throughput, and
> other agreed runtime measures must show no regression. The retained current
> capture has no runtime values and no native package measurements, so this
> acceptance is still open. An absent package inventory is not a zero-byte
> package or evidence of a saving.

> Each comparison must identify its source revision, platform, architecture,
> tool versions, measurement method, and report hash. Do not compare
> measurements from different hosts as if they were like-for-like.

### Baseline artifact (historical)

The current-only inventory `e2e/artifacts/benchmark-51-current-final-win32-x64.json`,
with its adjacent `.sha256` file, is not retained. `e2e/artifacts/` is gitignored,
and neither file exists in this checkout. The file was meant to record the source
revision and dirty-file hashes, the saved clean-snapshot identity, host and tool
versions, evidence artifact and sidecar sizes, the static and dynamic suite
inventory, and references to existing reports. Native release packages are
`not-measured` when no packages are present; frontend `dist/` is recorded
separately. The benchmark would also note that no scenarios were executed by that
command.

The older schema 1 file named `benchmark-51-baseline-win32-x64.json` is a
current-only capture made after the initial report was overwritten. It is not
the retained baseline and is not a valid comparison input for the current
schema.

The retained inventory file records 103 static scenarios and 8 dynamic
`v5-fixes` areas at its capture. The tree on 2026-11-14 has 111 static scenarios
in `e2e/suites.json` and 13 dynamic `v5-fixes` areas, counted by the same rule
the gate uses. These are discovered counts, not passed scenario counts. The first
full baseline report produced during this work was overwritten while the shared
E2E artifact tree was changing. It is unavailable as a verifiable report; no
historical count or report content is reconstructed. The saved clean snapshot
still identifies `010d9faf5fd0ff1284b5a26be20f8c05c14fc690` and contains 522
tracked-file hashes with empty staged and unstaged patches. It does not contain
runtime observations.

Runtime data for startup, idle CPU, peak memory, queue latency, and proxy
throughput is **missing, not measured**. The initial runtime baseline cannot be
reconstructed from the saved source snapshot.

To provide real measurements later, pass a versioned runtime metrics JSON file
to `scripts/benchmark-51.mjs --runtime-metrics <file>`. The tool records the
input hash, method, host, units, and sample counts, and compares a metric only
when both reports contain compatible measured values. Missing inputs remain
explicit; the tool does not derive runtime values from artifact sizes or old
report references.
