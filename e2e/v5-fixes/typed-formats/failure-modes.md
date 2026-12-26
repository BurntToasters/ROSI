# Typed format discovery failure modes

1. **Invalid or unsafe URL accepted.** Format discovery must keep the existing
   safe HTTP URL validation and network-security guard before yt-dlp runs.
2. **Unbounded process or output.** Format discovery must keep its tracked
   process slot, timeout, bounded stdout/stderr capture, and cancellation path.
3. **Superseded lookup returns late.** A reply for an old URL or cancelled
   request must not repopulate either picker or restore format selections.
4. **Malformed or incomplete JSON treated as success.** Missing, invalid, or
   truncated structured metadata must surface as a failed lookup, never as a
   valid empty list.
5. **Wrong stream classification.** Audio-only, video-only, and combined
   audio/video formats must be classified from codec metadata, including codec
   values represented by `none`; when both codec fields are missing, known
   audio/video containers retain the existing combined-format fallback.
   Non-media and storyboard entries must not be selectable.
6. **Format ID changed or guessed.** The renderer must submit the exact ID from
   the structured entry when it matches the downloader's existing accepted
   format-ID syntax, and must not parse IDs from display text.
7. **Optional metadata crashes or lies.** Missing codecs, resolution, fps, or
   both size fields must remain representable; an approximate size must be
   marked approximate rather than presented as exact.
8. **UI has no terminal state.** Loading must end on cancellation, empty
   results, and errors; empty or failed results must clear selectable values
   and invalidate URL-bound selections.
9. **Legacy completion text overrides structured completion.** Manual download
   outcomes must continue to be driven by session-matched structured
   `download-complete` events, while the legacy text event remains available
   for diagnostic output.
10. **Playlist wrapper hides the selected video's formats.** Format lookup on a
    URL with a playlist wrapper must stay scoped to the current video with
    `--no-playlist`. If yt-dlp still returns playlist-only metadata, fail with
    an actionable request for a specific video URL; never enumerate an
    unbounded playlist to find formats.
11. **Explicit no-codec metadata is mistaken for absent metadata.** An
    extension-based combined-stream fallback may cover missing codec fields,
    but `vcodec: "none"` and `acodec: "none"` explicitly describe a non-media
    entry and must be omitted.
12. **Unused progress text parser becomes a second authority.** The renderer's
    `parseYtdlpProgress` helper has no production call sites; remove it and its
    dedicated tests while keeping progress strings in the diagnostic console.
13. **Backend label drifts from the old renderer text.** `display_label` is built
    in `media_info.rs` and must reproduce the pre-B5 `formatFormatEntry` output
    byte for byte: `ID:` prefix, resolution, fps, codecs joined with ` + `
    (video codec first), ` (video + audio)` only for `audioVideo`, then the size
    suffix. Guarded by golden strings from the old function on the local HLS and
    MP4 fixtures in `typed-formats.spec.js`.
14. **Rounding differs from JavaScript.** `toFixed(2)` rounds exact binary ties
    up; Rust's `{:.2}` rounds them to even. A fps such as 23.976 must become
    `23.98fps`, and a size such as 1152 bytes (1.125 KB) must become `1.13 KB`.
    Integer fps must print without decimals (`25fps`). Fixtures do not reach the
    size branch, so the byte and fps helpers are also checked against the old
    JavaScript function in a differential run outside the repository (see the
    E2E section).
15. **Byte-size boundaries drift.** Sizes just below a power of 1024, and exact
    powers, must pick the same unit as `Math.floor(Math.log(n) / Math.log(1024))`
    with the unit capped at `PB`. Zero stays `0 B`. A size is never shown as
    `NaN`, `Infinity`, or an exponent form.
16. **Missing fields leave stray separators.** Absent resolution, fps, codecs,
    or both sizes must not add a space, an empty pair of parentheses, or `~`.
    Empty codec strings are skipped. A non-finite fps is skipped. The HLS
    audio-only variant (no resolution) and the MP4 fixture (no codecs) cover
    the missing-field path.
17. **Stream kind and label disagree.** `(video + audio)` follows `streamKind`,
    not codec presence. Audio-only and video-only entries must never carry it,
    and must never show the `audio only` resolution text. Fixtures cover the
    combined HLS variant plus audio-only and video-only variants.
18. **Free-text notes leak into the option text.** `format_note`, titles, and
    HLS `NAME` values are not read by the label builder, so unicode or very long
    notes cannot change the option text. Only structured fields are read.
19. **Renderer shows a missing or stale label.** Option text comes only from
    `displayLabel`. The renderer has no label fallback, so a missing field would
    show as `undefined`. The TypeScript type requires the field, and the spec
    asserts every option's text equals its entry's `displayLabel`.
20. **A real failure is reported as a user cancel.** `error_result` must map
    only the two fixed cancellation messages to `NOT_AVAILABLE`, by exact
    equality. A failure whose yt-dlp output contains "cancel" (a URL path, or
    site text such as "This live event has been canceled") must return
    `INTERNAL_ERROR` with its message. Not automated in E2E yet. The guard is
    the exact-equality check in `error_result`; a fixture URL containing
    `cancel` would cover it.
21. **A cancel path drifts from the fixed message.** Every cancellation return
    in `media_info.rs` (the `is_cancelled()` checks, the `map_err` fallbacks
    around the network and FFmpeg guards, the `TrackedError::Cancelled` arms,
    and the cancellation check in the output callback) must use the shared
    const. A copied literal that differs would turn a user cancel into an
    error. Not automated in E2E. The guard is a grep for the literal strings,
    which must find them only in the const definitions.
