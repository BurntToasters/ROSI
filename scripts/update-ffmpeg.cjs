// @ts-check
"use strict";

/**
 * update-ffmpeg.cjs
 *
 * Stage all six targets before moving the live installation. Verify all
 * twelve builder attestations, both host versions and the bundled notices
 * before writing pins. Keep the backup until promotion succeeds.
 *
 * Usage: npm run get:ffmpeg:update -- --version X.Y.Z
 * (FFMPEG_DL_SERVER comes from .env via `dotenv -e .env --`; children inherit it.)
 */

const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");
const { assertHttpsServer } = require("./get-ffmpeg.cjs");
const { noticeVersionProblems } = require("./check-ffmpeg.cjs");
const crypto = require("crypto");

const projectRoot = path.resolve(__dirname, "..");
const ffmpegDir = path.join(projectRoot, "resources", "ffmpeg");
const checksumsPath = path.join(ffmpegDir, "checksums.json");
const ATTESTATION_REPOSITORY = "BurntToasters/ffmpeg-static-builds";
const TARGETS = [
  { platform: "win", arch: "x64" },
  { platform: "win", arch: "arm64" },
  { platform: "mac", arch: "x64" },
  { platform: "mac", arch: "arm64" },
  { platform: "linux", arch: "x64" },
  { platform: "linux", arch: "arm64" },
];

/** @param {string} file */
function readManifest(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return {};
  }
}

/**
 * @param {string} label
 * @param {string[]} args
 */
function run(label, args) {
  console.log(`\n── ${label} ──`);
  const result = spawnSync(process.execPath, args, {
    cwd: projectRoot,
    stdio: "inherit",
    env: process.env,
  });
  if (result.error) throw result.error;
  if (result.signal) throw new Error(`${label} interrupted (${result.signal})`);
  if (result.status !== 0) {
    throw new Error(`${label} failed (exit ${result.status})`);
  }
}

/**
 * @param {Record<string, any>} oldManifest
 * @param {Record<string, any>} newManifest
 */
function printHashDiff(oldManifest, newManifest) {
  console.log("\n── Checksum changes ──");
  for (const [target, entry] of Object.entries(newManifest)) {
    for (const [binary, info] of Object.entries(entry?.binaries ?? {})) {
      const before = oldManifest?.[target]?.binaries?.[binary]?.sha256;
      const after = info?.sha256;
      const tag =
        before === after ? "unchanged" : before ? "updated  " : "new      ";
      console.log(`  ${tag} ${target.padEnd(12)} ${binary.padEnd(8)} ${after}`);
    }
  }
}

/** @param {string} from @param {string} to */
function copyTree(from, to) {
  fs.cpSync(from, to, {
    recursive: true,
    preserveTimestamps: true,
    verbatimSymlinks: true,
  });
}

/**
 * Refuses a missing or non-https server before anything is backed up.
 * @param {Record<string, string | undefined>} env
 * @returns {string}
 */
function preflight(env = process.env) {
  return assertHttpsServer(env);
}

function parseUpdateArguments(argv) {
  let version = "";
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] !== "--version") {
      throw new Error(`Unknown FFmpeg update argument: ${argv[index]}`);
    }
    if (version) throw new Error("--version may be supplied only once.");
    version = argv[++index] ?? "";
  }
  if (!/^\d+\.\d+\.\d+$/.test(version)) {
    throw new Error(
      "FFmpeg update requires --version X.Y.Z; an exact release version is required for provenance verification.",
    );
  }
  return { version, sourceRef: `refs/tags/ffmpeg-v${version}` };
}

function verifyBuilderAttestation(binaryPath, { version, run = spawnSync }) {
  const { sourceRef } = parseUpdateArguments(["--version", version]);
  const args = [
    "attestation",
    "verify",
    binaryPath,
    "--repo",
    ATTESTATION_REPOSITORY,
    "--signer-repo",
    ATTESTATION_REPOSITORY,
    "--source-ref",
    sourceRef,
    "--predicate-type",
    "https://slsa.dev/provenance/v1",
    "--format",
    "json",
  ];
  const result = run("gh", args, {
    encoding: "utf8",
    timeout: 120_000,
    maxBuffer: 4 * 1024 * 1024,
  });
  if (result.error) {
    throw new Error(
      `GitHub CLI attestation verification is unavailable for ${path.basename(binaryPath)}: ${result.error.message}`,
    );
  }
  if (result.status !== 0) {
    const detail = String(
      result.stderr || result.stdout || "no verifier output",
    ).trim();
    throw new Error(
      `No authenticated builder attestation for ${path.basename(binaryPath)} from ${ATTESTATION_REPOSITORY} at ${sourceRef}: ${detail}`,
    );
  }
  return { binaryPath, repository: ATTESTATION_REPOSITORY, sourceRef };
}

