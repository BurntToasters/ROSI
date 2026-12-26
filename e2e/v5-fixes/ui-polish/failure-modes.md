# UI polish failure modes

This inventory is written before UI behavior changes. E2E acceptance should drive
the real renderer and native bridge, and leave a JSON report plus screenshots
whose source revision, dirty-file hashes, platform, and E2E binary hash are
recorded. A static renderer helper passing is not full-app acceptance.

## Effective options and readiness

1. **Summary disagrees with the selected profile.** Changing compatible, best
   video, audio format, custom formats, or a saved preset can leave the summary
   stale. Keep `#downloadOutputSummary` synchronized with visible controls.
2. **Profile summary is mistaken for resolved backend options.** A renderer
   estimate cannot account for format availability, backend defaults, or
   normalization. Label it as a profile preview until an API returns resolved
   options; never imply it is the final command/options.
3. **Failed or delayed option resolution leaves old content visible.** A prior
   request can finish after the URL or profile changes. Surface unavailable or
   pending state and ignore stale responses.
4. **Invalid input has no actionable inline feedback.** Invalid URL, unsupported
   custom format, and invalid subtitle language input must identify the field,
   explain correction, expose `aria-invalid`/descriptions, and keep focus on
   the failing control when submission is blocked.
5. **Readiness appears successful when prerequisites fail.** Missing runtime,
   unavailable destination, or failed format lookup must not look like a
   ready-to-download state. Keep the reason and next action visible.

## Progress, outcomes, and queue

6. **A terminal failure looks like successful completion.** Exercise complete,
   failed, cancelled, and partial playlist success separately, including
   conversion failure after a source file was retained.
7. **Saved outputs have no usable action.** For one and multiple output paths,
   expose the right open/reveal action and report bridge failures without
   silently claiming success.
8. **Activity re-render loses the user's place.** Filters, new entries, and
   action completion must retain sensible keyboard focus and announce material
   updates without announcing every progress tick.
9. **Queue state/action mismatch.** Pending, downloading, completed, failed,
   and cancelled rows must present only valid actions; retry/requeue, remove,
   reorder, and open-location errors must restore controls and explain failure.
10. **Queue refresh drops focus or context.** After progress snapshots or action
    results replace rows, preserve focus by queue item/action identity when it
    still exists and explain why disabled actions cannot run.
11. **Long paths and source URLs break the layout.** Very long filesystem paths,
    URLs, titles, error messages, and multiple outputs must wrap or truncate
    without covering actions or expanding past the viewport.

## Settings and onboarding

12. **Settings save failure looks saved.** Rejected or thrown saves must retain
    the current values, show retryable feedback, and avoid false success; a
    successful retry must clear the failure state.
13. **Section reset changes values before confirmation.** Cancel leaves values
    untouched; confirm resets only that section; a save failure reports the
    failure and keeps a retry path.
14. **Dependent controls are silently disabled.** Disabled options (for
    example conversion under audio-only) explain the dependency in text that is
    available to keyboard and assistive-technology users.
15. **Folder selection is cancelled or fails during setup.** Preserve the
    existing destination, do not show a stale chosen path, and explain when
    asking for a destination before each download is selected.
16. **Deno check or install fails, or setup is skipped.** Distinguish checking,
    installed, unavailable, cancelled, and failed states; offer the right
    install instructions/action; do not imply setup persisted when the save
    failed; Skip must reset exactly its documented wizard settings.
17. **Modal/wizard exit loses keyboard control.** Escape confirmation, cancel,
    save failure, and completion must keep focus trapped while open and restore
    focus to the invoking control on close.
    17a. **Save feedback claims a save that did not happen.** Opening settings
    without changing anything must show no save message: the footer must not
    start in the saved state, and opening the sidebar must not report a save.
    `Retry save` must not render while it is hidden (a `.btn` display rule
    must not override `hidden`). After a real edit the footer reports
    `Settings saved.` and then clears itself, so the message stays tied to
    the edit that caused it. Scenario `settings-save-feedback-idle`.

## Viewport, theme, and accessibility matrix

18. **Small window clips controls.** Exercise every theme at 900x560 and
    1200x900 with increased text scale; settings, queue actions, dialogs, and
    wizard navigation must remain reachable without horizontal overflow.
