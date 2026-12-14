# Wave 3 renderer and UI fixes: failure modes

Written before `wave3-renderer.spec.js` and the new `renderer-dom-checks` rows.
Each row names one way a Wave 3 fix could fail or regress, and the check that
must be able to fail for it. Rows marked "not driven" say why no check reaches
the case and what covers it instead.

The native spec drives the real renderer in the E2E binary. It wraps
`window.__ROSI_E2E__.api` methods to hold, record, or refuse a call, and it
restores every wrapper in `after`. Its report goes to
`e2e/artifacts/v5-fixes-ui-polish/<stamp>-wave3-renderer-<pid>/report.json`
with a `.sha256` sidecar. Every wait polls a state the code under test sets.
Fixed sleeps appear only where a negative must hold for a window, and each one
is named in its row.

The updater rows (E-H7) run in the jsdom diagnostic
`e2e/renderer-dom-checks/updater.cjs`, because the native updater state needs
a held artifact download that the renderer harness does not expose. `run.cjs`
gates them as guards. The report is
`e2e/artifacts/round3-renderer/renderer-dom-checks.json`.

Scenario names are the `scenario(...)` names in `wave3-renderer.spec.js`.

## E-H1: stale cancelled manual start

1. **The stale stop is unscoped and ends a newer download.** Stopping with no
   id, or with another session's id, kills the download the user started next.
   Check `wave3-stale-stop-is-scoped`: the held start N is released after N+1 is
   live. The only `cancelDownload` argument is N's own `sessionId`, and N+1's
   yt-dlp process is still alive once N is cancelled.
2. **The stale stop is never sent, so the cancelled session runs on.** Check
   `wave3-stale-stop-is-scoped`: after release, the cancel wrapper records N's
   `sessionId` and N's activity entry ends `cancelled`.
3. **A stop is sent while the start is still pending.** Check
   `wave3-stale-stop-is-scoped`: the cancel wrapper records 0 calls before the
   held start is released.
4. **The newer download is refused because the stale start owns the slot.**
   Check `wave3-stale-stop-is-scoped`: N+1 is admitted (its process appears
   before the release). If the backend refuses it, the scenario fails.

## E-H2: preset request fields

5. **An unapplied preset sends its stored values.** Selecting a preset and not
   applying it must send `presetId` and the per-URL keys only. Check
   `wave3-preset-request-shape` (unapplied): the download request keys are a
   subset of `url`, `outputPath`, `presetId`, `videoFormat`, `audioFormat`,
   `playlist`, and `presetId` equals the selected preset's id.
6. **An applied, unedited preset sends more than `presetId`.** Check
   `wave3-preset-request-shape` (applied): after Apply and a download, the
   request keys are exactly `url`, optional `outputPath`, and `presetId`.
7. **An applied then edited preset drops the edited key or sends the others.**
   Check `wave3-preset-request-shape` (edited): after toggling
   `#embedMetadataToggle`, the request carries `presetId` and `embedMetadata`
   and no other option key.
8. **Deleting a preset closes `#presetPopover`.** Check
   `wave3-preset-delete-keeps-popover`: after Delete is confirmed, the popover
   stays visible, `#presetStatus` reads "Deleted …", and focus is inside the
   popover within 5 s.
9. **Deleting a preset leaves focus on the disabled Delete button.** Check
   `wave3-preset-delete-keeps-popover`: the focused element is inside the
   popover and is not `#deletePresetBtn`.

## E-H4: Ask Every Time and the saved folder

10. **Turning Ask Every Time on or off rewrites `downloadFolder`.** Check
    `wave3-ask-every-time-keeps-folder`: with a folder saved, toggling Ask Every
    Time on, then off, leaves the backend `downloadFolder` equal to the saved
    folder. The readiness text reads "ROSI will ask where to save this download."
    while it is on.

## E-H5: effective-options summary refresh

11. **A format change leaves the summary on the old state.** Check
    `wave3-summary-refreshes`: after a real format lookup, choosing an entry in
    `#videoFormat` makes a new `resolveDownloadOptions` request that carries that
    `videoFormat`, and `#downloadOutputSummary` leaves the `resolved` state until
    the reply lands.
12. **Clearing the URL leaves the old resolved summary in place.** Check
    `wave3-summary-refreshes`: after `#clearUrl`, `#downloadOutputSummary` has
    `data-state="profile-preview"`. The value is set in code, so no input event
    reaches the summary.

## E-H7: update check while an update download runs (jsdom)

13. **A manual check during a download waits for the manual-check timeout.** Guard
    `updater-busy-refusal-immediate` in `run.cjs`, fed by `updater.cjs`: with a download marked
    active, a manual check shows "An update is already downloading." at once,
    the button is not `loading`, no `check_for_updates` command is sent, and no
    modal opens within 1 s. The harness starts the check with
    `updater.checkForUpdates()` because the download bindings that bind
    `#checkUpdateBtn` do not run there.
