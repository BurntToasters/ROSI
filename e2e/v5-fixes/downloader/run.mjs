#!/usr/bin/env node
// Runner for the downloader v5 fixes. Owns its specs: plants fixtures, mounts
// the exFAT image, launches one fresh profile per spec through WebDriver, and
// writes a hashed report under e2e/artifacts/v5-fixes-downloader/<stamp>/.
import { e2eBinaryIsFresh } from "../../../scripts/e2e/build.js";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import {
  createE2eProfile,
  e2eBinaryPath,
  REPO_ROOT,
} from "../../helpers/profile.js";
import {
  deterministicBytes,
  startMediaServer,
} from "../../helpers/media-server.js";
import { cleanupProfile, gitCommit } from "../../../scripts/e2e/common.js";
import {
  killProcessTree,
  spawnSyncTree,
} from "../../../scripts/e2e/process-tree.js";

const SPEC_DIR = "./v5-fixes/downloader";
const hash = (bytes) => crypto.createHash("sha256").update(bytes).digest("hex");
const stamp = `${new Date().toISOString().replace(/[:.]/g, "-")}-${process.pid}`;
// The gate sets ROSI_E2E_ARTIFACT_DIR and ROSI_E2E_BINARY; standalone runs use
// the defaults.
const artifactRoot = path.join(
  path.resolve(
    REPO_ROOT,
    process.env.ROSI_E2E_ARTIFACT_DIR ??
      path.join(REPO_ROOT, "e2e", "artifacts", "v5-fixes-downloader"),
  ),
  stamp,
);
const binary = process.env.ROSI_E2E_BINARY ?? e2eBinaryPath();
if (!e2eBinaryIsFresh(binary)) {
  throw new Error(
    "Build a fresh E2E binary with npm run test:e2e before running this suite.",
  );
}
const binarySha256 = hash(fs.readFileSync(binary));
const sourceFiles = [
  "e2e/v5-fixes/downloader/run.mjs",
  "e2e/v5-fixes/downloader/install-fallback.spec.js",
  "e2e/v5-fixes/downloader/orphan-sweep.spec.js",
  "e2e/v5-fixes/downloader/panic-trace.spec.js",
  "e2e/v5-fixes/downloader/cancel-ownership.spec.js",
  "e2e/v5-fixes/downloader/long-path.spec.js",
  "e2e/v5-fixes/downloader/process-watchdog.spec.js",
  "e2e/v5-fixes/downloader/forced-exit-recovery.spec.js",
  "e2e/v5-fixes/downloader/appimage-sweep.spec.js",
  "e2e/v5-fixes/downloader/staging-cap.spec.js",
  "e2e/v5-fixes/downloader/retained-format-stream.spec.js",
  "e2e/v5-fixes/downloader/log-redaction.spec.js",
  "e2e/v5-fixes/downloader/failure-modes.md",
  "src-tauri/src/app_state.rs",
  "src-tauri/src/fs_util.rs",
  "src-tauri/src/staging.rs",
  "src-tauri/vendor/tauri-plugin-updater/src/appimage_install.rs",
  "src-tauri/src/logging.rs",
  "src-tauri/src/downloader.rs",
  "src-tauri/src/downloader/commands.rs",
  "src-tauri/src/downloader/events.rs",
  "src-tauri/src/downloader/exit.rs",
  "src-tauri/src/downloader/prepare.rs",
  "src-tauri/src/downloader/publication.rs",
  "src-tauri/src/downloader/session_owner.rs",
  "src-tauri/src/queue.rs",
];
fs.mkdirSync(artifactRoot, { recursive: true });
const sources = sourceFiles.map((source) => {
  const bytes = fs.readFileSync(path.join(REPO_ROOT, source));
  const copy = path.join(artifactRoot, "sources", source);
  fs.mkdirSync(path.dirname(copy), { recursive: true });
  fs.writeFileSync(copy, bytes);
  return { path: source, sha256: hash(bytes) };
});

const startedAt = new Date().toISOString();

// One wdio launch with its own profile. The spec writes its checks into
// specDir/report.json; the runner folds that into the top-level report.
function runSpec(name, profile, env, specDir, launcher = []) {
  fs.mkdirSync(specDir, { recursive: true });
  const [command, ...args] = [...launcher, process.execPath];
  const result = spawnSyncTree(
    command,
    [
      ...args,
      path.join(REPO_ROOT, "node_modules", "@wdio", "cli", "bin", "wdio.js"),
      "run",
      path.join(REPO_ROOT, "e2e", "wdio.conf.js"),
    ],
    {
      cwd: REPO_ROOT,
      env: {
        ...process.env,
        ...profile.env,
        ROSI_E2E_BINARY: binary,
        ROSI_E2E_DOWNLOADS: profile.downloads,
        ROSI_E2E_XDG_DOWNLOADS: profile.xdgDownloads,
        ROSI_E2E_PROFILE: profile.profileDir,
        ROSI_E2E_SPECS: `${SPEC_DIR}/${name}.spec.js`,
        ROSI_V5_FIX_ARTIFACTS: specDir,
        ...env,
      },
      encoding: "utf8",
      timeout: 300_000,
      maxBuffer: 16 * 1024 * 1024,
    },
  );
  fs.writeFileSync(
    path.join(specDir, "wdio.log"),
    `${result.stdout ?? ""}${result.stderr ?? ""}`,
  );
  let checks = [];
  try {
    checks = JSON.parse(
      fs.readFileSync(path.join(specDir, "report.json"), "utf8"),
    ).checks;
  } catch {}
  const allPassed =
    checks.length > 0 &&
    checks.every((check) => check.invariantPassed === true);
  return {
    name,
    spec: `e2e/v5-fixes/downloader/${name}.spec.js`,
    status: result.status === 0 && allPassed ? "passed" : "failed",
    exitStatus: result.status,
    error: result.error?.message ?? null,
    checks,
    artifacts: path.relative(REPO_ROOT, specDir),
  };
}

function runFixtureTool(binary, args, description) {
  const result = spawnSync(binary, args, {
    encoding: "utf8",
    windowsHide: true,
  });
  if (result.status !== 0) {
    throw new Error(`${description} failed: ${result.stderr || result.error}`);
  }
}

