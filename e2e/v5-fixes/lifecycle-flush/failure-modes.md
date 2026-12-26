# Lifecycle flush: download activity saved at exit (Beta.3 A11a)

STATUS: NOT COVERED. The two specs drafted for this inventory (`activity-flush.spec.js`, `activity-flush-failed-exit.spec.js`) were removed. The app exits itself through plugin:process|exit, so the WebDriver session cannot be ended cleanly (session DELETE gets ECONNREFUSED), and the failed-exit case logged no shutdown line. This area has no spec and is not wired into the gate. A failed
activity save keeps the record in memory and sets `PENDING`
(src-tauri/src/activity.rs). `activity::flush_pending` saves it again at
shutdown. Shutdown runs from the close flow (window.rs), the forced close, and
`RunEvent::Exit` (main.rs). The spec makes the save fail by making the data
folder read-only while a download completes, then restores it and exits the app
through `plugin:process|exit`, which runs `RunEvent::Exit`.

Rows are numbered as the case checks; "NOT RUN" means not covered by this spec.

1. A download completes while the data folder is read-only: the record reaches
   the in-memory activity list (`getDownloadActivity`) and not the file
   (`download-activity.json` does not name the URL). Check: the file is absent or
   lacks the URL after a 1 s settle.
2. After the folder is writable again and the app exits through
   `plugin:process|exit`, `RunEvent::Exit` runs `window::shutdown`, which calls
   `flush_pending`. The file then holds the record with `outcome: "success"`.
   Check: the file names the URL once with `outcome: "success"`.
3. The record is saved once, not duplicated (the save clears PENDING). Check:
   exactly one entry with the URL.
4. Flush failure at exit: the folder is still read-only when the app exits. The
   shutdown returns an error, the log says the save failed, the app still exits,
   and the file does not gain the record. Check: exit completes (port released),
   the file lacks the URL, and `rosi.log` has "Could not save download activity"
   or "Could not confirm the final" (the shutdown error line, see window.rs).
   NOTE: this case needs the data folder to stay read-only through exit; the
   spec restores the mode only after the check.
5. A newer-schema activity file is kept, not overwritten (`is_newer_schema_file`
   branch in `flush_pending`). NOT RUN: it needs a seeded newer file and a
   persist failure; covered by the persistence runner's `activity-newer-schema`
   seed (existing).
6. Forced close (`force_close`) also calls `flush_pending` and logs a failure
   without blocking. NOT RUN: it needs the close-without-saving dialog, which
   WebDriver cannot dismiss in E2E builds.
7. macOS quit or restart (`shutdown` on the main thread): same function as
   row 2. NOT RUN here.
8. Idle flush: nothing pending, no write. NOT RUN as a separate case: row 3
   would show a second write only if the flag were wrong.
9. Windows: the read-only attribute does not stop writes into a directory the
   way POSIX mode bits do. The case is recorded as skipped on win32 with an
   allowance. Linux: same mode-bit behavior as macOS; NOT run on this host.

## Close, restart and startup

- An unblurred proxy, subtitle or tool field can be newer than the edit queue.
  Commit it and drain all pending edits before acknowledging close or restart.
  Suspend interactive changes during the final handoff, restoring the controls
  if the attempt fails or is withdrawn (state-updater.spec.js).
- Startup must reach a visible, listening renderer even if queue restoration
  blocks. A mutation cannot overtake restoration. Idle shutdown must not wait
  on an unrelated Activity read. A real writer requires durability or a bounded
  error with a retry choice (persistence's queue-idle-close-backup profile).
- On macOS, the safety reveal must not consume listener readiness. Settings
  and Licenses each reach their own window once. Discard unclaimed actions on
  destruction. Verify native termination, menu and Dock Quit during active work
  or delayed saves, including cancellation, retry and the no-window case.
  Real Dock UI and OS logout require foreground platform verification.