19. **Theme or reduced-motion state lowers contrast or motion access.** Check
    system, light, dark, and purple themes with keyboard focus, status/error
    states, and `prefers-reduced-motion`; reduced motion must suppress
    nonessential transitions while preserving state changes.
20. **Keyboard and screen-reader semantics regress.** Tab/Shift+Tab, Escape,
    modal focus return, settings search/reset, wizard navigation, live status,
    progress names/values, and action labels must remain operable and
    understandable without a pointer.

## Readiness hint, folder feedback, and long content (D1, D4 to D6)

These rows were written before the code for them. The download readiness hint
is `#downloadReadiness`, placed after the Download button. The folder "Change…"
button is in the destination strip of the main panel (`#changeDownloadFolderBtn`),
not in the settings sidebar, so the feedback sits in that strip.

5a. **Blocking readiness is silent next to Download.** With "Custom" formats and
no format selected, or an invalid playlist range, Download only shows a toast
or does nothing. The hint next to Download names the blocker and the next
action (select a format, fix the playlist range). Download stays enabled and
still refuses to start. With Ask Every Time enabled, these blockers must take
precedence over the folder hint, and the folder picker must not open.
5b. **A failed runtime (Deno) check leaves no trace after startup.** The check
failure is a one-time modal. The hint next to Download keeps the reason and
the install-instructions next action until a later check succeeds. Not covered
by an E2E scenario: the check runs once at startup, and the harness cannot make
the bridge fail without a product test hook. The hint branch is therefore
unverified by E2E.
5c. **A failed effective-options lookup is shown only in the summary line.** The
hint repeats the reason and says Download still validates the options when it
starts, so the failure does not read as a ready state.
5d. **"Ask every time" off with no folder.** Decision: an empty folder is not a
blocker. `resolve_output_path` falls back to the Downloads directory, and the
readiness state is `ready` without `outputPath`. The Download button used to
open a folder picker in this case (`bind/download.ts`); it now sends no
`outputPath`, so Rust uses the Downloads directory, and the hint says so.
Scenario: `missing-folder-ask-off-uses-default`.
5e. **"Ask every time" on.** Decision: the folder is chosen per download, so the
hint says ROSI will ask where to save this download. It is informational,
not a blocker. Scenario: `ask-each-time-hint`.
5f. **Turning "Ask every time" off with no folder set gives no feedback.** The
switch changes nothing visible, and the next download's destination is not
explained. Decision: switching off with no folder opens the folder picker
(the same picker the old Download path used). A cancelled pick shows
`UI_MESSAGES.wizard.folderCancelled` in the folder strip, and a failed pick
shows `UI_MESSAGES.wizard.folderFailed`. The toggle keeps the user's choice.
Scenario: `ask-off-cancelled-folder-feedback`.
11a. **Long content overflows at 900x560.** A 400-character URL, output path,
title, and error text must wrap or truncate in the queue, activity, console,
and folder summary. No unclipped box may spill past its own width, clipped
boxes must stay inside their region, and the document must not scroll
horizontally. Scenario: `long-content-no-horizontal-overflow`. The scenario
reads the outer window size back after requesting 900x560 (within 4 px). Only
when the size was reached are the layout measurements judged. When it was not,
the scenario returns `not-proven` with the size it got, and the results file
gets a skipped case with the same name, which fails the gate unless an
allowance names the platform.
15a. **Change folder cancel or failure is silent.** A cancelled pick returns
without feedback, and a thrown pick is an unhandled rejection. Both now show
the wizard strings (`folderCancelled` only while "Ask every time" is off,
matching the wizard, and `folderFailed` on a thrown pick). A successful pick
clears the feedback and updates the path, so no stale path is shown.
Scenario: `change-folder-cancelled-and-failed`.
D6. **`#queueStatusMessage` live-region attributes set at runtime.** The markup
in `src/index.html` already has `role="status"`, `aria-live="polite"`, and
`aria-atomic="true"`. The runtime copy in `src/rosiEngine.ts` is removed, so
the markup is the single source. Scenario: `queue-status-live-region-markup`
(checks the served `index.html` tag and the live DOM).

## Activity focus, queue row errors, and screenshot evidence (D2, D3, D7)

Written before the code for them. The D2 and D3 scenarios are in
`ui-polish-focus.spec.js` and drive a real queue item (`slow.mp4` holds it in
`downloading`; `clip-one.mp4` completes quickly). Where a scenario needs a
control that the renderer has already replaced, it clicks the detached element
the user had pressed, so the handler runs with the id it was rendered with.

