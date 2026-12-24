# Renderer actions audit failure modes

Written before the renderer-actions changes. Each row names a way the change
could fail or regress, and the check in `renderer-actions-audit.spec.js` that
must be able to fail for it. The spec drives the real renderer through the E2E
hook and WebDriver clicks. It stubs `api` methods on the shared bridge object,
restores them after every check, and writes a hashed `report.json` under
`e2e/artifacts/v5-fixes-ui-polish/`. Nothing waits on a fixed sleep: every wait
polls a state that the code under test sets.

## Toast durations (F1)

1. **Error toasts keep the 4 s duration.** The helper in `engine/ui-helpers.ts`
   passed `duration = 4000` on every call, so the 8 s default for errors never
   applied. Check `renderer-actions-toast-default-duration`: an error toast
   raised through the helper with no caller duration must stay on screen for at
   least 6 s. A 4 s toast fails the check.
2. **An explicit duration stops working.** A caller that passes `duration`
   must still win. Covered by the existing `rendererModules` toast test with
   `duration: 0`; the helper change only drops the default.

## Download again from the activity list (F3)

3. **A download that starts while Download Again waits on its folder dialog is
   joined or replaced by the replay.** Check `renderer-actions-replay-recheck`:
   with Ask every time on and the dialog slow to answer, another download starts.
   The replay must record nothing, show the wait warning and leave the other
   download running.
4. **A failing folder dialog leaves the button stuck or throws unhandled.**
   Check `renderer-actions-replay-dialog-failure`: the dialog fails, nothing is
   recorded, an error toast appears, and the Download button is not loading.
5. **Replay asks for a folder when the normal path would not, or skips it when
   it would ask.** Check `renderer-actions-replay-ask-setting`: with Ask every
   time off the dialog answer file is left unread and the replay downloads; with
   it on the dialog takes the answer and the file lands in that folder.
6. **Replay starts before pending settings reach disk.** Check
   `renderer-actions-replay-ask-setting`: Ask every time is set on and saved,
   then turned off by a change whose save is delayed. The replay is clicked at
   once and must not open the dialog.
7. **A cancelled dialog starts the download anyway.** Check
   `renderer-actions-replay-ask-setting`: a dismissed dialog leaves the button
   idle and records nothing; the next replay records exactly one download.

## Startup activity fetch (F5)

8. **The startup read overwrites a newer activity event, or its failure is
   silent.** The race needs the fetch to resolve after an event, which the
   stubbed bridge cannot arrange before startup runs. Not covered by E2E for the
   race itself; proven by code review of the `activityUpdatesSeen` guard in
   `engine/bind/activity.ts` and its increment in `engine/bind/backend-events.ts`.
   Check `renderer-actions-activity-startup`: after a renderer reload the sorted
   activity row ids equal the sorted ids from `getDownloadActivity`, so the guard
   does not drop the normal startup read. A non-empty list alone is not enough.

## Preset save and delete (F10)

9. **A failed save keeps the new preset in memory.** Check
   `renderer-actions-preset-rollback`: `updateSettings` fails, the settings store
   holds the same presets as before, the select lists no new option, and the
   status says the preset could not be saved.
10. **A failed delete keeps the preset removed in memory.** Same check: after a
    real save, a failing delete leaves the preset in the store and in the
    select, and the status says it could not be deleted.
11. **A double click submits twice.** Same check: two synchronous `click()`
    calls on Save while `updateSettings` is held produce exactly one
    `updateSettings` call, and the button is disabled during the wait and enabled
    after.

## External links (F11)

12. **A rejected or refused `openExternal` is unhandled or silent.** Check
    `renderer-actions-open-external-failure`: a real `updater-status` error
    event raises the Update Error prompt (the same route `dialogs.spec.js`
    uses). With `openExternal` stubbed to reject, then to return `ok: false`,
    a click on Get Latest Version must leave the page with no unhandled
    rejection and show the error toast "Could not open the ROSI website.". The
    Deno and Microsoft Store buttons use the same helper but their dialogs are
    not reachable on Windows E2E; that part is proven by code review of
    `openExternalLink` callers in `engine/deno.ts` and `engine/updater-ui.ts`.

## Shared formatting helpers (F13)

13. **`formatBytes` prints `NaN undefined` for bad input.** One helper in
    `modules/format.ts` serves the activity list, the queue, the stats dialog
    and the update progress text. Check `renderer-actions-format-helpers`:
    `getStats` stubbed with a `NaN` total makes the Download Statistics dialog
    show neither `NaN` nor `undefined`, and a valid total still reads
    `1.5 KB` for 1536 bytes. The unit-level shape stays covered by the existing
    `rendererModules` test through `modules/downloads`.
14. **Dropping a second copy changes the queue row.** The queue row now uses the
    shared helper. Check `renderer-actions-format-helpers`: a queued item row
    still shows its host in the `Remove <host> from queue` label.
15. **A removed `lastDownloadedFilePath` breaks a reader.** Typecheck covers it;
    no runtime reader exists.

## Download again through submit_download (batch 6)

Rust opens the folder dialog for a replay, so the checks above answer it with
`e2e-folder-dialog.json` and read what was recorded.

16. **Download Again skips the queue rule.** Check
    `renderer-actions-replay-recheck`: while a queue item downloads, Download
    Again starts nothing, the readiness line says why, the queue item keeps
    downloading and its progress bar stays visible.
17. **Download Again skips the folder rule.** Rows 5 and 7.

## Starting the queue from its button

18. **The Start click lands on a disabled button and nothing happens.** Start is
    enabled only once the queue update is drawn. `startQueueFromButton` clicks
    once, after the button is enabled.
19. **A start that was never accepted is reported as a missing process.** The
    helper fails within 15 s with the button's disabled state, the queue status
    text, the toast shown since the click and the queue rows. It does not click
    again, so a refusal fails the case.
20. **An older status text reads as this start's success.** The status line and
    the toasts seen so far are set aside in the same page turn as the click.
21. **The queue start runs into the manual session cancelled just before.** A
    gone process does not show that the session ended. Check
    `renderer-actions-replay-recheck`: the Cancelled activity row of that
    download, written after the session is released, is on screen first.
