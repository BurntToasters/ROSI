# Build prerequisites for ROSI

## Windows

- Windows 10/11 x64 or ARM64
- PowerShell 7.x
- Visual Studio 2022 or 2026 Build Tools with the C++ workload (x64 and ARM64)
  and the "C++ Clang Compiler for Windows" component
  (`Microsoft.VisualStudio.Component.VC.Llvm.Clang`). `ring` (via the
  updater's TLS stack) needs clang to build for `aarch64-pc-windows-msvc`.
  Build from a VS developer shell (`npm run win-compiler:arm64` or
  `win-compiler:x64`), which puts that clang on `PATH`; a plain PowerShell
  window does not.
- Node.js `^24.22.1 || >=26.13.0` (`engines.node` in package.json)
- Rust (rustup)
- Azure Artifact Signing: once per release VM, as Administrator, run
  `npm run setup:win:artifact-signing`

## macOS

- macOS 15 or later. `minimumSystemVersion` in `tauri.conf.json` is
  15.0 because the bundled FFmpeg is built for macOS 15; `build:mac:zip` checks
  the minimum OS of each required architecture slice against that floor.
- Xcode Command Line Tools (`lipo`, `codesign`, `notarytool`)
- zstd CLI (`brew install zstd`) for the updater archives; checked by `npm run prerelease:prepare`
- Node.js `^24.22.1 || >=26.13.0`
- Rust (rustup)

macOS builds can produce the universal package or native arm64 and x64
packages. `npm run build:mac:universal` builds the universal DMG/app, then
`npm run build:mac:zip` verifies the signed app and creates its ZIP.
`npm run build:mac:native` builds each native app with its DMG and app bundle,
then creates architecture-matched ZIPs. The per-architecture updater archives
come from `npm run build:mac:updater-arches:prepared` and
`npm run build:mac:updater-zst`. `release:mac:continue` runs those steps and also
converts each DMG to ULMO (`build:mac:dmg:ulmo`) and runs the native package and
updater checks. Individual prepared targets are `build:mac:arm64:prepared` and
`build:mac:x64:prepared`. Finalize prepared apps with `npm run macos-entitlements-finalize`
before ZIP packaging (pass `-- --target aarch64-apple-darwin` for arm64 alone).
Native app and FFmpeg/ffprobe binaries must be thin for their target. The
upstream universal2 yt-dlp binary may remain universal when it contains the
requested slice. Every public installer is named
`ROSI-MacOS-{arm64,x64,universal}.{dmg,zip}`.

Starting with `5.1.0-beta.4`, the finalizer writes `ROSIPackageTarget` into
each built app's `Info.plist` before signing. A native app and the matching
slice of a universal app can otherwise share a CDHash, letting a newer native
notarization ticket supersede the universal ticket. The release signs all three
variants and checks all four host CDHashes for uniqueness before submitting
any app to Apple. The native package report records the hashes in
`e2e/artifacts/macos-native-packages-report.json`. Rebuild from the same
release commit on every VM when adopting this fix; re-zipping an old app
cannot change its signed identity.

## Linux

- Build the public AppImage on Ubuntu 24.04, the oldest supported glibc
  baseline.
- `npm run setup:deb` installs the Ubuntu build, E2E (xvfb), 7-Zip (for
  `get:ffmpeg`), and Flatpak prerequisites.
- Node.js `^24.22.1 || >=26.13.0`
- Rust (rustup)
- Linux v5 releases ship x64 only (`npm run release:linux:x64`). ARM64 wiring
  (`release:linux:arm64`, `build:linux:arm64`) remains for future development
  and is not part of the v5 release matrix.

## Rust toolchain policy

ROSI builds with the Rust version pinned in `rust-toolchain.toml`, used by CI,
Flatpak, and release builds. Install that exact toolchain before building:

```sh
npm run rust:update
```

## Bundled sidecars

Tauri ships three `externalBin` sidecars next to the ROSI executable:
`rosi-yt-dlp`, `rosi-ffmpeg`, and `rosi-ffprobe`.
`npm run prepare:sidecars` copies them into `src-tauri/binaries/` using Tauri's
`<name>-<target-triple>` names after verifying every source binary:

- yt-dlp: not committed. `npm run ytdlp:fetch` (current platform) and
  `npm run ytdlp:fetch:all` (every tracked binary) download the pinned release
  from GitHub into `assets/`. Each download is checked three ways: the release's
  `SHA2-256SUMS` must carry a GPG signature from the pinned yt-dlp key
  (`assets/yt-dlp-public.asc`, fingerprint in `scripts/fetch-ytdlp.cjs`), the
  committed manifest `assets/ytdlp-checksums.json` must agree with those sums,
  and the bytes must match both. `npm run ytdlp:check` re-verifies the files on
  disk offline. `prepare:sidecars`, `tauri:dev` and `tauri:build` fetch any
  missing yt-dlp binary first. gpg must be installed. The script looks for
  `gpg` on PATH, then (Windows only) Git for Windows' `usr\bin\gpg.exe`; set
  `ROSI_GPG` to an explicit path to override both. Git for Windows' gpg is
  MSYS gpg, which needs `/c/...` paths, while native GnuPG takes `C:/...`; the
  script detects which one it runs and converts paths to match.
  `--allow-unsigned-sums` exists only for offline development; it is refused
  when `CI` or `ROSI_RELEASE` is set and with `--update`.
- FFmpeg: never committed. `npm run get:ffmpeg` downloads them from
  `FFMPEG_DL_SERVER` (see `.env.example`) into `resources/ffmpeg/`; they are
  verified against `resources/ffmpeg/checksums.json`. The universal macOS
  sidecar is merged with `lipo`. `workspace:bootstrap` (run by
  `workspace:prepare` and `release:prepare`) runs `npm run ffmpeg:ensure`, which
  fetches only the missing host targets, so each release VM that bootstraps
  needs `FFMPEG_DL_SERVER` in `.env` and 7-Zip (`7zz`/`7z` on PATH, or the
  default 7-Zip install on Windows).
  To repair a checksum mismatch, restore the trusted committed manifest
  and run `npm run get:ffmpeg:all`. A local tool cannot replace a pin.

  To upgrade FFmpeg, update `NOTICE.txt` and `SOURCE_OFFER.txt` for the new
  release and ensure the GitHub CLI can verify builder attestations. Run
  `npm run get:ffmpeg:update -- --version X.Y.Z`. It stages all six targets,
  checks each binary against the builder's `ffmpeg-vX.Y.Z` attestations and
  checks both host tools' versions before replacing the live tree. Review
  the hash changes and matching notices together. If promotion or cleanup
  reports a retained backup, inspect that path before retrying.

`npm run prepare:rust-tests` (development and CI) writes non-functional FFmpeg
stubs when FFmpeg is absent. `build.rs` re-hashes the prepared sidecars and
fails release-profile builds that contain stubs; `scripts/gpg-sign.js` also
refuses to sign them. `ROSI_ALLOW_STUB_SIDECARS=1` only exists for CI compile
smoke and is rejected for stable releases.

## yt-dlp freshness

yt-dlp breaks as sites change, so ROSI tracks upstream weekly.
`.github/workflows/ytdlp-watch.yml` runs on Mondays (and on demand). When the
latest upstream release is newer than the manifest, it runs
`node scripts/fetch-ytdlp.cjs --update <version>`, downloads every upstream
binary to prove the new manifest, and opens a PR against `beta` (or an issue if
the repository does not allow Actions to open PRs). The PR updates the manifest,
the bundled license file, the Tauri resource path, and the notices.

A yt-dlp bump needs a patch release because the binaries ship inside the
installers. Target turnaround: merge the watch PR and ship the patch release
within five business days of it opening. To bump manually to the latest
release, run `npm run ytdlp:update`; for a specific tag, run
`node scripts/fetch-ytdlp.cjs --update <version>`, then
`npm run ytdlp:fetch:all` and `npm run ytdlp:check`.

`scripts/copy-bundled-licenses.js` reads the yt-dlp version and license file
from `assets/ytdlp-checksums.json`, so a bump needs no script edit.

### CI for watch PRs

A PR opened with the default `GITHUB_TOKEN` gets no CI on its own: GitHub does
not start push or pull_request workflows for events that token creates. The
watch job therefore runs `gh workflow run ci.yml --ref <branch>` after it opens
the PR. `workflow_dispatch` is the one event such a token may trigger. A manual
run also runs the native E2E matrix (`native-e2e`), and its `ci-gate` requires
that job to pass, so the run takes much longer than a push or pull-request run.
The
`contents: write`, `pull-requests: write`, `issues: write`, and `actions: write`
grants are set at job level, so every step of the job holds them, not only the
dispatch step. `actions/checkout` also persists its token in `.git/config`,
because the workflow does not set `persist-credentials: false`, and the push
step relies on it.

Maintainers must check that the required checks for the PR come from a CI run
on the bump commit. If the dispatch failed (the job logs a `::warning::`), or
the checks are missing or stale, re-run `ci.yml` on the branch from the Actions
tab before merging. The alternative is a fine-grained PAT or GitHub App token
stored as a secret and used for `gh pr create` and the dispatch, so the PR
events trigger CI directly. Do not switch to `pull_request_target` to get
around this.

## yt-dlp binary history

Earlier v5 builds committed the yt-dlp binaries. They are now untracked and
gitignored. The history was rewritten to remove them on 2026-10-08. See
[docs/HISTORY-PRUNE.md](docs/HISTORY-PRUNE.md) for what was removed, the effect
on commit IDs, and how to re-sync an existing clone.

## Updater signing key

`src-tauri/tauri.conf.json` carries ROSI's updater public key. To rotate it,
generate a new Minisign key pair before building a release:

```sh
npx tauri signer generate -w ~/.tauri/rosi.key
```

Put the printed public key in `plugins.updater.pubkey`, and set
`TAURI_SIGNING_PRIVATE_KEY` / `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` in `.env` on
every release VM. `release:sign:gpg` cryptographically checks each `.sig`
against the configured public key, so a mismatched key fails before anything is
uploaded. When the v4 bridge is still supported, update its packaged public key
and key-ID guard in the final v4 release before publishing v5 artifacts.

## License notice audit

`npm run licenses:cargo` writes the packaged Cargo license data and an exact
unresolved-package report. Every prerelease and stable release runs
`npm run release:licenses`, which uses `licenses:cargo:strict` and fails until
every dependency has a verified license notice.

## Local git hooks

`.githooks/` holds the pre-commit hook. The `prepare` script
(`scripts/install-git-hooks.js`) sets `core.hooksPath` to `.githooks`. The repo's
`.npmrc` sets `ignore-scripts=true`, so `npm ci` does not run `prepare`, and
neither does `npm install`. Run the script by hand once per clone:

```sh
npm run prepare
```

The script does nothing when `CI` is set or outside a git checkout.

## Verify the toolchain

```sh
npm ci
npm run prepare:rust-tests
npm run test:all
npx tauri build --no-bundle
```

Use npm 12.2.1 or later (`engines.npm` and `packageManager` in `package.json`).
`npm ci` does not install the git hooks; see [Local git hooks](#local-git-hooks).

CI runs tests and checks only. It must never invoke `release:*` scripts or build
release binaries; signed bundles are produced on isolated platform build VMs.

## Release artifact freshness

The normal `npm run release:win`, `release:mac`, and `release:linux:x64` entry
points prepare locked dependencies, run the release-VM gate with GUI E2E
skipped, remove old bundles, and create a commit- and environment-bound build
session. The exact release commit must already have passed the complete
`npm run test:all -- --require-clean-proof` gate with E2E enabled, on a clean
proving checkout. Hosted CI runs the fast checks on push and pull request and
the native E2E matrix only from a manual `workflow_dispatch`. Hosted `ci-gate`
results do not block `release:*`: `release:[os]` runs `release:preflight`, which
prints an "UNVERIFIED CI" warning when the ci-gate for the commit is missing or
not green and then continues.

If `npm run release:prepare` was run separately and completed successfully, use
the matching `release:win:resume`, `release:mac:resume`, or
`release:linux:x64:resume` command. `release:linux` is an alias of the x64
release. Resume still runs branch/upstream preflight and refuses sessions from a
different commit, version, lockfile, platform, architecture, Node/Rust
toolchain, or sessions older than 24 hours.

For a beta recovery where one platform already built the same version before
the release branch advanced, pass `--skip-check` to bypass only the draft's
exact target-commit check, for example `npm run release:mac -- --skip-check`.
Stable releases reject this override.

Windows creates the draft release (`release:draft`); macOS and Linux wait for it
(`release:wait-draft`).

## Beta updater sync and recovery

Stable releases sign the original beta manifests as
`initial-latest-*-beta-*.json`. Draft verification compares every moving
alias to its signed original. A later beta replaces only the moving files.
The beta release signs its own immutable manifests and updater payloads.

### One-time migration for v5.1.0

Before the first Beta 2 sync, use the trusted signing VM to archive the
original 5.1.0 manifests. Save the old signed lists first. With the stable
tag still latest, run this separately from a platform upload.

```sh
npm run release:archive-stable -- --migrate-stable-archive=v5.1.0
```

This command changes published release assets. It holds the sync lock,
checks each old signature against the configured release signer, reconstructs
each original from the stable payload records and checks its exact digest.
It re-signs the lists with only the alias filenames changed. It stages all
replacements before changing live names and preserves the moving feeds.
A missing original or signature mismatch stops the migration. Verify the
new signatures and checksum lists before uploading a beta.

If the operation stops, confirm that no writer is active. Save the release
asset inventory and the files named `rosi-pending-*`, `rosi-previous-*`
or `rosi-rollback-*` before clearing a stale lock. Match the original asset
names after each transaction token. Restore any missing feed and any
incomplete list/signature pair from the previous set. Compare them with the
saved lists and verify the signatures before removing temporary assets.
Retry the archive command. A snapshot alone cannot complete migration while
the signed list still names the moving alias.

### Platform sync

**Per-platform sync during draft upload is by design.** Run `npm run b` on
each disposable VM, then its `npm run release:win`, `npm run release:mac`, or
`npm run release:linux:x64` command. `b` selects the beta source. The platform
command runs `release:sign:gpg`, which verifies the updater signatures and
uploads the platform's assets. After that upload succeeds, it copies just
that VM's `latest-*-beta-*.json` files to the latest stable GitHub release.
Beta clients read them from `/releases/latest/download/`. A lock serializes
VMs, and a sync failure stops the command before `release:finalize`.

The feed changes immediately. Tagged download URLs can return 404 until
GitHub publishes the draft. Finish all platform uploads, run
`npm run release:verify:draft`, then publish promptly. Publishing in GitHub's
UI needs no extra sync. `npm run release:publish` additionally verifies the
published tag and reconciles the complete beta feed. Stable builds do not
copy manifests to the previous release.

For a published beta with stale feeds, use **one** `gh`-authenticated release
VM with the matching `package.json` version. No rebuild or `npm run b` is
needed. Run these commands in order:

```sh
npm run release:sync-beta-manifests
npm run release:verify:published
```

If an entire platform is absent from the published beta, recover the available
platforms with `npm run release:sync-beta-manifests -- --available`. For
example, Windows and Linux can update while macOS stays on its previous beta.
This still requires every standard endpoint for each platform present and
checks the referenced downloads and signatures before replacing any feeds.
An incomplete platform fails the sync. Once all platforms are published, run
the two commands above for full verification.

A delayed VM cannot overwrite a newer target. For a deliberate recovery to
an earlier **published** beta, use the verified checkout for that version and
pass the exact live version, for example
`npm run release:sync-beta-manifests -- --rollback-from=5.2.0-beta.3`.
Only targets at that higher version may move backwards. No recovery can
publish a beta at or below the current stable release. Recheck both feeds.
These checks run on the writer. Retire older release VMs before migration.
For a beta predating the guards, use a disposable copy of its checkout with
the reviewed Beta 2 release scripts, preserving its version and updater
public key. Never run the unguarded writer from that tag.

## ROSI 4 update feed

ROSI 4's electron-updater reads `latest.yml`, `latest-mac.yml`,
`latest-linux.yml`, and `latest-linux-arm64.yml` from the newest GitHub
release, beta or stable. Without them, v4 users see update errors, so every v5
release must carry them. `release:win:continue` runs
`npm run release:legacy-v4-feed` right after `release:draft`. It copies the
feed files of the v4 release named in `legacy-v4-feed.json` (`sourceTag`),
rewrites every download URL to `../<sourceTag>/<file>` so it resolves to that
v4 release, and uploads them to the draft. `release:verify:draft` fails if any
of the four files is missing or points elsewhere, and `release:publish` checks
that every referenced v4 file exists with the listed size.

- Check without uploading: `npm run release:legacy-v4-feed -- --dry-run --check-urls`.
- When a new v4 release (such as the v4-to-v5 bridge) ships, set `sourceTag` to
  it and refresh the current latest v5 release:
  `npm run release:legacy-v4-feed -- --release vX.Y.Z --allow-published`. This
  replaces only the four feed files.
- The uploader verifies staged bytes and records original asset IDs before
  switching platforms. If interrupted, first confirm the previous uploader
  has stopped. Use `npm run release:legacy-v4-feed -- --release vX.Y.Z --allow-published --recover-interrupted`
  to restore the original set on that tag. Omit `--allow-published` for a draft.
  Inspect the restored YAML before retrying the normal upload. A conflicting
  change preserves the recovery journal for review.
- Publish any v4 release made after v5 is live with "Set as the latest
  release" turned off. Otherwise `/releases/latest` points at v4 and ROSI 5's
  own updater endpoints break.

Flatpak packaging exports the exact clean `HEAD` tree (plus the verified Linux
FFmpeg binaries, which are never committed) into an ignored staging directory.
Commit the intended release state before running `npm run flatpak:bundle`.

Updater manifests are generated only after each Tauri Minisign signature has
been cryptographically matched to its artifact with the public key in
`tauri.conf.json`. The generated manifests are schema-validated before upload.

The `b`, `r`, and `release:*` scripts intentionally reset and clean their Git
worktrees. Run them only on disposable, isolated build VMs. `b` and `r` run
directly without confirmation. `release:finalize` also runs without a guard, so
run it only from a checkout with nothing uncommitted. Before publishing,
verify that the draft contains the Windows x64/ARM64 NSIS installers, native
arm64/x64 and universal macOS DMG/ZIP packages, Linux x64 AppImage/Flatpak,
updater manifests/signatures, SHA-256 lists, and GPG detached signatures
(`npm run release:verify:draft`).

## Microsoft Store

The Store package is an MSIX bundle under the existing Partner Center product
(9P4Q134B2JW3), the same packaging as ROSI 4 (identity `BurntToasters.ROSI`).
It is not an NSIS installer.

Setup (Windows release machine with the Windows SDK, which provides
`makeappx.exe`). Put these in `.env` (see `.env.example`):

- `MSSTORE_IDENTITY_NAME=BurntToasters.ROSI`
- `MSSTORE_PUBLISHER=CN=BC0CB990-55E8-4580-97B7-1E2DAA4B44F6`
- `MSSTORE_PUBLISHER_DISPLAY_NAME=BurntToasters`

Commands:

- `npm run build:msstore` builds both architectures and writes
  `msstore/ROSI_X.Y.Z.0/ROSI_X.Y.Z.0.msixbundle` and its verification report.
- `npm run build:msstore:x64` or `npm run build:msstore:arm64` creates a
  single local package in `msstore/local/<full-version>/<arch>/`.
- `npm run build:msstore:win:x64` (or `:arm64`, `:win`) builds the Store
  executable without packaging.

The top-level `build:msstore*` commands run `sync-version`, `release:licenses`
(the strict notice step) and `prepare:sidecars` first. The exe is built with
`ROSI_DISTRIBUTION_CHANNEL=msstore` and no bundle, which hides the in-app updater
and "check for updates" menu item. Each build records the Cargo executable,
its final SHA-256, target, channel, full version, Git revision and working
tree identity. Keep the source unchanged between builds and packing. If a
record is stale or missing, rebuild both targets with `npm run build:msstore:win`.

Store builds sign only `rosi.exe` with the project certificate. The three
helpers retain their upstream bytes. The packer checks their hashes against
the prepared manifest and the yt-dlp and FFmpeg pins. It extracts the
finished bundle and each MSIX with [MakeAppx](https://learn.microsoft.com/en-us/windows/msix/package/create-app-package-with-makeappx-tool),
checks the manifests and all four executable hashes, and verifies the app's
version and timestamped Authenticode signature. Keep `package-report.json`
with the bundle. It records the source, extracted manifests and hashes.
Each attempt retires the previous output for that version and mode before
preflight. The complete set appears only after verification succeeds.

The NSIS build signs the four runtime executables and checks them alongside
the current installer that Tauri signed. Other files left in the build
directory are outside this inventory.

Version rules:

- Store packages are stable only. A prerelease such as `5.0.0-beta.4` is
  refused. `--allow-prerelease` (`node scripts/msstore-pack.js --allow-prerelease`)
  always creates local output under `msstore/local/<full-version>/`. Never
  submit a `LOCAL-ONLY-` file, even when its numeric version matches stable.
- The Store version is `X.Y.Z.0`. The revision must be `0`.
- The version must be greater than ROSI 4's last Store version, `4.4.1.0`.

Submission:

1. Upload the `.msixbundle` to the Partner Center product. Partner Center signs
   it. Do not upload the `.msix` files or sign them yourself.
2. Run a package flight before the Store release goes public. The flight must
   prove the v4 to v5 data import from the Store package folder
   (`%LOCALAPPDATA%\Packages\burnttoasters.rosi_*\LocalCache\Roaming\rosi`,
   and the redirected `%APPDATA%\rosi`; see `src-tauri/src/legacy.rs`).
   Record both installed app versions, hashes, publishers, Store channel
   and a successful conversion on x64 and ARM64.
3. The Store release is a low-priority follow-up after the GitHub stable
   release. It does not block the stable release. See `docs/RELEASE-STABLE.md`.

## App icons

There are two icon masters:

- `src-tauri/app-icon.png`: macOS. The artwork fills the middle 824x824 of a
  1024x1024 canvas, as Apple's icon grid requires. `icon.icns` and the Linux
  PNGs come from it.
- `src-tauri/app-icon-windows.png`: Windows. The same artwork with no margin.
  `icon.ico` comes from it. Windows shows an icon at the full size of the .ico,
  so the macOS margin makes ROSI look small in Start, the taskbar and Explorer.

`npx tauri icon` rewrites every file in `src-tauri/icons/`. To regenerate the
.ico, run it into a temporary folder and copy only `icon.ico` back:

```sh
npx tauri icon src-tauri/app-icon-windows.png -o tmp-icons
cp tmp-icons/icon.ico src-tauri/icons/icon.ico
```

The Microsoft Store tiles in `src-tauri/msstore-assets/` are separate files and
already have no margin.
