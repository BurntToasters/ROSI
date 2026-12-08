import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import http from "node:http";
import assert from "node:assert/strict";
import { browser } from "@wdio/globals";
import { api, waitForAppReady } from "../../helpers/app-bridge.js";

// Acceptance for downloader N5: a failed exit must not write raw source URLs
// into `<data dir>/logs/rosi.log`. yt-dlp names the full URL in its ERROR line
// for a page with no media, so the marker would be logged without redaction.
// The console keeps its existing unredacted stderr echo, which proves the
// marker really reached stderr.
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
const logPath = path.join(dataDir, "logs", "rosi.log");
const marker = `rosi_log_marker_${crypto.randomUUID()}`;
const report = { suite: "log-redaction", checks: [] };
const writeReport = () =>
  fs.writeFileSync(
    path.join(directory, "report.json"),
    `${JSON.stringify(report, null, 2)}\n`,
  );
const record = (name, details) => {
  report.checks.push({ name, ...details });
  writeReport();
};

const readLog = () =>
  fs.existsSync(logPath) ? fs.readFileSync(logPath, "utf8") : "";
const consoleText = () =>
  browser.execute(() => document.getElementById("output")?.textContent ?? "");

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

async function activityFor(url) {
  const response = await api("getDownloadActivity");
  return (response?.data?.entries ?? []).filter(
    (entry) => entry.url === url && entry.completedAt,
  );
}

async function waitForFailed(url, count, message) {
  let entries = [];
  await browser.waitUntil(
    async () => {
      entries = await activityFor(url);
      return entries.length >= count;
    },
    { timeout: 120_000, interval: 250, timeoutMsg: message },
  );
  return entries;
}

function startFixtureServer() {
  const server = http.createServer((request, response) => {
    const url = new URL(request.url, "http://127.0.0.1");
    if (url.pathname === "/empty.html") {
      response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      response.end(
        "<!doctype html><html><head><title>ROSI Empty Page</title></head><body>no media here</body></html>",
      );
      return;
    }
    response.writeHead(404).end("not found");
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve({
        baseUrl: `http://127.0.0.1:${server.address().port}`,
        close: () =>
          new Promise((done) => {
            server.closeAllConnections?.();
            server.close(done);
          }),
      });
    });
  });
}

describe("V5 fix N5: failed-exit log redaction", () => {
  let server;
  let url;

  before(async () => {
    server = await startFixtureServer();
    url = `${server.baseUrl}/empty.html?${marker}`;
    await waitForAppReady();
  });

  after(async () => {
    await server?.close();
  });

  it("redacts the source URL in the failure log while keeping the request usable", async () => {
    await check("failure log redacts the source URL", async () => {
      const started = await api("downloadVideo", {
        url,
        outputPath: downloads,
        convertEnabled: false,
        hookBrowser: false,
        gpuAcceleration: false,
      });
      assert.equal(started.ok, true, JSON.stringify(started));
      assert.equal(started.data?.started, true);
      const entries = await waitForFailed(
        url,
        1,
        "the failing download was not recorded",
      );
      assert.equal(entries[0].outcome, "failed", JSON.stringify(entries[0]));

      // The failure log is written before the completion is routed, so it is
      // already on disk. Wait until the exit line appears to rule out reading
      // too early, then check the marker never entered the file.
      await browser.waitUntil(
        () => readLog().includes("yt-dlp exited with code"),
        {
          timeout: 30_000,
          interval: 100,
          timeoutMsg: "the failed exit was not logged",
        },
      );
      const log = readLog();
      assert.ok(!log.includes(marker), "the failure log kept the URL marker");
      const exitLine = log
        .split("\n")
        .find((line) => line.includes("yt-dlp exited with code"));
      assert.ok(exitLine, "the exit log line is missing");
      assert.match(
        exitLine,
        /yt-dlp exited with code 1:/,
        "the exit log line lost its code",
      );
      assert.ok(
        exitLine.includes("Unsupported URL"),
        "the exit log line lost its non-URL tail text",
      );
      assert.ok(
        exitLine.includes("empty.html"),
        "the exit log line dropped the URL instead of redacting it",
      );
      return { exitLine, markerAbsent: true };
    });

    await check("console keeps the real URL", async () => {
      let text = "";
      await browser.waitUntil(
        async () => {
          text = await consoleText();
          return text.includes(marker);
        },
        {
          timeout: 30_000,
          interval: 100,
          timeoutMsg:
            "the console lost the stderr URL, so this run cannot prove the marker reached stderr",
        },
      );
      assert.ok(
        text.includes("[yt-dlp stderr]"),
        "the console showed the marker without the stderr prefix",
      );
      return { markerInConsole: true };
    });

    await check(
      "replay keeps the full URL and stays out of the log",
      async () => {
        const entries = await activityFor(url);
        assert.equal(entries.length, 1, "the first attempt is missing");
        assert.equal(entries[0].url, url, "activity lost the source URL");

        const replayed = await api("downloadVideo", {
          url,
          outputPath: downloads,
          convertEnabled: false,
          hookBrowser: false,
          gpuAcceleration: false,
        });
        assert.equal(replayed.ok, true, JSON.stringify(replayed));
        assert.equal(replayed.data?.started, true);
        const afterReplay = await waitForFailed(
          url,
          2,
          "the replayed download was not recorded",
        );
        assert.deepEqual(
          [...new Set(afterReplay.map((entry) => entry.outcome))],
          ["failed"],
          JSON.stringify(afterReplay),
        );
        assert.ok(
          afterReplay.every((entry) => entry.url === url),
          "the replayed completion lost the source URL",
        );
        const log = readLog();
        assert.ok(
          !log.includes(marker),
          "the replay wrote the marker to the log",
        );
        return {
          attempts: afterReplay.length,
          markerInLog: log.includes(marker),
        };
      },
    );
  });
});
