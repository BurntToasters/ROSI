import fs from "node:fs";
import path from "node:path";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { browser } from "@wdio/globals";
import {
  api,
  clickById,
  setControl,
  waitFor,
  clickModalButton,
  modalState,
  reloadRenderer,
  waitForAppReady,
  waitForModal,
} from "../../helpers/ui.js";
import { processesMatching } from "../../helpers/host.js";
import {
  deterministicBytes,
  startMediaServer,
} from "../../helpers/media-server.js";
import { readListFile } from "../../helpers/persisted.js";
import {
  captureUpdaterStatuses,
  clickManualCheck,
  setUpdateChannel,
  startUpdaterFixture,
} from "../../helpers/updater-engine-fixture.js";

// Updater engine failure modes (e2e/v5-fixes/updater-engine/failure-modes.md).
// Each scenario runs the Rust engine against a local signed update server. The
// engine probe counts installs and restarts; scenarios read deltas because the
// probe belongs to the app process.
const EXPECTED_CHECKS = 34;
const BETA = "darwin-beta-aarch64-app";
const MODAL_TIMEOUT = { timeout: 20_000 };
const RESULT_STATUSES = ["available", "not-available", "error"];
const here = path.dirname(fileURLToPath(import.meta.url));
const runDirectory = path.join(
  here,
  "..",
  "..",
  "artifacts",
  "v5-fixes-updater-engine",
  new Date().toISOString().replace(/[:.]/g, "-"),
);
const checks = [];
let fixture = null;

function record(name, details) {
  checks.push({ name, passed: true, ...details });
}

function writeReport() {
  fs.mkdirSync(runDirectory, { recursive: true });
  const passed =
    checks.length === EXPECTED_CHECKS && checks.every((check) => check.passed);
  fs.writeFileSync(
    path.join(runDirectory, "report.json"),
    `${JSON.stringify({ area: "updater-engine", passed, checks }, null, 2)}\n`,
  );
}

const DATA_DIR = process.env.ROSI_E2E_DATA_DIR;

function settingsFile() {
  assert.ok(DATA_DIR, "ROSI_E2E_DATA_DIR is not set");
  return path.join(DATA_DIR, "settings.json");
}

/** Edits the channel on disk only, so the engine gets no channel event. */
function writeChannelOnDisk(channel) {
  const value = JSON.parse(fs.readFileSync(settingsFile(), "utf8"));
  value.updateChannel = channel;
  fs.writeFileSync(settingsFile(), JSON.stringify(value));
}

/** Makes the next channel save fail: the file claims a newer schema. */
function makeSettingsUnsavable() {
  const value = JSON.parse(fs.readFileSync(settingsFile(), "utf8"));
  value.settingsVersion = 9_999;
  fs.writeFileSync(settingsFile(), JSON.stringify(value));
}

function artifactRequestCount() {
  return fixture.server.requests.filter((request) =>
    request.path.startsWith("/artifacts/"),
  ).length;
}

/** Holds a response until the returned release function runs. */
function holdResponse() {
  let release = () => {};
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  return { gate, release };
}

// A cancelled update download reports itself as an info toast, not a modal.
async function waitForCancelToast() {
  await browser.waitUntil(
    () =>
      browser.execute(() =>
        [...document.querySelectorAll(".toast.toast-info .toast-message")].some(
          (element) =>
            element.textContent.includes("The update download was cancelled."),
        ),
      ),
    {
      timeout: 20_000,
      interval: 100,
      timeoutMsg: "the cancelled update download showed no info toast",
    },
  );
}

// A closing prompt keeps its buttons while it fades, and a queued prompt then
// takes its place. The buttons are read only after the fade.
async function dismissModal() {
  let modal = null;
  await browser.waitUntil(
    async () => {
      modal = await modalState();
      return !modal.hiding;
    },
    {
      timeout: 5_000,
      interval: 50,
      timeoutMsg: "the closing prompt never finished its fade",
    },
  );
  if (modal.open) {
    await clickModalButton(modal.buttons.includes("Later") ? "Later" : "OK");
  }
}

async function latestCandidate() {
  return (await statuses("engineStatuses"))
    .filter((event) => event.status === "available")
    .at(-1);
}

function feedTargets(index) {
  return fixture.server.requests
    .slice(index)
    .map((request) => request.path)
    .filter((item) => item.startsWith("/latest-"))
    .map((item) => item.replace(/^\/latest-|\.json$/g, ""));
}

function osName() {
  return { darwin: "darwin", linux: "linux", win32: "windows" }[
    process.platform
  ];
}

function stableTarget() {
  const arch = { arm64: "aarch64", x64: "x86_64" }[process.arch];
  return `${osName()}-${arch}`;
}

async function invoke(command, args) {
  return browser.executeAsync(
    (name, payload, done) => {
      window.__TAURI__.core.invoke(name, payload).then(
        (data) => done({ ok: true, data: data ?? null }),
        (error) => done({ error: String(error) }),
      );
    },
    command,
    args,
  );
}

async function engineProbe() {
  const result = await invoke("e2e_updater_probe");
  assert.ok(result.ok, JSON.stringify(result));
  return result.data;
}

async function statuses(name) {
  return browser.execute((store) => window[store].slice(), name);
}

async function waitForStatus(store, predicate, message, timeout = 20_000) {
  await browser.waitUntil(async () => (await statuses(store)).some(predicate), {
    timeout,
    interval: 100,
    timeoutMsg: message,
  });
}

// Every listener of one event runs in the same burst, so one more task in the
// page means the dialog code has handled an event the test has seen.
function afterPageTurn() {
  return browser.executeAsync((done) => setTimeout(done, 0));
}

async function waitForProbe(predicate, message) {
  await browser.waitUntil(async () => predicate(await engineProbe()), {
    timeout: 10_000,
    interval: 100,
    timeoutMsg: message,
  });
}

/** Whether the Check button still shows the manual check's loading state. */
async function manualCheckLoading() {
  return browser.execute(
    () =>
      document
        .getElementById("checkUpdateBtn")
        ?.classList.contains("loading") === true,
  );
}

/**
 * A channel change starts a background recheck. A check made now goes through
 * the same engine queue and ends with a result event, so past it the recheck
 * has been handled. The caller reads its baselines after this.
 */
async function settleRecheck() {
  const from = (await statuses("engineStatuses")).length;
  const result = await invoke("check_for_updates");
  assert.ok(result.ok, JSON.stringify(result));
  await waitForStatus(
    "engineStatuses",
    (event, index) => index >= from && RESULT_STATUSES.includes(event.status),
    "the settling check reported no result",
  );
}

/** For cleanup: the check returns once the engine has handled any recheck. */
async function settleEngine() {
  await invoke("check_for_updates");
}

/** Starts a check without awaiting it; the command returns when the check settles. */
async function startHeldCheck() {
  await browser.execute(() => {
    window.heldCheckSettled = false;
    window.__TAURI__.core
      .invoke("check_for_updates")
      .catch(() => {})
      .finally(() => {
        window.heldCheckSettled = true;
      });
  });
}

async function waitForHeldCheck(message) {
  await browser.waitUntil(
    () => browser.execute(() => window.heldCheckSettled === true),
    { timeout: 20_000, interval: 100, timeoutMsg: message },
  );
}

/**
 * A cancelled transfer releases the engine at once, with its candidate. A
 * download of that candidate answers "cancelled" from then on.
 */
async function waitForTransferEnded(candidateId, message) {
  await browser.waitUntil(
    async () =>
      (await invoke("download_update", { candidateId })).data?.cancelled ===
      true,
    { timeout: 20_000, interval: 100, timeoutMsg: message },
  );
}

/** Waits until an install has taken the engine. Reads a probe counter only. */
async function waitForInstallStarted(installStartsBefore) {
  await browser.waitUntil(
    async () => (await engineProbe()).installStarts > installStartsBefore,
    {
      timeout: 10_000,
      interval: 50,
      timeoutMsg: "the install did not start",
    },
  );
}

async function startScenario(options) {
  if (fixture) await fixture.close();
  await reloadRenderer();
  await setUpdateChannel(options.channel ?? "stable");
  fixture = await startUpdaterFixture(options);
  await captureUpdaterStatuses("engineStatuses");
}

