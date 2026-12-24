# Platform fixes: failure modes (written before the changes)

## Finding 14a: entitlements split (main app vs rosi-yt-dlp)

Decision: NOT implemented in the release pipeline. `entitlements.sidecar.plist` is
created with the two exceptions; `entitlements.plist` stays unchanged. Reasons
listed below are why a partial change is unsafe.

1. Changing `entitlements.plist` to minimal alone, without re-signing the
   sidecars, leaves `rosi-yt-dlp` (PyInstaller) signed without library
   validation exemption. It fails at launch with Team ID mismatch errors.
2. Re-signing the sidecar and then the `.app` after `tauri build` invalidates
   the updater `.tar.gz` and its minisign `.sig`. They must be regenerated from
   the re-signed `.app`, which means reimplementing part of the Tauri bundler.
3. Re-signing after notarization invalidates the notarization ticket and the
   staple. `scripts/zip-macos.js` runs `xcrun stapler validate` and `spctl`, so
   it fails. Re-signing must happen before notarization, which is inside
   `tauri build` when `APPLE_ID`/`APPLE_PASSWORD` are set. Splitting the build
   would require the pipeline to stop using `tauri build` notarization.
4. `scripts/zip-macos.js` (not owned here) asserts that every sidecar's signed
   entitlements deep-equal the host `entitlements.plist`. Any split makes that
   check fail, so it must change in the same commit as the signing step.
5. The DMG is built from the notarized `.app`, so it must be rebuilt after any
   re-sign. A stale DMG would carry the old signature.
6. A minimal main-app entitlement set with `hardenedRuntime: true` may still
   need `com.apple.security.cs.allow-jit` or others for WebKit. Those are not
   verified here and would need a signed-app test on hardware.

## Finding 14b: drop macos-private-api (splash transparency)

1. Removing `transparent(...)` from the splash builder: Tauri defaults to an
   opaque window, so the splash turns opaque. If the splash body background is
   not opaque, the window shows a white or black frame at startup. Mitigation:
   the splash html and body get a solid `--bg-gradient-mid` background. The
   platform spec reads the declarations of the rules whose selector is `html`
   and `body.splash-screen`, and requires each one to set
   `background: var(--bg-gradient-mid)`. A selector list that merely names one of
   them does not count, and neither does a rule that sets only another property.
   The splash window is not reachable from this spec, so the check reads the
   declared background of the rules that style it, not a computed style.
2. Light/dark: `--bg-gradient-mid` is defined per theme in `01-base.css`. If
   `theme-init.js` does not set `data-theme` before paint, the splash may show
   the wrong solid color. This is the same risk as before the change, but now
   visible without transparency.
3. Removing the `macos-private-api` feature while `macOSPrivateApi` stays set:
   `tauri build` refuses the mismatch. Both must be removed together.
4. Some other source might use a private-API-only call (`set_background_color`,
   `transparent` on the main window, `titleBarStyle` overlay). A grep found none
   under `src-tauri/src`, but `cargo check` must confirm it.
5. The `e2e` feature (`tauri-plugin-wdio`) or the vendored updater plugin might
   require the feature. `cargo check --features e2e` and the default build must
   both pass.
6. The main window config in `tauri.conf.json` has no `transparent` key, so it
   is unaffected.
7. Linux: the old code forced `transparent(false)` on Linux. Removing the
   builder call makes all platforms opaque, which matches Linux behaviour.

## Finding 13: documentation

1. A stale backend module table hides modules that exist in `src-tauri/src`.
   Mitigation: list `src-tauri/src` at the end and add every module.
2. Other agents may add modules after this list is taken. Mitigation: re-list
   before reporting.
3. The frontend paragraph is wrong. Mitigation: read `src/main.ts`,
   `src/api.ts`, and `src/modules` before rewriting it.
4. The PATCHES.md file may not exist yet (another agent writes it). The link
   must point to the real path `src-tauri/vendor/tauri-plugin-updater/PATCHES.md`
   and be checked for existence at the end.
5. The dead `docs/FIXES-V5-AUDIT-2026-10-07.md` reference must be removed. The
   check is `grep` for the path, which must return nothing.
6. The evidence statement must match `.github/workflows/ci.yml` (`e2e-*`
   artifact name and `e2e/artifacts` path). Mitigation: grep before writing.

## Finding H1: open_file_location opens only directories

