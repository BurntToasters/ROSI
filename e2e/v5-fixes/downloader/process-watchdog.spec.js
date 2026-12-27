import fs from "node:fs";
import assert from "node:assert/strict";
import { browser } from "@wdio/globals";
import { api, waitForAppReady } from "../../helpers/ui.js";

// Driven by run.mjs (case "process-watchdog"). This spec starts one slow
// download, writes a handshake with the session id, and then waits. The runner
// SIGKILLs ROSI from outside and records every verdict itself, so the session
// dying under this spec is expected. The spec never judges the outcome.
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
const mediaUrl = requiredEnv("ROSI_WATCHDOG_URL");
const queuedUrl = requiredEnv("ROSI_WATCHDOG_QUEUED_URL");
const handshakePath = requiredEnv("ROSI_WATCHDOG_HANDSHAKE");
const killDonePath = requiredEnv("ROSI_WATCHDOG_KILL_DONE");

describe("V5 A8: process watchdog", () => {
  it("starts a slow download and waits for the runner to kill ROSI", async () => {
    await waitForAppReady();
    // This row never starts. The relaunch must still show it as pending.
    assert.equal((await api("addToQueue", [queuedUrl])).ok, true);
    const response = await api("downloadVideo", {
      url: mediaUrl,
      outputPath: downloads,
      convertEnabled: false,
      hookBrowser: false,
      gpuAcceleration: false,
    });
    assert.equal(response.ok, true, JSON.stringify(response));
    assert.equal(response.data.started, true);
    fs.writeFileSync(
      handshakePath,
      `${JSON.stringify({ started: true, sessionId: response.data.sessionId, directory })}\n`,
    );
    // The runner writes kill-done after it has checked the process group. A
    // bounded wait keeps this worker from outliving the runner's own budget.
    await browser.waitUntil(() => fs.existsSync(killDonePath), {
      timeout: 150_000,
      interval: 250,
      timeoutMsg: "the runner never reported the kill check",
    });
  });
});
