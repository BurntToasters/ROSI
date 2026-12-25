import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { browser } from "@wdio/globals";
import {
  clickModalButton,
  reloadRenderer,
  waitForAppReady,
  waitForModal,
} from "../../helpers/ui.js";
import { REPO_ROOT } from "../../helpers/profile.js";
import {
  generateUpdaterSigningKey,
  manifestSignature,
  signUpdateArtifact,
} from "../../helpers/updater-signing.js";
import {
  captureUpdaterStatuses,
  clickManualCheck,
  setUpdateChannel,
} from "../../helpers/updater-engine-fixture.js";

// Self-update hardening (U1-U3 in e2e/v5-fixes/updater-engine/failure-modes.md).
// This suite runs its own slow update server, because it must see the moment the
// client closes an artifact connection (U2) and send a response without a
// Content-Length (U3). The shared fixture server cannot do either.
const EXPECTED_CHECKS = 3;
const MODAL_TIMEOUT = { timeout: 20_000 };
const MANIFEST_SUFFIX = ".json";
const runDirectory = path.join(
  REPO_ROOT,
  "e2e",
  "artifacts",
  "v5-fixes-updater-engine",
  `${new Date().toISOString().replace(/[:.]/g, "-")}-transfer-stop-${process.pid}`,
);
const checks = [];
let scenario = null;

function record(name, details) {
  checks.push({ name, passed: true, ...details });
  writeReport();
}

function writeReport() {
  fs.mkdirSync(runDirectory, { recursive: true });
  const passed =
    checks.length === EXPECTED_CHECKS && checks.every((check) => check.passed);
  const contents = `${JSON.stringify({ area: "updater-engine-transfer-stop", passed, checks }, null, 2)}\n`;
  fs.writeFileSync(path.join(runDirectory, "report.json"), contents);
  fs.writeFileSync(
    path.join(runDirectory, "report.json.sha256"),
    `${crypto.createHash("sha256").update(contents).digest("hex")}  report.json\n`,
  );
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

async function statuses() {
  return browser.execute(() => window.engineStatuses.slice());
}

/**
 * A local signed update server for one scenario.
 * - `whole`: every artifact response has a Content-Length and a full body.
 * - `held`: the first artifact response sends half its body and then waits; only
 *   the client closing the connection ends it. Later responses are whole.
 * - `unsized`: every artifact response is chunked, with no Content-Length.
 */
function startTransferServer({ key, version, payload, fileName, mode }) {
  const artifactPath = `/artifacts/${fileName}`;
  const requests = [];
  const clientClosures = [];
  let heldIssued = false;
  let base = "";
  const server = http.createServer((request, response) => {
    const pathname = new URL(request.url, "http://127.0.0.1").pathname;
    requests.push(pathname);
    if (pathname === `/latest-${osName()}${MANIFEST_SUFFIX}`) {
      const body = JSON.stringify({
        version,
        notes: `Transfer stop ${version}`,
        pub_date: new Date().toISOString(),
        platforms: {
          [stableTarget()]: {
            url: `${base}${artifactPath}`,
            signature: manifestSignature(
              signUpdateArtifact(key, payload, { fileName, version }),
            ),
          },
        },
      });
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(body);
      return;
    }
    if (pathname !== artifactPath) {
      response.writeHead(404, { "Content-Type": "text/plain" });
      response.end("not found");
      return;
    }
    const noteClosure = () => {
      response.on("close", () => {
        if (!response.writableFinished) clientClosures.push(Date.now());
      });
    };
    if (mode === "held" && !heldIssued) {
      heldIssued = true;
      response.writeHead(200, {
        "Content-Type": "application/octet-stream",
        "Content-Length": payload.length,
      });
      response.write(payload.subarray(0, Math.floor(payload.length / 2)));
      noteClosure();
      return;
    }
    if (mode === "unsized") {
      const chunkBytes = 8 * 1024;
      let offset = 0;
      let timer = null;
      response.writeHead(200, { "Content-Type": "application/octet-stream" });
      response.on("close", () => clearTimeout(timer));
      const next = () => {
        if (response.destroyed) return;
        if (offset >= payload.length) {
          response.end();
          return;
        }
        response.write(payload.subarray(offset, offset + chunkBytes));
        offset += chunkBytes;
        timer = setTimeout(next, 120);
      };
      next();
      return;
    }
    response.writeHead(200, {
      "Content-Type": "application/octet-stream",
      "Content-Length": payload.length,
    });
    response.end(payload);
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      base = `http://127.0.0.1:${server.address().port}`;
      resolve({
        base,
        endpoint: `${base}/latest-{{target}}${MANIFEST_SUFFIX}`,
        requests,
        clientClosures,
        artifactRequests: () =>
          requests.filter((item) => item.startsWith("/artifacts/")).length,
        close: () =>
          new Promise((done) => {
            server.closeAllConnections();
            server.close(() => done());
          }),
      });
    });
  });
}

