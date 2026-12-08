import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import assert from "node:assert/strict";
import { browser } from "@wdio/globals";
import { api, waitForAppReady } from "../../helpers/app-bridge.js";
import { deterministicBytes, sha256 } from "../../helpers/media-server.js";

// Acceptance for downloader N4: the recovery-record cap must not block later
// downloads, and a failed exit that leaves only yt-dlp output must retire its
// stage. The runner (run.mjs) plants 32 records for absent folders before
// launch; this spec starts its own media server and writes nothing else before
// the app starts.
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
const downloads = requiredEnv("ROSI_E2E_DOWNLOADS");
const dataDir = requiredEnv("ROSI_E2E_DATA_DIR");
const manifest = JSON.parse(
  fs.readFileSync(requiredEnv("ROSI_V5_FIX_STAGING_CAP_MANIFEST"), "utf8"),
);
const recoveryDirectory = path.join(dataDir, "staging-recovery");
const report = { suite: "staging-cap", checks: [] };
const writeReport = () =>
  fs.writeFileSync(
    path.join(directory, "report.json"),
    `${JSON.stringify(report, null, 2)}\n`,
  );
const record = (name, details) => {
  report.checks.push({ name, ...details });
  writeReport();
};

const STAGE_PREFIX = ".rosi-download-";
const stageDirs = () =>
  fs.readdirSync(downloads).filter((name) => name.startsWith(STAGE_PREFIX));
const recoveryRecords = () =>
  fs
    .readdirSync(recoveryDirectory)
    .filter(
      (name) => name.startsWith(".rosi-stage-") && name.endsWith(".json"),
    );
const filesIn = (directoryPath) => {
  try {
    return fs.readdirSync(directoryPath);
  } catch {
    return [];
  }
};

async function check(name, body) {
  try {
    const details = await body();
    record(name, { invariantPassed: true, ...details });
  } catch (error) {
    record(name, {
      invariantPassed: false,
      reason: error instanceof Error ? error.message : String(error),
    });
    throw error;
  }
}

async function waitForActivity(url, timeout, message) {
  let entry = null;
  await browser.waitUntil(
    async () => {
      const response = await api("getDownloadActivity");
      entry = (response?.data?.entries ?? []).find(
        (candidate) => candidate.url === url && candidate.completedAt,
      );
      return Boolean(entry);
    },
    { timeout, interval: 250, timeoutMsg: message },
  );
  return entry;
}

async function startDownload(url) {
  return api("downloadVideo", {
    url,
    outputPath: downloads,
    convertEnabled: false,
    hookBrowser: false,
    gpuAcceleration: false,
  });
}

// The extractor fetches the URL once and accepts the body as a direct media
// file. The second request is the download: it announces the full length, sends
// part of it, then drops the socket. Later requests answer 403, which ends the
// retry quickly and leaves only a partial file in staging.
const PARTIAL_BYTES = 64 * 1024;
const PARTIAL_BODY = 300 * 1024;
function startFixtureServer() {
  const attempts = new Map();
  const requests = [];
  const successBytes = deterministicBytes(256 * 1024, "staging-cap:success");
  const server = http.createServer((request, response) => {
    const url = new URL(request.url, "http://127.0.0.1");
    const key = `${request.method} ${url.pathname}`;
    requests.push({ key, range: request.headers.range ?? null });
    if (url.pathname === "/success.mp4") {
      response.writeHead(200, {
        "Content-Type": "video/mp4",
        "Content-Length": String(successBytes.length),
        "Accept-Ranges": "bytes",
      });
      response.end(request.method === "HEAD" ? undefined : successBytes);
      return;
    }
    if (url.pathname === "/partial.mp4") {
      const attempt = (attempts.get(key) ?? 0) + 1;
      attempts.set(key, attempt);
      if (attempt === 1) {
        response.writeHead(200, {
          "Content-Type": "video/mp4",
          "Content-Length": String(PARTIAL_BODY),
          "Accept-Ranges": "bytes",
        });
        response.end(Buffer.alloc(PARTIAL_BODY, 3));
        return;
      }
      if (attempt === 2) {
        response.writeHead(200, {
          "Content-Type": "video/mp4",
          "Content-Length": String(PARTIAL_BODY),
          "Accept-Ranges": "bytes",
        });
        response.write(Buffer.alloc(PARTIAL_BYTES, 3));
        // Hold the incomplete response long enough for the spec to observe the
        // registered stage and its record, then drop it.
        setTimeout(() => response.destroy(), 1500);
        return;
      }
      response.writeHead(403, { "Content-Type": "text/plain" });
      response.end("forbidden");
      return;
    }
    response.writeHead(404).end("not found");
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve({
        baseUrl: `http://127.0.0.1:${server.address().port}`,
        requests,
        successBytes,
        close: () =>
          new Promise((done) => {
            server.closeAllConnections?.();
            server.close(done);
          }),
      });
    });
  });
}

