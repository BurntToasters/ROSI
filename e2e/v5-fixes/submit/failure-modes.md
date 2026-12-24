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

| ID  | Failure                                                                       | Spec |
| --- | ----------------------------------------------------------------------------- | ---- |
| C1  | A cancel during the barrier wait is lost                                      | C    |
| C2  | A cancel while the dialog is open is lost                                     | C    |
| C3  | A cancel sent right after the call is lost, or yields two outcomes            | C    |
| C4  | A cancel after the start leaves yt-dlp running or records no or two outcomes  | C    |
| C5  | A cancel for request A stops request B                                        | C    |
| C6  | A cancel for an unknown ID changes something                                  | C    |
| C7  | A cancelled queue add is still admitted                                       | C    |
| C8  | Events lack the request ID, or the activity or queue file stores it           | C    |
| C9  | A new submit after a cancel is refused while the old session is shutting down | C    |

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