14. **A background status ends the manual check UI.** Guard
    `updater-background-status-keeps-manual-check` in `run.cjs`, fed by `updater.cjs`: a
    `background`-origin `not-available` event leaves the manual check's button
    loading. A `manual`-origin event for the same status clears it.

## E-H8: wizard save failure and newer settings

15. **A failed skip leaves `wizardSaving` set.** Check
    `wave3-wizard-save-failure-recovers`: after a stubbed save failure on
    `#wizard-skip`, `#wizard-error` is visible, `#wizard-next` and
    `#wizard-skip` are enabled, and the wizard is still open. After the real
    save is restored, a second Skip closes the wizard. A stuck `wizardSaving`
    would ignore that second click.
16. **A newer settings file does not refuse a download.** Check
    `wave3-newer-version-refuses-download`: with `saveSettings` answering
    `NEWER_VERSION`, a Download press shows "Could not save download settings."
    and the `downloadVideo` wrapper records 0 calls.

## Queue completion

17. **A failed Clear leaves the run in `stopping`, so the drain never notifies,
    or the notice reports 0 and 0.** Check `wave3-queue-complete-after-failed-clear`:
    with a stubbed `clearQueue` refusal during a running queue, the drain still
    sends exactly one `Queue Complete` notice, its body is `N completed, M
failed.` with N + M equal to 2, and it is never `0 completed, 0 failed.`.

## Shortcuts

18. **Caps Lock makes Cmd/Ctrl+D or Cmd/Ctrl+F do nothing.** The handler compares
    `event.key` in lowercase. Check `wave3-shortcuts-caps-lock`: a keydown with
    key `D` opens the "Restart Application" modal, and a keydown with key `F`
    moves focus to `#url` and selects it.
19. **Cmd/Ctrl+F with the sidebar open moves focus into the inert URL field.**
    Check `wave3-shortcuts-caps-lock`: with the sidebar open, the same keydown
    leaves focus outside `#url` and leaves `#url` unselected.

## Accessibility DOM

20. **The header or footer sits inside `#main-content`, so main inert does not
    reach them.** Check `wave3-a11y-regions`: `.top-bar` and `.main-footer` are
    not descendants of `#main-content`.
21. **Chrome stays interactive under a modal.** Check `wave3-a11y-regions`: while
    the Restart modal is open, `.skip-link`, `.top-bar`, and `.main-footer` are
    `inert`, and `.top-bar` and `.main-footer` are also `aria-hidden="true"`
    (`setMainContentInert` sets `aria-hidden` on those two regions only). All
    three clear when the modal closes.
22. **`#downloadReadiness` is replaced, not kept, so its text is not announced.**
    Check `wave3-a11y-readiness-status`: the node is the same element before and
    after the text changes, it has `role="status"`, its text reads the Ask Every
    Time message, then clears once a folder is set.
23. **Settings search matches rows the platform hides.** Check
    `wave3-a11y-settings-search`: on macOS the GPU type row (`#gpuTypeContainer`,
    hidden by `applyPlatformUi`) must not make a section match "NVENC". Expected
    to fail: the observed result is "1 section matches your search.", the
    matching row is the visible Conversion row, and `gpuTypeHidden` is true. See
    Unfinished in the report.
24. **A settings section loses its `.settings-section-inner` wrapper.** Check
    `wave3-a11y-section-inner`: each of the 5 `.settings-section` elements
    contains exactly one `.settings-section-inner`.
25. **Queue progress is rebuilt on each tick.** Check `wave3-queue-progress-node`:
    the `.queue-item-progress` element tagged on the first tick is the same node
    after the percent or details text changes, and only one such element exists.
26. **The licenses iframe ignores Flat UI changes until it reloads.** Check
    `wave3-a11y-licenses-flat-ui`: toggling `#flatUiToggle` sets and clears
    `data-flat-ui` on the licenses frame's root element without reopening
    licenses.

## Not driven

- **Preset delete save failure keeps the removed preset in memory.** The row
  needs a failing save during a confirmed delete. Source review only:
  `bind/presets.ts` restores `previous` when `saved` is false.
- **The wizard Finish path (not Skip) on save failure.** Same code path as
  Skip through `closeWizard`. Source review only.

## Beta.3 renderer repairs (written before implementation)

27. **An invalid playlist range still overwrites a saved preset.** Check
    `audit-r1-invalid-range-does-not-overwrite`: save range 2–4, submit an
    invalid same-name 8–2 overwrite, and assert no settings save, no success
    status, and the original range after reload.
28. **A selected Compatible preset still inherits the global Custom format
    guard.** Check `audit-r2-readiness-and-submit-use-selected-preset`: without
    Apply, readiness must resolve, manual Download must reach the bridge, and
    Queue must resolve the same preset id and effective profile.
29. **Clearing an applied preset format falls back to its stored id.** Check
    `audit-r3-cleared-format-stays-absent`: clear video and audio selections
    separately and assert both effective-options results and the queued
    snapshot omit the cleared format while retaining the other selection.
30. **A delayed batch acknowledgment clears a newer URL edit.** Check
    `audit-r4-new-url-survives-batch-ack`: hold Add to Queue for A+B, type C,
    release the response, and verify C remains with its own preview metadata.
