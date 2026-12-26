# Settings view: failure modes

The renderer shows an edit at once, sends edits to Rust one at a time and applies
the replies (`src/engine/settings-store.ts`). Rust's own rules are covered by
`../persistence/settings-authority.failure-modes.md`. Checks in quotes are `it`
titles; a title without a file name is in `settings-view.spec.js`. "Review"
means no scenario can provoke the failure without a seam this suite does not
have.

## Order

| Failure                                                                                              | Check                                                               |
| ---------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| An edit made while another is in flight is lost, or sent as its own write instead of being combined  | "combines edits made during a slow save and loses none"             |
| A second edit is sent before the first is answered and Rust refuses its `seq`                        | same                                                                |
| Convert off then on during a slow save is sent as one change, so the keep-original reset is skipped  | "keeps originals when Convert goes off and on during a slow save"   |
| The event for an own edit arrives before the reply and drops the edits still waiting from the screen | "keeps every newer value on screen while replies and events arrive" |
| A reply older than an event puts an older value back                                                 | same (Review for the exact arrival order)                           |
| A renderer reload during a save lets the old save overwrite a newer edit                             | "cannot let a save from before a reload overwrite a newer edit"     |

## Failed, refused and dropped edits

| Failure                                                                                      | Check                                                                                                                                                                         |
| -------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A later snapshot overwrites a failed edit on screen                                          | "keeps a failed edit over another writer and sends it with the next edit"                                                                                                     |
| A failed edit is never sent again                                                            | same, "retries a failed profile change and follows the profile"; `ui-polish.spec.js` "shows settings save failure and supports a successful retry"                            |
| Convert on is sent together with a failed Convert off, so the keep-original reset is skipped | "keeps originals when Convert goes back on after a failed off"                                                                                                                |
| A refused value stays in its control because a later edit had already changed the view       | `settings-feedback.spec.js` "settles waiters from the refused proxy value"                                                                                                    |
| A refused value stays visible, or takes the other keys with it                               | "shows a refused value's stored value and saves the other keys"; `state-updater.spec.js` "preserves a newer refused-field edit across save and settings reads"                |
| A failed preset save or delete leaves the list changed, or is sent again later               | "drops a failed preset and shows the refusal for a full list"; `renderer-actions-audit.spec.js` "rolls back a failed preset save or delete and ignores a double click"        |
| A refused preset save shows no reason                                                        | "drops a failed preset and shows the refusal for a full list"                                                                                                                 |
| A failed wizard save leaves skipped or chosen values behind, or the previewed theme          | "keeps values when setup cannot be saved"; `settings-close-audit.spec.js` "restores the wizard controls when the skip fails"                                                  |
| A newer ROSI's file blocks close, or the edit disappears from the screen                     | `settings-close-audit.spec.js` "shows the save error at close at once and keeps the close handshake", "reports a failed drain from the save that failed, not an earlier code" |
| A refused or failed cookie or proxy edit lets an action that already started continue        | `settings-feedback.spec.js` privacy scenarios                                                                                                                                 |

## What is on screen

| Failure                                                                                                                              | Check                                                                                                                                                                  |
| ------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A reply overwrites a text field while the user is typing in it                                                                       | "leaves a field the user is typing in alone"                                                                                                                           |
| Controls keep stale derived flags after a profile change (Convert on under Audio Only)                                               | "retries a failed profile change and follows the profile"                                                                                                              |
| Controls, theme or presets keep old values after another writer                                                                      | "keeps a failed edit over another writer and sends it with the next edit", "keeps a pending edit when settings are imported"                                           |
| An import during a pending edit drops the edit, or the edit drops the import                                                         | "keeps a pending edit when settings are imported"                                                                                                                      |
| A cookie or proxy setting changed elsewhere is not reported, or an older action still runs with it                                   | "shows cookie or proxy settings changed elsewhere and refuses older tickets"; `state-updater.spec.js` "keeps backend values the renderer did not change across a save" |
| An import the user confirmed reports its own cookie or proxy values as an error, keeps the old preview, or lets an older ticket pass | "imports a changed proxy without an error and still refuses older tickets"                                                                                             |
| Quietening that import also hides a later change from elsewhere                                                                      | same                                                                                                                                                                   |
| The same channel change reaches the updater twice, or its echo starts a loop                                                         | "writes each channel selection, reset and import only once in user order"                                                                                              |

## Tickets, close and restart

| Failure                                                                                        | Check                                                                                                                                                                                                                   |
| ---------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A ticket names an edit that is never sent, so the barrier waits and fails                      | "names edits still waiting, and a failed one, in the ticket"                                                                                                                                                            |
| A ticket after a failed save does not queue the retry and the barrier stays failed             | same                                                                                                                                                                                                                    |
| A refused preset save hides an earlier failed save, so downloads and window close stay refused | "still repairs a failed save after a refused preset save"                                                                                                                                                               |
| Close finishes while an edit is pending and the value is missing at the next launch            | "holds the window close until a pending edit is stored" (the file is read at the acknowledgement; this folder has no runner that launches twice); `specs/main.spec.js` "flushes pending settings and closes the window" |
| Close proceeds with an edit that failed                                                        | `settings-close-audit.spec.js` "shows the save error at close at once and keeps the close handshake"                                                                                                                    |
| Edits made during the close flush are not saved before the window goes                         | `state-updater.spec.js` "waits for settings changed during an immediate close flush"                                                                                                                                    |
| A media action writes over a damaged settings file                                             | `state-updater.spec.js` "renders the Rust defaults when settings.json is corrupt at startup"                                                                                                                            |
| A ticket taken with no client open can never be valid                                          | Review (`openSettings` cannot be made to fail from a spec)                                                                                                                                                              |
| A startup that could not open settings never saves again                                       | Review (`openSettings` cannot be made to fail from a spec)                                                                                                                                                              |

## Settings, preset and recovery boundaries

- D1. A capacity refusal or failed overwrite can leave a deleting preset selected while clearing its applied state. Compare the checked control, described source, queued request, Activity and both actual output files. Successful overwrites at capacity must work and a delayed response must not undo a newer selection.
- D5. Audio mode can turn conversion off without restoring retention. Change profiles, turn conversion back on, reload and check the published files. An explicit retention choice still takes precedence.
- S1. A failed Application or Browser reset can be replayed by a URL, flush or newer edit while its effects are invisible. Check the saved route, local fixture requests and the next launch. Exercise explicit retry, a second failure and a superseding proxy edit.
- S2. A refusal event can advance the ticket before the reply rolls back the field. Hold the reply after the real event and attempt both preview and submission.
- S3. Empty, unrelated or mistyped JSON can overwrite valid settings. Check exact profile bytes, events, displayed choices and media tickets, then import an older export.
- S4. Malformed, oversized or unavailable settings can overwrite a backup with defaults. Check the backup hash before and after the export refusal.
- S5. A URL-triggered retry of an unsaved edit can replace damaged settings. Check exact damaged bytes and zero fixture requests before restoring and explicitly retrying.
- S6. A delayed channel selection can overwrite a later Application reset via an additional channel command. Exercise both orders and count real writes.
- C1. Unavailable settings can trigger setup. A completed profile restored during Skip or Finish must retain opt-outs, folder policy and exact bytes across reload.
