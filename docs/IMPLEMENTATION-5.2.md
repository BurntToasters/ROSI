# ROSI 5.2 implementation and evidence ledger

## Current state

- Source baseline: `90ac237` (5.1.0 and the version bump) on branch
  `next-5.2.0`.
- Version: `5.2.0-beta.1`, a beta for testing.
- Full native E2E passed on macOS arm64 on 2026-12-24, on commit `96177df` plus
  uncommitted edits to `src/engine/settings-store.ts`, `settings-view.spec.js`,
  `settings-view.failure-modes.md` and this file: 135 expected scenarios, 134
  passed, 1 skipped (`xdg-download-dir`, Linux only). Report SHA-256
  `f09565891b4f0ed96d235d51383db6197ba3aeb5e17780d1f4d707f0b681795c`. The static
  checks, frontend tests, script tests, and Rust tests passed on the same source.
  This gate bullet was written after the run.
- Native E2E covered all 135 scenarios on Linux arm64 on 2026-12-24, on commit
  `74339e0` in an Ubuntu 24.04 container. The gate ran as five parallel group
  runs, so there is no single full-gate report. No app defect was found. Three
  groups passed. The other two failed on:
  - two test races in `main.spec.js`, in the close and preset tests. Both are
    fixed, and the fixed spec passed 3 of 3 on Linux and once on macOS.
  - `ffmpeg-path-fallback.spec.js` and the downloader area, because a build
    without the FFmpeg distribution holds placeholder files. Both passed with
    Ubuntu's FFmpeg in place of the placeholders.
- Native E2E passed on Windows in a VM, as the maintainer reported on 2026-12-24.
  The commit, scenario counts and report hash are not recorded here.
- A review of the whole 5.2 diff (`90ac237..96177df`) found two defects in
  `settings-store.ts`, both fixed in the source of that gate. A refused preset
  save hid an earlier failed save, which left downloads and window close refused.
  Turning Convert off and on quickly skipped the reset that keeps originals.
- `npm run test:e2e:core -- --repeat 3` passed 3 of 3 with no flaky scenario, on
  the tree before `a939e54`.
- `cargo xwin clippy` for `x86_64-pc-windows-msvc` passed with and without the
  `e2e` feature, with placeholder FFmpeg files. It checks that the Windows code
  compiles and lints. It runs nothing.

The macOS report marks the worktree as dirty because of those edits. A release still
needs its own gate on the commit it ships.

## Scope

5.2.0-beta.1 moves the decisions that are not about the screen from TypeScript
to Rust. The renderer draws and asks. Rust decides. The design of each area is in
[ARCHITECTURE.md](../ARCHITECTURE.md).

## What moved

| Decision                                                         | Old place                                                     | New owner                                     |
| ---------------------------------------------------------------- | ------------------------------------------------------------- | --------------------------------------------- |
| Order of settings edits and revisions                            | `engine/settings-store.ts`                                    | `settings/mod.rs`                             |
| Cookie and proxy confirmation before media work                  | `engine/settings-store.ts` and each caller                    | the barriers in `settings/mod.rs`             |
| Profile switching and other derived settings                     | `engine/settings-view.ts`, `engine/bind/settings-controls.ts` | `settings/sections.rs`                        |
| Preset save and delete, section reset, setup finish              | `engine/presets.ts`, `engine/bind/*`, `engine/wizard.ts`      | `settings/presets.rs`, `settings/sections.rs` |
| Building a download, splitting pasted links, the folder question | `engine/bind/download.ts`, `engine/manual-download.ts`        | `submit.rs`                                   |
| Download again and queue add                                     | `engine/url-actions.ts`, `engine/queue-controller.ts`         | `submit.rs`                                   |
| Cancel before a session exists                                   | `engine/manual-download.ts`                                   | request IDs, `downloader/session_owner.rs`    |
| Cookie choice and playlist mode of a lookup                      | `engine/formats.ts`, `engine/preview-controller.ts`           | `media_info.rs`                               |
| Preview cache                                                    | `engine/preview-controller.ts`                                | `preview_cache.rs`                            |
| Activity outcome class and known errors                          | `modules/activity.ts`                                         | `activity/rows.rs`                            |
| Finished download and finished queue notices                     | `engine/manual-download.ts`, `engine/queue-controller.ts`     | `notifications.rs`                            |
| Queue item report text                                           | `engine/queue-controller.ts`                                  | `queue.rs`                                    |
| Startup update check                                             | `engine/settings-store.ts`, `rosiEngine.ts`                   | `updater.rs`                                  |

Changes inside Rust:

- A blocking caller that waits for a DNS answer is woken by the answer. It no
  longer checks every 25 ms.
- Download requests, presets, settings patches, and yt-dlp metadata are typed
  structs. Persisted files are still read leniently.
- `downloader.rs` gave `prepare.rs`, `exit.rs`, `events.rs`, and `commands.rs`
  their own files under `downloader/`, and `settings.rs` became `settings/`.

## Commands

### Added

`open_settings`, `update_settings`, `look_up_formats`, `look_up_video`,
`submit_download`, `describe_submission`, `queue_item_report`, and
`get_app_info`. A new `settings-changed` event carries the settings snapshot.

