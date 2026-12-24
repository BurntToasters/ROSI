# Activity copy failure modes

Written before the change to the "runs each Activity row action" scenario in
`e2e/specs/main.spec.js`. No main-suite failure-mode file covered Activity row
actions, so this file holds them. Each row names a way the Copy source check
could fail or regress, and the assertion that must be able to fail for it.

The product path is `src/modules/activity.ts` (Copy source calls `copyText`, then
shows "Source link copied." or "Could not copy the source link.") -> `copyText`
in `src/modules/clipboard.ts`: `navigator.clipboard.writeText` first, then a
hidden textarea with `document.execCommand('copy')`. WebView2 refuses both routes
while the document lacks focus. In background mode on Windows the window is shown
without activation, so `document.hasFocus()` is false.

The scenario checks `document.hasFocus()` before the click and picks a route:

- `clipboardRoute: "real"` when the page has focus (foreground runs,
  `ROSI_E2E_FOREGROUND=1`). The real clipboard is written and read back from the
  OS.
- `clipboardRoute: "recorded-unfocused"` when it does not (background mode).
  `navigator.clipboard.writeText` is replaced for this one click only with a
  recorder that stores the text and resolves. The real clipboard is not used.

Rows:

1. **Copy is refused because the page is unfocused.** This must not happen on the
   recorded route, because the recorder replaces the refusing call. On the real
   route the check fails with the toast text in the message. Nothing in the
   scenario changes product behavior or the toast.
2. **The recorder hides a product failure that only happens with the real
   clipboard.** The recorder proves the product passes the right text to
   `writeText`. It does not prove the OS clipboard receives it, nor that the
   fallback path works. The real route is proven only in foreground runs. The
   report must show `clipboardRoute`, so a background pass is never read as a
   real-clipboard pass.
3. **The product passes the wrong text.** The recorded text must equal the row's
   `target.url` (the source URL read from the activity log). A different value
   fails the check.
4. **The product never calls the clipboard.** If the product shows success
   without calling `writeText` (or uses only the fallback), the recorder list is
   empty. The check must fail on an empty list, not pass on a toast alone.
5. **The product shows the failure toast.** The success toast must be
   "Source link copied." and no toast may match `/could not copy/i`. A failure
   toast fails the check even if the recorder captured the text.
6. **The recorder leaks into later scenarios.** The original `writeText` (own
   property or prototype) must be restored in a `finally` block, whether the
   click passed or failed. A later scenario must see the original function.
7. **Focus detection is wrong.** If `document.hasFocus()` reports true on a
   background run, the real route runs and fails with the toast text. If it
   reports false on a foreground run, the recorder replaces a working clipboard
   and the real route is not tested. The report records `hasFocus` and
   `clipboardRoute`, so the mismatch is visible.
8. **Stale clipboard text passes the real route.** On the real route, a sentinel
   is written to the OS clipboard before the click. After the click the spec
   reads it back (PowerShell `Get-Clipboard` on Windows, `pbpaste` on macOS). The
   check fails if the text still equals the sentinel, is empty, or differs from
   `target.url`. A read-back that cannot run on Windows or macOS fails the check.
   Platforms without an entry in `OS_CLIPBOARD_TOOLS` (Linux) have no read-back,
   and the report leaves `clipboardOsText` null.

## Activity revisions: Clear acknowledgments and recovery errors

Written before the "keeps a completion that finishes while a Clear acknowledgment
is held" case and
before the change to `normalize_record`, `download-activity-update`, and the
Clear path. The backend emits `download-activity-update` after it releases the
activity lock, so two snapshots can reach the renderer out of order. The read
response, the Clear response, and the event carry a `revision` that rises on each
history change (load, append, clear). The renderer applies a snapshot only when
its revision is not older than the last applied one: equal revisions are applied
again (same list, harmless), and only a strictly lower revision is rejected.

Q4 rows (Clear acknowledgment and stale snapshots):

1. **A delayed Clear response removes a newer completion.** The case holds the
   Clear acknowledgment, lets a download finish, then releases the response. The
   new row must still be in `#history-list` after release. The check fails if the
   row is gone.
2. **The case passes without the race.** If the download finished after the
   release, the bug never runs. The case must observe the new row and the held
   acknowledgment before it releases. It fails if the download did not complete
   while the acknowledgment was held.
3. **The visible list drifts from persisted history.** After release, the ids in
   `#history-list .history-item` must equal the ids returned by
   `getDownloadActivity().data.entries`. A mismatch fails the case.
4. **The stub leaks into later scenarios.** `api.clearDownloadActivity` is
   restored in a `finally` block, whether the case passed or failed.
5. **The payload loses its revision.** The Clear response must carry a positive
   integer `revision`, and the later read must carry a larger one. A missing or
   non-advancing revision fails the case. The event payload is not read directly;
   row 1 exercises the event path through the newer completion.
6. **Out-of-order snapshots are not covered by E2E.** The renderer gate itself
   (revision not older than the last applied) cannot be forced from E2E without a
   backend fault hook. Only the ordering in row 1 is exercised. The report must
   not claim more.

Q3 rows (recovery error on cancelled entries):

7. **A cancelled entry drops its recovery location on normalization.** The
   retained-staging message ("Staging retained for recovery at <path>.") must
   survive `normalize_record` for cancelled entries as it does for failed ones.
   Without it the row shows no location to copy or open.
8. **The error is bounded differently from failed entries.** Cancelled entries
   use the same 2000-character cap as failed entries. A longer message is cut
   from the end, so the location is lost when the prefix alone exceeds the cap.
9. **No E2E proves row 7.** A cancelled completion with a recovery error needs
   a fault in the staging recovery (`downloader.rs`) or a seeded activity file
   with a relaunch. The E2E harness offers neither for Activity: there is no
   profile seeding for `download-activity.json` and no relaunch step in
   `main.spec.js`. The Q3 row is therefore verified only by the static checks
   until a harness hook exists. A reload is not a relaunch: the backend keeps
   its in-memory list across a renderer reload.