function buildRecoveryMedia(profile) {
  const ffmpeg = process.env.ROSI_E2E_FFMPEG || "ffmpeg";
  const ffprobe =
    process.env.ROSI_E2E_FFPROBE ||
    path.join(
      path.dirname(ffmpeg),
      path.basename(ffmpeg).replace(/ffmpeg/i, "ffprobe"),
    );
  const dir = path.join(profile.profileDir, "recovery-media");
  fs.mkdirSync(dir, { recursive: true });
  const merged = path.join(dir, "complete.mp4");
  const video = path.join(dir, "video.mp4");
  const audio = path.join(dir, "audio.m4a");
  const cover = path.join(dir, "cover.png");
  runFixtureTool(
    ffmpeg,
    [
      "-hide_banner",
      "-loglevel",
      "error",
      "-f",
      "lavfi",
      "-i",
      "testsrc=size=160x120:rate=25:duration=1",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=440:duration=1",
      "-map",
      "0:v:0",
      "-map",
      "1:a:0",
      "-c:v",
      "libx264",
      "-preset",
      "ultrafast",
      "-pix_fmt",
      "yuv420p",
      "-c:a",
      "aac",
      "-shortest",
      "-y",
      merged,
    ],
    "building the merged recovery control",
  );
  runFixtureTool(
    ffmpeg,
    [
      "-hide_banner",
      "-loglevel",
      "error",
      "-i",
      merged,
      "-map",
      "0:v:0",
      "-c:v",
      "copy",
      "-an",
      "-y",
      video,
    ],
    "building the split video stream",
  );
  runFixtureTool(
    ffmpeg,
    [
      "-hide_banner",
      "-loglevel",
      "error",
      "-i",
      merged,
      "-map",
      "0:a:0",
      "-c:a",
      "copy",
      "-vn",
      "-y",
      audio,
    ],
    "building the split audio stream",
  );
  runFixtureTool(
    ffmpeg,
    [
      "-hide_banner",
      "-loglevel",
      "error",
      "-f",
      "lavfi",
      "-i",
      "color=c=red:s=32x32",
      "-frames:v",
      "1",
      "-y",
      cover,
    ],
    "building the matching cover art",
  );
  const probe = spawnSync(
    ffprobe,
    [
      "-v",
      "error",
      "-show_entries",
      "stream=codec_type,codec_name",
      "-of",
      "json",
      merged,
    ],
    { encoding: "utf8", windowsHide: true },
  );
  if (probe.status !== 0) {
    throw new Error(
      `Probing the merged recovery control failed: ${probe.stderr || probe.error}`,
    );
  }
  const streams = JSON.parse(probe.stdout).streams.map(
    ({ codec_type, codec_name }) => ({
      type: codec_type,
      codec: codec_name,
    }),
  );
  if (
    !streams.some(
      (stream) => stream.type === "video" && stream.codec === "h264",
    ) ||
    !streams.some((stream) => stream.type === "audio" && stream.codec === "aac")
  ) {
    throw new Error(
      `Recovery control did not contain H.264/AAC: ${JSON.stringify(streams)}`,
    );
  }
  return { merged, video, audio, cover, streams };
}

