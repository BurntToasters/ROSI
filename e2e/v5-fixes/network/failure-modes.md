# Network area failure modes

Written before the code changes for each section. Rows marked "Not E2E" are
verified by build commands or by review, because WebDriver cannot observe them.

## Wave 2 A7: preview and format cookie choice

Spec: `e2e/v5-fixes/network/preview-cookies.spec.js`, run by `run.mjs`. The spec
writes `preview-cookies.observations.json` into the runner's results directory.
Each check names the row it proves. In E2E builds with
`ROSI_E2E_YTDLP_ARGS_LOG` set, `get_formats` and `get_video_info` record their
yt-dlp argument list to that file, redact the `--proxy` value, and return before
yt-dlp starts. The spec clears the log before each call, so a check sees only
its own call.

Scope: `src-tauri/src/media_info.rs` (optional cookie choice on both commands,
E2E capture), `src-tauri/src/download_options.rs` (Windows coercion of a
per-request `browserChoice`, shared with the listing path),
`src/api.ts`, `src/commands.ts`, `src/engine/formats.ts`, and
`src/engine/preview-controller.ts`.

1. **Explicit choice is ignored, so listings use the global setting.** With
   global cookies off, a listing or preview given `{ hookBrowser: true,
browserChoice: "firefox" }` still passes no cookie arguments. Check
   `explicit-choice-reaches-listing-and-preview`: the recorded `get_formats` and
   `get_video_info` argument lists contain `--cookies-from-browser firefox`.
2. **Explicit `false` does not win over a global `true`.** With global cookies on,
   `{ hookBrowser: false }` still passes cookie arguments. Check
   `explicit-false-suppresses-global`: neither recorded call contains
   `--cookies-from-browser`.
3. **A partial choice ignores the saved flag.** `{ browserChoice: "firefox" }`
   without `hookBrowser` must keep the saved `hookBrowser` value. The spec sets
   the saved flag on, so a version that drops the flag fails. Check
   `partial-choice-keeps-saved-flag`.
4. **No-argument calls stop following the global setting.** Calls without the new
   argument are the old path: with global cookies on they pass the saved browser,
   with global cookies off they pass none. Check `no-argument-follows-global`.
   The global values differ from the choices used in rows 1 and 2, so a no-op
   fallback cannot pass by accident.
5. **Listing ignores the saved choice in the other direction.** Global on with
   choice off must not pass the saved browser, which is row 2. A partial choice
   that replaces the browser but keeps the saved flag is row 3.
6. **Windows per-request `chrome` reaches the listing path.** On win32 a preview
   given `browserChoice: "chrome"` passes `--cookies-from-browser firefox`. On
   other platforms it passes `chrome`. Check `windows-coerces-preview-browser`.
7. **Windows per-request `chrome` reaches downloads.** On win32
   `resolve_download_options` with `browserChoice: "chrome"` returns `firefox`; on
   other platforms it returns `chrome`. The download path copies this same
   resolved value. Check `windows-coerces-request-browser`.
8. **The coercion runs on every platform.** A Windows-only rule that also
   rewrites `chrome` on macOS or Linux breaks rows 6 and 7 there. Both checks
   compare against the platform value, not a fixed `firefox`.
9. **A recorded call comes from an earlier call.** Without clearing the log, a
   check reads a stale entry and passes. The spec deletes the log before each
   call and requires exactly one entry for that command.
10. **Nothing is recorded because validation rejects the URL first.** The capture
    runs after URL validation. The spec uses an `https` URL that passes the
    syntactic check. A missing entry fails the check, it does not pass.
11. **The log leaks proxy credentials into the retained artifact.** The
    ephemeral proxy URL is an argument after `--proxy`. Check `log-redacts-proxy`:
    every logged `--proxy` value is `<redacted>`.
12. **Capture runs in a production build.** The capture is compiled only under
    `feature = "e2e"`. Not E2E: `cargo check` and `cargo clippy` without
    `--features e2e` plus source review that every capture symbol is cfg-gated.
13. **Capture write failure hides the real result.** An unwritable log returns an
    error from the command, which is visible to the spec as a missing entry
    (row 10). Not E2E: review only.
14. **The renderer does not pass the next download's choice.** The renderer
    resolves its download overrides with `resolve_download_options` and passes
    the result. Not E2E: while the presets and the renderer download overrides
    carry no cookie fields, the resolved value equals the saved setting, so this
    cannot be told apart from row 4 in WebDriver. Covered by typecheck and review.
15. **Renderer resolve failure or a cancel during resolve starts an uncancelled
    fetch.** A failed resolve falls back to the saved setting. A cancel during
    the resolve must not start the listing or preview request. Not E2E: review of
    the `wasCancelled` and request-token checks before the second call.
16. **The IPC shape changes for existing callers.** The new arguments are
    optional and absent when not given, so older callers keep working. Row 4
    covers the no-argument call. Not E2E: `src/generated/ipc-types.ts` is
    unchanged, checked by `git diff`.
