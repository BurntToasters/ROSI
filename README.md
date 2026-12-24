# ROSI

ROSI is a cross-platform GUI for yt-dlp, built with Tauri V2.

[<img src="https://get.microsoft.com/images/en-us%20dark.svg" width="200"/>](https://apps.microsoft.com/detail/9p4q134b2jw3?referrer=appbadge&mode=direct) [<img width="150" alt="ROSI" src="https://prod.rosie.run/img/download-for-windows.png"/>](https://github.com/BurntToasters/ROSI/releases/latest/download/ROSI-Windows-x64.exe) [<img width="150" alt="ROSI" src="https://prod.rosie.run/img/download-for-windows-arm64.png"/>](https://github.com/BurntToasters/ROSI/releases/latest/download/ROSI-Windows-arm64.exe) [<img width="150" alt="ROSI" src="https://prod.rosie.run/img/download-for-macos.png"/>](https://github.com/BurntToasters/ROSI/releases/latest/download/ROSI-MacOS-universal.dmg) [<img width="150" alt="ROSI" src="https://prod.rosie.run/img/download-for-linux.png"/>](https://github.com/BurntToasters/ROSI/releases/latest)

<p align="center">

<img width="45%" height="1012" alt="ROSI-v" src="https://media.rosie.run/rosi/gallery/ghv4/dark.png" />
  &nbsp;
  <img width="45%" height="1012" alt="ROSI-4" src="https://media.rosie.run/rosi/gallery/ghv4/purple.png" />
  &nbsp;
  <img width="45%" height="1012" alt="ROSI-4" src="https://media.rosie.run/rosi/gallery/ghv4/sidebar.png" />

</p>

See [ARCHITECTURE.md](ARCHITECTURE.md) and [build-setup.md](build-setup.md).

# ROSI 5

ROSI 5 moves from Electron to Tauri V2 with a Rust backend. It uses the system
webview, so installers and memory use are much smaller.

- ROSI 5 is a new app: the app identifier is now `run.rosie.rosi`, so the v4
  updater cannot install it directly. v4.4.0 and later offer an in-app upgrade
  that installs ROSI 5, removes v4, and imports v4's settings, queue, lifetime
  stats, and download activity on first launch. v4's data folder is kept.
  Versions before v4.4.0 must update to v4.4.0 first.
- The in-app upgrade from v4 to v5 is only available on macOS 26. ROSI 5 itself
  runs on macOS 15 or later (Apple went from macOS 15 to macOS 26), so on macOS
  15 install ROSI 5 manually. The in-app upgrade also needs Windows 10 version
  2004 (build 19041) or later. On other systems, install ROSI 5 manually.
- The in-app updater has **stable** and **beta** channels (Settings > Update
  channel). `auto` follows the installed version.
- Linux ships an x64 AppImage and a sideloaded Flatpak. DEB and RPM packages
  are no longer built or published. Linux ARM64 is not supported in v5; the
  build wiring remains available for future development. The Flatpak bundles
  Node.js for yt-dlp's YouTube JavaScript runtime, so it does not need Deno on
  the host.

## System requirements

- macOS 15 or later. Choose the arm64 package for Apple silicon, the x64
  package for Intel or Rosetta, or the universal package for either processor.
  The bundled FFmpeg is built for macOS 15.
- Windows 10 version 2004 (build 19041) or later, on x64 or ARM64, with the
  Microsoft Edge WebView2 Evergreen Runtime. The NSIS installer downloads
  Microsoft's WebView2 bootstrapper when needed. Microsoft Store installs and
  sideloaded builds do not run that installer; ROSI checks that WebView2 is
  installed before opening its window and offers Microsoft's download page if
  it is absent.
- Linux x64 with WebKitGTK 4.1 (Ubuntu 24.04+, Debian 13+, Fedora 43+, or a
  compatible distribution).

# LICENSES

- ROSI includes the official yt-dlp binary, which on its own uses the
  [Unlicense](https://unlicense.org); the standalone binary bundles third-party
  packages. Read [THIRD-PARTY-NOTICES](THIRD-PARTY-NOTICES.md) for more.
- The licenses view in the app lists every npm package and Rust crate compiled
  into ROSI, plus the exact bundled yt-dlp and FFmpeg notices.
- Please also read the [license](LICENSE) for the source of this project
  (excluding third-party binaries and packages).

# Requirements

Official ROSI builds bundle FFmpeg per platform and architecture. When building
from source, place FFmpeg binaries in `resources/ffmpeg/<platform>/<arch>/`
(or run `npm run get:ffmpeg`) before packaging. See
[resources/ffmpeg/README.md](resources/ffmpeg/README.md) for the required
layout. You can optionally set a custom FFmpeg path in Settings to override the
bundled binary.

The Microsoft Store build uses the same codebase: `npm run build:msstore`
builds an MSIX bundle with the Store channel, which hides the in-app updater.
See the Microsoft Store section of [build-setup.md](build-setup.md).

# Build ROSI from source

1. Download the source of a release (non-release sources may contain unfixed
   issues) and unzip it somewhere convenient.
2. Install [Node.js](https://nodejs.org/en/download) (with npm 12) and
   [Rust](https://rustup.rs), plus the platform prerequisites in
   [build-setup.md](build-setup.md).
3. `npm install`
4. Development: `npm run tauri:dev` (uses non-functional FFmpeg stubs when
   FFmpeg is not present; point Settings > FFmpeg path at a local FFmpeg to
   convert).
5. Packaged builds:
   - Windows: `npm run build:win`
   - macOS: `npm run build:mac:universal`, then `npm run build:mac:zip` for
     universal packages; `npm run build:mac:native` for arm64 and x64 packages
   - Linux x64: `npm run build:linux` (or `npm run build:linux:x64`)
   - Linux ARM64 (native ARM64 hardware only): `npm run build:linux:arm64`
   - Flatpak: `npm run flatpak:bundle`

Release builds refuse FFmpeg stubs.

# Testing

`npm run test:all` runs type checking, lint, formatting, policy validators,
Vitest, Clippy, Rust tests, and the WebdriverIO E2E suite against the real app
and bundled yt-dlp sidecar. `npm run test:e2e` runs only the E2E suite and
writes a reproducible evidence report to
`e2e/artifacts/e2e-report-<platform>-<arch>.json`.

Hosted CI (`.github/workflows/ci.yml`) runs the fast checks on pushes to `main`
and `beta` and on pull requests to them. It does not run the full native E2E
gate (that needs the FFmpeg download server and too many hosted minutes), so a
green CI run is not native app proof. Release E2E proof comes from local
`npm run test:e2e` runs; see [docs/RELEASE-STABLE.md](docs/RELEASE-STABLE.md).

# Releases

Releases follow the same destructive, VM-based pipeline as Zinnia. See
[build-setup.md](build-setup.md) and [docs/RELEASE-STABLE.md](docs/RELEASE-STABLE.md).

- Beta: on each release VM run `npm run b`, then `npm run release:win`,
  `npm run release:mac` (or `release:mac:ssh`), or `npm run release:linux:x64`.
  `b` and `r` reset the Git worktree without confirmation; run them only on a
  disposable build VM.
- Stable: `npm run r`, then the same platform commands.
- Every `release:[os]` command warns, and does not stop, when the hosted
  `ci-gate` for the commit is missing or not green. Its source checks (branch,
  clean tree, pushed upstream, `gh` auth, `zstd`) still stop the release.
- **Beta manifests sync during upload by design.** Each `release:[os]` VM
  copies its own verified `latest-*-beta-*.json` files to the latest stable
  release, where beta clients look for updates. This includes draft uploads:
  publishing through GitHub's UI needs no follow-up sync. The manifests are
  live immediately, but their downloads can return 404 until publication.
- Run `npm run release:verify:draft` before publishing and
  `npm run release:verify:published` afterwards. `npm run release:publish`
  also rechecks and syncs the full beta feed after publication. For an
  already published beta with stale feeds, see
  [Beta updater sync and recovery](build-setup.md#beta-updater-sync-and-recovery).

# ROSI LTS Version

There is an LTS version of the previous stable full release of ROSI (`v3.x.x`)
at <b>[➡️ROSI-LTS's Repo](https://github.com/BurntToasters/ROSI-LTS)</b>.

This is mainly for people who prefer the previous look of ROSI, or have an issue
with a newly released major version. The LTS version only provides yt-dlp
updates and minor bug fixes.

# Need help with something?

If there is an issue with the program, feel free to create a **GitHub Issue**!
For other issues/general contact, please go to
[https://help.rosie.run/contact](https://help.rosie.run/contact).