// Orphan fixtures must exist before the app starts: the sweep runs once at
// startup and ignores anything planted later.
function plantOrphans(profile) {
  const outside = path.join(profile.profileDir, "outside");
  fs.mkdirSync(outside, { recursive: true });
  const uuid = () => crypto.randomUUID();
  const downloads = profile.downloads;
  const media = buildRecoveryMedia(profile);
  const manifest = {
    downloads,
    outside,
    staleDir: path.join(downloads, `.rosi-download-${uuid()}`),
    staleMediaText: "RECOVERABLE MEDIA BYTES",
    collisionPath: path.join(downloads, "clip (recovered).mp4"),
    collisionText: "PRE-EXISTING USER MEDIA MUST STAY BYTE-IDENTICAL",
    collisionRecoveryName: "clip (recovered 2).mp4",
    partName: path.join(downloads, `.rosi-convert-${uuid()}`),
    pathFile: path.join(downloads, `.rosi-path-7-${uuid()}.txt`),
    freshDir: path.join(downloads, `.rosi-download-${uuid()}`),
    symlink: path.join(downloads, `.rosi-retire-${uuid()}`),
    outsideFile: path.join(outside, "keep.txt"),
    outsideText: "OUTSIDE TARGET MUST NOT CHANGE",
  };
  fs.mkdirSync(manifest.staleDir);
  fs.writeFileSync(
    path.join(manifest.staleDir, "clip.mp4"),
    manifest.staleMediaText,
  );
  fs.writeFileSync(manifest.collisionPath, manifest.collisionText);
  const caption = path.join(
    manifest.staleDir,
    `.rosi-caption-publish-${uuid()}`,
  );
  fs.mkdirSync(caption);
  manifest.caption = {
    name: "Day.one.en.srt",
    bytes: "1\n00:00:00,000 --> 00:00:01,000\nCaption\n",
  };
  fs.writeFileSync(
    path.join(caption, manifest.caption.name),
    manifest.caption.bytes,
  );
  fs.writeFileSync(path.join(caption, "Day.one.fr.srt"), "French");
  fs.writeFileSync(path.join(downloads, "Day.one.fr.srt"), "Occupied");
  fs.writeFileSync(
    path.join(manifest.staleDir, `.rosi-caption-publish-${uuid()}`),
    "Legacy",
  );
  fs.writeFileSync(path.join(manifest.staleDir, "partial.part"), "x");
  // yt-dlp bookkeeping and merge intermediates: discarded, never recovered.
  manifest.intermediateNames = [
    "clip.temp.mp4",
    "clip.mp4.part-Frag2",
    "clip.ytdl",
  ];
  for (const name of manifest.intermediateNames) {
    fs.writeFileSync(path.join(manifest.staleDir, name), "intermediate");
  }
  const addStreamSet = (directory, stem, group, includeMerged = false) => {
    fs.mkdirSync(directory);
    const entries = [
      [`${stem}.f137.mp4`, media.video],
      [`${stem}.f251.m4a`, media.audio],
    ];
    if (includeMerged) entries.push([`${stem}.mp4`, media.merged]);
    for (const [name, source] of entries) {
      fs.copyFileSync(source, path.join(directory, name));
    }
    return entries.map(([name, source]) => ({
      group,
      recoveredName: `${path.parse(name).name} (recovered)${path.extname(name)}`,
      sha256: hash(fs.readFileSync(source)),
    }));
  };

  // The first stale stage has split H.264/AAC streams and matching PNG art.
  manifest.coverDir = path.join(downloads, `.rosi-download-${uuid()}`);
  manifest.formatStreams = addStreamSet(manifest.coverDir, "art", "cover-art");
  fs.copyFileSync(media.cover, path.join(manifest.coverDir, "art.png"));
  manifest.coverArt = {
    recoveredName: "art (recovered).png",
    sha256: hash(fs.readFileSync(media.cover)),
  };
  const corruptMediaBytes = Buffer.from("INCOMPLETE MEDIA HEADER");
  manifest.corruptMergedCandidate = {
    recoveredName: "art (recovered).mp4",
    sha256: hash(corruptMediaBytes),
  };
  fs.writeFileSync(path.join(manifest.coverDir, "art.mp4"), corruptMediaBytes);

  // A second failed merge has the same split streams but no merged sibling.
  manifest.unmergedDir = path.join(downloads, `.rosi-download-${uuid()}`);
  manifest.formatStreams.push(
    ...addStreamSet(manifest.unmergedDir, "song", "unmerged"),
  );

  // A completed, probed merge is a separate control. Recovery preserves its
  // output and source streams rather than relying on a filename stem.
  manifest.mergedDir = path.join(downloads, `.rosi-download-${uuid()}`);
  manifest.formatStreams.push(
    ...addStreamSet(manifest.mergedDir, "complete", "merged", true),
  );
  manifest.mergedProbe = media.streams;

  // First-use one-time destination: its path is absent from settings,
  // Activity, and Queue. The durable registration is the only discovery path.
  manifest.oneTimeFolder = path.join(profile.home, "Ask Every Time");
  fs.mkdirSync(manifest.oneTimeFolder, { recursive: true });
  manifest.oneTimeStage = path.join(
    manifest.oneTimeFolder,
    `.rosi-download-${uuid()}`,
  );
  fs.mkdirSync(manifest.oneTimeStage);
  const oneTimeMedia = path.join(manifest.oneTimeStage, "first-use.mp4");
  fs.copyFileSync(media.merged, oneTimeMedia);
  manifest.oneTimeMedia = {
    recoveredName: "first-use (recovered).mp4",
    sha256: hash(fs.readFileSync(media.merged)),
  };
  manifest.secondOneTimeStage = path.join(
    manifest.oneTimeFolder,
    `.rosi-download-${uuid()}`,
  );
  fs.mkdirSync(manifest.secondOneTimeStage);
  fs.copyFileSync(
    media.video,
    path.join(manifest.secondOneTimeStage, "second-use.f137.mp4"),
  );
  manifest.secondOneTimeMedia = {
    recoveredName: "second-use.f137 (recovered).mp4",
    sha256: hash(fs.readFileSync(media.video)),
  };
  const recoveryDirectory = path.join(profile.dataDir, "staging-recovery");
  fs.mkdirSync(recoveryDirectory, { recursive: true });
  manifest.recoveryMarker = path.join(
    recoveryDirectory,
    `.rosi-stage-${uuid()}.json`,
  );
  fs.writeFileSync(
    manifest.recoveryMarker,
    JSON.stringify({ version: 1, stagePath: manifest.oneTimeStage }),
  );
  manifest.secondRecoveryMarker = path.join(
    recoveryDirectory,
    `.rosi-stage-${uuid()}.json`,
  );
  fs.writeFileSync(
    manifest.secondRecoveryMarker,
    JSON.stringify({ version: 1, stagePath: manifest.secondOneTimeStage }),
  );
  manifest.invalidRecoveryMarker = path.join(
    recoveryDirectory,
    `.rosi-stage-${uuid()}.json`,
  );
  const disallowedRoot =
    process.platform === "win32"
      ? process.env.SystemRoot || "C:\\Windows"
      : "/etc";
  fs.writeFileSync(
    manifest.invalidRecoveryMarker,
    JSON.stringify({
      version: 1,
      stagePath: path.join(disallowedRoot, `.rosi-download-${uuid()}`),
    }),
  );
  manifest.corruptRecoveryMarker = path.join(
    recoveryDirectory,
    `.rosi-stage-${uuid()}.json`,
  );
  fs.writeFileSync(manifest.corruptRecoveryMarker, "{not valid JSON");
  manifest.oversizedRecoveryMarker = path.join(
    recoveryDirectory,
    `.rosi-stage-${uuid()}.json`,
  );
  fs.writeFileSync(
    manifest.oversizedRecoveryMarker,
    JSON.stringify({
      version: 1,
      stagePath: manifest.oneTimeStage,
      padding: "x".repeat(5000),
    }),
  );
  manifest.nonFileRecoveryMarker = path.join(
    recoveryDirectory,
    `.rosi-stage-${uuid()}.json`,
  );
  fs.mkdirSync(manifest.nonFileRecoveryMarker);
  // Download folders absent at launch, as an unplugged drive would be. The app
  // must not create them, and their records must follow the 30-day rule.
  const DAY_MS = 86_400_000;
  const unpluggedRecent = path.join(profile.home, "Unplugged Drive Recent");
  const unpluggedOld = path.join(profile.home, "Unplugged Drive Old");
  manifest.missingFolders = [unpluggedRecent, unpluggedOld];
  const recentRecordTime = new Date(Date.now() - 2 * DAY_MS);
  const expiredRecordTime = new Date(Date.now() - 45 * DAY_MS);
  const writeRecord = (contents, mtime = recentRecordTime) => {
    const marker = path.join(recoveryDirectory, `.rosi-stage-${uuid()}.json`);
    fs.writeFileSync(marker, contents);
    fs.utimesSync(marker, mtime, mtime);
    return marker;
  };
  const recordFor = (stagePath, version = 1) =>
    JSON.stringify({ version, stagePath });
  manifest.missingRecentStage = path.join(
    unpluggedRecent,
    `.rosi-download-${uuid()}`,
  );
  manifest.missingRecentRecord = writeRecord(
    recordFor(manifest.missingRecentStage),
  );
  manifest.missingOldStage = path.join(
    unpluggedOld,
    `.rosi-download-${uuid()}`,
  );
  manifest.missingOldRecord = writeRecord(
    recordFor(manifest.missingOldStage),
    expiredRecordTime,
  );
  // A stage that is gone from a download folder that still exists.
  manifest.goneStage = path.join(downloads, `.rosi-download-${uuid()}`);
  manifest.goneStageRecord = writeRecord(
    recordFor(manifest.goneStage),
    expiredRecordTime,
  );
  manifest.uncertainRecord = writeRecord(recordFor(manifest.goneStage));
  const mount = path.join(profile.home, "Temporary mount");
  const original = mount + "-away";
  const stagePath = path.join(mount, `.rosi-download-${uuid()}`);
  fs.mkdirSync(stagePath, { recursive: true });
  fs.copyFileSync(media.merged, path.join(stagePath, "drive.mp4"));
  const { dev, ino } = fs.statSync(mount, { bigint: true });
  const parentIdentity = `${dev}:${ino}`;
  const marker = writeRecord(
    JSON.stringify({ version: 1, stagePath, parentIdentity }),
  );
  manifest.drive = {
    mount,
    original,
    marker,
    stagePath,
    hash: hash(fs.readFileSync(media.merged)),
  };
  fs.renameSync(mount, original);
  fs.mkdirSync(mount);
  // Never-recoverable records. Each one must be removed at launch.
  manifest.wrongVersionRecord = writeRecord(
    recordFor(manifest.oneTimeStage, 0),
  );
  // Written by a newer ROSI: this build must keep it intact.
  manifest.newerVersionRecord = writeRecord(
    recordFor(path.join(downloads, `.rosi-download-${uuid()}`), 2),
  );
  manifest.relativeRecord = writeRecord(
    recordFor(path.join("relative", `.rosi-download-${uuid()}`)),
  );
  manifest.invalidNameRecord = writeRecord(
    recordFor(path.join(downloads, ".rosi-download-not-a-uuid")),
  );
  manifest.emptyRecord = writeRecord("");
  manifest.expiredInvalidRecord = writeRecord(
    recordFor(path.join(disallowedRoot, `.rosi-download-${uuid()}`)),
    expiredRecordTime,
  );
  // Leftovers in a folder that only recorded activity points at.
  manifest.recordedFolder = path.join(profile.home, "Videos", "rosi-preset");
  fs.mkdirSync(manifest.recordedFolder, { recursive: true });
  manifest.recordedStaleDir = path.join(
    manifest.recordedFolder,
    `.rosi-download-${uuid()}`,
  );
  fs.mkdirSync(manifest.recordedStaleDir);
  fs.writeFileSync(path.join(manifest.recordedStaleDir, "x.part"), "x");
  manifest.probeFile = path.join(downloads, `.rosi-probe-${uuid()}`);
  fs.writeFileSync(manifest.probeFile, "");
  fs.writeFileSync(
    path.join(profile.dataDir, "download-activity.json"),
    JSON.stringify({
      schemaVersion: 1,
      items: [
        {
          id: "sweep-recorded-folder",
          sessionId: 1,
          owner: "manual",
          outcome: "failed",
          statusMessage: "Failed",
          url: "https://video.invalid/recorded",
          request: { outputPath: manifest.recordedFolder },
          startedAt: 1,
          completedAt: 2,
        },
      ],
    }),
  );
  fs.mkdirSync(manifest.partName);
  fs.writeFileSync(manifest.pathFile, "/tmp/ignored\n");
  fs.mkdirSync(manifest.freshDir);
  fs.writeFileSync(manifest.outsideFile, manifest.outsideText);
  fs.symlinkSync(outside, manifest.symlink);
  const twoDaysAgo = new Date(Date.now() - 2 * 86_400_000);
  for (const target of [
    manifest.staleDir,
    manifest.coverDir,
    manifest.unmergedDir,
    manifest.mergedDir,
    manifest.recordedStaleDir,
    manifest.probeFile,
    manifest.partName,
    manifest.pathFile,
    manifest.symlink,
  ]) {
    fs.lutimesSync(target, twoDaysAgo, twoDaysAgo);
  }
  const manifestPath = path.join(profile.profileDir, "orphan-manifest.json");
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
  return manifestPath;
}