E2E builds also add `e2e_notifications`, `e2e_record_activity`,
`e2e_startup_check`, and the adapters below.

### Changed

- `cancel_download` also takes `requestId`.
- `start_queue`, `install_update`, `restart_app`, and `notify_settings_flushed`
  take an optional settings `ticket`.
- Job progress and completion payloads carry `requestId`.
- The activity reply and event carry `rows`. Complete records (`entries`) are
  sent in E2E builds only.

### Removed

`get_settings`, `save_settings`, `get_formats`, `get_video_info`,
`download_video`, `resolve_download_options`, `add_to_queue`,
`show_notification`, `detect_gpu`, `is_packaged`, `is_flatpak`, and
`get_app_platform`. The main window no longer has `core:app:allow-version`.

### E2E adapters

`src-tauri/src/e2e_adapters.rs` is built only with the `e2e` feature. It keeps
six old commands for specs that drive option combinations the screen cannot
express: `e2e_get_settings`, `e2e_save_settings`, `e2e_download_video`,
`e2e_add_to_queue`, `e2e_resolve_download_options`, and `e2e_detect_gpu`.
`src/e2e-hook.ts` puts them on the `api` object. Removing the leftover adapters
is planned for beta.3.

## What stays TypeScript, and why

- DOM drawing, dialogs, focus, the dock, the theme, icons, wizard screens,
  keyboard shortcuts, and number and date labels. They are the screen.
- A thin view of the settings. A control has to react before the save returns, so
  the view shows the edit at once, sends edits in order, and applies the replies.
- The preview typing delay and a cheap http(s) check that enables buttons. Asking
  Rust on each keystroke would add delay. Rust decides on submit.
- `redactUrlsInText` where text reaches the console. It is a second safety layer.
- The Deno prompts. Deno is expected to end around October 2027, so there is no
  new Deno work.

## Rules that must hold

- The coordinator and session owner threads never wait for a process, disk work,
  or a settings barrier.
- A barrier waits on a blocking pool thread only, and never while its caller
  holds the save fence. The lock order is the save fence, the updater channel
  turn, then the settings state lock.
- Media work uses the settings the media barrier returned. A submission passes it
  again after the folder question.
- Privacy epoch, as in
  [settings-authority.failure-modes.md](../e2e/v5-fixes/persistence/settings-authority.failure-modes.md):
  a refused or failed cookie or proxy edit raises it. So does a change from
  anywhere else (another command, an import, an edit on disk, the repair of a
  damaged file). An accepted edit by the current page does not, and neither does
  a failed edit without those keys. Lifecycle barriers ignore it.
- Session IDs, request IDs, queue revisions, and settings revisions keep stale
  events and replies from replacing newer work.
- The preview cache key holds the proxy, so it is never logged.

## Numbers

| Measure                                             | Before (`90ac237`)        | After                                |
| --------------------------------------------------- | ------------------------- | ------------------------------------ |
| Main JavaScript of a production build, `vite build` | 199.39 kB (54.17 kB gzip) | 182.38 kB (50.32 kB gzip)            |
| Main CSS of the same build                          | 78.24 kB                  | 78.24 kB                             |
| Wait for a DNS answer in a URL pre-check, median    | 26.3 ms                   | 9 microseconds after it was answered |

The "After" build sizes were taken when the removed commands left the renderer.
The DNS figures come from a probe run once during implementation on macOS arm64.
The gain is up to 25 ms per blocking pre-check. It does not lower idle CPU and
does not make transfers faster.

## Checked by hand on macOS

On 2026-12-24 a throwaway spec clicked Copy Details in the E2E build and read the
real macOS clipboard back with `pbpaste`. With the queue report delayed by 0,
1.5, and 8 seconds, the clipboard held the exact report each time. In the same
page, a plain `writeText` started 1.5 or 8 seconds after its script ran was
refused with `NotAllowedError`. That is why `copyText` starts its write inside
the click.

## Not proven yet

- Native E2E on Linux x64, with the FFmpeg that ROSI ships on Linux, and in the
  AppImage and Flatpak packages.
- A real clipboard write by Copy Details on Windows and Linux, because specs
  replace the clipboard.
- Why one Start Queue click in `renderer-actions-audit.spec.js` started nothing on
  2026-12-24. The old click worked in 129 of 129 later tries, 36 of them with the
  exact failed sequence. The run kept nothing that shows the reason.
  `startQueueFromButton` now reports the button state, status text, toast, and
  queue rows if it happens again.
- Hosted CI. Pushes and pull requests start a run only for `main` and `beta`. A
  manual `workflow_dispatch` run works on any branch, and it is the only run that
  includes the native E2E matrix. No such run has been made for 5.2.

## Generated schemas

The platform files in `src-tauri/gen/schemas/` are identical, as they were at
`90ac237`. The Linux and Windows copies come from a macOS build without the `e2e`
feature. A direct Cargo command with `--features e2e` writes `wdio` entries into
these tracked files, and a later clean build does not always repair
`desktop-schema.json`, because Tauri writes it only when the file for the current
platform changes. Run a build without the feature, then compare the four files.
`npm run test:e2e` restores them by itself.
