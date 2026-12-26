import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

export const WINDOWS_SIGNING_ARTIFACT_NAMES = Object.freeze([
  "rosi.exe",
  "rosi-yt-dlp.exe",
  "rosi-ffmpeg.exe",
  "rosi-ffprobe.exe",
]);

export function windowsInstallerPath(
  targetReleaseDir,
  target,
  { productName, version },
) {
  const arch = target === "x86_64-pc-windows-msvc" ? "x64" : "arm64";
  const name = `${productName}_${version}_${arch}-setup.exe`;
  if (path.basename(name) !== name)
    throw new Error("Invalid NSIS installer name.");
  return path.join(targetReleaseDir, "bundle", "nsis", name);
}

export function resolveWindowsSigningArtifacts(
  targetReleaseDir,
  { msStore = false, installer } = {},
) {
  const names = msStore ? ["rosi.exe"] : WINDOWS_SIGNING_ARTIFACT_NAMES;
  const artifacts = names.map((name) => path.join(targetReleaseDir, name));
  if (installer) artifacts.push(installer);
  for (const file of artifacts) {
    let stat;
    try {
      stat = fs.lstatSync(file);
    } catch {
      throw new Error(`Expected Windows signing artifact is missing: ${file}`);
    }
    if (!stat.isFile()) {
      throw new Error(
        `Expected Windows signing artifact is not a file: ${file}`,
      );
    }
  }
  return artifacts;
}

function runWindowsSigningScript(script, file, version) {
  execFileSync(
    "powershell.exe",
    [
      "-NoProfile",
      "-NonInteractive",
      "-ExecutionPolicy",
      "Bypass",
      "-File",
      fileURLToPath(new URL(script, import.meta.url)),
      "-FilePath",
      file,
      ...(version ? ["-ExpectedVersion", version] : []),
    ],
    { stdio: "inherit" },
  );
}

export function signWindowsArtifact(file) {
  runWindowsSigningScript("./windows-artifact-sign.ps1", file);
}

export function verifyWindowsAuthenticode(file, version) {
  runWindowsSigningScript("./verify-windows-authenticode.ps1", file, version);
}
