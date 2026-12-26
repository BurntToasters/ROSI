# ROSI 5.2.0 Beta 1 audit

**Hold stable promotion. Target a follow-up beta.** Beta 1 can delete a downloaded original after a failed preset save and lose a completed playlist file on cancellation. It can also clear a proxy on URL entry and run queued media after a refused settings change. All four paths were reproduced with disposable native profiles.

[Finding register](./AUDIT-5.2.0-beta.1-findings.md) · [Published beta](https://github.com/BurntToasters/ROSI/releases/tag/v5.2.0-beta.1) · [Audited source](https://github.com/BurntToasters/ROSI/tree/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a) · [Change from 5.1.0](https://github.com/BurntToasters/ROSI/compare/v5.1.0...v5.2.0-beta.1)

## Decision

| Priority | What happened | Required outcome |
| --- | --- | --- |
| [D1](./AUDIT-5.2.0-beta.1-findings.md#d1) · Retention | With all 20 preset slots used, the 21st save failed. Keep Original was checked and stored as true. The next conversion submitted false and left only the M4A. | A refused save preserves the applied marker and the next request. Verify both files. |
| [D2](./AUDIT-5.2.0-beta.1-findings.md#d2), [D3](./AUDIT-5.2.0-beta.1-findings.md#d3) · Playlist cleanup | Cancel during metadata processing kept a complete first MP4. At the same phase on item two, its verified MP4 disappeared. A related success-path risk needs a transient inspection error. | Reconcile the stage against published files on every exit. Preserve unreported complete media. |
| [S1](./AUDIT-5.2.0-beta.1-findings.md#s1) · Proxy reset | After a failed Application reset, the proxy remained visible and saved. Typing a URL retried the hidden reset, cleared the proxy and fetched the preview. | Require review of a failed privacy reset before another network operation. |
| [Q1](./AUDIT-5.2.0-beta.1-findings.md#q1), [Q2](./AUDIT-5.2.0-beta.1-findings.md#q2) · Queue authority | A lookup refused the same settings ticket while row two completed. In a separate check the saved browser flag was off but queued options still resolved to on. | Recheck each claim. Decide whether replay ever needs a previous browser and require renewed consent. |
| [L10](./AUDIT-5.2.0-beta.1-findings.md#l10) · Download scope | The preview showed three entries. Current video was selected. Clicking Download saved all three files on the generic playlist-only fixture. | Require an explicit collection choice when the URL identifies no single video. Test site-specific cases separately. |
| [B1](./AUDIT-5.2.0-beta.1-findings.md#b1), [R1](./AUDIT-5.2.0-beta.1-findings.md#r1), [R2](./AUDIT-5.2.0-beta.1-findings.md#r2) · Release | Error handling can expose a notarization password. The documented second promotion PR fails its base check. Twelve beta manifests on 5.1.0 disagree with its signed lists. | Sanitize signing failures, align changelog validation, and define one verifiable publication history. |

### What changed since 5.1

- **Regression.** The [5.1 preset code](https://github.com/BurntToasters/ROSI/blob/beb73cdca91cf6152ff240f25a9603cc60d66887/src/engine/bind/presets.ts#L74-L110) checked capacity before clearing the applied preset. Beta 1 clears it before the refusal. The earlier [reset code](https://github.com/BurntToasters/ROSI/blob/beb73cdca91cf6152ff240f25a9603cc60d66887/src/engine/bind/settings-sections.ts#L124-L152) displayed pending defaults. Automatic retry already existed. The hidden change to the route is new.
- **New paths.** Native notification decisions can fall back to enabled defaults ([H1](./AUDIT-5.2.0-beta.1-findings.md#h1)). Replaying by Activity ID gives duplicate IDs consequences for the actual download ([C2](./AUDIT-5.2.0-beta.1-findings.md#c2)).
- **Inherited behavior.** The [queue already reread settings per item](https://github.com/BurntToasters/ROSI/blob/beb73cdca91cf6152ff240f25a9603cc60d66887/src-tauri/src/queue.rs#L912-L927). The new settings checks protect a manual submission more consistently than an already running queue. Partial playlist reporting also predates the move to Rust. No 5.1 runtime comparison was performed.

### Controls worth keeping

The native proxy vets destinations for both [CONNECT and HTTP](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/network_security_async.rs#L562-L672). S1 and Q1 concern which route ROSI approved. Neither experiment demonstrated a bypass of address checks. The [preview cache](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/preview_cache.rs#L8-L11) limits entries to 20, tracked strings to 16 MiB and age to ten minutes. Keep [eviction](https://github.com/BurntToasters/ROSI/blob/d42912b14f92a46d60bbd74e9540b1c0a04eaa8a/src-tauri/src/preview_cache.rs#L110-L149) and epoch checks when correcting context changes.

### Release requirements

The [stable policy](./RELEASE-STABLE.md#soak-gate) requires a tested beta with no known open regression and a recorded exposure threshold. Its [candidate rules](./RELEASE-STABLE.md#candidate-freeze-and-proof) call for another beta and renewed soak after runtime, packaging or release-toolchain changes unless the maintainer records a waiver. A waiver still leaves the full candidate gate, CI and package QA in place.

The [public release](https://github.com/BurntToasters/ROSI/releases/tag/v5.2.0-beta.1) went live on 25 December 2026 at 21:27 UTC. The initial release snapshot showed zero downloads per installer and update payload. The [public issue list](https://github.com/BurntToasters/ROSI/issues) was empty when sampled. Those early numbers say little about field reliability. Audit downloads can increase later counters. No threshold, waiver or elapsed burn-in was assumed.

## Scope and evidence

The review covered **720 tracked files by inventory**. The delta from `v5.1.0` touched 220 files, adding 21,113 lines and removing 10,267. The branch and release have different commit IDs and identical Git trees.

| Identity | Value |
| --- | --- |
| Target | `v5.2.0-beta.1` at `d42912b14f92a46d60bbd74e9540b1c0a04eaa8a` |
| Branch inspected | `next-5.2.0` at `524ff3baf8bd05e43b97b13bfad533d607858ef7` |
| Common tree | `cba75609c971d10fdce6ee07ea3c3bde8a4138aa` |
| Stable comparison | `v5.1.0` at `beb73cdca91cf6152ff240f25a9603cc60d66887` |
| Execution | Clean detached local clone. macOS 27.3.1 arm64, Rust 1.100.1, Node 26.13.0, npm 12.2.3. The package pins npm 12.2.1. |
| Media tools | Pinned yt-dlp 2026.12.12. Real FFmpeg and ffprobe 9.0.2 from the published arm64 Mac ZIP via the E2E custom path. The canonical development bundle contained generated FFmpeg and ffprobe stubs. |

Twenty GPT-6.3 Astra subagents at xhigh effort traced feature areas. A twenty-first reviewer challenged seven high-priority product hypotheses. The lead compared overlapping reports, reviewed the relevant code paths, checked artifacts and ran the tests. The inventory covers every tracked path. Source analysis focused on changed behavior and interacting code. This is a point-in-time review of long-term failure modes.

| Review area | Independent assignments | Main handoff checked |
| --- | --- | --- |
| Configuration and requests | settings, presets, submit, options | Visible edit, ordered save, ticket, resolved request, helper arguments |
| Browsing and downloads | lookups, network, sessions, publication | Context changes, cancellation, subprocess exit, file retention and recovery |
| Queue and durable state | queue, records, contracts | Claim, replay, migration, Activity, statistics, notification and IPC identity |
| Desktop operation | interface, lifecycle, longevity | Controls, accessibility, startup, shutdown, sustained queues and slow storage |
| Delivery | updater, dependencies, distribution, linux | Package contents, runtime tools, update state and platform-specific installs |
| Release assurance | release, verification, adjudication | Promotion, proof identity, release feeds, E2E coverage and independent challenge |

The [register](./AUDIT-5.2.0-beta.1-findings.md) groups **103 findings** by the repair they need. Nine have high potential impact, 68 medium and 26 low. These include inherited issues and release tooling. This is not a count of regressions.

| Evidence | Findings | Interpretation |
| --- | ---: | --- |
| Native | 21 | Observed on the Mac. Includes the development sidecar failure. |
| Publication, package or rehearsal | 3 | Compared real files or ran release tooling locally. |
| Source trace | 27 | Concrete path identified in the code. Reproduce before closing. |
| Conditional | 50 | Depends on a fault, timing or platform that still needs a controlled check. |
| Product decision | 2 | A policy or compatibility choice determines the expected behavior. |

Of the nine high-impact items, five were seen in native runs. The promotion rehearsal reproduced one more. The other three are the partial output scan, browser permission semantics and Mac signing error handling. The evidence for those three has limits. No browser read, password disclosure or loss during the partial scan was observed.

## Native verification

**The full gate failed.** All 16 pre-E2E stages of `npm run test:all` passed, including typecheck, lint, formatting, tool and policy checks, 70 frontend tests, Rust, Clippy and the vendored updater. The native phase took 1,984.4 seconds. It recorded all 135 expected scenarios. **132 passed, two failed, one had the permitted Linux-only skip** (`xdg-download-dir`). No missing or duplicate names. All 43 recorded screenshot hashes matched. Source, executable, installed dependency and sidecar identities stayed fixed during the run.

| Failed scenario | Full run | Controlled repeat |
| --- | --- | --- |
| `v5-fixes/media-dispatch` | Three invalid custom paths fell back to a development stub. yt-dlp reported FFmpeg missing. | All three cases passed with the released arm64 pair beside the executable. |
| `v5-fixes/downloader` | The retained-stream fixture created a new profile without the custom path. Its converted sibling stayed MP4 instead of MP3. | All three checks in that spec passed with the released pair. The sibling was MP3 and the other entry’s format stream remained recoverable. |

The repeat used the same ROSI and yt-dlp hashes in a second clean checkout. The first comparison used a dependency-directory symlink. Its assertions passed, but the source identity check refused it. A fresh locked installation removed the symlink and the focused checks passed. This supports a development setup cause ([V4](./AUDIT-5.2.0-beta.1-findings.md#v4)). It leaves a full rerun with production-equivalent sidecars outstanding. The private raw FFmpeg distribution was unavailable.

- E2E binary SHA-256 `be93554e6f346e6f0a58232d185e1f90edd105be0f6911fdf68e5ddb9fa674de`.
- Full report file SHA-256 `395dbbb52a51432ee40a01eb01f496d0b967a6ba00419ba50bc4c45bfe4de9e7`. The report’s separate internal digest also verified.

The [hosted run for the release commit](https://github.com/BurntToasters/ROSI/actions/runs/51744755401) passed its CI gate and six smoke builds. Hosted native E2E was skipped. The [5.2 implementation ledger](./IMPLEMENTATION-5.2.md) records earlier native runs against other working states. Their outcomes were kept separate from this run.

### Targeted experiments

The final focused run took 76.5 seconds. ROSI accepted **21 distinct scenarios**. The probe recorded **26 observations** on the same E2E executable. These checks characterize the beta. Their results do not replace a green full gate.

| Area | Additional observations |
| --- | --- |
| Settings and recovery · [S3–S4](./AUDIT-5.2.0-beta.1-findings.md#s3), [C1](./AUDIT-5.2.0-beta.1-findings.md#c1) | Export over a good backup replaced its preset with defaults when the active profile was damaged. Unrelated JSON imported successfully. Skip Setup re-enabled notifications and startup update checks after the original profile was restored. |
| Media · [D4](./AUDIT-5.2.0-beta.1-findings.md#d4), [L1](./AUDIT-5.2.0-beta.1-findings.md#l1), [H5](./AUDIT-5.2.0-beta.1-findings.md#h5) | A trailing space sent output to a sibling directory. Audio Only with a stale Custom selection produced MPEG-4 video and AAC in an MP4. A mixed playlist saved one file. Activity classified it as failed with zero failed paths. |
| Notifications · [H1–H2](./AUDIT-5.2.0-beta.1-findings.md#h1) | A damaged profile allowed a send after opt-out. A different, enabled failure notice contained the synthetic URL query. The recorder captured the native send decision. OS delivery was outside the check. |
| Startup and access · [W1–W2](./AUDIT-5.2.0-beta.1-findings.md#w1), [W4](./AUDIT-5.2.0-beta.1-findings.md#w4) | A null legacy entry left Download unbound on two reloads despite readiness. Removing it restored the control. At 900 × 560, filling the input collapsed the queue list from 10.14 CSS pixels to zero. Two distinct items had identical Remove labels. |
| Scale · [P1](./AUDIT-5.2.0-beta.1-findings.md#p1) | One move replaced all queue rows in all nine samples. Median time to the DOM change was 2 ms for 10 items, 9 ms for 100 and 28 ms for 500. Three moves per size. Paint time, memory growth and full drain time remain unmeasured. |

Two earlier attempts are retained. The first missed a setup precondition left by the import experiment. The second passed all WebdriverIO assertions but omitted the runner’s scenario records. The final run set the precondition explicitly and recorded each Mocha result through the shared reporter.

A passing assertion about a defect means the undesired behavior was observed. Each run used disposable profiles and local fixtures. The adapter recorded native notification decisions, supplied dialog answers and induced selected write failures. No real browser profile was opened. A local delay wrapper extended one FFmpeg phase. The harness recorded file hashes and outcomes independently of status text.

## Published release checks

| Check | Result |
| --- | --- |
| [Beta assets](https://github.com/BurntToasters/ROSI/releases/tag/v5.2.0-beta.1) | Downloaded 131 assets, 1,304,122,462 bytes. All 131 matched their GitHub digests. All 66 references in the release’s own checksum lists matched local bytes. |
| Detached signatures | All 51 `.asc` pairs passed gpgv with the [public key linked by the project](https://tuxedo.rosie.run/GPG/BurntToasters_0xF2FBC20F_public.asc). Fingerprint `CAEB45D4747E73FA11A9CBF7619A06F3F2FBC20F`. This checks agreement with that key. Its ownership was not independently authenticated. |
| Updater | 19 manifest shapes passed. The corresponding 19 build records name the audited commit. All 38 aliases agreed on the six artifact URLs and matched the published `.sig` text. `npm run release:verify:published` resolved all 12 live beta endpoints at the expected version and verified updater signatures on all six distinct payloads. This checks the live files at capture time. See [R6](./AUDIT-5.2.0-beta.1-findings.md#r6) for a verifier limitation. |
| macOS | All three ZIP applications and all three extracted updater applications passed deep, strict code-signature checks. File content comparisons matched each pair. All three DMGs passed disk image and signature checks. Stapler validated all three ZIP applications and all three DMGs. No mounted DMG, admin install or Dock upgrade was exercised. |
| Windows and Linux | Inspected extracted x64 and arm64 Windows binaries and x64 AppImage ELF architecture. AppImage uses Zstandard. Five notice or source-offer files matched source bytes in each of six inspected packages. Certificate blocks parsed on both Windows installers and all eight extracted executables. Windows trust was not evaluated. Flatpak metadata names x64 and GNOME 50. No installed Windows, Linux, Flatpak or Store run. |

### The previous stable release now has stale beta checksum entries

[Finding R2](./AUDIT-5.2.0-beta.1-findings.md#r2) affects the [5.1.0 asset set](https://github.com/BurntToasters/ROSI/releases/tag/v5.1.0). Auditing only the new release would have missed it. The stable publisher signs checksum lists for the beta-channel JSON files. A later beta sync replaces those files in place. The checksum lists remain from the previous publication.

The audit downloaded 118 small files from 5.1.0, checked their GitHub digests and verified 38 detached signature pairs. It compared all 66 listed references against downloaded bytes or GitHub digests for the larger payloads. **All 12 mismatches were moving beta manifests.** Every affected JSON matched the new beta byte for byte. For example, the [Windows x64 NSIS list](https://github.com/BurntToasters/ROSI/releases/download/v5.1.0/SHA256SUMS-windows-beta-x86_64-nsis.txt) recorded `8d8e43488422…`. Its [manifest](https://github.com/BurntToasters/ROSI/releases/download/v5.1.0/latest-windows-beta-x86_64-nsis.json) was `d780b3524d73…` at capture. These URLs can change. The local snapshot preserves the comparison. The mismatch alone provides no evidence of changed installer bytes.

### Promotion rehearsal

[Finding R1](./AUDIT-5.2.0-beta.1-findings.md#r1) blocks the [two-PR route](./RELEASE-STABLE.md#3-promote-the-tested-source-to-main). In a separate clone, the audit changed the package version to 5.2.0, ran `npm run sync-version` and supplied a stable release note. The validator rejected the seven-file metadata proposal because its **base** has zero required beta callouts. The identical proposal passed with just the required callout inserted into a control base. Editing only the second PR cannot fix that base check. No commit, release, tag or remote branch was created.

Before a subsequent signing run, address [B1](./AUDIT-5.2.0-beta.1-findings.md#b1). In Apple ID mode the two Mac scripts can print the app-specific password if submission fails. [Node’s child-process implementation](https://github.com/nodejs/node/blob/v26.13.0/lib/child_process.js) can include command arguments in a thrown error. No credentials or private transcripts were inspected. No incident was established. The installed-upgrade rehearsal also needs a documented way to reach an unpublished stable payload ([R3](./AUDIT-5.2.0-beta.1-findings.md#r3)).

## Dependency and maintenance checks

- The production npm audit reported zero advisories. The development policy accepted 19 distinct advisory IDs. Registry checks verified 805 package signatures and 246 attestations after retrying with a fresh cache. The initial cache returned a permission error. The locked install disabled lifecycle scripts.
- Cargo audit used RustSec database `bc59f0e1a3b483937cc168f612e1fee83e0216ec` with 1,691 advisories. It reported zero vulnerabilities and six warnings in the app lock, including [chrono maintenance](https://rustsec.org/advisories/RUSTSEC-2026-0543.html) and [glib soundness](https://rustsec.org/advisories/RUSTSEC-2024-0429.html). The vendor’s independent lock reported zero vulnerabilities and nine warnings, including four yanked versions, [rustix](https://rustsec.org/advisories/RUSTSEC-2026-0486.html) and [tao](https://rustsec.org/advisories/RUSTSEC-2026-0717.html). A lockfile warning alone does not establish a reachable runtime issue. Review the project’s exceptions before 1 March 2027.
- Tauri alignment and the vendored updater check passed. Applying the checked-in patch to the pinned upstream 2.14.1 crate reproduced the 26 compared files. The comparison excluded local bookkeeping, the standalone lock, patch notes and build output. All five pinned yt-dlp binaries passed the project integrity checks.
- The frontend test run covered 2,690 of 4,893 lines and 1,435 of 3,795 branches. These percentages describe the instrumented frontend tests only. The 5.1-to-beta whitespace check flagged 12 generated TypeScript lines. Correct the generator if a whitespace-clean baseline is needed. Keep generated bindings machine-owned.
- Strict license generation passed for 3 npm entries, 564 Cargo entries and five bundled notices. The production frontend built successfully. A literal search found none of five sampled E2E markers in `dist/`. All 43 production names in `build.rs` matched the handler list in `main.rs`. Command names alone do not verify the payloads or the lifetime of event subscriptions.
- `cargo tree --locked --target all -i chrono` returned no active reverse dependency with default features. Track the lockfile warning separately. The live updater verifier built with a deprecation warning for the vendored provider selection at `updater.rs:725`. The verification completed successfully.

## Repair and qualification order

1. **Protect outputs and active choices.** Start with [D1–D3](./AUDIT-5.2.0-beta.1-findings.md#d1), [S1](./AUDIT-5.2.0-beta.1-findings.md#s1), [Q1–Q2](./AUDIT-5.2.0-beta.1-findings.md#q1) and [H1–H2](./AUDIT-5.2.0-beta.1-findings.md#h1). Add failing E2E scenarios to existing feature suites first. Check bytes and stored requests as well as labels. Keep per-operation destination checks, session IDs, revisions and stale-response guards.
2. **Close recovery and cancellation gaps.** Test partially published files, import/export over known bytes, startup with a recovered profile, cancellation under storage pressure and closing during a pending request. Keep filesystem waits outside the native state owners. Give the renderer an ordered way to restore active operations after reload.
3. **Repair release evidence before publishing again.** Resolve signing diagnostics, the stale checksum design and the base changelog rule. Check dependency identities at resume. Preserve separate evidence for every full repeat. Establish working fallback sidecars and rerun the complete gate on the exact candidate.
4. **Run platform qualification.** Exercise Windows x64 and arm64 after the final installer callback. Test ordinary and admin-owned Mac upgrades, Dock Quit and renderer recovery. Test a Linux AppImage under two session buses, a partial rollback image, and an installed Flatpak with granted and revoked destinations. Qualify Store builds separately under the project’s [Store policy](./RELEASE-STABLE.md#microsoft-store-gate).
5. **Measure sustained use.** Compare a full 500-item drain with a queue repeatedly cleared and replenished. Record peak memory, payload bytes, time to Cancel and time to idle. Separate 5,000 and 5,001 two-output conversions. Include missing captions, a slow mount and noisy converter failures. Retain media hashes and actual counts. The [scale estimates](./AUDIT-5.2.0-beta.1-findings.md#area-p) identify what to measure.

## Repeatability and limits

The audit left product code and release state unchanged. New audit documents are separate from the tested tree. Local evidence is under `e2e/artifacts/audit-5.2.0-beta.1/`. The directory is Git-ignored. See `README.md` there for environment, commands and interpretation, `triage.html` for local search, `triage.csv` and `findings.json` for export, the JSON reports for run identity, and `SHA256SUMS` for file checks. Preserve the audit archive separately before cleaning build outputs.

Run the ordinary gate from a fresh, detached tag checkout with locked dependencies, prepared tools and an isolated E2E profile. Archive the full report and screenshots before running targeted checks. Never run Cargo alongside native E2E. The focused spec and its failure inventory are bundled separately from the canonical suite. Its results cannot satisfy a release gate.

No multi-day endurance claim, five-run stability claim, independent reproducible-build attestation, live-site extraction survey or release authorization follows from this audit. Installed upgrades, real desktop permission prompts, assistive technology, physical GPU paths, interrupted power, network filesystems and other operating systems remain separate checks.
