# Submit path: failure inventory

One Rust path (`submit_download`, `describe_submission`, `cancel_download` with
a request ID) takes a click to a running download or a queued link. Written
before the code. Each row is a way it could fail and the spec that would catch
it: S = `submit.spec.js`, D = `dialog.spec.js`, C = `cancel.spec.js`.

## Payload

| ID  | Failure                                                                      | Spec |
| --- | ---------------------------------------------------------------------------- | ---- |
| P1  | A malformed payload is answered with a `refused` reply or rejects the invoke | S    |
| P2  | A request ID that is empty, too long or has other characters is accepted     | S    |
| P3  | An activity source with action `queue` is accepted                           | S    |

## Refusals

| ID  | Failure                                                                    | Spec |
| --- | -------------------------------------------------------------------------- | ---- |
| R1  | A stale or unsaved settings ticket still starts (`settings`)               | S    |
| R2  | Empty text is not refused as `empty`                                       | S    |
| R3  | A bad or private link is not refused as `url` with the renderer's sentence | S    |
| R4  | A queue add with no usable link is not `links`, or hides the ignored count | S    |
| R5  | An invalid playlist range starts a download or queues the main link        | S    |
| R6  | A deleted preset ID is not refused as `preset`                             | S    |
| R7  | Custom mode with no chosen format starts a download (`format`)             | S    |
| R8  | A queue add is refused for a missing format                                | S    |
| R9  | A running queue lets a manual download start (`queueRunning`)              | S    |
| R10 | A second submit replaces a running manual download (`downloadRunning`)     | S    |
| R11 | An unknown activity ID is not `notFound`                                   | S    |
| R12 | A backend error loses its message (`failed`)                               | S    |
| R13 | A refused submission still writes an activity record or queue row          | S    |

## Links, screen choices and presets

| ID  | Failure                                                                     | Spec |
| --- | --------------------------------------------------------------------------- | ---- |
| L1  | A pasted batch is downloaded as one URL instead of queued                   | S    |
| L2  | A batch with one usable link and one refused link is downloaded, not queued | S    |
| L3  | Screen formats or playlist apply to a link that is not the main link        | S    |
| L4  | The main link with a fragment loses its formats and playlist in a queue add | S    |
| L5  | Screen formats apply outside Custom mode or when the pickers list nothing   | S    |
| L6  | An unapplied preset is overridden by the saved settings                     | S    |
| L7  | An applied preset overrides a setting edited after Apply                    | S    |
| L8  | An applied preset loses its label, formats or playlist                      | S    |
| L9  | A format the user cleared comes back from the preset                        | S    |
| L10 | `describe_submission` differs from what submit runs, or has a side effect   | S    |

## Folder dialog

| ID  | Failure                                                               | Spec |
| --- | --------------------------------------------------------------------- | ---- |
| F1  | With ask off a dialog opens, or the saved folder is not used          | D    |
| F2  | With ask on the picked folder is not used, or is saved to settings    | D    |
| F3  | A dismissed dialog starts or queues anything                          | D    |
| F4  | A refused folder is used, or no message is shown                      | D    |
| F5  | A dialog that could not open reads as dismissed                       | D    |
| F6  | A proxy edit refused while the dialog is open does not stop the start | D    |
| F7  | A queue started while the dialog is open does not stop the start      | D    |
| F8  | A batch opens one dialog per link                                     | D    |
| F9  | A dialog opens for a request that will be refused anyway              | D    |
| F10 | The old `select_download_location` command ignores the answer file    | D    |

## Activity replay

| ID  | Failure                                                                 | Spec |
| --- | ----------------------------------------------------------------------- | ---- |
| A1  | A replay after the preset was deleted is refused or changes its options | D    |
| A2  | With ask off the stored folder is not used first                        | D    |
| A3  | With ask on the picked folder is not used                               | D    |

## Request IDs and cancel

