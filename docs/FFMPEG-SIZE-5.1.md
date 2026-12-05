# FFmpeg and package size for 5.1 (plan workstream C)

## Decision (C0; plan decision 2)

Pre-compressing ffmpeg and ffprobe inside the bundle, and unpacking them at
first launch (plan items C1 to C5), is not done. Every package format ROSI
ships already compresses its payload, so a compressed sidecar archive leaves
the DMG, AppImage, and Flatpak about the same size and makes the Windows NSIS
installer and the macOS `.app.tar.zst` update larger. ROSI keeps the current
packaging levers (C6): the ULMO DMG, the zstd long-window macOS updater, and the
zstd AppImage payload. A trimmed or shared-library FFmpeg rebuild is deferred to
5.1.x / 5.2.

Measured 2026-11-30 on the checksum-pinned Windows x64 `ffmpeg.exe` (the file
in `resources/ffmpeg/checksums.json`, 86,300,160 bytes): 30,559,970 bytes with
gzip -6 and 23,379,830 bytes with zstd -19. The whole 5.0.2 NSIS installer is
63.7 MB because NSIS already compresses its full payload (about 320 MB) as one
solid LZMA stream. Published 5.0.2 sizes: universal DMG 146.9 MB, AppImage
175.9 MB, Flatpak 99.3 MB.

Earlier figures from 2026-11-06 (143.9 MB raw, 55 MB gzip, 43.8 MB zstd) came
from a Windows x64 build that is not the checksum-pinned one. They are
superseded by the measurement above.

## C6.1 AppImage zstd SquashFS

The Linux builds pass `LDAI_COMP=zstd` to linuxdeploy's AppImage plugin, and
`scripts/check-appimage-compression.js` fails the release unless the payload is
zstd and the AppImage runtime can extract it. Failure modes:
[`e2e/appimage-zstd.failure-modes.md`](../e2e/appimage-zstd.failure-modes.md).
Size effect: not measured yet; the Linux release machine must build it once and
record the before and after sizes in IMPLEMENTATION-5.1.md.

## C6.2 DMG as ULMO

`build:mac:dmg:ulmo` converts each release DMG from UDZO to ULMO, proves the
`ROSI.app` tree is identical, then signs, notarizes, and staples it. Failure
modes: [`e2e/dmg-ulmo.failure-modes.md`](../e2e/dmg-ulmo.failure-modes.md).

| Image                       | UDZO (Tauri) | ULMO        | Saved            |
| --------------------------- | ------------ | ----------- | ---------------- |
| Universal DMG, 5.0.0-beta.1 | 139,316,852  | 114,260,300 | 25,056,552 (18%) |

Measured on macOS 27.2 arm64 with `scripts/convert-dmg-ulmo.mjs --no-notarize`
on a local build (report `e2e/artifacts/dmg-ulmo-report.json`). ULFO (LZFSE)
saved under 1 MB, so ULMO is used. Signed and notarized release DMGs are proven
by `release:mac:continue`.

## C6.4 macOS updater archive (zstd long window)

`scripts/pack-macos-updater-zst.js` repacks the macOS updater archive as zstd
at level 19 with a 2^27-byte window (`ZSTD_WINDOW_LOG = 27`). The window must
match `MACOS_ZSTD_WINDOW_LOG_MAX` in the vendored updater plugin. Size effect:
not measured in this document.

## C6.3 Dropping ffprobe: not viable

ffprobe is as large as ffmpeg on every platform (both are static builds of the
same libraries), so removing it would halve the FFmpeg payload. Sizes are the
checksum-pinned binaries in `resources/ffmpeg/checksums.json`, checked on
2026-11-30:

| Platform      | ffmpeg (bytes) | ffprobe (bytes) |
| ------------- | -------------- | --------------- |
| Windows x64   | 86,300,160     | 86,099,456      |
| Windows arm64 | 45,816,832     | 45,658,112      |
| macOS arm64   | 50,514,776     | 50,306,776      |
| macOS x64     | 76,536,536     | 76,350,544      |
| Linux x64     | 78,073,184     | 77,860,128      |
| Linux arm64   | 53,342,352     | 53,080,208      |

The copies under `resources/ffmpeg/` on the 5.1.0 checkout do not match
`checksums.json` for Windows x64, Windows arm64, and Linux x64 (their SHA-256
values differ), and their sizes differ from the table. Only the macOS arm64
copies match the pinned hashes. Re-fetch those targets from `FFMPEG_DL_SERVER`
and verify them against `checksums.json` (see [build-setup.md](../build-setup.md)),
then re-measure before citing those rows. Do not regenerate `checksums.json` to
match local files.

Study method: E2E builds accept `ROSI_E2E_FFPROBE=log:<path>` (record every
ffprobe call yt-dlp makes through ROSI's media-tool launcher) and
`ROSI_E2E_FFPROBE=absent` (give yt-dlp no ffprobe). Production builds ignore
both (`src-tauri/src/ffmpeg_guard.rs`). Both modes ran the `downloads` and
`conversion` groups on macOS arm64 on 2026-11-08.

Findings:

- With ffprobe present, yt-dlp called it 6 times: `-bsfs` (its capability
  check) and `-show_streams` on the file for audio extraction, three downloads.
- With ffprobe absent, every download, merge, conversion, and caption scenario
  still passed. Only the two checks that test the ffprobe launcher itself
  failed (`ffprobe-local-playlist-network-guard`, `ffprobe-only-path-without-ffmpeg`),
  as expected. yt-dlp falls back to `ffmpeg -i` for audio codec detection.
- The suites do not exercise features that need network sources, and yt-dlp's
  own code (2026.10.21, `yt_dlp/postprocessor/ffmpeg.py`
  `get_metadata_object`) raises "ffprobe not found" without ffprobe. ROSI turns
  on three of the features that call it: `--sponsorblock-remove`
  (`ModifyChaptersPP` needs the real duration), `--embed-thumbnail`
  (`EmbedThumbnailPP.get_stream_number` for MP4 and MKV), and
  `--embed-metadata` (chapter end-time fixup and info JSON attachment).

Conclusion: dropping ffprobe would break SponsorBlock removal, thumbnail
embedding, and parts of metadata embedding. Replacing it with a launcher that
turns `ffmpeg -i` output into ffprobe's JSON would have to reproduce
`-show_format -show_streams -print_format json` for every container and codec
yt-dlp reads, which is fragile. ROSI keeps ffprobe.

A lever that would shrink both tools without changing behavior is a shared
library FFmpeg build (ffmpeg and ffprobe linking one copy of the libav
libraries). It changes how the sidecars are built, signed, notarized, and
located at runtime on all three platforms. It is deferred, together with a
trimmed rebuild of `BurntToasters/ffmpeg-static-builds`, to 5.1.x / 5.2.
Neither is part of 5.1.0. The 5.1.x / 5.2 scope is listed in
[ROADMAP-5.1.md](ROADMAP-5.1.md), under "Deferred to 5.1.x".
