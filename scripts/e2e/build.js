// E2E binary build, reuse, and generated-schema restore.

import fs from "node:fs";
import { execFileSync, spawnSync } from "node:child_process";
import { sha256 } from "../../e2e/helpers/media-server.js";
import { readNpmInstallIdentity } from "../npm-install-identity.js";
import { resolveTestFfmpeg, companionFfprobe } from "./fixtures.js";
import path from "node:path";
import {
  REPO_ROOT,
  e2eBinaryPath,
  e2eStampPath,
} from "../../e2e/helpers/profile.js";
import { e2eChildEnv, gitSourceSnapshot, npmCommand, run } from "./common.js";

function buildInputs() {
  const source = gitSourceSnapshot();
  if (!source.commit || !source.sourceTree || !source.worktreeStatusSha256)
    throw new Error("Cannot identify E2E build inputs.");
  return {
    source,
    node: process.version,
    rustc: execFileSync("rustc", ["-vV"], {
      cwd: REPO_ROOT,
      encoding: "utf8",
    }).trim(),
    cargoBuildTarget: process.env.CARGO_BUILD_TARGET ?? null,
    npm: sha256(JSON.stringify(readNpmInstallIdentity(REPO_ROOT))),
  };
}

function builtFiles() {
  const binary = e2eBinaryPath();
  const ext = process.platform === "win32" ? ".exe" : "";
  const names = ["rosi-yt-dlp", "rosi-ffmpeg", "rosi-ffprobe"];
  return [
    binary,
    ...names.map((name) => path.join(path.dirname(binary), name + ext)),
  ].map((file) => sha256(fs.readFileSync(file)));
}

export function e2eBinaryIsFresh(binary = e2eBinaryPath()) {
  if (path.resolve(binary) !== path.resolve(e2eBinaryPath())) return false;
  try {
    const stamp = JSON.parse(fs.readFileSync(e2eStampPath(), "utf8"));
    return (
      stamp.format === 3 &&
      stamp.executable === e2eBinaryPath() &&
      JSON.stringify(stamp.inputs) === JSON.stringify(buildInputs()) &&
      JSON.stringify(stamp.binaries) === JSON.stringify(builtFiles())
    );
  } catch {
    return false;
  }
}

function checkTool(file, name) {
  const result = spawnSync(file, ["-version"], {
    encoding: "utf8",
    timeout: 15000,
    windowsHide: true,
  });
  if (
    result.status !== 0 ||
    !result.stdout?.toLowerCase().startsWith(name + " version ")
  )
    throw new Error(
      "A working FFmpeg and ffprobe pair is required for E2E: " + file,
    );
}

// Only touch the loose E2E debug copies. The prepared manifest and the
// production bundle keep their normal provenance checks.
export function provisionTestPair(directory, ffmpeg) {
  const probe = ffmpeg && companionFfprobe(ffmpeg.binary);
  if (!ffmpeg || !probe)
    throw new Error("E2E needs FFmpeg with ffprobe beside it.");
  for (const [name, file] of [
    ["ffmpeg", ffmpeg.binary],
    ["ffprobe", probe],
  ]) {
    checkTool(file, name);
    const target = path.join(
      directory,
      "rosi-" + name + (process.platform === "win32" ? ".exe" : ""),
    );
    const hash = sha256(fs.readFileSync(file));
    if (ffmpeg.source === "system") {
      const stage = fs.mkdtempSync(path.join(directory, ".e2e-media-"));
      try {
        const tmp = path.join(stage, path.basename(target));
        fs.copyFileSync(file, tmp);
        fs.renameSync(tmp, target);
      } finally {
        fs.rmSync(stage, { force: true, recursive: true });
      }
    }
    if (sha256(fs.readFileSync(target)) !== hash)
      throw new Error("E2E sidecar differs from selected " + file);
    checkTool(target, name);
  }
}

export function mayReuseE2eBinary({ onlySpec, reuseRequested, binaryFresh }) {
  return onlySpec === true && reuseRequested === true && binaryFresh === true;
}

