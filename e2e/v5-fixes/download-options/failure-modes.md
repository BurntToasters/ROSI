# Shared download option resolver failure modes

1. **Resolution order changes.** Settings defaults must be applied first, a
   selected preset second, and explicit on-screen values last. An explicit
   `false` must survive every merge.
2. **Null is mistaken for an override.** `null` and omitted optional fields
   remain unset so a preset/default can supply them; explicit `false` remains
   a value. Hidden playlist controls omit the playlist, while a visible
   `current` selection overrides a saved `all` or `range` selection.
3. **Preview and start disagree.** `resolve_download_options` and
   `download_video` must return/use the same validated resolved snapshot for
   the same settings and request.
4. **Manual and queue disagree.** Both paths must call the shared resolver;
   equivalent settings, preset and explicit overrides produce equivalent
   resolved options.
5. **Queue replay drifts.** Queue admission stores all resolved settings and
   options. Starting or reloading a queued item after settings or presets
   change must keep its enqueue-time request.
6. **Invalid requests bypass envelopes.** Wrong-shaped URL/options payloads,
   unsafe URLs, and disallowed paths return the existing structured IPC error
   envelope rather than a Tauri deserialization rejection or a started job.
7. **Validation is weakened by consolidation.** URL and output path
   allow-lists, preset value validation, and lenient persisted settings/queue
   imports remain in force.
8. **Queue execution semantics change.** Queue ordering, duplicate handling,
   cancellation, and one-at-a-time execution remain unchanged.
9. **Stale renderer copy of a preset.** The renderer caches `downloadPresets`,
   and Rust can hold a newer stored value than that cache. Apply and every
   request must take preset values from `resolve_download_options`, never from
   the cached preset object. Apply writes Rust's resolved values into the
   controls, so the cache is not read for values at all.
10. **A copied value is sent as explicit.** After Apply, a control still holding
    the value Apply copied in must not be sent. Otherwise a later stored change
    to the preset is hidden by a stale on-screen value. Only controls changed
    after Apply are explicit. Exception: the video and audio format dropdowns
    hold URL-specific choices, so whatever they show for the current URL is
    always explicit, even when Apply put it there. The user must get exactly
    what the dropdowns show, and a URL switch during a save must not change the
    formats a request was built with (round-3 checks
    `download-uses-current-url-formats` and
    `manual-format-snapshot-survives-url-switch-during-save`).
11. **An on-screen change after Apply loses to the preset.** Apply copies the preset
    into the settings, so for an applied preset the settings decide every option
    they hold.
12. **Preset deleted or edited after selection.** A deleted preset id is refused or
    dropped by Rust. An edit of an applied preset changes no option the settings
    hold until Apply runs again; the preset still supplies its label.
13. **Summary, manual Download, and queue add disagree.** All three send the same
    screen source, and Rust resolves it once. The queued request must equal what
    `describe_submission` answers for the summary's source.

## E2E acceptance

The native scenario resolves the same preset/overrides through manual and
queue admission, checks explicit `false`, inherited `null`, and the visible
playlist `current` override, rejects invalid payloads through the IPC
envelope, then changes settings before replaying a queued item and verifies
its completion still carries the enqueue-time snapshot. The existing E2E
runner report under `e2e/artifacts/` is the repeatable evidence.

The WebdriverIO scenario `lets the settings decide for an applied preset`
applies a preset, changes its stored value through the backend, and checks that
the effective-options summary and a queued request both keep the applied value
and carry the preset's name, with no copied values sent. After a second Apply
both take the new value.

## Preset preview without a URL

