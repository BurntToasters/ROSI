# macOS update keeps the Dock item: failure modes

Bug (5.1.0-beta.1): after an in-app update and restart, the Dock shows two
ROSI icons. The pinned one is the old app; the second is the relaunched one.
Quitting the second and clicking the pinned one opens the installed app.

Cause: the vendored updater moved the whole installed `ROSI.app` directory to a
sibling backup, moved the new bundle into its place, then deleted the backup.
The running app's Dock tile follows its bundle by file id (inode), not by
path, so the pinned tile followed the old directory into the backup. The
backup was then deleted, and the relaunched app at the original path got a
tile of its own. Zinnia had the same bug and fixed it the same
way (Zinnia commit f9d0c75).

Fix: the outer `ROSI.app` directory stays where it is. Only its `Contents`
directory is swapped. The backup is a sibling directory that holds the old
`Contents`, so it still passes the same bundle identity checks.

Later finding (5.1.0-beta.5 to beta.6): LaunchServices logs showed the outer
bundle inode was unchanged, but Tauri 2.12.7 still used `/usr/bin/open -n -g`
before the old process exited. That created a second, UUID LaunchServices
instance and an extra Dock tile, so checking only the outer inode could not
catch it. Fix: the embedded `src-tauri/src/macos-update-relaunch.sh` waits
for the old PID to exit via `kill -0` (bounded to about 30 seconds), then
runs `/usr/bin/open -g "$bundle" --args "$@"` without `-n`. If `open` fails,
it tries again every 0.5 seconds, 10 attempts at most.

Written before the change:

| #   | Failure mode                                                                            | Required behavior                                                                                                                                                                                                  |
| --- | --------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 1   | The update replaces the outer `.app` directory, so the Dock tile follows the old one    | The outer directory keeps its inode through a successful update, and a file reference URL made before the update resolves to the installed path afterward, not to the backup.                                      |
| 2   | The staged bundle has no `Contents`, or the wrong identity                              | Install fails before anything in the installed app changes (existing staged checks run first).                                                                                                                     |
| 3   | Moving the new `Contents` in fails partway (cross-volume copy error)                    | The partial new `Contents` is removed and the old `Contents` is moved back. The outer inode is unchanged and the backup directory is gone.                                                                         |
| 4   | The rollback in row 3 also fails                                                        | The backup directory with the old `Contents` is kept for the next recovery pass, and the error says so.                                                                                                            |
| 5   | A backup from an earlier interrupted update exists and the installed app is complete    | The validated backup is retired first (existing recovery), then the update proceeds.                                                                                                                               |
| 6   | The installed app is incomplete and a complete backup exists (interrupted update)       | Recovery moves the backup's `Contents` into the installed directory instead of renaming the backup over it, so the outer inode survives recovery too. A 5.0.x whole-bundle backup recovers the same way.           |
| 7   | The installed path is missing, a file, or a symlink, and a complete backup exists       | Recovery replaces it with a real directory and moves the backup's `Contents` into it.                                                                                                                              |
| 8   | `/Applications` is not user-writable, so the AppleScript admin path runs                | The admin script swaps `Contents` the same way, keeps every identity check, quotes every path, and restores the old `Contents` on failure without nesting it inside a partial `Contents`.                          |
| 9   | The staging directory is left behind next to the app                                    | After a successful install the empty staging directory is removed (it was kept on purpose before, because it had become the live app).                                                                             |
| 10  | LaunchServices keeps the old version's metadata                                         | The installed directory is still touched after the swap, as before.                                                                                                                                                |
| 11  | Relaunch runs before the old process exits                                              | The relaunch script waits until the old PID is gone (`kill -0` no longer succeeds) before invoking `/usr/bin/open`; no launch is recorded while a live predecessor exists.                                         |
| 12  | Relaunch uses `-n` or `--new`, creating a new LaunchServices instance                   | Exactly one normal `/usr/bin/open -g "$bundle" --args "$@"` invocation happens; neither `-n` nor `--new` is passed.                                                                                                |
| 13  | The bundle path or arguments break on spaces, quotes, or shell metacharacters           | The exact absolute bundle path and every original app argument (skipping argv0), including empty and shell-sensitive values, reach `open` and the launched fixture unchanged and correctly quoted.                 |
| 14  | Relaunch launches zero times or more than once                                          | After the predecessor exits, the script exits successfully and the fixture records exactly one launch; absent or duplicate launches fail the check.                                                                |
| 15  | The old process never exits (timeout)                                                   | The relaunch script stops waiting at its bounded timeout (about 30 seconds) rather than hanging forever; the E2E check bounds every wait and releases its own dummy predecessor instead of sleeping 30s.           |
| 16  | The check only proves the outer inode survived, not that restart is normal              | The gate runs the actual embedded relaunch script against a live predecessor and observes one normal launch after release, so an unchanged inode cannot pass while the relaunch still starts a new instance early. |
| 17  | LaunchServices refuses the first `open` because it has not yet dropped the old instance | A failed `open` is retried without `-n`. The fixture still records exactly one launch with the exact arguments, and ROSI does not stay closed after an update.                                                     |
| 18  | `open` never succeeds                                                                   | The script stops after 10 attempts with a non-zero status instead of retrying forever, and records no launch.                                                                                                      |