8a. **Activity re-render drops focus.** `renderActivity` replaces every row, so a
focused row action falls back to BODY on each `download-activity-update`.
Expected: focus returns to the same row's action, matched by the row id
(`data-activity-id`) and the action (`data-activity-action`). Scenario:
`activity-focus-retained-on-update`.
8b. **Announcements are missing or repeated.** New entries must be announced
once through a polite live region (`#activity-live-status`). A re-sent update
with no new entry and real `job-progress` ticks must not change it. Scenario:
`activity-announces-new-entries-once`.
9a. **Remove of a downloading item fails silently.** The backend refuses it with
`VALIDATION_ERROR` ("Cannot remove an actively downloading item."), but the
row shows only a toast and a status line. Expected: the message appears on
the row, the row still says Downloading, the clicked control is enabled and
not busy, and the row's other controls stay enabled. The inline message
does not outlive the state it describes. Scenario:
`queue-row-remove-error-inline`.
9b. **Open location failure is silent on the row.** An `openFileLocation` error
envelope shows only a toast. Expected: the message appears on the completed
row, its Open folder and Remove controls stay enabled. Scenario:
`queue-open-location-error-inline`.
18a. **Screenshots never reach the gate report.** `ui-polish.spec.js` wrote its
PNGs under its own artifact folder, and the v5-fixes pass did not receive
`ROSI_E2E_SCREENSHOTS`, so `report.screenshots` and `verifyScreenshots` only
covered `ui-screenshots`. Expected: the 12 ui-polish shots (4 themes at
900x560 and 1200x900, plus 900x560 at 125% text) are written to
`e2e/artifacts/screenshots/<platform>-<arch>/`, attached to the
`v5-fixes/ui-polish` scenario, listed in `report.screenshots`, and counted by
the release check next to the `ui-screenshots` shots. Scenario:
`theme-viewport-keyboard-layout` (gate report).
18b. **A release check that counts one scenario's shots would accept a gate with
the ui-polish shots missing.** `verifyFullE2eEvidence` must count the shots
of every screenshot scenario, so a missing ui-polish shot fails the same
count and name checks that cover `ui-screenshots`. Scenario: the existing
`scripts/security-release-repairs.test.mjs` release fixture.

## Multi-spec area pass attaches to the wrong window (harness, H1 to H3)

Written before the harness change. The `v5-fixes/ui-polish` area pass runs
`ui-polish-focus`, `ui-polish-readiness`, and `ui-polish.spec.js` as three
workers. The tauri-service launcher logs "Embedded WebDriver on port 4445 ...
is unreachable, restarting..." at each worker start, because the previous
worker's `after` hook has exited the app, so each spec file starts a fresh app.
A splash window (`create_splash`) and a hidden main window (`visible: false`)
exist at startup, but the splash theory was measured and refuted (see H1).