async function startScenario(options) {
  if (scenario) await scenario.close();
  await reloadRenderer();
  await setUpdateChannel("stable");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rosi-transfer-stop-"));
  const key = generateUpdaterSigningKey(dir);
  const server = await startTransferServer({ key, ...options });
  const outcome = await browser.executeAsync(
    (config, done) => {
      window.__TAURI__.core.invoke("e2e_configure_updater", { config }).then(
        () => done({ ok: true }),
        (error) => done({ error: String(error) }),
      );
    },
    {
      endpoint: server.endpoint,
      pubkey: key.pubkey,
      isPackaged: true,
      isFlatpak: false,
      betaTarget: "darwin-beta-aarch64-app",
      compactTarget: null,
      disableCompact: true,
      installProbe: true,
      restartRefusals: 0,
    },
  );
  if (!outcome?.ok) {
    await server.close();
    fs.rmSync(dir, { recursive: true, force: true });
    throw new Error(`e2e_configure_updater failed: ${JSON.stringify(outcome)}`);
  }
  await captureUpdaterStatuses("engineStatuses");
  scenario = {
    server,
    close: async () => {
      await server.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
  return scenario;
}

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

describe("Updater engine: transfer stop, unknown size, and the install path", () => {
  before(waitForAppReady);
  after(async () => {
    if (scenario) await scenario.close();
    writeReport();
  });

  it("U2: cancel ends the transfer on the server, and a new check and download proceed", async () => {
    await startScenario({
      version: "9.3.0",
      payload: Buffer.alloc(64 * 1024, 3),
      fileName: "ROSI-9.3.0.bin",
      mode: "held",
    });
    await clickManualCheck();
    await waitForModal("Update Available!", MODAL_TIMEOUT);
    const firstCandidate = (await statuses())
      .filter((event) => event.status === "available")
      .at(-1).candidateId;
    await clickModalButton("Download & Install");
    await browser.waitUntil(() => scenario.server.artifactRequests() === 1, {
      timeout: 20_000,
      interval: 100,
      timeoutMsg: "the transfer never started",
    });
    const feedBeforeCancel = scenario.server.requests.filter((item) =>
      item.startsWith("/latest-"),
    ).length;

    const cancelledAt = Date.now();
    await browser.execute(() =>
      document.getElementById("update-banner-cancel")?.click(),
    );
    await waitForCancelToast();
    // U2-1: the held connection is closed by the client, not by the server.
    await browser.waitUntil(() => scenario.server.clientClosures.length === 1, {
      timeout: 10_000,
      interval: 50,
      timeoutMsg: "the server did not see the cancelled transfer end",
    });
    const endedMs = scenario.server.clientClosures[0] - cancelledAt;
    assert.ok(endedMs < 10_000, `transfer ended ${endedMs} ms after cancel`);

    // U2-2: a check right after the cancel is not refused; it asks the feed.
    await clickManualCheck();
    await waitForModal("Update Available!", MODAL_TIMEOUT);
    const feedAfterCheck = scenario.server.requests.filter((item) =>
      item.startsWith("/latest-"),
    ).length;
    assert.ok(
      feedAfterCheck > feedBeforeCancel,
      "the check did not ask the feed",
    );
    const secondCandidate = (await statuses())
      .filter((event) => event.status === "available")
      .at(-1).candidateId;
    assert.notEqual(secondCandidate, firstCandidate);

    // U2-3: the new download completes; the cancelled candidate never does.
    await clickModalButton("Download & Install");
    await waitForModal("Update Ready!", MODAL_TIMEOUT);
    const downloaded = (await statuses())
      .filter((event) => event.status === "downloaded")
      .map((event) => event.candidateId);
    assert.ok(!downloaded.includes(firstCandidate), JSON.stringify(downloaded));
    assert.ok(downloaded.includes(secondCandidate), JSON.stringify(downloaded));
    await clickModalButton("Later");
    record("U2-cancel-ends-transfer-and-new-check-proceeds", {
      endedMsAfterCancel: endedMs,
      feedRequestsBeforeCancel: feedBeforeCancel,
      feedRequestsAfterCheck: feedAfterCheck,
      cancelledCandidate: firstCandidate,
      freshCandidate: secondCandidate,
    });
  });

  it("U3: a response without Content-Length shows received bytes and speed, not X / X", async () => {
    await startScenario({
      version: "9.4.0",
      payload: Buffer.alloc(32 * 8 * 1024, 4),
      fileName: "ROSI-9.4.0.bin",
      mode: "unsized",
    });
    // ROSI shows no pulse while the system asks for less motion, so this case
    // allows motion whatever the machine is set to. beta4-renderer.spec.js covers
    // reduced motion. Each scenario reloads the page, which drops this.
    await browser.execute(() => {
      const matchMedia = window.matchMedia.bind(window);
      window.matchMedia = (query) =>
        query.includes("prefers-reduced-motion")
          ? Object.assign(new EventTarget(), { matches: false, media: query })
          : matchMedia(query);
      window.u3Progress = [];
      window.__TAURI__.event.listen("updater-progress", (event) => {
        window.u3Progress.push(event.payload);
      });
    });
    await clickManualCheck();
    await waitForModal("Update Available!", MODAL_TIMEOUT);
    await clickModalButton("Download & Install");
    await browser.waitUntil(
      async () => (await browser.execute(() => window.u3Progress.length)) >= 2,
      {
        timeout: 20_000,
        interval: 50,
        timeoutMsg: "no progress events arrived",
      },
    );
    const sample = await browser.execute(() => {
      const bar = document.getElementById("update-banner-bar");
      const wrapper = document.getElementById("update-banner-progress");
      const info = document.getElementById("update-banner-info");
      return {
        info: info?.textContent ?? "",
        // Only the pulse repeats forever. The width transition ends by itself.
        pulsing: (bar?.getAnimations() ?? []).filter(
          (animation) => animation.effect?.getTiming().iterations === Infinity,
        ).length,
        valueNow: wrapper ? wrapper.getAttribute("aria-valuenow") : null,
        progress: window.u3Progress.slice(),
      };
    });
    // U3-1: the engine does not report the bytes received as the total.
    assert.ok(sample.progress.length >= 2, JSON.stringify(sample.progress));
    for (const event of sample.progress) {
      assert.equal(event.total, 0, JSON.stringify(event));
      assert.ok(event.transferred > 0, JSON.stringify(event));
    }
    // U3-2: no " / " total in the banner, a speed, and a pulsing bar.
    assert.ok(sample.info.includes("/s)"), sample.info);
    assert.ok(!sample.info.includes(" / "), sample.info);
    assert.ok(sample.pulsing >= 1, `bar animations: ${sample.pulsing}`);
    assert.equal(sample.valueNow, null, "an unknown total exposed a value");
    await waitForModal("Update Ready!", MODAL_TIMEOUT);
    await clickModalButton("Later");
    record("U3-unsized-progress-is-indeterminate", {
      progressEvents: sample.progress.length,
      banner: sample.info,
      pulsingAnimations: sample.pulsing,
    });
  });

  it("U1: on macOS and Linux the install path still reaches the install and restart once", async () => {
    if (process.platform === "win32") {
      // Windows installs through the NSIS installer; the macOS and Linux
      // install path (U1-1 to U1-5) does not run here.
      record("U1-install-path-not-applicable-on-windows", {
        platform: process.platform,
        applicable: false,
      });
      return;
    }
    await startScenario({
      version: "9.5.0",
      payload: Buffer.from("install path payload"),
      fileName: "ROSI-9.5.0.bin",
      mode: "whole",
    });
    const before = await engineProbe();
    await clickManualCheck();
    await waitForModal("Update Available!", MODAL_TIMEOUT);
    await clickModalButton("Download & Install");
    await waitForModal("Update Ready!", MODAL_TIMEOUT);
    await clickModalButton("Later");
    const candidateId = (await statuses()).find(
      (event) => event.status === "downloaded",
    )?.candidateId;
    assert.ok(candidateId !== undefined, "the download did not finish");

    const install = await invoke("install_update", { candidateId });
    assert.ok(install.ok, JSON.stringify(install));
    const after = await engineProbe();
    // The probe verifies, runs the before-exit flush and records the install.
    // It does not replace the app, so U1-1 to U1-5 are not exercised here.
    assert.equal(
      after.installStarts - before.installStarts,
      1,
      JSON.stringify(after),
    );
    assert.equal(after.installs - before.installs, 1, JSON.stringify(after));
    assert.equal(after.restarts - before.restarts, 1, JSON.stringify(after));
    // The probe restart leaves the process alive, so the preflush marker must
    // be released instead of blocking later state changes.
    assert.equal(
      after.shutdownStarted,
      false,
      "the simulated restart left the shutdown marker latched",
    );
    record("U1-install-path-reaches-install-on-macos-and-linux", {
      platform: process.platform,
      candidateId,
      installs: after.installs - before.installs,
      restarts: after.restarts - before.restarts,
      shutdownStartedAfterProbeRestart: after.shutdownStarted,
    });
  });
});
