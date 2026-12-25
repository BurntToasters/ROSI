# Manual download lifecycle failure modes

Written before the lifecycle changes. Each row names a way the change could
fail or regress, and the check in `manual-lifecycle.spec.js` that must be able
to fail for it. Rows marked "not driven" have no E2E check; the reason is given.

The spec drives the real renderer through WebDriver. It wraps
`window.__ROSI_E2E__.api.submitDownload` (to hold the request or its reply) and
`api.cancelDownload` (to count stops). It watches `#downloadBtn`,
`#progress-container`, `#progress-status`, and `#progress-details`, and reads
the activity log. Scenarios are `manual-lifecycle-cancel-before-reply`,
`manual-lifecycle-cancel-then-restart`,
`manual-lifecycle-cancel-after-reply-progress`,
`manual-lifecycle-complete-clears-details`, and the `manual-lifecycle-submit-*`
checks. Results go to
`e2e/artifacts/v5-fixes-ui-polish/<stamp>-manual-lifecycle-<pid>/report.json`.

## Cancel before the start reply (R1)

A click sends one `submit_download` with a request ID. Cancel sends that ID once,
whether or not Rust has installed the session. Check
`manual-lifecycle-cancel-before-reply` drives both orders: the request held before
Rust sees it, and the reply held after the session started.

1. **yt-dlp keeps running.** No process for the URL may survive 30 s.
2. **The stop does not name the submission.** The one recorded cancel carries the
   request ID of the submission, and no session ID.
3. **Cancel is sent twice for one submission.** The cancel count is exactly 1
   after the reply and a 2 s hold.
4. **The cancelled start completes as a success, or records twice.** The activity
   entries for the URL are at most one `cancelled` entry and nothing else.
5. **The late reply flips the button back to loading.** After the gate opens and
   the 2 s hold, the Download button has no `loading` class.
6. **The late reply or a late event re-opens the progress bar.**
   `#progress-container` is not visible after the gate opens and the 2 s hold.
7. **Cancel before the reply leaves the bar or button in the running state.**
   Right after the Cancel click (gate still closed) the button is not `loading`
   and the bar is hidden.
8. **The cancelled submission blocks or stops the next one.** Check
   `manual-lifecycle-cancel-then-restart`: N is held, cancelled, and N+1 is sent.
   Releasing both starts N+1 only, leaves its button in the running state, and
   records nothing but at most one `cancelled` entry for N.
9. **Replay ("Download again") keeps a second cancel path.** Not driven here.
   `renderer-actions-audit.spec.js` drives replay, which shares
   `submitManualDownload` with the Download button.
10. **Cancel after a normal reply leaves the button loading or sends no stop.**
    Check `manual-lifecycle-cancel-after-reply-progress`: after the click the
    button is not `loading`, exactly one cancel is recorded, and the run ends as
    `cancelled`.

## Submit through Rust

19. **A second click while a submission is open sends another one.** Check
    `manual-lifecycle-submit-one-open`: with the request held, Download Again and
    Enter in the URL field send nothing, and one submission reaches Rust.
20. **A completion that arrives before the reply is lost.** Check
    `manual-lifecycle-submit-completion-first`: the reply is held until the
    download finished. The button leaves the running state, shows its result and
    the bar showed; the late reply changes nothing.
21. **A refused or queued submission touches the console or a queue's progress
    bar.** Check `manual-lifecycle-submit-refused-queue-running`: with a queue
    item downloading, Download is refused. The console keeps its earlier lines,
    the queue's bar stays visible, the button is idle and the readiness line says
    why.
22. **Lines written between the click and the start are wiped.** Rust writes
    console lines before its reply. Check
    `manual-lifecycle-submit-console`: after a started download the console holds
    the `Starting download` line of this run and none of the older lines.
23. **A refused proxy edit just before Download still starts.** Check
    `manual-lifecycle-submit-refused-proxy`: the proxy field is changed to a
    value Rust refuses and Download is pressed in the same page turn. No process,
    no activity record, no progress bar.

## Progress after a cancel (U5)

11. **Late progress for the cancelled session re-opens the bar.** Check
    `manual-lifecycle-cancel-after-reply-progress`: a MutationObserver on
    `#progress-container` counts every transition into `visible` from the Cancel
    click until the yt-dlp process is gone plus 1 s. The count must be 0. The
    check runs only as sensitive as the backend's emission timing: it fails only
    if the stopped session still emits a non-idle `job-progress` during that
    window. A run where none arrives passes without proving the guard, so the
    guard is also covered by source review of `bind/backend-events.ts`.
    Limit: the E2E hook does not expose the progress module, and the WebDriver
    capabilities allow `core:event:allow-listen` but not emit, so a spec cannot
    inject a progress event directly. The only probe (`e2e_emit_stale_download_events`)
    emits idle events only, which never show the bar.
12. **Queue progress stops showing.** The manual guard is widened to queue
    events. Check `primary-action-queue-refusal` in `primary-action.spec.js`
    (queue progress bar must still be visible). That spec is not changed here.
13. **A manual event with no session id passes while the session id is null.**
    Covered by requiring a non-null manual session id in the guard. Source review
    only; the same injection limit as row 11 applies.

## Details text (U8)

14. **Stale speed or ETA text stays after an event without details.** Covered by
    source review: `updateProgressBar` sets `details.textContent` to the details
    text, or to an empty string, on every call. Not driven as a stale-text case,
    for the same injection limit as row 11.
15. **Completion keeps the last speed or ETA text.** The "Complete!" update
    passes `''`, which the old code ignored. Check `manual-lifecycle-complete-clears-details`:
    a real 256 KiB clip (`clip-one.mp4`) reaches the Complete status with the bar
    visible, the `#progress-details` text is empty, and the activity log has a
    `success` entry. This does not prove the stale-text fix alone: the last
    progress event may already have had empty details. Row 14 stays
    source-reviewed.
16. **Other callers lose details.** Only `applyJobProgress` and the "Complete!"
    update call `updateProgressBar`. Source review: every caller passes the details
    it intends, and `setProgressIndeterminate` and `showProgressBar` clear details
    on their own.

## Types (L9)

17. **A type error appears in an untouched file.** `downloadState.isDownloading`
    and `previewState.isFetchingPreview` are now `boolean`. Check with
    `npm run typecheck`, which runs outside this spec.

18. **Manual completion hides the next queue job.** Start a queued slow download
    from the manual completion event. The progress card must remain visible through
    the manual job's two-second hide deadline, even between queue progress ticks.

## Starting the queue from its button

24. **The Start click lands on a disabled button and nothing happens.** Start is
    enabled only once the queue update is drawn. `startQueueFromButton` clicks
    once, after the button is enabled.
25. **A start that was never accepted is reported as a missing process.** The
    helper fails within 15 s with the button's disabled state, the queue status
    text, the toast shown since the click and the queue rows. It does not click
    again, so a refusal fails the case.
26. **An older status text reads as this start's success.** The status line and
    the toasts seen so far are set aside in the same page turn as the click.