31. **Cookie changes reuse private preview metadata or allow an older reply to
    repaint it.** Check `audit-pr2-preview-follows-cookie-context`: hold one
    lookup, change the browser-cookie setting, and assert the stale result is
    ignored and the current URL is previewed with the new controlled response.
32. **Finishing onboarding hides a pending Deno failure or reopens the prompt
    the step already answered.** Check `audit-r5-deno-feedback-survives-finish`:
    hold the installer across Finish, fail it, and assert a visible recovery
    action; on systems without automatic install, the Deno step has already
    shown the missing result, so Finish must not reopen the same startup
    reminder (beta.4, see `deno-installer/failure-modes.md` item 24).
33. **License notices load before the user opens Licenses, or reopening causes
    a second document load.** Check `audit-r6-license-frame-loads-on-demand`:
    before first open there are no package cards or notice source; first open
    loads the notice document; close/reopen reuses it and preserves theme,
    search, and keyboard access.
34. **The checkbox rest state is still below 3:1 in one Flat UI theme.** Check
    `audit-a1-checkbox-rest-contrast`: with the pointer moved away and the
    control unchecked, resolve border/adjacent colors in dark, purple, and
    light themes and assert the lowest channel ratio is at least 3:1.
35. **The Copy Details control's computed name does not start with its visible
    label or loses its host.** Check `audit-a2-copy-details-name` with a real
    failed queue row and WebDriver's computed accessible label.
36. **Settings heading navigation focuses a hidden section after filtering.**
    Check `audit-a3-filtered-heading-navigation`: find a query that leaves two
    nonadjacent sections, then use keyboard ArrowDown, ArrowUp, Home, and End;
    every focus stop must be one of the visible headings.
37. **NVENC search assumes the prior settings profile.** The existing
    `wave3-a11y-settings-search` case must first record a hidden/no-hit state,
    enable conversion and GPU acceleration through the visible controls on
    Windows/Linux, and then record a visible hit. macOS must retain its
    always-hidden/no-hit assertion.
38. **The wizard case's Deno reminder setting contaminates later UI cases.**
    Check `wave3-wizard-save-failure-recovers`: restore explicit test
    preconditions before the scenario exits, even after a failure; the suite's
    after hook still restores the user's original settings.

## Audit 5.1.0 pre-stable: preset gating and preview context

39. **An unapplied Custom preset with no format IDs blocks manual Download while
    Add to Queue accepts it.** With the global profile Compatible, the Custom
    format controls are hidden, so the block points at a control the user
    cannot see. Check `audit-pre-unapplied-custom-preset-not-blocked`: with the
    preset selected and not applied, the readiness summary resolves, Download
    reaches `downloadVideo` with `presetId` and no other option key, and Add to
    Queue stores the same preset id. The same case keeps the block where it
    belongs: with the global profile Custom, empty format controls, and the
    preset supplying no formats, Download shows "Choose a video or audio quality
    first" and the bridge records 0 calls.
40. **An applied older preset with a muxed video ID and an audio ID sends the
    audio ID.** Apply runs `syncFormatSelectionConstraints()`, which clears the
    audio select when the video format already has audio, before the applied
    snapshot is taken. The snapshot then has no audio, so the preset ID is sent
    with both IDs and Rust reports "requested format is not available". Check
    `audit-pre-muxed-preset-omits-audio-id`: after Apply with a stubbed format
    list whose video ID is `audioVideo`, the download request carries no
    `presetId` and no `audioFormat`, and `videoFormat` is the chosen video ID.
41. **Resetting the Browser section leaves a private-context preview in the
    cache.** `applySectionReset` saves the cookie keys but does not call
    `invalidatePreviewCookieContext()`. Check
    `audit-pre-browser-reset-refreshes-preview`: with a cached private-context
    preview for the current URL, a confirmed Browser section reset starts a new
    lookup with browser cookies off, and the preview shows "Public title".
42. **Importing settings leaves a private-context preview in the cache.** The
    Import handler does not call `invalidatePreviewCookieContext()` after an
    import that reports `imported: true`. Check
    `audit-pre-import-refreshes-preview`: with the same cached preview, an
    import reply of `imported: true` starts a new lookup for the current URL
    (the `getVideoInfo` call count grows). The import reply is stubbed at the
    bridge, so the native file dialog is not driven here.
43. **The first-open fetch assertion depends on WebKit resource timing.** WKWebView
    on the Tauri custom protocol does not reliably list `bundled-licenses.json`
    in `performance.getEntriesByType("resource")`, even when the frame rendered
    the cards. Check `audit-r6-license-frame-loads-on-demand`: first open must
    render manifest-derived content instead: the FFmpeg component summary built
    from `bundled-licenses.json`, the bundled notice labels, and package cards
    under `#cargo-licenses-container`. At first open `window.__wave3.licenseLoadCount`
    is exactly 1. Reopen must keep the count at 1 and reuse the tagged document.
    Resource entries are recorded for diagnosis but are not required.
