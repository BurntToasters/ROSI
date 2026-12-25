# Architecture

ROSI is a [Tauri 2](https://tauri.app) app: a vanilla TypeScript + HTML + CSS
frontend driving a Rust backend that runs bundled yt-dlp and FFmpeg sidecars.

```
frontend (src/, TS)  ──invoke()──▶  Rust commands (src-tauri/src/)  ──spawn──▶  rosi-yt-dlp / rosi-ffmpeg
        ▲                                   │
        └────────── events ────────────────┘   (progress, job-progress, queue-update, settings-changed, …)
```

## Backend (`src-tauri/src/`)

`main.rs` is glue only (plugins, command registry, run-loop events). Logic is
split into focused modules:

| Module                      | Responsibility                                                                                                                                                                                                                                                                                                           |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `validation.rs`             | Security boundary: URL safety (no private/loopback hosts), path allow-lists, IPC payloads                                                                                                                                                                                                                                |
| `settings/`                 | Settings authority (see below). `mod.rs` holds the state, file reads and writes, commands, and the two barriers; `migrate.rs` reads any JSON leniently; `presets.rs` and `sections.rs` work out edits; `transfer.rs` imports and exports                                                                                 |
| `legacy.rs`                 | First-launch import of ROSI 4 data from `<config dir>/rosi`                                                                                                                                                                                                                                                              |
| `submit.rs`                 | The one path from a click to a download or queued links: `submit_download` and `describe_submission`                                                                                                                                                                                                                     |
| `downloader.rs`             | Single active download session: yt-dlp, optional FFmpeg conversion, cancellation. The session is owned by one thread (`downloader/session_owner.rs`) that runs its tasks in order; callers wait on replies, and the owner never waits on processes or the coordinator                                                    |
| `downloader/`               | `prepare.rs` (checks, staging, guards, spawn), `exit.rs` (yt-dlp exit, recovery, hand-off), `events.rs` (console lines, job progress, taskbar), `commands.rs` (manual start and cancel), `conversion.rs` (FFmpeg runs), `publication.rs` (output installs, captions)                                                     |
| `queue.rs`                  | Persistent queue (`download-queue.json` + backup), its writer, and its sequential runner. The queue state is owned by the coordinator thread, not held in a global lock                                                                                                                                                  |
| `coordinator.rs`            | Single owner of queue state, queue transitions, and session results: one thread applies each change in arrival order, publishes revisioned queue snapshots, and answers reads over reply channels                                                                                                                        |
| `command_builders.rs`       | yt-dlp / FFmpeg argument builders and codec probing                                                                                                                                                                                                                                                                      |
| `progress.rs`               | yt-dlp JSON / FFmpeg `-progress` parsing, phase and queue weighting, throttling                                                                                                                                                                                                                                          |
| `media_info.rs`             | `look_up_formats` (`-F`) and `look_up_video` (metadata previews)                                                                                                                                                                                                                                                         |
| `preview_cache.rs`          | Successful video previews kept in memory                                                                                                                                                                                                                                                                                 |
| `activity.rs`, `stats.rs`   | Persisted download activity and lifetime statistics                                                                                                                                                                                                                                                                      |
| `activity/rows.rs`          | The facts the Activity panel draws, one row per record                                                                                                                                                                                                                                                                   |
| `notifications.rs`          | Operating system notifications: a finished manual download and a drained queue                                                                                                                                                                                                                                           |
| `sidecars.rs`               | Sidecar location and effective FFmpeg resolution                                                                                                                                                                                                                                                                         |
| `process_util.rs`           | Scrubbed environment, process groups, tree termination, bounded output capture                                                                                                                                                                                                                                           |
| `process_watchdog.rs`       | POSIX only: a re-executed ROSI helper that ends registered child process groups (SIGTERM, then SIGKILL) if ROSI dies or exits with leftovers                                                                                                                                                                             |
| `platform.rs`               | App info, beta updater target, native folder dialog, OS handoffs (open URL, reveal)                                                                                                                                                                                                                                      |
| `updater.rs`                | Update engine: one state thread owns channel and target selection (per-arch zstd feeds with a universal fallback, Rosetta to native `aarch64`), check/download/install generations, single-flight download and install, the Flatpak feed-only rule, and the startup check; emits `updater-status` and `updater-progress` |
| `window.rs`                 | Splash, deferred main-window reveal, close flow (confirm, settings flush and barrier), restart                                                                                                                                                                                                                           |
| `app_menu.rs`               | Native macOS menu                                                                                                                                                                                                                                                                                                        |
| `app_state.rs`              | Process-wide handles: app handle, resolved user directories, background event sink                                                                                                                                                                                                                                       |
| `constants.rs`              | Limits and allow-lists shared by validation, settings, and the downloader                                                                                                                                                                                                                                                |
| `deno.rs`                   | Deno runtime detection and optional install for yt-dlp's JavaScript extractors                                                                                                                                                                                                                                           |
| `download_options.rs`       | Shared option precedence, validation, and snapshots for manual and queued downloads, previews of those options, and preset Apply                                                                                                                                                                                         |
| `e2e_adapters.rs`           | E2E builds only: old command names kept for specs, as `e2e_*` commands                                                                                                                                                                                                                                                   |
| `ffmpeg_guard.rs`           | Per-operation FFmpeg/ffprobe launchers that restrict yt-dlp to local inputs                                                                                                                                                                                                                                              |
| `fs_util.rs`                | Atomic, private file writes and bounded reads for persisted JSON state                                                                                                                                                                                                                                                   |
| `gpu.rs`                    | Hardware encoder detection by probing FFmpeg (cached for five minutes)                                                                                                                                                                                                                                                   |
| `ip_policy.rs`              | Shared destination rules for IP literals, used by URL pre-checks and the outbound proxy                                                                                                                                                                                                                                  |
| `ipc.rs`                    | `{ ok, data } \| { ok: false, error }` envelopes shared with the frontend                                                                                                                                                                                                                                                |
| `logging.rs`                | Rolling local diagnostics log (`logs/rosi.log`)                                                                                                                                                                                                                                                                          |
| `network_security.rs`       | Per-operation outbound proxy that pins each destination to a vetted IP, optionally reached through the user's upstream HTTP proxy                                                                                                                                                                                        |
| `network_security_async.rs` | Tokio implementation of the proxy's listener and client tasks (256 active, 128 pending); DNS stays in `network_security.rs`'s resolver pool                                                                                                                                                                              |
| `notices.rs`                | Informational native alerts (title, message, OK). Production builds show them; E2E builds record them, since WebDriver cannot dismiss native dialogs                                                                                                                                                                     |
| `staging.rs`                | Startup sweep of stale ROSI scratch entries in the download folder (no symlink following)                                                                                                                                                                                                                                |
| `types.rs`                  | Shared data model and typed command payloads, serialized as camelCase                                                                                                                                                                                                                                                    |

Most commands return `{ ok, data } | { ok: false, error }` envelopes.
`open_settings` and `get_app_info` return their value directly. ROSI 5.2 replaced
the settings, lookup, download, and queue-add commands, so the renderer contract
is no longer the one from ROSI 4. The list of changes is in
[IMPLEMENTATION-5.2.md](docs/IMPLEMENTATION-5.2.md).

Three 5.1 command changes are typed in the generated IPC types. `cancel_download`
takes an optional `sessionId`, so a stale cancel cannot stop a newer session.
`check_for_updates` takes `{ manual? }`, and a refused check returns a
`CheckRefusal` whose reason is `busy`, `dev-mode`, or `message`. `updater-status`
events carry the check origin (`manual` or `background`). Details are in
[IMPLEMENTATION-5.1.md](docs/IMPLEMENTATION-5.1.md).

Persisted state lives in the Tauri app data directory for `run.rosie.rosi`
(`settings.json`, `download-queue.json`, `download-activity.json`,
`download-stats.json`, `logs/rosi.log`).

When that directory has no `settings.json`, `legacy.rs` looks for ROSI 4's
Electron `userData` folder (`%APPDATA%\rosi`, `~/Library/Application
Support/rosi`, or `$XDG_CONFIG_HOME/rosi`; also the Microsoft Store package
folder on Windows). It copies the queue, stats, and activity files, then
settings last, so an interrupted import retries on the next launch. The
normal loaders validate everything, and the result is recorded in
`legacy-v4-import.json`. ROSI 4's files are never modified.

## Settings authority

`settings.json` is the source of truth. Rust owns the order of edits, the derived
rules (for example what a download profile switches), presets, and privacy
checks. The renderer shows an edit at once and sends it.

- **Client.** `open_settings` runs once per page load and returns a snapshot:
  settings, revision, privacy epoch, and a new client ID. Edits from an older
  client ID are refused.
- **Sequence.** `update_settings({ clientId, seq, change })` applies one change.
  A repeated or older `seq` is refused. The change types are `patch`,
  `setProfile`, `resetSection`, `savePreset`, `deletePreset`, `completeSetup`,
  and `skipSetup`. The reply carries the stored snapshot and the rejected keys.
- **Revision.** It advances with every write and every privacy epoch rise. Rust
  emits `settings-changed` after it releases its lock, so events can arrive out
  of order. The renderer adopts only a newer revision.
- **Privacy epoch.** It covers the cookie and proxy settings (`hookBrowser`,
  `browserChoice`, `upstreamProxy`). It rises when an edit of those is not stored
  as sent (refused value or failed save), or when the stored values change some
  other way (import, another writer, an edit on disk). An accepted edit from the
  current page does not raise it.
- **Ticket.** `{ clientId, seq, privacyEpoch }` names the edits a click depends
  on and the privacy epoch the page saw.

A command that depends on the settings takes a ticket and passes one of two
barriers. Both wait up to 10 seconds for `seq` to be applied, and both refuse a
replaced client.

- `barrier_for_media` (submit, lookups, queue start) also refuses a failed latest
  save, a damaged or unreadable file, a file from a newer ROSI, and a privacy
  epoch that has moved. It returns the settings the work must use.
- `barrier_for_lifecycle` (close, restart, update install) refuses a failed
  latest save, unless a newer ROSI owns the file. It ignores the privacy epoch.

Only blocking pool threads may wait in a barrier, and never while they hold the
save fence. The wait releases the state lock, so the awaited edit can apply. The
lock order is the save fence, the updater channel turn, then the state lock.

## Submitting a download

`submit_download(requestId, source, action, ticket)` takes a click to a running
download or to queued links. The source is the fields on screen or an Activity
record to download again. The action is download or queue.

Rust passes the media barrier, splits pasted links, checks the request, asks for
a folder when **Ask Every Time** is on (and passes the barrier again), resolves
the options, and starts the download. Several links go to the queue. The reply is
`started`, `queued`, `cancelled`, or `refused` with a code and a message.

The renderer creates the request ID before it sends the click.
`cancel_download({ requestId })` therefore works before a session exists: Rust
checks the ID after each wait and again when it installs the session. Job progress
and completion events carry the ID.

`describe_submission(source)` resolves the same fields against the saved settings
for the summary under the output settings. It takes no ticket and changes
nothing.

## Lookups and the preview cache

`look_up_formats` and `look_up_video` take a URL, an optional preset ID, and a
ticket. Rust passes the media barrier, then picks the cookies, proxy, and
playlist mode itself.

`preview_cache.rs` keeps up to 20 successful previews (16 MiB in all) for 10
minutes, keyed by URL, playlist mode, cookie arguments, and proxy. A newer
privacy epoch clears it, and a caller with an older epoch neither reads nor
stores. A lookup that asks for a cached preview only never starts a process.

## Activity, notifications, and app info

Rust turns each activity record into a row of facts (outcome class, title, host,
sizes, counts, known error kind). The renderer writes the sentences.

Rust also sends the finished-download and finished-queue notifications, and
builds the text of a queue item's report (`queue_item_report`). `get_app_info` returns
version, beta flag, channel, platform, Flatpak, and packaged in one reply.

## Frontend (`src/`)

The renderer draws the DOM, dialogs, focus, the dock, the theme, icons, the setup
wizard, keyboard shortcuts, and number and date labels. It keeps a view of the
settings, the preview typing delay, and a cheap http(s) check that enables
buttons. Rust makes the decision when the user submits.

- `commands.ts` is the typed map of the Rust commands the renderer calls, with
  argument and result types from `generated/ipc-types.ts`. It is the only place
  that calls `invoke()`; `src/tests/commands.contract.test.ts` checks its names
  against `src-tauri/build.rs` and the main window capability.
- `api.ts` exports the renderer API object `api` on top of `commands.ts` and
  Tauri events. Callers import it and call `api.method(...)` at call time. The
  vitest DOM tests mock this module. The E2E hook exposes the same object as
  `window.__ROSI_E2E__.api` in E2E builds only.
- `engine/updater-ui.ts` draws update state. It calls the updater commands in
  `commands.ts` and renders the `updater-status` and `updater-progress` events;
  it makes no update decisions. The webview has no updater plugin permissions.
- Vite bundles `src/` (`vite.config.ts`). `main.ts` is the entry point. It
  imports `api.ts` first, then `modules/icons.ts` for its side effect, then
  `rosiEngine.ts`. After the renderer reports startup readiness it calls
  `mark_main_window_ready`, which lets the backend close the splash.
- `rosiEngine.ts` is the renderer controller's startup: it reads app info, opens
  settings, looks up the DOM, and calls the `engine/bind/*` functions in order,
  which bind each feature's controls and the backend events.
- `engine/*` are ES modules split out of the controller by feature:
  `settings-store.ts` (the view of the settings authority: it sends edits one at
  a time in order), `settings-view.ts`,
  `queue-controller.ts`, `manual-download.ts`, `preview-controller.ts`,
  `presets.ts`, `playlist.ts`, `url-actions.ts`, `formats.ts`, `overlays.ts`
  (modals and licenses), `updater-ui.ts`, `wizard.ts`, `deno.ts`, `theme.ts`,
  `progress.ts`, and shared helpers in `core.ts` and `ui-helpers.ts`. Startup
  DOM elements are registered in `refs.ts`; mutable state lives in one exported
  state object per module.
- `generated/ipc-types.ts` holds the IPC shapes (settings, queue items,
  completions, progress events). The `ts_bindings` test in
  `src-tauri/src/types.rs` renders it from the Rust types and fails when it is
  stale; refresh it with `ROSI_UPDATE_IPC_TYPES=1 cargo test ts_bindings`.
- `modules/*` are ES modules with named exports, imported by `engine/*` and
  `rosiEngine.ts`; they are not IIFEs. `ui.ts` holds toasts and shared UI
  helpers, `queue.ts` renders the queue, `activity.ts` renders the activity
  list, `dock.ts` tracks the queue, activity, and console tabs, `clipboard.ts`
  copies text, `format.ts` formats byte counts (`downloads.ts` re-exports it), `updates.ts` formats updater
  progress, `settings.ts` binds external links, and `icons.ts` swaps Lucide icon
  placeholders for SVG markup when it loads (`main.ts` imports it for that side
  effect).
- `e2e-hook.ts` is compiled only into unpackaged E2E builds. Production
  bundles drop it. It adds the `e2e_*` adapter calls to the `api` object.
- `public/` holds files served as-is: theme/splash init scripts, the licenses
  iframe, and generated license data.

## Sidecars and releases

`scripts/prepare-sidecars.js` verifies and stages the sidecars;
`src-tauri/build.rs` re-verifies them and rejects development stubs in release
builds. The release pipeline (`scripts/run-release.js`, `release-session.js`,
`gpg-sign.js`, `ensure-draft-release.cjs`, `verify-release-draft.js`,
`publish-release.cjs`) is shared with Zinnia; see [build-setup.md](build-setup.md).
The local release commands check the source (branch, clean tree, pushed
upstream) strictly, and only warn about hosted CI. Hosted CI runs fast checks on
pushes and pull requests and the native E2E matrix only on manual dispatch
(`.github/workflows/ci.yml`).

The vendored `src-tauri/vendor/tauri-plugin-updater` carries install-safety
patches, documented in `src-tauri/vendor/tauri-plugin-updater/PATCHES.md`.

### Compact macOS updates

Fresh installs use the universal DMG/ZIP. In-app updates on macOS download a
per-arch `ROSI-{aarch64,x86_64}.app.tar.zst` instead of the universal
`ROSI.app.tar.gz` (141.5 MB to about 60 MB):

- `release:mac:continue` also runs `npm run build:mac:updater-arches:prepared`, which builds each arch with `tauri build --target {aarch64,x86_64}-apple-darwin --bundles dmg,app`.
  `scripts/pack-macos-updater-zst.js` then repacks each per-arch `.app.tar.gz` with
  `zstd --long=27` and signs the result (`tauri signer sign --app-version`). The long
  window dedupes `rosi-ffmpeg` against `rosi-ffprobe`. The tar bytes are unchanged, so
  the bundle signature and staple survive.
- `scripts/gpg-sign.js` publishes them under `latest-darwin[-beta]-{arch}-app-zst.json`
  and never collects the per-arch builds' arch-less `.app.tar.gz`.
- Packaged macOS apps ask for that target (`get_compact_updater_target`). If the
  compact feed is missing they fall back to the universal feed, which stays published
  for clients older than 5.1.0. An x86_64 process running under Rosetta 2 requests
  `darwin[-beta]-aarch64-app-zst` so it updates directly to native Apple Silicon execution.
- Staged updates are verified prior to installation: the vendored updater validates that
  the extracted executable and sidecars match the host architecture before live bundle
  replacement or backup retirement.
- `rosi-yt-dlp` is upstream's universal2 binary and already compressed, so about
  36 MB of every update is yt-dlp.

Failure modes: `e2e/updater-zst.failure-modes.md`. Check: `npm run test:e2e:updater-zst`
(report in `e2e/artifacts/updater-zst-report.json`).

### macOS entitlements for sidecars

The host app, FFmpeg and ffprobe use the minimal empty dictionary in
`src-tauri/entitlements.plist`. Only the PyInstaller `rosi-yt-dlp` sidecar
receives `disable-library-validation` and `allow-unsigned-executable-memory`
from `src-tauri/entitlements.sidecar.plist`.

Release builds use Tauri's `--no-sign` mode, then
`scripts/macos-entitlements-finalize.js` signs the four executables and app
bundle inside out with the hardened runtime. It verifies the nested signatures,
notarizes and staples the app, regenerates and signs the updater archive, and
replaces the app in the Tauri DMG. The normal release path then creates the
ZIP, converts/signs/notarizes/staples the final DMGs, and builds the per-arch
zstd updater artifacts. `scripts/zip-macos.js` and
`scripts/pack-macos-updater-zst.js` check the effective entitlement set on
every executable and the app bundle before packaging.

The signing and notarization flow is wired but was not exercised on this
Windows workspace because it has no macOS signing identity or Apple
notarization credentials. Before release, run
`npm run test:e2e:macos-native-packages -- --require-real-builds`,
`node scripts/e2e-updater-zst.mjs --require-real-builds`, and the macOS update
Dock check on both Apple Silicon and Intel hardware. Confirm extracted updater
apps retain the sidecar entitlements and launch after notarized first install.

## Deno end of life (planned risk)

yt-dlp uses Deno as its default JavaScript runtime for YouTube. Deno is
expected to shut down around October 2027 after its acquisition, and yt-dlp
has not chosen a replacement yet; follow
[yt-dlp#17799](https://github.com/yt-dlp/yt-dlp/issues/17799). ROSI's Deno
code is `src-tauri/src/deno.rs` (detection and winget/Homebrew install), the
Deno entries in `process_util::enhanced_path`, the startup check
(`checkDenoInstallation` in `engine/deno.ts`, called from `rosiEngine.ts`), and
the setup wizard step in `engine/wizard.ts`. Keep new runtime work generic until
yt-dlp decides, and replace these pieces when it does.

The Flatpak sandbox cannot use a host Deno, so the Flatpak installs the
node24 SDK extension's Node.js at `/app/lib/rosi/js-runtime/node`.
`build_ytdlp_runtime_args()` in `command_builders.rs` adds
`--js-runtimes node:<path>` only in Flatpak when that file is a runnable
regular file. yt-dlp's other runtimes stay enabled, so this works the same
after Deno changes.

## Testing

- E2E (`npm run test:e2e`): WebdriverIO drives an unpackaged `--features e2e`
  build against a local media server, exercising real yt-dlp downloads, the
  queue, cancellation, and FFmpeg conversion, and writes an evidence report to
  `e2e/artifacts/`.
- Vitest + jsdom cover renderer contracts in `src/tests/`.
- `npm run test:all` is the full quality gate.

## Roadmap

- [ROADMAP-5.1.md](docs/ROADMAP-5.1.md) lists the deferred long-term work, with
  the problem, plan, and acceptance criteria for each item.
- [KEY-COMPROMISE.md](docs/KEY-COMPROMISE.md) inventories the release secrets
  and the response for each one if it leaks.