// The recovery-record cap is 32 (MAX_REGISTERED_STAGES in staging.rs). Plant
// exactly that many valid recent records for folders that are absent, as an
// unplugged drive would be. Startup keeps them, and a later download must still
// run with an unregistered stage.
function plantStagingCap(profile) {
  const uuid = () => crypto.randomUUID();
  const recoveryDirectory = path.join(profile.dataDir, "staging-recovery");
  fs.mkdirSync(recoveryDirectory, { recursive: true });
  const records = [];
  const missingFolders = [];
  for (let index = 0; index < 32; index += 1) {
    const folder = path.join(
      profile.home,
      "Cap Recovery Missing",
      `folder-${index}`,
    );
    const stage = path.join(folder, `.rosi-download-${uuid()}`);
    const marker = path.join(recoveryDirectory, `.rosi-stage-${uuid()}.json`);
    fs.writeFileSync(marker, JSON.stringify({ version: 1, stagePath: stage }));
    records.push(marker);
    missingFolders.push(folder);
  }
  const manifestPath = path.join(
    profile.profileDir,
    "staging-cap-manifest.json",
  );
  fs.writeFileSync(
    manifestPath,
    JSON.stringify({ records, missingFolders }, null, 2),
  );
  return manifestPath;
}

// The exFAT image lives under the profile home: ROSI accepts download folders
// under the home folder (or /Volumes on macOS), and this mount is the only
// place the spec writes to.
function withExFatMount(profile, action) {
  const image = path.join(profile.profileDir, "rosi-exfat.dmg");
  const mount = path.join(profile.home, "exfat-mount");
  fs.mkdirSync(mount, { recursive: true });
  const created = spawnSync("hdiutil", [
    "create",
    "-size",
    "64m",
    "-fs",
    "ExFAT",
    "-volname",
    "ROSIEXFAT",
    image,
  ]);
  if (created.status !== 0) {
    throw new Error(`hdiutil create failed: ${created.stderr}`);
  }
  let attached = false;
  try {
    const attach = spawnSync("hdiutil", [
      "attach",
      "-nobrowse",
      "-mountpoint",
      mount,
      image,
    ]);
    if (attach.status !== 0) {
      throw new Error(`hdiutil attach failed: ${attach.stderr}`);
    }
    attached = true;
    return action(mount);
  } finally {
    if (attached) {
      const detach = spawnSync("hdiutil", ["detach", mount, "-force"], {
        encoding: "utf8",
      });
      if (detach.status !== 0) {
        console.error(`hdiutil detach failed: ${detach.stderr}`);
        process.exitCode = 1;
      }
    }
    fs.rmSync(image, { force: true });
  }
}

