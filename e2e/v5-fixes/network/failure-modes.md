# Network area failure modes

Written before the code changes for each section. Rows marked "Not E2E" are
verified by build commands or by review, because WebDriver cannot observe them.

## Wave 2 A7: preview and format cookie choice

Spec: `e2e/v5-fixes/network/preview-cookies.spec.js`, run by `run.mjs`. The spec
writes `preview-cookies.observations.json` into the runner's results directory,
and `preview-renderer.observations.json` for the 5.2 renderer checks below.
Each check names the row it proves. In E2E builds with
`ROSI_E2E_YTDLP_ARGS_LOG` set, both lookups record their yt-dlp argument list to
that file under the labels `get_formats` and `get_video_info`, redact the
`--proxy` value, and return before yt-dlp starts. The spec clears the log before
each call, so a check sees only its own call.

5.2 lookups take no cookie argument: `look_up_formats` and `look_up_video` send
the saved choice behind the settings ticket. Rows 1 to 3 and 14 to 16 covered
the removed argument and are gone; the other rows keep their numbers.

4. **Lookups stop following the saved setting.** With saved cookies on they pass
   the saved browser, with saved cookies off they pass none. Check
   `no-argument-follows-global`.
5. **A preset changes the cookie choice.** Presets carry no cookie fields, so a
   lookup that names one passes the saved browser with saved cookies on, and
   none with them off. Check `preset-lookup-keeps-saved-cookies`.
6. **A saved Windows `chrome` reaches the lookups.** On win32 a saved browser
   `chrome` passes `--cookies-from-browser firefox`. On other platforms it
   passes `chrome`. Check `windows-coerces-preview-browser`.
7. **Windows per-request `chrome` reaches downloads.** On win32
   `resolve_download_options` (the E2E adapter) with `browserChoice: "chrome"`
   returns `firefox`; on other platforms it returns `chrome`. Check
   `windows-coerces-request-browser`.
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
17. **The runner does not run the new spec.** The gate runs only
    `network/run.mjs`, which sets `ROSI_E2E_SPECS`. Run.mjs requires exactly 5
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
`updateSettings` refused, the toggle-off must not add a recorded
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
Download, Add to Queue and Queue start send a settings ticket, and Rust refuses
them.

H3.1. **The refused proxy resolves the save as successful.** The backend restores
the old proxy and reports `VALIDATION_ERROR` with `["upstreamProxy"]`, but the
waiter resolves true. Check `proxy-rejection-blocks-privacy-actions`: the
immediate save resolves false.
H3.2. **Download starts after the refusal.** Download's ticket covers the edit
made before the click. Check: `submit_download` answers `refused` with code
`settings`, and nothing is downloaded or recorded.
H3.3. **Pending proxy edits reach Preview or Formats.** Both used to resolve the
cookie choice while the 300 ms save was pending, sending the stored choice or
the direct route. Check: with the save unconfirmed, neither `getVideoInfo` nor
`getFormats` is called; after the refusal the input is restored and they are
still not called.
H3.4. **Start Queue ignores the refused edit.** Check: with a pending queue item
and a refused proxy save, `start_queue` is refused for settings and the item
stays pending.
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
H3.14. **An action taken with the refused value goes through.** Check
`proxy-refusal-settles-tokenless-save`: Add to Queue clicked in the same page
turn as a refused proxy edit queues nothing.
H3.15. **An earlier refusal blocks a later action on the restored value.** Check
`proxy-refusal-settles-tokenless-save`: the same Add to Queue clicked after the
proxy was restored queues the link.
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

## 5.2 blocking DNS wait wakes instead of polling

Scope: the wait in `resolve_system_dns_with_cancel` (`network_security.rs`).
The pool, its workers, its limits, and the async path do not change. The caller
polls the reply with a waker that unparks its own thread, then parks until a
wake-up or the deadline. A caller that sets the cancel flag unparks the waiting
thread. Checks are in the `bounded-dns-cancellation` scenario of
`security-release-checks.spec.js`.

