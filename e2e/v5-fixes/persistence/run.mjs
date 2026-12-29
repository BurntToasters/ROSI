import { e2eBinaryIsFresh } from "../../../scripts/e2e/build.js";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import {
  createE2eProfile,
  e2eBinaryPath,
  REPO_ROOT,
} from "../../helpers/profile.js";
import { cleanupProfile, gitCommit } from "../../../scripts/e2e/common.js";
import { spawnSyncTree } from "../../../scripts/e2e/process-tree.js";

// The gate sets ROSI_E2E_ARTIFACT_DIR and ROSI_E2E_BINARY; standalone runs use
// the defaults.
const ownedRoot = path.resolve(
  REPO_ROOT,
  process.env.ROSI_E2E_ARTIFACT_DIR ??
    path.join("e2e", "artifacts", "v5-fixes-persistence"),
);
const artifactRoot = path.resolve(
  REPO_ROOT,
  process.env.ROSI_PERSISTENCE_ARTIFACT_ROOT ||
    path.join(
      ownedRoot,
      `${new Date().toISOString().replaceAll(":", "-")}-${process.pid}`,
    ),
);
if (!artifactRoot.startsWith(`${ownedRoot}${path.sep}`)) {
  throw new Error(
    "Persistence artifacts must use a new child directory under the v5-fixes persistence artifact directory.",
  );
}
const binary = process.env.ROSI_E2E_BINARY ?? e2eBinaryPath();
if (!e2eBinaryIsFresh(binary)) {
  throw new Error(
    "Build a fresh E2E binary with npm run test:e2e before running these probes.",
  );
}
const binarySha256 = crypto
  .createHash("sha256")
  .update(fs.readFileSync(binary))
  .digest("hex");
const startedAt = new Date().toISOString();
fs.mkdirSync(artifactRoot, { recursive: true });

const sha256 = (file) => {
  if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) return null;
  return crypto
    .createHash("sha256")
    .update(fs.readFileSync(file))
    .digest("hex");
};
const hashProfile = (dataDir) =>
  Object.fromEntries(
    fs
      .readdirSync(dataDir)
      .sort()
      .map((name) => [name, sha256(path.join(dataDir, name))]),
  );