describe("Updater engine failure modes", () => {
  before(waitForAppReady);
  after(async () => {
    if (fixture) await fixture.close();
    writeReport();
  });

  it("refuses a check in an unpackaged build without any feed request", async () => {
    await startScenario({ isPackaged: false });
    const before = await engineProbe();
    await clickManualCheck();
    const modal = await waitForModal("Development Mode", MODAL_TIMEOUT);
    assert.ok(modal.message.includes("development mode"), modal.message);
    await clickModalButton("OK");
    const feeds = fixture.server.requests.filter((request) =>
      request.path.startsWith("/latest-"),
    );
    assert.equal(feeds.length, 0, JSON.stringify(feeds));
    assert.deepEqual(await engineProbe(), before);
    record("updater-engine-dev-mode-refusal", { feedRequests: feeds.length });
  });

  it("refuses a check on a retired Linux package target without any feed request", async () => {
    await startScenario({
      channel: "beta",
      betaTarget: "linux-beta-x86_64-deb",
    });
    await clickManualCheck();
    const modal = await waitForModal("Update Check Failed", MODAL_TIMEOUT);
    assert.ok(modal.message.includes("DEB and RPM"), modal.message);
    await clickModalButton("OK");
    const feeds = fixture.server.requests.filter((request) =>
      request.path.startsWith("/latest-"),
    );
    assert.equal(feeds.length, 0, JSON.stringify(feeds));
    record("updater-engine-retired-linux-package", {
      feedRequests: feeds.length,
      message: modal.message.split("\n").at(-1),
    });
  });

  it("ignores install and download requests for a candidate that is not pending", async () => {
    await startScenario({});
    fixture.server.publish({
      target: stableTarget(),
      route: osName(),
      version: "9.0.1",
      payload: Buffer.from("candidate mismatch payload"),
      fileName: "ROSI-9.0.1.bin",
    });
    await clickManualCheck();
    await waitForModal("Update Available!", MODAL_TIMEOUT);
    await clickModalButton("Later");
    await waitForStatus(
      "engineStatuses",
      (event) => event.status === "available",
      "the candidate was not offered",
    );
    const offered = (await statuses("engineStatuses")).find(
      (event) => event.status === "available",
    );
    const beforeProbe = await engineProbe();
    const beforeCount = (await statuses("engineStatuses")).length;

    const stale = await invoke("download_update", {
      candidateId: offered.candidateId + 100,
    });
    assert.equal(stale.data?.cancelled, true, JSON.stringify(stale));

    // Nothing is downloaded yet, so install of the offered candidate is an error.
    await invoke("install_update", { candidateId: offered.candidateId });
    await waitForModal("Update Error", MODAL_TIMEOUT);
    await clickModalButton("OK");

    // A stale candidate id is ignored without any event.
    // The command returns once the engine has handled the request, so a stale
    // id is past the point where it would have emitted an event.
    const staleInstall = await invoke("install_update", {
      candidateId: offered.candidateId + 100,
    });
    assert.ok(staleInstall.ok, JSON.stringify(staleInstall));
    await afterPageTurn();
    const after = await statuses("engineStatuses");
    assert.equal(
      after.slice(beforeCount).filter((event) => event.status === "error")
        .length,
      1,
      `stale install produced an event: ${JSON.stringify(after.slice(beforeCount))}`,
    );
    assert.deepEqual(await engineProbe(), beforeProbe);
    assert.equal(
      fixture.server.requests.filter((request) =>
        request.path.startsWith("/artifacts/"),
      ).length,
      0,
    );
    record("updater-engine-candidate-mismatch", {
      staleDownloadCancelled: stale.data.cancelled,
      candidateId: offered.candidateId,
    });
  });

  it("keeps the downloaded candidate when a restart is refused and restarts on retry", async () => {
    await startScenario({ restartRefusals: 1 });
    fixture.server.publish({
      target: stableTarget(),
      route: osName(),
      version: "9.0.2",
      payload: Buffer.from("restart retry payload"),
      fileName: "ROSI-9.0.2.bin",
    });
    const before = await engineProbe();
    await clickManualCheck();
    await waitForModal("Update Available!", MODAL_TIMEOUT);
    await clickModalButton("Download & Install");
    await waitForModal("Update Ready!", MODAL_TIMEOUT);
    await clickModalButton("Later");
    const candidateId = (await statuses("engineStatuses")).find(
      (event) => event.status === "downloaded",
    )?.candidateId;
    assert.ok(candidateId !== undefined, "the download did not finish");

    await invoke("install_update", { candidateId });
    const refused = await waitForModal("Update Error", MODAL_TIMEOUT);
    assert.ok(refused.message.includes("refused"), refused.message);
    await clickModalButton("OK");
    const afterRefusal = await engineProbe();
    assert.equal(afterRefusal.installs - before.installs, 1);
    assert.equal(afterRefusal.refusedRestarts - before.refusedRestarts, 1);
    assert.equal(afterRefusal.restarts - before.restarts, 0);
    // The preflush ran and must be given back: ROSI stays open after a refused
    // restart, so a later Deno install has to be allowed to start.
    assert.equal(
      afterRefusal.shutdownStarted,
      false,
      "a refused restart left the shutdown marker latched",
    );

    // The retry only restarts: the verified bytes are not installed again.
    const retry = await invoke("install_update", { candidateId });
    assert.ok(retry.ok, JSON.stringify(retry));
    await waitForProbe(
      (probe) => probe.restarts - before.restarts >= 1,
      "the retried install did not restart",
    );
    const afterRetry = await engineProbe();
    assert.equal(afterRetry.installs - before.installs, 1);
    assert.equal(afterRetry.restarts - before.restarts, 1);
    assert.equal(
      afterRetry.shutdownStarted,
      false,
      "the simulated restart kept the marker after ROSI stayed alive",
    );
    record("updater-engine-restart-refusal-retry", {
      candidateId,
      refusedRestarts: afterRetry.refusedRestarts - before.refusedRestarts,
      installsAfterRetry: afterRetry.installs - before.installs,
      shutdownMarkerAfterRefusal: afterRefusal.shutdownStarted,
      shutdownMarkerAfterRetry: afterRetry.shutdownStarted,
    });
  });

  it("keeps the candidate and its bytes when the pre-install flush refuses, and installs on retry", async () => {
    assert.ok(DATA_DIR, "ROSI_E2E_DATA_DIR is not set");
    const queueFile = path.join(DATA_DIR, "download-queue.json");
    const backupPath = path.join(DATA_DIR, "download-queue.backup.json");
    const priorBackup = fs.existsSync(backupPath)
      ? fs.readFileSync(backupPath)
      : null;
    try {
      await startScenario({});
      fixture.server.publish({
        target: stableTarget(),
        route: osName(),
        version: "9.0.3",
        payload: Buffer.from("pre-install flush payload"),
        fileName: "ROSI-9.0.3.bin",
      });
      const before = await engineProbe();
      await clickManualCheck();
      await waitForModal("Update Available!", MODAL_TIMEOUT);
      await clickModalButton("Download & Install");
      await waitForModal("Update Ready!", MODAL_TIMEOUT);
      await clickModalButton("Later");
      const candidateId = (await statuses("engineStatuses")).find(
        (event) => event.status === "downloaded",
      )?.candidateId;
      assert.ok(candidateId !== undefined, "the download did not finish");
      const artifactsBefore = artifactRequestCount();

      // Fault: the queue backup path is a directory, so the shutdown flush refuses.
      await invoke("clear_queue");
      fs.rmSync(backupPath, { recursive: true, force: true });
      fs.mkdirSync(backupPath);
      const queued = await invoke("e2e_add_to_queue", {
        urls: ["https://93.184.216.34/updater-pre-install-flush-fault"],
        options: null,
      });
      assert.equal(queued.data?.data?.added, 1, JSON.stringify(queued));
      const latestQueueId = (await invoke("get_queue")).data?.at(-1)?.id;
      assert.ok(latestQueueId);
      await browser.waitUntil(
        () => {
          try {
            return readListFile(queueFile).some(
              (item) => item.id === latestQueueId,
            );
          } catch {
            return false;
          }
        },
        {
          timeout: 10_000,
          interval: 100,
          timeoutMsg: "faulted queue item did not reach the primary file",
        },
      );

      await invoke("install_update", { candidateId });
      const refused = await waitForModal("Update Error", MODAL_TIMEOUT);
      assert.ok(
        refused.message.trim().length > 0,
        "the refusal had no message",
      );
      await clickModalButton("OK");
      // The flush runs before the install, so nothing is installed or restarted.
      const afterRefusal = await engineProbe();
      assert.equal(afterRefusal.installs - before.installs, 0);
      assert.equal(afterRefusal.restarts - before.restarts, 0);
      assert.equal(afterRefusal.refusedRestarts - before.refusedRestarts, 0);
      assert.equal(
        afterRefusal.shutdownStarted,
        false,
        "a refused preflush latched the shutdown marker",
      );
      assert.equal(artifactRequestCount(), artifactsBefore);

      // Remove the fault. The retry installs the kept bytes without a new download.
      fs.rmSync(backupPath, { recursive: true, force: true });
      if (priorBackup) fs.writeFileSync(backupPath, priorBackup);
      const retry = await invoke("install_update", { candidateId });
      assert.ok(retry.ok, JSON.stringify(retry));
      await waitForProbe(
        (probe) => probe.restarts - before.restarts >= 1,
        "the retried install did not restart",
      );
      const afterRetry = await engineProbe();
      assert.equal(afterRetry.installs - before.installs, 1);
      assert.equal(afterRetry.restarts - before.restarts, 1);
      assert.equal(afterRetry.refusedRestarts - before.refusedRestarts, 0);
      assert.equal(
        afterRetry.shutdownStarted,
        false,
        "the simulated restart left the shutdown marker latched",
      );
      assert.equal(artifactRequestCount(), artifactsBefore);
      record("updater-engine-pre-install-flush-retry", {
        candidateId,
        refusal: refused.message,
        installsAfterRefusal: afterRefusal.installs - before.installs,
        installsAfterRetry: afterRetry.installs - before.installs,
        restartsAfterRetry: afterRetry.restarts - before.restarts,
        shutdownMarkerAfterRefusal: afterRefusal.shutdownStarted,
        shutdownMarkerAfterRetry: afterRetry.shutdownStarted,
        downloadsDuringRetry: artifactRequestCount() - artifactsBefore,
      });
    } finally {
      fs.rmSync(backupPath, { recursive: true, force: true });
      if (priorBackup) fs.writeFileSync(backupPath, priorBackup);
      await browser.execute(() => {
        if (
          document.getElementById("app-modal")?.classList.contains("active")
        ) {
          const close = [
            ...document.querySelectorAll("#modal-buttons button"),
          ].find((button) =>
            ["Later", "OK"].includes(button.textContent.trim()),
          );
          close?.click();
        }
      });
      await invoke("clear_queue");
      await browser.waitUntil(
        () => {
          try {
            return (
              readListFile(queueFile).length === 0 &&
              Array.isArray(readListFile(backupPath))
            );
          } catch {
            return false;
          }
        },
        {
          timeout: 10_000,
          interval: 100,
          timeoutMsg: "pre-install flush test queue did not clean up",
        },
      );
    }
  });

  it("discards a download that completes after cancel", async () => {
    let releaseArtifact;
    const gate = new Promise((resolve) => {
      releaseArtifact = resolve;
    });
    await startScenario({});
    fixture.server.publish({
      target: stableTarget(),
      route: osName(),
      version: "9.0.3",
      payload: Buffer.from("cancelled download payload"),
      fileName: "ROSI-9.0.3.bin",
      gate,
    });
    const before = await engineProbe();
    await clickManualCheck();
    await waitForModal("Update Available!", MODAL_TIMEOUT);
    const { candidateId: cancelledCandidateId } = await latestCandidate();
    await clickModalButton("Download & Install");
    await browser.waitUntil(
      () =>
        fixture.server.requests.some((request) =>
          request.path.startsWith("/artifacts/"),
        ),
      {
        timeout: 20_000,
        interval: 100,
        timeoutMsg: "the download never started",
      },
    );
    // Replacing the webview drops all listeners while the native engine lives.
    // No chunk can prompt the fresh renderer to restore the banner.
    await reloadRenderer();
    await captureUpdaterStatuses("engineStatuses");
    await waitFor(() => {
      const banner = document.getElementById("update-banner");
      return banner.classList.contains("active") && !banner.inert;
    }, "active update did not restore its controls");
    const transfer = (await invoke("get_update_transfer")).data;
    assert.equal(transfer.candidateId, cancelledCandidateId);
    assert.equal(transfer.phase, "downloading");
    await invoke("cancel_update_download", {
      candidateId: cancelledCandidateId + 1,
    });
    assert.equal(
      (await invoke("get_update_transfer")).data.phase,
      "downloading",
    );
    await clickById("update-banner-cancel");
    await waitForCancelToast();
    await browser.waitUntil(
      () =>
        fixture.server.requests.some(
          (request) =>
            request.path.startsWith("/artifacts/") && request.disconnected,
        ),
      {
        timeout: 5000,
        timeoutMsg: "Cancel did not disconnect the held package",
      },
    );
    // The cancel notice is a toast, so only a late prompt can be open below.
    await waitForModal(false, MODAL_TIMEOUT);

    releaseArtifact();
    await waitForTransferEnded(
      cancelledCandidateId,
      "the cancelled transfer did not end",
    );
    await afterPageTurn();
    const events = (await statuses("engineStatuses")).map(
      (event) => event.status,
    );
    assert.ok(!events.includes("downloaded"), JSON.stringify(events));
    assert.equal(
      (await modalState()).active,
      false,
      "a late download opened a prompt",
    );
    const after = await engineProbe();
    assert.equal(after.installs - before.installs, 0);
    assert.equal(after.restarts - before.restarts, 0);
    // A second renderer that never saw the terminal event must still find
    // a verified package, without a fresh download or another startup check.
    await clickManualCheck();
    await waitForModal("Update Available!", MODAL_TIMEOUT);
    await clickModalButton("Download & Install");
    await waitForModal("Update Ready!", MODAL_TIMEOUT);
    const ready = (await invoke("get_update_transfer")).data;
    assert.equal(ready.phase, "downloaded");
    await reloadRenderer();
    const replay = await waitForModal("Update Ready!", MODAL_TIMEOUT);
    assert.ok(replay.buttons.includes("Restart Now"));
    await clickModalButton("Later");
    assert.equal(artifactRequestCount(), 2);
    record("updater-engine-download-cancel-discards", {
      events,
      transfer,
      ready,
      disconnected: true,
      installs: after.installs - before.installs,
    });
  });

  it("emits checking before the result of a manual check", async () => {
    await startScenario({});
    fixture.server.publish({
      target: stableTarget(),
      route: osName(),
      version: "9.0.4",
      payload: Buffer.from("checking order payload"),
      fileName: "ROSI-9.0.4.bin",
    });
    const before = (await statuses("engineStatuses")).length;
    await clickManualCheck();
    await waitForModal("Update Available!", MODAL_TIMEOUT);
    await clickModalButton("Later");
    const seen = (await statuses("engineStatuses"))
      .slice(before)
      .map((event) => event.status);
    const checking = seen.indexOf("checking");
    const available = seen.indexOf("available");
    assert.ok(checking >= 0 && available > checking, JSON.stringify(seen));
    record("updater-engine-checking-before-result", { sequence: seen });
  });

  it("settles a manual check when a background check supersedes it", async () => {
    // U4-1: a startup or channel recheck begins while the manual feed is held.
    // The newer check adopts the manual origin, so the button is released by
    // its one result; the fenced manual check emits nothing.
    await startScenario({});
    const held = holdResponse();
    fixture.server.publish({
      target: stableTarget(),
      route: osName(),
      version: "9.0.9",
      payload: Buffer.from("manual supersede payload"),
      fileName: "ROSI-9.0.9.bin",
      manifestGate: held.gate,
    });
    const requestIndex = fixture.server.requests.length;
    const statusIndex = (await statuses("engineStatuses")).length;
    try {
      await clickManualCheck();
      await browser.waitUntil(
        () => feedTargets(requestIndex).includes(osName()),
        {
          timeout: 20_000,
          interval: 100,
          timeoutMsg: "the manual feed was not requested",
        },
      );
      const manualChecking = (await statuses("engineStatuses"))
        .slice(statusIndex)
        .filter((event) => event.status === "checking");
      assert.ok(
        manualChecking.some((event) => event.origin === "manual"),
        JSON.stringify(manualChecking),
      );

      // Not awaited: this background check is held with the manual request.
      await startHeldCheck();
      await browser.waitUntil(() => feedTargets(requestIndex).length >= 2, {
        timeout: 20_000,
        interval: 100,
        timeoutMsg: "the background check did not request the feed",
      });
      held.release();
      await waitForModal("Update Available!", MODAL_TIMEOUT);
      await browser.waitUntil(
        async () => (await manualCheckLoading()) === false,
        {
          timeout: 5_000,
          interval: 100,
          timeoutMsg:
            "the manual check stayed loading after its adopted result",
        },
      );
      const seen = (await statuses("engineStatuses")).slice(statusIndex);
      const checking = seen.filter((event) => event.status === "checking");
      assert.ok(
        checking.filter((event) => event.origin === "manual").length >= 2,
        JSON.stringify(checking),
      );
      const results = seen.filter(
        (event) =>
          RESULT_STATUSES.includes(event.status) ||
          event.status === "downloaded",
      );
      const manualResults = results.filter(
        (event) => event.origin === "manual",
      );
      assert.equal(manualResults.length, 1, JSON.stringify(seen));
      assert.equal(manualResults[0].status, "available", JSON.stringify(seen));
      await clickModalButton("Later");
      record("updater-engine-manual-background-supersede", {
        checkingOrigins: checking.map((event) => event.origin),
        results: results.map((event) => ({
          status: event.status,
          origin: event.origin ?? null,
        })),
      });
    } finally {
      held.release();
      await dismissModal();
    }
  });

  it("reports a feed failure as a feed error and shows it for a manual check", async () => {
    await startScenario({});
    fixture.server.respond(osName(), 500, "controlled feed failure");
    const before = (await statuses("engineStatuses")).length;
    await clickManualCheck();
    const modal = await waitForModal("Update Error", MODAL_TIMEOUT);
    assert.ok(modal.message.length > 0, modal.message);
    await clickModalButton("OK");
    const errors = (await statuses("engineStatuses"))
      .slice(before)
      .filter((event) => event.status === "error");
    assert.equal(errors.length, 1, JSON.stringify(errors));
    assert.equal(errors[0].kind, "feed");
    record("updater-engine-feed-error", { kind: errors[0].kind });
  });

  it("reports a download failure when the archive signature does not match", async () => {
    await startScenario({});
    fixture.server.publish({
      target: stableTarget(),
      route: osName(),
      version: "9.0.5",
      payload: Buffer.from("signed payload"),
      fileName: "ROSI-9.0.5.bin",
    });
    fixture.server.tamper("ROSI-9.0.5.bin", Buffer.from("unsigned substitute"));
    await clickManualCheck();
    await waitForModal("Update Available!", MODAL_TIMEOUT);
    await clickModalButton("Later");
    const offered = (await statuses("engineStatuses")).find(
      (event) => event.status === "available",
    );
    const before = (await statuses("engineStatuses")).length;
    const result = await invoke("download_update", {
      candidateId: offered.candidateId,
    });
    assert.ok(result.data?.error, JSON.stringify(result));
    await waitForModal("Update Error", MODAL_TIMEOUT);
    await clickModalButton("OK");
    const errors = (await statuses("engineStatuses"))
      .slice(before)
      .filter((event) => event.status === "error");
    assert.equal(errors.length, 1, JSON.stringify(errors));
    assert.equal(errors[0].kind, "download");
    record("updater-engine-download-error", { kind: errors[0].kind });
  });

  it("routes compact targets and falls back only when the compact feed fails", async () => {
    // Z03.1, Z03.3 (stable), Z03.4, Z03.6 of e2e/updater-zst.failure-modes.md.
    const compact = `${osName()}-aarch64-app-zst`;
    const feedsSince = (index) =>
      fixture.server.requests
        .slice(index)
        .map((request) => request.path)
        .filter((item) => item.startsWith("/latest-"))
        .map((item) => item.replace(/^\/latest-|\.json$/g, ""));
    const manualCheck = async (expectedTitle) => {
      const requestIndex = fixture.server.requests.length;
      const statusIndex = (await statuses("engineStatuses")).length;
      await clickManualCheck();
      await waitForModal(expectedTitle, MODAL_TIMEOUT);
      await clickModalButton(
        expectedTitle === "ROSI Is Up to Date!" ? "OK" : "Later",
      );
      const settled = (await statuses("engineStatuses"))
        .slice(statusIndex)
        .map((event) => event.status);
      return { feeds: feedsSince(requestIndex), settled };
    };

    // Z03.1: the stable compact target is asked once and its answer is used.
    await startScenario({
      compactTarget: compact,
      disableCompact: false,
      productionTemplates: true,
    });
    fixture.server.publish({
      target: compact,
      version: "9.0.6",
      payload: Buffer.from("compact payload"),
      fileName: "ROSI-9.0.6.app.tar.zst",
    });
    const used = await manualCheck("Update Available!");
    assert.deepEqual(used.feeds, [compact]);
    assert.ok(used.settled.includes("available"), JSON.stringify(used));

    // Z03.4: a compact feed with no newer version is asked again, never falls back.
    fixture.server.publish({
      target: compact,
      version: "1.0.0",
      payload: Buffer.from("older compact payload"),
      fileName: "ROSI-1.0.0.app.tar.zst",
    });
    fixture.server.publish({
      target: stableTarget(),
      route: osName(),
      version: "9.0.7",
      payload: Buffer.from("legacy payload that must not be offered"),
      fileName: "ROSI-9.0.7.app.tar.gz",
    });
    const empty = await manualCheck("ROSI Is Up to Date!");
    assert.deepEqual(empty.feeds, [compact, compact]);
    assert.ok(empty.settled.includes("not-available"), JSON.stringify(empty));

    // Z03.3 (stable): a missing compact feed is not retried in place; the
    // default target is asked once and its update is offered.
    fixture.server.unpublish(compact);
    const fallback = await manualCheck("Update Available!");
    assert.deepEqual(fallback.feeds, [compact, stableTarget(), osName()]);
    const offered = (await statuses("engineStatuses"))
      .filter((event) => event.status === "available")
      .at(-1);
    assert.equal(offered?.version, "9.0.7", JSON.stringify(offered));

    // Z03.6: with no compact target, stable asks the default target and beta
    // asks the beta target, as before 5.1.
    await startScenario({ productionTemplates: true });
    fixture.server.publish({
      target: stableTarget(),
      route: stableTarget(),
      version: "9.0.8",
      payload: Buffer.from("default target payload"),
      fileName: "ROSI-9.0.8.app.tar.gz",
    });
    const plain = await manualCheck("Update Available!");
    assert.deepEqual(plain.feeds, [stableTarget()]);
    const betaIndex = fixture.server.requests.length;
    const betaStatusIndex = (await statuses("engineStatuses")).length;
    await setUpdateChannel("beta");
    await waitForStatus(
      "engineStatuses",
      (event, index) =>
        index >= betaStatusIndex && RESULT_STATUSES.includes(event.status),
      "the channel change did not recheck the beta target",
    );
    const betaFeeds = feedsSince(betaIndex);
    assert.ok(betaFeeds.length >= 1, "the beta target was not requested");
    assert.ok(
      betaFeeds.every((target) => target === "darwin-beta-aarch64-app"),
      JSON.stringify(betaFeeds),
    );
    const stableStatusIndex = (await statuses("engineStatuses")).length;
    await setUpdateChannel("stable");
    await waitForStatus(
      "engineStatuses",
      (event, index) =>
        index >= stableStatusIndex && RESULT_STATUSES.includes(event.status),
      "the channel change back to stable did not recheck",
    );
    record("updater-engine-compact-routing", {
      compactUsed: used.feeds,
      compactEmpty: empty.feeds,
      compactMissing: fallback.feeds,
      noCompactStable: plain.feeds,
      noCompactBeta: betaFeeds,
    });
  });

  it("discards a check result that arrives after the channel changed", async () => {
    // G04: the beta answer is held while the channel moves to stable.
    await startScenario({ channel: "beta" });
    await settleRecheck();
    let releaseBeta = () => {};
    const betaGate = new Promise((resolve) => {
      releaseBeta = resolve;
    });
    try {
      fixture.server.publish({
        target: "darwin-beta-aarch64-app",
        version: "9.1.0-beta.1",
        payload: Buffer.from("stale beta payload"),
        fileName: "ROSI-9.1.0-beta.1.bin",
        manifestGate: betaGate,
      });
      fixture.server.publish({
        target: stableTarget(),
        route: osName(),
        version: "9.1.0",
        payload: Buffer.from("stable payload"),
        fileName: "ROSI-9.1.0.bin",
      });
      const requestIndex = fixture.server.requests.length;
      const statusIndex = (await statuses("engineStatuses")).length;
      // Not awaited: the command returns only when the held check settles.
      await startHeldCheck();
      await browser.waitUntil(
        () => feedTargets(requestIndex).includes("darwin-beta-aarch64-app"),
        {
          timeout: 20_000,
          interval: 100,
          timeoutMsg: "the beta feed was not requested",
        },
      );
      await setUpdateChannel("stable");
      await waitForStatus(
        "engineStatuses",
        (event) => event.status === "available" && event.version === "9.1.0",
        "the stable update was not offered after the channel change",
      );
      releaseBeta();
      // The held check returns once the released beta answer was fenced.
      await waitForHeldCheck("the released beta answer was not handled");
      await afterPageTurn();
      const seen = (await statuses("engineStatuses")).slice(statusIndex);
      assert.ok(
        !seen.some((event) => event.version === "9.1.0-beta.1"),
        JSON.stringify(seen),
      );
      const offered = seen.filter((event) => event.status === "available");
      assert.equal(offered.at(-1)?.version, "9.1.0", JSON.stringify(seen));
      const modal = await modalState();
      if (modal.active && modal.buttons.includes("Later")) {
        await clickModalButton("Later");
      }
      record("updater-engine-stale-check-after-channel-change", {
        feeds: feedTargets(requestIndex),
        offered: offered.map((event) => event.version),
      });
    } finally {
      releaseBeta();
    }
  });

  it("refuses to revalidate until the channel is saved, then rechecks", async () => {
    // G05: a settings.json from a newer schema makes every save fail.
    assert.ok(DATA_DIR, "ROSI_E2E_DATA_DIR is not set");
    const settingsPath = path.join(DATA_DIR, "settings.json");
    await startScenario({ channel: "stable" });
    await settleRecheck();
    fixture.server.publish({
      target: "darwin-beta-aarch64-app",
      version: "9.2.0-beta.1",
      payload: Buffer.from("beta payload after save"),
      fileName: "ROSI-9.2.0-beta.1.bin",
    });
    const original = fs.readFileSync(settingsPath);
    try {
      const newer = JSON.parse(original.toString("utf8"));
      newer.settingsVersion = 9_999;
      fs.writeFileSync(settingsPath, JSON.stringify(newer));
      const requestIndex = fixture.server.requests.length;
      const statusIndex = (await statuses("engineStatuses")).length;
      await setUpdateChannel("beta");
      await waitForStatus(
        "engineStatuses",
        (event) => event.status === "error",
        "the unsaved channel did not refuse the background check",
      );
      await clickManualCheck();
      const modal = await waitForModal("Update Error", MODAL_TIMEOUT);
      assert.match(modal.message, /could not be saved before revalidation/);
      await clickModalButton("OK");
      const errors = (await statuses("engineStatuses"))
        .slice(statusIndex)
        .filter((event) => event.status === "error");
      assert.ok(errors.length >= 2, JSON.stringify(errors));
      assert.ok(
        errors.every((event) => event.kind === "feed"),
        JSON.stringify(errors),
      );
      const feedsWhileUnsaved = feedTargets(requestIndex);
      assert.deepEqual(feedsWhileUnsaved, []);
      assert.equal(
        JSON.parse(fs.readFileSync(settingsPath, "utf8")).settingsVersion,
        9_999,
        "the refused save replaced the newer settings file",
      );

      // The same channel saved successfully counts as a change and rechecks.
      fs.writeFileSync(settingsPath, original);
      const savedIndex = fixture.server.requests.length;
      await setUpdateChannel("beta");
      await waitForStatus(
        "engineStatuses",
        (event) =>
          event.status === "available" && event.version === "9.2.0-beta.1",
        "the saved channel did not recheck the beta feed",
      );
      assert.ok(
        feedTargets(savedIndex).every(
          (target) => target === "darwin-beta-aarch64-app",
        ),
        JSON.stringify(feedTargets(savedIndex)),
      );
      record("updater-engine-channel-save-failure", {
        refusedErrors: errors.length,
        feedsWhileUnsaved,
        feedsAfterSave: feedTargets(savedIndex),
      });
    } finally {
      fs.writeFileSync(settingsPath, original);
      await dismissModal();
      await setUpdateChannel("stable");
      await settleEngine();
    }
  });

  it("unblocks the selected feed after a failed channel edit and Settings Retry", async () => {
    await startScenario({ channel: "stable", productionTemplates: true });
    await settleRecheck();
    fixture.server.respond(BETA, 204);
    const from = fixture.server.requests.length;
    await browser.execute(() => {
      window.extraChannelWrites = 0;
      window.__ROSI_E2E_IPC_STUBS__ ??= {};
      window.__ROSI_E2E_IPC_STUBS__.set_update_channel = () => {
        window.extraChannelWrites++;
        return Promise.reject(new Error("duplicate channel write refused"));
      };
    });
    fs.writeFileSync(
      path.join(DATA_DIR, "e2e-settings-save.json"),
      JSON.stringify({ fail: true }),
    );
    await setControl("updateChannelSelect", "beta");
    await waitFor(
      () => !document.getElementById("retrySettingsSave").hidden,
      "failed channel did not expose Retry",
    );
    await clickManualCheck();
    const error = await waitForModal("Update Error", MODAL_TIMEOUT);
    assert.match(error.message, /could not be saved before revalidation/);
    await clickModalButton("OK");
    assert.deepEqual(feedTargets(from), []);
    await clickById("retrySettingsSave");
    await waitFor(
      () =>
        document.getElementById("settingsSaveFeedback").dataset.state ===
        "saved",
      "Retry did not save the channel",
    );
    await browser.waitUntil(() => feedTargets(from).length === 2, {
      timeout: 10000,
      timeoutMsg: "Retry did not revalidate the beta feed",
    });
    const manual = fixture.server.requests.length;
    await clickManualCheck();
    await waitForModal("ROSI Is Up to Date!", MODAL_TIMEOUT);
    await clickModalButton("OK");
    assert.deepEqual(feedTargets(manual), [BETA, BETA]);
    assert.equal(
      JSON.parse(fs.readFileSync(settingsFile(), "utf8")).updateChannel,
      "beta",
    );
    assert.equal(await browser.execute(() => window.extraChannelWrites), 0);
    record("updater-engine-settings-retry", {
      feeds: feedTargets(from),
      extraWrites: 0,
    });
  });

  it("retries a feed that answers no update once for an explicit target", async () => {
    await startScenario({ channel: "beta" });
    await settleRecheck();
    fixture.server.queueFeed(BETA, [{ status: 204 }]);
    fixture.server.publish({
      target: BETA,
      version: "9.4.0-beta.1",
      payload: Buffer.from("empty feed retry payload"),
      fileName: "ROSI-9.4.0-beta.1.bin",
    });
    const requestIndex = fixture.server.requests.length;
    const statusIndex = (await statuses("engineStatuses")).length;
    await clickManualCheck();
    await waitForModal("Beta Update Available!", MODAL_TIMEOUT);
    await clickModalButton("Later");
    const seen = (await statuses("engineStatuses"))
      .slice(statusIndex)
      .map((event) => event.status);
    const feeds = feedTargets(requestIndex);
    assert.deepEqual(feeds, [BETA, BETA], JSON.stringify(seen));
    assert.ok(seen.includes("available"), JSON.stringify(seen));
    record("updater-engine-feed-empty-retry", { feeds, sequence: seen });
  });

  it("retries a feed error once in place for an explicit target", async () => {
    await startScenario({ channel: "beta" });
    await settleRecheck();
    fixture.server.queueFeed(BETA, [
      { status: 500, body: "controlled retry failure" },
    ]);
    fixture.server.publish({
      target: BETA,
      version: "9.4.1-beta.1",
      payload: Buffer.from("feed error retry payload"),
      fileName: "ROSI-9.4.1-beta.1.bin",
    });
    const requestIndex = fixture.server.requests.length;
    const statusIndex = (await statuses("engineStatuses")).length;
    await clickManualCheck();
    await waitForModal("Beta Update Available!", MODAL_TIMEOUT);
    await clickModalButton("Later");
    const seen = (await statuses("engineStatuses"))
      .slice(statusIndex)
      .map((event) => event.status);
    const feeds = feedTargets(requestIndex);
    assert.deepEqual(feeds, [BETA, BETA], JSON.stringify(seen));
    assert.ok(!seen.includes("error"), JSON.stringify(seen));
    record("updater-engine-feed-error-retry", { feeds, sequence: seen });
  });

  it("discards a check whose target changed during the feed request", async () => {
    await startScenario({});
    await settleRecheck();
    const original = fs.readFileSync(settingsFile());
    const held = holdResponse();
    fixture.server.publish({
      target: stableTarget(),
      route: osName(),
      version: "9.5.0",
      payload: Buffer.from("stale stable payload"),
      fileName: "ROSI-9.5.0.bin",
      manifestGate: held.gate,
    });
    fixture.server.publish({
      target: BETA,
      version: "9.5.1-beta.1",
      payload: Buffer.from("beta target payload"),
      fileName: "ROSI-9.5.1-beta.1.bin",
    });
    const requestIndex = fixture.server.requests.length;
    const statusIndex = (await statuses("engineStatuses")).length;
    try {
      // Not awaited: the command returns only when the held check settles.
      await startHeldCheck();
      await browser.waitUntil(
        () => feedTargets(requestIndex).includes(osName()),
        {
          timeout: 20_000,
          interval: 100,
          timeoutMsg: "the stable feed was not requested",
        },
      );
      // Only the file changes, so the check gets no channel event and stays current.
      writeChannelOnDisk("beta");
      held.release();
      await waitForStatus(
        "engineStatuses",
        (event) =>
          event.status === "available" && event.version === "9.5.1-beta.1",
        "the beta target was not offered after the target changed",
      );
      await dismissModal();
      const seen = (await statuses("engineStatuses")).slice(statusIndex);
      assert.ok(
        !seen.some((event) => event.version === "9.5.0"),
        JSON.stringify(seen),
      );
      const feeds = feedTargets(requestIndex);
      assert.deepEqual(feeds, [osName(), BETA]);
      record("updater-engine-target-changed-during-feed", {
        feeds,
        offered: seen
          .filter((event) => event.status === "available")
          .map((event) => event.version),
      });
    } finally {
      held.release();
      fs.writeFileSync(settingsFile(), original);
      await dismissModal();
    }
  });

  it("re-resolves the target after a feed error and restarts when it changed", async () => {
    await startScenario({ channel: "beta" });
    await settleRecheck();
    const original = fs.readFileSync(settingsFile());
    const held = holdResponse();
    fixture.server.respond(BETA, 500, "held feed failure", { gate: held.gate });
    fixture.server.publish({
      target: stableTarget(),
      route: osName(),
      version: "9.6.0",
      payload: Buffer.from("recheck stable payload"),
      fileName: "ROSI-9.6.0.bin",
    });
    const requestIndex = fixture.server.requests.length;
    const statusIndex = (await statuses("engineStatuses")).length;
    try {
      await startHeldCheck();
      await browser.waitUntil(() => feedTargets(requestIndex).includes(BETA), {
        timeout: 20_000,
        interval: 100,
        timeoutMsg: "the beta feed was not requested",
      });
      writeChannelOnDisk("stable");
      held.release();
      await waitForStatus(
        "engineStatuses",
        (event) => event.status === "available" && event.version === "9.6.0",
        "the stable target was not offered after the failed check",
      );
      await dismissModal();
      const seen = (await statuses("engineStatuses")).slice(statusIndex);
      assert.ok(
        !seen.some((event) => event.status === "error"),
        JSON.stringify(seen),
      );
      const feeds = feedTargets(requestIndex);
      assert.deepEqual(feeds, [BETA, BETA, osName()]);
      record("updater-engine-feed-error-recheck", {
        feeds,
        sequence: seen.map((event) => event.status),
      });
    } finally {
      held.release();
      fs.writeFileSync(settingsFile(), original);
      await dismissModal();
    }
  });

  it("ends a feed error silently when the target cannot be resolved", async () => {
    await startScenario({ channel: "beta" });
    await settleRecheck();
    const original = fs.readFileSync(settingsFile());
    const held = holdResponse();
    fixture.server.respond(BETA, 500, "held feed failure", { gate: held.gate });
    const requestIndex = fixture.server.requests.length;
    const statusIndex = (await statuses("engineStatuses")).length;
    try {
      await startHeldCheck();
      await browser.waitUntil(() => feedTargets(requestIndex).includes(BETA), {
        timeout: 20_000,
        interval: 100,
        timeoutMsg: "the beta feed was not requested",
      });
      // The refused save leaves the channel unsaved; no recheck starts.
      makeSettingsUnsavable();
      await setUpdateChannel("beta");
      held.release();
      await browser.waitUntil(() => feedTargets(requestIndex).length >= 2, {
        timeout: 20_000,
        interval: 100,
        timeoutMsg: "the feed error was not retried in place",
      });
      // The held check ends silently once the retry fails; it returns then.
      await waitForHeldCheck("the held check did not end");
      await afterPageTurn();
      const seen = (await statuses("engineStatuses")).slice(statusIndex);
      const feeds = feedTargets(requestIndex);
      assert.deepEqual(feeds, [BETA, BETA]);
      assert.ok(
        !seen.some((event) => event.status === "error"),
        JSON.stringify(seen),
      );
      assert.equal(
        (await modalState()).active,
        false,
        "a silent failure opened a prompt",
      );
      record("updater-engine-feed-error-unresolved", {
        feeds,
        sequence: seen.map((event) => event.status),
      });
    } finally {
      held.release();
      fs.writeFileSync(settingsFile(), original);
      // A successful save clears the unsaved channel and rechecks.
      await setUpdateChannel("beta");
      await settleEngine();
      await dismissModal();
    }
  });

  it("reports a manual feed error whose target cannot be re-resolved", async () => {
    // U4-2: the initial target resolves, then the channel save fails while the
    // feed is in flight. The failed re-resolve after the feed error must not
    // leave the manual check silent.
    await startScenario({ channel: "beta" });
    await settleRecheck();
    const original = fs.readFileSync(settingsFile());
    const held = holdResponse();
    fixture.server.respond(BETA, 500, "held manual feed failure", {
      gate: held.gate,
    });
    const requestIndex = fixture.server.requests.length;
    const statusIndex = (await statuses("engineStatuses")).length;
    try {
      await clickManualCheck();
      await browser.waitUntil(() => feedTargets(requestIndex).includes(BETA), {
        timeout: 20_000,
        interval: 100,
        timeoutMsg: "the beta feed was not requested",
      });
      makeSettingsUnsavable();
      await setUpdateChannel("beta");
      held.release();
      await browser.waitUntil(() => feedTargets(requestIndex).length >= 2, {
        timeout: 20_000,
        interval: 100,
        timeoutMsg: "the feed error was not retried in place",
      });
      const modal = await waitForModal("Update Error", MODAL_TIMEOUT);
      assert.ok(modal.message.length > 0, modal.message);
      await clickModalButton("OK");
      assert.equal(
        await manualCheckLoading(),
        false,
        "the manual check stayed loading after the silent re-resolve",
      );
      const seen = (await statuses("engineStatuses")).slice(statusIndex);
      const errors = seen.filter((event) => event.status === "error");
      assert.equal(errors.length, 1, JSON.stringify(seen));
      assert.equal(errors[0].kind, "feed");
      assert.equal(errors[0].origin, "manual");
      record("updater-engine-manual-feed-error-unresolved", {
        feeds: feedTargets(requestIndex),
        sequence: seen.map((event) => event.status),
      });
    } finally {
      held.release();
      fs.writeFileSync(settingsFile(), original);
      // A successful save clears the unsaved channel and rechecks.
      await setUpdateChannel("beta");
      await settleEngine();
      await dismissModal();
    }
  });

  it("reports an installed identity as downloaded without asking the feed", async () => {
    await startScenario({ restartRefusals: 1 });
    fixture.server.publish({
      target: stableTarget(),
      route: osName(),
      version: "9.7.0",
      payload: Buffer.from("installed identity payload"),
      fileName: "ROSI-9.7.0.bin",
    });
    const before = await engineProbe();
    await clickManualCheck();
    await waitForModal("Update Available!", MODAL_TIMEOUT);
    await clickModalButton("Download & Install");
    await waitForModal("Update Ready!", MODAL_TIMEOUT);
    await clickModalButton("Later");
    const candidateId = (await statuses("engineStatuses")).find(
      (event) => event.status === "downloaded",
    )?.candidateId;
    assert.ok(candidateId !== undefined, "the download did not finish");
    await invoke("install_update", { candidateId });
    const refused = await waitForModal("Update Error", MODAL_TIMEOUT);
    assert.ok(refused.message.includes("refused"), refused.message);
    await clickModalButton("OK");
    const afterRefusal = await engineProbe();
    assert.equal(afterRefusal.installs - before.installs, 1);
    assert.equal(afterRefusal.restarts - before.restarts, 0);

    const requestIndex = fixture.server.requests.length;
    const statusIndex = (await statuses("engineStatuses")).length;
    await clickManualCheck();
    await browser.waitUntil(
      async () =>
        (await statuses("engineStatuses"))
          .slice(statusIndex)
          .some(
            (event) =>
              event.status === "downloaded" &&
              event.candidateId === candidateId,
          ),
      {
        timeout: 20_000,
        interval: 100,
        timeoutMsg: "the installed identity was not reported",
      },
    );
    await waitForModal("Update Ready!", MODAL_TIMEOUT);
    await clickModalButton("Later");
    const seen = (await statuses("engineStatuses"))
      .slice(statusIndex)
      .map((event) => event.status);
    const feeds = feedTargets(requestIndex);
    assert.deepEqual(feeds, []);
    assert.ok(!seen.includes("available"), JSON.stringify(seen));
    assert.deepEqual(await engineProbe(), afterRefusal);

    // The retry finishes the pending restart and releases the candidate.
    const retry = await invoke("install_update", { candidateId });
    assert.ok(retry.ok, JSON.stringify(retry));
    await waitForProbe(
      (probe) => probe.restarts - before.restarts >= 1,
      "the retried install did not restart",
    );
    const done = await engineProbe();
    assert.equal(done.installs - before.installs, 1);
    assert.equal(done.restarts - before.restarts, 1);
    record("updater-engine-installed-identity-reported", {
      candidateId,
      feeds,
      sequence: seen,
    });
  });

  it("keeps a downloaded candidate when the same version is offered again", async () => {
    await startScenario({});
    fixture.server.publish({
      target: stableTarget(),
      route: osName(),
      version: "9.8.0",
      payload: Buffer.from("same candidate payload"),
      fileName: "ROSI-9.8.0.bin",
    });
    await clickManualCheck();
    await waitForModal("Update Available!", MODAL_TIMEOUT);
    await clickModalButton("Download & Install");
    await waitForModal("Update Ready!", MODAL_TIMEOUT);
    await clickModalButton("Later");
    const { candidateId } = await latestCandidate();
    const requestIndex = fixture.server.requests.length;
    const statusIndex = (await statuses("engineStatuses")).length;
    const artifactsBefore = artifactRequestCount();
    await clickManualCheck();
    await browser.waitUntil(
      async () =>
        (await statuses("engineStatuses"))
          .slice(statusIndex)
          .some(
            (event) =>
              event.status === "downloaded" &&
              event.candidateId === candidateId,
          ),
      {
        timeout: 20_000,
        interval: 100,
        timeoutMsg: "the downloaded candidate was not reported again",
      },
    );
    await waitForModal("Update Ready!", MODAL_TIMEOUT);
    await clickModalButton("Later");
    const seen = (await statuses("engineStatuses"))
      .slice(statusIndex)
      .map((event) => event.status);
    assert.deepEqual(feedTargets(requestIndex), [osName()]);
    assert.ok(!seen.includes("available"), JSON.stringify(seen));
    assert.equal(artifactRequestCount() - artifactsBefore, 0);
    record("updater-engine-same-candidate-redownload-skipped", {
      candidateId,
      sequence: seen,
    });
    // The command returns once the install and restart are done.
    const cleanup = await invoke("install_update", { candidateId });
    assert.ok(cleanup.ok, JSON.stringify(cleanup));
  });

  it("keeps a downloaded candidate on no update and releases an undownloaded one", async () => {
    await startScenario({});
    fixture.server.publish({
      target: stableTarget(),
      route: osName(),
      version: "9.10.0",
      payload: Buffer.from("kept candidate payload"),
      fileName: "ROSI-9.10.0.bin",
    });
    await clickManualCheck();
    await waitForModal("Update Available!", MODAL_TIMEOUT);
    await clickModalButton("Download & Install");
    await waitForModal("Update Ready!", MODAL_TIMEOUT);
    await clickModalButton("Later");
    const keptId = (await latestCandidate()).candidateId;

    // Downloaded: a no-update answer reports the download, not "not available".
    fixture.server.respond(osName(), 204);
    let statusIndex = (await statuses("engineStatuses")).length;
    await clickManualCheck();
    await browser.waitUntil(
      async () =>
        (await statuses("engineStatuses"))
          .slice(statusIndex)
          .some(
            (event) =>
              event.status === "downloaded" && event.candidateId === keptId,
          ),
      {
        timeout: 20_000,
        interval: 100,
        timeoutMsg: "the downloaded candidate was not kept",
      },
    );
    await waitForModal("Update Ready!", MODAL_TIMEOUT);
    await clickModalButton("Later");
    const keptEvents = (await statuses("engineStatuses"))
      .slice(statusIndex)
      .map((event) => event.status);
    assert.ok(
      !keptEvents.includes("not-available"),
      JSON.stringify(keptEvents),
    );
    // The command returns once the install and restart are done.
    const kept = await invoke("install_update", { candidateId: keptId });
    assert.ok(kept.ok, JSON.stringify(kept));

    // Offered but not downloaded: a no-update answer releases it.
    fixture.server.publish({
      target: stableTarget(),
      route: osName(),
      version: "9.10.1",
      payload: Buffer.from("offered candidate payload"),
      fileName: "ROSI-9.10.1.bin",
    });
    await clickManualCheck();
    await waitForModal("Update Available!", MODAL_TIMEOUT);
    await clickModalButton("Later");
    const offeredId = (await latestCandidate()).candidateId;
    fixture.server.respond(osName(), 204);
    statusIndex = (await statuses("engineStatuses")).length;
    await clickManualCheck();
    await waitForModal("ROSI Is Up to Date!", MODAL_TIMEOUT);
    await clickModalButton("OK");
    const released = await invoke("download_update", {
      candidateId: offeredId,
    });
    assert.equal(released.data?.cancelled, true, JSON.stringify(released));
    const notAvailable = (await statuses("engineStatuses"))
      .slice(statusIndex)
      .find((event) => event.status === "not-available");
    assert.ok(notAvailable, "no not-available event followed the release");
    record("updater-engine-not-available-releases-candidate", {
      keptId,
      keptEvents,
      offeredId,
      releasedCancelled: released.data.cancelled,
    });
  });

  it("computes isBeta from the version string on available and not-available events", async () => {
    await startScenario({});
    const statusIndex = (await statuses("engineStatuses")).length;
    const checkAndDismiss = async (version, title, button) => {
      fixture.server.publish({
        target: stableTarget(),
        route: osName(),
        version,
        payload: Buffer.from(`variant ${version}`),
        fileName: `ROSI-${version}.bin`,
      });
      await clickManualCheck();
      await waitForModal(title, MODAL_TIMEOUT);
      await clickModalButton(button);
    };
    await checkAndDismiss("9.9.0-beta.1", "Beta Update Available!", "Later");
    await checkAndDismiss("9.9.1-RC.2", "Beta Update Available!", "Later");
    await checkAndDismiss("9.9.2", "Update Available!", "Later");
    fixture.server.respond(osName(), 204);
    await clickManualCheck();
    await waitForModal("ROSI Is Up to Date!", MODAL_TIMEOUT);
    await clickModalButton("OK");
    const events = (await statuses("engineStatuses"))
      .slice(statusIndex)
      .filter((event) => ["available", "not-available"].includes(event.status))
      .map((event) => ({
        status: event.status,
        version: event.version,
        isBeta: event.isBeta,
      }));
    // not-available reports the running app, which is a beta or a stable build.
    const { version: appVersion } = JSON.parse(
      fs.readFileSync(
        new URL("../../../package.json", import.meta.url),
        "utf8",
      ),
    );
    assert.equal(events.at(-1).version, appVersion, JSON.stringify(events));
    assert.deepEqual(
      events.map((event) => event.isBeta),
      [true, true, false, appVersion.includes("-")],
      JSON.stringify(events),
    );
    for (const event of events) {
      assert.equal(
        event.isBeta,
        /-(beta|alpha|rc)/i.test(event.version),
        JSON.stringify(event),
      );
    }
    record("updater-engine-event-variants", { events });
  });

  it("throttles download progress to 100 ms and never reports above 100 percent", async () => {
    await startScenario({});
    fixture.server.publish({
      target: stableTarget(),
      route: osName(),
      version: "9.14.0",
      payload: Buffer.alloc(3 * 1024 * 1024, 7),
      fileName: "ROSI-9.14.0.bin",
      drip: { chunkBytes: 32 * 1024, intervalMs: 10 },
    });
    await browser.execute(() => {
      window.__progress = [];
      window.__TAURI__.event.listen("updater-progress", (event) => {
        window.__progress.push({ ...event.payload, at: performance.now() });
      });
    });
    await clickManualCheck();
    await waitForModal("Update Available!", MODAL_TIMEOUT);
    const { candidateId } = await latestCandidate();
    await clickModalButton("Download & Install");
    await waitForModal("Update Ready!", MODAL_TIMEOUT);
    await clickModalButton("Later");
    const progress = await browser.execute(() => window.__progress.slice());
    assert.ok(progress.length >= 2, JSON.stringify(progress));
    const gaps = progress
      .slice(1)
      .map((event, index) => event.at - progress[index].at);
    // Gaps are measured at page arrival, which IPC jitter can shorten; the
    // count bound below is the primary proof, so the median only guards gross bursts.
    const sortedGaps = [...gaps].sort((a, b) => a - b);
    const medianGap = sortedGaps[Math.floor(sortedGaps.length / 2)];
    assert.ok(medianGap >= 90, `progress gaps: ${JSON.stringify(gaps)}`);
    assert.ok(
      progress.every((event) => event.percent >= 0 && event.percent <= 100),
      JSON.stringify(progress.map((event) => event.percent)),
    );
    const spanMs = progress.at(-1).at - progress[0].at;
    assert.ok(
      progress.length <= Math.ceil(spanMs / 100) + 1,
      `${progress.length} events in ${spanMs} ms`,
    );

    // A cancelled download emits no more progress.
    await browser.execute((id) => {
      window.__secondDownloadEnded = false;
      window.__TAURI__.core
        .invoke("download_update", { candidateId: id })
        .catch(() => {})
        .finally(() => {
          window.__secondDownloadEnded = true;
        });
    }, candidateId);
    await browser.waitUntil(
      async () =>
        (await browser.execute(() => window.__progress.length)) >=
        progress.length + 2,
      {
        timeout: 20_000,
        interval: 50,
        timeoutMsg: "the second download made no progress",
      },
    );
    await invoke("cancel_update_download");
    await waitForCancelToast();
    const atCancel = await browser.execute(() => window.__progress.length);
    // The cancelled transfer runs on until its body ends; the command returns
    // then, after every late progress callback.
    await browser.waitUntil(
      () => browser.execute(() => window.__secondDownloadEnded === true),
      {
        timeout: 30_000,
        interval: 100,
        timeoutMsg: "the cancelled transfer did not end",
      },
    );
    await afterPageTurn();
    const afterCancel = await browser.execute(() => window.__progress.length);
    assert.equal(afterCancel, atCancel, "progress arrived after the cancel");
    record("updater-engine-download-progress-throttle", {
      events: progress.length,
      minGapMs: Math.min(...gaps),
      spanMs,
      progressAfterCancel: afterCancel - atCancel,
    });
  });

  it("times out a check at 30 seconds without an override", async () => {
    await startScenario({});
    const held = holdResponse();
    fixture.server.respond(osName(), 200, "", { gate: held.gate });
    const statusIndex = (await statuses("engineStatuses")).length;
    try {
      const started = Date.now();
      // Not awaited: the command returns only when the held check settles.
      await browser.execute(() => {
        window.__TAURI__.core.invoke("check_for_updates").catch(() => {});
      });
      await waitForStatus(
        "engineStatuses",
        (event) => event.status === "error",
        "the held check never timed out",
        60_000,
      );
      const elapsedMs = Date.now() - started;
      const error = (await statuses("engineStatuses"))
        .slice(statusIndex)
        .find((event) => event.status === "error");
      assert.equal(error.kind, "feed", JSON.stringify(error));
      assert.ok(
        elapsedMs >= 29_000 && elapsedMs < 45_000,
        `check timed out after ${elapsedMs} ms`,
      );
      record("updater-engine-check-timeout", {
        elapsedMs,
        kind: error.kind,
        message: error.message,
      });
    } finally {
      held.release();
    }
  });

  it("bounds an explicit-target retry with one check deadline error", async () => {
    // U4-5: the first attempt times out, the retry starts, and the whole-check
    // deadline ends it once with a feed error instead of another retry window.
    await startScenario({
      channel: "beta",
      checkTimeoutMs: 1500,
      checkDeadlineMs: 2300,
    });
    await settleRecheck();
    const held = holdResponse();
    fixture.server.publish({
      target: BETA,
      version: "9.17.0-beta.1",
      payload: Buffer.from("deadline payload"),
      fileName: "ROSI-9.17.0-beta.1.bin",
      manifestGate: held.gate,
    });
    const requestIndex = fixture.server.requests.length;
    const statusIndex = (await statuses("engineStatuses")).length;
    try {
      const started = Date.now();
      await clickManualCheck();
      const modal = await waitForModal("Update Error", MODAL_TIMEOUT);
      const elapsedMs = Date.now() - started;
      assert.match(modal.message, /timed out/i);
      await clickModalButton("OK");
      assert.ok(elapsedMs < 10_000, `check ended after ${elapsedMs} ms`);
      const seen = (await statuses("engineStatuses")).slice(statusIndex);
      const errors = seen.filter((event) => event.status === "error");
      assert.equal(errors.length, 1, JSON.stringify(seen));
      assert.equal(errors[0].kind, "feed");
      assert.equal(errors[0].origin, "manual");
      const feeds = feedTargets(requestIndex);
      assert.ok(feeds.length >= 2, JSON.stringify(feeds));
      record("updater-engine-check-deadline", {
        elapsedMs,
        feeds,
        message: errors[0].message,
      });
    } finally {
      held.release();
      await dismissModal();
    }
  });

  it("does not time out a manual check while native retries are still running", async () => {
    // U4-5: the old renderer timer fired at 30 s. A held request that is still
    // inside the native limit must leave the button loading and then settle
    // with the feed result, not a timeout modal.
    await startScenario({
      checkTimeoutMs: 90_000,
      checkDeadlineMs: 150_000,
    });
    await settleRecheck();
    const held = holdResponse();
    fixture.server.publish({
      target: stableTarget(),
      route: osName(),
      version: "9.18.0",
      payload: Buffer.from("slow successful check payload"),
      fileName: "ROSI-9.18.0.bin",
      manifestGate: held.gate,
    });
    const statusIndex = (await statuses("engineStatuses")).length;
    try {
      const started = Date.now();
      await clickManualCheck();
      await waitForStatus(
        "engineStatuses",
        (event, index) =>
          index >= statusIndex &&
          event.status === "checking" &&
          event.origin === "manual",
        "the manual check did not announce itself",
      );
      await new Promise((resolve) => setTimeout(resolve, 32_000));
      const modalWhileHeld = await modalState();
      assert.equal(
        modalWhileHeld.active,
        false,
        `a modal opened while the native check was still running: ${modalWhileHeld.title}`,
      );
      assert.equal(
        await manualCheckLoading(),
        true,
        "the manual check stopped loading before the native result",
      );
      held.release();
      await waitForModal("Update Available!", MODAL_TIMEOUT);
      const elapsedMs = Date.now() - started;
      assert.ok(elapsedMs >= 32_000, `check ended after ${elapsedMs} ms`);
      assert.equal(await manualCheckLoading(), false);
      const seen = (await statuses("engineStatuses")).slice(statusIndex);
      const results = seen.filter(
        (event) =>
          RESULT_STATUSES.includes(event.status) && event.origin === "manual",
      );
      assert.equal(results.length, 1, JSON.stringify(seen));
      await clickModalButton("Later");
      record("updater-engine-manual-timeout-covers-native-retries", {
        elapsedMs,
        results: results.map((event) => event.status),
      });
    } finally {
      held.release();
      await dismissModal();
    }
  });

  it("times out a download at its configured limit and keeps the candidate", async () => {
    await startScenario({ downloadTimeoutMs: 1_500 });
    fixture.server.publish({
      target: stableTarget(),
      route: osName(),
      version: "9.15.0",
      payload: Buffer.alloc(4 * 1024 * 1024, 9),
      fileName: "ROSI-9.15.0.bin",
      drip: { chunkBytes: 64 * 1024, intervalMs: 100 },
    });
    await clickManualCheck();
    await waitForModal("Update Available!", MODAL_TIMEOUT);
    const { candidateId } = await latestCandidate();
    await clickModalButton("Later");
    const started = Date.now();
    const first = await invoke("download_update", { candidateId });
    const elapsedMs = Date.now() - started;
    assert.ok(first.data?.error, JSON.stringify(first));
    // The full body takes about 6 s, so the limit is what ended the transfer.
    assert.ok(elapsedMs >= 1_400 && elapsedMs < 5_000, `${elapsedMs} ms`);
    await waitForModal("Update Error", MODAL_TIMEOUT);
    await clickModalButton("OK");
    const errors = (await statuses("engineStatuses")).filter(
      (event) => event.status === "error",
    );
    assert.equal(errors.length, 1, JSON.stringify(errors));
    assert.equal(errors[0].kind, "download");

    // A failed transfer keeps the candidate, so a retry times out, not cancels.
    const second = await invoke("download_update", { candidateId });
    assert.ok(second.data?.error, JSON.stringify(second));
    await waitForModal("Update Error", MODAL_TIMEOUT);
    await clickModalButton("OK");
    record("updater-engine-download-timeout", {
      candidateId,
      elapsedMs,
      message: first.data.error,
      retainedCandidate: second.data.cancelled !== true,
    });
  });

  it("releases a candidate whose download fails after the bytes arrived", async () => {
    await startScenario({});
    const original = fs.readFileSync(settingsFile());
    const held = holdResponse();
    fixture.server.publish({
      target: stableTarget(),
      route: osName(),
      version: "9.16.0",
      payload: Buffer.from("post completion failure payload"),
      fileName: "ROSI-9.16.0.bin",
      gate: held.gate,
    });
    await clickManualCheck();
    await waitForModal("Update Available!", MODAL_TIMEOUT);
    const { candidateId } = await latestCandidate();
    const statusIndex = (await statuses("engineStatuses")).length;
    try {
      const artifactsBefore = artifactRequestCount();
      await clickModalButton("Download & Install");
      await browser.waitUntil(() => artifactRequestCount() > artifactsBefore, {
        timeout: 20_000,
        interval: 100,
        timeoutMsg: "the download never started",
      });
      // The channel cannot be saved while the bytes are in flight.
      makeSettingsUnsavable();
      await setUpdateChannel("stable");
      held.release();
      const modal = await waitForModal("Update Error", MODAL_TIMEOUT);
      assert.match(modal.message, /could not be saved before revalidation/);
      await clickModalButton("OK");
      const seen = (await statuses("engineStatuses")).slice(statusIndex);
      const errors = seen.filter((event) => event.status === "error");
      assert.equal(errors.length, 1, JSON.stringify(seen));
      assert.equal(errors[0].kind, "download");
      assert.ok(!seen.some((event) => event.status === "downloaded"));
      const released = await invoke("download_update", { candidateId });
      assert.equal(released.data?.cancelled, true, JSON.stringify(released));
      record("updater-engine-download-failure-releases-candidate", {
        candidateId,
        errorKind: errors[0].kind,
        releasedCancelled: released.data.cancelled,
      });
    } finally {
      held.release();
      fs.writeFileSync(settingsFile(), original);
      await setUpdateChannel("stable");
      await settleEngine();
      await dismissModal();
    }
  });

  it("waits for an install that already started before honoring a channel change", async () => {
    await startScenario({ installWriteHoldMs: 3_000 });
    await settleRecheck();
    fixture.server.publish({
      target: stableTarget(),
      route: osName(),
      version: "9.12.0",
      payload: Buffer.from("install hold payload"),
      fileName: "ROSI-9.12.0.bin",
    });
    fixture.server.publish({
      target: BETA,
      version: "9.12.1-beta.1",
      payload: Buffer.from("beta after install payload"),
      fileName: "ROSI-9.12.1-beta.1.bin",
    });
    await clickManualCheck();
    await waitForModal("Update Available!", MODAL_TIMEOUT);
    const { candidateId } = await latestCandidate();
    await clickModalButton("Download & Install");
    await waitForModal("Update Ready!", MODAL_TIMEOUT);
    await clickModalButton("Later");

    const before = await engineProbe();
    assert.equal(
      before.shutdownStarted,
      false,
      "a previous scenario left the shutdown marker latched",
    );
    const requestIndex = fixture.server.requests.length;
    // Not awaited: the command returns once the install has finished.
    await browser.execute((id) => {
      window.__TAURI__.core
        .invoke("install_update", { candidateId: id })
        .catch(() => {});
    }, candidateId);
    // The install holds after it confirms its target and runs its preflush.
    await waitForInstallStarted(before.installStarts);
    await waitForProbe(
      (probe) => probe.shutdownStarted,
      "the in-flight install did not latch the shutdown marker",
    );
    // Change the channel inside the write hold.
    await setUpdateChannel("beta");
    const midInstall = await engineProbe();
    assert.equal(midInstall.installs - before.installs, 0);
    assert.equal(midInstall.restarts - before.restarts, 0);
    // The install confirmed its target and completed its preflush before the
    // write hold, so the shutdown marker is owned by the in-flight install.
    assert.equal(
      midInstall.shutdownStarted,
      true,
      "the held install did not latch the shutdown marker",
    );
    assert.deepEqual(feedTargets(requestIndex), []);

    await browser.waitUntil(
      async () => (await engineProbe()).restarts - before.restarts === 1,
      {
        timeout: 20_000,
        interval: 100,
        timeoutMsg: "the install did not restart",
      },
    );
    const done = await engineProbe();
    assert.equal(done.installs - before.installs, 1);
    assert.equal(done.refusedRestarts - before.refusedRestarts, 0);
    assert.equal(
      done.shutdownStarted,
      false,
      "the simulated restart kept the shutdown marker after ROSI stayed alive",
    );

    // The held channel change rechecks the beta target once the install ends.
    await waitForModal("Beta Update Available!", MODAL_TIMEOUT);
    await clickModalButton("Later");
    const feeds = feedTargets(requestIndex);
    assert.deepEqual(feeds, [BETA]);
    record("updater-engine-channel-change-during-install", {
      midInstall: {
        installs: midInstall.installs - before.installs,
        restarts: midInstall.restarts - before.restarts,
        shutdownStarted: midInstall.shutdownStarted,
      },
      shutdownStartedAfterRestart: done.shutdownStarted,
      feeds,
    });
  });

  it("exits an install whose candidate a channel change released before it confirmed", async () => {
    await startScenario({ installConfirmHoldMs: 1_500 });
    await settleRecheck();
    fixture.server.publish({
      target: stableTarget(),
      route: osName(),
      version: "9.13.0",
      payload: Buffer.from("stale install payload"),
      fileName: "ROSI-9.13.0.bin",
    });
    fixture.server.publish({
      target: BETA,
      version: "9.13.1-beta.1",
      payload: Buffer.from("beta after stale install"),
      fileName: "ROSI-9.13.1-beta.1.bin",
    });
    await clickManualCheck();
    await waitForModal("Update Available!", MODAL_TIMEOUT);
    const { candidateId } = await latestCandidate();
    await clickModalButton("Download & Install");
    await waitForModal("Update Ready!", MODAL_TIMEOUT);
    await clickModalButton("Later");

    const before = await engineProbe();
    const requestIndex = fixture.server.requests.length;
    const statusIndex = (await statuses("engineStatuses")).length;
    // Not awaited: the install waits 1.5 s before it confirms its target.
    await browser.execute((id) => {
      window.__TAURI__.core
        .invoke("install_update", { candidateId: id })
        .catch(() => {});
    }, candidateId);
    await waitForInstallStarted(before.installStarts);
    // Releases the candidate while the install waits for its target check.
    await setUpdateChannel("beta");
    const midInstall = await engineProbe();
    assert.equal(midInstall.installs - before.installs, 0);

    await browser.waitUntil(() => feedTargets(requestIndex).includes(BETA), {
      timeout: 20_000,
      interval: 100,
      timeoutMsg: "the channel change did not recheck the beta target",
    });
    await waitForModal("Beta Update Available!", MODAL_TIMEOUT);
    await clickModalButton("Later");
    const after = await engineProbe();
    assert.equal(after.installs - before.installs, 0);
    assert.equal(after.restarts - before.restarts, 0);
    assert.equal(after.refusedRestarts - before.refusedRestarts, 0);
    const seen = (await statuses("engineStatuses"))
      .slice(statusIndex)
      .map((event) => event.status);
    assert.ok(!seen.includes("error"), JSON.stringify(seen));
    const feeds = feedTargets(requestIndex);
    assert.deepEqual(feeds, [BETA]);

    const released = await invoke("download_update", { candidateId });
    assert.equal(released.data?.cancelled, true, JSON.stringify(released));
    record("updater-engine-install-identity-stale", {
      feeds,
      installs: after.installs - before.installs,
      sequence: seen,
    });
  });

  it("refuses new work after the final install flush and reopens after a failed launch", async () => {
    await startScenario({ installLaunchHoldMs: 5000, launchRefusals: 1 });
    await settleRecheck();
    fixture.server.publish({
      target: stableTarget(),
      route: osName(),
      version: "9.14.7",
      fileName: "ROSI-9.14.7.bin",
      payload: Buffer.from("held installer"),
    });
    await clickManualCheck();
    await waitForModal("Update Available!", MODAL_TIMEOUT);
    const { candidateId } = await latestCandidate();
    await clickModalButton("Download & Install");
    await waitForModal("Update Ready!", MODAL_TIMEOUT);
    await clickModalButton("Later");
    const url = "https://example.com/held-update.mp4";
    const late = url + "?late=1";
    assert.equal((await api("clearQueue")).ok, true);
    assert.equal((await api("addToQueue", [url])).data.added, 1);
    const [pending] = await api("getQueue");
    const before = await engineProbe();
    await browser.execute((id) => {
      void window.__TAURI__.core.invoke("install_update", { candidateId: id });
    }, candidateId);
    await waitForProbe(
      (probe) => probe.launchPending,
      "install never reached its last settle",
    );
    const files = [
      settingsFile(),
      path.join(DATA_DIR, "download-queue.json"),
      path.join(DATA_DIR, "download-activity.json"),
    ];
    const disk = () =>
      files.map((file) =>
        fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null,
      );
    const saved = disk();
    const ticket = await browser.execute(() =>
      window.__ROSI_E2E__.modules.settings.settingsTicket(),
    );
    const refused = await Promise.all([
      api("addToQueue", [late]),
      api("removeFromQueue", pending.id),
      api("startQueue", ticket),
      api("clearQueue"),
      api("cancelQueue"),
      api("saveSettings", { theme: "dark" }),
    ]);
    for (const answer of refused) {
      assert.equal(answer.ok, false, JSON.stringify(answer));
      assert.match(answer.error.message, /install/i);
    }
    const manual = await api("submitDownload", {
      requestId: "held-update-request",
      source: { kind: "fields", text: late, mainUrl: late },
      action: "download",
      ticket,
    });
    assert.ok(
      ["refused", "cancelled"].includes(manual.data?.status),
      JSON.stringify(manual),
    );
    assert.equal((await engineProbe()).launchPending, true);
    assert.deepEqual(await api("getQueue"), [pending]);
    assert.deepEqual(disk(), saved);
    await waitForModal("Update Error", MODAL_TIMEOUT);
    await clickModalButton("OK");
    assert.equal((await api("removeFromQueue", pending.id)).ok, true);
    assert.equal((await invoke("install_update", { candidateId })).ok, true);
    const after = await engineProbe();
    assert.equal(after.installs - before.installs, 1);
    assert.equal(after.restarts - before.restarts, 1);
    assert.equal(artifactRequestCount(), 1);
    record("updater-engine-last-settle", {
      refused: refused.map((answer) => answer.error.message),
      manual: manual.data.status,
      before,
      after,
    });
  });

  it("settles a queue run started while an install holds its shutdown claim", async () => {
    // G36: the hold sits after the install's claim and before the hook's join,
    // so the join finds a completed shutdown and must still stop the run and
    // save the queue and Activity.
    await startScenario({ installWriteHoldMs: 12_000 });
    await settleRecheck();
    fixture.server.publish({
      target: stableTarget(),
      route: osName(),
      version: "9.15.0",
      payload: Buffer.from("settle during hold payload"),
      fileName: "ROSI-9.15.0.bin",
    });
    await clickManualCheck();
    await waitForModal("Update Available!", MODAL_TIMEOUT);
    const { candidateId } = await latestCandidate();
    await clickModalButton("Download & Install");
    await waitForModal("Update Ready!", MODAL_TIMEOUT);
    await clickModalButton("Later");

    const media = await startMediaServer({
      "/settle.mp4": {
        body: deterministicBytes(2 * 1024 * 1024, "settle-during-hold"),
        slow: true,
      },
    });
    const url = `${media.baseUrl}/settle.mp4?run=${Date.now()}`;
    const queueFile = path.join(DATA_DIR, "download-queue.json");
    const activityFile = path.join(DATA_DIR, "download-activity.json");
    try {
      assert.equal((await api("cancelQueue")).ok, true);
      assert.equal((await api("clearQueue")).ok, true);
      const before = await engineProbe();
      assert.equal(
        before.shutdownStarted,
        false,
        "a previous scenario left the shutdown marker latched",
      );
      // Not awaited: the command returns once the install has finished.
      await browser.execute((id) => {
        window.__TAURI__.core
          .invoke("install_update", { candidateId: id })
          .catch(() => {});
      }, candidateId);
      await waitForInstallStarted(before.installStarts);
      await waitForProbe(
        (probe) => probe.shutdownStarted,
        "the in-flight install did not latch the shutdown marker",
      );

      // Inside the hold: the window is usable, so a run can start now.
      assert.equal((await api("addToQueue", [url])).data.added, 1);
      assert.equal((await api("startQueue")).ok, true);
      await browser.waitUntil(
        async () =>
          (await api("getQueue")).some(
            (item) => item.url === url && item.status === "downloading",
          ) && media.requests.some((request) => request.path === "/settle.mp4"),
        {
          timeout: 9_000,
          interval: 100,
          timeoutMsg: "the run did not start inside the install hold",
        },
      );
      const midInstall = await engineProbe();
      assert.equal(
        midInstall.restarts - before.restarts,
        0,
        "the install finished before the run was observed",
      );
      assert.equal(midInstall.shutdownStarted, true);

      await browser.waitUntil(
        async () => (await engineProbe()).restarts - before.restarts === 1,
        {
          timeout: 20_000,
          interval: 100,
          timeoutMsg: "the install did not restart",
        },
      );
      const done = await engineProbe();
      assert.equal(done.installs - before.installs, 1);
      assert.equal(done.refusedRestarts - before.refusedRestarts, 0);
      // The settle neither set nor kept the marker: the install released its
      // own claim after the simulated restart.
      assert.equal(done.shutdownStarted, false);

      // The hook's join stopped the run before the install was recorded.
      assert.deepEqual(processesMatching(media.baseUrl), []);
      const queued = (await api("getQueue")).find((item) => item.url === url);
      assert.notEqual(queued?.status, "downloading", JSON.stringify(queued));
      // The flush ran before the install was recorded, so the files are
      // current now, not after a debounce.
      const onDisk = readListFile(queueFile).find((item) => item.url === url);
      assert.ok(onDisk, "the queue file has no item for the run");
      // A stop is an interruption: the item is requeued, not cancelled.
      assert.equal(onDisk.status, "pending", JSON.stringify(onDisk));
      assert.equal(onDisk.status, queued.status);
      const activity = readListFile(activityFile).filter(
        (entry) => entry.url === url,
      );
      assert.equal(activity.length, 1, JSON.stringify(activity));
      assert.equal(activity[0].outcome, "cancelled", JSON.stringify(activity));
      record("updater-engine-work-during-install-hold", {
        installs: done.installs - before.installs,
        shutdownStartedDuringHold: midInstall.shutdownStarted,
        shutdownStartedAfterRestart: done.shutdownStarted,
        queueStatusOnDisk: onDisk.status,
        activityOutcomeOnDisk: activity[0].outcome,
      });
    } finally {
      await api("cancelQueue");
      await api("clearQueue");
      await media.close();
      await dismissModal();
    }
  });
});