// A host ELF and a Type 1 ISO volume with a bounded root directory, as in
// the vendored installer's fixture. These files are validated, never launched.
function recoveryImage(suffix) {
  const image = Buffer.alloc(19 * 2048);
  image.set([127, 69, 76, 70, 2, 1, 1, 0, 65, 73, 1]);
  image.writeUInt16LE(3, 16);
  image.writeUInt16LE(process.arch === "arm64" ? 183 : 62, 18);
  image.writeUInt32LE(1, 20);
  image.writeBigUInt64LE(0x400100n, 24);
  image.writeBigUInt64LE(64n, 32);
  image.writeUInt16LE(64, 52);
  image.writeUInt16LE(56, 54);
  image.writeUInt16LE(1, 56);
  image.writeUInt32LE(1, 64);
  image.writeUInt32LE(5, 68);
  image.writeBigUInt64LE(0x400000n, 80);
  for (const offset of [96, 104, 112]) image.writeBigUInt64LE(4096n, offset);
  image[1000] = suffix;
  const both = (value, offset) => {
    image.writeUInt32LE(value, offset);
    image.writeUInt32BE(value, offset + 4);
  };
  const root = (offset, id) => {
    image[offset] = 34;
    both(18, offset + 2);
    both(2048, offset + 10);
    image[offset + 25] = 2;
    image[offset + 32] = 1;
    image[offset + 33] = id;
  };
  const pvd = 16 * 2048;
  image.set([1, 67, 68, 48, 48, 49, 1], pvd);
  both(19, pvd + 80);
  image.writeUInt16LE(2048, pvd + 128);
  image.writeUInt16BE(2048, pvd + 130);
  root(pvd + 156, 0);
  image.set([255, 67, 68, 48, 48, 49, 1], 17 * 2048);
  root(18 * 2048, 0);
  root(18 * 2048 + 34, 1);
  return image;
}

// AppImage update roots for the C6 sweep (src-tauri/src/staging.rs). The
// profile's XDG_CACHE_HOME is absolute, and APPIMAGE and TMPDIR point into
// the profile, so the sweep never reads or removes anything on the host.
// Each planted directory is named after the sweep rules: the stale and newest
// copies are candidates, the others must survive.
function plantAppImageRoots(profile) {
  const appimageRoot = path.join(profile.profileDir, "appimage-root");
  const cacheRoot = path.join(profile.profileDir, "cache");
  const tempRoot = path.join(profile.profileDir, "tmp");
  for (const dir of [appimageRoot, cacheRoot, tempRoot]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  const twoDaysAgo = new Date(Date.now() - 2 * 86_400_000);
  const anHourAgo = new Date(Date.now() - 3_600_000);
  const manifest = {
    appImage: path.join(appimageRoot, "ROSI.AppImage"),
    tempRoot,
    stale: path.join(appimageRoot, ".tauri-appimage-update-900001-1"),
    newest: path.join(appimageRoot, ".tauri-appimage-update-900002-1"),
    unexpected: path.join(cacheRoot, ".tauri-appimage-update-900003-1"),
    symlink: path.join(cacheRoot, ".tauri-appimage-update-900004-1"),
    symlinkTarget: path.join(profile.profileDir, "symlink-target"),
    nonNumeric: path.join(cacheRoot, ".tauri-appimage-update-pid-1"),
    // Interrupted-write stage files. Only the one beside the AppImage and
    // owned by this user may go. The own-pid case is not planted: the app pid
    // is not known before launch.
    stageStale: path.join(appimageRoot, ".tauri-appimage-stage-900010-1"),
    stageSymlink: path.join(appimageRoot, ".tauri-appimage-stage-900013-1"),
    stageSymlinkTarget: path.join(profile.profileDir, "stage-symlink-target"),
    stageDirectory: path.join(appimageRoot, ".tauri-appimage-stage-900014-1"),
    stageMalformed: [
      path.join(appimageRoot, ".tauri-appimage-stage-pid-1"),
      path.join(appimageRoot, ".tauri-appimage-stage-900011-x"),
      path.join(appimageRoot, ".tauri-appimage-stage-900012-1.part"),
    ],
    stageOutside: [
      path.join(cacheRoot, ".tauri-appimage-stage-900015-1"),
      path.join(tempRoot, ".tauri-appimage-stage-900016-1"),
    ],
  };
  const capture = (dir, bytes, install = manifest.appImage) => {
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, "current_app.AppImage"), bytes, {
      mode: 0o755,
    });
    if (install)
      fs.writeFileSync(
        path.join(dir, "recovery.complete"),
        bytes.length + "\n" + install,
      );
  };
  const good = recoveryImage(2);
  fs.writeFileSync(manifest.appImage, recoveryImage(3), { mode: 0o755 });
  capture(manifest.stale, recoveryImage(1));
  fs.lutimesSync(manifest.stale, twoDaysAgo, twoDaysAgo);
  capture(manifest.newest, good);
  fs.lutimesSync(manifest.newest, anHourAgo, anHourAgo);
  manifest.newestSha256 = hash(good);
  const interrupted = (pid) =>
    path.join(cacheRoot, ".tauri-appimage-update-" + pid + "-1");
  fs.mkdirSync(interrupted(900005));
  fs.mkdirSync(interrupted(900006));
  fs.writeFileSync(path.join(interrupted(900006), "next_app.AppImage"), good);
  capture(interrupted(900007), good.subarray(0, 64), null);
  capture(interrupted(900008), Buffer.alloc(good.length));
  capture(interrupted(900009), good, manifest.appImage + ".other");
  capture(interrupted(900017), good, null);
  manifest.ambiguous = [interrupted(900009), interrupted(900017)];
  fs.mkdirSync(manifest.unexpected);
  fs.writeFileSync(path.join(manifest.unexpected, "next_app.AppImage"), "X");
  fs.writeFileSync(path.join(manifest.unexpected, "user-notes.txt"), "keep me");
  fs.lutimesSync(manifest.unexpected, twoDaysAgo, twoDaysAgo);
  fs.mkdirSync(manifest.symlinkTarget);
  fs.writeFileSync(
    path.join(manifest.symlinkTarget, "current_app.AppImage"),
    "LINKED",
  );
  fs.symlinkSync(manifest.symlinkTarget, manifest.symlink);
  fs.mkdirSync(manifest.nonNumeric);
  fs.writeFileSync(
    path.join(manifest.nonNumeric, "current_app.AppImage"),
    "PID",
  );
  fs.lutimesSync(manifest.nonNumeric, twoDaysAgo, twoDaysAgo);
  fs.writeFileSync(manifest.stageStale, "STALE-STAGE");
  fs.writeFileSync(manifest.stageSymlinkTarget, "LINKED-STAGE");
  fs.symlinkSync(manifest.stageSymlinkTarget, manifest.stageSymlink);
  fs.mkdirSync(manifest.stageDirectory);
  fs.writeFileSync(path.join(manifest.stageDirectory, "inside.bin"), "KEEP");
  for (const file of [...manifest.stageMalformed, ...manifest.stageOutside]) {
    fs.writeFileSync(file, "KEEP");
  }
  const manifestPath = path.join(profile.profileDir, "appimage-manifest.json");
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
  return manifestPath;
}

