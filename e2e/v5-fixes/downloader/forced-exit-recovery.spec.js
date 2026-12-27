import fs from "node:fs";
import path from "node:path";
import assert from "node:assert/strict";
import { browser } from "@wdio/globals";
import { api, waitForAppReady } from "../../helpers/ui.js";
import {
  deterministicBytes,
  sha256,
  startMediaServer,
} from "../../helpers/media-server.js";

// Driven by run.mjs (case "forced-exit-recovery"). The runner has just sent
// SIGKILL to ROSI during a download. This spec starts the app again on the same
// profile. On Linux the runner gives it a separate session bus.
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
const crash = JSON.parse(
  fs.readFileSync(requiredEnv("ROSI_FORCED_EXIT_MANIFEST"), "utf8"),
);
const report = { suite: "forced-exit-recovery", checks: [] };

async function check(name, body) {
  let result;
  try {
    result = { invariantPassed: true, ...(await body()) };
  } catch (error) {
    result = {
      invariantPassed: false,
      reason: String(error?.message ?? error),
    };
    throw error;
  } finally {
    report.checks.push({ name, ...result });
    fs.writeFileSync(
      path.join(directory, "report.json"),
      `${JSON.stringify(report, null, 2)}\n`,
    );
  }
}

describe("5.2 Beta 2 T1: relaunch after a forced exit", () => {
  let server;

  after(async () => {
    await server?.close();
  });

  it("opens the profile, recovers the stage and keeps the queue", async () => {
    await check("the profile opens again", async () => {
      await waitForAppReady();
      return { sessionBus: process.env.DBUS_SESSION_BUS_ADDRESS ?? null };
    });
    await check("the interrupted stage is recovered once", async () => {
      await browser.waitUntil(
        () => !fs.existsSync(crash.stage) && !fs.existsSync(crash.marker),
        {
          timeout: 30_000,
          interval: 250,
          timeoutMsg: "the killed session's stage or its record is still there",
        },
      );
      const files = fs.readdirSync(downloads).sort();
      assert.deepEqual(files, ["finished (recovered).mp4"]);
      const digest = sha256(fs.readFileSync(path.join(downloads, files[0])));
      assert.equal(digest, crash.finishedSha256);
      return { files, sha256: digest };
    });
    await check("the pending queue row is unchanged", async () => {
      const rows = await api("getQueue");
      assert.deepEqual(
        rows.map(({ url, status }) => ({ url, status })),
        [{ url: crash.queuedUrl, status: "pending" }],
      );
      return { rows: rows.length };
    });
    await check("a new download finishes in this session", async () => {
      const body = deterministicBytes(256 * 1024, "forced-exit-recovery");
      server = await startMediaServer({ "/after-crash.mp4": { body } });
      const started = await api("downloadVideo", {
        url: `${server.baseUrl}/after-crash.mp4`,
        outputPath: downloads,
        convertEnabled: false,
        hookBrowser: false,
        gpuAcceleration: false,
      });
      assert.equal(started.ok, true, JSON.stringify(started));
      let output;
      await browser.waitUntil(
        () => {
          output = fs
            .readdirSync(downloads)
            .find((name) => name.startsWith("after-crash"));
          return output !== undefined;
        },
        { timeout: 60_000, interval: 250 },
      );
      const digest = sha256(fs.readFileSync(path.join(downloads, output)));
      assert.equal(digest, sha256(body));
      return { output, sha256: digest };
    });
  });
});
