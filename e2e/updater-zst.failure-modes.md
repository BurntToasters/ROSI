# Compact macOS updater (per-arch `.app.tar.zst`) failure modes

Enumerated before implementation. Each case names the layer that must catch it.
`scripts/e2e-updater-zst.mjs` exercises the pipeline end to end and writes
`e2e/artifacts/updater-zst-report.json`.

## Z01: archive decoding (vendored updater plugin)

1. A truncated `.tar.zst` download must fail extraction. The live app must
   stay untouched and the update must stay retryable.
2. A frame whose window exceeds 2^27 bytes (for example, compressed with
   `--long=31`) must be rejected rather than allocating an unbounded window.
3. A decompression bomb (small archive, huge tar payload) must stop at the
   decompressed-byte cap.
4. Garbage after the last zstd frame, or a tar stream without both end
   blocks, must be rejected the same way the AppImage reader rejects it.
5. A gzip `.app.tar.gz` must still extract. Old and new feeds can both reach
   a new client.
6. Unknown leading bytes (neither gzip nor zstd magic) must fail with an
   invalid-format error, never be fed to a decoder.
7. Every existing tar member rule (confinement, hard links, symlink targets,
   directory collisions) must apply to zstd archives unchanged.

## Z02: staged bundle contents

1. A zstd archive whose app lacks a sidecar, or whose identity differs, must
   be refused by the existing completeness and identity checks.
2. A per-arch bundle for the wrong architecture must never be offered: the
   feed key carries the arch, and the client asks for its host target.
3. An arm64-only app later moved to an Intel Mac will not launch. This is
   accepted and documented; recovery is the universal DMG.
4. A bundle whose executable or sidecars do not support the host architecture
   (for example, an arm64-only bundle on an Intel Mac, or an x86_64-only bundle
   on native Apple Silicon) must be rejected before live app replacement or
   backup retirement, while a translated x86_64 process under Rosetta 2 accepts
   both `aarch64` and `x86_64` bundles.

## Z03: client target selection and fallback

1. A packaged macOS app asks for `darwin-{arch}-app-zst` (stable) or
   `darwin-beta-{arch}-app-zst` (beta).
2. A translated process on Apple Silicon (Rosetta) requests the native `aarch64`
   target so that updates automatically migrate to native arm64 execution.
3. If the compact feed is missing or lacks the key (a release published
   without zst artifacts), the check must fall back to the legacy target and
   still find the update. The endpoint configuration must not mask a missing
   compact feed with an installed-version manifest.
4. A compact feed that exists and reports no newer version must not trigger
   the fallback.
5. Clients on 5.0.x never request the compact key and keep receiving the
   universal `.app.tar.gz`.
6. Windows, Linux, and Flatpak targets must not change.

Scope: since 5.1.0-beta.1 the Rust engine (`src-tauri/src/updater.rs`) picks the
target, so Z03.1, Z03.3 (stable), Z03.4 and Z03.6 run against the real engine and a
local signed feed in `e2e/v5-fixes/updater-engine` (`updater-engine-compact-routing`,
row G34 of that area's failure modes). The beta half of Z03.3 is
`updater-compact-target-fallback` in `e2e/state-updater.spec.js`. This script keeps
the checks that need release archives or old clients: Z03.2 (the Rosetta
`sysctl.proc_translated` probe and the per-arch Mach-O matrix) and Z03.5 (the real
5.0.2 renderer from git). The Rust target selection itself (bundle-type gate,
Rosetta sysctl, arch) must still be confirmed on real macOS hardware.

## Z04: release pipeline

1. Per-arch builds also produce an arch-less `ROSI.app.tar.gz`. It must never
   be collected as the universal updater archive, because then an Intel Mac
   could receive an arm64 bundle.
2. The packer must refuse a missing or stale per-arch `.app.tar.gz`, a tar
   whose top-level entry is not `ROSI.app`, and a bundle whose main executable
   is not thin for the expected arch.
3. The repacked `.tar.zst` must hold the exact tar bytes from Tauri's archive
   (round-trip check), so the code signature and staple inside survive.
4. A missing or mismatched `.sig` must stop manifest generation.
5. Stable and beta compact manifests must be generated, validated, listed in
   the required beta-manifest set, and pass the live validator.
6. Compact entries must never become the generic `darwin-{arch}` or
   `darwin-beta-{arch}[-app]` fallback for old clients.
7. Per-arch input bundles in release builds must have valid Developer ID code
   signatures, stapled notarization tickets, and pass Gatekeeper assessment
   (`spctl`) before being repacked.
8. Extended attributes on the built app must not become `._*` members. The
   updater unpacks every member literally, so each one adds an unsigned file
   to the installed app. `tar` hides them by default, so the pre-pack check
   must read the raw member list.
9. The E2E test harness supports a strict `--require-real-builds` mode to prevent
   synthetic bundles from being accepted as final release proof.