| ID  | Failure                                                                                                                                                                                                                                           | Spec |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---- |
| C1  | A cancel during the barrier wait is lost                                                                                                                                                                                                          | C    |
| C2  | A cancel while the dialog is open is lost                                                                                                                                                                                                         | C    |
| C3  | A cancel sent right after the call is lost, or yields two outcomes                                                                                                                                                                                | C    |
| C4  | A cancel after the start leaves yt-dlp running or records no or two outcomes                                                                                                                                                                      | C    |
| C5  | A cancel for request A stops request B                                                                                                                                                                                                            | C    |
| C6  | A cancel for an unknown ID changes something                                                                                                                                                                                                      | C    |
| C7  | A cancelled queue add is still admitted                                                                                                                                                                                                           | C    |
| C8  | Events lack the request ID, or the activity or queue file stores it                                                                                                                                                                               | C    |
| C9  | A new submit after a cancel is refused while the old session is shutting down                                                                                                                                                                     | C    |
| C10 | An unrelated process containing barrier or m=next- is mistaken for a surviving download. Keep a decoy running for the barrier case. Require each started yt-dlp to carry the exact per-request test URL, and never print unrelated command lines. | C    |

## Notifications

N = `notify.spec.js`. Text rules that yt-dlp cannot be made to produce on demand
go through the E2E entry of `e2e_notifications`, which runs the same function as
a finished session.

| ID  | Failure                                                                     | Spec |
| --- | --------------------------------------------------------------------------- | ---- |
| N1  | A manual success sends nothing, twice, or without the saved file name       | N    |
| N2  | A success without a path does not say the download finished                 | N    |
| N3  | A manual failure sends nothing, twice, or without the reason                | N    |
| N4  | A long reason is not cut to 160 characters ending in an ellipsis            | N    |
| N5  | A multi-line reason sends more than its first non-empty line                | N    |
| N6  | A multi-byte reason is cut by bytes                                         | N    |
| N7  | An empty error ignores the status message, or both empty send an empty body | N    |
| N8  | A cancelled download notifies                                               | N    |
| N9  | The setting is off and something is still sent                              | N    |
| N10 | A drained queue sends nothing, one per item, or wrong counts                | N    |
| N11 | Items finished by an earlier run are counted again                          | N    |
| N12 | An item retried inside a run counts twice                                   | N    |
| N13 | A cancelled, cleared or stopped run notifies                                | N    |
| N14 | A paused run notifies, or its outcomes join the next run                    | N    |
| N15 | A refused cancel suppresses the drain notification                          | N    |
| N16 | A queue item also sends the manual download text                            | N    |

## Activity rows

W = `rows.spec.js`.

| ID  | Failure                                                                      | Spec |
| --- | ---------------------------------------------------------------------------- | ---- |
| W1  | Rows differ from entries in count or order, or a change event lacks them     | W    |
| W2  | A class is wrong, above all a partly saved failure                           | W    |
| W3  | A retained original listed as output and failure counts twice                | W    |
| W4  | A title skips a fallback step or keeps percent escapes                       | W    |
| W5  | The host repeats the title                                                   | W    |
| W6  | A number that is not in yt-dlp's HTTP form becomes an error kind             | W    |
| W7  | A reveal path is a failed file, or is offered for a failure with no file set | W    |
| W8  | A real yt-dlp HTTP failure gets no error kind                                | W    |

## Queue item report

| ID  | Failure                                          | Spec |
| --- | ------------------------------------------------ | ---- |
| Q1  | The report keeps a token from a link or an error | W    |
| Q2  | An unknown ID is not the usual IPC error         | W    |

## App info and queue start

| ID  | Failure                                                               | Spec |
| --- | --------------------------------------------------------------------- | ---- |
| I1  | App info disagrees with the build or with the old commands            | W    |
| T1  | An older client, or a ticket before a refused proxy, starts the queue | W    |
| T2  | A current ticket, or no ticket, no longer starts the queue            | W    |

## Not covered by E2E

- The bounded list of remembered IDs dropping its oldest entry: it needs more
  cancels than the list holds, between one submit and its install, and nothing
  observable changes otherwise.
- A native folder dialog that cannot open. The E2E answer file stands in for it.
- A run that drains in the claim step because its pending rows were removed
  between two items. The gap is a few milliseconds.

## Current video on a playlist-only page

