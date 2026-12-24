# Beta.4 renderer fixes: failure modes

Written before `beta4-renderer.spec.js`. Each row names one way a beta.4
renderer fix could fail or regress, and the check that must be able to fail for
it. The spec drives the real renderer in the E2E binary and writes its report to
`e2e/artifacts/v5-fixes-ui-polish/<stamp>-beta4-renderer-<pid>/report.json`
with a `.sha256` sidecar.

Scenario names are the `scenario(...)` names in `beta4-renderer.spec.js`.

## Update banner pulse and reduced motion

1. **The pulse keeps running under reduced motion.** The pulse is a Web
   Animation, so the CSS `@media (prefers-reduced-motion: reduce)` rule never
   reaches it, and the bar can stall between progress events. Check
   `beta4-indeterminate-reduced-motion`: with the banner showing an
   unknown-size download, replace `matchMedia` with a reduced-motion answer and
   dispatch its change listener without emitting any progress event, then
   assert the bar has no infinite animation.
2. **The static bar is not full width.** Check
   `beta4-indeterminate-reduced-motion`: at both steps the bar's width is
   `100%`, so the static state still reads as an indeterminate fill.
3. **Reduced motion leaves a determinate value unreported.** Check
   `beta4-indeterminate-reduced-motion`: after a `total: 1000`, `percent: 40`
   event the bar is `40%` wide, `aria-valuenow` is `40`, and no pulse runs.
4. **A motion-safe user loses the pulse.** Check
   `beta4-indeterminate-reduced-motion` before the override: the bar has one
   infinite running animation and no `aria-valuenow` (the value is removed for
   the indeterminate state).
5. **A motion-safe preference does not restart the pulse.** Check
   `beta4-indeterminate-reduced-motion`: after the static reduced-motion state,
   restore the motion-safe answer and dispatch the change listener with no
   progress event; the bar has one infinite running animation, stays `100%`
   wide, and keeps no `aria-valuenow`.
6. **The change listener survives the banner and animates a hidden bar.**
   Check `beta4-indeterminate-reduced-motion`: return the stalled bar to an
   unknown total, cancel the banner, and verify no reduced-motion listener
   remains and changing the preference again leaves the hidden bar with no
   infinite animation.

## Activity error summaries

7. **A plain summary hides the raw yt-dlp error.** Check
   `beta4-activity-error-summaries`: each of HTTP 403, HTTP 404, HTTP 429, and
   yt-dlp "Unsupported URL" renders the plain summary in `.history-error` and
   the exact raw text in a visible `.history-error-detail` line.
8. **The raw text is reachable only by hover.** Check
   `beta4-activity-error-summaries`: `.history-error-detail` is rendered text
   (a layout box, not `display: none`), carries no `aria-hidden="true"`, and the
   summary element carries no `title` substitute.
9. **An error that is not one of the four cases is reworded.** Check
   `beta4-activity-error-summaries`: a failure with `network unreachable`
   displays exactly that text and gains no detail line.
10. **A number that merely looks like an HTTP status is misread.** Check
    `beta4-activity-error-summaries`: `Could not open video-404.mp4` and a code
    without the HTTP form keep their raw text.
11. **A successful row gains an error line.** Check
    `beta4-activity-error-summaries`: the success entry has neither
    `.history-error` nor `.history-error-detail`.