const cases = [];
const skipped = [];
const runnerProfiles = [];
const onMac = process.platform === "darwin";
const suppliedMount = process.env.ROSI_V5_FIX_EXFAT_MOUNT || "";
const dirFor = (name) => path.join(artifactRoot, "specs", name);

try {
  // install-fallback: macOS builds its own exFAT image; elsewhere it needs a
  // mount supplied through ROSI_V5_FIX_EXFAT_MOUNT, otherwise it is skipped.
  if (onMac) {
    const profile = createE2eProfile();
    runnerProfiles.push(profile);
    cases.push(
      withExFatMount(profile, (mount) =>
        runSpec(
          "install-fallback",
          profile,
          {
            ROSI_V5_FIX_EXFAT_MOUNT: mount,
          },
          dirFor("install-fallback"),
        ),
      ),
    );
  } else if (suppliedMount) {
    const profile = createE2eProfile();
    runnerProfiles.push(profile);
    cases.push(
      runSpec(
        "install-fallback",
        profile,
        {
          ROSI_V5_FIX_EXFAT_MOUNT: suppliedMount,
        },
        dirFor("install-fallback"),
      ),
    );
  } else {
    skipped.push({
      name: "install-fallback",
      spec: `e2e/v5-fixes/downloader/install-fallback.spec.js`,
      status: "skipped",
      reason: `platform: ${process.platform} needs ROSI_V5_FIX_EXFAT_MOUNT (an exFAT mount) to run`,
    });
  }

  const orphanProfile = createE2eProfile();
  runnerProfiles.push(orphanProfile);
  const manifestPath = plantOrphans(orphanProfile);
  cases.push(
    runSpec(
      "orphan-sweep",
      orphanProfile,
      {
        ROSI_V5_FIX_ORPHAN_MANIFEST: manifestPath,
      },
      dirFor("orphan-sweep"),
    ),
  );

  const { drive } = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  fs.rmdirSync(drive.mount);
  fs.renameSync(drive.original, drive.mount);
  const remounted = runSpec(
    "orphan-sweep",
    orphanProfile,
    { ROSI_V5_FIX_ORPHAN_MANIFEST: manifestPath, ROSI_ORPHAN_REMOUNTED: "1" },
    dirFor("orphan-remount"),
  );
  cases.push({ ...remounted, name: "orphan-remount" });

  const panicProfile = createE2eProfile();
  runnerProfiles.push(panicProfile);
  cases.push(runSpec("panic-trace", panicProfile, {}, dirFor("panic-trace")));

  const capProfile = createE2eProfile();
  runnerProfiles.push(capProfile);
  const capManifestPath = plantStagingCap(capProfile);
  cases.push(
    runSpec(
      "staging-cap",
      capProfile,
      {
        ROSI_V5_FIX_STAGING_CAP_MANIFEST: capManifestPath,
      },
      dirFor("staging-cap"),
    ),
  );

  const redactionProfile = createE2eProfile();
  runnerProfiles.push(redactionProfile);
  cases.push(
    runSpec("log-redaction", redactionProfile, {}, dirFor("log-redaction")),
  );

  const retainedProfile = createE2eProfile();
  runnerProfiles.push(retainedProfile);
  cases.push(
    runSpec(
      "retained-format-stream",
      retainedProfile,
      {},
      dirFor("retained-format-stream"),
    ),
  );

  const cancelProfile = createE2eProfile();
  runnerProfiles.push(cancelProfile);
  cases.push(
    runSpec("cancel-ownership", cancelProfile, {}, dirFor("cancel-ownership")),
  );

  const longPathProfile = createE2eProfile();
  runnerProfiles.push(longPathProfile);
  cases.push(runSpec("long-path", longPathProfile, {}, dirFor("long-path")));

  // appimage-sweep (C6): Linux only. The sweep is compiled for Linux, so the
  // case is skipped elsewhere and needs an allowance in e2e/suites.json.
  if (process.platform === "linux") {
    const sweepProfile = createE2eProfile();
    runnerProfiles.push(sweepProfile);
    const manifestPath = plantAppImageRoots(sweepProfile);
    cases.push(
      runSpec(
        "appimage-sweep",
        sweepProfile,
        {
          ROSI_APPIMAGE_MANIFEST: manifestPath,
          APPIMAGE: path.join(
            sweepProfile.profileDir,
            "appimage-root",
            "ROSI.AppImage",
          ),
          TMPDIR: path.join(sweepProfile.profileDir, "tmp"),
        },
        dirFor("appimage-sweep"),
      ),
    );
  } else {
    skipped.push({
      name: "appimage-sweep",
      spec: "e2e/v5-fixes/downloader/appimage-sweep.spec.js",
      status: "skipped",
      reason: `platform: ${process.platform}; the AppImage backup sweep is compiled for Linux only (src-tauri/src/staging.rs)`,
    });
  }
} finally {
  // cleanupProfile retries and never throws, so a Windows EBUSY cannot stop
  // the report below from being written.
  for (const profile of runnerProfiles) cleanupProfile(profile.profileDir);
}