A playlist-only extractor can ignore --no-playlist. The default scope must not fetch any media entries, including when the preview is absent or length unknown. Require a clear choice of a range or the full playlist. Check a direct video still downloads once. Count requests, final files and Activity outcomes, including the explicit range and full collection controls.
Check a direct video URL carrying a list and an index. It must still fetch
only that video. Compare the exact published bytes with the selected entries.

## Queue admission, replay and interruption

- A newer schema, refused save, failed save or externally changed proxy during
  row one permits a request for row two. In notify.spec.js two independent
  loopback servers count direct and proxied traffic. The second row must stay
  pending, with the same ID and a visible pause reason. A successful in-app
  proxy edit must send only the next row through that proxy.
- A queue start, retry or Activity replay revives a saved browser permission,
  or silently changes accounts. Capture only the presence of the yt-dlp browser
  option and strip it before launch. Check saved-on/current-off, saved-off,
  changed account and a matching enabled control, preserving the media profile.
- A gap between items looks idle. Hold the runner after publication and check
  the revisioned startup read, Start and Cancel. Pauses must clear the running
  state and must never announce completion.
- Removed results disappear from the summary or remain in the per-ID map.
  Remove and clear finished rows before the last item finishes. Verify bounded
  live IDs and final totals, including a retry replacing an earlier outcome.
- A missing custom FFmpeg blocks an in-memory Activity replay. Remove a
  temporary tool, switch to the default and check the same destination and
  media profile on replay.
- Cancel waits for settings I/O. Hold the settings lock while a slow child is
  active and assert the child exits during the hold and each row is recorded
  exactly once.

## Download folder spelling and conversion history

- D4. Two allowed sibling folders can differ by one final space. Picker,
  saved-default, queued, and replayed downloads must use precisely the named
  directory. Invalid Unicode from the native picker and names that Win32
  would silently redirect must be refused. A whitespace-only setting still
  selects the default. Check Activity and disk, including the empty sibling.
- P6. A conversion can publish two outputs per playlist entry. At 5,000
  and 5,001 entries the full count must survive limiting the detail to 10,000
  paths, even when the last output is stored separately. Revalidate the
  persisted record and compare counts. Retained failed originals must not
  also count as successes.

## Completion privacy (H1–H3)

- An opt-out becomes a send when the final item drains or a manual job finishes
  with damaged settings. Exercise both, plus missing, malformed, future and
  inaccessible settings for failures. Check both directions of a valid toggle.
- A short query or a cut-off fragment is sent in an error notification. Use a
  local unsupported page, check the saved replay URL and the notification, and
  exercise a synthetic first line longer than the OS body limit.
- A clipped URL leaks its suffix in progress, an evicted stderr prefix, the log,
  the queue report or the notification. Feed a line over the 32 KiB limit and
  a series of shorter links over the 100 kB tail limit. Require a harmless final
  error to survive. Keep the source query intact for intentional replay.

## Cancellation, close and renderer replacement

- A cancel received after publication but before owner finalization must win once,
  retain the published file, record Cancelled and send no success notification.
- A cancel during final batch validation, or a close that invalidates a request
  while its folder prompt is outstanding, leaves no late session or rows.
- Reloading during a slow manual job must recover its request ID, current
  session and Cancel control. A missed completion must recover from matching
  idle. Idle or snapshot replies for an earlier job must leave a new job alone.
- A failed event must never synchronously acquire the logging writer on the
  coordinator or owner. Failure injection uses the E2E event sink.

- C5. Queue or describe can accept Activity at the typed boundary even though Rust rejects these combinations. Reorder with either field missing must give a validation envelope, and success with both fields must return explicit null data and the correct order.

## Linux session and portable destinations (T1, T3, T4)

- A second Linux bus can share a profile and sweep a live stage. While a
  loopback transfer is running, start a second native process on a new bus.
  Require a profile refusal, unchanged intermediate inode and queue, and
  the expected final bytes. A stale lock file must have no effect after exit.
  Separately check same-bus focus and forced-exit recovery on installed Linux.
- An imported home folder can be writable inside Flatpak and still disappear
  on exit. Simulate the mount table with a granted XDG folder. An ungranted
  import must prompt before transfer. A revoked destination must pause a
  queued row and prompt for Activity replay. Reject symlinks escaping a grant,
  disabled XDG defaults and missing portal document roots. Confirm host-side
  hashes after exiting an installed sandbox as a separate packaging check.
