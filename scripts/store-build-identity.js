import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { isDeepStrictEqual } from "node:util";
import { gitSourceSnapshot } from "./e2e/common.js";

const IDENTITY_FILE = ".rosi-msstore-build.json";

export function sha256File(file) {
  const hash = crypto.createHash("sha256");
  const buffer = Buffer.allocUnsafe(1024 * 1024);
  const fd = fs.openSync(file, "r");
  try {
    let count;
    while ((count = fs.readSync(fd, buffer)) > 0)
      hash.update(buffer.subarray(0, count));
    return hash.digest("hex");
  } finally {
    fs.closeSync(fd);
  }
}

export function storeBuildSource(root) {
  const read = (...names) => fs.readFileSync(path.join(root, ...names), "utf8");
  const { version } = JSON.parse(read("package.json"));
  const tauri = JSON.parse(read("src-tauri", "tauri.conf.json"));
  const cargo = read("src-tauri", "Cargo.toml")
    .split(/^\s*\[package\]\s*$/mu)[1]
    ?.split(/^\s*\[/mu)[0];
  const cargoVersion = cargo?.match(/^version\s*=\s*"([^"]+)"/mu)?.[1];
  if (!version || version !== tauri.version || version !== cargoVersion)
    throw new Error(
      "Store package, Tauri and Cargo versions must agree. Run npm run sync-version.",
    );
  const source = gitSourceSnapshot(root);
  if (!source.commit || !source.sourceTree || !source.worktreeStatusSha256)
    throw new Error(
      "Could not establish the Store build source revision and working tree.",
    );
  return { version, source };
}

export function assertStoreSource(expected, actual) {
  if (
    !expected?.version ||
    expected.version !== actual.version ||
    !expected.source?.commit ||
    !isDeepStrictEqual(expected.source, actual.source)
  )
    throw new Error(
      "Store version or source changed. Rebuild both architectures from the same checkout.",
    );
}

export function resolveCargoTargetDirectory(root, env = process.env) {
  const manifest = path.join(root, "src-tauri", "Cargo.toml");
  let metadata;
  try {
    metadata = JSON.parse(
      execFileSync(
        "cargo",
        [
          "metadata",
          "--no-deps",
          "--format-version",
          "1",
          "--manifest-path",
          manifest,
        ],
        { cwd: root, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
      ),
    );
  } catch (error) {
    throw new Error(
      `Could not resolve Cargo target directory: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (
    typeof metadata?.target_directory !== "string" ||
    !metadata.target_directory
  ) {
    throw new Error("cargo metadata did not report a target_directory.");
  }
  return path.resolve(metadata.target_directory);
}

export function storeBuildIdentityPath(executable) {
  return path.join(path.dirname(executable), IDENTITY_FILE);
}

export function createStoreBuildIdentity({
  stdout,
  rustTarget,
  channel,
  version,
  source,
}) {
  if (channel !== "msstore") {
    throw new Error(
      `Store build channel must be msstore, received ${channel || "(unset)"}.`,
    );
  }
  if (!/^(?:x86_64|aarch64)-pc-windows-msvc$/i.test(String(rustTarget || ""))) {
    throw new Error("Store build target is missing or invalid.");
  }
  const artifacts = [];
  for (const line of String(stdout || "").split(/\r?\n/u)) {
    if (!line.trim().startsWith("{")) continue;
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      continue;
    }
    if (
      message?.reason !== "compiler-artifact" ||
      message?.target?.name !== "rosi" ||
      !Array.isArray(message?.target?.kind) ||
      !message.target.kind.includes("bin") ||
      typeof message.executable !== "string"
    ) {
      continue;
    }
    artifacts.push(path.resolve(message.executable));
  }
  const uniqueArtifacts = [...new Set(artifacts)];
  if (uniqueArtifacts.length !== 1) {
    throw new Error(
      `Cargo compiler output must identify exactly one ROSI executable; found ${uniqueArtifacts.length}.`,
    );
  }
  const executable = uniqueArtifacts[0];
  const expectedName =
    process.platform === "win32" || /windows/i.test(rustTarget)
      ? "rosi.exe"
      : "rosi";
  if (path.basename(executable).toLowerCase() !== expectedName) {
    throw new Error(
      `Cargo compiler artifact is not the expected ${expectedName}: ${executable}`,
    );
  }
  let stat;
  try {
    stat = fs.statSync(executable);
  } catch {
    throw new Error(
      `Cargo reported a ROSI executable that does not exist: ${executable}`,
    );
  }
  if (!stat.isFile()) {
    throw new Error(
      `Cargo reported a ROSI executable that is not a file: ${executable}`,
    );
  }
  if (
    !version ||
    !source?.commit ||
    !source.sourceTree ||
    !source.worktreeStatusSha256
  )
    throw new Error("Missing Store build version or source identity.");
  return {
    schema: 2,
    version,
    source,
    executable,
    rustTarget,
    channel,
    sha256: sha256File(executable),
  };
}

export function writeStoreBuildIdentity(options) {
  const identity = createStoreBuildIdentity(options);
  const file = storeBuildIdentityPath(identity.executable);
  fs.writeFileSync(file, `${JSON.stringify(identity, null, 2)}\n`, {
    flag: "w",
  });
  return { identity, file };
}

export function readStoreBuildIdentity(executable) {
  const file = storeBuildIdentityPath(executable);
  let identity;
  try {
    identity = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (error) {
    throw new Error(
      `${path.basename(executable)} has no valid build identity record (${file}): ${error instanceof Error ? error.message : String(error)}. Rebuild with npm run build:msstore:win first.`,
    );
  }
  return identity;
}

export function assertStoreBuildIdentity({
  identity,
  exe,
  rustTarget,
  version,
  source,
}) {
  const expectedExe = path.resolve(exe);
  if (
    identity?.schema !== 2 ||
    path.resolve(identity.executable || "") !== expectedExe
  ) {
    throw new Error(
      `${path.basename(exe)} build identity is outdated or names another executable. Rebuild the Store binaries.`,
    );
  }
  if (identity.rustTarget !== rustTarget) {
    throw new Error(
      `${path.basename(exe)} build identity target is ${identity.rustTarget || "(missing)"}, expected ${rustTarget}.`,
    );
  }
  if (identity.channel !== "msstore") {
    throw new Error(
      `${path.basename(exe)} was compiled with channel ${identity.channel || "(unset)"}, not msstore.`,
    );
  }
  assertStoreSource({ version, source }, identity);
  const currentHash = sha256File(expectedExe);
  if (
    !/^[a-f0-9]{64}$/i.test(identity.sha256 || "") ||
    currentHash !== identity.sha256
  ) {
    throw new Error(
      `${path.basename(exe)} no longer matches the SHA-256 recorded by the Store build.`,
    );
  }
  return identity;
}