// process-watchdog (A8): POSIX only. The app is started by a WebDriver spec
// that begins one slow download and writes a handshake. This runner then
// SIGKILLs ROSI itself (the parent of the watchdog child), so the watchdog sees
// its pipe close and must end yt-dlp's process group. Every verdict below is
// the runner's, read from `ps`; the spec's own result is not used.
const WATCHDOG_ARG = "--rosi-process-watchdog";
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function processTable() {
  const result = spawnSync("ps", ["-axo", "pid=,ppid=,pgid=,stat=,command="], {
    encoding: "utf8",
    timeout: 10_000,
  });
  if (result.error || result.status !== 0) {
    throw new Error(
      `ps failed: ${result.error?.message ?? result.stderr ?? result.status}`,
    );
  }
  return result.stdout.split("\n").flatMap((line) => {
    const match = line.trim().match(/^(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/);
    return match
      ? [
          {
            pid: Number(match[1]),
            ppid: Number(match[2]),
            pgid: Number(match[3]),
            stat: match[4],
            command: match[5],
          },
        ]
      : [];
  });
}

// A zombie has exited and is only waiting to be reaped, so it is not running.
const isRunning = (row) => !row.stat.startsWith("Z");

async function pollUntil(predicate, timeoutMs, intervalMs = 100) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = predicate();
    if (value) return value;
    if (Date.now() > deadline) return null;
    await sleep(intervalMs);
  }
}

