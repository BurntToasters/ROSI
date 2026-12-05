import fs from "node:fs";
import path from "node:path";

export const WINDOWS_SIGNING_ARTIFACT_NAMES = Object.freeze([
  "rosi.exe",
  "rosi-yt-dlp.exe",
  "rosi-ffmpeg.exe",
  "rosi-ffprobe.exe",
]);

export function resolveWindowsSigningArtifacts(targetReleaseDir) {
  const artifacts = WINDOWS_SIGNING_ARTIFACT_NAMES.map((name) =>
    path.join(targetReleaseDir, name),
  );
  for (const file of artifacts) {
    let stat;
    try {
      stat = fs.statSync(file);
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
