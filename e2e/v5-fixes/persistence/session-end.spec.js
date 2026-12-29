// The persistence runner starts this once with the window open and once after
// it was closed. Failure modes: failure-modes.md, "The end of a macOS session".
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { browser } from "@wdio/globals";
import { api, executeClosing, waitForAppReady } from "../../helpers/ui.js";
import { command, DATA_DIR, queuePath } from "../submit/support.js";

const mode = process.env.ROSI_PERSISTENCE_MODE;
const replyPath = path.join(DATA_DIR, "e2e-session-end-reply");
const logPath = path.join(DATA_DIR, "logs/rosi.log");
const url = "https://persistence.invalid/session-end.mp4";
const port = Number(process.env.TAURI_WEBDRIVER_PORT) || 4445;
const observation = { mode, startedAt: new Date().toISOString() };
// NSTerminateCancel and a refused quit both reach the sender as this error.
const userCanceled = -128;

const reply = () =>
  fs.existsSync(replyPath)
    ? JSON.parse(fs.readFileSync(replyPath, "utf8"))
    : null;

async function running() {
  try {
    await fetch(`http://127.0.0.1:${port}/status`, {
      signal: AbortSignal.timeout(1000),
    });
    return true;
  } catch {
    return false;
  }
}

/** ROSI hears of a logout, saves, and then the window stays open after all. */
async function staysOpen() {
  await browser.execute(() => {
    const bridge = window.__ROSI_E2E__.api;
    window.sessionNotify = bridge.notifySettingsFlushed;
    bridge.notifySettingsFlushed = async (generation) => {
      window.sessionGeneration = generation;
    };
  });
  await command("e2e_macos_lifecycle", { action: "logout" });
  let generation;
  await browser.waitUntil(
    async () => {
      generation = await browser.execute(() => window.sessionGeneration);
      return Boolean(generation);
    },
    { timeout: 10_000, interval: 20, timeoutMsg: "the close never began" },
  );
  const early = reply();
  await command("e2e_cancel_close_request", { generation });
  await browser.waitUntil(() => reply() !== null, {
    timeout: 10_000,
    timeoutMsg: "macOS never heard that ROSI stays open",
  });
  observation.stayed = { early, final: reply() };
  assert.equal(early, null, "macOS was told to stop before ROSI had decided");
  assert.equal(reply().error, userCanceled);
  fs.rmSync(replyPath);
  await browser.execute(() => {
    window.__ROSI_E2E__.api.notifySettingsFlushed = window.sessionNotify;
  });
  assert.equal((await api("addToQueue", [url])).data.added, 1);
}

describe("The end of a macOS session", () => {
  after(function () {
    observation.invariantPassed = this.test.parent.tests.every(
      (test) => test.state === "passed",
    );
    observation.finishedAt = new Date().toISOString();
    fs.writeFileSync(
      path.join(process.env.ROSI_PERSISTENCE_ARTIFACTS, "observation.json"),
      JSON.stringify(observation, null, 2),
    );
  });

  it(mode, async () => {
    await waitForAppReady();
    await staysOpen();
    const offset = fs.readFileSync(logPath, "utf8").length;
    assert.equal(await running(), true, "the check cannot see ROSI running");
    globalThis.rosiMainWindowClosed = true;
    const action = mode.endsWith("closed") ? "logout-after-close" : "logout";
    await executeClosing((name) => {
      const { core, window: tauriWindow } = window.__TAURI__;
      void core
        .invoke("e2e_macos_lifecycle", { action: name })
        .then(() =>
          name === "logout"
            ? undefined
            : tauriWindow.getCurrentWindow().close(),
        );
    }, action);
    const deadline = Date.now() + 25_000;
    while ((await running()) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    observation.reply = reply();
    observation.log = fs.readFileSync(logPath, "utf8").slice(offset);
    assert.equal(await running(), false, "ROSI kept running");
    globalThis.rosiProcessEnded = true;
    assert.match(observation.log, /Main window closed\./);
    assert.notEqual(
      observation.reply?.error,
      userCanceled,
      "macOS was told that the user canceled the logout",
    );
    const queue = JSON.parse(fs.readFileSync(queuePath, "utf8"));
    assert.equal((queue.items ?? queue)[0].url, url);
  });
});