H1. **Page reloads in the readiness spec stall or lose the main UI in a pass.**
Measured in `d1-area-diag-1.log` and `d1-area-diag-2.log`: at each scenario
start the session was on its only window (`handles=1`, `tauri://localhost`,
main UI present). The failures were 30 s WebDriver script timeouts and missing
`#url` or `window.__ROSI_E2E__.api` right after `browser.refresh()`, and each failure
followed a reload. No app process was alive 1 s after a worker's teardown, and
E2E builds disable the single-instance plugin, so neither is the cause. The
readiness spec was reduced to one reload, in `before()`; later scenarios drive
settings through the real controls, and the scenarios are ordered so each starts
from the state the previous one leaves. An in-place alternative (`saveSettings`
then a `settings-imported` event) was rejected: the renderer stays
`settings-unsaved` after an imported snapshot (`d1-area-5.log`). The root cause
of the reload stalls is in the Reload stall section below. Evidence that the fix holds: area passes
`d1-area-run-b.log`, `d1-area-run-c.log`, and `d1-area-run-d.log` each pass all
three spec files, 100% completed.
H2. **`bail: 1` ends the area pass after the first failing spec.** The later
spec files never run, so their evidence is missing. Expected: the gate fails
and names the first failing spec. Decision: keep `bail` (it is the release
gate's setting and changing it is out of scope); the fix is H1, not a retry.
H3. **Retried WebDriver errors look like test failures.** `WebDriverError` WARN
lines from polling predicates are not failures by themselves. Expected: a
scenario fails only on its own assertion, not on a retried poll error.

## Reload stall (readiness spec, `reloadApp`)

Cause: `browser.refresh()` is the trigger. The first `execute/sync` after a
refresh, which runs in the new document, sometimes did not return for the full
30 s script timeout. WDIO retried it and the retry worked, but in the area pass
the stall and its retry left later commands without `window.__ROSI_E2E__.api`, `#url`, or
the E2E hook. The WebKit reason for the stall is not confirmed.

Evidence: a temporary probe (`ROSI_E2E_ONLY`, deleted after use) alternated
`browser.refresh()` with a deferred `location.reload()` 25 times in each mode.

- Background: one 30 s stall, in the first execute after `refresh` (cycle 3).
  No stall in 25 deferred reloads.
- Foreground: two 30 s stalls, both after `refresh`. No stall in 25 deferred
  reloads.
- Probe logs: `oversee2/reload-probe-bg.json` and `reload-probe-fg.json` in the
  scratchpad. The area diagnostics `d1-area-diag-1.log` and `d1-area-diag-2.log`
  show the same timeouts and the later `window.__ROSI_E2E__.api` and `#url` errors.
- Not the cause: an open `<dialog>` (zero before and after every reload) and
  the background occlusion (the stall also happened in foreground). The ready
  flag was true after every reload.

Fix: `reloadApp` sets `__ROSI_E2E__.ready = false` and reloads with
`window.setTimeout(() => location.reload(), 50)`, the same pattern as
`state-updater.spec.js` and `updater-engine.spec.js`. It then waits for the
new document's ready flag before it checks the controls. The seven scenarios
that reloaded before commit 580d89c reload again. `before()` no longer reloads.

Proof: `npm run test:e2e -- --group ui-polish` passed three times in a row
(logs `oversee2/reload-group-1.log`, `reload-group-2.log`,
`reload-group-3.log`). Each run passed all three spec files with no WebDriver
warnings.

## E2E evidence requirements

- Keep existing suite ownership and platform skip allowances. Add a
  `ui-polish` feature group to `e2e/suites.json` without moving current specs.
- The UI group is targeted evidence (`fullSuite: false`); it cannot satisfy
  release proof. Full release evidence still requires the canonical complete
  suite and its fresh binary/report hashes.
- Capture screenshots for each required viewport/theme combination and a
  machine-readable report with per-scenario outcomes. Distinguish discovered
  cases from executed results and include failures rather than dropping them.
- Record source identity including dirty-file hashes as well as `HEAD`, the
  platform, runner/tool versions, and the exact tested binary hash.

## D0 triage of foreground failures (macOS, `ROSI_E2E_FOREGROUND=1`)

Each row names the assertion, the verdict (spec assumption or product gap),
the reason, and the fix. Product-gap rows were written before their code change.

| Row | Assertion                                                                                                 | Verdict                                            | Reason                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | Fix                                                                                                                                                                                   |
| --- | --------------------------------------------------------------------------------------------------------- | -------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| T1  | `effective-options-summary` (`:333`): summary never reaches `resolved` for a valid URL on a fresh profile | Product gap (rows 2 and 5)                         | `buildEffectiveOptionsReadiness` returns `destination` for an empty folder even when "Ask every time" is off. `resolve_output_path` (`download_options.rs`) falls back to the downloads directory in that case, and the renderer would still be blocked. Sending `outputPath: ""` would not work either: `resolve_value` lets a non-null override replace the fallback, and `validate_download_request` rejects an empty `outputPath`. Keep `destination` for "Ask every time" on, because the save location is chosen per download. | Renderer omits `outputPath` when the folder is empty and "Ask every time" is off, so Rust fills in the downloads directory. "Ask every time" on still reports `destination`.          |
| T2  | `settings-section-reset-confirmation` (`:423`): focus not inside the reset prompt                         | Spec assumption                                    | `showModal` moves focus into `#app-modal` in a `requestAnimationFrame` (`overlays.ts`). The spec reads focus in the first WebDriver round trip after `.active` is set, which can run before that frame. The product contract holds once the frame runs, so the spec must wait for focus, not assume it.                                                                                                                                                                                                                              | Spec waits for focus inside `#app-modal` (condition-based, 5 s). Product unchanged.                                                                                                   |
| T3  | `keyboard-reset-escape-focus` (`:478`): reset button not keyboard focusable                               | Spec assumption (cascade of T2)                    | T2 fails before Cancel, so the reset prompt stays open. Its focus-in handler then pulls focus back into the prompt, so `focus()` on the reset button cannot stick. The sidebar uses `transform`, not `visibility`, so focus does not depend on the sidebar transition.                                                                                                                                                                                                                                                               | Fixed by T2 and by the sidebar-in-view wait in T5.                                                                                                                                    |
| T4  | `dependent-controls-and-queue-focus` (`:586`): `execute/async` timeout on the first `addToQueue`          | Open. Not yet classified as spec or product        | The timeout is on the first add (`firstUrl`), not the second, so the plan's wording is off. `add_to_queue` waits for the coordinator, and admission does not start the queue (`startQueue` is explicit). The scenario uses live youtube.com URLs, and the earlier effective-options scenario typed a youtube URL that schedules an auto `getVideoInfo` (450 ms debounce) which the spec never cancels. That lookup is the leading hypothesis for the hang, not confirmed. `src-tauri/` is out of scope for this task.                | Not reproduced in the passing foreground run (`2026-11-07T05-44-49-412Z-26812`). No code change was made for it. Root cause unconfirmed, and the earlier timeout may be intermittent. |
| T5  | `theme-viewport-keyboard-layout` (`:789`): `settingsSearch` not focused                                   | Spec assumption (cascade of T2, plus a timing gap) | The prompt left open by T2 keeps focus trapped, so `settingsSearch.focus()` lands on a prompt button with no id. Separately, `setSidebarOpen(true)` returns once the `open` class is set, before the sidebar has finished sliding into view.                                                                                                                                                                                                                                                                                         | Spec waits for the sidebar to be fully in view, then focuses.                                                                                                                         |
| T6  | `queue refresh stole focused action` (`:644`) and focus trap Tab (`:485`)                                 | Background-only, see T8 and T9                     | Background mode only. The focus trap failure is explained by T8. The queue failure did not reproduce in the background run recorded under T9.                                                                                                                                                                                                                                                                                                                                                                                        | See T8 and T9.                                                                                                                                                                        |

## Background-mode triage (macOS, `ROSI_E2E_BACKGROUND=1`, the local default)

Background mode runs the E2E app below other windows, so the page is occluded.
The probe run (`e2e/v5-fixes/ui-polish/zz-diag-probe.spec.js`, deleted after
use) measured the page state in that mode: `document.visibilityState` is
`hidden`, `document.hasFocus()` is `false`, no `requestAnimationFrame` callback
ran within 2 s, and the sidebar's transform transition stayed `running` at
`currentTime` 0 with `getBoundingClientRect().left` at -372 while the `open`
class was set. `element.focus()` still updates `document.activeElement`, `focusin`
still fires, and a WebDriver `Tab` still arrives as a synthetic, untrusted
`keydown` that does not move focus natively.

| Row | Assertion                                                                                                                                                                                                                                                                           | Verdict                                                                | Reason                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | Fix                                                                                                                                                                                                                                                                                                           |
| --- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| T7  | `settings sidebar did not finish opening` (`setSidebarOpen`, `:215`) in `settings-section-reset-confirmation`, `keyboard-reset-escape-focus`, `settings-save-retry`, `theme-viewport-keyboard-layout` (gate run `2026-11-07T06-05-11-941Z-57407`, repro `2026-11-07T06-24-04-258Z`) | Spec assumption (background mode only)                                 | The spec waits for the sidebar's 500 ms transform transition to rest. WebKit does not advance CSS transitions in a hidden page (probe above), so the rest check can only pass in foreground, where frames run. Nothing in the product is stuck: the `open` class is set and the transition would finish once the window is visible.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | The spec finishes the sidebar's running animations (`Animation.finish()`) before the rest check, only when `document.visibilityState` is not `visible`. The rest check and its 10 s timeout stay. Foreground still waits for the real transition. Product unchanged.                                          |
| T8  | `focus did not move into the open prompt` (`waitForModalFocus`) and `Tab moved focus out of the reset prompt` (`:485`); focus stays on BODY                                                                                                                                         | Product gap (frame dependency), reachable by users at sub-frame timing | `showModal` (`src/engine/overlays.ts`) moves initial focus into the prompt only inside `requestAnimationFrame`. A hidden page runs no frames, so focus stays on BODY. The Tab trap only moves focus when the active element is the first or last control, so with focus on BODY it does nothing. The gap also exists in a visible window: until the next frame, keys go to BODY and outside the prompt's keydown trap. Focus behavior does not depend on `hasFocus()`: `focus()` and `focusin` work in the probe, so the trap logic itself is not the problem. Control run (T7 spec fix kept, this product change reverted): both `waitForModalFocus` checks failed with "focus did not move into the open prompt", so the product change is required for this assertion. Not covered by this change: a click on non-focusable prompt text also leaves focus on BODY, where the modal's keydown trap does not see Tab. This was not reproduced here. | Product: `showModal` moves focus into the prompt synchronously once its buttons are in place. The `requestAnimationFrame` call stays as a fallback that only moves focus when focus is still outside the prompt, so it cannot steal focus from a control the user already reached. Spec assertions unchanged. |
| T9  | `queue refresh stole focused action` (`:644`)                                                                                                                                                                                                                                       | Cascade of T8, not a separate product gap                              | The earlier background run `2026-11-07T04-41-27-508Z-91968` failed the reset prompt checks (T8) before this check. The control run with T8 reverted failed it only after the reset prompt stayed open, which keeps the main content inert and blocks focus. With T8 in place it passed in every background run after the T7 fix (`2026-11-07T06-24-04-258Z` and the two that followed) and in the foreground run `2026-11-07T05-44-49-412Z-26812`. The queue render path has no frame-based focus restore (no `requestAnimationFrame` in `src/modules/queue.ts`).                                                                                                                                                                                                                                                                                                                                                                                    | No change of its own. The fix is T8. If it fails with the T8 fix in place, record the row here before changing code.                                                                                                                                                                                          |

## WebDriver-unprovable keyboard checks and window-size checks (T7)

Written before the spec change. Measured in the background run above: a
WebDriver `Tab` never moves focus. Measured on Windows x64 (2026-11-14 runs):
`browser.setWindowSize(900, 560)` gives an inner viewport of 884x521, so an
`innerWidth` floor cannot show that the requested window size was reached.

| Row  | Failure mode                                                                                                                                                               | Guard after the change                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | Verdict                                                                                                              |
| ---- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| T7-1 | The reset prompt's Tab trap passes on focus that never moved. Tab is synthetic, focus stays on the prompt's own button, so `modal.contains(activeElement)` is always true. | `keyboard-reset-tab-trap` sends six real `browser.keys("Tab")` presses with the prompt open and records `document.activeElement` after each one. A press that leaves focus outside `#app-modal`, or a prompt that closes, fails the check. If focus visits two or more distinct controls, the trap is proven and the row passes. If every press leaves focus on the same control, the keys did not move focus in this pass, so the row is `not-proven` (`invariantPassed: null`), and it is also written to the results file as a skipped case. | passed, failed if focus escapes or the prompt closes, or not-proven (skipped at the gate) when Tab never moves focus |
| T7-2 | Removing the Tab presses from the Escape scenario drops its Escape assertions or lets it pass without them.                                                                | `keyboard-reset-escape-focus` keeps the reset-button focus check, Enter, Escape, focus restored to the reset button, and an unchanged setting. It no longer presses Tab, so its verdict is `passed` or `failed` on those asserts alone.                                                                                                                                                                                                                                                                                                         | passed or failed                                                                                                     |
| T7-3 | A 900x560 request accepted at 840x500 hides a window that never resized (the old floor allowed this).                                                                      | `resizeWindow` sets the size, then polls WebDriver `getWindowSize` (outer size) for up to 5 s. The outer size is the resize evidence. When it equals the request, the shot asserts the inner viewport is no larger than the request and there is no horizontal overflow. When it does not, the shot records `resized: false`.                                                                                                                                                                                                                   | passed or failed (resized); not-proven (not resized)                                                                 |
| T7-4 | A resize poll that times out reads as a pass, or its size assertion runs against the wrong window.                                                                         | A timed-out poll sets `resized: false`. No size assertion runs for that shot. `theme-viewport-keyboard-layout` returns `notProven` whenever any matrix shot has `resized: false`, after its other asserts (keyboard focus, 12-shot count) run. That `notProven` is also written to the results file as a skipped case (`v5-fixes/ui-polish`, case `theme-viewport-keyboard-layout`), so the gate fails unless an allowance names this platform.                                                                                                 | not-proven (skipped at the gate)                                                                                     |
| T7-5 | "second queue item rendered" matches the hostname that both test URLs share (`www.youtube.com`), so the first row satisfies the wait.                                      | The wait finds the stored second item by URL in `getQueue` and waits for a `.queue-item` row whose `data-queue-id` is that item's `id`. If the second row is missing, the wait times out and the check fails. The first-item wait is unchanged because only one item exists at that point.                                                                                                                                                                                                                                                      | failed on timeout                                                                                                    |
| T7-6 | `main.spec.js` `small-window` asserts the 560px bound only when `sizes.resized`, and then records `passed` even when the window did not resize.                            | When not resized, the scenario records `status: "not-proven"` and `invariantPassed: null` instead of `passed`. The other reachability asserts still run. The gate accepts only `passed` for an expected scenario, so a platform where the window cannot be resized fails the main pass. Accepted: an unsized window is not proven, and the gate must say so.                                                                                                                                                                                    | not-proven, which fails the main gate                                                                                |
| T7-7 | The `linux` allowance for `keyboard-reset-tab-trap` turns a real focus escape into a pass. | The allowance covers only the not-proven path: fewer than two distinct focus stops or fewer than six trusted Tab events. A press that moves focus outside `#app-modal` still fails inside the loop, and the `finally` block still sends Escape and waits for the prompt to close. | failed on focus escape; not-proven (skipped at the gate on darwin, win32, linux) when Tab never moves focus |

Still unproven by WebDriver, not claimed by the gate: a Tab trap driven by a
native key event, and the reset prompt's trap in a visible (foreground) window.

## Beta.3 renderer repair inventory (written before implementation)

The checks below must use the real renderer and native bridge wherever their
behavior crosses IPC. Each failure should remain in the UI-polish report with
its observed state; a skipped or unproven keyboard/platform condition must not
be recorded as a pass.

| Audit ID | Failure mode to guard against | Required E2E evidence |
|---|---|---|
| R1 | An invalid playlist range is reported but still built, persisted, or replaces an existing preset in memory. | Save range 2–4, submit a same-name 8–2 overwrite, and verify no save occurred and range 2–4 remains after renderer relaunch. |
| R2 | Readiness and manual Download use global Custom controls while Queue resolves the selected Compatible preset. | Select Compatible without Apply while the global controls are Custom; compare the readiness summary, manual download request, and queue request. |
| R3 | Clearing a format from an applied two-ID preset is serialized as “inherit,” so the stored ID returns in the resolved request. | Clear each selected stream in turn, capture both effective-options and queue requests, and verify the cleared stream remains explicitly absent. |
| R4 | A delayed queue acknowledgment clears a newer URL and its preview. | Hold the acknowledgment for submitted URLs A+B, type C while it is held, release it, and verify C and its preview remain. |
| R5 | A Deno install failure completes after the wizard closes and only updates hidden wizard text; visiting Deno also suppresses the normal startup prompt without an explicit defer. | Hold install until after Finish, fail it, and verify a visible install-recovery action. Verify deferral is explicit and does not persistently dismiss future reminders. |
| R6 | The hidden license frame fetches notices and constructs all package cards during startup, or lazy loading loses state on reopen. | Before first open assert no notice fetches/cards; open and search; close/reopen; verify one load, theme sync, and keyboard navigation. |
| A1 | The unchecked Flat UI destination checkbox has less than 3:1 boundary contrast in a resolved theme after pointer exit. | Measure the authored rest-state boundary against its adjacent row in dark, purple, and light themes with checkbox unchecked and pointer away. |
| A2 | The failed/cancelled queue action is visually named Copy Details but its accessible name omits those words or hostname. | Inspect the accessibility tree/name for a real failed row and require a name beginning with Copy Details and containing the source hostname. |
| A3 | Filtered Settings navigation sends Arrow, Home, or End focus to a hidden accordion heading. | Filter to two nonadjacent sections and exercise forward, backward, first, and last movement using actual keyboard input; all stops must be visible. |
| PR2 | A preview cached under one browser-cookie context is reused after the effective cookie context changes. | Use one controlled private fixture URL with two cookie settings and assert the automatic preview requests and displays the second context's metadata. |
| V4 | The NVENC search assertion assumes conversion/GPU settings are enabled, or misses the always-hidden macOS state. | Record hidden state and zero hits first, enable the prerequisites through visible controls on Windows/Linux, then record visible state and a hit; retain the macOS zero-hit check. |
| V5 | A wizard scenario's Deno reminder mutation leaks into later scenarios through a settings helper that spreads the previous profile. | Start each affected reload from a stated Deno reminder value and verify the wizard case restores its original value before it exits. |
| V6 | Forced-color rules are skipped because the engine omits support, or a keyboard trap is claimed when Tab did not move focus. | Parse authored forced-color declarations independently of browser feature support; record feature support separately. Use native keyboard input for the trap and classify no movement as not-proven. |
| V7 | Hosted fallback cases use development stubs, so postprocessing fails before custom-path fallback behavior is reached. | Run the media-dispatch scenarios with verified bundled FFmpeg/ffprobe, record fallback selection, and retain a successful postprocessed output. This media-dispatch fixture is outside this UI-polish batch. |

## Activity rows, queue report and app info from Rust (written before the change)

The renderer draws `ActivityRow`, `queue_item_report` and `AppInfo` instead of
deriving those facts. What the user sees must not change. Store, Flatpak and
failed-read builds are covered by `e2e/renderer-dom-checks`, because a renderer
reload drops any page-side `getAppInfo` stub.

| Row  | Failure | Check that must fail |
| ---- | ------- | -------------------- |
| RR-1 | A `partial` row leaves the Failed filter. | `activity-partial-success-output-action`: under Failed, the recorded partial row is listed. |
| RR-2 | The status element loses `failed partial`, the Partial label or the "saved of total" counts. | Same case: class, label and detail line of the partial row. |
| RR-3 | Open Folder is offered without a file, or is lost for a saved file. | Same case: the partial row opens its saved file, a failed record without outputs has no Open Folder. |
| RR-4 | A known error kind shows no summary, or the raw text is lost; an unknown error gains a summary. | `beta4-activity-error-summaries` on real records. |
| RR-5 | A record arriving at the cap, a re-sent list or an empty list is judged from old fields. | `activity-unseen-at-cap` and `activity-resend-no-unseen` with rows. |
| RR-6 | The copy action builds its own text, or the token reaches the clipboard. | `copies redacted diagnostics`: clipboard text equals `queueItemReport` and lacks the token. |
| RR-7 | A refused or thrown report still says "Copied", or writes to the clipboard. | `copies redacted diagnostics`, refused half: warning toast, no write, no success status. |
| RR-8 | The clipboard write starts only after the report arrived, outside the click, so WebKit refuses it. | `copies redacted diagnostics`: with the reply held, `write` has already started and holds no text. |
| RR-9 | A refused `write` leaves the report uncopied. | Same case: with `write` rejecting, the report arrives through `writeText`. |

## History, queue and progress controls (interface.spec.js)

- W1. A null or malformed legacy row can abort binding or hide valid siblings. Repeat a reload without clearing storage, check the valid row and exercise Settings, Escape and Download. Native history takes precedence once populated.
- W2. Custom controls, a status and a multiline queue input can clip every pending action in a minimum window. Check a complete row, scroll to the last action and hit-test it with normal and larger text after focus and blur.
- W3. The last line of a scrolling prompt may be unreachable from OK. Enter the message with Tab, return with Shift+Tab, use Page Down and Escape, verify the opener and no extra stop for a short replacement.
- W4. Two same-path watch links can have indistinguishable titles and accessible actions. A reorder can also change the label or reveal an arbitrary query token. Compare before and after Alt+Up, remove by ID and check the survivor.
- W5. Unknown progress can inherit zero or a previous percentage. Verify fill geometry, accessibility and failure text through unknown, determinate, unknown and failed states.
- P1. Reorder, append and removal can reconstruct unaffected controls, lose row state or leave stale positions. Exercise a full queue, compare DOM identities and check the first/last controls and surviving ID against the native snapshot.
- P1. Display snapshots can resend all request options at each revision. Compare encoded sizes, require 500 IDs with no request payloads, and verify that the full native read still contains the saved requests.

### Edits crossing a preset save or section reset

- D1. Save an applied preset with retention off, then turn retention on during
  the delayed write. The saved preset keeps its earlier value. Both files must
  survive the next conversion using the checked box.
- S1 and S6. Twice refuse a browser or channel change while a later section
  reset waits. After a successful reset no retained patch may resurrect the
  old choice on the next media ticket, unrelated edit or reload.