async function runWatchdogCase() {
  const name = "process-watchdog";
  const specDir = dirFor(name);
  fs.mkdirSync(specDir, { recursive: true });
  const profile = createE2eProfile();
  const bytes = deterministicBytes(2 * 1024 * 1024, "process-watchdog");
  const server = await startMediaServer({
    "/watchdog-slow.mp4": { body: bytes, slow: true },
  });
  const mediaUrl = `${server.baseUrl}/watchdog-slow.mp4`;
  const handshakePath = path.join(specDir, "handshake.json");
  const killDonePath = path.join(specDir, "kill-done");
  const queuedUrl = `${server.baseUrl}/watchdog-queued.mp4`;
  const checks = [];
  const record = (check, details) => checks.push({ name: check, ...details });
  let recovery = null;
  let crash = null;
  let child = null;
  let wdioOutput = "";
  let childExit = null;
  try {
    child = spawn(
      process.execPath,
      [
        path.join(REPO_ROOT, "node_modules", "@wdio", "cli", "bin", "wdio.js"),
        "run",
        path.join(REPO_ROOT, "e2e", "wdio.conf.js"),
      ],
      {
        cwd: REPO_ROOT,
        // Own process group, so the runner can stop the whole WebDriver tree.
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
        env: {
          ...process.env,
          ...profile.env,
          ROSI_E2E_BINARY: binary,
          ROSI_E2E_DOWNLOADS: profile.downloads,
          ROSI_E2E_XDG_DOWNLOADS: profile.xdgDownloads,
          ROSI_E2E_PROFILE: profile.profileDir,
          ROSI_E2E_SPECS: `${SPEC_DIR}/${name}.spec.js`,
          ROSI_V5_FIX_ARTIFACTS: specDir,
          ROSI_WATCHDOG_URL: mediaUrl,
          ROSI_WATCHDOG_QUEUED_URL: queuedUrl,
          ROSI_WATCHDOG_HANDSHAKE: handshakePath,
          ROSI_WATCHDOG_KILL_DONE: killDonePath,
        },
      },
    );
    child.stdout.on("data", (chunk) => {
      wdioOutput += chunk;
    });
    child.stderr.on("data", (chunk) => {
      wdioOutput += chunk;
    });
    child.on("exit", (code, signal) => {
      childExit = { code, signal };
    });

    const handshakeReady = await pollUntil(
      () => fs.existsSync(handshakePath),
      180_000,
      250,
    );
    record("download started under the app", {
      invariantPassed: handshakeReady === true,
      sessionId: handshakeReady
        ? JSON.parse(fs.readFileSync(handshakePath, "utf8")).sessionId
        : null,
    });
    if (!handshakeReady) throw new Error("the spec never started a download");

    // Wait until yt-dlp is downloading: it is a group leader with the URL on
    // its command line, a child of the ROSI process, and has requested the file.
    const found = await pollUntil(() => {
      const table = processTable();
      const watchdog = table.find(
        (row) => row.command.includes(WATCHDOG_ARG) && isRunning(row),
      );
      const ytdlp = table.find(
        (row) =>
          row.command.includes("/watchdog-slow.mp4") &&
          isRunning(row) &&
          row.pgid === row.pid,
      );
      const requested = server.requests.some(
        (request) => request.path === "/watchdog-slow.mp4",
      );
      return watchdog && ytdlp && requested ? { table, watchdog, ytdlp } : null;
    }, 120_000);
    if (!found) {
      throw new Error(
        "no yt-dlp process group with a registered watchdog appeared within 120 s",
      );
    }
    const { table, watchdog, ytdlp } = found;
    const rosi = table.find((row) => row.pid === watchdog.ppid);
    record("watchdog is a child of the ROSI app", {
      invariantPassed:
        rosi !== undefined && rosi.command.includes(binary) && isRunning(rosi),
      watchdogPid: watchdog.pid,
      rosiPid: watchdog.ppid,
    });
    record("yt-dlp leads its own process group under ROSI", {
      invariantPassed: ytdlp.ppid === watchdog.ppid && ytdlp.pgid === ytdlp.pid,
      ytdlpPid: ytdlp.pid,
      pgid: ytdlp.pgid,
    });
    // A playlist entry that finished before the crash sits in the live stage.
    const records = path.join(profile.dataDir, "staging-recovery");
    const markers = fs.readdirSync(records);
    if (markers.length !== 1) {
      throw new Error(`expected one stage record, found ${markers.length}`);
    }
    const marker = path.join(records, markers[0]);
    const stage = JSON.parse(fs.readFileSync(marker, "utf8")).stagePath;
    const finished = deterministicBytes(64 * 1024, "forced-exit-finished");
    fs.writeFileSync(path.join(stage, "finished.mp4"), finished);
    crash = { marker, stage, queuedUrl, finishedSha256: hash(finished) };
    const killedAt = Date.now();
    process.kill(watchdog.ppid, "SIGKILL");
    const groupMembers = (rows) =>
      rows.filter((row) => row.pgid === ytdlp.pgid && isRunning(row));
    const ended = await pollUntil(() => {
      const rows = processTable();
      return groupMembers(rows).length === 0 &&
        !rows.some((row) => row.pid === watchdog.pid && isRunning(row))
        ? rows
        : null;
    }, 15_000);
    const survivors = groupMembers(ended ?? processTable()).map((row) => ({
      pid: row.pid,
      command: row.command.slice(0, 160),
    }));
    if (survivors.length > 0) {
      // Leave nothing running behind the failed check.
      try {
        process.kill(-ytdlp.pgid, "SIGKILL");
      } catch {}
    }
    record("SIGKILL to ROSI ends the registered yt-dlp group", {
      invariantPassed: survivors.length === 0,
      elapsedMs: Date.now() - killedAt,
      survivors,
    });
    record("watchdog exits after ROSI is gone", {
      invariantPassed: !processTable().some(
        (row) => row.pid === watchdog.pid && isRunning(row),
      ),
    });
    record("interrupted download leaves no finished file", {
      invariantPassed: !fs.existsSync(
        path.join(profile.downloads, "watchdog-slow.mp4"),
      ),
    });
    record("the killed session left its stage and record behind", {
      invariantPassed: fs.existsSync(marker) && fs.existsSync(stage),
      stageFiles: fs.readdirSync(stage).sort(),
      lockFile: fs.existsSync(path.join(profile.dataDir, ".rosi-profile.lock")),
    });
    // A finished child's group is unregistered and never signalled later. The
    // registered set lives only inside the watchdog, so no outside observation
    // can show it. Recorded as unproven: it is not in `checks`.
  } catch (error) {
    record("case ran to completion", {
      invariantPassed: false,
      reason: error instanceof Error ? error.message : String(error),
    });
  } finally {
    fs.writeFileSync(killDonePath, "done\n");
    if (child) {
      const exited = await pollUntil(() => childExit, 60_000, 250);
      if (!exited) killProcessTree(child.pid);
    }
    await server.close();
    fs.writeFileSync(path.join(specDir, "wdio.log"), wdioOutput);
    if (crash) {
      const manifest = path.join(profile.profileDir, "forced-exit.json");
      fs.writeFileSync(manifest, JSON.stringify(crash));
      recovery = runSpec(
        "forced-exit-recovery",
        profile,
        { ROSI_FORCED_EXIT_MANIFEST: manifest },
        dirFor("forced-exit-recovery"),
        process.platform === "linux" ? ["dbus-run-session", "--"] : [],
      );
    }
    cleanupProfile(profile.profileDir);
  }
  const status =
    checks.length > 0 && checks.every((check) => check.invariantPassed === true)
      ? "passed"
      : "failed";
  const watchdogCase = {
    name,
    spec: `e2e/v5-fixes/downloader/${name}.spec.js`,
    status,
    exitStatus: childExit?.code ?? null,
    error: null,
    checks,
    artifacts: path.relative(REPO_ROOT, specDir),
  };
  return recovery ? [watchdogCase, recovery] : [watchdogCase];
}

if (process.platform === "win32") {
  skipped.push({
    name: "process-watchdog",
    spec: "e2e/v5-fixes/downloader/process-watchdog.spec.js",
    status: "skipped",
    reason:
      "platform: win32; the process watchdog is POSIX only (src-tauri/src/process_watchdog.rs). Windows children use Job Objects, which this case does not cover",
  });
  skipped.push({
    name: "forced-exit-recovery",
    spec: "e2e/v5-fixes/downloader/forced-exit-recovery.spec.js",
    status: "skipped",
    reason:
      "platform: win32; the case continues from the POSIX process-watchdog case",
  });
} else {
  cases.push(...(await runWatchdogCase()));
}

const allCases = [...cases, ...skipped];
const body = {
  suite: "v5-fixes-downloader",
  schemaVersion: 1,
  commit: gitCommit(),
  version: JSON.parse(
    fs.readFileSync(path.join(REPO_ROOT, "package.json"), "utf8"),
  ).version,
  startedAt,
  finishedAt: new Date().toISOString(),
  platform: process.platform,
  arch: process.arch,
  binarySha256,
  sources,
  cases: allCases,
  passed:
    cases.length > 0 &&
    cases.every((entry) => entry.status === "passed") &&
    skipped.every((entry) => entry.reason),
};
const report = { ...body, reportSha256: hash(JSON.stringify(body, null, 2)) };
fs.writeFileSync(
  path.join(artifactRoot, "report.json"),
  `${JSON.stringify(report, null, 2)}\n`,
);
console.log(
  `V5 downloader evidence: ${path.relative(REPO_ROOT, path.join(artifactRoot, "report.json"))}`,
);
if (!report.passed) process.exitCode = 1;