| #   | Failure mode                                                                                | Required behavior                                                                                                                         |
| --- | ------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | Apply sends a placeholder URL to `resolve_download_options`.                                | Apply calls `resolve_preset_options` with only a preset id. No request sent by Apply carries a URL, including `example.com`.              |
| 2   | An unknown or deleted preset id resolves silently to plain settings.                        | `resolve_preset_options` returns a `VALIDATION_ERROR` envelope. Apply reports failure and leaves the controls unchanged.                  |
| 3   | A malformed payload (not an object, missing or non-string `presetId`) rejects inside Tauri. | The command returns the structured error envelope and starts nothing.                                                                     |
| 4   | The URL-less preview computes precedence differently from a real request.                   | Both call `layer_candidate`, so for the same settings and preset the preview values equal the preset layer of `resolve_download_options`. |
| 5   | Apply reads the renderer's cached preset instead of the stored one.                         | The backend resolves the id from stored settings; the cached preset object is not read for values.                                        |
| 6   | Skipping URL validation for the preview weakens `resolve_download_options`.                 | `resolve_download_options` still returns `INVALID_URL` for a missing or invalid URL. Only the preview path skips the URL.                 |
| 7   | Preview has side effects.                                                                   | The preview only resolves values. It adds no queue item and starts no download.                                                           |

E2E acceptance: the WebdriverIO scenario `preset preview takes no URL and shows
backend values` records the renderer's calls during Apply and checks that the
command received only the preset id, with no call carrying `example.com`. It
checks that the controls show the preset values, that the URL-less preview
equals the URL-validated resolution for the same preset, that an unknown id
and a malformed payload return the `VALIDATION_ERROR` envelope, and that no
queue item was added.

## Manual download start: stored FFmpeg path and pending settings save

Round 5.1 renderer findings F4 to F5 (`src/engine/bind/download.ts`).

| #   | Failure mode                                                                                                                                                 | Required behavior                                                                                                                                  |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | The manual Download request sends the stored `ffmpegPath` after that file was removed. Rust refuses it with `ffmpegPath does not exist.` and nothing starts. | The manual request omits `ffmpegPath`. Rust falls back to the stored setting, then to the bundled FFmpeg, and the download starts.                 |
| 2   | Removing `ffmpegPath` from the request drops other request fields (`outputPath`, resolved overrides).                                                        | The request still carries `url`, `outputPath` when a folder is set, and the same resolved overrides as before.                                     |
| 3   | The fix clears the stored `ffmpegPath` to make the request pass.                                                                                             | The stored value is untouched. The settings loader keeps a stale path on purpose (`settings.rs`), so the value on disk is unchanged after a start. |
| 4   | With "Ask where to save" off and no folder, a toggle changed just before Download is not yet saved when `submit_download` reads settings.                    | The submission carries a settings ticket and Rust waits for that edit. The started download uses the changed value.                                |
| 5   | A failed save is ignored and the download starts anyway.                                                                                                     | Rust refuses the submission. The button returns to idle with the save error and nothing starts.                                                    |
| 6   | A cancelled folder dialog loses the pending edit.                                                                                                            | The edit is saved on its own, whatever the dialog answers.                                                                                         |
| 7   | `downloadFolder` is assigned, or `updateUIFromSettings` runs, when no folder was chosen.                                                                     | `downloadFolder` assignment and `updateUIFromSettings` run only when `savePath` is set.                                                            |

E2E acceptance:

- `manual download starts with a stored FFmpeg path that no longer exists`
  saves a real FFmpeg-named file as `ffmpegPath`, reloads so the renderer holds
  it, deletes the file, and starts a manual download. The recorded
  `submitDownload` request has no `ffmpegPath` key, the reply is `started`, and
  the saved `ffmpegPath` is still the stored value.
- `manual download flushes a pending toggle with no save folder` sets
  `askDownloadLocation` off and `downloadFolder` empty, turns `convertEnabled`
  on and clicks Download in the same script turn. The reply is `started` with
  `expectConvert: true`, so the started download used the edit.

## Update Ready modal copy

Round 5.1 renderer finding F6 (`src/engine/updater-ui.ts`).

| #   | Failure mode                                                                                                 | Required behavior                                                                                                 |
| --- | ------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------- |
| 1   | The modal says the update installs on restart. Only Restart Now installs it, so quitting discards the bytes. | The message says that Restart Now installs the version, and that quitting makes ROSI download it again next time. |
| 2   | The version is missing or wrong in the message.                                                              | The message names `data.version`.                                                                                 |
| 3   | The title or the button labels change.                                                                       | `Update Ready!`, `Restart Now`, and `Later` stay as they are. E2E and `renderer-dom-checks` match them.           |
| 4   | The modal key or the candidate guard changes.                                                                | `key: 'updater-downloaded'` and the `candidateId` check in Restart Now stay as they are.                          |