17. **The runner does not run the new spec.** The gate runs only
    `network/run.mjs`, which sets `ROSI_E2E_SPECS`. Run.mjs requires exactly 7
    passing preview-cookie observations, so a missing or skipped spec fails the
    area.

## H2: failed browser-cookie disable (renderer)

The cookie toggle and browser choice are privacy settings: Preview, Formats, and
downloads read them from the saved file. A failed or rejected save must not be
treated as a committed context change. Check names refer to
`preview-cookies.spec.js` (WebDriver assertions, no new observation) and
`ui-polish/settings-feedback.spec.js`.

H2.1. **`persistCookieContextChange` ignores the save result.** Its
`.then(() => ...)` runs on failure, so a refused disable still invalidates and
auto-previews. Check `failed-cookie-disable-does-not-preview`: with
`saveSettings` refused, the toggle-off must not add a recorded
`--cookies-from-browser` lookup after the failure.
H2.2. **Automatic preview uses the stored cookies after the failed disable.** The
renderer shows cookies off while the file still says on, so any auto lookup uses
the old private context. Same check: `get_video_info` stays absent from the
capture log after the refused save.
H2.3. **The old preview survives until the save answers.** Invalidation must be
immediate: the cached title/thumbnail and any in-flight lookup belong to the old
context. Not E2E: review that the change handler invalidates before awaiting
`persistSettings`, so no save result can keep the old card alive.
H2.4. **A format lookup started under the old context repaints after the
change.** Invalidation must also cancel the in-flight format request. Not E2E:
review that `invalidatePreviewCookieContext` calls `invalidateFormatRequest`.
H2.5. **A failed save is retried by a preview, and the retry still uses stale
cookies.** Preview and Formats must require confirmed current privacy settings;
they may flush a pending privacy edit, and must dispatch nothing when that save
fails or is rejected. Check `proxy-rejection-blocks-privacy-actions` in
`ui-polish/settings-feedback.spec.js`, which starts each action while the proxy
save is unconfirmed and asserts no Preview/Formats/Download/Queue-start call.
H2.6. **A later confirmed save skips the fresh lookup.** Only after the save
answers true may the renderer auto-schedule a new preview, using the now-current
cookies. Not E2E: review of the success-only
`reschedulePreviewAfterConfirmedCookieContext` call in
`persistCookieContextChange`.
H2.7. **Every preview writes settings.** Requiring confirmation must not turn
Preview into an unconditional save. Not E2E: review that `confirmPrivacySettings`
returns without saving when the privacy values already match the
backend-confirmed snapshot.
H2.8. **The stale-failure fallback uses saved cookies.** A failed confirmation
must stop the lookup instead of letting `resolveNextDownloadCookieChoice` return
null and Rust fall back to the saved setting. Check row H2.5.

## H3: rejected or pending upstream proxy (renderer)

A partial settings save can refuse `upstreamProxy` while storing the other
fields. Renderer actions that read the saved file must see that rejection.

