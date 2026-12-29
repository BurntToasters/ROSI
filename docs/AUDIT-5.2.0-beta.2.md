# ROSI 5.2.0 Beta 2 audit

**Fix 12 findings before Beta 2 ships.** No path was found that deletes a finished download or overwrites a user's file. The main problem is new dead ends: several Beta 1 repairs now refuse work that Beta 1 allowed, or block it without a way out. One finding stops Windows and Store releases.

[Finding register](./AUDIT-5.2.0-beta.2-findings.md) · [Audited source](https://github.com/BurntToasters/ROSI/tree/498d58d0df64d3667b81bb1064996e326a3ab9f2) · [Beta 1 audit](./AUDIT-5.2.0-beta.1.md)

## Fix before release

| Finding | What the user or maintainer sees | Evidence |
| --- | --- | --- |
| [REL-1](./AUDIT-5.2.0-beta.2-findings.md#rel-1) · High | `release:win` and the Store build stop at the license check. The suggested refresh would save wrong text for every system. | Probe |
| [SUB-1](./AUDIT-5.2.0-beta.2-findings.md#sub-1) · Medium | A channel, album or feed with one dead entry cannot be downloaded. The message names controls that stay hidden. | Native |
| [SUB-2](./AUDIT-5.2.0-beta.2-findings.md#sub-2) · Medium | Collections in a batch, an older queue or Download Again always fail. | Native |
| [Q-1](./AUDIT-5.2.0-beta.2-findings.md#q-1) · Medium | A damaged statistics file blocks close, Reset Settings and updates. | Native |
| [Q-3](./AUDIT-5.2.0-beta.2-findings.md#q-3) · Medium | A row whose folder is gone cannot be removed and stops every row behind it. | Trace |
| [LIFE-1](./AUDIT-5.2.0-beta.2-findings.md#life-1) · Medium | macOS logout, restart and shutdown are cancelled while ROSI is open. | Probe |
| [LIFE-2](./AUDIT-5.2.0-beta.2-findings.md#life-2) · Medium | On Windows, more than 15 minutes of sleep ends the active download. | Conditional |
| [LIFE-5](./AUDIT-5.2.0-beta.2-findings.md#life-5) · Medium | In Flatpak, a Downloads folder that is a symlink is refused. | Conditional |
| [UI-1](./AUDIT-5.2.0-beta.2-findings.md#ui-1) · Medium | An unfinished settings field blocks close, and the message blames a failed save. | Trace |
| [UPD-2](./AUDIT-5.2.0-beta.2-findings.md#upd-2) · Medium | One interrupted administrator update blocks every later one. | Conditional |
| [DL-1](./AUDIT-5.2.0-beta.2-findings.md#dl-1) · Medium | On macOS, every download to many network shares fails. | Conditional |
| [DL-3](./AUDIT-5.2.0-beta.2-findings.md#dl-3) · Medium | A saved video with chat replay is reported as failed. | Native |

DL-1 is older than Beta 2. It is on this list because it makes every download to an affected share fail.

The working tree after `498d58d` repairs these 12. The other 37 findings are unchanged. Each repair has its failure modes and its check in the suite named in the finding. Four repairs still need a system that this Mac does not have: LIFE-2 on Windows, LIFE-5 in an installed Flatpak, DL-1 on a real SMB share, and REL-1 in a Windows release build. LIFE-1 needs one real logout, and UPD-2 one real administrator prompt.

The LIFE-2 check found one more defect, which is not repaired and not counted in the 49. On macOS, ROSI ends yt-dlp or FFmpeg when something pauses that process with `SIGSTOP`. `child_exit_observed` in [`process_util.rs`](https://github.com/BurntToasters/ROSI/blob/498d58d0df64d3667b81bb1064996e326a3ab9f2/src-tauri/src/process_util.rs) takes every `waitid` answer as an exit, and macOS also answers for a stopped child. Severity: low. ROSI, sleep and App Nap do not pause processes this way. Repair: accept only the exit codes in `si_code`.

After these, the best value is in SUB-3, DL-5 and SET-2, which were also seen in the real app, and in REL-2, which blocks a step that the stable release requires.

## The pattern behind the regressions

22 of the 49 findings are Beta 2 regressions. Most are side effects of a Beta 1 repair:

| Beta 1 repair | New effect |
| --- | --- |
| L10, playlist scope | SUB-1, SUB-2: collections are refused where no choice is offered |
| E5, macOS quit | LIFE-1: every logout, restart and shutdown is cancelled |
| E2, stalled helpers | LIFE-2: sleep counts as a stall on Windows |
| E4, close with an open edit | UI-1: an unfinished field blocks close |
| H6, statistics | Q-1: a damaged statistics file blocks close |
| Q1 and Q3, queue checks | Q-2, Q-3: the queue pauses or cannot move on |
| T1 and T3, Linux | LIFE-5, LIFE-6: valid folders and profiles are refused |
| U6, administrator updates | UPD-2: one interruption blocks later updates |
| V3, stability evidence | REL-2: the check cannot pass on macOS |
| D6, stream inventory | DL-7: a timecode track forces a re-encode |

Three repairs are incomplete: C1 (SET-2), D3 (DL-6), and E6 with E9 (LIFE-4). The other Beta 1 repairs that were reviewed held up when read. They were not all run again.

A useful rule for the next repairs: each new refusal needs a control that is on screen and ends it, and a check that uses that control.

## What was checked

Nine reviewers read one area each: settings, links, media files, queue, lifecycle, security, updates, release tools and the interface. The lead read the code behind every high and medium finding. Two reviewers found LIFE-2 independently. It counts once.

| Evidence | Findings | Meaning |
| --- | ---: | --- |
| Native | 7 | Seen in the real app |
| Probe | 8 | The deciding step was reproduced outside ROSI |
| Trace | 17 | Followed through the source |
| Conditional | 17 | Also needs a fault, timing or system that was not available |

Seven findings were reproduced in the real app with isolated profiles on macOS: SUB-1, SUB-2, SUB-3, DL-3, DL-5, SET-2 and Q-1. The first probe runs failed because of mistakes in the probes, and their logs are kept. They also corrected one claim: a `dfxp` caption does not behave like chat replay.

The security review found one defect, SEC-1. The address checks and the Beta 1 security repairs held up when read. The updater and the Deno installer do not use the Upstream Proxy, and nothing in ROSI says so.

## Gate

`npm run test:all` passed on 26 December 2026 on macOS (arm64), on the exact files of the audited commit `498d58d`: every stage, with 134 E2E scenarios passed and one Linux-only scenario skipped. The files were not committed yet, so the run did not record release proof. Run it again on a clean checkout before the release.

Four earlier runs that day did not pass:

| Run | Result | Cause |
| --- | --- | --- |
| 1 and 2, one full and one partial | E2E failed | The virtual machine stood still for about 13 minutes, and web views then drew almost no frames until a restart. A test window without ROSI showed the same fault. |
| 3 | Only Lint failed | Audit files in the ignored artifacts folder. They were removed. |
| 4 | Two E2E scenarios failed | One ran while the virtual machine stood still for 34 minutes. The other was a race in the updater test's cleanup, fixed in `498d58d`. |

The passing run had no such pause.

The repairs of the 12 findings passed the same command later that day on the same Mac: every stage, with 135 E2E scenarios passed and the Linux-only one skipped. Three earlier runs on the repairs did not pass. Two stopped on mistakes in the new checks. The third met another mistake in a new check and the same web view fault, which a restart cured again.

## Not checked

- Nothing ran on Windows, Linux, Flatpak or the Microsoft Store. LIFE-2, LIFE-5, LIFE-6 and REL-1 need those systems.
- No real SMB share, logout, administrator update, notarization or GitHub draft was used.
- No real site was used for playlists or chat replay. Local pages stood in for them.
- Interface findings were read, not rendered. No screen reader, right-to-left text or 200% text was tried.
- The security review did not cover how the updater verifies signatures beyond its configuration, or how ROSI chooses and verifies the bundled yt-dlp.
- Real GPU encoding and shipped AppImage tools are still open from the Beta 2 plan (T2), as are the live Flatpak check (T3), real AppImage updates (U3) and signed Beta 2 builds on clean machines (R3).

## Local evidence

The probes, logs and area notes are under `e2e/artifacts/audit-5.2.0-beta.2/`, which Git ignores. `repro/failure-modes.md` lists how each probe can mislead. To repeat the seven checks after an E2E build:

```bash
ROSI_E2E_ONLY=./artifacts/audit-5.2.0-beta.2/repro/observations.spec.js npm run test:e2e
```

Set `ROSI_E2E_FFMPEG` to a real FFmpeg first. The command ends with an error even when all seven checks pass, because an ad-hoc spec reports no gate scenarios. Read the WebdriverIO result and `repro/observations.json`.