- A read-write mount can contain a folder whose write permission was revoked.
  Remove write access after saving the destination. Require the folder dialog
  before any staging, then restore permissions during cleanup.
  An existing file in a granted folder must still pass reveal validation.
- Flatpak can mount the document portal at `/run/flatpak/doc` and expose
  `$XDG_RUNTIME_DIR/doc` as a symlink. Checking only the displayed mount path
  rejects valid picks. Exercise both spellings and the older direct runtime
  mount in an isolated Unix profile. Verify imported settings, a manual
  download and replay through the alias, and queued output through the real
  mount. Compare the files with the served bytes and retain their hashes.
- A writable shared mount alone must never authorize a missing document,
  a symlink substituted for the export, a link escaping the export, or an
  alias redirected to another writable mount. Reject a different filesystem
  mounted at the expected portal location, read-only mounts and
  directories without write or search access. Revoking a grant after enqueue
  must leave the row pending and make replay ask again. Refused destinations
  must remain untouched. This fixture does not establish host persistence
  after a real sandbox exits.
- Startup recovery must validate the default destination too. A configured
  path ending in a space must not cause a sweep of its unspaced sibling.
  An unavailable default grant must be left alone.
- On Windows, yt-dlp replaces a trailing dot or any trailing whitespace
  character in each folder name with `#`. A folder ending in a no-break space
  then receives nothing, and the file lands in a new folder beside it. Refuse
  such a folder before staging, also when it is a parent of the chosen one.
  Whitespace inside a name must keep working.
- On Windows, an empty file named ffmpeg.exe can be selected as executable.
  Use a real empty tool directory so the first transfer falls back consistently
  before removing the saved directory and replaying the record.
- A Windows drive prefix with either separator can become relative on Unix.
  Import each spelling with prompting off, then require a folder decision
  before adding a queue item. Preserve native drive paths on Windows.

### Slow warning write during lost completion (P4)

Drop the completion event and hold that warning at the log file while the
writer owns its lock. The session and queue must still answer, including an
old cancellation. Refuse a false pass if the log lock was never held or if
the storage delay expires before the replies. Always release the writer.

## Collections (5.2 Beta 2 audit SUB-1, SUB-2)

Written before the repair. Spec: `playlist-scope.spec.js`. The fixtures are RSS
feeds on the loopback server, because a feed link has no `list=` or `/playlist`
to mark it as a playlist.

- One dead entry makes the preview exit 1, so the playlist choice stays hidden
  and the refusal names controls that are not on screen. Require the choice
  after typing the link, without a request for any entry, and publish the
  healthy entries through Entire playlist and the Download button.
- The preview can fail for another reason. Block the feed for the preview only,
  then require the choice to appear when the download is refused. It must not
  appear if the field holds another link by then, and it must keep the range
  fields usable.
- A single video must still preview as one video, with no playlist choice.
- A queued batch, a row stored by 5.1 and Download Again carry the mode
  `current` and are refused each time. Require the row and the Activity record
  to offer the whole playlist in place of a retry that cannot work. Check that
  the offered action publishes every entry, survives a restart of the queue
  view, and is not offered for other failures.
- A retry must change the playlist mode only. The folder, profile and
  subtitles of the stored request stay as they were.
- A missed completion event is recovered from the live snapshot. The choice
  must appear on that path too.
- A caller must not use the new argument on a row that was not refused as a
  playlist, or together with a replacement folder.

## A linked media folder inside Flatpak (5.2 Beta 2 audit LIFE-5)

Written before the repair. Flatpak recreates a linked Downloads folder as a
link and mounts its target. A home folder below a link (`/home` on some
systems) has the same effect. The mount table then names the real folder.

- The granted folder is refused, so each download asks for a folder. Accept
  the link and the real folder, and check a real file in the target.
- Following the link must not widen the grant. Refuse a target that is not
  mounted, a read-only target, and a mount that names only the link.
- A link inside the granted folder must not lead out of it.
- A media folder that is a link to the home folder is a disabled default and
  grants nothing, also when the home folder is mounted.
- The document portal keeps its own rule: a link in place of an exported
  folder stays refused. The existing portal case covers it.
