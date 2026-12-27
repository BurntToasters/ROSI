# Lookup context: failure modes

`look_up_formats` and `look_up_video` let Rust decide the cookies, the playlist
mode, whether a cached preview may be shown and whether the click's settings are
saved (`src-tauri/src/media_info.rs`, `src-tauri/src/preview_cache.rs`). This
list was written before the code.

Spec: `lookup-context.spec.js`, run by `run.mjs`. Each row names its check, the
observation the spec writes into `lookup-context.observations.json`. "Review"
means no scenario can provoke the failure without a seam the suite does not
have.

Seams (E2E builds only): `ROSI_E2E_YTDLP_ARGS_LOG` records each yt-dlp argument
list and stops before yt-dlp starts, under the labels `get_formats` and
`get_video_info`;
`?rosi-e2e-metadata-fixture=1` answers from `e2e-metadata-fixture.json`;
`e2e-settings-save.json` slows or fails the next `update_settings`; and
`e2e-preview-cache-clock.json` (`{"advanceMs": n}`) moves the preview cache's
clock forward.

## Settings behind the click

| Failure                                                                            | Check                                                                                   |
| ---------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| Cookies were turned off but the lookup still sends them                            | `cookies-off-edit-reaches-lookups`                                                      |
| The lookup reads the settings from before the edit                                 | same: the file still holds the old value when the lookups start                         |
| A refused proxy edit is followed by a lookup under the old ticket                  | `refused-proxy-edit-blocks-lookup`                                                      |
| The edit failed to save, or the ticket belongs to another window                   | `unsaved-edit-blocks-lookup`                                                            |
| A damaged settings file lets a lookup run with defaults, or shows a cached preview | `damaged-settings-block-lookup`                                                         |
| A newer ROSI's settings file is read as this version's                             | `newer-settings-block-lookup`                                                           |
| A refusal carries no reason, or the wrong one                                      | every refusal above, and `missing-preset-is-refused`                                    |
| The lookup loads the settings a second time and sees a later change                | Review: `lookup_options` hands on the barrier's value, and the shared fetch receives it |
| The barrier blocks an async runtime thread, the coordinator or the session owner   | Review: both commands call it inside `run_blocking`                                     |

## Options

| Failure                                                                                         | Check                               |
| ----------------------------------------------------------------------------------------------- | ----------------------------------- |
| A missing preset is ignored and the lookup runs with the saved settings                         | `missing-preset-is-refused`         |
| Rust picks another playlist mode than the renderer's URL rule (`list`, `/playlist` in any case) | `playlist-mode-follows-url`         |
| A malformed ticket, URL or `cache` starts a lookup                                              | `malformed-arguments-start-nothing` |

## Cancellation

| Failure                                                                   | Check                                                  |
| ------------------------------------------------------------------------- | ------------------------------------------------------ |
| Cancel during the barrier wait is lost, and yt-dlp starts afterwards      | `cancel-during-barrier-wait`                           |
| Cancel arrives before the process starts and it starts anyway             | same: the cancel lands before any argument list exists |
| A newer lookup does not replace an older one, waiting or not              | `newer-lookup-replaces-older`                          |
| `cache: "only"` starts a process, or cancels the running lookup           | `cache-only-is-passive`                                |

## Preview cache

| Failure                                                                | Check                                                                                                                                                                                  |
| ---------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A repeat lookup fetches again, or `refresh` returns the old entry      | `cache-reuse-and-refresh`                                                                                                                                                              |
| A preview is shown after a cookie or proxy change                      | `cache-keyed-by-cookies-and-proxy`                                                                                                                                                     |
| The browser choice splits the cache although the cookie hook is off    | same                                                                                                                                                                                   |
| A preview is shown after a preset change that alters the lookup        | Presets hold no cookie, proxy or playlist-mode input of a lookup, so `missing-preset-is-refused` checks that a cached preview is kept for a saved preset and refused for a missing one |
| A preview for one playlist mode is shown for another                   | Review: the mode is part of the key, and it is derived from the URL, which is part of the key too                                                                                      |
| A changed privacy epoch keeps old entries                              | `privacy-epoch-clears-cache`                                                                                                                                                           |
| A lookup that started under an older epoch stores into the newer cache | Review: `put` drops an entry whose epoch is behind                                                                                                                                     |
| A failed lookup is stored                                              | `failed-lookup-is-not-cached`                                                                                                                                                          |
| A cancelled lookup is stored without its thumbnail                     | Review: `run_reserved_with` answers `Cancelled` for a replaced or cancelled run, and only a success is stored                                                                          |
| An entry outlives 10 minutes                                           | `cache-expires-after-ten-minutes`                                                                                                                                                      |
| The cache grows past 20 entries, or evicts a newer one first           | `cache-holds-twenty-entries`                                                                                                                                                           |
| The strings held pass 16 MiB, or one oversize entry empties the cache  | `cache-bounded-by-bytes`                                                                                                                                                               |
| The lock is held during a lookup                                       | Review: `get` and `put` are the only lock users, and neither calls out                                                                                                                 |

## Credentials

| Failure                                                                                                        | Check                                                 |
| -------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------- |
| A proxy with credentials, written into the file by hand, appears in a reply, the captured arguments or the log | `proxy-credentials-stay-private`                      |
| A cache key is logged or returned                                                                              | Review: `Key` derives neither `Debug` nor `Serialize` |

## Beta 2 regression coverage

- L5. A cancel that arrives before reservation must retire that sequence.
  A late cancel or reservation for the earlier sequence must leave the replacement
  running. Exercise both commands with deliberately reordered IPC while the
  replacement waits for a save. Inspect captured URLs, results and error codes.
  An old window cannot cancel a new window's request with the same sequence.
- L6. Two links in one input can parse as a single URL. Both single-target
  commands must refuse the field before reaching the extractor.
- L7. Switching from one active cookie or proxy context to another, then back,
  must produce a miss even if nothing was looked up in between. Editing a
  dormant browser choice leaves the effective context unchanged. A late
  success from before the change must never repopulate the cache.
- L2, L8. In preview-cookies.spec.js, a late playlist reveal must show the
  selected preset's range and agree with the summary and same-link queue.
  Refresh preserves an explicit choice. Changing URL resets both range
  fields for a known or truncated count.
- L3, L6. Completed discovery must drop choices, options and the combined
  stream constraint after a route change. Batch actions must ignore format
  controls and return to normal for a single URL.
- L4. With the save held, Cancel Preview or Hide Preview must not be
  followed by a deferred lookup. Explicit retry must remain available.
- L9, L2. Import changes privacy and the download profile while the URL stays
  unchanged. The reply must carry the adopted settings and the new preview
  and summary must use them regardless of event order.
- P2. During a delayed settings write, typing many valid prefixes must bound
  concurrent cache probes and retire all obsolete targets. Preserve the
  original ticket and show the final title.
- Harness. One save can release two lookups at the same moment. If the argument
  log writes a line and its newline separately, the two records can share a line
  and the spec cannot parse it. Append each record in a single write.