function stagedBinaryDirectory(stageRoot, platform, arch) {
  return path.join(stageRoot, "resources", "ffmpeg", platform, arch);
}

function assertCompleteStagedTargets(stageRoot) {
  const binaries = [];
  for (const { platform, arch } of TARGETS) {
    const directory = stagedBinaryDirectory(stageRoot, platform, arch);
    const extension = platform === "win" ? ".exe" : "";
    const expected = [`ffmpeg${extension}`, `ffprobe${extension}`].sort();
    let entries;
    try {
      entries = fs.readdirSync(directory, { withFileTypes: true });
    } catch {
      throw new Error(
        `Staged FFmpeg target ${platform}:${arch} is missing (${directory}).`,
      );
    }
    const names = entries.map((entry) => entry.name).sort();
    if (JSON.stringify(names) !== JSON.stringify(expected)) {
      const missing = expected.filter((name) => !names.includes(name));
      const unexpected = names.filter((name) => !expected.includes(name));
      throw new Error(
        `Staged FFmpeg target ${platform}:${arch} must contain exactly ffmpeg and ffprobe; missing ${missing.join(", ") || "none"}; unexpected ${unexpected.join(", ") || "none"}.`,
      );
    }
    for (const name of expected) {
      const entry = entries.find((candidate) => candidate.name === name);
      const file = path.join(directory, name);
      if (
        !entry.isFile() ||
        entry.isSymbolicLink() ||
        fs.statSync(file).size === 0
      ) {
        throw new Error(
          `Staged FFmpeg target ${platform}:${arch} has an invalid binary: ${file}`,
        );
      }
      binaries.push({ platform, arch, name, path: file });
    }
  }
  if (binaries.length !== 12) {
    throw new Error(
      `Staged FFmpeg replacement contains ${binaries.length} files, expected 12.`,
    );
  }
  return binaries;
}

function sha256File(file) {
  return crypto
    .createHash("sha256")
    .update(fs.readFileSync(file))
    .digest("hex");
}

function createChecksumsManifest(stageRoot, version) {
  const binaries = assertCompleteStagedTargets(stageRoot);
  const manifest = { version };
  for (const { platform, arch, name, path: file } of binaries) {
    const extension = platform === "win" ? ".exe" : "";
    const binary = name === `ffmpeg${extension}` ? "ffmpeg" : "ffprobe";
    const key = `${platform}:${arch}`;
    const relativePath = `resources/ffmpeg/${platform}/${arch}/${name}`;
    const entry = (manifest[key] ??= { binaries: {} });
    entry.binaries[binary] = {
      path: relativePath,
      sha256: sha256File(file),
    };
  }
  return manifest;
}

function parsedToolVersion(output, tool) {
  const match = String(output || "").match(
    new RegExp(`^${tool} version (\\S+)`, "m"),
  );
  return match?.[1]?.match(/^\d+\.\d+\.\d+/)?.[0] ?? null;
}