const itemA = "https://persistence.invalid/a.mp4";
const itemD = "https://persistence.invalid/d.mp4";
const itemE = "https://persistence.invalid/e.mp4";
const dupUrl = "https://persistence.invalid/dup.mp4";
const legacyQueue = [
  { id: "legacy-a", url: itemA, status: "pending", addedAt: 1 },
];
const seeds = {
  "stats-damaged": (dir) =>
    fs.writeFileSync(
      path.join(dir, "download-stats.json"),
      '{"totalDownloads":',
    ),
  "stats-unreadable": (dir) =>
    fs.mkdirSync(path.join(dir, "download-stats.json")),
  "stats-newer-schema": (dir) =>
    fs.writeFileSync(
      path.join(dir, "download-stats.json"),
      JSON.stringify({ schemaVersion: 2, totalDownloads: 3 }),
    ),
  "stats-legacy-object": (dir) =>
    fs.writeFileSync(
      path.join(dir, "download-stats.json"),
      JSON.stringify({ totalDownloads: 7, successfulDownloads: 7 }),
    ),
  "activity-damaged": (dir) =>
    fs.writeFileSync(path.join(dir, "download-activity.json"), "[{"),
  "activity-unreadable": (dir) =>
    fs.mkdirSync(path.join(dir, "download-activity.json")),
  "activity-initial-read-unavailable": (dir) =>
    fs.mkdirSync(path.join(dir, "download-activity.json")),
  "activity-newer-schema": (dir) =>
    fs.writeFileSync(
      path.join(dir, "download-activity.json"),
      JSON.stringify({ schemaVersion: 2, items: [] }),
    ),
  "activity-legacy-array": (dir, profile) =>
    fs.writeFileSync(
      path.join(dir, "download-activity.json"),
      JSON.stringify([
        {
          id: "legacy-activity",
          owner: "manual",
          outcome: "success",
          statusMessage: "Download complete.",
          url: "https://persistence.invalid/done.mp4",
          request: {
            url: "https://persistence.invalid/done.mp4",
            outputPath: profile.downloads,
          },
          filename: "done.mp4",
          sizeBytes: 1000,
          format: "mp4",
          startedAt: 1000,
          completedAt: 2000,
        },
      ]),
    ),
  "queue-legacy-array": (dir) =>
    fs.writeFileSync(
      path.join(dir, "download-queue.json"),
      JSON.stringify([
        ...legacyQueue,
        {
          id: "old-root",
          url: itemD,
          status: "pending",
          request: {
            outputPath:
              process.platform === "win32" ? "C:\\Windows\\System32" : "/etc",
            presetId: "archived-preset",
            profile: "custom",
            videoFormat: "137",
            playlist: { mode: "range", start: 3, end: 5 },
          },
        },
        {
          id: "old-unwanted",
          url: itemE,
          status: "pending",
          request: {
            outputPath:
              process.platform === "win32" ? "C:\\Windows\\System32" : "/etc",
          },
        },
      ]),
    ),
  "queue-backup-previous": (dir) =>
    fs.writeFileSync(
      path.join(dir, "download-queue.json"),
      JSON.stringify(legacyQueue),
    ),
  "queue-damaged-primary": (dir) => {
    fs.writeFileSync(path.join(dir, "download-queue.json"), '[{"id":');
    fs.writeFileSync(
      path.join(dir, "download-queue.backup.json"),
      JSON.stringify(legacyQueue),
    );
  },
  "queue-startup-unavailable": (dir) => {
    fs.mkdirSync(path.join(dir, "download-queue.json"));
    fs.writeFileSync(
      path.join(dir, "download-queue.backup.json"),
      JSON.stringify(legacyQueue),
    );
  },
  "queue-startup-unavailable-idle-close": (dir) => {
    fs.mkdirSync(path.join(dir, "download-queue.json"));
    fs.writeFileSync(
      path.join(dir, "download-queue.backup.json"),
      JSON.stringify(legacyQueue),
    );
  },
  "queue-startup-unavailable-only-backup": (dir) => {
    fs.rmSync(path.join(dir, "download-queue.json"), {
      recursive: true,
      force: true,
    });
    fs.mkdirSync(path.join(dir, "download-queue.backup.json"));
  },
  "queue-idle-close-backup": (dir) => {
    fs.writeFileSync(path.join(dir, "e2e-hold-queue-load"), "");
    fs.writeFileSync(path.join(dir, "e2e-hold-activity-load"), "");
    fs.writeFileSync(
      path.join(dir, "download-queue.json"),
      JSON.stringify(legacyQueue),
    );
  },
  "queue-retry-duplicate": (dir, profile) =>
    fs.writeFileSync(
      path.join(dir, "download-queue.json"),
      JSON.stringify([
        {
          id: "dup-cancelled",
          url: dupUrl,
          status: "cancelled",
          addedAt: 1,
          startedAt: 2,
          completedAt: 3,
          request: {
            url: dupUrl,
            outputPath: path.join(profile.downloads, "dup-first"),
          },
          error: "Cancelled before the download finished.",
        },
        {
          id: "dup-pending",
          url: dupUrl,
          status: "pending",
          addedAt: 4,
          request: {
            url: dupUrl,
            outputPath: path.join(profile.downloads, "dup-second"),
          },
        },
      ]),
    ),
  "queue-cancelled-error": (dir, profile) =>
    fs.writeFileSync(
      path.join(dir, "download-queue.json"),
      JSON.stringify([
        {
          id: "cancelled-short",
          url: itemD,
          status: "cancelled",
          addedAt: 1,
          startedAt: 2,
          completedAt: 3,
          error: `Download cancelled. Staging retained for recovery at ${path.join(profile.downloads, "recovery-staging")}.`,
        },
        {
          id: "cancelled-long",
          url: itemE,
          status: "cancelled",
          addedAt: 4,
          startedAt: 5,
          completedAt: 6,
          error: "z".repeat(2500),
        },
      ]),
    ),
  "queue-newer-schema": (dir) =>
    fs.writeFileSync(
      path.join(dir, "download-queue.json"),
      JSON.stringify({ schemaVersion: 2, items: legacyQueue }),
    ),
  "queue-newer-schema-backup": (dir) => {
    fs.writeFileSync(
      path.join(dir, "download-queue.json"),
      JSON.stringify(legacyQueue),
    );
    // A v2 shape this build cannot read as a list. Both the changed save and
    // the unchanged close flush must leave these bytes alone.
    fs.writeFileSync(
      path.join(dir, "download-queue.backup.json"),
      JSON.stringify({
        schemaVersion: 2,
        queue: [
          { id: "newer-backup", url: itemD, status: "pending", addedAt: 1 },
        ],
      }),
    );
  },
  "queue-newer-schema-backup-damaged-primary": (dir) => {
    fs.writeFileSync(path.join(dir, "download-queue.json"), '[{"id":');
    // The reader accepts the v2 list best-effort, so this also proves the
    // fallback still loads while the newer bytes stay untouched.
    fs.writeFileSync(
      path.join(dir, "download-queue.backup.json"),
      JSON.stringify({
        schemaVersion: 2,
        items: [
          { id: "newer-backup", url: itemD, status: "pending", addedAt: 1 },
        ],
      }),
    );
  },
  "settings-unreadable": (dir) => {
    fs.rmSync(path.join(dir, "settings.json"));
    fs.mkdirSync(path.join(dir, "settings.json"));
  },
};