Proof:

- `macos_update_keeps_dock_identity` in
  `src-tauri/vendor/tauri-plugin-updater/src/updater.rs` runs the real
  `install_inner` against a fixture install in a temporary directory. Before
  the update it makes a Foundation file reference URL (by file id, through
  `osascript -l JavaScript`) for the installed app, then checks rows 1, 9 and 10. A control first runs the old whole-bundle rename and requires the same
  probe to resolve to the backup, so the probe can see the bug. A path
  bookmark is not used as proof: it resolves by path while the path exists,
  so it passes with the old code too. Rows 2 to 7 run the same transaction
  with bad input or injected failures. Row 8 runs the real AppleScript handler
  without the administrator clause: once normally, once with the `Contents`
  move replaced by `/usr/bin/false`, and once recovering from a backup.
- These tests run in the gate's `vendorUpdater` step on macOS. With
  `ROSI_MACOS_DOCK_REPORT=<path>` set, `macos_update_keeps_dock_identity` writes its
  measurements to that file. `npm run test:e2e:macos-update-dock` runs it and
  writes `e2e/artifacts/macos-update-dock-report.json`.
- `scripts/e2e-macos-update-dock.mjs` (run by
  `npm run test:e2e:macos-update-dock` after the updater tests) reads the
  actual `src-tauri/src/macos-update-relaunch.sh`, runs it as
  `/bin/sh -x -c <script contents> <fixed $0> <old pid> <bundle> <app args>`
  with a live dummy predecessor, checks the trace shows it is waiting and no
  open or launch occurs before release, then releases the predecessor and
  requires exactly one `/usr/bin/open -g` for the exact quoted
  shell-sensitive bundle path and `--args`, with no `-n`/`--new`. Two more
  runs cover rows 17 and 18: one moves the fixture bundle into place only after
  the first `open` has failed, the other never provides a bundle. It uses real
  LaunchServices with a disposable unique `LSUIElement` temp app whose shell
  executable records NUL-delimited argv, and requires exactly one launch with
  the exact forwarded arguments including spaces, metacharacters and an empty
  argument. Waits are bounded and only its own temp app, predecessor and
  script process are cleaned up, including on failure. Evidence is kept in the
  `relaunch` field of `e2e/artifacts/macos-update-dock-report.json` alongside
  the existing report fields; failure also clears `report.ok`. This does not
  prove a visible pinned Dock tile.
- Manual (needs a signed build and a real Dock): start from a signed beta
  build that already contains this relaunch fix, pin ROSI, update in the app
  to the next signed beta, restart, and confirm that one pinned ROSI tile is
  present and the app shows the updated version. Do it once with a
  user-writable `/Applications/ROSI.app` and once with an admin-owned one. An
  upgrade from a build without this fix (for example beta.5 to beta.6) does
  not exercise the new relaunch script on the old side and is not this check.

### 5.2 Beta 2 U6

If the volume cannot exchange directory entries atomically, leave the live
app untouched. Exercise failure to undo an exchange after validation fails,
including an unsupported reverse exchange. Keep the old copy at a named
recovery path outside temporary staging. Run the exact privileged script
against a disposable install without elevation, interrupt it immediately
before and after the exchange and check both Contents and the outer file ID.

### 5.2 Beta 2 audit UPD-2

Written before the repair. An administrator update that stops after it made
the backup leaves a hidden folder beside the app. The user cannot read it, so
every later update stops before the administrator prompt.

- The backup cannot be read. Ask for an administrator instead of failing.
  The test removes all permissions from the folder, as its owner cannot read
  it then either.
- The backup is only partly deleted. It cannot restore anything while the
  installed app is complete, so remove it. Do so without an administrator
  when the user may, and in the script otherwise.
- A complete backup of another app, a file or a link at that path is not
  ROSI's. Never remove it, and name the path in the error.
- The backup stays private to the administrator. The script must leave it
  readable, so that the next update can check it without a prompt.
- An incomplete backup beside an incomplete app must still stop the update.