22. **A substring match hides a real error.** A message that only contains a
    fixed cancellation string, with extra text, must not be classified as a
    cancel. Exact equality is the guard. Not automated in E2E.
23. **A cancel without the reservation flag changes code.** A network or
    FFmpeg guard error such as "The network operation was cancelled." that
    reaches `error_result` without the reservation flag set now returns
    `INTERNAL_ERROR`, not `NOT_AVAILABLE`. Every cancel path must set the
    reservation flag first. The guard is the reservation `is_cancelled()`
    check before each `map_err`. The E2E acceptance section below checks the
    visible state, but not the error code.

## Beta.4 wave 3 (C1): muxed video plus separate audio falls back to the video

A beta.3 saved preset or queued request can pair a muxed (audio+video) format ID
with a separate audio ID. The video-only guard then makes yt-dlp report
"Requested format is not available". Covered by `typed-formats.spec.js` against
a generated local DASH fixture with a muxed, a video-only, and an audio-only
single-file representation.

1. Muxed video + separate audio: the selector appends the video alone, guarded
   to formats known to carry both streams
   (`V[acodec=?none][protocol..]+A[protocol..]/V[vcodec!=none][acodec!=none][protocol..]`).
   yt-dlp downloads the muxed variant and the completion succeeds. The console
   command echo is checked for the actual selector, and the fixture server must
   return the manifest and muxed media. Check: "uses a muxed video format on its
   own when a separate audio ID is also set".
   The fallback can never publish a video-only format: with a video-only ID and
   an unavailable audio ID the whole selector is unavailable and the download
   fails closed with "Requested format is not available". The same check reads
   the actual selector and confirms the fixture served its manifest. Check:
   "fails closed when a video-only format's selected audio is unavailable".
2. Video-only + audio: the first alternative still merges both streams, and the
   published file carries one H.264 video and one AAC audio stream. The console
   selector and both fixture media responses are checked. Check: "still merges
   a video-only format with the selected audio".
3. The fallback is protocol guarded too. A muxed format whose protocol is not
   allowed cannot be selected by the fallback, so the download fails closed
   instead of bypassing the transport policy. No new network access is added.
4. A muxed video ID alone is unchanged (single guarded format selector).
5. An audio ID alone is unchanged (single guarded format selector).
6. Neither ID set: the profile selector (Compatible/Best Video) is unchanged.
7. The status line says the video format is used on its own when it already
   carries audio, so the fallback is not silent. The first case asserts it.
8. When the fallback runs, the separate audio ID is not downloaded or merged;
   the output audio comes from the muxed rendition.
9. Audio-only mode with an explicit video ID keeps its current branch; the
   fallback does not turn it into an extraction of the wrong stream.
10. HLS is not a valid download fixture for these cases. yt-dlp runs FFmpeg on
    the HTTP playlist to fix up the TS segments, while ROSI's media-tool guard
    allows only `file,pipe` inputs; FFmpeg exits 234 and both cases fail. The
    DASH single-file representations keep downloads on yt-dlp's own HTTP
    client, and the split pair runs FFmpeg only on local files.

## E2E acceptance

Use the native E2E media server and app bridge to verify structured IDs and
metadata reach both picker controls, a local manifest carrying a playlist-like
query stays usable as one current video, cancellation and URL changes retire
stale results, and a failed/empty response leaves no usable stale selections.
The existing E2E runner writes the repeatable report and app/source hashes
under `e2e/artifacts/`.

## Beta.3 wave 2 (A11c): format listing and video info refuse a truncated stdout

Covered by `stdout-truncation.spec.js` (WebdriverIO pass, this area). The
format listing and the video info read yt-dlp stdout through a 10 MB cap
(`MAX_OUTPUT_BUFFER * 20`). `process_util` drains past the cap and sets
`stdout_truncated`. `media_info.rs` returns an error before parsing a cut buffer
(`Format metadata is larger than 10 MB and could not be read.` and `Video
information is larger than 10 MB and could not be read.`). The spec serves an
HLS master with 24 000 variant lines (yt-dlp lists them without fetching the
variant playlists, as the existing typed-formats master does), so the
`--dump-single-json` output is well over 10 MB.

1. Output well over the cap (24 000 formats): both commands return the
   truncation message. A cut JSON buffer must never be parsed. Check: `ok: false`
   and the message names "larger than 10 MB".
2. The same master through video info: same message. Check.
3. A small master (the existing four-variant master) is not affected: the
   listing parses and returns formats. Control check.
4. The 2 MB cap before the wave: the same 24 000-format output also failed, but
   with a parse or generic error. The message check separates the two.
5. Output exactly at the 10 MB cap: not run. Needs a controlled size near the
   boundary; the spec only checks well-over and small.
6. A failing yt-dlp (non-zero exit) with huge stderr: the code-0 gate means the
   exit message is shown, not the truncation message. NOT run (needs a failing
   yt-dlp with large output).
7. A slow listing that hits the 60 s `FORMAT_FETCH_TIMEOUT` returns a timeout,
   not the truncation message. If yt-dlp is slower than 60 s on the test host,
   the check fails with the timeout text; that is reported, not retried.
8. Windows: the same code path; no Windows run here.

## Beta 2 profile conflict (L1)

1. An unapplied Audio preset can inherit a displayed Custom video ID. The
   resolved request and same-link queue row must drop the incompatible ID.
2. A stale video-only choice can produce a silent video, while a combined
   choice can bypass extraction. Submit both against the DASH fixture,
   manually and through the queue, and probe each output for MP3 audio alone.
3. Saved requests may carry an older conflict. Normalize them before replay.
   Valid Custom pairs and compatible audio-only IDs keep their existing behavior.