E2E acceptance: no scenario in this spec covers F6. It is a copy change in
`updater-ui.ts`, and `e2e/renderer-dom-checks/updater.cjs` is outside this
change set. The manager may add a check there that the modal message contains
the version and "Restart Now", and does not contain "will be installed when you
restart".

## Beta.3 wave 2: audioOnly with an explicit format ID, progress flags, GPU log

Covered by `audio-and-progress.spec.js` (WebdriverIO pass, this area).

Explicit format ID (command_builders.rs): `audioFormat` is the yt-dlp format ID.
`audioOutputFormat` is the extraction format. When `audioOnly` is set with no
video selector, the extraction arguments (`-x --audio-format ...`) are added
whether or not an explicit format ID was given. Before this change, an explicit
ID skipped the extraction. The format ID is taken from a real listing
(`getFormats`), not guessed.

1. `audioOnly` with an explicit format ID and `audioOutputFormat: "mp3"`: the
   download succeeds and the output is an MP3 stream (header check). Check.
2. `audioOnly` with an explicit ID but no output format: falls back to MP3
   (the builder's default). NOT run: the output-format default is covered by
   the main audio-extract scenario with no explicit ID.
3. An explicit ID that is not in the listing: yt-dlp refuses the selector.
   NOT run; the spec uses only an ID from the listing.
4. A video selector with `audioOnly`: no extraction is added (`video.is_none()`
   guard). NOT run.

Job progress flags (progress.rs, downloader.rs `plan`): `expectConvert` is
`convertEnabled`, and `expectMerge` is `!audioOnly && (bestQuality ||
advancedOptions)`. The spec subscribes to `job-progress` for three requests:
a plain download (both flags false), an MP3 conversion (expectConvert true,
expectMerge false), and an audio extraction (both false: extraction is yt-dlp's
`-x`, not a conversion). Check: every event for the request carries the flags
its request implies. Events from the previous request are not in the window: the
spec waits for the activity entry and for a short settle.

A `expectMerge: true` case (a merged best-quality download) is NOT run: the
test host's media server serves one file per URL, so no merge occurs.

GPU log (gpu.rs, conversion.rs): the "Using GPU acceleration" status is sent
through the `progress` event, not the log file, only when the attempt really
encodes with a GPU encoder. For MP3 and M4A conversions (audio-only targets with
no video encoder) and GPU acceleration on, the status must not appear. Check:
no `progress` message during the MP3 or M4A conversion contains "GPU".

1. Stream-copy conversions (a video target that is copied): NOT run as a
   separate case. The copy target depends on the source codecs, and the
   M4A/MP3 cases cover the requirement that matters here.
2. A positive control (a real GPU encode that does log the status): NOT run.
   On this macOS host the status depends on the VideoToolbox encoder, which the
   spec does not force; an absent status there would not prove the control.
3. Windows and Linux GPU detection: not run here.

- W8. A custom audio ID can lead to a video-container conversion with no mapped video. Exercise plain and cover-art audio in download-process.spec.js with the forced hardware-encoder failure marker. Both must succeed without the marker or GPU feedback. A real video must still exercise the hardware fallback.

## Subtitle tracks that are not captions (5.2 Beta 2 audit DL-3)

Written before the repair. Spec: `subtitle-tracks.spec.js`. A page with a real
video lists its tracks with `srclang`, which yt-dlp uses as the language.

- The language `all`, or a pattern such as `.*`, also selects YouTube chat
  replay. The track must not be requested, and the video and its captions must
  be saved. A plain language list must reach yt-dlp unchanged.
- Another text track (JSON, and DFXP or XML with an output that cannot hold
  subtitles) stays in staging after a clean exit, and the finished job is
  reported as failed. Require success, the track beside the video under the
  name of the video, and no staging folder. Check a plain download and a
  conversion.
- A track that yt-dlp cannot save must still fail the job. That is a separate
  decision and is not changed here.
- A published track must never replace a file that is already there.
