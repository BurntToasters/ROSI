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
    Check: after close and a Dock reopen the renderer answers again. The test
    sends the reopen Apple Event to the E2E process id, because the bundle id
    can belong to a separately installed ROSI; AppleScript by bundle id would
    reach that instance instead. The marker itself is not observable without a
    native confirm dialog, so it is checked by reading `show_main_window` and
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
24. **Visiting the Deno step is not an answer (R5, revised in beta.4).** Seeing
    a settled result on the wizard's Deno step (installed, missing, install
    failed, or install cancelled) is the answer, so Finish must not reopen the
    same startup "Deno Required" prompt. Check
    `visit-result-suppresses-startup-prompt`: Finish after the missing state
    shows no modal, and a later launch with the reminder still enabled does show
    it. A fixed 500 ms window covers the immediate startup recheck; the stub's
    call count proves the recheck did not run. Two cases are still not an
    answer: passing through while the check is still "checking"
    (`checking-finish-keeps-startup-prompt`) and skipping the wizard
    (`skip-keeps-startup-prompt`) must both show the normal startup prompt. A
    check that could not run is also a shown result, and is not re-run at
    startup.

# Beta.4 wiring fixes: one startup install flow and no second prompt

25. **Startup cancellation keeps its own dead-end text.** The startup "Install"
    path showed "Deno installation was cancelled." with no shared wording.
    Required: the shared `UI_MESSAGES.wizard.denoCancelled` text and one OK.
    Check `startup-cancel-shared-text` with a stubbed cancellation.
26. **The startup install drops its busy prompt.** Required: while the installer
    runs, "Installing Deno..." stays up with its disabled button. Check
    `startup-cancel-shared-text`: a held `installDeno` shows that prompt with
    `aria-busy="true"` before the held result is released.
27. **A startup failure offers no retry.** The old startup failure modal had
    only the instructions and OK. Required: the shared failure modal with
    "Install Deno", "Open Install Instructions", and OK, and the retry calls
    `installDeno` again. Check `startup-failure-offers-retry`.
28. **The official-instructions sentence repeats.** An error that already names
    the official instructions must not gain a second copy. Check
    `startup-failure-offers-retry`: the stubbed error includes the sentence and
    the modal displays it once.

# After beta.4: release the marker when the app stays open

29. **A refused restart or reset leaves the marker set.** A successful
    pre-install flush sets `SHUTDOWN_STARTED`. If the settings reset save or the
    update install then fails and ROSI stays open, a later confirmed Deno
    install was returned as cancelled forever. Required: every operation that
    joins the preflush owns a separate claim and releases only that claim when
    it cannot leave the app; the marker clears when the last claim is released.
    A nested plugin-hook join and the final exit add no claim. Check the marker
    through `e2e_updater_probe.shutdownStarted`:
    `updater-engine-channel-change-during-install` sees it true while the
    install holds, `updater-engine-restart-refusal-retry` sees it false after
    the refusal and retry, `shutdown-claim-overlap` keeps it true after a failed
    reset releases its claim and sees it clear after the held install fails, and
    the settings-reset failure case in `e2e/state-updater.spec.js` sees it false
    after the failed save.

# Beta.4 M2: yt-dlp must use the Deno executable that passed the probe

Written before the fix. `check_deno_installed` accepted any Deno at or above
2.3.0 wherever it found one, but the yt-dlp arguments added nothing for Deno.
yt-dlp then resolved a bare `deno` from PATH, which can select an older,
unsupported installation that precedes the supported one.

30. **An unsupported Deno wins on PATH.** A machine can have Deno 2.2.9 first on
    PATH and Deno 2.5.1 later, or in `~/.deno/bin`. Detection passes because it
    finds the supported file, but yt-dlp runs the unsupported one and its
    JavaScript challenge fails. Required: the shared runtime arguments name the
    probed executable with `--js-runtimes deno:<exact path>` so PATH order
    cannot override it.
31. **Only one operation gets the path.** Downloads and read-only discovery
    (formats, playlist, metadata probes) build their common arguments in
    different modules. Required: both consume the same shared runtime-argument
    builder; neither adds a private copy or `--no-js-runtimes`.
32. **A stale path outlives the installation.** The retained executable can be
    removed, replaced by an older build, or lose its execute permission. The
    path is paired with its size and modification time; a mismatch invalidates
    it and the bounded probe runs again. A cached unsupported result must not
    keep a working older path alive.
33. **Install does not refresh the path.** winget links Deno under a different
    directory than `~/.deno/bin`, and Homebrew can replace a symlink target. A
    successful install must discard the previous result, probe again on the
    install worker, and retain the new executable. A failed or cancelled
    install must leave the previous working result untouched.
34. **Startup reminders are skipped.** The reminder check is skipped when the
    user dismissed it or when the Flatpak build hides it, so no probe runs in
    that launch. Required: the first request that needs runtime arguments
    resolves the executable on its blocking worker with the existing bounded
    probe. The result lives only in this process; no cache file from an earlier
    install or another machine can be used.
35. **Command generation blocks on a scan.** Building arguments runs on
    blocking download and discovery workers, but not the coordinator or session
    owner. A 10-second probe per operation would stall request handling.
    Required: a settled result is reused without spawning anything; only a
    missing result or a removed or replaced executable triggers one bounded
    probe on the blocking worker. The lock is held across that probe so
    concurrent requests share it, and no per-command scans follow.
36. **Flatpak gains a host path it cannot run.** The Flatpak sandbox cannot run
    a Deno installed on the host, and the bundled Node.js remains the runtime
    supplied there. Required: the Flatpak keeps exactly its existing
    `--js-runtimes node:/app/lib/rosi/js-runtime/node`, never a Deno path, and a
    missing Node file keeps the argument absent.
37. **E2E isolation leaks or is bypassed.** E2E builds point detection at
    `ROSI_E2E_DENO_PROBE_DIR`, and no detection result is written to disk.
    Repeated fixture rewrites must take effect immediately: an explicit check
    always probes, and a command-side reuse is invalidated when the fixture's
    size or modification time changes.
38. **Cancellation and shutdown wait on detection.** Probes use the existing
    bounded check timeout and are not part of the install slot. The on-demand
    probe runs on a blocking request worker, not the coordinator or session
    owner, and no background thread is involved.
39. **The path is mangled.** Executables under a directory with spaces or
    non-ASCII characters must arrive as one `deno:<path>` argv element, with no
    added shell quoting because yt-dlp is spawned without a shell.

Check: the existing `version-floor-fixtures` case ends by writing a POSIX
`deno 2.5.1` fixture, asking the real backend to detect it, starting a loopback
download, and reading the announced yt-dlp command. It must contain
`--js-runtimes deno:<fixture>` and must not contain `--no-js-runtimes`.
Windows already skips this case because the probe needs a PE executable, and
the fixture rewrite keeps the suite's empty-probe isolation. The E2E report
stays under `e2e/artifacts/v5-fixes-deno-installer/`.

## Package-manager exit and runtime verification (T5)

An installer can exit successfully while the runtime is missing, below the
supported floor, or too slow. Use the isolated macOS Homebrew fixture and
the real post-install probe. Each case must fail with guidance, and the
next supported runtime must be accepted on recheck and on installation.
Only the fixture may bypass the confirmation dialog. Never invoke a host
package manager in this suite.