B1. **Lost wake-up on the answer.** The worker replies between the pending poll
and the park. The poll registers the waker first, and an early unpark makes the
park return at once. A lost wake-up waits 5 s. Check: every one of 20 sequential
lookups is answered and their median is below 20 ms. The 25 ms poll loop fails
this check.
B2. **Lost wake-up on cancel.** The flag is set between the flag check and the
park. The canceller stores the flag before it unparks. Check:
`maxCallerReturnMs` stays below 1000.
B3. **The flag is set with no unpark.** The caller then waits for the answer or
the timeout. Same check as B2: the probe holds every answer at its gate until the
callers have returned, so only the unpark can release them early.
B4. **Cancel before the wait begins.** A flag already set returns before the job
is queued. A flag set after that test is read before the first park. Not
separately observable: review.
B5. **Answer racing cancel.** The flag is read before the reply on every pass, so
a cancel that is visible on wake-up returns no answer. A cancel set after that
read, with the answer already there, returns the answer, as before. Not E2E:
review.
B6. **Answer racing the timeout.** The deadline is read before the reply, so an
answer seen at or after 5 s is refused. Not E2E: review, because reaching it
needs an answer timed to the deadline.
B7. **Early or spurious wake-up, or a leftover unpark from an earlier lookup.**
A wake-up is never taken as an answer: the loop reads the flag, the remaining
time, and the reply again. Check: the 20 lookups of B1 run on one thread and all
return an answer.
B8. **Worker drop or panic.** Dropping the job drops the reply sender, which
wakes the caller, and a closed reply returns no answer. Not E2E: review.
B9. **Stopped pool.** A stopped pool rejects new jobs, and stopping drops the
queued jobs, which wakes their callers with no answer. Not E2E: the pool does
not stop while the app runs.
B10. **Late answer after timeout or cancel.** The reply receiver is gone with the
pending job, so the send fails and no later lookup can read it. A late unpark
only causes the wake-up of B7. Not E2E: review.
B11. **A cancelled queued job keeps its queue place.** The cancel call is
unchanged and removes it. Check: `cancelledWaits` above zero and
`pendingAfterDrain` zero.
B12. **A rejected job waits.** A full queue returns before any wait. Check:
`rejectedRequests` above zero and `maxCallerReturnMs` below 1000.
B13. **The caller is on a Tokio runtime thread.** A Tokio blocking call would
panic, so none is used. With the task's cooperative budget spent, the reply poll
would report pending and defer the wake-up to the thread that is parked; the
reply is polled unconstrained. Not E2E: review.
B14. **Busy waiting.** The wait is one park per wake-up, with no sleep. Not E2E:
review.
B15. **The measurement changes the capacity counters.** It runs after the final
snapshot. Check: `requestAttempts` stays 72.
B16. **The measurement passes without lookups.** A rejected or failed lookup
returns fast. Check: all 20 are counted as answered.

## 5.2 thin preview and format lookups (renderer)

Written before the code. Previews and format checks ask `look_up_video` and
`look_up_formats` with the settings ticket, and the renderer's own cookie,
preset, playlist mode, cache and privacy-token decisions are gone. Where H2 and
H3 above name a privacy token or a lookup that is "not called", the ticket now
does that work: the renderer may ask, and Rust must refuse.

T1. **Cookies turned off, then Preview in the same page turn, still sends them.**
The ticket must name the edit that was just made. Check
`same-turn-cookie-disable` in `preview-cookies.spec.js`: yt-dlp gets no cookie
argument, while the lookup before the edit had one.
T2. **A cached preview starts a lookup or shows the loading card again.** Check
`cached-preview-shown-at-once` in `preview-cookies.spec.js`: typing a URL seen
before shows the stored title although the source now answers another one.
T3. **The Preview button answers from the cache.** Same check: the click shows
the new title.
T4. **A cookie change leaves the old preview on screen.** Same check: turning
cookies on drops the card in the same page turn.
T5. **A deferred lookup refused by Rust is retried with a newer ticket.** Check
`scheduled-preview-blocked-after-quick-refusal` in
`ui-polish/settings-feedback.spec.js`: every reply to the scheduled lookup is a
`settings` refusal, no later one is asked, and the card stays hidden.
T6. **A lookup runs while a cookie or proxy edit is unconfirmed or refused.**
Check `proxy-rejection-blocks-privacy-actions` there: Preview and Formats get no
answer while the edit is held, and a `settings` refusal after it.
T7. **A manual refusal is silent or shows a generic sentence.** Same check: the
toast is Rust's sentence.
T8. **A failed cookie change auto-previews.** Check
`does not auto-preview after a failed cookie disable` in
`preview-cookies.spec.js`.
T9. **An older reply wins over a newer URL, cancel or manual preview.** Checks:
`renderer-dom-checks/preview.cjs` and `ui-polish/longterm-audit.spec.js`.
T10. **A refusal is taken for a cancel.** A barrier refusal can carry
`NOT_AVAILABLE`, so `details` is read before the code. Not E2E: review, the
refusal needs a save slower than the 10 s barrier.
T11. **The cancel of a superseded lookup lands after the new reservation and
stops the new one.** A superseding lookup sends no cancel; Rust's reservation
ends the old one. Not E2E: review, the order of two blocking tasks cannot be
forced.
T12. **The reschedule after an older change runs while a newer cookie or proxy
change is unconfirmed.** Only the newest change reschedules. Not E2E: review of
`prepareCookieContextPreview`.
T13. **A manual preview during the typing delay is followed by the automatic
one.** The manual click clears the timer. Not E2E: review.
T14. **Every keystroke or passive redraw takes a ticket.** A ticket is taken for
a user action or a new target URL only. Not E2E: review of the
`settingsTicket` callers.
T15. **A renderer check is missing, skipped or failed and the runner still
passes.** `run.mjs` requires exactly 2 passing observations in
`preview-renderer.observations.json`.
