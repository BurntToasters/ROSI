# ROSI 5.2.0 Beta 2 findings

[Assessment and evidence](./AUDIT-5.2.0-beta.2.md) · [Audited source](https://github.com/BurntToasters/ROSI/tree/498d58d0df64d3667b81bb1064996e326a3ab9f2)

IDs are new for this audit. They do not continue the Beta 1 register.

| Area | Items | High | Medium | Low |
| --- | ---: | ---: | ---: | ---: |
| Release and build | 3 | 1 | 2 | 0 |
| Links, playlists and formats | 6 | 0 | 4 | 2 |
| Downloads and saved files | 8 | 0 | 4 | 4 |
| Queue and statistics | 5 | 0 | 3 | 2 |
| Settings and setup | 4 | 0 | 2 | 2 |
| Startup, close and sleep | 6 | 0 | 5 | 1 |
| Updates | 5 | 0 | 2 | 3 |
| Security | 1 | 0 | 1 | 0 |
| Interface | 11 | 0 | 1 | 10 |
| **All** | 49 | 1 | 24 | 24 |

## How to read this

- **Native**: seen in the real app in an isolated macOS E2E run of the audited commit.
- **Probe**: the deciding step was reproduced outside ROSI, with the same code, tool or file system. The rest is traced.
- **Trace**: followed through the source only.
- **Conditional**: also needs a fault, a timing or a system that was not available here.
- **High** stops a release or can lose media. **Medium** is a wrong result, a dead end or a blocked task. **Low** is narrower.
- 22 findings are Beta 2 regressions, 3 are incomplete Beta 1 fixes and 24 are older defects.

## Release and build

<a id="rel-1"></a>

### REL-1 Windows and Store releases stop at the strict license check

**High · Beta 2 regression · Probe** · [`generate-cargo-licenses.js:216`](https://github.com/BurntToasters/ROSI/blob/498d58d0df64d3667b81bb1064996e326a3ab9f2/scripts/generate-cargo-licenses.js#L216), [`generate-cargo-licenses.js:272-345`](https://github.com/BurntToasters/ROSI/blob/498d58d0df64d3667b81bb1064996e326a3ab9f2/scripts/generate-cargo-licenses.js#L272-L345), [`cargo-notices.json:220-226`](https://github.com/BurntToasters/ROSI/blob/498d58d0df64d3667b81bb1064996e326a3ab9f2/resources/cargo-notices.json#L220-L226)

`release:win` and `build:msstore` run the strict Cargo notice check. Git for Windows leaves symbolic links off by default, so two linked license files of `rustls-platform-verifier-android` arrive as small text files. The check takes them as license text and stops with "Offline Cargo notices differ from the verified sources". Running the suggested `--refresh-sources` there would save the wrong text for every system. CI runs the strict check on Ubuntu only. A Windows checkout was simulated with `core.symlinks=false`; no Windows machine was used.

**Repair:** Read file modes from `git ls-tree` and ignore mode 120000. Run the strict check in the Windows CI job. Do not refresh the pins on Windows before that.

<a id="rel-2"></a>

### REL-2 The five-run stability check cannot pass on macOS

**Medium · Beta 2 regression · Trace** · [`stability.js:181`](https://github.com/BurntToasters/ROSI/blob/498d58d0df64d3667b81bb1064996e326a3ab9f2/scripts/e2e/stability.js#L181), [`stability.js:302-308`](https://github.com/BurntToasters/ROSI/blob/498d58d0df64d3667b81bb1064996e326a3ab9f2/scripts/e2e/stability.js#L302-L308)

Each full run links the app again, and an incremental debug link changes its SHA-256. Runs whose hash differs from the first are marked failed. `docs/RELEASE-STABLE.md` requires this check for a stable release. Four of four earlier report pairs with the same source have different hashes. The five-run command was not run.

**Repair:** Keep the hash as evidence but leave it out of the run identity, or build once and reuse that binary. `npm run test:e2e:core -- --repeat 2` shows the result in minutes.

<a id="rel-3"></a>

### REL-3 The E2E gate can kill a developer's own running ROSI

**Medium · Older defect · Trace** · [`run.mjs:1098-1100`](https://github.com/BurntToasters/ROSI/blob/498d58d0df64d3667b81bb1064996e326a3ab9f2/e2e/v5-fixes/downloader/run.mjs#L1098-L1100), [`run.mjs:1118-1142`](https://github.com/BurntToasters/ROSI/blob/498d58d0df64d3667b81bb1064996e326a3ab9f2/e2e/v5-fixes/downloader/run.mjs#L1118-L1142)

The downloader suite takes the first `--rosi-process-watchdog` in the process table and kills its parent. An installed ROSI that was opened earlier comes first. Its transfer ends without a clean shutdown, and the test then fails for a false reason. The kill was not reproduced.

**Repair:** Find the test's yt-dlp first, take its parent, require the test binary, and stop before the kill when anything is missing.

## Links, playlists and formats

<a id="sub-1"></a>

### SUB-1 A channel, album or feed cannot be downloaded when its preview fails

**Medium · Beta 2 regression · Native** · [`media_info.rs:764-774`](https://github.com/BurntToasters/ROSI/blob/498d58d0df64d3667b81bb1064996e326a3ab9f2/src-tauri/src/media_info.rs#L764-L774), [`command_builders.rs:401-412`](https://github.com/BurntToasters/ROSI/blob/498d58d0df64d3667b81bb1064996e326a3ab9f2/src-tauri/src/command_builders.rs#L401-L412), [`preview-controller.ts:108-109`](https://github.com/BurntToasters/ROSI/blob/498d58d0df64d3667b81bb1064996e326a3ab9f2/src/engine/preview-controller.ts#L108-L109)

A link without `list=` or `/playlist` gets a full preview of every entry. One dead entry or more than 60 seconds makes that preview fail, and only a successful preview shows the playlist controls. The download then stops with "Choose Entire playlist or Selected range", but those controls stay hidden. Beta 1 downloaded the collection.

**Repair:** Use `--flat-playlist --playlist-end 500` for this preview too, and show the controls whenever a download ends with that message. Check a feed with one dead entry through the real field and button.

<a id="sub-2"></a>

### SUB-2 Collections in batches, stored queues and Download Again always fail

**Medium · Beta 2 regression · Native** · [`submit.rs:452-453`](https://github.com/BurntToasters/ROSI/blob/498d58d0df64d3667b81bb1064996e326a3ab9f2/src-tauri/src/submit.rs#L452-L453), [`download_options.rs:130-134`](https://github.com/BurntToasters/ROSI/blob/498d58d0df64d3667b81bb1064996e326a3ab9f2/src-tauri/src/download_options.rs#L130-L134), [`queue.rs:1771-1812`](https://github.com/BurntToasters/ROSI/blob/498d58d0df64d3667b81bb1064996e326a3ab9f2/src-tauri/src/queue.rs#L1771-L1812)

These jobs store the choice "current video", which Beta 2 now refuses for a collection. The message asks for a choice that queue rows and Activity do not offer, and Retry repeats it. Queue rows stored by 5.1 or Beta 1 are affected after the update.

**Repair:** Offer "Download entire playlist" on the refused row and Activity record. Check a stored row from 5.1.

<a id="sub-3"></a>

### SUB-3 Queue, Paste, drop and Download Again remove the `#` part of a link

**Medium · Older defect · Native** · [`validation.rs:166-174`](https://github.com/BurntToasters/ROSI/blob/498d58d0df64d3667b81bb1064996e326a3ab9f2/src-tauri/src/validation.rs#L166-L174), [`queue.rs:1598-1641`](https://github.com/BurntToasters/ROSI/blob/498d58d0df64d3667b81bb1064996e326a3ab9f2/src-tauri/src/queue.rs#L1598-L1641)

Some sites name the video after `#`, for example `music.163.com/#/song?id=…`. ROSI queues the home page instead, and several such links become one row. Typing the link and pressing Download works.

**Repair:** Keep the fragment when it contains `/`, and use the same rule to find duplicates.

<a id="sub-4"></a>

### SUB-4 A long link name fails with "File name too long"

**Medium · Older defect · Probe** · [`command_builders.rs:243`](https://github.com/BurntToasters/ROSI/blob/498d58d0df64d3667b81bb1064996e326a3ab9f2/src-tauri/src/command_builders.rs#L243)

The file name limits the title to 150 bytes but not the ID. Long direct file names or links with a dotted token fail on every retry. A short token works but becomes part of the file name, and so appears in Activity and in the notification.

**Repair:** Limit the ID too, for example `%(id).64B`. Check two playlist entries whose IDs share the first 64 bytes.

<a id="sub-5"></a>

### SUB-5 Custom hides formats whose IDs contain `=`

**Low · Older defect · Probe** · [`media_info.rs:339`](https://github.com/BurntToasters/ROSI/blob/498d58d0df64d3667b81bb1064996e326a3ab9f2/src-tauri/src/media_info.rs#L339), [`constants.rs:70`](https://github.com/BurntToasters/ROSI/blob/498d58d0df64d3667b81bb1064996e326a3ab9f2/src-tauri/src/constants.rs#L70)

Usable formats such as `video=2500000` are dropped. When all are dropped, ROSI says that none were found.

**Repair:** Allow `=` and `:` after the first character, or say how many formats are hidden.

<a id="sub-6"></a>

### SUB-6 A range past the end of a playlist reports a file error

**Low · Older defect · Probe** · [`exit.rs:675-701`](https://github.com/BurntToasters/ROSI/blob/498d58d0df64d3667b81bb1064996e326a3ab9f2/src-tauri/src/downloader/exit.rs#L675-L701)

yt-dlp ends normally without a file. ROSI says "Staging retained for recovery" and names a hidden folder that holds no media.

**Repair:** Say that no entry matched the range, and remove the empty folder.

## Downloads and saved files

<a id="dl-1"></a>

### DL-1 Every download to many network shares fails on macOS

**Medium · Older defect · Conditional** · [`staging.rs:1215`](https://github.com/BurntToasters/ROSI/blob/498d58d0df64d3667b81bb1064996e326a3ab9f2/src-tauri/src/staging.rs#L1215)

ROSI flushes each file with `F_FULLFSYNC`. Many SMB shares refuse that request, and ROSI has no fallback, so the download fails after the media is complete. The file stays hidden until the next launch. The request was confirmed in a small build; the refusal comes from outside reports. No real share was tested.

**Repair:** Fall back to `fsync` when the error is `ENOTSUP`. Check one real SMB share by hand.

<a id="dl-2"></a>

### DL-2 Accented, Japanese and Korean titles lose captions on exFAT, FAT and HFS+

**Medium · Older defect · Probe** · [`publication.rs:85`](https://github.com/BurntToasters/ROSI/blob/498d58d0df64d3667b81bb1064996e326a3ab9f2/src-tauri/src/downloader/publication.rs#L85)

These file systems list names in another Unicode form than yt-dlp reports. The video is saved, the caption is not found, and the job is reported as failed. With conversion on and Keep Original off, the original also stays. APFS is not affected. The lookup was reproduced on disk images; the outcome is traced.

**Repair:** Compare names in one normal form on macOS. Use an accented title in the existing exFAT case.

<a id="dl-3"></a>

### DL-3 A chat replay or other JSON track turns a saved video into a failure

**Medium · Beta 2 regression · Native** · [`exit.rs:365`](https://github.com/BurntToasters/ROSI/blob/498d58d0df64d3667b81bb1064996e326a3ab9f2/src-tauri/src/downloader/exit.rs#L365), [`publication.rs:85`](https://github.com/BurntToasters/ROSI/blob/498d58d0df64d3667b81bb1064996e326a3ab9f2/src-tauri/src/downloader/publication.rs#L85)

Any staged file that is not published now makes the job fail. With subtitle language `all`, YouTube chat replay is written as `live_chat.json`, which is not a listed caption type. The run used a local page with a JSON track: the video was saved and the job was reported as failed, while the same page with a VTT track succeeded. YouTube itself was not used. A `dfxp` track fails earlier, because FFmpeg cannot embed it, and then no video is saved.

**Repair:** Add `-live_chat` to `all`, and report a leftover beside saved media as a warning. Decide separately what an unreadable caption should do.

<a id="dl-5"></a>

### DL-5 WAV with Embed Thumbnail always fails

**Medium · Older defect · Native** · [`command_builders.rs:638`](https://github.com/BurntToasters/ROSI/blob/498d58d0df64d3667b81bb1064996e326a3ab9f2/src-tauri/src/command_builders.rs#L638)

yt-dlp cannot embed a thumbnail in WAV and stops after the audio is finished. The complete WAV stays hidden until the next launch, and every retry downloads it again. A single-file WebM does the same.

**Repair:** Leave out `--embed-thumbnail` for WAV and say so. For WebM, save the finished media with a warning.

<a id="dl-6"></a>

### DL-6 One missing playlist file holds back all the others

**Low · Incomplete Beta 1 fix · Conditional** · [`exit.rs:295`](https://github.com/BurntToasters/ROSI/blob/498d58d0df64d3667b81bb1064996e326a3ab9f2/src-tauri/src/downloader/exit.rs#L295)

If a security tool removes one finished file, nothing is published until the next launch. This is the rest of D3.

**Repair:** Publish the files that pass and list the missing one.

<a id="dl-7"></a>

### DL-7 A timecode track forces a full re-encode

**Low · Beta 2 regression · Trace** · [`command_builders.rs:36`](https://github.com/BurntToasters/ROSI/blob/498d58d0df64d3667b81bb1064996e326a3ab9f2/src-tauri/src/command_builders.rs#L36)

ffprobe gives no codec name for such a track, so the whole stream list is refused and ROSI re-encodes. Beta 1 copied the video. The original is kept. No local ffprobe output backs this.

**Repair:** Require a codec name only for video, audio and subtitle streams.

<a id="dl-8"></a>

### DL-8 Unplugging a drive during conversion loses the recovery record

**Low · Older defect · Conditional** · [`staging.rs:800`](https://github.com/BurntToasters/ROSI/blob/498d58d0df64d3667b81bb1064996e326a3ab9f2/src-tauri/src/staging.rs#L800)

The missing drive is read as "already gone". The finished source is still on the drive, but only the later general sweep can find it.

**Repair:** Drop the record only when its parent folder is still the same one.

<a id="dl-9"></a>

### DL-9 A cancelled audio extraction comes back as a cut-off MP3

**Low · Older defect · Trace** · [`exit.rs:412`](https://github.com/BurntToasters/ROSI/blob/498d58d0df64d3667b81bb1064996e326a3ab9f2/src-tauri/src/downloader/exit.rs#L412)

The partial MP3 looks finished. The next launch restores it as "(recovered)" beside the source.

**Repair:** Discard an unreported target file when its source is still there.

## Queue and statistics

<a id="q-1"></a>

### Q-1 A damaged statistics file blocks close, reset and updates

**Medium · Beta 2 regression · Native** · [`stats.rs:191-200`](https://github.com/BurntToasters/ROSI/blob/498d58d0df64d3667b81bb1064996e326a3ab9f2/src-tauri/src/stats.rs#L191-L200), [`window.rs:1101-1109`](https://github.com/BurntToasters/ROSI/blob/498d58d0df64d3667b81bb1064996e326a3ab9f2/src-tauri/src/window.rs#L1101-L1109)

After one download ends, ROSI cannot add to the damaged file and treats that as unsaved work. A normal close, Reset Settings and update installation are refused. Reset Stats fixes it, but no message says so. Queue and Activity are saved.

**Repair:** Treat an unreadable statistics file like one from a newer ROSI: log it and let ROSI close.

<a id="q-2"></a>

### Q-2 A web view crash stops an unattended queue

**Medium · Beta 2 regression · Conditional** · [`queue.rs:1052-1060`](https://github.com/BurntToasters/ROSI/blob/498d58d0df64d3667b81bb1064996e326a3ab9f2/src-tauri/src/queue.rs#L1052-L1060), [`mod.rs:827-839`](https://github.com/BurntToasters/ROSI/blob/498d58d0df64d3667b81bb1064996e326a3ab9f2/src-tauri/src/settings/mod.rs#L827-L839)

When macOS restarts the web view, the page reloads and the queue's settings ticket becomes old. The queue pauses after the current item with "Review your saved settings", although nothing changed. No item is lost. During this audit a hung graphics driver made WebKit reload the page in a test run, and the old ticket was refused as described. The queue pause itself was not seen.

**Repair:** Give the runner a check that skips the page identity but keeps the schema, failed-save and privacy checks.

<a id="q-3"></a>

### Q-3 A row with an unavailable folder cannot be removed and blocks the queue

**Medium · Beta 2 regression · Trace** · [`queue.ts:354-363`](https://github.com/BurntToasters/ROSI/blob/498d58d0df64d3667b81bb1064996e326a3ab9f2/src/modules/queue.ts#L354-L363), [`queue.rs:933-947`](https://github.com/BurntToasters/ROSI/blob/498d58d0df64d3667b81bb1064996e326a3ab9f2/src-tauri/src/queue.rs#L933-L947)

Such a row offers only Choose Folder. Every Start stops at it, so the rows behind it wait. Clear Queue is the only other way past it.

**Repair:** Show Remove, Up and Down on these rows. The backend already supports them.

<a id="q-4"></a>

### Q-4 Moving a row up with the keyboard puts focus on Down

**Low · Beta 2 regression · Probe** · [`queue.ts:590-604`](https://github.com/BurntToasters/ROSI/blob/498d58d0df64d3667b81bb1064996e326a3ab9f2/src/modules/queue.ts#L590-L604)

The next Enter undoes the move.

**Repair:** Keep focus on the pressed action until the row reaches the end.

<a id="q-5"></a>

### Q-5 The "Queue download" card can stay at 0%

**Low · Beta 2 regression · Conditional** · [`queue.ts:110-119`](https://github.com/BurntToasters/ROSI/blob/498d58d0df64d3667b81bb1064996e326a3ab9f2/src/engine/bind/queue.ts#L110-L119), [`queue-controller.ts:93-104`](https://github.com/BurntToasters/ROSI/blob/498d58d0df64d3667b81bb1064996e326a3ab9f2/src/engine/queue-controller.ts#L93-L104)

This happens when the first row pauses the queue after Start has already answered.

**Repair:** Hide the card when a pause reason arrives.

## Settings and setup

<a id="set-1"></a>

### SET-1 Recovered settings are used while the window shows defaults

**Medium · Beta 2 regression · Conditional** · [`mod.rs:503-521`](https://github.com/BurntToasters/ROSI/blob/498d58d0df64d3667b81bb1064996e326a3ab9f2/src-tauri/src/settings/mod.rs#L503-L521), [`mod.rs:209-215`](https://github.com/BurntToasters/ROSI/blob/498d58d0df64d3667b81bb1064996e326a3ab9f2/src-tauri/src/settings/mod.rs#L209-L215), [`mod.rs:876-893`](https://github.com/BurntToasters/ROSI/blob/498d58d0df64d3667b81bb1064996e326a3ab9f2/src-tauri/src/settings/mod.rs#L876-L893)

If the settings file cannot be read at launch and then recovers, the window shows no cookies and no proxy. Previews and downloads still use the saved cookies, proxy and folder, without a notice. For a file that cannot be opened at all, Beta 1 did the same.

**Repair:** Remember that defaults were shown. On the first good read, refuse the old ticket and refresh the controls.

<a id="set-2"></a>

### SET-2 Setup keeps refusing work after it finds a restored profile

**Medium · Incomplete Beta 1 fix · Native** · [`mod.rs:773-787`](https://github.com/BurntToasters/ROSI/blob/498d58d0df64d3667b81bb1064996e326a3ab9f2/src-tauri/src/settings/mod.rs#L773-L787), [`mod.rs:882`](https://github.com/BurntToasters/ROSI/blob/498d58d0df64d3667b81bb1064996e326a3ab9f2/src-tauri/src/settings/mod.rs#L882), [`mod.rs:901`](https://github.com/BurntToasters/ROSI/blob/498d58d0df64d3667b81bb1064996e326a3ab9f2/src-tauri/src/settings/mod.rs#L901)

One failed Skip or Finish leaves a save error behind. The next press finds the completed profile and says Saved, but the error stays. Downloads, the queue, updates and a normal close are refused until any setting is changed. This is the rest of C1.

**Repair:** Clear the old error in that early return and start the parked update check.

<a id="set-3"></a>

### SET-3 Retry does nothing after a failed reset and a cancelled import

**Low · Beta 2 regression · Trace** · [`settings-store.ts:212-215`](https://github.com/BurntToasters/ROSI/blob/498d58d0df64d3667b81bb1064996e326a3ab9f2/src/engine/settings-store.ts#L212-L215), [`settings-controls.ts:580`](https://github.com/BurntToasters/ROSI/blob/498d58d0df64d3667b81bb1064996e326a3ab9f2/src/engine/bind/settings-controls.ts#L580)

The error and the Retry button stay on screen. The values shown are correct.

**Repair:** Forget the failed reset only when imported settings arrive.

<a id="set-4"></a>

### SET-4 The ROSI 4 recovery warning can appear at every launch

**Low · Older defect · Conditional** · [`legacy.rs:75-101`](https://github.com/BurntToasters/ROSI/blob/498d58d0df64d3667b81bb1064996e326a3ab9f2/src-tauri/src/legacy.rs#L75-L101)

This happens when one ROSI 4 file failed to import and the old folder was later deleted. No data is lost.

**Repair:** End the warning when the old folder is reachable and really gone.

## Startup, close and sleep

<a id="life-1"></a>

### LIFE-1 ROSI cancels macOS logout, restart and shutdown

**Medium · Beta 2 regression · Probe** · [`app_menu.rs:190-195`](https://github.com/BurntToasters/ROSI/blob/498d58d0df64d3667b81bb1064996e326a3ab9f2/src-tauri/src/app_menu.rs#L190-L195), [`window.rs:780-821`](https://github.com/BurntToasters/ROSI/blob/498d58d0df64d3667b81bb1064996e326a3ab9f2/src-tauri/src/window.rs#L780-L821)

ROSI answers every quit request with "cancel" and then closes by itself, even when it is idle. macOS stops the logout or restart when an app cancels. The reply (-128) was reproduced in a small program with the same handler. No real logout was tried.

**Repair:** Answer "later" and reply with the real outcome. Check the reply to a quit event with a logout reason, and one real logout.

<a id="life-2"></a>

### LIFE-2 More than 15 minutes of sleep on Windows ends the active download

**Medium · Beta 2 regression · Conditional** · [`exit.rs:57-101`](https://github.com/BurntToasters/ROSI/blob/498d58d0df64d3667b81bb1064996e326a3ab9f2/src-tauri/src/downloader/exit.rs#L57-L101), [`conversion.rs:297-312`](https://github.com/BurntToasters/ROSI/blob/498d58d0df64d3667b81bb1064996e326a3ab9f2/src-tauri/src/downloader/conversion.rs#L297-L312)

The Windows clock counts sleep, so the new inactivity limit is already over on wake. The run is stopped and its partial file discarded. Two reviews found this independently. The older 10-minute FFmpeg limit has the same fault. The loop was reproduced with a paused process; Windows was not used.

**Repair:** Count silence in short steps, or restart the timer after a large gap. Use it for both limits.

<a id="life-3"></a>

### LIFE-3 A first launch without WebView2 skips the ROSI 4 queue for good

**Medium · Older defect · Trace** · [`main.rs:415-431`](https://github.com/BurntToasters/ROSI/blob/498d58d0df64d3667b81bb1064996e326a3ab9f2/src-tauri/src/main.rs#L415-L431), [`legacy.rs:348-354`](https://github.com/BurntToasters/ROSI/blob/498d58d0df64d3667b81bb1064996e326a3ab9f2/src-tauri/src/legacy.rs#L348-L354)

ROSI stops before the import but saves an empty queue. The next launch sees that file and never imports the old queue. The ROSI 4 files stay on disk.

**Repair:** Import before the WebView2 check, or do not save an untouched queue.

<a id="life-4"></a>

### LIFE-4 A queue row on a hung network drive blocks close

**Medium · Incomplete Beta 1 fix · Conditional** · [`window.rs:646-652`](https://github.com/BurntToasters/ROSI/blob/498d58d0df64d3667b81bb1064996e326a3ab9f2/src-tauri/src/window.rs#L646-L652), [`queue.rs:382`](https://github.com/BurntToasters/ROSI/blob/498d58d0df64d3667b81bb1064996e326a3ab9f2/src-tauri/src/queue.rs#L382), [`validation.rs:337-344`](https://github.com/BurntToasters/ROSI/blob/498d58d0df64d3667b81bb1064996e326a3ab9f2/src-tauri/src/validation.rs#L337-L344)

Loading the queue checks each saved folder and can wait forever. Close waits for the queue before any timer or dialog starts, so only Force Quit works. This is the rest of E6 and E9.

**Repair:** Load rows without touching the disk, and limit how long close waits.

<a id="life-5"></a>

### LIFE-5 Flatpak refuses a Downloads folder that is a symlink

**Medium · Beta 2 regression · Conditional** · [`flatpak.rs:84-86`](https://github.com/BurntToasters/ROSI/blob/498d58d0df64d3667b81bb1064996e326a3ab9f2/src-tauri/src/validation/flatpak.rs#L84-L86)

The folder is granted and writable, but ROSI compares the link with its target and refuses it. Each download asks for a folder. The comparison was reproduced; Flatpak was not used.

**Repair:** Resolve the base folder first, then compare real paths.

<a id="life-6"></a>

### LIFE-6 Any profile lock error stops ROSI on Linux

**Low · Beta 2 regression · Conditional** · [`app_state.rs:33-46`](https://github.com/BurntToasters/ROSI/blob/498d58d0df64d3667b81bb1064996e326a3ab9f2/src-tauri/src/app_state.rs#L33-L46)

A home folder without file locking, or a lock file owned by root, ends every launch. Beta 1 started.

**Repair:** Stop only when another session holds the lock. Log other errors and continue.

## Updates

<a id="upd-1"></a>

### UPD-1 Macs that took the 5.0 to 5.1.0 update keep an invalid signature

**Medium · Older defect · Trace** · [`updater.rs:1959`](https://github.com/BurntToasters/ROSI/blob/498d58d0df64d3667b81bb1064996e326a3ab9f2/src-tauri/vendor/tauri-plugin-updater/src/updater.rs#L1959)

That update leaves `ROSI.app/._Contents`. Later updates replace only `Contents`, so `codesign` still fails after a clean 5.2.0. Installing from the DMG repairs it. ROSI should still launch. The end state was reproduced; the published 5.0 update was not run.

**Repair:** Remove that one file after the exchange and once at startup.

<a id="upd-2"></a>

### UPD-2 An interrupted administrator update blocks all later ones

**Medium · Beta 2 regression · Conditional** · [`updater.rs:2115`](https://github.com/BurntToasters/ROSI/blob/498d58d0df64d3667b81bb1064996e326a3ab9f2/src-tauri/vendor/tauri-plugin-updater/src/updater.rs#L2115)

The backup folder belongs to root and cannot be read by the user. Every later update downloads, stops active work and then fails. Installing from the DMG does not help. The folder mode and the read errors were reproduced.

**Repair:** Make the backup readable before the move, and use the administrator path when it is unreadable or incomplete.

<a id="upd-3"></a>

### UPD-3 A read-only location is found only after the full download

**Low · Older defect · Trace** · [`updater.rs:1549`](https://github.com/BurntToasters/ROSI/blob/498d58d0df64d3667b81bb1064996e326a3ab9f2/src-tauri/src/updater.rs#L1549)

Active work is stopped first. The message does not say to move ROSI to Applications.

**Repair:** Check the location before the download and before work is stopped.

<a id="upd-4"></a>

### UPD-4 Cancelling the administrator prompt points to a missing folder

**Low · Beta 2 regression · Trace** · [`updater.rs:1827`](https://github.com/BurntToasters/ROSI/blob/498d58d0df64d3667b81bb1064996e326a3ab9f2/src-tauri/vendor/tauri-plugin-updater/src/updater.rs#L1827)

ROSI says that the install could not be confirmed and names a recovery folder that does not exist. Nothing was changed.

**Repair:** Say that the request was cancelled. Name the folder only when it exists.

<a id="upd-5"></a>

### UPD-5 Interrupted macOS updates leave hidden folders of about 300 MB

**Low · Older defect · Conditional** · [`updater.rs:1697`](https://github.com/BurntToasters/ROSI/blob/498d58d0df64d3667b81bb1064996e326a3ab9f2/src-tauri/vendor/tauri-plugin-updater/src/updater.rs#L1697), [`window.rs:627`](https://github.com/BurntToasters/ROSI/blob/498d58d0df64d3667b81bb1064996e326a3ab9f2/src-tauri/src/window.rs#L627)

Each interruption adds one in Applications, and nothing removes them.

**Repair:** Refuse Quit during the write, and remove old folders that the user owns at startup.

## Security

<a id="sec-1"></a>

### SEC-1 yt-dlp can start `rtmpdump` outside ROSI's network checks

**Medium · Older defect · Probe** · [`command_builders.rs:206-209`](https://github.com/BurntToasters/ROSI/blob/498d58d0df64d3667b81bb1064996e326a3ab9f2/src-tauri/src/command_builders.rs#L206-L209), [`command_builders.rs:619-637`](https://github.com/BurntToasters/ROSI/blob/498d58d0df64d3667b81bb1064996e326a3ab9f2/src-tauri/src/command_builders.rs#L619-L637)

With `rtmpdump` installed and Subtitles on, a hostile page can make a direct connection to an address it chooses, private ones included. The Upstream Proxy is not used, so the user's real address is visible. The page gets no answer back. `phantomjs` has a similar path, which is only traced. It was reproduced with yt-dlp and a stand-in program, not through ROSI.

**Repair:** Add `--downloader rtmp:ffmpeg`, and put refusing `rtmpdump` and `phantomjs` first on yt-dlp's PATH.

## Interface

<a id="ui-1"></a>

### UI-1 Close is refused with an untrue reason while a settings field is unfinished

**Medium · Beta 2 regression · Trace** · [`settings-store.ts:540-551`](https://github.com/BurntToasters/ROSI/blob/498d58d0df64d3667b81bb1064996e326a3ab9f2/src/engine/settings-store.ts#L540-L551), [`rosiEngine.ts:241-252`](https://github.com/BurntToasters/ROSI/blob/498d58d0df64d3667b81bb1064996e326a3ab9f2/src/rosiEngine.ts#L241-L252)

An empty or invalid language field with the cursor in it stops the close. A toast and a dialog blame a failed save and never name the field.

**Repair:** Drop text that was never a valid setting and close, as Beta 1 did.

<a id="ui-2"></a>

### UI-2 The options line still says that links will be queued

**Low · Beta 2 regression · Trace** · [`url-actions.ts:30-37`](https://github.com/BurntToasters/ROSI/blob/498d58d0df64d3667b81bb1064996e326a3ab9f2/src/engine/url-actions.ts#L30-L37)

It stays after a batch was added and the field is empty.

**Repair:** Refresh the line when the field is cleared.

<a id="ui-3"></a>

### UI-3 The window looks frozen during an update install

**Low · Beta 2 regression · Conditional** · [`updater-ui.ts:403-405`](https://github.com/BurntToasters/ROSI/blob/498d58d0df64d3667b81bb1064996e326a3ab9f2/src/engine/updater-ui.ts#L403-L405)

No click or key works, and nothing says that an install is running.

**Repair:** Show a dialog without buttons for that time.

<a id="ui-4"></a>

### UI-4 Restart does nothing when settings cannot be saved

**Low · Older defect · Conditional** · [`settings-store.ts:557-566`](https://github.com/BurntToasters/ROSI/blob/498d58d0df64d3667b81bb1064996e326a3ab9f2/src/engine/settings-store.ts#L557-L566)

The reason appears only in the closed Settings sidebar.

**Repair:** Show the save error in a toast.

<a id="ui-5"></a>

### UI-5 "N of M entries completed" counts files

**Low · Older defect · Trace** · [`activity.ts:181-182`](https://github.com/BurntToasters/ROSI/blob/498d58d0df64d3667b81bb1064996e326a3ab9f2/src/modules/activity.ts#L181-L182)

Two entries with Keep Original and one failure read "2 of 3".

**Repair:** Name files, not entries.

<a id="ui-6"></a>

### UI-6 The active row loses its progress bar when the queue is edited

**Low · Older defect · Trace** · [`queue-controller.ts:93-99`](https://github.com/BurntToasters/ROSI/blob/498d58d0df64d3667b81bb1064996e326a3ab9f2/src/engine/queue-controller.ts#L93-L99)

During a merge it stays away until the next phase.

**Repair:** Carry the progress over by row ID.

<a id="ui-7"></a>

### UI-7 The active row shows speed and time left twice

**Low · Older defect · Trace** · [`queue.ts:196-202`](https://github.com/BurntToasters/ROSI/blob/498d58d0df64d3667b81bb1064996e326a3ab9f2/src/modules/queue.ts#L196-L202)

The long line also wraps early.

**Repair:** Add them only when the detail text is empty.

<a id="ui-8"></a>

### UI-8 One failed close opens two dialogs

**Low · Older defect · Conditional** · [`window.rs:719-729`](https://github.com/BurntToasters/ROSI/blob/498d58d0df64d3667b81bb1064996e326a3ab9f2/src-tauri/src/window.rs#L719-L729)

Both describe the same failure. An existing E2E test expects the second one.

**Repair:** Keep the native dialog, which also offers Close Without Saving.

<a id="ui-9"></a>

### UI-9 Long Arabic and Hebrew titles lose their beginning

**Low · Older defect · Trace** · [`07-queue.css:167-174`](https://github.com/BurntToasters/ROSI/blob/498d58d0df64d3667b81bb1064996e326a3ab9f2/src/css/07-queue.css#L167-L174)

The text is cut on the side where it starts. Not rendered.

**Repair:** Use `dir="auto"` on both titles.

<a id="ui-10"></a>

### UI-10 Linux offers Safari cookies

**Low · Older defect · Conditional** · [`index.html:298`](https://github.com/BurntToasters/ROSI/blob/498d58d0df64d3667b81bb1064996e326a3ab9f2/src/index.html#L298)

yt-dlp reads them only on macOS, so every request fails. yt-dlp was not run for this.

**Repair:** Hide the option outside macOS.

<a id="ui-11"></a>

### UI-11 The Licenses window shows two em dashes

**Low · Older defect · Trace** · [`licenses-iframe.html:368-370`](https://github.com/BurntToasters/ROSI/blob/498d58d0df64d3667b81bb1064996e326a3ab9f2/public/licenses-iframe.html#L368-L370)

The check looks only for the literal character, not for `&mdash;`.

**Repair:** Use a colon, and let the check match the entity.