describe("V5 fix N4: recovery cap and failed-exit cleanup", () => {
  let server;

  before(async () => {
    server = await startFixtureServer();
    await waitForAppReady();
  });

  after(async () => {
    await server?.close();
  });

  it("downloads at the recovery record cap, then discards a failed mid-transfer stage", async () => {
    await check("download succeeds at the recovery record cap", async () => {
      assert.deepEqual(stageDirs(), [], "a stage existed before the download");
      assert.equal(
        recoveryRecords().length,
        manifest.records.length,
        "planted recovery records were not all kept at launch",
      );
      assert.ok(
        manifest.missingFolders.every((folder) => !fs.existsSync(folder)),
        "startup created an absent recovery folder",
      );
      const url = `${server.baseUrl}/success.mp4`;
      const started = await startDownload(url);
      assert.equal(started.ok, true, JSON.stringify(started));
      assert.equal(started.data?.started, true);
      const entry = await waitForActivity(
        url,
        120_000,
        "download at the recovery record cap did not finish",
      );
      assert.equal(entry.outcome, "success", JSON.stringify(entry));
      assert.ok(entry.outputPath, "completion is missing outputPath");
      assert.equal(
        sha256(fs.readFileSync(entry.outputPath)),
        sha256(server.successBytes),
        "the download at the cap did not publish the fixture bytes",
      );
      // Give the stage destructor a moment; it runs after the completion is
      // routed.
      await browser.waitUntil(() => stageDirs().length === 0, {
        timeout: 15_000,
        interval: 100,
        timeoutMsg: "the successful stage was not retired",
      });
      assert.equal(
        recoveryRecords().length,
        manifest.records.length,
        "the unregistered stage changed the planted record count",
      );
      return {
        recordCount: recoveryRecords().length,
        outputSha256: sha256(fs.readFileSync(entry.outputPath)),
      };
    });

    await check(
      "failed mid-transfer download leaves no stage or record",
      async () => {
        // Free the cap so this failing download registers a record of its own.
        for (const marker of recoveryRecords()) {
          fs.rmSync(path.join(recoveryDirectory, marker));
        }
        assert.equal(recoveryRecords().length, 0, "records survived the reset");
        const before = new Set(fs.readdirSync(downloads));
        const url = `${server.baseUrl}/partial.mp4?cleanup=mid-transfer`;
        const started = await startDownload(url);
        assert.equal(started.ok, true, JSON.stringify(started));
        assert.equal(started.data?.started, true);

        let observed = null;
        await browser.waitUntil(
          () => {
            const stages = stageDirs();
            const records = recoveryRecords();
            if (stages.length !== 1 || records.length !== 1) return false;
            const stagePath = path.join(downloads, stages[0]);
            const entries = filesIn(stagePath);
            observed = {
              stage: stages[0],
              records,
              entries,
            };
            return entries.some((name) => name.endsWith(".part"));
          },
          {
            timeout: 30_000,
            interval: 50,
            timeoutMsg:
              "the failing download never showed a registered stage with a partial file",
          },
        );
        assert.ok(
          observed.records.length === 1,
          "the failing stage had no recovery record",
        );

        const entry = await waitForActivity(
          url,
          120_000,
          "the failing download did not finish",
        );
        assert.equal(entry.outcome, "failed", JSON.stringify(entry));
        await browser.waitUntil(
          () => stageDirs().length === 0 && recoveryRecords().length === 0,
          {
            timeout: 15_000,
            interval: 100,
            timeoutMsg:
              "the failed stage or its recovery record survived the exit",
          },
        );
        const finalNames = fs.readdirSync(downloads);
        const published = finalNames.filter(
          (name) => !before.has(name) && !name.startsWith(".rosi-"),
        );
        assert.deepEqual(
          published,
          [],
          `a partial file was published: ${published}`,
        );
        return {
          observedStage: observed.stage,
          observedStageEntries: observed.entries,
          observedRecords: observed.records.length,
          remainingStages: stageDirs(),
          remainingRecords: recoveryRecords().length,
        };
      },
    );
  });
});
