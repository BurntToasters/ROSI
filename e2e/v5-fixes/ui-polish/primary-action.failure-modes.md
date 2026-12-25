# Primary action failure modes

Written before the primary-action changes. Each row names the way the change
could fail or regress, and the check in `primary-action.spec.js` that must be
able to fail for it. The spec drives the real renderer with typing, clicks and
Enter through WebDriver, and records a hashed `report.json` under
`e2e/artifacts/v5-fixes-ui-polish/`.

## Enter in the URL field (B1)

1. **Enter cancels a running download.** While a manual download runs, the
   Download button is the enabled Cancel control. Enter must not click it.
   Check `primary-action-enter-keeps-download`: yt-dlp is still running and the
   button is still in its loading state 4 s after Enter, and no cancelled
   activity entry appears in that window. The test then stops the run through
   the same Cancel control, and the one activity entry must be `cancelled`.
   The check holds for the full 4 s. It polls every 250 ms, and each poll must
   still show no `cancelDownload` call, no `submitDownload` call, and the loading
   state. A change at any poll fails the row at once.
   Completion is not proven by this check. `slow.mp4` is 32 MB served at 16 KB
   per 250 ms (about 8.5 minutes), so a completion wait would not fit the gate.
   The process check matches the query marker `primary-action=enter` in process
   command lines, not `slow.mp4`, so another run of the same fixture elsewhere
   on the machine cannot satisfy or block it. This relies on yt-dlp's command
   line containing the URL verbatim.