H3.1. **The refused proxy resolves the save as successful.** The backend restores
the old proxy and reports `VALIDATION_ERROR` with `["upstreamProxy"]`, but the
waiter resolves true. Check `proxy-rejection-blocks-privacy-actions`: the
immediate save resolves false.
H3.2. **Download dispatches after the refusal.** Download awaits
`persistSettings({ immediate: true })`; a true result starts it with the old
proxy. Check: `downloadVideo` is not called after the refused edit.
H3.3. **Pending proxy edits reach Preview or Formats.** Both used to resolve the
cookie choice while the 300 ms save was pending, sending the stored choice or
the direct route. Check: with the save unconfirmed, neither `getVideoInfo` nor
`getFormats` is called; after the refusal the input is restored and they are
still not called.
H3.4. **Start Queue skips the flush.** The handler used to call `startQueue`
directly. Check: with a pending queue item and a refused proxy save,
`startQueue` is not called.
H3.5. **A queued or in-flight save reports success for a rejected proxy.**
Waiters enqueued before the rejection settle from that save. Check row H3.1 for
the immediate waiter; `settleSettingsSaveWaiters` also marks the debounced
waiter whose captured proxy is the rejected value. Not separately observable in
WebDriver beyond H3.1.
H3.6. **An unrelated partial save is discarded.** Only the refused privacy keys
are restored; the other fields the backend stored stay saved. Not E2E: review of
the existing `getSettings` reconcile in `drainSettingsSaves`, unchanged by this
fix.
H3.7. **`NEWER_VERSION` and close behavior change.** The newer-file path still
resolves waiters false and lets lifecycle callers proceed through
`newerVersionOwnsSettings()`. Covered by `ui-polish/settings-close-audit.spec.js`;
the privacy rejection does not set that code.
H3.8. **Revisions move because of the new waiters.** Privacy confirmation must
not bump settings revisions or make a rejected edit look saved. Not E2E: review
that restores stay inside `reconcilingSettings` and the rejection still uses the
existing snapshot revision.
H3.9. **A proxy edit leaves the old preview and format lookup alive.** The proxy
`change` handler must invalidate immediately, and the Application section reset
must do the same before its save. Only a confirmed save reschedules. Not E2E:
review of `bindApplicationSectionControls` and `applySectionReset`; the proxy
gate case covers the held-save dispatch path.
H3.10. **A refusal is forgotten when an unrelated edit bumps the revision.** The
immediate waiter is advanced to the newer revision at
`settleSettingsSaveWaiters`, so the following save used to resolve it true. Not
E2E: review that `privacyFailed` is set before the revision branches, so the flag
survives the bump; the proxy gate case covers the basic refusal.
H3.11. **An action that is already waiting misses a refusal.** Download captures
a privacy token before extraction and awaits its confirmation afterward;
replay, Add to Queue, Preview, Formats, and Queue start pass the same token. A
refusal after capture resolves them false even after the refused value is
restored. Check `proxy-rejection-blocks-privacy-actions`; Download and Queue
start are the paths that wait before persisting.
H3.12. **A quick toggle back looks confirmed while the first save is still in
flight.** `confirmPrivacySettings` must count a privacy save in flight as
unconfirmed and re-save the visible value. Not E2E: review of
`privacySaveInFlight` and `hasPendingPrivacySave`; the proxy gate case proves the
pending-save path does not dispatch.
H3.13. **A failed preset resolve silently falls back to saved cookies.** With a
preset selected, Preview and Formats must fail closed instead of sending no
choice and letting Rust use the saved (possibly authenticated) cookies. Not E2E:
the preset type has no cookie fields today, so the failure cannot be produced
through the shipped controls; review of `NextDownloadCookieResolution`.
H3.14. **A tokenless waiter for the refused value resolves true.** The refusal
passes `rejectedPrivacy` to `settleSettingsSaveWaiters`, but the comparison was
negated (`!settingsValuesMatch`), so waiters whose captured value is the refused
one were not marked and resolved on the partial save's `saved = true`. Check
`proxy-refusal-settles-tokenless-save`: a tokenless
`persistSettings({ immediate: true })` started in the same page turn as a
refused proxy edit resolves false, and the input is restored.
H3.15. **An unrelated refusal fails a waiter holding a distinct value.** The
same negated comparison marked waiters whose captured value was the corrected
one, so a successful corrected edit reported false. Check
`proxy-refusal-settles-tokenless-save`, which enqueues both waiters behind one
held save: the waiter holding the refused value resolves false and the waiter
holding the restored value resolves true.
H3.16. **A scheduled auto-preview captures the refusal epoch too late.**
`schedulePreview` armed the 450 ms timer, but `runVideoPreview` captured the
epoch only when the timer fired, so a refusal between scheduling and the timer
was invisible and the lookup ran with the restored route. Check
`scheduled-preview-blocked-after-quick-refusal`: change the proxy and input a
fresh URL in one page turn; after the debounce has passed, `getVideoInfo` was
not called. The manual Preview click after the refusal still issues one lookup.
H3.17. **A queued-again preview or a save callback drops its scheduling
token.** When a lookup is already running, the deferred URL is stored in
`pendingPreviewUrl` and run from the `finally` block; that path must reuse the
token captured when it was scheduled. A successful change callback can also
reschedule after an overlapping refusal (for example a successful cookie change
whose waiter settles after a rejected proxy save), so the handler captures the
epoch before it saves and passes it to
`reschedulePreviewAfterConfirmedCookieContext`. Not E2E: review of
`pendingPreviewPrivacyToken` and the token argument on the reschedule.
H3.18. **A multi-link field reaches an automatic preview.** The URL field holds
a queue batch such as `https://example.org/a https://other.invalid/b`;
`isValidUrl` accepts that space-joined text as one URL, so a confirmed
cookie/proxy change used to reschedule an automatic preview for the batch.
`schedulePreview` now refuses a field with more than one valid token, reusing
the same link rules as the URL input. Not E2E in this spec: the integration
manager runs the runtime check; this row records the review of the guard.

## Beta.3 wave 2: IPv6 documentation range 3fff::/20 (ip_policy.rs)

Covered by the `ipv6-documentation-literal` case in `network-policy.spec.js`.
`is_public_ipv6` treats `3fff::/20` as non-public. The second 16-bit group must
have its top four bits zero, so the mask is `0xf000`. The earlier `0xfff0` mask
checked the wrong bits and let `3fff:0010::1` count as public. The case sends
that literal to `getFormats` and `addToQueue`; both must stop at the URL
pre-check, with no connection.

1. `3fff:0010::1` (second group `0x0010`): non-public with `0xf000`. Check:
   `getFormats` returns `INVALID_URL`, and the queue adds nothing and skips one.
2. The boundary `3fff:0fff::1` (top four bits of the second group zero): also
   non-public. NOT run; the case uses the documented example.
3. `3fff:1000::1` (outside `/20`): must be treated as public by the mask. NOT
   run: it would reach the network and the result would depend on the host's
   connectivity, so the control is not safe to run here.
4. The same rule for the address policy matrix (`policyMatrix.addresses`) is
   covered by the existing `address-policy-matrix` case, which uses the
   product's fixed table. That table is not changed here.
5. Windows: IPv6 literal handling is the same code; no Windows run here.
