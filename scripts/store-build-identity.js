import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";

const IDENTITY_FILE = ".rosi-msstore-build.json";

function sha256File(file) {
  return crypto
    .createHash("sha256")
    .update(fs.readFileSync(file))
    .digest("hex");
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

export function createStoreBuildIdentity({ stdout, rustTarget, channel }) {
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
  return {
    schema: 1,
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

export function assertStoreBuildIdentity({ identity, exe, rustTarget }) {
  const expectedExe = path.resolve(exe);
  if (
    identity?.schema !== 1 ||
    path.resolve(identity.executable || "") !== expectedExe
  ) {
    throw new Error(
      `${path.basename(exe)} build identity does not name this executable.`,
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
