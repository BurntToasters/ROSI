# Updater engine: cancelled download (failure modes)

Current behaviour (finding A3, `src-tauri/src/updater.rs`, U2 in
`e2e/v5-fixes/updater-engine/failure-modes.md`): a cancel or a channel change stops
the transfer and frees the engine and its candidate at once. A check right after
the cancel proceeds, and a download of the cancelled candidate is refused silently
as `cancelled`. The "still stopping" window described in the superseded rows no longer exists.

Superseded rows: CB1 to CB7 described the old stopping window, when the plugin could
not abort a transfer and a cancelled one held the engine until it ended. They are kept
as history and marked "replaced" with the U2 row that now covers each failure mode.
CB8 (a live transfer refuses a check as `busy`) still holds.

The scenario in `cancelled-busy.spec.js` holds the artifact response, cancels, asserts
the post-cancel rows CB1 to CB5, releases the held response, and asserts that the
aborted transfer settled as cancelled. Each row below is one `checks` entry in its
report with `invariantPassed`. The spec has no `CB6` or `CB7` entry any more.

| ID   | Failure mode                                                                                                                   | Guard                                                                                | Proof                                                                                                                                                           |
| ---- | ------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| CB1 (replaced by U2-2) | `check_for_updates` answers `null` while only a cancelled transfer holds the engine, so the button spins 30 s                  | `begin_check` returns a message refusal when the only holder is a cancelled download | Check during the held window returns `{reason: "message"}` in under 5 s                                                                                         |
| CB2 (replaced by U2-2) | The refusal message is empty or generic, so the user cannot tell why                                                           | One shared message constant that says the previous download is still stopping        | The refusal and the download error both contain "still stopping"                                                                                                |
| CB3 (replaced by U2-2) | The refused check or download emits `checking`, `error`, or any status, so the renderer shows a started check or a stray error | Refusal paths return before `emit_status` and before any feed request                | No new `engineStatuses` entry and no new `/latest-` request during the held window                                                                              |
| CB4 (replaced by U2-2) | `download_update` during the stopping window still says "A download is already in progress." or answers cancelled (silent)     | `begin_download` returns `DownloadOutcome::error` with the stopping message          | Download returns `{success: false, cancelled: false, error: <stopping message>}` in under 5 s                                                                   |
| CB5 (replaced by U2-3) | The refused download starts a second transfer (second `/artifacts/` request, second active download)                           | The refusal happens before generation and `active` are set                           | `/artifacts/` request count is unchanged while the first transfer is held                                                                                       |
| CB6 (replaced by U2-4) | The refusal aborts, releases, or re-labels the held transfer, so it is reported as downloaded or never settles                 | Refusal paths do not touch `active`, `pending`, or `downloads`                       | After release the held download resolves `{success: false, cancelled: true, error: null}`, no `downloaded` status, no open modal                                |
| CB7 (replaced by U2-2 and U2-5) | After the transfer settles the engine stays refused (stuck `active`) or the cancelled candidate stays pending                  | `finish_download` takes `active` and releases the cancelled candidate                | After release a manual check requests the feed and offers 9.0.7 ("Update Available!")                                                                           |
| CB8  | A live (not cancelled) transfer holds the engine: a check is refused as `busy` with the Wave 2 message, and a refused check emits no status | `busy()` is true for any active transfer (`updater.rs`); the Busy variant is the explicit refusal reason | While a live transfer is held: check returns `reason: "busy"` with CHECK_BUSY_TEXT and no feed request; no updater status is emitted in the 500 ms window; download returns "A download is already in progress." (was `null` before the Wave 2 Busy variant; updated in this change) |
| CB9 (replaced by U2-2) | The refusal is wrongly returned while an install holds the engine (not a stopping download)                                    | Refusal requires `!installing` and `active.cancelled`                                | Not proven by E2E: an install cannot start while a transfer is active, so this state is unreachable from the flow. Covered by reading `busy()`/`begin_install`. |
| CB10 (replaced by U2-2) | A channel change during the stopping window loses its later check, so the new channel's update is never offered                | `finish_download` still spawns a check when `recheck_target` is set (unchanged)      | Existing: `e2e/state-updater.spec.js` generation scenario (`waitForAvailable("9.0.0")` after the held B settles). Not changed by this scenario.                 |

## A5: options commands off the main thread

`resolve_download_options` and `resolve_preset_options` (`src-tauri/src/download_options.rs`)
become `#[tauri::command(async)]`. The signatures stay the same, so the renderer
contract must not change.

| ID   | Failure mode                                                                                  | Guard                                            | Proof                                                                                                                                                             |
| ---- | --------------------------------------------------------------------------------------------- | ------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A5-1 | The async change breaks argument decoding or the envelope the renderer reads                  | Signatures unchanged; only the attribute changes | `e2e_resolve_download_options` with a URL returns `{ok: true, data: {url, ...}}`; `resolve_preset_options` with an unknown preset returns `{ok: false, error: {...}}` |
| A5-2 | The command still runs on the main thread, so a slow download folder still freezes the window | `async` attribute on both commands               | Not observable from the renderer. Checked by reading the attribute and `cargo check`/`cargo clippy`.                                                              |

## Wave 2 additions (checked by the same spec)

- Origin tag: the accepted manual check emits `checking` with `origin: "manual"`
  before the modal opens. Checked in the test body before CB1. A background
  check's origin is not exercised here.
- A refused check (busy) emits no `updater-status` event. Checked by
  the status count in the CB8 window.
- Not covered: `spawn_check()` refusing before `Checking` when the engine is
  idle but another check is in flight (`checks` counter). Not reproduced without
  a second concurrent check.
