import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import os from "node:os";
import { spawnSync } from "node:child_process";
import assert from "node:assert/strict";
import { browser } from "@wdio/globals";
import { api, waitForAppReady } from "../../helpers/app-bridge.js";

// Acceptance for downloader N4 row 4: a failed merge must keep its completed
// format streams. The local HLS master advertises a video-only variant and an
// audio-only variant; the video playlist is served, the audio playlist answers
// 404. yt-dlp finishes the video stream, fails on audio, and exits non-zero, so
// the stage holds `*.f600.mp4` and no merged output.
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
const ffmpeg = process.env.ROSI_E2E_FFMPEG || "ffmpeg";
const recoveryDirectory = path.join(dataDir, "staging-recovery");
const report = { suite: "retained-format-stream", checks: [] };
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
  fs.existsSync(recoveryDirectory)
    ? fs
        .readdirSync(recoveryDirectory)
        .filter(
          (name) => name.startsWith(".rosi-stage-") && name.endsWith(".json"),
        )
    : [];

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

const HLS_MASTER = [
  "#EXTM3U",
  "#EXT-X-VERSION:3",
  '#EXT-X-STREAM-INF:BANDWIDTH=600000,RESOLUTION=320x180,CODECS="avc1.4d401e"',
  "video/index.m3u8",
  '#EXT-X-STREAM-INF:BANDWIDTH=128000,CODECS="mp4a.40.2"',
  "audio/index.m3u8",
  "",
].join("\n");

function buildVideoVariant() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "rosi-retain-stream-"));
  const target = path.join(root, "video");
  fs.mkdirSync(target, { recursive: true });
  const result = spawnSync(
    ffmpeg,
    [
      "-hide_banner",
      "-loglevel",
      "error",
      "-f",
      "lavfi",
      "-i",
      "testsrc=size=320x180:rate=25:duration=1",
      "-c:v",
      "libx264",
      "-preset",
      "ultrafast",
      "-pix_fmt",
      "yuv420p",
      "-an",
      "-f",
      "hls",
      "-hls_time",
      "1",
      "-hls_playlist_type",
      "vod",
      "-hls_segment_filename",
      path.join(target, "segment%d.ts"),
      path.join(target, "index.m3u8"),
    ],
    { encoding: "utf8" },
  );
  if (result.status !== 0) {
    throw new Error(
      `Could not build the video HLS variant: ${result.error?.message ?? result.stderr}`,
    );
  }
  return root;
}

function startFixtureServer() {
  const mediaRoot = buildVideoVariant();
  const server = http.createServer((request, response) => {
    const pathname = request.url?.split("?")[0] ?? "";
    if (pathname === "/master.m3u8") {
      response
        .writeHead(200, { "content-type": "application/vnd.apple.mpegurl" })
        .end(HLS_MASTER);
      return;
    }
    if (pathname === "/audio/index.m3u8") {
      response
        .writeHead(404, { "content-type": "text/plain" })
        .end("missing audio");
      return;
    }
    const file = path.join(mediaRoot, pathname.replace(/^\//, ""));
    if (file.startsWith(mediaRoot) && fs.existsSync(file)) {
      const type =
        path.extname(file) === ".m3u8"
          ? "application/vnd.apple.mpegurl"
          : "video/mp2t";
      response.writeHead(200, { "content-type": type });
      response.end(fs.readFileSync(file));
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
            server.close(() => {
              fs.rmSync(mediaRoot, { recursive: true, force: true });
              done();
            });
          }),
      });
    });
  });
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

describe("V5 fix N4: a failed merge retains completed format streams", () => {
  let server;

  before(async () => {
    server = await startFixtureServer();
    await waitForAppReady();
  });

  after(async () => {
    await server?.close();
  });

  it("keeps the stage and record when a completed video stream has no merged output", async () => {
    await check("failed merge retains a completed format stream", async () => {
      assert.deepEqual(stageDirs(), [], "a stage existed before the download");
      assert.equal(
        recoveryRecords().length,
        0,
        "a record existed before the download",
      );
      const before = new Set(fs.readdirSync(downloads));
      const url = `${server.baseUrl}/master.m3u8?case=retained-format-stream`;
      const started = await api("downloadVideo", {
        url,
        outputPath: downloads,
        convertEnabled: false,
        hookBrowser: false,
        gpuAcceleration: false,
      });
      assert.equal(started.ok, true, JSON.stringify(started));
      assert.equal(started.data?.started, true);
      const entry = await waitForActivity(
        url,
        120_000,
        "the failed merge did not finish",
      );
      assert.equal(entry.outcome, "failed", JSON.stringify(entry));

      const stages = stageDirs();
      assert.equal(stages.length, 1, `expected one retained stage: ${stages}`);
      const entries = fs.readdirSync(path.join(downloads, stages[0]));
      const streams = entries.filter((name) => /\.f\d+\.[^.]+$/i.test(name));
      assert.ok(
        streams.length > 0,
        `the retained stage has no format stream: ${entries}`,
      );
      const streamSizes = streams.map((name) => ({
        name,
        size: fs.statSync(path.join(downloads, stages[0], name)).size,
      }));
      assert.ok(
        streamSizes.every((stream) => stream.size > 0),
        `a retained format stream is empty: ${JSON.stringify(streamSizes)}`,
      );
      assert.equal(
        recoveryRecords().length,
        1,
        "the retained stage lost its recovery record",
      );
      const records = recoveryRecords();
      const recorded = JSON.parse(
        fs.readFileSync(path.join(recoveryDirectory, records[0]), "utf8"),
      );
      assert.equal(
        recorded.stagePath,
        path.join(downloads, stages[0]),
        "the retained record does not point at the retained stage",
      );
      const published = fs
        .readdirSync(downloads)
        .filter((name) => !before.has(name) && !name.startsWith(".rosi-"));
      assert.deepEqual(
        published,
        [],
        `the failed merge published a file: ${published}`,
      );
      return {
        stage: stages[0],
        entries,
        streamSizes,
        records: recoveryRecords(),
      };
    });
  });
});
