// The startup update check Rust runs once after the renderer is ready.
// Failure inventory: startup-check.failure-modes.md.
import assert from "node:assert/strict";
import { browser } from "@wdio/globals";
import {
  api,
  clickById,
  reloadRenderer,
  waitForAppReady,
} from "../../helpers/ui.js";
import { deterministicBytes } from "../../helpers/media-server.js";
import {
  captureUpdaterStatuses,
  startUpdaterFixture,
} from "../../helpers/updater-engine-fixture.js";
import { command, writeEvidence } from "../submit/support.js";

const BETA = "darwin-beta-aarch64-app";
// Longer than the 2 s delay plus a feed request, to prove nothing followed.
const QUIET_MS = 4_000;

const decisions = () => command("e2e_startup_check", { rearm: false });
const rearm = () => command("e2e_startup_check", { rearm: true });

async function decided(expected) {
  await browser.waitUntil(
    async () => (await decisions()).length >= expected.length,
    { timeout: 20_000, timeoutMsg: "the startup check never decided" },
  );
  assert.deepEqual(await decisions(), expected);
}

async function save(patch) {
  const reply = await api("saveSettings", patch);
  assert.equal(reply.ok, true, JSON.stringify(reply));
}

describe("V5 startup update check", () => {
  const checks = [];
  let fixture = null;

  /** A fresh signed feed with nothing newer than this build. */
  const feed = async (options) => {
    await fixture?.close();
    fixture = await startUpdaterFixture({ betaTarget: BETA, ...options });
    fixture.server.publish({
      target: BETA,
      version: "0.0.1",
      payload: deterministicBytes(1024, "startup-check"),
      fileName: "startup-check.app.tar.gz",
    });
    return fixture.server;
  };

  before(async () => {
    await waitForAppReady();
  });

  afterEach(function () {
    checks.push({
      name: this.currentTest.title,
      passed: this.currentTest.state === "passed",
    });
  });

  after(async () => {
    writeEvidence("updater-engine", "startup-check-report.json", checks);
    await save({ firstLaunch: false, checkUpdatesOnStartup: false });
    await fixture?.close();
  });

  it("decides once per process, however often the page loads", async () => {
    await browser.waitUntil(async () => (await decisions()).length > 0, {
      timeout: 20_000,
      timeoutMsg: "the launch never decided",
    });
    const launch = await decisions();
    assert.equal(launch.length, 1, JSON.stringify(launch));
    await reloadRenderer();
    await browser.pause(QUIET_MS);
    assert.deepEqual(await decisions(), launch);
  });

  it("skips the check while the setting is off", async () => {
    const server = await feed();
    await save({ firstLaunch: false, checkUpdatesOnStartup: false });
    await rearm();
    await reloadRenderer();
    await decided(["disabled"]);
    await browser.pause(QUIET_MS);
    assert.deepEqual(server.requests, []);
  });

  it("skips the check in an unpackaged build", async () => {
    const server = await feed({ isPackaged: false });
    await save({ firstLaunch: false, checkUpdatesOnStartup: true });
    await rearm();
    await reloadRenderer();
    await decided(["unpackaged"]);
    await browser.pause(QUIET_MS);
    assert.deepEqual(server.requests, []);
  });

  it("checks once in the background and not again after a reload", async () => {
    const server = await feed();
    await save({
      firstLaunch: false,
      checkUpdatesOnStartup: true,
      updateChannel: "beta",
    });
    await rearm();
    await reloadRenderer();
    await captureUpdaterStatuses("__startupStatuses");
    await decided(["checked"]);
    await browser.pause(QUIET_MS);
    const statuses = await browser.execute(() => window.__startupStatuses);
    assert.deepEqual(
      statuses.filter((status) => status.status === "checking"),
      [{ status: "checking", origin: "background" }],
      JSON.stringify(statuses),
    );
    const asked = server.requests.length;
    assert.ok(asked > 0, "the feed was never asked");

    await reloadRenderer();
    await browser.pause(QUIET_MS);
    assert.deepEqual(await decisions(), ["checked"]);
    assert.equal(server.requests.length, asked);
  });

  it("reads the setting when it checks, not at launch", async () => {
    const server = await feed();
    await save({ firstLaunch: false, checkUpdatesOnStartup: false });
    await rearm();
    await reloadRenderer();
    // Inside the 2 s delay that follows the readiness report.
    await save({ checkUpdatesOnStartup: true });
    await decided(["checked"]);
    await browser.waitUntil(() => server.requests.length > 0, {
      timeoutMsg: "the feed was never asked",
    });
  });

  it("waits for first-launch setup to be skipped, then checks once", async () => {
    const server = await feed();
    await save({
      firstLaunch: true,
      checkUpdatesOnStartup: true,
      updateChannel: "beta",
    });
    await rearm();
    await reloadRenderer();
    await decided(["firstLaunch"]);
    await browser.pause(QUIET_MS);
    assert.deepEqual(server.requests, []);

    await clickById("wizard-skip");
    await decided(["firstLaunch", "checked"]);
    await browser.pause(QUIET_MS);
    const asked = server.requests.length;
    assert.ok(asked > 0, "the feed was never asked");

    await save({ firstLaunch: false, showConsoleOutput: true });
    await browser.pause(QUIET_MS);
    assert.deepEqual(await decisions(), ["firstLaunch", "checked"]);
    assert.equal(server.requests.length, asked);
  });
});
