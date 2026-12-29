import fs from "node:fs";
import path from "node:path";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { browser } from "@wdio/globals";
import { api, waitForAppReady } from "../../helpers/app-bridge.js";
import {
  deterministicBytes,
  sha256,
  startMediaServer,
} from "../../helpers/media-server.js";

// Acceptance for downloader Finding 1: installs must succeed on filesystems
// that reject renameat2/renamex_np flags. The runner (run.mjs) mounts an exFAT
// image under the profile home and sets ROSI_V5_FIX_EXFAT_MOUNT; this spec
// only asserts on it.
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
const mount = requiredEnv("ROSI_V5_FIX_EXFAT_MOUNT");
const report = { finding: 1, platform: process.platform, checks: [] };
const record = (name, details) => {
  report.checks.push({ name, ...details });
  fs.writeFileSync(
    path.join(directory, "report.json"),
    `${JSON.stringify(report, null, 2)}\n`,
  );
};

describe("V5 fix: no-replace install fallback on exFAT", () => {
  it("completes a download and preserves a same-named existing file", async () => {
    await waitForAppReady();
    const mediaBytes = deterministicBytes(256 * 1024, 7);
    const server = await startMediaServer({
      "/fallback.mp4": { body: mediaBytes },
    });
    try {
      const existingName = "fallback.mp4";
      const existingBytes = Buffer.from("USER DATA MUST SURVIVE");
      fs.writeFileSync(path.join(mount, existingName), existingBytes);
      const url = `${server.baseUrl}/fallback.mp4`;
      const response = await api("downloadVideo", {
        url,
        outputPath: mount,
        convertEnabled: false,
        hookBrowser: false,
        gpuAcceleration: false,
      });
      assert.equal(response.ok, true, JSON.stringify(response));
      let completion;
      await browser.waitUntil(
        async () => {
          const activity = await api("getDownloadActivity");
          completion = activity.data.entries.find((item) => item.url === url);
          return Boolean(completion);
        },
        {
          timeout: 120_000,
          interval: 250,
          timeoutMsg: "Download did not finish",
        },
      );
      record("test download completed", {
        invariantPassed: completion.outcome === "success",
        outcome: completion.outcome,
        error: completion.error,
        outputPaths: completion.outputPaths,
        entries: fs.readdirSync(mount, {
          recursive: process.platform === "darwin",
        }),
      });
      const preserved = fs.readFileSync(path.join(mount, existingName));
      record("existing same-named file is untouched", {
        invariantPassed: sha256(preserved) === sha256(existingBytes),
        existingSha256: sha256(existingBytes),
        afterSha256: sha256(preserved),
      });
      const installed = fs
        .readdirSync(mount)
        .filter((name) => name.endsWith(".mp4") && name !== existingName);
      const installedBytes = installed.map((name) =>
        fs.readFileSync(path.join(mount, name)),
      );
      record("download installed under a new name", {
        invariantPassed: installedBytes.some(
          (bytes) => sha256(bytes) === sha256(mediaBytes),
        ),
        installed,
        mediaSha256: sha256(mediaBytes),
        installedSha256: installedBytes.map(sha256),
      });
      // The stage is removed after the download is recorded.
      const leftovers = () =>
        fs.readdirSync(mount).filter((name) => name.startsWith(".rosi-"));
      await browser
        .waitUntil(() => leftovers().length === 0, {
          timeout: 10_000,
          interval: 100,
        })
        .catch(() => {});
      record("no placeholder left behind", {
        invariantPassed: leftovers().length === 0,
        entries: fs.readdirSync(mount),
      });
    } finally {
      await server.close();
    }
    assert.ok(
      report.checks.every((check) => check.invariantPassed !== false),
      "V5 fallback invariant failed; see report.json",
    );
  });

  // DL-1: many network shares refuse the full flush that macOS uses.
  if (process.platform === "darwin") {
    it("publishes when the folder refuses a full flush", async () => {
      const fault = path.join(
        requiredEnv("ROSI_E2E_DATA_DIR"),
        "e2e-full-flush-error",
      );
      const downloads = path.join(requiredEnv("ROSI_E2E_DOWNLOADS"), "flush");
      fs.mkdirSync(downloads, { recursive: true });
      const media = path.join(downloads, "source.mp4");
      execFileSync(process.env.ROSI_E2E_FFMPEG || "ffmpeg", [
        ...["-y", "-loglevel", "error"],
        ...["-f", "lavfi", "-i", "testsrc=size=160x120:rate=10:duration=1"],
        ...["-c:v", "mpeg4", media],
      ]);
      const body = fs.readFileSync(media);
      fs.rmSync(media);
      const server = await startMediaServer({ "/flush.mp4": { body } });
      const run = async (name, error, options = {}) => {
        fs.writeFileSync(fault, String(error));
        const url = `${server.baseUrl}/flush.mp4?${name}`;
        const response = await api("downloadVideo", {
          url,
          outputPath: downloads,
          convertEnabled: false,
          hookBrowser: false,
          gpuAcceleration: false,
          ...options,
        });
        assert.equal(response.ok, true, JSON.stringify(response));
        let entry;
        await browser.waitUntil(
          async () => {
            const activity = await api("getDownloadActivity");
            entry = activity.data.entries.find((item) => item.url === url);
            return Boolean(entry);
          },
          {
            timeout: 120_000,
            interval: 250,
            timeoutMsg: `${name} did not end`,
          },
        );
        return {
          entry,
          used: fs.readFileSync(fault, "utf8").includes("used"),
          size: entry.outputPath ? fs.statSync(entry.outputPath).size : 0,
        };
      };
      try {
        const ENOTSUP = 45;
        const EIO = 5;
        const direct = await run("direct", ENOTSUP);
        record("a refused full flush still publishes the download", {
          invariantPassed:
            direct.used &&
            direct.entry.outcome === "success" &&
            sha256(fs.readFileSync(direct.entry.outputPath)) === sha256(body),
          ...direct,
        });
        const converted = await run("converted", ENOTSUP, {
          convertEnabled: true,
          convertFormat: "mov",
        });
        record("a refused full flush still publishes the conversion", {
          invariantPassed:
            converted.used &&
            converted.entry.outcome === "success" &&
            converted.entry.outputPath.endsWith(".mov") &&
            converted.size > 0,
          ...converted,
        });
        const broken = await run("broken", EIO);
        record("another flush error still stops the publication", {
          invariantPassed: broken.used && broken.entry.outcome === "failed",
          ...broken,
        });
      } finally {
        fs.rmSync(fault, { force: true });
        await server.close();
      }
      assert.ok(
        report.checks.every((check) => check.invariantPassed !== false),
        "the flush fallback failed; see report.json",
      );
    });
  }
});
