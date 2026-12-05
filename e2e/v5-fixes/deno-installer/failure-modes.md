# Deno installer failure modes

Written before the fix. Each item names how the automatic Deno install can
fail and what ROSI must do instead.

1. **Package manager missing (macOS).** Homebrew is not part of macOS. A bare
   `brew` spawn on a Mac without it fails with
   `No such file or directory (os error 2)`, after ROSI already asked to
   install "through your system package manager". ROSI must look for `brew`
   by absolute path before it shows the confirm dialog. When none is found it
   must return a failure that names Homebrew and points at the official
   instructions, without showing the dialog or spawning anything.
2. **Package manager missing (Windows).** winget is absent on Windows 10 LTSC,
   Server, and fresh accounts before App Installer registers, and is hidden
   when `%LOCALAPPDATA%\Microsoft\WindowsApps` is not on PATH. A bare
   `winget.exe` spawn fails with `program not found`. Same rule as item 1,
   naming winget.
3. **winget app execution alias.** `winget.exe` in WindowsApps is a zero-byte
   reparse point. A metadata check that follows the reparse point can fail
   even though the alias launches. Detection must not follow it.
4. **Homebrew symlink.** `/opt/homebrew/bin/brew` is a symlink into the
   Homebrew checkout. Detection must follow it and accept a regular file
   target.
5. **msstore source failure.** Without `--source winget`, winget also queries
   the msstore source, which fails on offline or locked-down networks even
   when the winget source works. The install must use the winget source only.
6. **Misleading dialog.** The confirm dialog must name the tool it will run
   (Homebrew or winget), not a generic "system package manager".
7. **Dead-end failure modal.** After any install failure, the reminder modal
   and the setup wizard must offer the official installation instructions
   (`https://docs.deno.com/runtime/getting_started/installation/`), not the
   Deno home page, and must still show the error text.
8. **Linux.** No automatic install exists. The backend must keep returning the
   instructions error, and the UI must keep offering only the instructions.
9. **Native dialog blocks automation.** The missing-package-manager path must
   return before any native dialog, so a WebDriver run can drive it end to
   end against the real backend.
10. **Shutdown waits on the confirm dialog.** The install slot is held while
    the confirm dialog is open, and that dialog has no timeout. Shutdown must
    wait only while the package manager process runs (bounded by the install
    timeout), never on an unanswered dialog. Not drivable by WebDriver: the
    dialog is native. Checked by reading `shutdown_with_close_generation` and
    `install` together.
11. **Install starts under a shutdown.** If the user confirms the dialog after
    shutdown has begun, the package manager must not be started: it would be
    killed when ROSI exits. The install returns `cancelled`. If shutdown
    fails and ROSI stays open, a later install must be allowed again.

# Stable-readiness findings: version floor, shutdown marker, late install

Written before the fix for three findings from the 5.1.0 beta.3 audit. The
bundled yt-dlp (2026.11.23) needs Deno 2.3.0 or newer.

12. **Old Deno counts as installed (N1).** `deno --version` reports 2.2.9, the
    detector accepts any three-part version, so onboarding reports success
    while JavaScript-dependent downloads fail. The backend must treat a Deno
    below 2.3.0 as not installed, so `check_deno_installed` returns false and
    the reminder and wizard offer the same install path as a missing Deno.
    The wording must say "missing or older than 2.3.0". Check: a `deno` script
    in the probe directory that prints `deno 2.2.9 ...` makes
    `checkDenoInstalled` false. Windows has no script fixture (the probe needs
    a PE `deno.exe`), so the case is not runnable there.
13. **Boundary and numeric order (N1).** 2.3.0 is accepted, and 2.10.0 is
    accepted. A string comparison would reject 2.10.0, so the parts must be
    compared as numbers. Check: both fixtures make `checkDenoInstalled` true.
14. **Prerelease and build metadata (N1).** Under semver, `2.3.0-rc.1` sorts
    before `2.3.0`, so it is rejected. `2.4.0-rc.1` is above the floor and is
    accepted. Build metadata (`2.3.0+abc`) does not change precedence and is
    accepted. Check each fixture's result.
15. **Garbage is rejected safely (N1).** A first line that is not `deno X.Y.Z`
    (empty output, `deno` alone, `deno 2.3`, `deno 2.3.x`, `deno 2.3.-1`,
    `deno 99999999999999999999.0.0`, a non-deno first line) returns false. A
    valid `deno` line on the second line does not count, because only the first
    line is read. The app keeps responding and nothing panics.
16. **macOS Dock reopen clears the shutdown marker (N2).** A normal close on
    macOS runs shutdown, which sets `SHUTDOWN_STARTED`, and keeps the process in
    the Dock. Reopening the main window must clear that marker when no quit is
    under way, so a later confirmed Deno install is not returned as cancelled.
    Check: after close and a Dock reopen (`osascript ... reopen`) the renderer
    answers again. The marker itself is not observable without a native confirm
    dialog, so it is checked by reading `show_main_window` and
    `shutdown_with_close_generation` (the same way as item 10).
17. **Quit keeps its meaning (N2).** A quit or restart sets `APP_QUITTING`
    before shutdown. A reopen while `APP_QUITTING` is set must not clear the
    marker, and the reopen path must not build a window. A failed shutdown
    still resets the marker (existing behavior), so ROSI can install again
    while it stays open.
18. **Shutdown waits for a running install (N2, existing).** The reset must not
    weaken item 10: shutdown still waits only on a running package manager, and
    a reopen never starts an installer.
19. **Finish during a running install (R5).** The user presses Finish while the
    wizard's install is still running. The wizard closes, and the startup Deno
    prompt must not open at the same time (it would start a second install
    request). Check: Finish with a pending install shows no startup prompt.
20. **Late success is silent (R5).** The install succeeds after Finish. The
    result is written only into the hidden wizard status. Required: a success
    toast in the main window, and no further Deno prompt. Check: resolve a
    stubbed `installDeno` with success after Finish, then check for the toast and
    that no modal opened.
21. **Late failure has no visible retry (R5).** The install fails after Finish.
    The modal offers only the instructions. Required: a failure modal that
    shows the error text, with an "Install Deno" retry button that reuses the
    install action, plus "Open Install Instructions" and "OK". Check: the
    failure modal lists those three buttons and shows the stubbed error.
22. **Retry reuses the install action (R5).** Pressing "Install Deno" in the
    late failure modal calls `installDeno` again and shows the new result. A
    second success shows the toast. Check: two `installDeno` calls, then the
    toast.
23. **Late cancellation is silent (R5).** The user cancels the confirm dialog
    after Finish. Required: a visible "Installation Cancelled" modal in the main
    window. Check: the stubbed result `{ cancelled: true }` shows that modal.
24. **Visiting the Deno step is not an answer (R5).** Visiting the wizard's Deno
    step with Deno missing, then finishing without installing, must leave the
    startup prompt to run. Only a verified Deno (2.3.0 or newer), a successful
    install, or an install still running at Finish (handoff, item 19) suppresses
    it. Check: Finish after the visit shows the startup "Deno Required" modal.