/** One WebdriverIO launch of `spec`; its exit result and what it observed. */
function launch(mode, spec, profile, env) {
  const directory = path.join(artifactRoot, mode);
  fs.mkdirSync(directory, { recursive: true });
  const result = spawnSyncTree(
    process.execPath,
    [
      path.join(REPO_ROOT, "node_modules/@wdio/cli/bin/wdio.js"),
      "run",
      path.join(REPO_ROOT, "e2e/wdio.conf.js"),
    ],
    {
      cwd: REPO_ROOT,
      env: {
        ...process.env,
        ...profile.env,
        ROSI_E2E_BINARY: binary,
        ROSI_E2E_DOWNLOADS: profile.downloads,
        ROSI_E2E_SPECS: `./v5-fixes/persistence/${spec}`,
        ROSI_PERSISTENCE_ARTIFACTS: directory,
        ...env,
      },
      encoding: "utf8",
      timeout: 180000,
      maxBuffer: 8 * 1024 * 1024,
    },
  );
  fs.writeFileSync(
    path.join(directory, "wdio.log"),
    `${result.stdout || ""}${result.stderr || ""}`,
  );
  const observationPath = path.join(directory, "observation.json");
  const observation = fs.existsSync(observationPath)
    ? JSON.parse(fs.readFileSync(observationPath, "utf8"))
    : {
        mode,
        invariantPassed: false,
        error: result.error?.message || "No observation produced",
      };
  return { result, observation };
}

const observations = [];
function addObservation(observation, result, data) {
  observations.push({
    ...observation,
    runnerExitCode: result.status,
    ...data,
  });
  console.log(
    JSON.stringify({
      mode: observation.mode,
      invariantPassed: observation.invariantPassed,
      exitCode: result.status,
    }),
  );
}

for (const mode of Object.keys(seeds)) {
  const profile = createE2eProfile();
  seeds[mode](profile.dataDir, profile);
  const before = hashProfile(profile.dataDir);
  const { result, observation } = launch(
    mode,
    "persistence-acceptance.spec.js",
    profile,
    { ROSI_PERSISTENCE_MODE: mode },
  );
  const after = hashProfile(profile.dataDir);
  // The idle close must leave the backup as it was before the window closed.
  if (observation.backupSha256Before !== undefined) {
    observation.backupSha256After = sha256(
      path.join(profile.dataDir, "download-queue.backup.json"),
    );
    observation.invariantPassed =
      observation.invariantPassed === true &&
      observation.backupSha256After === observation.backupSha256Before;
  }
  // The close flush must also leave the current primary byte-for-byte intact.
  if (observation.primarySha256BeforeClose !== undefined) {
    observation.primarySha256AfterClose = sha256(
      path.join(profile.dataDir, "download-queue.json"),
    );
    observation.invariantPassed =
      observation.invariantPassed === true &&
      observation.primarySha256AfterClose ===
        observation.primarySha256BeforeClose;
  }
  addObservation(observation, result, {
    dataBefore: before,
    dataAfter: after,
  });
  cleanupProfile(profile.profileDir);
}

// Two launches share one profile, so the second reads what the first left.
const authorityProfile = createE2eProfile();
for (const phase of ["live", "relaunch"]) {
  const before = hashProfile(authorityProfile.dataDir);
  const { result, observation } = launch(
    `settings-authority-${phase}`,
    "settings-authority.spec.js",
    authorityProfile,
    { ROSI_AUTHORITY_PHASE: phase },
  );
  addObservation(observation, result, {
    dataBefore: before,
    dataAfter: hashProfile(authorityProfile.dataDir),
  });
}
cleanupProfile(authorityProfile.profileDir);

