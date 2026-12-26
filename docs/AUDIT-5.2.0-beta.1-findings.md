# ROSI 5.2.0 Beta 1 findings

[Release assessment and evidence](./AUDIT-5.2.0-beta.1.md) · [Source at the audited commit](https://github.com/BurntToasters/ROSI/tree/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a)

Impact ranks potential harm. Evidence records what the audit established. Each ID groups related behavior under one repair. Some entries cover risks, policy choices or checks that need a second operating system. Counts do not estimate incidence.

| Area | Items | High | Medium | Low |
| --- | ---: | ---: | ---: | ---: |
| [Downloads, conversion and file recovery](#area-d) | 8 | 3 | 4 | 1 |
| [Settings, presets and reset](#area-s) | 6 | 1 | 5 | 0 |
| [Queue, consent and replay](#area-q) | 6 | 2 | 3 | 1 |
| [Preview, formats and playlists](#area-l) | 10 | 1 | 7 | 2 |
| [Session ownership, network, startup and shutdown](#area-e) | 10 | 0 | 8 | 2 |
| [History, notifications and diagnostics](#area-h) | 7 | 0 | 7 | 0 |
| [Controls, access and feedback](#area-w) | 8 | 0 | 4 | 4 |
| [Runtime dependencies and operating systems](#area-t) | 7 | 0 | 3 | 4 |
| [Updater and installation](#area-u) | 6 | 0 | 5 | 1 |
| [Long-running sessions and scale](#area-p) | 7 | 0 | 4 | 3 |
| [Build tools, packaging and maintenance](#area-b) | 8 | 1 | 5 | 2 |
| [Release and promotion](#area-r) | 7 | 1 | 6 | 0 |
| [Verification and reproducibility](#area-v) | 8 | 0 | 5 | 3 |
| [IPC and compatibility](#area-c) | 5 | 0 | 2 | 3 |
| **All** | 103 | 9 | 68 | 26 |

## How to read the evidence

- **Native** means an isolated macOS E2E run showed the stated behavior. The observation identifies the tested part of each finding.
- **Published**, **Artifact** and **Rehearsal** refer to downloaded release data, inspected package contents and a local run of the release tooling, respectively.
- **Trace** means the tagged source establishes the path. **Conditional** means a timing, environment or fault assumption remains unverified. **Decision** calls for a product or policy choice.
- **High** covers possible loss of media or accepted work, a sensitive setting, a signing credential or a release blocker. **Medium** covers material correctness, recovery, usability and verification issues. **Low** covers narrower operational or feedback issues.
- Proposed checks describe desired behavior after a fix. The audit probes record the current behavior. File labels shorten common directories. Every link pins the full path and line range to the audited commit unless explicitly external. Local evidence paths start under `e2e/artifacts/audit-5.2.0-beta.1/`.

## High-impact index

- [D1 A refused preset save can override Keep Original File](#d1) · Native
- [D2 Cancellation can remove a later completed playlist file](#d2) · Native
- [D3 A partial file list can count as a complete download](#d3) · Conditional
- [S1 Typing a URL can retry an invisible proxy reset](#s1) · Native
- [Q1 An active queue can run under settings that other media commands refuse](#q1) · Native
- [Q2 Queue and Activity can request browser access after opt-out](#q2) · Decision
- [L10 Current video can download an entire playlist-only page](#l10) · Native
- [B1 Failed Mac notarization can put a signing credential in logs](#b1) · Conditional
- [R1 The documented second promotion PR fails against Beta 1](#r1) · Rehearsal

<a id="area-d"></a>

## Downloads, conversion and file recovery

<a id="d1"></a>

### D1 A refused preset save can override Keep Original File

**High · Native**

Apply a conversion preset that deletes the source, enable retention, then try a 21st preset name. The renderer clears its applied marker before Rust refuses the save. It keeps the old selection. On the next submission that preset takes precedence over the checked box. A simple converted video can lose its downloaded original. This affects files created by this job. The capacity refusal regressed from 5.1, which checked the limit first.

With all 20 slots in use, the applied-preset control resolved retention to true. After refusal the checkbox and file still said true. The actual request said false. The only published file was an M4A.

**Proposed check and repair**

Commit selection and applied state only on successful save if the selection still matches. Test capacity and disk failures, successful overwrite, manual conversion and queue replay. Compare the checkbox, described request and both files.

[`bind/presets.ts:77-98`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src/engine/bind/presets.ts#L77-L98) · [`presets.ts:109-125`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src/engine/presets.ts#L109-L125) · [`settings/presets.rs:240-249`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/settings/presets.rs#L240-L249) · [`submit.rs:238-258`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/submit.rs#L238-L258) · [`downloader/conversion.rs:947-966`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/downloader/conversion.rs#L947-L966)

Local evidence in `reproduction-3/observations.json#preset-at-limit`.

<a id="d2"></a>

### D2 Cancellation can remove a later completed playlist file

**High · Native**

The cleanup policy protects an unreported plain file when no entry has a final path. Once one item has a path, cancellation publishes that item and skips the leftover check. A later complete MP4 awaiting metadata processing can still match the ownership snapshot. Cleanup then deletes it with the stage. The failure inventory requires preservation for plain media. Unfinished fragments have a different policy.

While the local metadata wrapper waited, the current MP4 matched the complete source by SHA-256 in both runs. Cancelling on entry one preserved it in staging. Cancelling on entry two published entry one and removed the complete second MP4 from the output tree. The marker seen afterward belonged to the first case.

**Proposed check and repair**

Inspect remaining files after every cancellation. Preserve completed plain files with a recovery marker and tell the user where they are. Compare cancelling metadata on item one and item two by hash. Also check shutdown and ordinary partial transfers.

[`downloader/exit.rs:275-335`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/downloader/exit.rs#L275-L335) · [`staging.rs:687-725`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/staging.rs#L687-L725) · [`staging.rs:947-960`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/staging.rs#L947-L960) · [`e2e/v5-fixes/downloader/failure-modes.md:517-526`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/e2e/v5-fixes/downloader/failure-modes.md#L517-L526)

Local evidence in `reproduction-3/observations.json#cancel-during-metadata`.

<a id="d3"></a>

### D3 A partial file list can count as a complete download

**High · Conditional**

After a complete ownership snapshot, a temporary metadata error can make the output scan skip one recorded path. A successful scan needs only one surviving path. If yt-dlp exited cleanly and the disk recovers before retirement, the skipped file can pass the ownership check and be deleted with the stage. An incomplete initial snapshot and a wholly empty scan already take safer paths.

**Proposed check and repair**

Distinguish a missing file from an inspection error. Reconcile reported paths with remaining final media before declaring success. Inject one transient metadata failure after snapshot in a two-entry run and verify both files or an explicit recovery result.

[`downloader/exit.rs:141-199`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/downloader/exit.rs#L141-L199) · [`downloader/exit.rs:384-406`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/downloader/exit.rs#L384-L406) · [`downloader/exit.rs:690-716`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/downloader/exit.rs#L690-L716) · [`staging.rs:695-725`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/staging.rs#L695-L725)

<a id="d4"></a>

### D4 Choosing a directory with a final space can redirect output

**Medium · Native**

The folder picker and request validator trim the full path before resolving it. On a filesystem that distinguishes `Clips` from `Clips `, choosing the second can write into the first or create it. Both directories can pass the normal location policy. This also existed in 5.1.

The test created distinct sibling directories. A scripted picker returned the one with a final space. That folder stayed empty. The output appeared in its sibling.

**Proposed check and repair**

Preserve every nonempty native path exactly or reject a path that cannot round-trip. Select the spaced sibling, then verify the real file location for manual, queued and replayed jobs.

[`platform.rs:404-429`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/platform.rs#L404-L429) · [`validation.rs:656-677`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/validation.rs#L656-L677) · [`submit.rs:270-279`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/submit.rs#L270-L279) · [`downloader/prepare.rs:51-83`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/downloader/prepare.rs#L51-L83)

Local evidence in `reproduction-3/observations.json#trailing-space`.

<a id="d5"></a>

### D5 Audio mode retains an older delete-original preference

**Medium · Native**

Turning Convert off directly restores Keep Original. Switching to the Audio profile disables conversion through a separate branch that leaves retention off. Return to video and enable conversion again to reuse the previous deletion choice. The checkbox shows the old value, so this is a consistency issue separate from D1.

The native client set retention off, then switched profiles. Audio disabled conversion and left retention off. Returning to video and re-enabling conversion kept it off.

**Proposed check and repair**

Apply the retention rule after deriving profile changes. Respect deliberate explicit choices. Exercise both ways of turning conversion off, restart, convert a simple fixture and compare retained files.

[`settings/sections.rs:135-160`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/settings/sections.rs#L135-L160) · [`bind/settings-controls.ts:165-169`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src/engine/bind/settings-controls.ts#L165-L169) · [`bind/settings-controls.ts:215-218`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src/engine/bind/settings-controls.ts#L215-L218) · [`downloader/conversion.rs:947-966`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/downloader/conversion.rs#L947-L966)

Local evidence in `reproduction-3/observations.json#profile-transition`.

<a id="d6"></a>

### D6 An incomplete stream inventory can allow early source deletion

**Medium · Conditional**

If FFmpeg dies after listing one of two languages, its partial text can still contain both required markers. ROSI then sees one audio track. With retention off, a successful single-language conversion can retire the only local copy of the other track. Missing markers and timeouts already preserve the source.

**Proposed check and repair**

Require a complete structured probe before deleting the source. Interrupt a bilingual probe after track one. Check both the source and converted tracks, including the healthy control.

[`downloader/conversion.rs:347-415`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/downloader/conversion.rs#L347-L415) · [`process_util.rs:822-864`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/process_util.rs#L822-L864) · [`downloader/conversion.rs:472-486`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/downloader/conversion.rs#L472-L486) · [`downloader/conversion.rs:947-959`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/downloader/conversion.rs#L947-L959) · [`downloader/publication.rs:448-473`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/downloader/publication.rs#L448-L473)

<a id="d7"></a>

### D7 An empty mount point can strand first-use recovery

**Medium · Conditional**

Crash during a manual download to a removable volume before Activity records the folder. Relaunch while its mount directory exists on a different filesystem. Absence of the stage in that valid directory drops the recovery record. The media can still exist on the original drive with no future automatic sweep.

**Proposed check and repair**

Store destination identity where possible. Retain uncertain records during the grace period. Test unmount, idle launch, remount and recovery with no other folder references.

[`staging.rs:107-114`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/staging.rs#L107-L114) · [`staging.rs:210-265`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/staging.rs#L210-L265) · [`staging.rs:334-368`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/staging.rs#L334-L368)

<a id="d8"></a>

### D8 A crash during caption publication can hide the recovered subtitle

**Low · Conditional**

A temporary caption basename omits its original extension and media title. A crash before final rename lets the sweep recover it under a hidden, unrecognizable name.

**Proposed check and repair**

Keep the original basename in a dedicated temporary directory. Interrupt publication, relaunch, and check caption name, association and bytes.

[`downloader/publication.rs:159-171`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/downloader/publication.rs#L159-L171) · [`downloader/publication.rs:205-210`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/downloader/publication.rs#L205-L210) · [`staging.rs:531-549`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/staging.rs#L531-L549) · [`staging.rs:618-634`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/staging.rs#L618-L634)

[Back to the area list](#rosi-520-beta-1-findings)

<a id="area-s"></a>

## Settings, presets and reset

<a id="s1"></a>

### S1 Typing a URL can retry an invisible proxy reset

**High · Native**

A failed Application reset leaves the saved proxy visible and tells the user to retry in Settings. The store keeps the reset without displaying its effects. Asking for a media ticket when entering a URL enqueues that reset again. A successful retry clears the route before the automatic preview. Two consecutive failures can also leave the old reset queued behind a later successful proxy edit. 5.1 retried failed saves but displayed reset defaults. The invisible pending reset is the 5.2 regression.

After a forced write failure the route field and file still held the local proxy. Retry was visible and no fixture request had arrived. Entering a URL cleared the saved route and triggered a preview GET without a Retry click. The later superseding-edit sequence remains source-only.

**Proposed check and repair**

Require an explicit retry of failed privacy resets or display their full effects and hold media pending confirmation. Remove superseded edits across change types. Fail once, then twice with a newer edit pending. Verify the next request and relaunch use the last confirmed proxy.

[`settings-store.ts:110-135`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src/engine/settings-store.ts#L110-L135) · [`settings-store.ts:285-308`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src/engine/settings-store.ts#L285-L308) · [`settings-store.ts:348-374`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src/engine/settings-store.ts#L348-L374) · [`settings-store.ts:420-429`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src/engine/settings-store.ts#L420-L429) · [`preview-controller.ts:133-145`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src/engine/preview-controller.ts#L133-L145) · [`settings/sections.rs:196-200`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/settings/sections.rs#L196-L200)

Local evidence in `reproduction-3/observations.json#application-reset`.

<a id="s2"></a>

### S2 A refusal event can authorize a request before the field rolls back

**Medium · Conditional**

For a rejected proxy value Rust can advance the privacy epoch and publish the stored snapshot before the save reply arrives. The renderer adopts the new epoch while the pending edit still overlays the old route. A click in that interval can carry the new epoch and pass against the stored route. A ticket taken before the event is correctly rejected.

**Proposed check and repair**

Tie tickets for unresolved privacy edits to the last fully acknowledged context. Deliver the event first, delay the reply and try a preview and submission. Neither should start until the restored value is visible and confirmed.

[`settings/mod.rs:233-245`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/settings/mod.rs#L233-L245) · [`settings/mod.rs:688-705`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/settings/mod.rs#L688-L705) · [`settings/mod.rs:763-779`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/settings/mod.rs#L763-L779) · [`settings-store.ts:131-169`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src/engine/settings-store.ts#L131-L169) · [`settings-store.ts:201-203`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src/engine/settings-store.ts#L201-L203) · [`settings-store.ts:420-429`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src/engine/settings-store.ts#L420-L429)

<a id="s3"></a>

### S3 Import accepts an unrelated JSON object as a settings backup

**Medium · Native**

After the user confirms replacement and picks a JSON object with no recognizable ROSI fields, migration fills defaults and saves a complete replacement. Presets, folder and route choices can disappear. Arrays, broken JSON and newer numeric schemas already produce refusals. A healthy old profile does not trigger the damaged-file backup path. This behavior predates 5.2.

A profile containing one sentinel preset accepted an unrelated one-key object. The import reported success. The resulting profile had no presets and first launch was true.

**Proposed check and repair**

Identify supported export formats before migration. Reject empty or unrelated objects without writing. Verify original bytes, controls, revision and preview behavior. Also import a recognized old export.

[`bind/settings-controls.ts:590-615`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src/engine/bind/settings-controls.ts#L590-L615) · [`settings/transfer.rs:116-132`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/settings/transfer.rs#L116-L132) · [`settings/migrate.rs:162-181`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/settings/migrate.rs#L162-L181) · [`fs_util.rs:336-360`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/fs_util.rs#L336-L360)

Local evidence in `reproduction-3/observations.json#unrelated-import`.

<a id="s4"></a>

### S4 Export can overwrite a good backup with defaults

**Medium · Native**

With no pending edits, the renderer flush can return immediately. If the profile has since become unreadable, malformed or oversized, export serializes the fallback used by the UI. Overwriting an existing backup can then report success while losing its presets and preferences.

Exporting a malformed live profile over a backup containing one preset reported success. The replacement had no presets and first launch was true.

**Proposed check and repair**

Export a fallible snapshot and leave the chosen file untouched on read errors. Corrupt a disposable profile after a good save. Export over a known backup and require a clear refusal and the original backup hash.

[`bind/settings-controls.ts:571-583`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src/engine/bind/settings-controls.ts#L571-L583) · [`settings-store.ts:403-414`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src/engine/settings-store.ts#L403-L414) · [`settings/transfer.rs:86-96`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/settings/transfer.rs#L86-L96) · [`settings/mod.rs:159-166`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/settings/mod.rs#L159-L166)

Local evidence in `reproduction-3/observations.json#damaged-export`.

<a id="s5"></a>

### S5 Automatic save recovery can replace a damaged profile

**Medium · Conditional**

Fail a normal edit, damage the settings file, then enter a URL. Ticket creation retries through an ordinary save, which permits a defaults-based repair. The subsequent media barrier sees the repaired file. With default privacy settings it can proceed. A changed privacy epoch can block the request but the live preferences have already been replaced. The damaged bytes are backed up.

**Proposed check and repair**

Use the strict read for retries triggered by media, or wait for explicit repair. With an unsaved edit and malformed profile, verify URL entry leaves the bytes untouched and submits no request.

[`settings-store.ts:231-238`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src/engine/settings-store.ts#L231-L238) · [`settings-store.ts:420-429`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src/engine/settings-store.ts#L420-L429) · [`settings/mod.rs:304-326`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/settings/mod.rs#L304-L326) · [`settings/mod.rs:685-700`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/settings/mod.rs#L685-L700) · [`fs_util.rs:332-368`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/fs_util.rs#L332-L368)

<a id="s6"></a>

### S6 An earlier channel selection can undo Reset Application

**Medium · Native**

A channel change saves a patch and then sends another channel command. The pending Application reset can be dispatched before that continuation. The delayed earlier choice can therefore acquire a later channel ticket and overwrite or supersede the reset to Auto. Reset can still report success.

The audit delayed a Stable selection by 2.2 seconds and confirmed Reset Application while saving. Both the selector and disk ended on Stable. The reset default is Auto. No real feed change was sent externally.

**Proposed check and repair**

Give Rust one ordered save and notification path for each change. Delay the select save, confirm a reset before it returns and verify Auto in the file, UI and updater after both operations settle. Keep the inverse-order case.

[`bind/settings-controls.ts:476-488`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src/engine/bind/settings-controls.ts#L476-L488) · [`settings-store.ts:249-282`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src/engine/settings-store.ts#L249-L282) · [`updater-ui.ts:167-169`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src/engine/updater-ui.ts#L167-L169) · [`settings/mod.rs:589-593`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/settings/mod.rs#L589-L593) · [`updater.rs:1594-1618`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/updater.rs#L1594-L1618)

Local evidence in `reproduction-3/observations.json#delayed-channel`.

[Back to the area list](#rosi-520-beta-1-findings)

<a id="area-q"></a>

## Queue, consent and replay

<a id="q1"></a>

### Q1 An active queue can run under settings that other media commands refuse

**High · Native**

Start Queue checks a settings ticket, discards its returned snapshot and rereads settings per item. That read rejects malformed JSON but omits the latest save failure, newer schema and privacy epoch checks. A failed proxy change during item one can leave item two using the former route, including direct. A synced external edit can change the route without review. The runner predates the 5.2 authority.

Two separate runs changed settings during the first transfer. A lookup refused the same ticket for a newer schema in one case and a failed proxy save in the other. In both, the second local URL was requested and both rows completed. The probes measured native decisions and loopback traffic.

**Proposed check and repair**

Use the approved snapshot for the first start. Check subsequent claims through the same authority outside the coordinator. Preserve accepted in-app edits. On mismatch pause and leave the row pending. Test a failed save, a changed route and a future schema during a slow first transfer.

[`queue.rs:1774-1787`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/queue.rs#L1774-L1787) · [`queue.rs:953-973`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/queue.rs#L953-L973) · [`settings/mod.rs:263-266`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/settings/mod.rs#L263-L266) · [`settings/mod.rs:763-779`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/settings/mod.rs#L763-L779) · [`docs/NETWORK-POLICY.md:108-115`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/docs/NETWORK-POLICY.md#L108-L115)

Local evidence in `reproduction-3/observations.json#queue-newer-schema, queue-failed-proxy-save`.

<a id="q2"></a>

### Q2 Queue and Activity can request browser access after opt-out

**High · Decision**

Queue a link with browser integration enabled, turn it off, wait for the save and start or retry. The saved request can restore the old browser and enabled flag over current settings. Download Again has the same precedence. Outside Flatpak this can ask yt-dlp for browser access. Windows selects Firefox. Retry first requeues the item. The review establishes argument selection only. Freezing enqueue options is intentional, but the network policy promises changes on the next operation.

After turning the setting off, disk read false. Both pending requests still stored true. The shared options resolver returned true. The queue was never started and received zero fixture requests. Actual access, transmission and replay remain untested.

**Proposed check and repair**

Separate media choices from permission to access a browser. Honor opt-out and require confirmation to switch browsers. Use a synthetic argument recorder to verify Start, Retry and Download Again after disabling integration, changing browser and relaunching.

[`download_options.rs:71-80`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/download_options.rs#L71-L80) · [`download_options.rs:136-137`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/download_options.rs#L136-L137) · [`queue.rs:714-723`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/queue.rs#L714-L723) · [`submit.rs:469-490`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/submit.rs#L469-L490) · [`command_builders.rs:590-602`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/command_builders.rs#L590-L602) · [`e2e/v5-fixes/download-options/failure-modes.md:15-17`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/e2e/v5-fixes/download-options/failure-modes.md#L15-L17) · [`docs/NETWORK-POLICY.md:108-112`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/docs/NETWORK-POLICY.md#L108-L112)

Local evidence in `reproduction-3/observations.json#queue-browser-preference`.

<a id="q3"></a>

### Q3 Invalidating one saved folder can erase an entire queue request

**Medium · Conditional**

On Linux, enqueue to an XDG Downloads directory outside the other allowed roots. Change XDG Downloads and restart. Revalidating the previous folder can fail. The loader keeps the row while discarding its whole request, so execution can use current defaults for destination, format and playlist scope. The dropped-row recovery check misses this case.

**Proposed check and repair**

Represent an invalid saved request separately from a legacy row with no request. Keep the choices, explain the invalid folder and ask for a replacement. Use two launches with different XDG roots and check all other options survive.

[`queue.rs:313-321`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/queue.rs#L313-L321) · [`activity.rs:37-54`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/activity.rs#L37-L54) · [`validation.rs:604-677`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/validation.rs#L604-L677) · [`queue.rs:714-740`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/queue.rs#L714-L740) · [`queue.rs:971-973`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/queue.rs#L971-L973)

<a id="q4"></a>

### Q4 A running or paused queue can look idle

**Medium · Conditional**

The coordinator can publish a completed row before claiming the next. The renderer infers running solely from a downloading row. During that interval it can enable Start, disable Cancel and omit a restart warning. Native Start still rejects a duplicate. A settings read failure returns a row to pending with no visible pause reason. The restart prompt also promises requeue for partially published playlists that are deliberately cancelled.

**Proposed check and repair**

Include run state and a safe pause reason in revisioned snapshots. Drive prompts and buttons from them. Delay activity writes between rows, attempt restart, then exercise a damaged settings file and an interrupted partial playlist.

[`coordinator.rs:811-819`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/coordinator.rs#L811-L819) · [`coordinator.rs:857-882`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/coordinator.rs#L857-L882) · [`coordinator.rs:924-939`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/coordinator.rs#L924-L939) · [`queue-controller.ts:88-106`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src/engine/queue-controller.ts#L88-L106) · [`settings-store.ts:436-469`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src/engine/settings-store.ts#L436-L469)

<a id="q5"></a>

### Q5 Download Again can reject a removed FFmpeg path until relaunch

**Low · Trace**

Move the old custom executable after a successful job, then switch back to a working default. The in-memory Activity request retains the old path. Strict validation can reject replay before fallback. Queue execution and Activity reload already strip an unusable FFmpeg path and revalidate the rest. This also affected 5.1.

**Proposed check and repair**

Share the stored-request normalization on replay. Remove a temporary custom tool after completion. Verify matching replay, destination and media options before and after relaunch.

[`activity.rs:37-54`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/activity.rs#L37-L54) · [`activity.rs:570-575`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/activity.rs#L570-L575) · [`submit.rs:477-490`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/submit.rs#L477-L490) · [`validation.rs:1082-1085`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/validation.rs#L1082-L1085) · [`sidecars.rs:195-223`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/sidecars.rs#L195-L223)

<a id="q6"></a>

### Q6 Cancel Queue waits for settings before signalling the running job

**Medium · Conditional**

Cancellation reads settings and rechecks the default folder before telling the coordinator to stop. A slow lock or mount can let the current item finish after confirmation. The read supplies missing pending records. Even a queue with no other rows pays this cost.

**Proposed check and repair**

After admission checks, mark the run stopped and signal the active session first. Hold settings I/O during transfer. Prove the child stops while the hold remains and each row gets one outcome.

[`queue.rs:1843-1870`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/queue.rs#L1843-L1870) · [`queue.rs:1871-1911`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/queue.rs#L1871-L1911) · [`settings/mod.rs:263-266`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/settings/mod.rs#L263-L266) · [`coordinator.rs:699-705`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/coordinator.rs#L699-L705)

[Back to the area list](#rosi-520-beta-1-findings)

<a id="area-l"></a>

## Preview, formats and playlists

<a id="l1"></a>

### L1 Audio Only can produce video

**Medium · Native**

In Custom, select a video ID, then select an Audio preset without Apply. The resolver keeps the explicit video ID but describes the job as Audio Only. The command builder skips extraction whenever that ID is present. A combined stream can remain video, and a video-only stream can lack audio completely. Explicit picker precedence predates 5.2.

The native request described Audio Only and MP3 while retaining a discovered MP4 identifier. It produced an MP4. The paired ffprobe reported MPEG-4 video and AAC audio. The test submitted screen fields through the production command.

**Proposed check and repair**

Resolve conflicts when selecting a different profile. Either clear incompatible IDs or ask which output to keep. Verify summary, actual streams and queued replay with combined and video-only fixtures.

[`submit.rs:198-213`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/submit.rs#L198-L213) · [`submit.rs:241-259`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/submit.rs#L241-L259) · [`command_builders.rs:541-588`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/command_builders.rs#L541-L588) · [`messages.ts:205-228`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src/engine/messages.ts#L205-L228)

Local evidence in `reproduction-3/observations.json#audio-versus-custom`.

<a id="l2"></a>

### L2 The summary can describe a different job from the next click

**Medium · Trace**

A summary can resolve a preset range while playlist controls are hidden. A delayed preview reveals Current video, which now overrides the range without refreshing the summary. Importing a new profile for an unchanged URL can also reuse the old summary key. Later input can mask both mismatches.

**Proposed check and repair**

Refresh on adopted revisions and programmatic scope changes after drawing controls. Distinguish default visibility from an explicit override. Hold a preview beyond the first summary, then import another profile. Match the summary, radio, queued request and manual job before another click.

[`messages.ts:247-258`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src/engine/messages.ts#L247-L258) · [`messages.ts:295-331`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src/engine/messages.ts#L295-L331) · [`preview-controller.ts:95-104`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src/engine/preview-controller.ts#L95-L104) · [`presets.ts:109-130`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src/engine/presets.ts#L109-L130) · [`src/rosiEngine.ts:365-375`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src/rosiEngine.ts#L365-L375)

<a id="l3"></a>

### L3 Completed format selections survive a change of browser or proxy

**Medium · Native**

The invalidation routine exits when no format request is in flight. After a successful lookup its URL marker and selected IDs remain. A later request for the same URL can still send those IDs even though a new account or route may expose different renditions. Active requests have separate cancellation guards.

After discovery on a local source, the renderer kept the selected mp4 option enabled across a successful proxy edit. The probe restored the original route before any new download.

**Proposed check and repair**

Clear completed discovery state when the effective context changes. Fetch and choose a rendition, change context, and verify both manual and queued submissions require a fresh selection. Keep same-context refresh behavior.

[`formats.ts:89-113`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src/engine/formats.ts#L89-L113) · [`formats.ts:214-230`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src/engine/formats.ts#L214-L230) · [`preview-controller.ts:55-68`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src/engine/preview-controller.ts#L55-L68) · [`presets.ts:109-125`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src/engine/presets.ts#L109-L125) · [`submit.rs:198-213`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/submit.rs#L198-L213)

Local evidence in `reproduction-3/observations.json#completed-formats`.

<a id="l4"></a>

### L4 A delayed save can restart a cancelled preview

**Medium · Conditional**

With a URL present, change cookies or the proxy. While its save waits, start a manual preview and cancel or hide it. The save continuation checks context and busy state but misses that the user withdrew this URL. It can schedule a new request on a cache miss. A failed save or newer context change blocks that path.

**Proposed check and repair**

Associate the continuation with the URL and request generation. Cancel, Hide and replacement must retire it. Delay a successful save, cancel before its reply and verify no second fixture hit or reopened card.

[`bind/settings-controls.ts:351-363`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src/engine/bind/settings-controls.ts#L351-L363) · [`bind/settings-controls.ts:438-449`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src/engine/bind/settings-controls.ts#L438-L449) · [`preview-controller.ts:55-92`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src/engine/preview-controller.ts#L55-L92) · [`preview-controller.ts:167-206`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src/engine/preview-controller.ts#L167-L206)

<a id="l5"></a>

### L5 Lookup cancellation can miss its target or stop the next request

**Medium · Conditional**

Preview and format cancellation travel separately without request IDs. An old cancellation running on the blocking pool can take a replacement reservation, while an early cancellation can miss a worker waiting to reserve. Renderer generation checks hide old responses but cannot prevent unwanted work or restart a stopped replacement.

**Proposed check and repair**

Give each lookup a cancellable ID before dispatch. Check it when reserving and spawning. Hold the first worker, issue two replacements, vary cancellation order and assert that only the latest wanted lookup reaches the fixture and UI.

[`src/api.ts:132-151`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src/api.ts#L132-L151) · [`media_info.rs:836-845`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/media_info.rs#L836-L845) · [`media_info.rs:905`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/media_info.rs#L905) · [`media_info.rs:969`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/media_info.rs#L969) · [`process_util.rs:929-977`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/process_util.rs#L929-L977)

<a id="l6"></a>

### L6 Check Available Formats treats a batch as one URL

**Medium · Trace**

In Custom, paste two space-separated links. The main button can recognize a queue batch and suppress preview, yet format lookup receives the joined field. The summary can ask for an irrelevant format choice. The actual batch admission path ignores the single-URL pickers. Earlier versions also had this mismatch.

**Proposed check and repair**

Use the same batch classification for all actions and reject multiple URLs in a single-target lookup. Check two distinct links, a comment and duplicates. Only two valid queue entries should remain. Return to a single URL and check formats again.

[`url-actions.ts:81-135`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src/engine/url-actions.ts#L81-L135) · [`formats.ts:120-128`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src/engine/formats.ts#L120-L128) · [`formats.ts:174-178`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src/engine/formats.ts#L174-L178) · [`media_info.rs:892-932`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/media_info.rs#L892-L932) · [`submit.rs:365-413`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/submit.rs#L365-L413)

<a id="l7"></a>

### L7 The preview cache survives a context change despite the clearing promise

**Medium · Decision**

The policy promises eviction on cookie or proxy changes. In 5.2 an ordinary successful edit keeps the privacy epoch. Switching back to a previously used context within ten minutes can redisplay its old preview. Keys still separate different contexts. The existing lookup test explicitly expects reuse, while 5.1 cleared the cache.

**Proposed check and repair**

Choose one contract and align policy, code and tests. Prefer eviction on a context change. Verify A, B, A with changed metadata, active requests, failed saves and the cache-only path.

[`docs/NETWORK-POLICY.md:108-112`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/docs/NETWORK-POLICY.md#L108-L112) · [`preview_cache.rs:51-62`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/preview_cache.rs#L51-L62) · [`preview_cache.rs:111-149`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/preview_cache.rs#L111-L149) · [`settings/mod.rs:337-355`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/settings/mod.rs#L337-L355) · [`e2e/v5-fixes/network/lookup-context.spec.js:566-598`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/e2e/v5-fixes/network/lookup-context.spec.js#L566-L598)

<a id="l8"></a>

### L8 A new playlist can inherit the previous range

**Low · Trace**

After selecting 8 through 9, open a three-item playlist and select Range. From can remain 8 while To becomes 3. An unknown count can retain both prior fields. Validation prevents an inverted submission.

**Proposed check and repair**

Reset both values on a real URL change and preserve edits on same-URL refresh. Test known and truncated counts.

[`playlist.ts:27-46`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src/engine/playlist.ts#L27-L46) · [`media_info.rs:236-243`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/media_info.rs#L236-L243)

<a id="l9"></a>

### L9 A privacy-changing import can leave the preview empty

**Low · Conditional**

If the import response reaches the renderer before its settings event, it can schedule a preview on the old ticket. The new snapshot cancels the lookup without scheduling another. Rust emits the event first, so actual delivery order matters.

**Proposed check and repair**

Schedule once against the adopted revision. Exercise both response orders with different proxy settings and verify the new preview title.

[`bind/settings-controls.ts:603-613`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src/engine/bind/settings-controls.ts#L603-L613) · [`src/rosiEngine.ts:365-368`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src/rosiEngine.ts#L365-L368) · [`e2e/v5-fixes/ui-polish/wave3-renderer.spec.js:3055-3088`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/e2e/v5-fixes/ui-polish/wave3-renderer.spec.js#L3055-L3088)

<a id="l10"></a>

### L10 Current video can download an entire playlist-only page

**High · Native**

The selector offers Current video separately from Entire playlist. The native request uses --no-playlist for current. On the local three-video playlist-only page the extractor still returned all entries. A user can receive more files and consume more bandwidth than intended. This establishes the generic extractor case only. A URL identifying a specific video within a playlist can behave differently.

The preview showed three items and Current video was visibly selected. Clicking Download recorded mode current and published three MP4 files. A separate direct submission of the same mode also produced all three files.

**Proposed check and repair**

For a page with no single video, require an explicit choice before transferring a collection. Keep a specific video URL scoped to that video. Exercise playlist-only, specific-video, unknown-length and range cases. Assert the actual media GETs and final filenames as well as the summary.

[`src/index.html:910-922`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src/index.html#L910-L922) · [`playlist.ts:27-46`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src/engine/playlist.ts#L27-L46) · [`command_builders.rs:401-420`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/command_builders.rs#L401-L420) · [`messages.ts:221-225`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src/engine/messages.ts#L221-L225) · [`e2e/fixtures.js:268-277`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/scripts/e2e/fixtures.js#L268-L277)

Local evidence in `reproduction-3/observations.json#ui-playlist-only, playlist-only`, `reproduction-3/playlist-default.png`.

[Back to the area list](#rosi-520-beta-1-findings)

<a id="area-e"></a>

## Session ownership, network, startup and shutdown

<a id="e1"></a>

### E1 An accepted Cancel can still produce a success notification

**Medium · Conditional**

A worker reads cancellation before final size or publication work. A later accepted cancel sets the session flag. Finalization consumes the worker result without reconciling that flag. The renderer can ignore the reply while native history and notifications say success or failure.

**Proposed check and repair**

Arbitrate the terminal state once in the owner. Delay between last sample and finalization. Compare Cancel reply, Activity, saved paths, notices and queue state.

[`downloader.rs:395-411`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/downloader.rs#L395-L411) · [`downloader/exit.rs:690-716`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/downloader/exit.rs#L690-L716) · [`downloader.rs:184-210`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/downloader.rs#L184-L210) · [`downloader.rs:295-320`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/downloader.rs#L295-L320)

<a id="e2"></a>

### E2 Stalled postprocessing can stop an unattended queue indefinitely

**Medium · Conditional**

The parent waits for yt-dlp before applying the pipe deadline. Its local FFmpeg launcher can wait indefinitely too. The process watchdog handles parent loss. The conversion stall rule covers ROSI’s own conversion. Neither handles this live idle child. Manual cancellation remains available.

**Proposed check and repair**

Track progress in each phase, report a stall and offer recovery. Hold a postprocessor idle, then compare a slow active job. Verify cancellation, queue continuity and process cleanup.

[`downloader/exit.rs:82-90`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/downloader/exit.rs#L82-L90) · [`process_util.rs:449-455`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/process_util.rs#L449-L455) · [`ffmpeg_guard.rs:452-503`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/ffmpeg_guard.rs#L452-L503) · [`downloader/conversion.rs:229-276`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/downloader/conversion.rs#L229-L276) · [`queue.rs:1026-1062`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/queue.rs#L1026-L1062)

<a id="e3"></a>

### E3 A request can start after the Mac window closes

**Medium · Conditional**

A submit can clear its settings check, stall on a folder or Activity path, then outlive both stop passes. A queued batch can also pass its last cancellation check before lengthy validation. Cancelling the pending submit or closing during validation may still admit it. A late job may run in the Dock without a matching Cancel control in the new window.

**Proposed check and repair**

Tie in-flight work to the window generation. Recheck at session installation and queue admission. Hold a replay and a batch across close and reopen. Verify no late start and no unacknowledged queue change.

[`window.rs:734-752`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/window.rs#L734-L752) · [`window.rs:881-903`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/window.rs#L881-L903) · [`submit.rs:408-416`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/submit.rs#L408-L416) · [`submit.rs:469-495`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/submit.rs#L469-L495) · [`queue.rs:1587-1644`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/queue.rs#L1587-L1644) · [`downloader/session_owner.rs:140-169`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/downloader/session_owner.rs#L140-L169)

<a id="e4"></a>

### E4 Quit and restart can miss settings edits

**Medium · Conditional**

Some text fields commit only on change or blur. Where a native shortcut leaves focus in place, draining the edit queue misses dirty text. Inputs also remain live after the close acknowledgement. Two quick changes during delayed shutdown can leave one queued in JavaScript when the window dies.

**Proposed check and repair**

Commit and validate focused input before draining. Suspend edits through the final handoff and resume on cancelled close. Test unblurred typing and two delayed edits on close and restart.

[`bind/settings-controls.ts:240-245`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src/engine/bind/settings-controls.ts#L240-L245) · [`bind/settings-controls.ts:436-450`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src/engine/bind/settings-controls.ts#L436-L450) · [`src/rosiEngine.ts:231-246`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src/rosiEngine.ts#L231-L246) · [`settings-store.ts:402-429`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src/engine/settings-store.ts#L402-L429) · [`window.rs:1041-1071`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/window.rs#L1041-L1071)

<a id="e5"></a>

### E5 Some macOS termination paths may skip quit confirmation

**Medium · Conditional**

The menu and window routes initiate the handshake. A direct native termination callback reaches the exit join, which stops work and tries to flush durable state without asking the renderer first. Tao 0.37.3 handles applicationWillTerminate. Whether Dock Quit takes this route needs a foreground test.

**Proposed check and repair**

Exercise Dock Quit, menu Quit and window close during a transfer and delayed settings edits. If confirmed, defer cancellable termination until the same quit flow has decided once.

[`app_menu.rs:125-134`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/app_menu.rs#L125-L134) · [`main.rs:434-462`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/main.rs#L434-L462) · [`window.rs:759-786`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/window.rs#L759-L786) · [`window.rs:1013-1085`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/window.rs#L1013-L1085)

<a id="e6"></a>

### E6 Slow storage can block startup before the fallback timer starts

**Medium · Conditional**

Queue restoration and settings migration can inspect stored paths synchronously. One unresponsive mount can delay the splash or main window before the reveal timer can help. A fast missing-directory error does not exercise this case.

**Proposed check and repair**

Load minimal appearance data first. Move path checks off startup and gate mutations while loading. Delay one stored path and verify visible startup, retained rows and eventual readiness.

[`main.rs:405-426`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/main.rs#L405-L426) · [`coordinator.rs:229-249`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/coordinator.rs#L229-L249) · [`queue.rs:313-338`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/queue.rs#L313-L338) · [`window.rs:157-168`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/window.rs#L157-L168) · [`window.rs:408-425`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/window.rs#L408-L425)

<a id="e7"></a>

### E7 A WebKit reload can leave a running job without Cancel

**Medium · Conditional**

A replacement renderer starts with no manual request ID. It filters progress and completion for the old session. No production command restores the active manual download. Recovery depends on WebKit reloading the renderer while Rust stays alive.

**Proposed check and repair**

Offer a revisioned snapshot of the active job. Reload during a slow download and at completion. Require one terminal result and a working Cancel while running.

[`window.rs:103-132`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/window.rs#L103-L132) · [`src/commands.ts:8-110`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src/commands.ts#L8-L110) · [`manual-download.ts:200-203`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src/engine/manual-download.ts#L200-L203) · [`manual-download.ts:240-254`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src/engine/manual-download.ts#L240-L254)

<a id="e8"></a>

### E8 DNS and local proxy workers recover poorly from transient errors

**Low · Conditional**

A resolver pool creation failure can cache an unavailable pool for the process lifetime. A transient accept error other than Interrupted ends that operation’s proxy and aborts all its streams. Both require uncommon resource or OS errors.

**Proposed check and repair**

Retry initialization with bounded backoff. Distinguish retryable accept errors from shutdown. Simulate a single failure and verify recovery, cancellation, and destination checks on every request.

[`network_security.rs:281-315`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/network_security.rs#L281-L315) · [`network_security.rs:365-382`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/network_security.rs#L365-L382) · [`network_security_async.rs:346-379`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/network_security_async.rs#L346-L379) · [`network_security_async.rs:442-452`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/network_security_async.rs#L442-L452)

<a id="e9"></a>

### E9 An old Activity path can prevent even idle shutdown

**Medium · Conditional**

Activity initialization validates historical destinations. A blocked metadata read on an old Unix mount can hold initialization. After close acknowledgement the renderer timeout is over. Shutdown then waits for Activity before checking whether any write is pending. Forced close can enter the same wait.

**Proposed check and repair**

Separate history decoding from destination probes. Track real pending writers independently. Delay a historical path after startup and verify idle close, relaunch integrity and bounded feedback for a real pending write.

[`activity.rs:231-269`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/activity.rs#L231-L269) · [`activity.rs:512-520`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/activity.rs#L512-L520) · [`window.rs:509-533`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/window.rs#L509-L533) · [`window.rs:681-697`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/window.rs#L681-L697) · [`window.rs:1049-1070`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/window.rs#L1049-L1070)

<a id="e10"></a>

### E10 A delayed Mac launch can lose or replay menu actions

**Low · Conditional**

The 15-second fallback shows the window and marks it ready. A later genuine ready signal returns early and can skip flushing pending Settings or Licenses actions. They may survive until the next window.

**Proposed check and repair**

Track visibility separately from listener readiness. Delay the handshake beyond the fallback, open both menu items, then reopen the window. Require each action once in the intended generation.

[`window.rs:411-439`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/window.rs#L411-L439) · [`window.rs:452-463`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/window.rs#L452-L463) · [`app_menu.rs:6-29`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/app_menu.rs#L6-L29)

[Back to the area list](#rosi-520-beta-1-findings)

<a id="area-h"></a>

## History, notifications and diagnostics

<a id="h1"></a>

### H1 Notification opt-out can fail when settings become unreadable

**Medium · Native**

The new native completion code reloads settings to decide whether to send a notice. Defaults enable notifications. Damage after a download starts can therefore expose its filename or failure text to the notification service. The last queue item has no subsequent admission check. OS presentation depends on permission.

A long manual transfer started with notifications off. After the settings file became malformed, the native E2E recorder captured a success notice including the output filename. OS display and the queue variant were not exercised.

**Proposed check and repair**

Preserve the last confirmed choice and suppress sends on uncertain reads. Disable notifications, damage settings during each type of completion and assert no sends. Keep valid mid-download toggles effective.

[`notifications.rs:12-55`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/notifications.rs#L12-L55) · [`settings/mod.rs:136-166`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/settings/mod.rs#L136-L166) · [`settings/mod.rs:254-256`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/settings/mod.rs#L254-L256) · [`downloader.rs:310-320`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/downloader.rs#L310-L320) · [`coordinator.rs:275-277`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/coordinator.rs#L275-L277)

Local evidence in `reproduction-3/observations.json#notifications-on-damaged-file`.

<a id="h2"></a>

### H2 Failure notifications can contain the source query

**Medium · Native**

The log and notification receive different versions of the failure. The notification uses the first nonempty line and limits length without removing source URLs. A short query can appear before the cutoff. Notification-center display and retention vary by OS.

With notifications enabled, the recorder contained the synthetic query marker from an unsupported local page. No real private query was used.

**Proposed check and repair**

Redact before clipping notification text. Check with a synthetic query marker. Preserve explicit source-copy and retry behavior.

[`downloader/exit.rs:495-550`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/downloader/exit.rs#L495-L550) · [`downloader.rs:315-320`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/downloader.rs#L315-L320) · [`notifications.rs:50-76`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/notifications.rs#L50-L76) · [`e2e/v5-fixes/downloader/log-redaction.spec.js:120-135`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/e2e/v5-fixes/downloader/log-redaction.spec.js#L120-L135)

Local evidence in `reproduction-3/observations.json#notification-url`.

<a id="h3"></a>

### H3 Truncating long helper output can defeat diagnostic redaction

**Medium · Conditional**

A clipped diagnostic can split a URL into two tokens before redaction. The retained suffix lacks the scheme that both redactors look for. An incomplete tail can therefore carry query text to the Console or log. This needs an unusually long line or truncated buffer.

**Proposed check and repair**

Drop incomplete tokens at both boundaries. Emit a long fixture line with a harmless trailing marker and confirm its absence in logs, Console and Copy Details.

[`downloader.rs:482-517`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/downloader.rs#L482-L517) · [`downloader.rs:580-620`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/downloader.rs#L580-L620) · [`validation.rs:211-219`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/validation.rs#L211-L219) · [`src/modules/format.ts:67-79`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src/modules/format.ts#L67-L79)

<a id="h4"></a>

### H4 History cleanup can discard records after a failed backup

**Medium · Conditional**

A valid list with a rejected record loads its usable subset even if the recovery copy fails. A later successful save can replace the original. When copies succeed, idle relaunches can instead create repeated copies because the file remains unchanged.

**Proposed check and repair**

Require a verified recovery copy before replacement. Reuse identical copies. Test failed copying, restored access, a new completion and two idle restarts. Compare history bytes and copy counts.

[`activity.rs:231-265`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/activity.rs#L231-L265) · [`activity.rs:416-430`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/activity.rs#L416-L430) · [`activity.rs:477-520`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/activity.rs#L477-L520) · [`fs_util.rs:306-329`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/fs_util.rs#L306-L329)

<a id="h5"></a>

### H5 Partial playlists can appear fully failed

**Medium · Native**

A missing entry produces no failed path. The Activity row requires both saved and failed paths to say partial, even if a sibling is on disk. Large histories can also report retained path samples as totals.

A two-entry fixture returned one media file and one missing item. The terminal status reported one entry failed. The projected row said failed, one saved and zero failed paths.

**Proposed check and repair**

Persist the outcome and counts separately from bounded path lists. Fail one real entry, save another, then relaunch and check labels, filters, reveal and totals. Include a compacted record.

[`downloader/exit.rs:425-458`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/downloader/exit.rs#L425-L458) · [`downloader/exit.rs:690-716`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/downloader/exit.rs#L690-L716) · [`activity/rows.rs:12-29`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/activity/rows.rs#L12-L29) · [`activity.rs:351-390`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/activity.rs#L351-L390) · [`src/modules/activity.ts:164-177`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src/modules/activity.ts#L164-L177)

Local evidence in `reproduction-3/observations.json#partial-playlist`.

<a id="h6"></a>

### H6 A transient statistics failure loses that session’s count

**Medium · Conditional**

Unreadable statistics look like zeros. During a completion, a read or write failure drops the increment and the next session starts again from disk. Shutdown settles Activity and queue only.

**Proposed check and repair**

Report unavailable totals. Keep a pending increment keyed by session and reconcile ambiguous commits once. Restore storage between two jobs and verify both count once across restart and reset.

[`stats.rs:48-57`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/stats.rs#L48-L57) · [`stats.rs:94-109`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/stats.rs#L94-L109) · [`stats.rs:136-151`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/stats.rs#L136-L151) · [`window.rs:1049-1084`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/window.rs#L1049-L1084)

<a id="h7"></a>

### H7 A temporary first-launch read error can strand a v4 queue

**Medium · Conditional**

If v4 settings import but the queue is unreadable with no backup, retry intent can be cleared. An idle close creates an empty v5 queue. Later import avoids overwriting it, even after access returns. The v4 file remains recoverable manually.

**Proposed check and repair**

Keep retry intent on source I/O errors. Avoid an idle empty replacement. Relaunch after repairing access and require a notice plus one recovered item. Preserve any deliberate v5 edits.

[`legacy.rs:100-139`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/legacy.rs#L100-L139) · [`legacy.rs:298-325`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/legacy.rs#L298-L325) · [`legacy.rs:338-381`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/legacy.rs#L338-L381) · [`queue.rs:445-480`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/queue.rs#L445-L480) · [`queue.rs:603-648`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/queue.rs#L603-L648)

[Back to the area list](#rosi-520-beta-1-findings)

<a id="area-w"></a>

## Controls, access and feedback

<a id="w1"></a>

### W1 A malformed legacy entry can disable the main controls at every launch

**Medium · Native**

Initial rendering consults local storage before loading native history. A parsed array containing null reaches row rendering before control binding. The outer startup error path still marks the renderer ready, so relaunching can repeat the failure.

On two consecutive reloads with a single null entry the ready flag was true and the Download binding was absent. Before injection and after removal the binding was present.

**Proposed check and repair**

Validate legacy rows independently and isolate optional history errors. Reload twice with a null row and a valid row, then verify Download, Settings and keyboard controls without clearing storage.

[`src/modules/activity.ts:38-45`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src/modules/activity.ts#L38-L45) · [`src/modules/activity.ts:143-160`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src/modules/activity.ts#L143-L160) · [`src/rosiEngine.ts:399-424`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src/rosiEngine.ts#L399-L424) · [`src/rosiEngine.ts:469-499`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src/rosiEngine.ts#L469-L499)

Local evidence in `reproduction-3/observations.json#legacy-history-startup`.

<a id="w2"></a>

### W2 The queue list can collapse at minimum window size

**Medium · Native**

The short dock must accommodate input, controls and status. With Custom visible and a populated multiline input, the scroll area for existing jobs can lose its height. Font metrics, window decoration and zoom matter.

At a 900 × 560 outer size, the content viewport was 900 × 528. The queue had one row and a 136 px dock. Filling the input reduced the list height from 10.14 CSS pixels to zero.

**Proposed check and repair**

Reserve space for one actionable row or make the whole dock scroll. Verify pending, running and paused states with focus and keyboard navigation at the supported minimum and at increased zoom.

[`src-tauri/tauri.conf.json:17-24`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/tauri.conf.json#L17-L24) · [`src/css/04-panels.css:96-148`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src/css/04-panels.css#L96-L148) · [`src/css/07-queue.css:15-49`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src/css/07-queue.css#L15-L49) · [`src/modules/dock.ts:61-74`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src/modules/dock.ts#L61-L74)

Local evidence in `reproduction-3/observations.json#minimum-window`, `reproduction-3/queue-minimum.png`.

<a id="w3"></a>

### W3 Keyboard users can miss the end of a long error dialog

**Medium · Trace**

Only the OK button receives focus. Tab is trapped and the overflowing message is a separate sibling with no tab stop. Existing layout coverage scrolls it programmatically. A screen reader may announce the message independently.

**Proposed check and repair**

Make an overflowing message keyboard reachable. Use Tab and Page Down at minimum size. Check the last line, restored opener and no extra stop for short messages.

[`src/index.html:1259-1272`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src/index.html#L1259-L1272) · [`src/css/05-overlays.css:82-107`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src/css/05-overlays.css#L82-L107) · [`overlays.ts:378-407`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src/engine/overlays.ts#L378-L407) · [`e2e/v5-fixes/ui-polish/contrast-layout.spec.js:910-930`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/e2e/v5-fixes/ui-polish/contrast-layout.spec.js#L910-L930)

<a id="w4"></a>

### W4 Videos differing only by query are hard to distinguish in the queue

**Medium · Native**

Pending titles use the host and clipped path. Action names use the host. Two watch URLs can look identical except for a pointer tooltip. Removal targets the right internal ID but gives keyboard users too little context to choose.

Two distinct local query URLs produced identical titles and identical accessible Remove labels. The row IDs differed.

**Proposed check and repair**

Add a safe media label and include position in action names. Reorder two same-path URLs by keyboard and verify the intended survivor. Keep arbitrary query data private.

[`src/modules/queue.ts:67-74`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src/modules/queue.ts#L67-L74) · [`src/modules/queue.ts:340-396`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src/modules/queue.ts#L340-L396) · [`queue-controller.ts:239-257`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src/engine/queue-controller.ts#L239-L257)

Local evidence in `reproduction-3/observations.json#queue-labels`.

<a id="w5"></a>

### W5 Progress can appear empty or move backwards

**Low · Trace**

Indeterminate events can leave a zero-width or stale fill. Compatible mode can select separate audio and video without budgeting both streams, reaching 100% before a later phase reports less.

**Proposed check and repair**

Use visible indeterminate styling and account for each real phase. Delay the second stream and conversion, then compare the sequence and accessible values.

[`progress.ts:117-176`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src/engine/progress.ts#L117-L176) · [`src/css/03-main.css:944-965`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src/css/03-main.css#L944-L965) · [`download_options.rs:34-51`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/download_options.rs#L34-L51) · [`progress.rs:391-398`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/progress.rs#L391-L398) · [`downloader/events.rs:155-195`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/downloader/events.rs#L155-L195)

<a id="w6"></a>

### W6 A failed diagnostics copy can leave an old success message

**Low · Trace**

A later failed clipboard write can leave the prior copy confirmation visible. The clipboard can still contain the earlier report.

**Proposed check and repair**

Clear prior feedback at the start of a copy. Succeed once, then reject both clipboard paths and check for a visible, announced failure.

[`queue-controller.ts:209-221`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src/engine/queue-controller.ts#L209-L221) · [`queue-controller.ts:333-351`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src/engine/queue-controller.ts#L333-L351) · [`src/modules/clipboard.ts:12-45`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src/modules/clipboard.ts#L12-L45)

<a id="w7"></a>

### W7 Setup can hide a Deno result between Next and Finish

**Low · Conditional**

An installer or detection result can arrive after leaving the Deno step. The wizard marks it reviewed although that step is hidden. Finish then suppresses the reminder.

**Proposed check and repair**

Mark a result reviewed only after presentation. Hold a missing or failed result until the next step and verify one visible retry with Back and Finish.

[`wizard.ts:343-365`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src/engine/wizard.ts#L343-L365) · [`wizard.ts:385-408`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src/engine/wizard.ts#L385-L408) · [`wizard.ts:539-548`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src/engine/wizard.ts#L539-L548) · [`src/rosiEngine.ts:449-455`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src/rosiEngine.ts#L449-L455)

<a id="w8"></a>

### W8 A GPU label can appear for audio-only input

**Low · Trace**

A custom audio ID can be the only stream. Conversion infers hardware use from the planned encoder argument even if no video stream maps to it. Actual hardware use is unverified.

**Proposed check and repair**

Gate the label and probe on mapped video. Compare an audio-only ID, attached art and a real video stream on a GPU-capable host.

[`submit.rs:221-228`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/submit.rs#L221-L228) · [`command_builders.rs:323-348`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/command_builders.rs#L323-L348) · [`command_builders.rs:545-549`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/command_builders.rs#L545-L549) · [`downloader/conversion.rs:487-516`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/downloader/conversion.rs#L487-L516)

[Back to the area list](#rosi-520-beta-1-findings)

<a id="area-t"></a>

## Runtime dependencies and operating systems

<a id="t1"></a>

### T1 A second Linux session can recover a live download

**Medium · Conditional**

The single-instance plugin uses one session bus. Two separate buses can share the same profile. The second process checks its own active slot only. It can clean registered intermediates, move media and overwrite queue changes while the first process still owns them. The age rule for unregistered folders does not protect registered stages.

**Proposed check and repair**

Lock the resolved profile before migration and hold through flush. Test two isolated buses sharing one disposable profile. Verify unchanged live files, one queue writer, same-bus focus and recovery after forced exit.

[`main.rs:315-331`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/main.rs#L315-L331) · [`main.rs:379-411`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/main.rs#L379-L411) · [`downloader/session_owner.rs:180-183`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/downloader/session_owner.rs#L180-L183) · [`staging.rs:227-281`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/staging.rs#L227-L281) · [`staging.rs:531-565`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/staging.rs#L531-L565) · [`src-tauri/Cargo.lock:4664-4667`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/Cargo.lock#L4664-L4667)

<a id="t2"></a>

### T2 The AppImage encoder set differs from ROSI’s Linux choices

**Medium · Artifact**

ROSI probes NVENC, AMF and QSV. The released x64 FFmpeg includes VAAPI and NVENC H.264 and HEVC names and build flags. Neither AMF nor QSV encoder names appeared. ROSI does not select VAAPI. This is binary and source evidence only. The software fallback remains available.

The AppImage FFmpeg contained both NVENC and VAAPI encoder names. Neither requested AMD nor Intel encoder name appeared. This inspection did not exercise a GPU.

**Proposed check and repair**

Align exposed choices with working encoders in the package. Test real short conversions on AMD, Intel and NVIDIA hosts, including fallback. Record selected and actual codecs and playback.

[`gpu.rs:81-96`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/gpu.rs#L81-L96) · [`gpu.rs:142-165`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/gpu.rs#L142-L165) · [`resources/ffmpeg/SOURCE_OFFER.txt:64-99`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/resources/ffmpeg/SOURCE_OFFER.txt#L64-L99) · [`downloader/conversion.rs:487-505`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/downloader/conversion.rs#L487-L505)

Local evidence in `release/linux-encoder-text.txt`.

<a id="t3"></a>

### T3 Flatpak can accept an imported destination outside its grants

**Medium · Conditional**

Import an ungranted home subfolder with Ask Every Time off. The validator accepts a home path even when the manifest exposes only selected XDG folders. A job could fail during creation or write to a sandbox-only path. Host persistence requires an installed Flatpak check.

**Proposed check and repair**

Require a durable grant or reprompt through the portal before writing. Verify the host hash after all sandbox processes exit. Exercise granted and revoked paths on manual, queue and replay.

[`run.rosie.rosi.yml:19-22`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/run.rosie.rosi.yml#L19-L22) · [`validation.rs:604-639`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/validation.rs#L604-L639) · [`settings/migrate.rs:103-113`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/settings/migrate.rs#L103-L113) · [`submit.rs:327-338`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/submit.rs#L327-L338) · [`downloader/prepare.rs:51-83`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/downloader/prepare.rs#L51-L83)

<a id="t4"></a>

### T4 A Windows export can create an unintended Unix directory

**Low · Conditional**

A drive-letter path passes the initial absolute check. On Unix it can then be joined to the current directory. If that directory is allowed, the resulting local path can be accepted and created.

**Proposed check and repair**

Reject foreign absolute paths at import and prompt for a destination. Compare two allowed working directories with the same Windows export. Verify no implicit folder is created.

[`validation.rs:267-288`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/validation.rs#L267-L288) · [`validation.rs:656-671`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/validation.rs#L656-L671) · [`settings/migrate.rs:103-113`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/settings/migrate.rs#L103-L113)

<a id="t5"></a>

### T5 Deno installation can announce success after verification fails

**Low · Trace**

A package manager exits successfully, but the follow-up probe cannot find a supported Deno. The return path ignores the probe result. The wizard can report success while the negative lookup remains cached. yt-dlp may still find its own default.

**Proposed check and repair**

Separate package manager completion from runtime readiness. Test success with missing, slow and unsupported runtimes, followed by a successful recheck.

[`deno.rs:85-105`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/deno.rs#L85-L105) · [`deno.rs:396-405`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/deno.rs#L396-L405) · [`wizard.ts:344-366`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src/engine/wizard.ts#L344-L366) · [`deno.ts:145-161`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src/engine/deno.ts#L145-L161)

<a id="t6"></a>

### T6 A hidden imported GPU choice can disable Mac acceleration

**Low · Trace**

An imported Windows vendor choice remains valid but invisible on macOS. Only Auto selects VideoToolbox. A conversion requiring encoding can try an unavailable vendor and fall back to CPU on every job.

**Proposed check and repair**

Resolve acceleration against current platform capabilities while preserving portability. Import an explicit Windows vendor on a Mac and verify the real encoder and fallback.

[`src/rosiEngine.ts:196-206`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src/rosiEngine.ts#L196-L206) · [`settings/transfer.rs:116-126`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/settings/transfer.rs#L116-L126) · [`gpu.rs:142-151`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/gpu.rs#L142-L151) · [`downloader/conversion.rs:564-573`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/downloader/conversion.rs#L564-L573)

<a id="t7"></a>

### T7 Missing app information can offer automatic Deno installation on Linux

**Low · Conditional**

When platform lookup fails, the 5.2 nullable platform can expose an installer that the Linux backend refuses. Normal app-info resolution avoids it.

**Proposed check and repair**

Show automation only for a supported capability. Fail app-info alone on Linux and verify manual guidance, then retry startup with correct information.

[`core.ts:20-33`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src/engine/core.ts#L20-L33) · [`deno.ts:96-104`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src/engine/deno.ts#L96-L104) · [`wizard.ts:373-390`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src/engine/wizard.ts#L373-L390) · [`deno.rs:329-336`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/deno.rs#L329-L336)

[Back to the area list](#rosi-520-beta-1-findings)

<a id="area-u"></a>

## Updater and installation

<a id="u1"></a>

### U1 Windows installation can lose work accepted after the final save

**Medium · Conditional**

On non-Store Windows builds, the modal can close after 200 ms while a slow installer is still being written. The last ROSI shutdown hook runs before extraction and ShellExecuteW. Native queue admission stays open. Success exits directly, potentially before the 300 ms queue writer saves an accepted change. Current coverage holds before this hook.

**Proposed check and repair**

Close admission at the native owners before draining outstanding work. Restore it if launch fails. On Windows hold after the last hook, try edits and starts, then compare the relaunched state or visible refusals.

[`updater-ui.ts:385-400`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src/engine/updater-ui.ts#L385-L400) · [`coordinator.rs:377-417`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/coordinator.rs#L377-L417) · [`queue.rs:563-598`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/queue.rs#L563-L598) · [`main.rs:332-343`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/main.rs#L332-L343) · [`vendor/updater.rs:1074-1078`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/vendor/tauri-plugin-updater/src/updater.rs#L1074-L1078) · [`vendor/updater.rs:1161-1202`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/vendor/tauri-plugin-updater/src/updater.rs#L1161-L1202)

<a id="u2"></a>

### U2 A successful Settings Retry can leave update checks blocked

**Medium · Trace**

A channel change writes twice. If both writes fail, Retry can commit the general settings patch while the updater retains its unsaved flag. Even a failed second write alone can leave no visible Retry. Selecting a channel again or relaunching can recover.

**Proposed check and repair**

Notify the updater from the committed settings revision, including retries and imports. Fail both writes, restore access, click Retry and verify the selected local feed is checked. Include the second-write-only fault.

[`bind/settings-controls.ts:476-496`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src/engine/bind/settings-controls.ts#L476-L496) · [`settings-store.ts:403-414`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src/engine/settings-store.ts#L403-L414) · [`updater.rs:394-399`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/updater.rs#L394-L399) · [`updater.rs:921-925`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/updater.rs#L921-L925) · [`updater.rs:1594-1619`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/updater.rs#L1594-L1619)

<a id="u3"></a>

### U3 Linux cleanup can delete the only usable AppImage backup

**Medium · Conditional**

An aborted update can leave a new empty directory or a partial previous image. Cleanup selects by directory time among expected names and can discard an older working copy. The live image can remain intact.

**Proposed check and repair**

Record completed capture and retain a known usable copy for the installation. Test older good plus newer empty, next-only and short-copy directories. Hash the survivor.

[`vendor/appimage_install.rs:623-677`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/vendor/tauri-plugin-updater/src/appimage_install.rs#L623-L677) · [`staging.rs:1512-1547`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/staging.rs#L1512-L1547) · [`staging.rs:1638-1688`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/staging.rs#L1638-L1688)

<a id="u4"></a>

### U4 Reopening the Mac window can hide an active update’s Cancel button

**Medium · Trace**

A held update can continue while the Mac process has no window. Reopening starts a fresh renderer with a hidden banner. Progress alone does not restore its controls. A completion sent during the gap has no replay.

**Proposed check and repair**

Restore revisioned transfer state after listener registration or explicitly stop the transfer on close. Hold a local package across reopen and test Cancel, disconnect and completion during the gap.

[`window.rs:734-752`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/window.rs#L734-L752) · [`updater.rs:499-509`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/updater.rs#L499-L509) · [`updater-ui.ts:181-193`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src/engine/updater-ui.ts#L181-L193) · [`updater-ui.ts:581-605`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src/engine/updater-ui.ts#L581-L605)

<a id="u5"></a>

### U5 Explicit feed targets request redundant architecture names

**Low · Trace**

The explicit target already contains architecture. The first production template appends it again. The generator emits only the valid fallback name for that target. A normal no-update retry can double this overhead. The one-endpoint E2E override masks the ordering.

**Proposed check and repair**

Use the target-only template for explicit keys. Record ordered requests under production templates, including no-update and compact fallback. Preserve generic stable routing.

[`platform.rs:66-95`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/platform.rs#L66-L95) · [`src-tauri/tauri.conf.json:113-116`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/tauri.conf.json#L113-L116) · [`vendor/updater.rs:689-718`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/vendor/tauri-plugin-updater/src/updater.rs#L689-L718) · [`gpg-sign.js:573-607`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/scripts/gpg-sign.js#L573-L607) · [`updater.rs:1149-1172`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/updater.rs#L1149-L1172)

<a id="u6"></a>

### U6 Some Mac installations still have a gap during replacement

**Medium · Conditional**

The normal supported exchange is atomic. The privileged script and unsupported-exchange fallback move the old Contents away before installing the new copy. Interruption can require manual recovery. This risk is documented. A failed rollback after an otherwise successful swap also merits testing.

**Proposed check and repair**

Test interruption on disposable admin-owned and unsupported-exchange installs. Prefer same-volume exchange and keep recoverable staging on uncertain rollback. Verify a working launch and stable Dock identity.

[`vendor/install_safety.rs:21-25`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/vendor/tauri-plugin-updater/src/install_safety.rs#L21-L25) · [`vendor/install_safety.rs:684-709`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/vendor/tauri-plugin-updater/src/install_safety.rs#L684-L709) · [`vendor/updater.rs:1974-1993`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/vendor/tauri-plugin-updater/src/updater.rs#L1974-L1993) · [`docs/RELEASE-STABLE.md:354-383`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/docs/RELEASE-STABLE.md#L354-L383)

[Back to the area list](#rosi-520-beta-1-findings)

<a id="area-p"></a>

## Long-running sessions and scale

<a id="p1"></a>

### P1 A single queue edit can rebuild every visible row

**Medium · Native**

Claim and finish send full snapshots including requests. The renderer replaces the list and searches pending rows for each pending action. At 500 items, 1,001 delivered updates would construct 500,500 rows in a complete run. This estimate excludes edits. Progress ticks already patch individual rows.

Each move replaced every row. At 10, 100 and 500 rows the median time from request to matching DOM mutation was 2, 9 and 28 ms respectively. Three measurements per size. These timings exclude the full paint and a complete queue drain.

**Proposed check and repair**

Use keyed updates and indexed pending positions. Keep revision checks and full resynchronization. Measure transferred bytes, Cancel latency and peak memory over a complete 500-item queue.

[`coordinator.rs:362-367`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/coordinator.rs#L362-L367) · [`coordinator.rs:782-819`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/coordinator.rs#L782-L819) · [`queue.rs:267-275`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/queue.rs#L267-L275) · [`src/modules/queue.ts:320-360`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src/modules/queue.ts#L320-L360) · [`src/modules/queue.ts:472-475`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src/modules/queue.ts#L472-L475)

Local evidence in `reproduction-3/observations.json#queue-reorder`.

<a id="p2"></a>

### P2 Preview cache checks can repeat path work on each keystroke

**Medium · Trace**

In 5.2 each distinct valid URL prefix can request the native cache immediately. The 450 ms delay limits extractor starts only. The read crosses the settings barrier and can revalidate mounted paths under the settings lock. No user-visible stall was timed.

**Proposed check and repair**

Coalesce obsolete cache checks. Keep privacy validation before display and network use. Count cache calls, settings reads and time to Cancel during typing with a delayed mount.

[`preview-controller.ts:106-145`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src/engine/preview-controller.ts#L106-L145) · [`media_info.rs:965-1007`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/media_info.rs#L965-L1007) · [`settings/mod.rs:731-779`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/settings/mod.rs#L731-L779) · [`settings/migrate.rs:103-112`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/settings/migrate.rs#L103-L112)

<a id="p3"></a>

### P3 Caption lookup can revisit the whole stage for every output

**Medium · Trace**

With subtitles requested, the candidate scan joins paths across the ownership map for each media item. Media entries stay in that map. For 10,000 media files and no caption matches this implies at least 100 million visits. Direct publication can finish this work before sampling Cancel again.

**Proposed check and repair**

Index candidates by parent and stem without weakening identity checks. Measure counts, output hashes and Cancel time at 100, 1,000 and 10,000 entries.

[`downloader/publication.rs:96-118`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/downloader/publication.rs#L96-L118) · [`downloader/publication.rs:205-210`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/downloader/publication.rs#L205-L210) · [`downloader/exit.rs:211-229`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/downloader/exit.rs#L211-L229) · [`downloader/exit.rs:641-648`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/downloader/exit.rs#L641-L648)

<a id="p4"></a>

### P4 A failed event can put synchronous logging on the state owner

**Low · Conditional**

An emit failure can call the logging lock and disk writer directly from the coordinator or session owner. These threads serialize cancellation and state changes. Impact requires a failed emit and slow logging.

**Proposed check and repair**

Use the deferred warning path. Induce one failed emit with slow logging and time cancellation and coordinator replies.

[`app_state.rs:101-105`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/app_state.rs#L101-L105) · [`logging.rs:170-184`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/logging.rs#L170-L184) · [`coordinator.rs:362-365`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/coordinator.rs#L362-L365) · [`downloader/events.rs:40-45`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/downloader/events.rs#L40-L45)

<a id="p5"></a>

### P5 Repeated conversion failures can retain large diagnostic batches

**Medium · Conditional**

Each child has a limit. The batch and session both retain failure text. Terminal processing joins and copies it again. At 1,000 failures with eight 8 KiB lines each, two collections could each hold about 62.5 MiB before completion. Actual resident memory was not measured.

**Proposed check and repair**

Bound diagnostics across the batch while preserving counts and recovery paths. Exercise repeated noisy failures. Record peak RSS, event bytes, Cancel latency and retained file hashes.

[`downloader/conversion.rs:799-805`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/downloader/conversion.rs#L799-L805) · [`downloader/conversion.rs:614-655`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/downloader/conversion.rs#L614-L655) · [`downloader.rs:250-275`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/downloader.rs#L250-L275) · [`downloader.rs:463-478`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/downloader.rs#L463-L478)

<a id="p6"></a>

### P6 Keeping originals multiplies path work and can undercount saved files

**Low · Trace**

Different-extension conversion can store two paths per item. For 20,000 unique paths, linear deduplication implies 199,990,000 prior-path comparisons. Activity can retain only the first 10,000 plus a separate final path, showing 10,001 even when 20,000 were saved. Output files remain intact.

**Proposed check and repair**

Index membership separately from output order. Persist unique counts before trimming. At 5,000 and 5,001 two-output items compare destination counts, Activity before and after relaunch, and completion latency.

[`downloader/publication.rs:361-365`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/downloader/publication.rs#L361-L365) · [`downloader/conversion.rs:988-999`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/downloader/conversion.rs#L988-L999) · [`activity.rs:95-112`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/activity.rs#L95-L112) · [`activity/rows.rs:15-23`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/activity/rows.rs#L15-L23)

<a id="p7"></a>

### P7 A continuously replenished queue can retain more than 500 results

**Low · Trace**

The new per-run outcome map keeps removed finished IDs until the queue drains or stops. Users can clear and add items while a job is active. The visible queue limit therefore leaves the lifetime of this small per-item state unbounded for a continuously fed run.

**Proposed check and repair**

Fold retired outcomes into totals while preserving retry semantics. Refill repeatedly without draining. Compare map size, terminal notification counts and retry corrections across a long run.

[`queue-controller.ts:88-106`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src/engine/queue-controller.ts#L88-L106) · [`coordinator.rs:440-475`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/coordinator.rs#L440-L475) · [`coordinator.rs:565-577`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/coordinator.rs#L565-L577) · [`queue.rs:54-85`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/queue.rs#L54-L85) · [`queue.rs:814-839`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/queue.rs#L814-L839)

[Back to the area list](#rosi-520-beta-1-findings)

<a id="area-b"></a>

## Build tools, packaging and maintenance

<a id="b1"></a>

### B1 Failed Mac notarization can put a signing credential in logs

**High · Conditional**

The Apple ID mode passes an app-specific password as a command argument. Both wrappers print the thrown error message, which can include the full command on nonzero exit. The API-key path avoids this specific failure. No credentials or private build logs were examined. There is no evidence of a past disclosure.

**Proposed check and repair**

Use a keychain profile or supported credential reference. Emit only sanitized stage and status. Fail a mock submission with an inert marker and check terminal, saved output and nested errors. Restrict access to any affected old logs and rotate if exposure is confirmed.

[`macos-entitlements-finalize.js:21-43`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/scripts/macos-entitlements-finalize.js#L21-L43) · [`macos-entitlements-finalize.js:126-129`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/scripts/macos-entitlements-finalize.js#L126-L129) · [`macos-entitlements-finalize.js:345-350`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/scripts/macos-entitlements-finalize.js#L345-L350) · [`convert-dmg-ulmo.mjs:151-157`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/scripts/convert-dmg-ulmo.mjs#L151-L157) · [`convert-dmg-ulmo.mjs:329-331`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/scripts/convert-dmg-ulmo.mjs#L329-L331) · [`convert-dmg-ulmo.mjs:445-446`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/scripts/convert-dmg-ulmo.mjs#L445-L446) · [`Node 26.13.0`](https://github.com/nodejs/node/blob/v26.13.0/lib/child_process.js)

<a id="b2"></a>

### B2 Failed FFmpeg backup creation can delete the live directory

**Medium · Conditional**

The upgrade helper catches failures of either rename in one handler. If the first fails, the old tree is still live, yet rollback attempts recursive removal without a backup to restore. A lock need only allow partial deletion. The existing scenario fails the second rename.

**Proposed check and repair**

Track each completed move and remove only this run’s verified candidate. Fail the first rename in a disposable copy. Compare every original hash including ignored binaries and modified notices. Keep the second-rename control.

[`update-ffmpeg.cjs:259-278`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/scripts/update-ffmpeg.cjs#L259-L278) · [`update-ffmpeg.cjs:383-395`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/scripts/update-ffmpeg.cjs#L383-L395) · [`ffmpeg-fetch.test.mjs:801-828`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/scripts/ffmpeg-fetch.test.mjs#L801-L828)

<a id="b3"></a>

### B3 Checksum recovery instructions can turn an unwanted tool into a pin

**Medium · Trace**

On mismatch the guidance proposes regenerating from local files. Generation can warn, hash a stale ffprobe and use only FFmpeg for the version check. Committing that pin would propagate the mistake. The separate upgrade path checks attestations. No Beta 1 mismatch was identified here.

**Proposed check and repair**

Direct repair to the committed manifest and verified fetch. Limit authoritative pin changes to verified upgrades. Test a mixed pair with the expected FFmpeg version and require unchanged pins.

[`check-ffmpeg.cjs:318-359`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/scripts/check-ffmpeg.cjs#L318-L359) · [`check-ffmpeg.cjs:441-445`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/scripts/check-ffmpeg.cjs#L441-L445) · [`check-ffmpeg.cjs:472-511`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/scripts/check-ffmpeg.cjs#L472-L511) · [`update-ffmpeg.cjs:333-383`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/scripts/update-ffmpeg.cjs#L333-L383)

<a id="b4"></a>

### B4 Dependency rollback can overwrite concurrent lockfile edits

**Medium · Conditional**

The update wrappers lock their own runs. Another tool can edit the live Cargo or npm lockfile meanwhile. Early failure or detected drift can restore the initial snapshot over those new bytes. Later audit checks cover only some exits.

**Proposed check and repair**

Resolve in isolation and compare the destination before promotion and rollback. Change a sentinel line outside each helper while it waits, then fail the update. Require a conflict and preserved edits.

[`cargo-safe-update.mjs:904-927`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/scripts/cargo-safe-update.mjs#L904-L927) · [`cargo-safe-update.mjs:948-950`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/scripts/cargo-safe-update.mjs#L948-L950) · [`npm-safe-update.mjs:312-339`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/scripts/npm-safe-update.mjs#L312-L339)

<a id="b5"></a>

### B5 A split Store build can package an older executable as stable

**Medium · Conditional**

The identity record verifies target, channel, path and executable digest. It omits source revision and full version. Rebuilding only one architecture can leave an older, correctly recorded binary paired with the new version. Local prerelease and stable outputs can share a path and Store version.

**Proposed check and repair**

Bind both architectures to the full SemVer and one source tree. Separate local outputs. Retain a beta executable, rebuild one target, then require a refusal before packaging. Inspect both binaries in the final bundle.

[`store-build-identity.js:109-124`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/scripts/store-build-identity.js#L109-L124) · [`store-build-identity.js:140-169`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/scripts/store-build-identity.js#L140-L169) · [`msstore-pack.js:497-556`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/scripts/msstore-pack.js#L497-L556)

<a id="b6"></a>

### B6 Store signing checks cover different helper copies from packaging

**Medium · Trace**

Windows signs and verifies helpers in the Cargo output directory. The Store packer selects the upstream helper files. Verifying the first set does not prove the shipped set has those signatures. Store package signing remains separate.

**Proposed check and repair**

Choose the intended helper policy explicitly. Verify hashes and applicable signatures on the actual files extracted from both final packages. Remove redundant signing if upstream bytes are intended.

[`tauri-windows-build.js:123-159`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/scripts/tauri-windows-build.js#L123-L159) · [`msstore-pack.js:543-565`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/scripts/msstore-pack.js#L543-L565)

<a id="b7"></a>

### B7 Windows signature verification can include unrelated executables

**Low · Trace**

Signing limits itself to expected runtime names while verification can include other executables left in a warm output directory. An unrelated file can fail a valid build.

**Proposed check and repair**

Drive both operations from one expected file list. Check with an unrelated executable and with one required installer missing.

[`tauri-windows-build.js:123-159`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/scripts/tauri-windows-build.js#L123-L159) · [`verify-windows-authenticode.ps1:17-46`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/scripts/verify-windows-authenticode.ps1#L17-L46)

<a id="b8"></a>

### B8 The license viewer gives conflicting information for bundled yt-dlp

**Low · Trace**

The viewer identifies the binary with only the source project’s Unlicense. The shipped ROSI notice describes the redistributed binary as a whole differently. This is a documentation consistency finding. No legal conclusion is drawn.

**Proposed check and repair**

Generate source and binary labels from the same notice data. Inspect the packaged viewer and compare it to the shipped notice after each tool refresh.

[`public/licenses-iframe.html:537-552`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/public/licenses-iframe.html#L537-L552) · [`assets/YT-DLP-NOTICES.txt:7-19`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/assets/YT-DLP-NOTICES.txt#L7-L19) · [`THIRD-PARTY-NOTICES.md:1-10`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/THIRD-PARTY-NOTICES.md#L1-L10)

[Back to the area list](#rosi-520-beta-1-findings)

<a id="area-r"></a>

## Release and promotion

<a id="r1"></a>

### R1 The documented second promotion PR fails against Beta 1

**High · Rehearsal**

The metadata validator requires exactly one literal Beta callout in its base. The tagged changelog has zero. A candidate generated by sync-version with seven permitted metadata changes was refused. The same head passed against a control base differing only by that callout. This blocks the two-PR route if the first merge keeps this base.

The tagged base failed. The same candidate tree passed with a control base that added the one required notice.

**Proposed check and repair**

Share the beta changelog rule with the promotion validator and fix the base before merging to main. Exercise actual beta validation, generated stable metadata and unchanged history in sequence.

[`CHANGELOG.md:12-28`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/CHANGELOG.md#L12-L28) · [`check-stable-metadata-pr.mjs:259-275`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/scripts/check-stable-metadata-pr.mjs#L259-L275) · [`validate-changelog-version.js:28-64`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/scripts/validate-changelog-version.js#L28-L64) · [`docs/RELEASE-STABLE.md:174-200`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/docs/RELEASE-STABLE.md#L174-L200) · [`.github/workflows/ci.yml:60-69`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/.github/workflows/ci.yml#L60-L69)

Local evidence in `release/promotion.log`, `release/promotion-rehearsal.sh`.

<a id="r2"></a>

### R2 The stable release lists stale checksums for all 12 beta feeds

**Medium · Published**

The beta publisher updates the moving JSON files on the latest stable release. Its signed checksum files still describe the earlier versions. On v5.1.0, 12 of 66 references disagreed. Each differing JSON matched Beta 1 byte for byte. Signature checks on all 38 downloaded small-file pairs passed. This explains the inconsistency without evidence of a modified installer.

The 12 differing manifests all reported version 5.2.0-beta.1 and matched the beta release. Stable installers were not implicated by these differences.

**Proposed check and repair**

Keep mutable feeds separate from immutable signed release records, or publish a coherent signed set for each update and rollback. Rehearse stable, beta, second beta, failed sync and restore. Verify every advertised reference and both channels after each step.

[`gpg-sign.js:709-715`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/scripts/gpg-sign.js#L709-L715) · [`gpg-sign.js:908-924`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/scripts/gpg-sign.js#L908-L924) · [`gpg-sign.js:1515-1517`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/scripts/gpg-sign.js#L1515-L1517) · [`gpg-sign.js:1546-1552`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/scripts/gpg-sign.js#L1546-L1552) · [`gpg-sign.js:1925-1929`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/scripts/gpg-sign.js#L1925-L1929)

Local evidence in `release/stable/report.json`, `release/stable/comparison-with-beta1.json`.

<a id="r3"></a>

### R3 The installed beta has no documented route to a stable draft

**Medium · Trace**

The runbook requires a prepublication in-app upgrade from the published beta. Production reads the public latest feed. A draft stable release does not sync that feed. E2E overrides endpoints and substitutes the installation probe. The required installed proof lacks a documented path.

**Proposed check and repair**

Define a prepublication installed test on each platform using the exact signed payload and real installer in an isolated environment. Separately record a public feed upgrade when available. Label the starting binary and feed in each record.

[`docs/RELEASE-STABLE.md:288-315`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/docs/RELEASE-STABLE.md#L288-L315) · [`src-tauri/tauri.conf.json:111-118`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/tauri.conf.json#L111-L118) · [`updater.rs:1108-1139`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/updater.rs#L1108-L1139) · [`updater.rs:1494-1515`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/updater.rs#L1494-L1515) · [`gpg-sign.js:1924-1930`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/scripts/gpg-sign.js#L1924-L1930)

<a id="r4"></a>

### R4 An old recovery run can move the live beta feed backwards

**Medium · Conditional**

A stale release VM can re-sync an already published earlier beta. Checks bind its files to the old checkout. The writer lock serializes replacement but does not establish that targets advance. Newer beta clients may miss updates. The version comparator still prevents automatic downgrades.

**Proposed check and repair**

Under the lock compare per-target versions and the stable floor before updating. Require explicit recovery intent for rollback. Rehearse a delayed older beta after a newer beta and after stable.

[`build-setup.md:265-280`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/build-setup.md#L265-L280) · [`gpg-sign.js:1511-1553`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/scripts/gpg-sign.js#L1511-L1553) · [`gpg-sign.js:1697-1789`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/scripts/gpg-sign.js#L1697-L1789) · [`gpg-sign.js:1937-1975`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/scripts/gpg-sign.js#L1937-L1975)

<a id="r5"></a>

### R5 Resumed builds can use a different installed npm toolchain

**Medium · Conditional**

A partial release proof can stay valid after an installed ignored build tool changes without a lockfile edit. The clean bootstrap and full proof carry stronger checks. A resumed build can still use a different local CLI.

**Proposed check and repair**

Revalidate installed versions against the locked dependency tree at preparation and resume. Change one direct and one transitive installed version in disposable fixtures and require refusal before draft mutation.

[`release-session.js:236-258`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/scripts/release-session.js#L236-L258) · [`release-session.js:436-450`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/scripts/release-session.js#L436-L450) · [`release-session.js:527-592`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/scripts/release-session.js#L527-L592) · [`npm-install-identity.js:185-287`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/scripts/npm-install-identity.js#L185-L287) · [`build-setup.md:232-237`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/build-setup.md#L232-L237)

<a id="r6"></a>

### R6 The live verifier checks only the last signature for a shared file

**Medium · Trace**

Multiple manifest entries can name the same URL. The live validator rejects conflicting URLs but can replace a signature with the last value. A prior alias could fail on a client even after verification. All 38 current aliases matched their six published signature files in a separate comparison.

A separate comparison confirmed 38 of 38 entries agreed with the corresponding published signature text at capture.

**Proposed check and repair**

Enforce the same agreement check as draft validation. Compare the result in both orders for a local same-version mixed publish and a consistent control.

[`validate-updater-live.js:248-253`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/scripts/validate-updater-live.js#L248-L253) · [`validate-updater-live.js:295-323`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/scripts/validate-updater-live.js#L295-L323) · [`verify-release-draft.js:1019-1035`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/scripts/verify-release-draft.js#L1019-L1035)

Local evidence in `release/cross-check.json`.

<a id="r7"></a>

### R7 A legacy feed refresh can leave a public endpoint missing

**Medium · Conditional**

The v4 bridge refresh deletes a changed YAML file before upload. Interruption can leave no endpoint for that platform, while others already changed. Ordinary draft checks verify initial presence.

**Proposed check and repair**

Stage and verify replacements first. Keep a recoverable previous set and restore on interrupted refresh. Rehearse each platform against a disposable release service.

[`build-setup.md:295-299`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/build-setup.md#L295-L299) · [`legacy-v4-feed.js:316-352`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/scripts/legacy-v4-feed.js#L316-L352) · [`legacy-v4-feed.js:419-424`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/scripts/legacy-v4-feed.js#L419-L424)

[Back to the area list](#rosi-520-beta-1-findings)

<a id="area-v"></a>

## Verification and reproducibility

<a id="v1"></a>

### V1 Launching an E2E build manually can touch the normal profile

**Low · Conditional**

The harness supplies a separate data folder. Starting the E2E executable directly without a nonempty override falls back to native folders with the single-instance check disabled.

**Proposed check and repair**

Require an isolated folder or create a temporary one in E2E mode. Run in a disposable OS account with a sentinel profile and verify its bytes remain unchanged.

[`app_state.rs:19-40`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/app_state.rs#L19-L40) · [`main.rs:45-47`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/main.rs#L45-L47) · [`main.rs:315-331`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/main.rs#L315-L331) · [`e2e/helpers/profile.js:127-157`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/e2e/helpers/profile.js#L127-L157)

<a id="v2"></a>

### V2 A quality proof can name a checkout that missed early checks

**Medium · Conditional**

The aggregate runner captures time first and creates its source identity at proof time. A clean same-version checkout change between early checks and the later proof can credit those checks to a different tree. The E2E run has a separate source check. This checkout stayed fixed.

**Proposed check and repair**

Bind all stages to the initial source, toolchain and installed dependency identity. Change one tracked file via a clean checkout transition during an isolated run. Require proof rejection for both full and partial scopes.

[`test-all.js:461-464`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/scripts/test-all.js#L461-L464) · [`test-all.js:484-510`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/scripts/test-all.js#L484-L510) · [`test-all.js:602-617`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/scripts/test-all.js#L602-L617) · [`release-session.js:411-450`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/scripts/release-session.js#L411-L450)

<a id="v3"></a>

### V3 Repeated full runs can overwrite earlier evidence

**Medium · Trace**

The full suite reuses canonical screenshot and report destinations. Stability retains per-run summaries but later iterations can replace referenced files. Comparing HEAD alone cannot prove equivalent dirty trees. Core has stronger isolation.

**Proposed check and repair**

Give each full iteration its own artifact tree and compare complete source and binary identities. Rehash run one after run three. Change one input between runs and require a stability failure.

[`test-e2e.js:396-407`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/scripts/test-e2e.js#L396-L407) · [`e2e/stability.js:139-225`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/scripts/e2e/stability.js#L139-L225) · [`e2e/runners/probes.js:89-96`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/scripts/e2e/runners/probes.js#L89-L96) · [`release-session.js:351-402`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/scripts/release-session.js#L351-L402)

<a id="v4"></a>

### V4 Development FFmpeg stubs can fail two native suites

**Medium · Native**

A clean development build can place an exit-127 stub beside the E2E binary. The fallback test intentionally invalidates the custom path. The retained-stream case creates its own profile without the custom path. Both can pick the stub ahead of a working tool. Hosted Linux and macOS native jobs use a comparable setup when raw tools are absent.

Both suites failed in the full run. With the signed arm64 pair placed beside an identical E2E executable in a second clean checkout, all three fallback checks and all three retained-stream checks passed. The separate runs do not change the original gate result.

**Proposed check and repair**

Supply a working test bundle for the fallback cases and verify actual selected bytes. Require clean and warm runs with the same outcomes. Retain an explicit missing-tool negative control.

[`e2e/build.js:61-75`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/scripts/e2e/build.js#L61-L75) · [`prepare-sidecars.js:264-290`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/scripts/prepare-sidecars.js#L264-L290) · [`sidecars.rs:195-223`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/sidecars.rs#L195-L223) · [`e2e/v5-fixes/media-dispatch/ffmpeg-path-fallback.spec.js:101-127`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/e2e/v5-fixes/media-dispatch/ffmpeg-path-fallback.spec.js#L101-L127) · [`.github/workflows/ci.yml:221-253`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/.github/workflows/ci.yml#L221-L253) · [`e2e/v5-fixes/downloader/run.mjs:804-813`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/e2e/v5-fixes/downloader/run.mjs#L804-L813) · [`e2e/v5-fixes/downloader/retained-format-stream.spec.js:466-480`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/e2e/v5-fixes/downloader/retained-format-stream.spec.js#L466-L480)

Local evidence in `full/e2e-report-darwin-arm64.json`, `supplement/inputs.txt`, `supplement/recheck.log`, `supplement/recheck/retained-1798236621180/report.json`.

<a id="v5"></a>

### V5 Focused checks can succeed with no selected test

**Medium · Trace**

An inherited Mocha title filter can match nothing. An ad hoc pass without an execution record can accept a zero exit. Some full v5 owners prove at least one passing test across an area, which does not establish every file ran. Focused reports remain ineligible for release.

**Proposed check and repair**

Require a positive, unique execution record for each selected file and case. Select no matching titles, then omit one spec in a multi-file area. Both runs must fail with missing identities.

[`e2e/wdio.conf.js:136-138`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/e2e/wdio.conf.js#L136-L138) · [`e2e/manifest.js:547-552`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/scripts/e2e/manifest.js#L547-L552) · [`e2e/runners/wdio-passes.js:134-142`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/scripts/e2e/runners/wdio-passes.js#L134-L142) · [`e2e/runners/v5-fixes.js:309-345`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/scripts/e2e/runners/v5-fixes.js#L309-L345)

<a id="v6"></a>

### V6 A fresh timestamp can identify an old E2E executable

**Medium · Conditional**

The explicit ad hoc reuse stamp checks a constant and timestamps. An edited source can be paired with an old binary. An alternate Cargo target directory could also leave an old executable at the expected path during an otherwise fresh build. Full and core disallow explicit reuse.

**Proposed check and repair**

Derive the executable from the compiler artifact and bind its hash to build inputs. Change a visible label, test reuse and a second target directory, then compare the launched bytes to the build.

[`e2e/build.js:12-25`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/scripts/e2e/build.js#L12-L25) · [`e2e/build.js:61-87`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/scripts/e2e/build.js#L61-L87) · [`test-e2e.js:341-357`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/scripts/test-e2e.js#L341-L357) · [`e2e/helpers/profile.js:87-93`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/e2e/helpers/profile.js#L87-L93)

<a id="v7"></a>

### V7 A cancellation test can match an unrelated process

**Low · Conditional**

The new submit cancellation case scans process text for the common word barrier. Another application using that word could cause a false failure.

**Proposed check and repair**

Scope checks to the owned process tree and a unique test marker. Keep an unrelated process containing the common word alive during a clean cancellation control.

[`e2e/v5-fixes/submit/cancel.spec.js:87-106`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/e2e/v5-fixes/submit/cancel.spec.js#L87-L106) · [`e2e/helpers/host.js:92-103`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/e2e/helpers/host.js#L92-L103)

<a id="v8"></a>

### V8 An AppImage check can leave stale success evidence

**Low · Conditional**

The compression checker can abort before replacing an earlier report. The failed invocation still exits nonzero. An operator inspecting the old success artifact can misread what succeeded.

**Proposed check and repair**

Bind reports to a run ID and file hash. Make early errors visible in the current report. Check a good file then a missing or unreadable file at the same report location.

[`check-appimage-compression.js:193-235`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/scripts/check-appimage-compression.js#L193-L235)

[Back to the area list](#rosi-520-beta-1-findings)

<a id="area-c"></a>

## IPC and compatibility

<a id="c1"></a>

### C1 Skip Setup can reset a recovered profile

**Medium · Native**

An unreadable settings file yields a snapshot that looks like first launch. If storage recovers while setup is open, Skip Setup can read a valid existing profile and replace its wizard fields anyway. This can turn notifications and startup checks back on and Ask Every Time off. The recovery warning recommends a restart.

Setup appeared when the settings file was temporarily unavailable. The original profile was restored and read back before Skip. Skip turned notifications and startup update checks on, and Ask Every Time off. First launch was false before and after.

**Proposed check and repair**

Distinguish unavailable data from first launch. Require a fresh setup-state check at Skip and Finish. Restore a completed profile before clicking Skip and verify both opt-outs across reload. Retain genuine first-launch behavior.

[`settings/mod.rs:417-429`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/settings/mod.rs#L417-L429) · [`settings/mod.rs:448-476`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/settings/mod.rs#L448-L476) · [`wizard.ts:574-588`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src/engine/wizard.ts#L574-L588) · [`settings/mod.rs:685-700`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/settings/mod.rs#L685-L700) · [`settings/sections.rs:205-226`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/settings/sections.rs#L205-L226)

Local evidence in `reproduction-3/observations.json#skip-after-recovery`.

<a id="c2"></a>

### C2 Duplicate history IDs can make Download Again replay the wrong row

**Medium · Conditional**

In 5.2 the renderer sends only the ID. History loading normalizes each row separately and can keep duplicate IDs in a damaged or manually combined file. The second row can then select the first URL, options and destination. Normal writers generate UUIDs. This needs inconsistent input.

**Proposed check and repair**

Enforce uniqueness on load or reject ambiguous replay. Seed two valid entries with identical and whitespace-equivalent IDs before startup. Click the second row and verify the exact request or refusal, then relaunch.

[`activity.rs:64-77`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/activity.rs#L64-L77) · [`activity.rs:228-253`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/activity.rs#L228-L253) · [`activity.rs:569-576`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/activity.rs#L569-L576) · [`src/modules/activity.ts:216-227`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src/modules/activity.ts#L216-L227) · [`submit.rs:469-490`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/submit.rs#L469-L490)

<a id="c3"></a>

### C3 A v4 import can show an inactive profile in Activity

**Low · Trace**

Older records can store a last profile while profiles are disabled. Migration normalizes the request to Compatible but the row favors the top-level label. Download Again can therefore behave differently from the label.

**Proposed check and repair**

Prefer the normalized request profile. Import disabled-profile v4 records with a dormant Audio choice and verify Compatible in both row and replay. Include an enabled Audio control.

[`validation.rs:1110-1132`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/validation.rs#L1110-L1132) · [`activity.rs:132-137`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/activity.rs#L132-L137) · [`activity/rows.rs:59-66`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/activity/rows.rs#L59-L66) · [`src/modules/activity.ts:50-56`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src/modules/activity.ts#L50-L56)

<a id="c4"></a>

### C4 A lost completion subscription can leave Cancel active after success

**Low · Conditional**

Startup can report ready even after a completion-listener registration error. The manual UI ignores the matching idle signal. A finished download can appear in Activity while the button still offers Cancel until the user intervenes.

**Proposed check and repair**

Retry required subscriptions and reconcile idle against the native terminal outcome. Suppress one completion in an isolated build and verify normal button recovery. A late idle from an earlier session must have no effect.

[`src/api.ts:99-128`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src/api.ts#L99-L128) · [`src/main.ts:10-22`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src/main.ts#L10-L22) · [`bind/backend-events.ts:45-53`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src/engine/bind/backend-events.ts#L45-L53) · [`manual-download.ts:134-157`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src/engine/manual-download.ts#L134-L157)

<a id="c5"></a>

### C5 Some legal TypeScript calls always fail native validation

**Low · Trace**

Activity sources can be expressed for queue or description calls that Rust refuses. The reorder DTO also allows missing values required by validation. The public UI wrapper passes them. The mismatch makes future call sites easier to get wrong.

**Proposed check and repair**

Narrow the public request unions and represent mandatory fields at the Rust boundary when compatible. Keep generated types derived from Rust. Exercise both eligible and refused calls through the real bridge.

[`src/commands.ts:51-72`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src/commands.ts#L51-L72) · [`submit.rs:527-531`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/submit.rs#L527-L531) · [`submit.rs:555-562`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/submit.rs#L555-L562) · [`types.rs:570-580`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/types.rs#L570-L580) · [`validation.rs:1035-1054`](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/validation.rs#L1035-L1054)

[Back to the area list](#rosi-520-beta-1-findings)
