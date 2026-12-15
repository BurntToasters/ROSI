> [!NOTE]
> 🅱️ This is a Beta build.

# ⬇️ Downloads

| <img height="20" src="https://github.com/user-attachments/assets/340d360e-79b1-4c70-bfab-d944085f75df" /> Windows                                                                                                  | <img height="20" src="https://github.com/user-attachments/assets/42d7e887-4616-4e8c-b1d3-e44e01340f8c" /> macOS                                                                                                                                                                                                              | <img height="20" src="https://github.com/user-attachments/assets/e0cc4f33-4516-408b-9c5c-be71a3ac316b" /> Linux    |
| :----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :----------------------------------------------------------------------------------------------------------------- |
| **EXE: [x64](https://github.com/BurntToasters/ROSI/releases/download/v5.1.0-beta.8/ROSI-Windows-x64.exe) / [arm64](https://github.com/BurntToasters/ROSI/releases/download/v5.1.0-beta.8/ROSI-Windows-arm64.exe)** | **DMG: [arm64](https://github.com/BurntToasters/ROSI/releases/download/v5.1.0-beta.8/ROSI-MacOS-arm64.dmg) / [x64](https://github.com/BurntToasters/ROSI/releases/download/v5.1.0-beta.8/ROSI-MacOS-x64.dmg) / [universal](https://github.com/BurntToasters/ROSI/releases/download/v5.1.0-beta.8/ROSI-MacOS-universal.dmg)** | **AppImage:** [x64](https://github.com/BurntToasters/ROSI/releases/download/v5.1.0-beta.8/ROSI-Linux-x64.AppImage) |
| <div align="center"><a href="https://apps.microsoft.com/detail/9p4q134b2jw3?referrer=appbadge&mode=direct"><img src="https://get.microsoft.com/images/en-us%20dark.svg" width="150"/></a></div>                    | **ZIP: [arm64](https://github.com/BurntToasters/ROSI/releases/download/v5.1.0-beta.8/ROSI-MacOS-arm64.zip) / [x64](https://github.com/BurntToasters/ROSI/releases/download/v5.1.0-beta.8/ROSI-MacOS-x64.zip) / [universal](https://github.com/BurntToasters/ROSI/releases/download/v5.1.0-beta.8/ROSI-MacOS-universal.zip)** | **Flatpak:** [x64](https://github.com/BurntToasters/ROSI/releases/download/v5.1.0-beta.8/ROSI-Linux-x64.flatpak)   |

> macOS downloads require macOS 15 or later.
> Native arm64 builds run on Apple silicon; native x64 builds run on Intel and
> under Rosetta on Apple silicon. Universal builds run on both architectures.

> [!IMPORTANT]
> The `.sig` files in this repo are NOT normal GPG signatures. They are for Tauri V2's updater to verify the integrity of updates before downloading and installing.
> The `.asc` files are my normal GPG signatures which you can verify using my GPG Public Key: https://tuxedo.rosie.run/GPG/BurntToasters_0xF2FBC20F_public.asc
> ⚠️ ROSI 5 Linux downloads are x64-only: AppImage and Flatpak. ARM64 build wiring remains for future development, but ARM64 downloads are not supported in v5.

> [!NOTE]
> These downloads include FFmpeg (GPL-2.0-or-later) and the official yt-dlp binary (GPL-3.0-or-later as a whole). Where to get the source code for both: [THIRD-PARTY-NOTICES](https://github.com/BurntToasters/ROSI/blob/main/THIRD-PARTY-NOTICES.md).

### ℹ️ Enjoying ROSI? Consider [❤️ Supporting Me! ❤️](https://rosie.run/support)

ROSI! A cross platform yt-dlp GUI built on Tauri V2!

## Changes in `v5.1.0-beta.8:`

- **Fix:** (add release notes)

## Changes in `v5.1.0-beta.7:`

- **Updater:** On macOS, an in-app update now waits for the old version to exit before reopening ROSI in its existing Dock item. It no longer forces a new app instance, which could leave a duplicate ROSI icon in the Dock after restart.
- **Known limitation:** Earlier betas, including beta.5 and beta.6, still run their old restart code when updating to beta.7, so the duplicate icon can appear once during that upgrade. Updates from beta.7 to later builds use the fix.

## Changes in `v5.1.0-beta.6:`

- **General:** This release is for testing past changes to the updater.

## Changes in `v5.1.0-beta.5:`

- **YT-DLP:** Updated `yt-dlp` to `2026.12.12`.
- **PKG:** Updated packages.

## Changes in `v5.1.0-beta.4:`

- **YT-DLP:** Updated yt-dlp to `2026.12.06`.
- **Downloads:** Many failed downloads in one session no longer block every later download. A download that fails partway now cleans up its unfinished files, and a full recovery list no longer stops new downloads. Completed video or audio streams from a failed merge are still kept for recovery.
- **Downloads:** After a crash, separate video and audio files are kept even when the merged file also survived, so you may see both. Delete the extra copies if you don't need them.
- **Downloads:** If one playlist entry fails, ROSI keeps its completed video and audio streams even when other entries finish converting. The error shows the recovery folder.
- **Formats:** A saved Custom preset or queued download that pairs a video format already containing audio with a separate audio format now downloads the video format on its own instead of failing.
- **Formats:** Download uses the playlist range and format selected when you clicked, even if you edit the URL while ROSI reads the links.
- **Formats:** When a source offers only unsupported transports, the failure names that restriction and points to HTTP(S) media instead of suggesting Best Video.
- **Windows:** ROSI checks for the WebView2 runtime without running `reg.exe`, so it starts on systems where registry tools are blocked or a fixed-version runtime is used.
- **Privacy:** Logs, the Console panel, and copied queue diagnostics hide query strings, fragments, and sign-in details, including in links with apostrophes. Queue and Activity entries keep the full link for replay.
- **Privacy:** Preview, Formats, Download, and Queue wait for cookie and proxy changes to save. If a change fails, the pending action stops.
- **Queue:** A queue backup saved by a newer ROSI version is kept unchanged. ROSI still saves the current queue and shows one notice per launch.
- **Queue:** If ROSI cannot read your queue at startup, it pauses changes to protect the file. Once the file is readable, retrying reloads the saved items.
- **Queue:** Adding several links by typing, pasting, or dropping them stays a queue action even when they resolve to one item. ROSI skips comment lines and counts rejected links.
- **Queue:** Queuing the same playlist shown in the main field keeps its selected range and formats when the link has a `#fragment`.
- **Downloads:** A delayed paste or drop keeps a newer edit to the URL field. Queue progress stays visible when a manual download has just finished, and Custom mode asks for a missing format before asking for a folder.
- **Settings:** If ROSI cannot read your settings file, it pauses previews, format lookups, and new downloads. The error names the file and ROSI leaves it unchanged.
- **Activity:** Common failures (HTTP 403, 404, 429 and unsupported links) show a plain explanation, with the original error underneath.
- **Activity:** A temporary failure to read history at startup no longer lets the next download replace earlier entries.
- **Updater:** A background check no longer strands a manual check, and slow feed retries no longer show a timeout followed by a successful result.
- **Updater:** Checking again while an update downloads or installs no longer leaves Check spinning. Choosing Later on a new prompt cancels a pending Restart Now from the previous prompt.
- **Setup:** Finishing setup after the Deno step showed its result no longer asks about Deno a second time.
- **Deno:** Installing Deno from the startup prompt uses the same cancellation and failure messages as setup, including a Retry button.
- **Deno:** yt-dlp uses the exact Deno executable that passed the version check, so an older Deno earlier on PATH cannot replace it. A finished install refreshes the path.
- **Accessibility:** The update progress bar no longer pulses when the system asks for reduced motion.
- **Known limitation:** On macOS, an update that needs an administrator password (for example on a standard account) still replaces the app in two steps, so an interruption at that moment can leave the app needing a reinstall.

## Changes in `v5.1.0-beta.3:`

- **Downloads:** On Windows, finishing a download retries briefly when another program (such as an antivirus scanner) holds the file, instead of failing and leaving the file in staging.
- **Downloads:** Cancelling a fragmented or multi-format download now cleans up its staging files.
- **Downloads:** Cancelling a download that was writing a thumbnail or subtitles to embed now cleans up those files too, instead of keeping the staging folder and reporting an error.
- **Queue:** Quitting during a playlist that had already saved some entries no longer runs the whole playlist again on the next launch, which made duplicates such as `name (1).mp4`.
- **Settings:** On Windows, a download folder on an offline network share or mapped drive no longer stalls ROSI while settings load. Admin shares of the same machine (`\\localhost\C$\Windows`) are refused like the system folders they point to.
- **Activity:** After going back to an older ROSI, closing the window is no longer refused because the Activity file was written by the newer version.
- **Activity:** Times such as "5 min ago" now refresh while the Activity panel is open, and a failed Activity load at startup is shown instead of only logged.
- **Downloads:** Saving to a folder with `%` in its name works; the path is no longer read as a yt-dlp output template.
- **Queue:** Cancelling the queue while it waits for a manual download to finish now takes effect at once.
- **Statistics:** A damaged statistics file is no longer replaced with zero totals.
- **Processes:** On macOS and Linux, helpers still running when ROSI quits normally (such as a Deno install) are now stopped. On macOS, a second Quit or a Dock click during shutdown is ignored.
- **Accessibility:** In Windows High Contrast the indeterminate progress bar is visible again. Screen readers no longer hear every progress tick, the Activity dock's unseen marker has a text label, and focus no longer falls to the page after closing a dialog or removing a queue row.
- **Downloads:** Replaying a download from Activity follows the "Ask where to save" setting, saves pending settings first, and no longer starts if another download began while the folder dialog was open.
- **Downloads:** Long Windows paths and paths written with forward slashes are handled correctly.
- **Processes:** On macOS and Linux, yt-dlp and FFmpeg now stop when ROSI is killed or crashes, including the FFmpeg that yt-dlp starts itself on Linux.
- **Processes:** On macOS, closing or quitting the window no longer blocks the interface while active downloads stop.
- **Performance:** On Windows, ROSI keeps one helper launcher per configuration for each run in local app data, instead of making new copies for every preview, format fetch and download.
- **Performance:** Download, settings, queue and Activity commands no longer block the network relay that downloads use.
- **Network:** The download proxy rejects request headers with bare line feeds or control characters, and hosts with more than 32 DNS answers are no longer blocked.
- **Settings:** The Windows system-folder check compares real paths, so short (8.3) names and trailing dots no longer get past it, and an ordinary folder named "windows" is no longer refused.
- **Settings:** A settings save that fails while ROSI closes is shown at once. A failed save is no longer reported as saved.
- **Setup:** Finish and Next are blocked while Skip is saving in the setup wizard.
- **Dialogs:** A confirmation interrupted by a more urgent dialog comes back afterwards, so restart, update and reset prompts can no longer hang.
- **Dialogs:** Error and warning toasts stay on screen for 8 seconds again.
- **Presets:** A failed preset save or delete is undone in the window, and a double click no longer submits twice.
- **Accessibility:** In Windows High Contrast, toggles, progress bars and the selected wizard card stay visible. With "increase contrast" or "reduce transparency" turned on, panels are opaque.
- **Accessibility:** Focus stays inside the sidebar and dialogs, skipping hidden and inactive controls.
- **Formats:** A failed format fetch reports the end of yt-dlp's error output instead of all of its output. Download sizes show consistently across the queue, Activity and statistics.
- **Downloads:** Pressing Cancel before a download starts now stops it once it starts, instead of letting it run while the window looks idle. Progress that arrives after a cancel no longer reopens the progress bar, and old speed and time remaining text is cleared.
- **Settings:** The update channel button keeps its label and icon when opened. Reset Stats and preset Delete ask for confirmation first. Resetting the Interface section no longer resets Flat UI, which is set from the top bar. A failed settings import says "Import failed."
- **Updater:** Cancelling an update download shows a short info message instead of a dialog.
- **Queue:** Clear Queue says that the current download stops too, and the button is disabled when the queue is empty.
- **Formats:** A missing or invalid URL in the format picker shows a message instead of a dialog.
- **Tests:** New end-to-end coverage for cancelling a manual download before it starts, settings and preset confirmations, Clear Queue gating, and format picker messages.
- **Tests:** Release preflight refuses the green `ci-gate` posted by the weekly scheduled CI run, and E2E proof fails if the source changes during the run.
- **Tests:** E2E specs wait for the state they need instead of sleeping for a fixed time, and share one set of helpers.
- **Downloads:** In a playlist, each entry after the first now shows its own download progress instead of reporting a merge, and the overall bar no longer jumps back during indeterminate steps.
- **Downloads:** A converted file that was saved is no longer reported as failed when the folder sync afterwards fails. A cancel that lands as yt-dlp exits is reported as cancelled, not failed.
- **Queue:** Cancelling the queue while it waits for another download to release its slot takes effect at once, and a queue item can no longer stay "downloading" forever if its result is lost.
- **Persistence:** Queue, Activity and statistics files from a newer ROSI are never overwritten, even when their layout changed. Files that are not valid text, and records dropped while loading, are kept in a recovery copy before the file is rewritten.
- **Settings:** The FFmpeg path can no longer point to a network share, and `\\localhost\ADMIN$` and other local admin-share forms are refused like the system folders they point to. The FFmpeg path and upstream proxy fields save when you leave them, not on every keystroke.
- **Network:** The download proxy checks request framing before it connects, forwards only well-formed chunked bodies and trailers, and refuses `Transfer-Encoding` on HTTP/1.0.
- **macOS:** After Quit, choosing "Close Without Saving" in the timeout dialog now quits ROSI instead of leaving it in the Dock. Show in Folder never opens an app bundle.
- **Updates:** Checking for updates while an update is downloading says so at once instead of timing out after 30 seconds, and restarting during an update download asks first.
- **Accessibility:** The settings sidebar is no longer announced as a second dialog under a prompt, and menu shortcuts cannot open it over a prompt or the setup wizard. New Activity entries are announced while the dock is collapsed. The keyboard shortcuts list includes Enter and Escape and names the Option key on macOS.
- **Interface:** Every button, tab, heading and setting label now uses Title Case, and "Clear history" is now "Clear Activity".
- **Interface:** In the light theme, toggles that are off, inactive progress steps, Activity row buttons and green status borders are easier to see. A valid URL keeps its focus ring, the console shows "No output yet." when empty, long URLs wrap in toasts, and the URL field's busy button says "Cancel Preview".
- **Interface:** The console stays where you scrolled instead of jumping to the newest line, a failed download says so on the progress card, and sizes just under a unit show as the next unit (1 MB, not 1024 KB).
- **Setup:** If saving setup fails, your earlier settings are kept instead of being saved later on close.
- **yt-dlp:** Updated the bundled yt-dlp to 2026.11.23.
- **Downloads:** Startup recovery no longer discards separate video and audio files when cover art with the same name sits beside them.
- **Downloads:** Converting a video with original retention off no longer discards alternate-language audio tracks.
- **Downloads:** Staging files left by a crash during a download to a one-time "Ask Every Time" folder are now found and recovered at the next launch, including when that folder is on a drive that was unplugged at launch.
- **Downloads:** Unreadable or expired recovery records are cleaned up, so they can no longer block new downloads.
- **Subtitles:** On Windows, published subtitle files are no longer left hidden.
- **Formats:** Compatible falls back to separate video and audio when a site has no combined format. The format picker lists only formats ROSI can download, and choosing a video format that already includes audio disables the audio picker.
- **Presets:** Saving a preset with an invalid range is refused instead of saving it without the range. Clearing audio or video from an applied preset is respected by the download. An unapplied Custom preset without formats no longer blocks Download.
- **Queue:** A link typed while several pasted links are being queued is no longer erased.
- **Preview:** Changing, resetting or importing browser cookie settings refreshes the preview instead of showing the previous result.
- **Accessibility:** The unchecked "Ask Every Time" checkbox meets contrast targets, the queue's Copy Details button is announced by its visible name, and arrow keys in a filtered settings list skip hidden sections.
- **Performance:** The Licenses page loads its data only when opened.
- **Windows:** ROSI explains when the Microsoft Edge WebView2 runtime is missing instead of failing silently, without flashing a console window.
- **Updater:** If a macOS or AppImage update is interrupted while it installs, ROSI can still launch. macOS swaps the app's contents in one step where the disk supports it, and the AppImage is replaced in one rename with a recovery copy kept until it succeeds.
- **Updater:** Cancelling an update download stops the transfer at once. When the server does not report a size, the progress bar moves without a percentage and shows the amount received and the speed.
- **Deno:** ROSI requires Deno 2.3.0 or later. An older Deno is reported as missing or outdated, so it can be installed again.
- **Deno:** A Deno install that finishes after the setup wizard closes now reports its result in the main window.
- **macOS:** After closing the window and reopening ROSI from the Dock, installing Deno works again.
- **Queue:** Retrying a failed or cancelled entry is refused while the same link is already queued, instead of downloading it twice.
- **Queue:** Closing ROSI with an unchanged queue no longer overwrites the queue's backup copy. Cancelled entries keep their message, such as where recovery files were kept, after a restart.
- **Activity:** Clearing Activity while a download finishes no longer hides the new entry.
- **Accessibility:** In Windows High Contrast, selected toggles, checkboxes and segmented buttons use the theme's highlight text color so their labels stay readable.
- **Privacy:** Copy Details, the download console and the log no longer include a link's query string, fragment or sign-in details, which can grant access to private media. Replaying a download and copying its source link still use the full link.

## Changes in `v5.1.0-beta.2:`

- **Updater:** macOS in-app updates keep ROSI pinned in the Dock. The updater now replaces only the app's contents instead of moving the whole `ROSI.app` bundle, so the Dock icon no longer points at the deleted backup. Recovery and the administrator install path work the same way, including backups made by 5.0.x.
- **Updater:** The "Update Ready" dialog now says to select Restart Now to install the update. If you quit instead, ROSI downloads the update again next time.
- **Settings:** Opening settings no longer shows "Settings saved." and the "Retry save" button before anything is saved. The saved message now appears only after a real save and clears after 4 seconds.
- **Downloads:** Starting a manual download now saves pending settings changes first, so a setting changed just before you click Download is always used.
- **Downloads:** Manual downloads no longer send a stale FFmpeg path from the window. The backend chooses the FFmpeg path.
- **Queue:** Cancelling the queue records all cancelled downloads in Activity with one save and one update, instead of one per download.
- **Tests:** New `npm run test:e2e:core` profile gives faster local end-to-end feedback with its own reports, screenshots, and per-stage timings. `--repeat` runs it several times with separate evidence for each run.
- **Tests:** New end-to-end coverage for the macOS update Dock fix, the settings save message, download settings flushing, and queue cancellation.

## Changes in `v5.1.0-beta.1:`

- **YT-DLP:** Updated the bundled `yt-dlp` to `2026.10.26`.
- **Updater:** macOS in-app updates now download compact per-architecture archives (`.app.tar.zst`), reducing update sizes from ~141 MB to ~60 MB using zstd compression.
- **Updater:** Added seamless fallback to universal updates if per-architecture manifests are missing.
- **Updater:** Architecture verification ensures downloaded macOS updates match the host machine before installation.
- **Updater:** Rosetta-translated processes on Apple Silicon automatically request the native arm64 target to migrate away from emulation.
- **Packaging:** Per-architecture updater archives are verified for codesigning and notarization stapling prior to packaging.
- **Packaging:** Native arm64 and x64 DMG/ZIP downloads are available alongside the universal macOS packages.
- **Updater:** Update checks use only the `latest` release feed URLs. The version-pinned fallback URLs were removed, and update signatures must name the version they were signed for (`requireSignedVersion`).
- **Queue:** All queue changes now go through one coordinator, so queue updates reach the window in the order they happen. Each update carries a revision, and an older update never replaces a newer one.
- **Downloads:** Manual downloads, queued downloads, and the effective-options preview share one option-resolution path in the backend, so the options shown before a download match the options it uses.
- **Downloads:** A summary under the output settings shows the effective options for the current URL, profile, formats, and playlist selection. It explains what is missing (a valid URL, a save location, a format, or a valid playlist selection) and waits while settings are saving.
- **Formats:** The video and audio format lists are built from structured data returned by the backend, not from parsing yt-dlp's text output. Each entry shows its resolution, frame rate, codecs, and size when yt-dlp reports them.
- **Network:** The outbound proxy relay runs on the Tokio runtime and serves up to 256 connections at once. Up to 128 more connections wait for a free slot for up to 5 seconds. Connections beyond that, or still waiting after 5 seconds, receive HTTP 503.
- **Settings:** Settings show whether they are saving, saved, or not saved. A failed save keeps your choices on screen and offers a "Retry save" button. If the backend refuses one setting, the other settings still save, and the refused one returns to its saved value.
- **Settings:** Each section's reset button asks for confirmation first, and reports whether the restored defaults were saved.
- **Settings:** Saving settings no longer overwrites changes made elsewhere, such as presets, with stale values.
- **Setup:** The setup wizard shows an inline message when choosing a download folder is cancelled or fails. If the Deno check or install fails, it offers the install instructions.
- **Deno:** If the Deno check fails, ROSI shows a dialog with the install instructions instead of only writing to the log.
- **Build:** Building from source now requires Node.js `^24.22.1` or `>=26.13.0` and npm 12.2.1 or later. CI builds with Node.js 26.13.0 LTS.
- **Build:** The pinned Rust toolchain is 1.99.1, read from `rust-toolchain.toml`. The Flatpak build installs that exact compiler with rustup.
- **Tests:** End-to-end scenarios are grouped by feature in `e2e/suites.json`. `npm run test:e2e -- --group <names>` runs only the named groups, and reports list each scenario's groups.
- **Downloads:** With "Ask where to save" off and no folder chosen, downloads and the effective-options summary use the system Downloads folder instead of blocking or opening a folder picker.
- **Downloads:** Presets are resolved only by the backend. Applying a preset shows the backend's values, a later change to the stored preset takes effect, and the format lists always download exactly what they show.
- **Downloads:** The reason a download cannot start, and what to do next, now appears beside the Download button.
- **Downloads:** Choosing a folder from the destination strip, or turning off "Ask where to save" without a folder, reports a cancelled or failed folder pick inline.
- **Formats:** Format option labels are built by the backend.
- **Settings:** If settings cannot be loaded at startup, the defaults come from the backend instead of a copy kept in the window.
- **Queue:** When retry, remove, reorder, or open location fails, the message appears on that queue row and the row's other actions stay available.
- **Queue:** Pasted links are checked by the backend with the same rules as adding links to the queue.
- **Activity:** Keyboard focus stays on the same activity action when the list updates, and each new entry is announced once to screen readers.
- **Accessibility:** Dialogs move focus inside as soon as they open. Long URLs, paths, titles, and errors wrap or truncate instead of widening the window.
- **Network:** A proxy client turned away with HTTP 503 now receives the full response on macOS instead of a connection reset.
- **Security:** Every backend command now checks its input against a typed structure. Error messages are unchanged.
- **Updater:** Update checks, downloads, and installs run in the backend, and the window only shows their status. The window no longer has permission to use the updater plugin directly.

## Changes in `v5.0.2:`

- **YT-DLP:** Updated `yt-dlp` to `2026.10.21`.
  - This addresses TLS security issues regarding the eMudhra incident.
- **PKG:** Updated packages.

## Changes in `v5.0.1:`

- **Fix:** The automatic Deno install now checks for Homebrew (macOS) or winget (Windows) before it offers to run, and the confirm dialog names the tool it will use. On Windows it uses only the winget source, which avoids failures on locked-down networks. When automatic install is not possible, ROSI explains why and links to the official Deno installation guide.
- **Flatpak:** The JavaScript runtime bundled for yt-dlp is now Node.js 24 (previously Node.js 22).
- **Build:** Building ROSI from source now requires Node.js 24.15 or later. Node.js 22 is no longer supported.
- **Tests:** New end-to-end tests cover the Deno installer paths, including a missing package manager.
- **Docs:** The README explains how to upgrade from v4 to v5, and when ROSI 5 must be installed manually.

## Changes in `v5.0.0:`

- **Security:** ROSI's update checks and preview thumbnail downloads now reject the eight eMudhra intermediate certificates whose keys were compromised (disclosed October 2026).
- **Network:** New optional Upstream proxy setting. Downloads, format lists, previews, and thumbnails can now go through your HTTP proxy (`http://host:port`, without authentication). ROSI still checks every destination before using the proxy, and private network targets stay blocked.
- **Flatpak:** The Flatpak now includes its own JavaScript runtime (Node.js) for yt-dlp, so YouTube downloads that needed Deno now work in the Flatpak.
- **Flatpak:** ROSI now tells Flatpak users when an update is available and opens the release page so they can download it. Flatpak builds still update by reinstalling the bundle.
- **Quality:** Internal cleanup of download cancellation, queue status and settings handling, and the app's interface code is split into smaller modules, with no change in behavior.
- **Release checks:** Windows CI yt-dlp signature verification now works with Git for Windows' gpg. CI runs every platform's checks even if one fails, and runs the updater install-safety tests on Windows and macOS. Release scripts that reset the working tree refuse to run outside release machines.
- **Release checks:** Microsoft Store builds are now packaged as an MSIX bundle under the existing Store product, not as an NSIS installer.
- **Docs:** The stable release runbook gained Microsoft Store migration, soak, and updater QA gates, and new key-compromise and 5.1 roadmap docs were added.

## ℹ️ Release Info

### 🔐 GPG Signing

ROSI Binaries (`v2.1.2+`) are GPG signed. You can verify the authenticity of your download by downloading the installer, its accompanying sig, and the public key which is available at: [https://tuxedo.rosie.run/GPG/BurntToasters_0xF2FBC20F_public.asc](https://tuxedo.rosie.run/GPG/BurntToasters_0xF2FBC20F_public.asc)

> **Windows Users:** GitHub releases are fully code-signed. Alternatively, you can check out the [Microsoft Store](https://apps.microsoft.com/detail/9p4q134b2jw3?referrer=appbadge&mode=direct) version (Stable releases only).

_ROSI's macOS releases are fully code-signed by a developer ID from Apple, and Windows releases are fully code-signed using Azure Artifact Signing._