if (process.platform === "darwin") {
  for (const mode of ["session-end-open", "session-end-closed"]) {
    const profile = createE2eProfile();
    const { result, observation } = launch(
      mode,
      "session-end.spec.js",
      profile,
      { ROSI_PERSISTENCE_MODE: mode },
    );
    addObservation(observation, result);
    cleanupProfile(profile.profileDir);
  }
}

// A v4 queue that cannot be read at launch, with and without a later v5
// edit. Keep the same profile and compare hashes across idle closes.
for (const phases of [
  ["records-idle", "records-idle-again", "records-repair", "records-reopen"],
  ["records-edit", "records-preserved"],
]) {
  const profile = createE2eProfile();
  const legacy = path.join(profile.profileDir, "legacy-v4");
  fs.mkdirSync(legacy);
  profile.env.ROSI_E2E_LEGACY_V4_DIR = legacy;
  fs.renameSync(
    path.join(profile.dataDir, "settings.json"),
    path.join(legacy, "settings.json"),
  );
  const source = path.join(legacy, "download-queue.json");
  const hidden = path.join(legacy, "saved-queue");
  fs.writeFileSync(hidden, JSON.stringify(legacyQueue));
  const original = sha256(hidden);
  fs.mkdirSync(source);
  const reserved = net.createServer();
  await new Promise((resolve) => reserved.listen(0, "127.0.0.1", resolve));
  const port = reserved.address().port;
  await new Promise((resolve) => reserved.close(resolve));
  const first = (index, id) => ({
    id,
    owner: "manual",
    outcome: "success",
    profile: "audio",
    url: `http://127.0.0.1:${port}/row-${index}.mp4`,
    request: {
      outputPath: path.join(profile.downloads, `row-${index}`),
      profile: "audio",
      profileEnabled: index !== 2,
    },
    startedAt: 1,
    completedAt: 2,
  });
  fs.writeFileSync(
    path.join(legacy, "download-activity.json"),
    JSON.stringify([
      first(1, "duplicate"),
      first(2, "duplicate"),
      first(3, " duplicate "),
      { id: "rejected" },
    ]),
  );
  for (const mode of phases) {
    if (mode.endsWith("repair") || mode.endsWith("preserved")) {
      fs.rmdirSync(source);
      fs.renameSync(hidden, source);
    }
    const before = hashProfile(profile.dataDir);
    const { result, observation } = launch(mode, "records.spec.js", profile, {
      ROSI_PERSISTENCE_MODE: mode,
      ROSI_RECORDS_PORT: String(port),
    });
    const sourceUnchanged =
      sha256(fs.existsSync(hidden) ? hidden : source) === original;
    observation.invariantPassed =
      observation.invariantPassed === true && sourceUnchanged;
    addObservation(observation, result, {
      sourceUnchanged,
      dataBefore: before,
      dataAfter: hashProfile(profile.dataDir),
    });
  }
  cleanupProfile(profile.profileDir);
}

const unsigned = {
  commit: gitCommit(),
  version: JSON.parse(
    fs.readFileSync(path.join(REPO_ROOT, "package.json"), "utf8"),
  ).version,
  platform: process.platform,
  arch: process.arch,
  binarySha256,
  startedAt,
  finishedAt: new Date().toISOString(),
  allPassed: observations.every(
    (entry) => entry.invariantPassed === true && entry.runnerExitCode === 0,
  ),
  observations,
};
// The self-hash is embedded like the other runners' reports; the sidecar hashes
// the final file.
const report = {
  ...unsigned,
  reportSha256: crypto
    .createHash("sha256")
    .update(JSON.stringify(unsigned, null, 2))
    .digest("hex"),
};
const reportText = `${JSON.stringify(report, null, 2)}\n`;
fs.writeFileSync(path.join(artifactRoot, "report.json"), reportText);
fs.writeFileSync(
  path.join(artifactRoot, "report.sha256"),
  `${crypto.createHash("sha256").update(reportText).digest("hex")}  report.json\n`,
);
console.log(
  `Report: ${path.relative(REPO_ROOT, path.join(artifactRoot, "report.json"))}`,
);
if (!report.allPassed) process.exitCode = 1;
