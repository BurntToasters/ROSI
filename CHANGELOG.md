> [!NOTE]
> 🅱️ This is a Beta build.

# ⬇️ Downloads

| <img height="20" src="https://github.com/user-attachments/assets/340d360e-79b1-4c70-bfab-d944085f75df" /> Windows                                                                                    | <img height="20" src="https://github.com/user-attachments/assets/42d7e887-4616-4e8c-b1d3-e44e01340f8c" /> macOS                                                                                                                                                                                         | <img height="20" src="https://github.com/user-attachments/assets/e0cc4f33-4516-408b-9c5c-be71a3ac316b" /> Linux |
| :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | :-------------------------------------------------------------------------------------------------------------- |
| **EXE: [x64](https://github.com/BurntToasters/ROSI/releases/download/v5.2.0-beta.2/ROSI-Windows-x64.exe) / [arm64](https://github.com/BurntToasters/ROSI/releases/download/v5.2.0-beta.2/ROSI-Windows-arm64.exe)** | **DMG: [arm64](https://github.com/BurntToasters/ROSI/releases/download/v5.2.0-beta.2/ROSI-MacOS-arm64.dmg) / [x64](https://github.com/BurntToasters/ROSI/releases/download/v5.2.0-beta.2/ROSI-MacOS-x64.dmg) / [universal](https://github.com/BurntToasters/ROSI/releases/download/v5.2.0-beta.2/ROSI-MacOS-universal.dmg)** | **AppImage:** [x64](https://github.com/BurntToasters/ROSI/releases/download/v5.2.0-beta.2/ROSI-Linux-x64.AppImage)     |
| <div align="center"><a href="https://apps.microsoft.com/detail/9p4q134b2jw3?referrer=appbadge&mode=direct"><img src="https://get.microsoft.com/images/en-us%20dark.svg" width="150"/></a></div>      | **ZIP: [arm64](https://github.com/BurntToasters/ROSI/releases/download/v5.2.0-beta.2/ROSI-MacOS-arm64.zip) / [x64](https://github.com/BurntToasters/ROSI/releases/download/v5.2.0-beta.2/ROSI-MacOS-x64.zip) / [universal](https://github.com/BurntToasters/ROSI/releases/download/v5.2.0-beta.2/ROSI-MacOS-universal.zip)** | **Flatpak:** [x64](https://github.com/BurntToasters/ROSI/releases/download/v5.2.0-beta.2/ROSI-Linux-x64.flatpak)       |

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

## Changes in `v5.2.0-beta.2:`

- **Downloads:** A refused preset save keeps your current choices. ROSI keeps completed playlist files for recovery if a later item stops.
- **Playlists:** A page containing only a playlist now asks you to choose a range or the entire playlist before downloading. A new link clears the old range. The queue and History offer "Entire Playlist" for a link that still needs this choice.
- **Privacy:** Queued downloads and Download Again respect browser opt-out. A failed reset no longer retries when you type a URL.
- **Queue:** Choose a replacement for an unavailable folder without losing the other options. Reopening the window restores active downloads and updates.
- **History:** Partial playlists show how many files were saved. Failed history backups and statistics writes can be retried.
- **Setup:** ROSI checks the installed Deno version before reporting success and leaves an existing profile intact when you skip setup.
- **Fix:** On macOS, updating to this version no longer adds extra files that break the installed app's code signature.
- **Fix:** On macOS, an update that stopped after the administrator prompt no longer blocks later updates.
- **Fix:** On macOS, downloads to a network folder that refuses a full disk flush no longer fail at the last step.
- **Fix:** On Windows, a conversion no longer stops because the computer was asleep.
- **Fix:** On Windows, a folder whose name ends in a space of any kind is refused before the download starts. Files could end up in a different folder.
- **Fix:** On Linux, the Flatpak accepts folders chosen with the folder picker on systems that mount them under `/run/flatpak/doc`.

## Changes in `v5.2.0-beta.1:`

- **Beta:** This beta moves most of ROSI's app logic from the window into its Rust backend. It is meant for testing, so please report anything that behaves differently from 5.1.0.
- **Testing:** These areas changed the most, so please try them: changing settings and presets, video previews and format lists, cancelling a download right after you start it, Download Again, the queue, and the notifications for finished downloads.
- **Downloads:** The Download button turns into Cancel as soon as you click Download or Download Again, while ROSI is still preparing the download. Cancelling at that point starts nothing.

## Changes in `v5.1.0:`

- **YT-DLP:** Updated the bundled `yt-dlp` to `2026.12.12`.
- **macOS:** Native arm64 and x64 DMG and ZIP downloads are available alongside the universal ones. Later in-app updates download only the build for your Mac, about 61 to 67 MB instead of about 149 MB, and use the universal package if that build is missing.
- **Updater:** On macOS, updating keeps ROSI's Dock item. ROSI reopens only after the old version has exited, and tries again if macOS refuses the first attempt.
- **Updater:** If a macOS or AppImage update is interrupted while it installs, ROSI can still launch. On macOS this needs a disk that supports swapping the app in one step.
- **Updater:** Cancelling an update download stops the transfer at once, and restarting ROSI during an update download asks first. The "Update Ready" dialog explains that Restart Now installs the update.
- **Security:** Update signatures must name the version they were signed for. Update checks and installs run in the backend, and every backend command checks its input against a typed structure.
- **Downloads:** A summary under the output settings shows the options the next download will use. If a download cannot start, the reason and what to do next appear beside the Download button.
- **Downloads:** With "Ask Every Time" off and no folder chosen, downloads go to the system Downloads folder instead of being blocked.
- **Downloads:** A setting changed just before you click Download is saved first, so the download always uses it.
- **Downloads:** Pressing Cancel before a download starts now stops it. Cancelled and failed downloads clean up their unfinished files, and many failures in one session no longer block later downloads.
- **Downloads:** Completed video and audio streams are kept for recovery after a crash, a failed merge, or a failed playlist entry. The error shows the recovery folder.
- **Downloads:** Folders with `%` in their name and long Windows paths work. On Windows, ROSI retries briefly when another program, such as an antivirus scanner, holds a finished file.
- **Playlists:** Each entry shows its own download progress, and quitting partway through a queued playlist no longer downloads the saved entries again. Hiding the preview card keeps your "Entire playlist" choice.
- **Formats:** The format lists show resolution, frame rate, codecs, and size when the site reports them, and list only formats ROSI can download. Changing cookies or the proxy during a lookup no longer leaves the lists on "Loading...".
- **Formats:** Compatible falls back to separate video and audio when a site has no combined format. Converting a video keeps alternate-language audio tracks, and subtitle files are no longer hidden on Windows.
- **Presets:** Applying a preset shows the values the download will use. Invalid ranges are refused, a preset that fails to save or delete is restored in the window, and Delete asks first.
- **Queue:** Queue updates always appear in order. If retry, remove, reorder, or open location fails, the message appears on that row. Retrying an entry whose link is already queued is refused instead of downloading it twice.
- **Queue:** Cancelling takes effect at once, even while the queue waits for another download. Adding several links skips comment lines and counts rejected links.
- **Your data:** Damaged settings, queue, Activity, and statistics files, and files written by a newer ROSI, are kept instead of being overwritten with defaults.
- **Settings:** Settings show whether they are saving, saved, or not saved, and a failed save offers Retry. Resetting a section or your statistics asks first.
- **Settings:** The FFmpeg path can no longer point to a network share. An offline network download folder no longer stalls ROSI on Windows while settings load.
- **Activity:** Common failures such as HTTP 403, 404, and 429 show a plain explanation with the original error underneath.
- **Privacy:** Logs, the Console, and copied details no longer include a link's query string, fragment, or sign-in details. Queue and Activity keep the full link so you can replay a download.
- **Network:** The download proxy serves up to 256 connections at once and checks requests more strictly before it connects.
- **Processes:** On macOS, yt-dlp and FFmpeg stop when ROSI crashes or is force-quit. Helpers still running when ROSI quits normally are stopped on macOS and Linux.
- **Deno:** ROSI requires Deno 2.3.0 or later and reports an older one as outdated. yt-dlp uses the exact Deno that passed the check, and a failed install can be retried.
- **Windows:** ROSI explains when the Microsoft Edge WebView2 runtime is missing instead of failing silently.
- **Accessibility:** Toggles, progress bars, and selected labels stay visible in Windows contrast themes. Panels are opaque when the system asks for more contrast or less transparency. Keyboard focus stays inside dialogs, and screen readers no longer hear every progress step.
- **Interface:** Buttons, tabs, headings, and settings use Title Case, and light theme controls are easier to see. Long links, paths, and errors wrap or shorten instead of widening the window.
- **Build:** Building ROSI from source now requires Node.js `^24.22.1` or `>=26.13.0`, npm 12.2.1 or later, and Rust 1.100.1.
- **Known limitation:** Updating from 5.0.x still uses the old updater. On macOS, that one update downloads the universal package and can leave a duplicate or outdated ROSI icon in the Dock. Remove the extra icon. Later updates use the new updater.
- **Known limitation:** On macOS, an update that needs an administrator password still replaces the app in two steps. If it is interrupted at that moment, ROSI may need to be reinstalled.
- **Known limitation:** The Flatpak cannot update itself or read cookies from your browser. Download new versions from the release page.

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