function snapshotGeneratedSchemas() {
  const schemaDir = path.join(REPO_ROOT, "src-tauri", "gen", "schemas");
  if (!fs.existsSync(schemaDir)) return [];
  return fs
    .readdirSync(schemaDir, { withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => {
      const file = path.join(schemaDir, entry.name);
      return [file, fs.readFileSync(file)];
    });
}

function restoreGeneratedSchemas(snapshots) {
  for (const [file, contents] of snapshots) {
    fs.writeFileSync(file, contents);
  }
}

/** Arguments for the E2E tauri build; cargo gets --locked after the separator. */
export function e2eTauriBuildArgs(configPath) {
  return [
    "tauri",
    "build",
    "--debug",
    "--no-bundle",
    "--config",
    configPath,
    "--",
    "--locked",
    "--message-format=json-render-diagnostics",
    "--target-dir",
    path.join(path.dirname(configPath), "target"),
    "--features",
    "e2e",
  ];
}

export function e2eCompilerArtifact(output, expected = e2eBinaryPath()) {
  const paths = new Set();
  for (const line of output.split(/\r?\n/)) {
    if (!line.trimStart().startsWith("{")) continue;
    let record;
    try {
      record = JSON.parse(line);
    } catch {
      continue;
    }
    if (
      record.reason !== "compiler-artifact" ||
      record.target?.name !== "rosi" ||
      !record.target.kind?.includes("bin")
    )
      continue;
    if (!record.features?.includes("e2e") || !record.executable)
      throw new Error(
        "ROSI compiler artifact lacks the E2E feature or executable",
      );
    paths.add(path.resolve(record.executable));
  }
  if (paths.size !== 1 || !paths.has(expected))
    throw new Error(
      "Expected compiler artifact " +
        expected +
        ", received " +
        ([...paths].join(", ") || "none"),
    );
  return expected;
}

export function buildE2eBinary() {
  // Replace any development stubs in the debug directory before stamping.
  run(npmCommand(), ["run", "prepare:rust-tests"]);
  // The licenses scenario renders these git-ignored notices; release builds
  // generate them in build:*, so a fresh checkout or CI runner has none yet.
  run(npmCommand(), ["run", "licenses"]);
  const inputs = buildInputs();
  fs.rmSync(e2eStampPath(), { force: true });
  const schemaSnapshots = snapshotGeneratedSchemas();
  let binary;
  try {
    const args = e2eTauriBuildArgs(
      path.join(REPO_ROOT, "src-tauri", "tauri.e2e.conf.json"),
    );
    const cli = path.join(
      REPO_ROOT,
      "node_modules",
      "@tauri-apps",
      "cli",
      "tauri.js",
    );
    const output = execFileSync(process.execPath, [cli, ...args.slice(1)], {
      cwd: REPO_ROOT,
      env: e2eChildEnv(),
      encoding: "utf8",
      maxBuffer: 32 * 1024 * 1024,
      stdio: ["inherit", "pipe", "inherit"],
    });
    binary = e2eCompilerArtifact(output);
  } finally {
    // Tauri writes feature-dependent ACL schemas into this tracked directory.
    // An E2E build must not dirty a clean release checkout with test-only ACLs.
    restoreGeneratedSchemas(schemaSnapshots);
  }
  if (!fs.existsSync(binary)) {
    throw new Error(`E2E binary missing after build: ${binary}`);
  }
  fs.mkdirSync(path.dirname(e2eStampPath()), { recursive: true });
  provisionTestPair(path.dirname(binary), resolveTestFfmpeg());
  if (JSON.stringify(inputs) !== JSON.stringify(buildInputs()))
    throw new Error("E2E build inputs changed during compilation.");
  fs.writeFileSync(
    e2eStampPath(),
    JSON.stringify({
      format: 3,
      executable: binary,
      inputs,
      binaries: builtFiles(),
    }),
  );
}