The missing-path branch and the reveal-failure fallback opened `path.parent()`
when it merely existed. A file parent would then be handed to the opener.

1. A file used as the parent must never reach the opener, in the missing-path
   branch. Guard: `is_dir()` replaces `exists()` there. Not automated in E2E.
2. A reveal failure whose parent is a file must not open that file. The handler
   returns the existing `INTERNAL_ERROR` ("Failed to open file location."). Guard:
   `is_dir()` in the fallback. Not automated in E2E.
3. A missing path inside a real directory must still open that directory. The
   behaviour is unchanged for directories. Not automated in E2E yet.
4. A parent whose metadata cannot be read is now not opened. The missing-path
   branch then returns `INVALID_PATH` with the existing message, which is
   slightly misleading but fails closed. Not automated in E2E.
5. A symlink to a directory still counts as a directory, because `is_dir()`
   follows links, as `exists()` did. Not automated in E2E.
6. Windows drive roots and UNC share roots are not verified with `is_dir()` on
   a Windows build here. A Windows run must confirm that the folder still opens.
   Not automated in E2E.

## Beta.3 wave 2: open_file_location refuses application bundles (macOS)

Covered by `app-bundle-refusal.spec.js` (WebdriverIO pass, this area). Opening a
folder in macOS launches an application bundle (`.app`, `.pkg`, `.workflow`,
`.scptd`), so `open_file_location` (src-tauri/src/platform.rs) refuses any
folder with a bundle component. The check runs inside the containing-folder
opener, on the canonical path, so a link cannot hide a bundle. The refusal
message is "Path is inside an application bundle." with code `INVALID_PATH`.

1. A missing child of a bundle (`Fake.app/Contents/missing.txt`): the containing
   folder is opened through `open_parent`, which refuses it. Check: envelope
   `ok: false`, code `INVALID_PATH`, the bundle message.
2. The same path through a symlink in the download folder that points at the
   bundle's `Contents` folder (`link/missing.txt`): the check uses the canonical
   folder, so it is refused. Check: same envelope.
3. Each bundle extension is refused: `.app`, `.bundle`, `.framework`, `.plugin`,
   `.pkg`, `.workflow`, `.scptd`. One planted folder per extension, with a
   nested `inner/missing.txt`. Check: all seven refused.
4. Case: `Fake.APP` is refused (matching is lowercase). Check.
5. A bundle name in a middle component (`Outer.app/inner/missing.txt`) is
   refused, not only in the last one. Checked by item 3's nested layout.
6. A folder whose name only contains `app` (`application/x.txt`) must not be
   refused. NOT exercised: its containing folder would be opened in Finder on
   the test host. Covered by reading `ends_with(".app")` only.
7. An existing file inside a bundle (`Fake.app/Contents/Info.plist`): the code
   calls `reveal_item_in_dir` (Finder select, `open -R`) before any bundle check,
   and only a failed reveal reaches `open_parent`. This spec does not run it:
   the reveal would bring Finder forward on the test host. OPEN QUESTION for the
   product owner: `open -R` selects the item and does not launch the bundle, so
   the reveal branch may be intended; the plan's "opening a file location inside
   a bundle is refused" wording may cover it. Recorded in the report as
   uncertain, not as a failure.
8. Non-macOS: the check is `cfg!(target_os = "macos")` only. On Linux and
   Windows the same path is not refused. The case is recorded as skipped with
   an allowance for linux and win32 (`e2e/suites.json`).
9. Windows: none of the Windows fixes in the wave (UNC, win32_path retries) is
   in this spec; those are recorded below as unproven on this host.
10. macOS quit: the app-menu quit path is not covered by this spec. Not proven
    here; see the report's uncertain list.

## Beta.3 wave 2: Windows-only fixes (not runnable on this macOS host)

These fixes are in validation.rs, win32_path and ffmpeg_guard.rs. They have no
E2E case here; each stays unproven on this host.

W1. UNC and admin-share validation: case-insensitive `\\?\UNC\` and `\\.\UNC\`
    prefixes, trailing dot trimming, and `real_path_of_existing_ancestor` in
    `local_admin_share_path`. Needs a Windows host.
W2. `win32_path` and `retry_transient_lock` for `sync_staged_file`,
    `retire_staged_source` and `ConversionTemp::drop`. Needs a Windows file lock.
W3. `current_exe()` dispatch in `ffmpeg_guard::dispatch_from_argv`. Needs a
    Windows launcher run.
