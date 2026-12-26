# Typed request, preset, settings-patch and metadata failure modes

An older Audio preset may carry both a video ID and an audio ID. Preview,
manual resolution and queue admission must all discard the stale video ID
while preserving the audio ID, codec and other fields. A switch to another
profile must still honor that profile's explicit format selection.

Activity must parse a syntactically valid tool path without probing an old
mount at startup. A wrong basename or type must still be discarded. Replay
the restored record against the local media server. Require a successful
transfer using the default tool, the stored output folder and the normalized
profile once the previous tool no longer exists.

Rust moved download requests, presets, settings patches and yt-dlp metadata
from string-keyed JSON to typed structs. Nothing observable may change: the
same inputs are accepted and refused, with the same codes, message text, field
precedence, error order and persisted JSON.

Checks are the `it` titles in `typed-requests.spec.js`, and in
`typed-stored.spec.js` for persisted rows. The expected values
were recorded against the Value-based code before the conversion.

| #   | How behavior could change                                                                                                        | Check                                                          |
| --- | -------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------- |
| 1   | A payload that is not an object (`[]`, string, number, boolean, `null`) is accepted, or Tauri rejects the argument               | `refuses non-object payloads`                                  |
| 2   | A wrongly typed field gets another field's message, a generic one, or is treated as absent                                       | `words each request field refusal`                             |
| 3   | A value of the right type but outside its allow-list, empty, blank, too long or malformed is accepted or worded differently      | `words each request field refusal`                             |
| 4   | With several bad fields another one is reported first                                                                            | `reports request errors in one order`                          |
| 5   | `null` differs from an absent field                                                                                              | `treats null as absent`                                        |
| 6   | Strings are trimmed (or no longer trimmed) differently: URL, format IDs, paths, browser, languages, preset ID and name           | `normalizes request strings`                                   |
| 7   | Unknown keys refuse a payload or reach the resolved request                                                                      | `ignores unknown keys`                                         |
| 8   | Integer, fractional, huge or string playlist bounds are read differently                                                         | `reads playlist shapes and numbers`                            |
| 9   | Precedence changes: settings < preset < explicit non-null value < forced queue URL; explicit `false` must survive                | `layers settings, preset, overrides`                           |
| 10  | A different profile keeps the preset's mode flags or format IDs, or the same, `null` or wrongly typed profile drops them         | `layers settings, preset, overrides`                           |
| 11  | A legacy `profileEnabled: false` stops meaning compatible in stored rows, or starts to apply to well-typed command payloads      | `keeps the legacy profile flag`, `reads stored rows leniently` |
| 12  | The URL-less preset preview resolves other values, or refuses another input                                                      | `previews a preset without a URL`                              |
| 13  | `add_to_queue` accepts non-object options, words them differently, stores another snapshot, or lets `url` in options win         | `queues with the same rules`                                   |
| 14  | A stored queue row keeps a stale `ffmpegPath` (the item fails) or the whole stored request is discarded                          | `drops a stale stored ffmpegPath`                              |
| 15  | A settings patch refuses other keys, other text, another order, or one bad key blocks the good ones                              | `refuses settings one field at a time`                         |
| 16  | An unchanged stored value that is invalid now (a deleted FFmpeg) is validated and reported again                                 | `does not revalidate stored values`                            |
| 17  | An accepted field is validated but not written, written to another key, or skips the normalization of derived and cleaned values | `saves every accepted setting`                                 |
| 18  | Preset list rules change: duplicate IDs, names that differ only in case, per-entry order, field types                            | `validates the preset list`                                    |
| 19  | The update channel change no longer persists                                                                                     | `persists the update channel`                                  |
| 20  | Format metadata with a wrongly typed field fails the document, or the field is no longer treated as absent                       | `parses odd format metadata`                                   |
| 21  | A codec that is missing, `null`, empty, `none` or not a string changes stream kind                                               | `parses odd format metadata`                                   |
| 22  | Integer, fractional, negative, huge or string sizes, dimensions and frame rates are read differently                             | `parses odd format metadata`                                   |
| 23  | A repeated key refuses the document, or the first value wins                                                                     | both metadata checks                                           |
| 24  | Preview metadata with wrong types changes title, uploader, thumbnail, counts or playlist detection                               | `parses odd preview metadata`                                  |
| 25  | A document that is not JSON, not an object, or holds an unpaired surrogate is accepted or worded differently                     | both metadata checks                                           |

## Notes

- Metadata cases use an E2E-only stand-in for yt-dlp's `-J` output: a URL with
  `rosi-e2e-metadata-fixture=1` reads `e2e-metadata-fixture.json` from the data
  folder and hands it to the same parsers. No real extractor emits these shapes.
  The thumbnail is returned as the parsed URL, before it is fetched.
- Queue rows and activity records share `normalize_stored_request`, and are read
  at startup only. The `after` hook of `typed-requests.spec.js` seeds the
  activity file and `typed-stored.spec.js`, the next spec file in this area's
  pass, reads it back from a new app. Run the two together when selecting them
  by hand. A queue file cannot be seeded this way, because shutdown saves it
  again; check 14 covers the queue's own use of the function.
- A command payload whose known fields are all well typed loses
  `profileEnabled` before validation, because the command input type has no such
  field. That is existing behavior and is pinned, not changed.
- The renderer cannot send `1.0` as distinct from `1`, so float against integer
  is checked through metadata fixtures only.
