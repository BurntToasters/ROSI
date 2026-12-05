import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import assert from "node:assert/strict";
import { browser } from "@wdio/globals";
import { waitForAppReady } from "../../helpers/app-bridge.js";

// Acceptance for downloader Finding 5: stale ROSI staging entries left by a
// crash are swept at startup. The runner (run.mjs) plants the fixtures before
// WebDriver launches the app, because the sweep runs once at startup. The
// manifest lists what was planted.
function requiredEnv(name) {
  const value = process.env[name];
  if (!value) {
    throw new Error(
      `${name} must be set by e2e/v5-fixes/downloader/run.mjs; run the runner, not this spec alone`,
    );
  }
  return value;
}
const directory = requiredEnv("ROSI_V5_FIX_ARTIFACTS");
const manifest = JSON.parse(
  fs.readFileSync(requiredEnv("ROSI_V5_FIX_ORPHAN_MANIFEST"), "utf8"),
);
const downloads = manifest.downloads;
const sha = (bytes) => crypto.createHash("sha256").update(bytes).digest("hex");
const base = (file) => path.basename(file);

describe("V5 fix: orphaned staging sweep", () => {
  it("sweeps stale entries and never follows symlinks", async () => {
    await waitForAppReady();
    const report = { finding: 5, auditFindings: ["M1", "M7"], checks: [] };
    // Wait for the sweep to remove the stale dirs. A timeout falls through so
    // the checks below record which invariant failed.
    try {
      await browser.waitUntil(
        () => {
          const entries = fs.readdirSync(downloads);
          return (
            !entries.includes(base(manifest.staleDir)) &&
            !entries.includes(base(manifest.coverDir)) &&
            !entries.includes(base(manifest.unmergedDir)) &&
            !entries.includes(base(manifest.mergedDir)) &&
            !fs.existsSync(manifest.oneTimeStage) &&
            !fs.existsSync(manifest.secondOneTimeStage) &&
            !fs.existsSync(manifest.recoveryMarker) &&
            !fs.existsSync(manifest.secondRecoveryMarker) &&
            !fs.existsSync(manifest.recordedStaleDir)
          );
        },
        {
          timeout: 30_000,
          interval: 250,
          timeoutMsg: "startup sweep did not remove the stale staging dirs",
        },
      );
    } catch {
      // Reported by the invariant checks.
    }
    const names = fs.readdirSync(downloads);
    const recovered = names.filter(
      (name) => name.startsWith("clip") && name.endsWith(".mp4"),
    );
    const formatStreams = manifest.formatStreams.map((stream) => {
      const target = path.join(downloads, stream.recoveredName);
      return {
        ...stream,
        identical:
          fs.existsSync(target) &&
          sha(fs.readFileSync(target)) === stream.sha256,
      };
    });
    const recoveredCover = path.join(
      downloads,
      manifest.coverArt.recoveredName,
    );
    const recoveredCorruptCandidate = path.join(
      downloads,
      manifest.corruptMergedCandidate.recoveredName,
    );
    const oneTimeRecovered = path.join(
      manifest.oneTimeFolder,
      manifest.oneTimeMedia.recoveredName,
    );
    const secondOneTimeRecovered = path.join(
      manifest.oneTimeFolder,
      manifest.secondOneTimeMedia.recoveredName,
    );
    const oneTimeNames = fs.readdirSync(manifest.oneTimeFolder);
    const recoveredBytes = recovered.map((name) =>
      fs.readFileSync(path.join(downloads, name)),
    );
    const staleMedia = Buffer.from(manifest.staleMediaText);
    const outsideBytes = Buffer.from(manifest.outsideText);
    report.checks.push(
      {
        name: "stale staging dir removed",
        invariantPassed: !names.includes(base(manifest.staleDir)),
      },
      {
        name: "stale media recovered with identical bytes",
        invariantPassed: recoveredBytes.some(
          (bytes) => sha(bytes) === sha(staleMedia),
        ),
        recovered,
      },
      {
        name: "recovery collision preserves the existing user file",
        invariantPassed:
          fs.existsSync(manifest.collisionPath) &&
          sha(fs.readFileSync(manifest.collisionPath)) ===
            sha(Buffer.from(manifest.collisionText)) &&
          fs.existsSync(path.join(downloads, manifest.collisionRecoveryName)) &&
          sha(
            fs.readFileSync(
              path.join(downloads, manifest.collisionRecoveryName),
            ),
          ) === sha(staleMedia),
        collision: base(manifest.collisionPath),
        recovered: manifest.collisionRecoveryName,
      },
      {
        name: "yt-dlp intermediates discarded, not recovered",
        invariantPassed:
          manifest.intermediateNames.every((name) => !names.includes(name)) &&
          !names.includes("partial (recovered).part"),
        intermediateNames: manifest.intermediateNames,
      },
      {
        name: "cover art cannot cause split streams to be deleted",
        invariantPassed:
          formatStreams.filter((stream) => stream.group === "cover-art")
            .length === 2 &&
          formatStreams
            .filter((stream) => stream.group === "cover-art")
            .every((stream) => stream.identical) &&
          fs.existsSync(recoveredCover) &&
          sha(fs.readFileSync(recoveredCover)) === manifest.coverArt.sha256 &&
          fs.existsSync(recoveredCorruptCandidate) &&
          sha(fs.readFileSync(recoveredCorruptCandidate)) ===
            manifest.corruptMergedCandidate.sha256 &&
          !names.includes(base(manifest.coverDir)),
        recoveredStreams: formatStreams.filter(
          (stream) => stream.group === "cover-art",
        ),
        corruptCandidatePreserved:
          fs.existsSync(recoveredCorruptCandidate) &&
          sha(fs.readFileSync(recoveredCorruptCandidate)) ===
            manifest.corruptMergedCandidate.sha256,
      },
      {
        name: "unmerged H.264/AAC streams recovered byte-for-byte",
        invariantPassed:
          formatStreams.filter((stream) => stream.group === "unmerged")
            .length === 2 &&
          formatStreams
            .filter((stream) => stream.group === "unmerged")
            .every((stream) => stream.identical) &&
          !names.includes(base(manifest.unmergedDir)),
        recoveredStreams: formatStreams.filter(
          (stream) => stream.group === "unmerged",
        ),
      },
      {
        name: "completed probed merge control and source streams preserved",
        invariantPassed:
          manifest.mergedProbe.some(
            (stream) => stream.type === "video" && stream.codec === "h264",
          ) &&
          manifest.mergedProbe.some(
            (stream) => stream.type === "audio" && stream.codec === "aac",
          ) &&
          formatStreams.filter((stream) => stream.group === "merged").length ===
            3 &&
          formatStreams
            .filter((stream) => stream.group === "merged")
            .every((stream) => stream.identical) &&
          !names.includes(base(manifest.mergedDir)),
        probe: manifest.mergedProbe,
        recoveredFiles: formatStreams.filter(
          (stream) => stream.group === "merged",
        ),
      },
      {
        name: "recorded download folder swept",
        invariantPassed: !fs.existsSync(manifest.recordedStaleDir),
      },
      {
        name: "stale empty probe file removed",
        invariantPassed: !names.includes(base(manifest.probeFile)),
      },
      {
        name: "stale partial, empty dir and path file removed",
        invariantPassed:
          !names.includes(base(manifest.partName)) &&
          !names.includes(base(manifest.pathFile)),
      },
      {
        name: "fresh staging dir left alone",
        invariantPassed: names.includes(base(manifest.freshDir)),
      },
      {
        name: "symlink left in place and target untouched",
        invariantPassed:
          fs.lstatSync(manifest.symlink).isSymbolicLink() &&
          sha(fs.readFileSync(manifest.outsideFile)) === sha(outsideBytes),
      },
      {
        name: "fresh first-use destination recovered through its durable registration",
        invariantPassed:
          !fs.existsSync(manifest.oneTimeStage) &&
          fs.existsSync(oneTimeRecovered) &&
          oneTimeNames.includes(manifest.oneTimeMedia.recoveredName) &&
          sha(fs.readFileSync(oneTimeRecovered)) ===
            manifest.oneTimeMedia.sha256 &&
          !fs.existsSync(manifest.recoveryMarker) &&
          !fs.existsSync(manifest.secondOneTimeStage) &&
          fs.existsSync(secondOneTimeRecovered) &&
          oneTimeNames.includes(manifest.secondOneTimeMedia.recoveredName) &&
          sha(fs.readFileSync(secondOneTimeRecovered)) ===
            manifest.secondOneTimeMedia.sha256 &&
          !fs.existsSync(manifest.secondRecoveryMarker),
        recovered: [
          manifest.oneTimeMedia.recoveredName,
          manifest.secondOneTimeMedia.recoveredName,
        ],
      },
      {
        name: "invalid path, corrupt, oversized and non-file recovery records were ignored",
        invariantPassed:
          fs.existsSync(manifest.invalidRecoveryMarker) &&
          fs.existsSync(manifest.corruptRecoveryMarker) &&
          fs.existsSync(manifest.oversizedRecoveryMarker) &&
          fs.lstatSync(manifest.nonFileRecoveryMarker).isDirectory() &&
          sha(fs.readFileSync(manifest.outsideFile)) === sha(outsideBytes),
        invalidRecords: [
          manifest.invalidRecoveryMarker,
          manifest.corruptRecoveryMarker,
          manifest.oversizedRecoveryMarker,
          manifest.nonFileRecoveryMarker,
        ].map(base),
      },
    );
    fs.writeFileSync(
      path.join(directory, "report.json"),
      `${JSON.stringify(report, null, 2)}\n`,
    );
    assert.ok(
      report.checks.every((check) => check.invariantPassed),
      JSON.stringify(report),
    );
  });
});