2. **Enter opens the folder after a download.** In the result state
   ("Open File Location") Enter must do nothing. Check
   `primary-action-result-open`: after a UI download completes and the result
   button offers "Open File Location", Enter in the URL field records no
   `openFileLocation` call (the stub's call list stays empty).
3. **Enter during a queue run starts a manual download.** Enter goes through the
   same click path as the button, so the queue rule in row 6 must also apply to
   Enter. Check `primary-action-queue-refusal`: Enter with a single link during a
   queue run starts nothing and shows the reason.
4. **Enter stops validating invalid input.** In the idle disabled state Enter
   must still show the invalid-URL message. The existing `ui-polish.spec.js`
   invalid-URL checks cover this path; this change must not alter it.

## Download during a queue run (B3)

5. **Click clears the console or progress bar before refusing.** The refusal
   must happen before `outputEl` is cleared, before `setButtonLoading`, and
   before `hideProgressBar`. Check `primary-action-queue-refusal`: a console
   sentinel survives the click, the queue progress bar is still visible, and
   nothing starts for the link. The check first lets the automatic preview of
   the typed link finish, because that lookup is also a yt-dlp process with the
   link in its command line.
6. **Refusal has no reason.** The reason must appear in `#downloadReadiness`
   with a `blocked` tone. Check `primary-action-queue-refusal`: the hint is
   visible and names the queue.
7. **Refusal gate blocks queue additions.** A multi-link paste during a queue
   run is a queue add, not a manual download. Check
   `primary-action-queue-refusal`: two links pasted during the run are added to
   the queue.
8. **Gate sticks after the queue ends.** Once no item is downloading, Download
   must start normally. Check `primary-action-queue-refusal`: after the queue is
   cancelled, a click downloads the link.
9. **Stale refusal reason stays visible.** The refusal reason must clear after
   its timeout, unless the readiness summary has rewritten the hint. Check
   `primary-action-queue-refusal`: the reason is gone after the timeout.
10. **Activity "Download again" bypasses the gate.** Replay during a queue run
    must be refused before the console is cleared and before the output
    location is requested. Check `primary-action-queue-refusal`: the reason
    appears, the console sentinel survives, and no new activity entry is made.
    Before the replay click, the hint-write counter is reset, so the wait for a
    refusal write sees this click's write only. The absence checks run after a
    1 s flush window, so a late start would still be seen.

## Result state of the Download button (B9)

11. **Failed open is silent.** A rejected or thrown `openFileLocation` must show
    a message through `revealFileLocation`. Check `primary-action-result-open-failure`:
    after a refused open, the toast text reaches the page.
12. **Open uses the wrong path or the wrong call.** The result action must open
    the completed output path via `openFileLocation`. Check
    `primary-action-result-open`: the recorded path equals the activity entry's
    `outputPath`.
13. **Completion without a path starts a new download.** The "Download complete"
    state must not send `downloadVideo` on click. Check
    `primary-action-result-no-path`: the click sends no request, and the button
    is disabled for that state.
14. **Blur relabels the result button.** Focus leaving the button must keep the
    label and icon of the result state. Check `primary-action-result-open`: the
    label is still "Open File Location" after blur, and the click still opens.
15. **A sync relabels the result button, or typing never clears it.**
    `syncPrimaryActionState` must leave the result state alone. Only
    `clearDownloadResult` (called by a new link being typed) returns the button
    to Download. Check `primary-action-result-open`: the label survives a
    sync that is not a typed edit, and a typed new link returns it to
    "Download" with the download handler.
16. **Result state survives into the next operation.** A download started while a
    result shows (for example, Download again from the activity list) must
    replace the result. Not covered by an E2E check yet: the open-failure check
    only covers a click after expiry, so this row is a known gap to close.
17. **Result clear leaves a stale handler.** When the result expires, the label,
    icon, disabled state, and click handler must all return to the idle
    Download state together. Check `primary-action-result-open-failure`: after the
    timer, the label is "Download" and no open call is recorded on click.

## Copy source (clipboard)

18. **Copy fails when the window is unfocused.** `navigator.clipboard.writeText`
    rejects, and the fallback must copy the URL. Check
    `primary-action-copy-source`: the toast reads "Source link copied." and the
    copied text (read from the textarea during `execCommand('copy')`) equals
    the source URL. The check picks its route from `document.hasFocus()`:
    - `clipboardRoute: "real"` (page focused, foreground runs): the real
      `writeText` and the real `execCommand` run.
    - `clipboardRoute: "recorded-unfocused"` (background runs): for the normal
      copy, `writeText` is replaced for that click only with a recorder that
      stores the text and resolves. The check requires the recorded writes to
      equal `[url]`. For the fallback, `execCommand('copy')` is replaced with a
      recorder that stores the textarea value and returns true. This proves the
      fallback logic (textarea content, success mapping, removal, focus). It
      does not prove the OS clipboard. The real fallback is proven only in
      foreground runs.
      The report records `clipboardRoute` and `pageFocused`.
19. **Fallback failure is reported as success.** If both copy routes fail, the
    toast must say the copy failed. Check `primary-action-copy-source`: with
    both routes refused, the toast reads "Could not copy the source link." This
    check runs on both routes, because it forces both refusals itself.
20. **Fallback leaves a hidden textarea or moves focus.** The temporary textarea
    must be removed, and focus must return to the Copy button. Check
    `primary-action-copy-source`: no textarea remains, and focus is on the row's
    copy action.
21. **Native clipboard path regresses.** When `writeText` works, it must still be
    used. Check `primary-action-copy-source`: the first copy with the API
    available shows "Source link copied.". On the recorded route the recorder
    must receive the URL, so a product that skips `writeText` fails here. The
    recorder hides a failure that only happens with the real clipboard, such as
    a wrong encoding in the OS write. Only foreground runs (`clipboardRoute:
"real"`) prove the real clipboard.

## Check design

22. **The check waits on the activity log for a running download.** Activity is
    written only when a run ends (`downloader.rs` records the completion
    channel's result), so a running download has no entry yet. A wait on the log
    for a slow fixture times out by design. Check
    `primary-action-enter-keeps-download` waits on the yt-dlp process and the
    loading state instead, and then on the entry that the Cancel control writes.
23. **A check passes on leftover state.** The copy check asserts the recorder's
    writes equal `[url]` and that the textarea is gone, so a clipboard left over
    from an earlier scenario, or a textarea left in the page, fails the check.
    `restoreStubs` in `afterEach` and the copy check's own `finally` restore the
    overrides.

## Typed batch intent on the Download button (D1)

24. **Backend dedupe turns "Add N" into a manual download path.** Two
    fragment variants of one link show "Add 2 to Queue", but extraction
    normalizes the fragment away and returns one URL. Check
    `primary-action-batch-typed-intent`: the one normalized URL is queued, no
    download is submitted, no activity entry is written, and the
    field clears after the add.
25. **A failed queue add falls through to the single-download path.** With the
    button showing "Add 2 to Queue" and the queue submission refused, the click
    must report the backend reason, leave the queue empty, keep the typed text
    in the field, and submit no download. Check
    `primary-action-batch-typed-intent`.
26. **All links rejected falls through to the single-download path.** Two
    fragment variants on private hosts still show "Add 2 to Queue". Check
    `primary-action-batch-typed-intent`: the warning says no valid links were
    found, the queue stays empty, and no download starts.

## Async URL paste and drop (D2)

27. **A pending paste overwrites later typing.** Check
    `primary-action-url-input-races`: a held `extractQueueUrls` reply resolves
    after the URL field was typed into, and the typed value remains.
28. **A pending paste refills a cleared field.** Check the same scenario: Clear
    runs while the extraction reply is held, and the field stays empty.
29. **An earlier paste overwrites a later paste.** Check the same scenario: two
    pastes are held, the later reply resolves first, then the earlier reply
    resolves; the later pasted URL remains.
30. **A pending drop overwrites later typing.** Check the same scenario: a held
    drop reply resolves after a typed edit, and the typed value remains.
31. **An earlier drop overwrites a later drop.** Check the same scenario: two
    drops are held, the later reply resolves first, then the earlier reply
    resolves; the later dropped URL remains. The same guard covers a Clear
    during a held drop.

## Pasted and dropped batch intent (H7)

32. **Pasted fragment variants lose their batch.** Extraction normalizes both
    `#t=5` variants to one URL, and writing that one link back turns the
    primary action into a manual Download. Check
    `primary-action-url-input-races`: a held paste reply carrying one URL
    leaves both pasted tokens in the field, the button reads "Add 2 to Queue",
    and a submit re-extracts and queues exactly one normalized URL with no
    `downloadVideo` request.
33. **Dropped fragment variants lose their batch.** Check the same scenario
    with a held `text/uri-list` drop reply that has a comment line: the field
    keeps both tokens, the button reads "Add 2 to Queue", and the submit queues
    one normalized URL.
34. **The rejected count is lost before submit.** A paste or drop with valid
    fragment variants and a private-host token must carry that token to submit,
    where the backend's `rejectedCount` reports "1 ignored as invalid." Check
    `primary-action-url-input-races`: the field keeps all link tokens, the
    queue receives only the normalized link, and the status includes the
    ignored count.
35. **Comments, prose, single URLs, or an all-rejected drop stop normalizing.**
    Comment lines, blank lines, and non-link prose stay out of the field; a
    pasted single URL with a fragment is written back normalized; a drop with
    no valid links leaves the existing field alone and shows the warning.
    Check `primary-action-url-input-races`: a paste of `# note` plus one
    fragmented URL leaves only the normalized URL, and an all-rejected drop
    keeps the typed URL.
36. **A held paste or drop overwrites a newer edit.** The generation guard
    still drops every reply that is not the latest action. The existing checks
    in `primary-action-url-input-races` keep the typed, cleared, later-pasted,
    and later-dropped values after the H7 changes.

## Delayed extraction on the Download button (H8)

37. **A newer URL changes the submitted playlist range.** With A's visible
    playlist range 2-4, a held `extractQueueUrls` reply and a typed B must
    still send A with `{ mode: "range", start: 2, end: 4 }`. Check
    `primary-action-url-input-races`: the recorded `downloadVideo` request has
    A's URL and range.
38. **A newer URL clears the submitted format.** The same check selects a
    format for A before the click, types B while the reply is held, and
    asserts the request keeps A's `videoFormat`.
39. **A batch path validates or toasts for an unrelated scope.** Extraction can
    return two links for a click that looked like a single link. With a visible
    invalid range, that path is a queue add, not a range error. Check
    `primary-action-url-input-races`: the queue receives both links, no
    playlist warning appears, and a newer typed URL stays in the field.

## Native paste on the single-line URL field (H7 follow-up)

40. **A multiline paste concatenates its links.** `#url` is an
    `<input type="text">`, so the browser drops the newlines of a pasted batch
    and joins the tokens (`<link>#one<link>#two`). The joined token is not a
    valid URL and has no batch intent. Check `primary-action-url-input-races`: a
    cancelable `paste` event with a `clipboardData` fixture holding two fragment
    variants on distinct lines is cancelled (`defaultPrevented` is true) and the
    field holds both raw tokens separated by one space. The button reads
    "Add 2 to Queue" without a click, so the paste ran the shared input
    listener rather than a private validation path.
41. **The paste handler takes over ordinary pastes.** A single-line paste, a
    single URL, or text with fewer than two distinct valid URLs must keep the
    browser's native paste. Check `primary-action-url-input-races`: the same
    fixture with one URL is not cancelled and leaves the field unchanged. A
    synthetic event has no default insertion, so any write by the handler would
    show in the field.
42. **Comments or prose become links.** The replacement must reuse the
    `linkTokens` rules, so `#` comment lines, blank lines, and prose stay out.
    Check `primary-action-url-input-races`: the paste fixture has a comment line
    between the two variants and the field holds only the two tokens.
43. **The replacement loses typed text, the selection, or the caret.** The edit
    must replace only the current selection, keep the surrounding typed text,
    and leave the caret after the inserted batch. Check
    `primary-action-url-input-races`: the field starts as `prefix ` with the
    caret at its end; after the paste the value is
    `prefix <token1> <token2>` and both selection ends are at the value's end.
44. **A held paste reply overwrites the native paste.** Writing the field
    without dispatching `input` would skip the generation bump, so an earlier
    async paste or drop could later replace the new batch. Check
    `primary-action-url-input-races`: a held Paste-button extraction resolves
    after the native paste and the field keeps the batch.

## One submit_download per click (batch 6)

Extraction, the checks and the folder dialog moved into `submit_download`, so
rows 24 to 26 and 37 to 39 drive that call in place of `extractQueueUrls` and
`downloadVideo`. Paste and drop still use `extractQueueUrls`.

45. **The screen is read after the click.** An edit made while the submission is
    held must not change its URL, range or format. Check
    `primary-action-url-input-races`: the recorded source holds A's URL, range
    and video format after B was typed.
46. **An edit of the URL field during a batch add is cleared.** The field is
    cleared only when it still holds what was submitted. Check
    `primary-action-url-input-races`: B is typed while the batch add is held, the
    queue receives both links, and the field keeps B.