function verifyVersionPair({ stageRoot, platform, arch, version, probe }) {
  const extension = platform === "win" ? ".exe" : "";
  for (const tool of ["ffmpeg", "ffprobe"]) {
    const file = path.join(
      stagedBinaryDirectory(stageRoot, platform, arch),
      `${tool}${extension}`,
    );
    let output;
    try {
      output = probe(file);
    } catch (error) {
      throw new Error(
        `Could not run staged ${tool} for ${platform}:${arch}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    const observed = parsedToolVersion(output, tool);
    if (observed !== version) {
      throw new Error(
        `Staged ${tool} for ${platform}:${arch} reports ${observed || "an unreadable version"}, expected ${version}.`,
      );
    }
  }
}

function promoteStagedTree({ stagedDir, installDir, rename = fs.renameSync }) {
  const backup = `${installDir}.backup-${process.pid}-${Date.now()}`;
  // A failed first move still leaves the live tree in place.
  rename(installDir, backup);
  try {
    rename(stagedDir, installDir);
  } catch (error) {
    try {
      if (fs.existsSync(installDir))
        throw new Error("Another directory now occupies the install path");
      rename(backup, installDir);
    } catch (rollbackError) {
      throw new Error(
        `FFmpeg promotion failed (${error instanceof Error ? error.message : String(error)}) and rollback failed (${rollbackError instanceof Error ? rollbackError.message : String(rollbackError)}); previous tree remains at ${backup}.`,
      );
    }
    throw error;
  }
  try {
    fs.rmSync(backup, { recursive: true, force: true });
  } catch {
    console.warn(
      "FFmpeg installed. Could not remove the previous backup at " + backup,
    );
  }
}

function currentRuntimeTarget() {
  const platform = { win32: "win", darwin: "mac", linux: "linux" }[
    process.platform
  ];
  if (!platform || !["x64", "arm64"].includes(process.arch)) {
    throw new Error(
      `Cannot independently run both FFmpeg version probes on ${process.platform}:${process.arch}.`,
    );
  }
  return { platform, arch: process.arch };
}

function runVersionProbe(binaryPath) {
  const result = spawnSync(binaryPath, ["-version"], {
    encoding: "utf8",
    timeout: 15_000,
    windowsHide: true,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`version probe exited with ${result.status}`);
  }
  return String(result.stdout || "");
}

function main() {
  let release;
  try {
    release = parseUpdateArguments(process.argv.slice(2));
    preflight();
  } catch (error) {
    console.error(
      `Error: ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exitCode = 1;
    return;
  }

  const stagingRoot = fs.mkdtempSync(
    path.join(path.dirname(ffmpegDir), ".rosi-ffmpeg-update-"),
  );
  const stagedRepository = path.join(stagingRoot, "stage-root");
  const stagedFfmpegDir = path.join(stagedRepository, "resources", "ffmpeg");
  const oldManifest = readManifest(checksumsPath);
  try {
    copyTree(ffmpegDir, stagedFfmpegDir);
    for (const { platform, arch } of TARGETS) {
      const directory = stagedBinaryDirectory(stagedRepository, platform, arch);
      fs.rmSync(directory, { recursive: true, force: true });
      fs.mkdirSync(directory, { recursive: true });
    }

    run("Stage all six platform/architecture archives", [
      "scripts/get-ffmpeg.cjs",
      "--all",
      "--allow-unlisted",
      "--stage-root",
      stagedRepository,
    ]);
    const binaries = assertCompleteStagedTargets(stagedRepository);
    const attestations = [];
    for (const binary of binaries) {
      attestations.push(
        verifyBuilderAttestation(binary.path, { version: release.version }),
      );
    }

    const runtime = currentRuntimeTarget();
    verifyVersionPair({
      stageRoot: stagedRepository,
      ...runtime,
      version: release.version,
      probe: runVersionProbe,
    });
    const noticeProblems = noticeVersionProblems(release.version, {
      "resources/ffmpeg/NOTICE.txt": fs.readFileSync(
        path.join(stagedFfmpegDir, "NOTICE.txt"),
        "utf8",
      ),
      "resources/ffmpeg/SOURCE_OFFER.txt": fs.readFileSync(
        path.join(stagedFfmpegDir, "SOURCE_OFFER.txt"),
        "utf8",
      ),
    });
    if (noticeProblems.length > 0) {
      throw new Error(
        `Update the bundled FFmpeg notices before changing the pinned version: ${noticeProblems.join("; ")}`,
      );
    }

    const newManifest = createChecksumsManifest(
      stagedRepository,
      release.version,
    );
    fs.writeFileSync(
      path.join(stagedFfmpegDir, "checksums.json"),
      `${JSON.stringify(newManifest, null, 2)}\n`,
      "utf8",
    );
    console.log(
      `Verified ${attestations.length} builder attestations and both current-host version banners.`,
    );
    promoteStagedTree({ stagedDir: stagedFfmpegDir, installDir: ffmpegDir });
    printHashDiff(oldManifest, newManifest);
  } catch (error) {
    console.error(
      `\nUpdate failed: ${error instanceof Error ? error.message : String(error)}`,
    );
    console.error(
      "FFmpeg upgrade did not finish. Check any reported backup path before retrying.",
    );
    process.exitCode = 1;
  } finally {
    fs.rmSync(stagingRoot, { recursive: true, force: true });
  }

  if (process.exitCode) return;
  console.log("\nFFmpeg updated for all targets.");
  console.log("All 12 binaries had authenticated builder attestations.");
  console.log(
    "ffmpeg and ffprobe versions were independently checked on the current host target.\n",
  );
}

module.exports = {
  assertCompleteStagedTargets,
  createChecksumsManifest,
  parseUpdateArguments,
  preflight,
  promoteStagedTree,
  verifyBuilderAttestation,
  verifyVersionPair,
};

if (require.main === module) {
  main();
}
