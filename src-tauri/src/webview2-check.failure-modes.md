# WebView2 runtime detection failure modes

Scope: `webview2_runtime_present()` (Windows) and `report_missing_webview2()` in `main.rs`.
Detection must use `tauri::webview_version()` (wry's `GetAvailableCoreWebView2BrowserVersionString`)
and must never spawn a child process.

## Must report missing (dialog + exit)

1. No Evergreen Runtime and no Fixed Version runtime: the API fails with
   `HRESULT_FROM_WIN32(ERROR_FILE_NOT_FOUND)` (0x80070002) or an empty/whitespace version string.
2. A registry "Prevent access to registry editing tools" policy or a missing `reg.exe` must not
   mask an actually missing runtime (the API does not use `reg.exe`).
3. `WEBVIEW2_BROWSER_EXECUTABLE_FOLDER` set but pointing at an unusable Fixed Version folder:
   the API decides; ROSI must not claim presence from an EdgeUpdate key.

## Must report present (no dialog, normal window creation)

4. Evergreen Runtime installed: API returns a non-empty version.
5. Fixed Version runtime selected through `WEBVIEW2_BROWSER_EXECUTABLE_FOLDER`: the API honors it
   and returns that version even with no EdgeUpdate client key.
6. `reg.exe` blocked by policy, missing, or failing to spawn: irrelevant, since no child process
   is launched.
7. Any error other than "runtime not found" (loader failure, access denied, invalid folder,
   unexpected HRESULT): log a warning and treat as present so normal window creation decides.

## Error classification hazards

8. Matching the localized human-readable message ("not found") is unsafe on non-English Windows.
   Only match the locale-independent HRESULT hex codes emitted by wry's error chain
   (`0x80070002` = `ERROR_FILE_NOT_FOUND`, `0x80070490` = `ERROR_NOT_FOUND`).
9. Hex formatting is uppercase (`{:#010X}`); matching must be ASCII case-insensitive.
10. A failure whose message lacks a recognized HRESULT must fall through to "present + warning",
    not to "missing", so an unknown loader error cannot permanently block startup.
11. An `Ok` result with an empty or whitespace-only version is a positive "not found" answer.

## Non-functional invariants

12. No console flash and no per-launch process overhead on Windows (zero child processes).
13. The call happens in `setup` before window creation and must not require COM/event-loop
    initialization (the loader version query is a plain exported function call).
14. Non-Windows builds keep the existing `true` stub and unchanged dialog/call-site behavior.
15. Remove now-dead `CREATE_NO_WINDOW` usage in `main.rs` only; `process_util.rs` stays untouched.
