import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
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
  captureUpdaterStatuses,
  clickManualCheck,
  setUpdateChannel,
  startUpdaterFixture,
} from "../../helpers/updater-engine-fixture.js";

// Cancelled download (e2e/v5-fixes/updater-engine/cancelled-busy.failure-modes.md,
// U2 rows in failure-modes.md). Cancel aborts the transfer and releases the engine
// at once: a check starts, a stale candidate is refused silently, the aborted
// transfer settles as cancelled, and a fresh download completes. A live (not
// cancelled) transfer keeps its old answers.
const EXPECTED_CHECKS = 7;
const VERSION = "9.0.7";
const ALREADY_IN_PROGRESS = "A download is already in progress.";
// Wave 2: a check while a live transfer holds the engine is refused with reason
// "busy" (src-tauri/src/updater.rs CHECK_BUSY_MESSAGE).
const CHECK_BUSY_TEXT =
  "Another update action is running. Check again when it finishes.";
const ANSWER_LIMIT_MS = 5_000;
// A refused check or download emits no status, and the engine gives no signal
// that it did not. This is how long a stray emit gets to arrive before CB8
// counts events.
const STATUS_EMIT_WINDOW_MS = 500;

const stamp = new Date()
  .toISOString()
  .replaceAll(":", "-")
  .replaceAll(".", "-");
const artifactDir = path.join(
  REPO_ROOT,
  "e2e",
  "artifacts",
  "v5-fixes-updater-engine",
  `${stamp}-cancelled-busy-${process.pid}`,
);
const report = {
  suite: "v5-fixes-updater-engine-cancelled-busy",
  startedAt: new Date().toISOString(),
  platform: process.platform,
  arch: process.arch,
  passed: false,
  checks: [],
};
let fixture = null;

const sha256 = (value) =>
  crypto.createHash("sha256").update(value).digest("hex");

function writeReport() {
  report.passed =
    report.checks.length === EXPECTED_CHECKS &&
    report.checks.every((check) => check.invariantPassed === true);
  fs.mkdirSync(artifactDir, { recursive: true });
  const reportPath = path.join(artifactDir, "report.json");
  const contents = `${JSON.stringify(report, null, 2)}\n`;
  const temporaryPath = `${reportPath}.tmp`;
  fs.writeFileSync(temporaryPath, contents);
  fs.renameSync(temporaryPath, reportPath);
  fs.writeFileSync(
    `${reportPath}.sha256`,
    `${sha256(contents)}  report.json\n`,
  );
}

// One failure-mode row: its body returns the evidence, or throws.
async function recordRow(id, body) {
  try {
    const details = await body();
    report.checks.push({ id, invariantPassed: true, ...details });
  } catch (error) {
    report.checks.push({
      id,
      invariantPassed: false,
      reason: error instanceof Error ? error.message : String(error),
    });
    writeReport();
    throw error;
  }
  writeReport();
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

async function statuses() {
  return browser.execute(() => window.engineStatuses.slice());
}

function requestCount(prefix) {
  return fixture.server.requests.filter((request) =>
    request.path.startsWith(prefix),
  ).length;
}

async function latestCandidate() {
  return (await statuses())
    .filter((event) => event.status === "available")
    .at(-1);
}

/** The `available` events that arrived after the given status count. */
async function availableSince(baseline) {
  return (await statuses())
    .slice(baseline)
    .filter((event) => event.status === "available");
}

async function startScenario(options) {
  if (fixture) await fixture.close();
  await reloadRenderer();
  await setUpdateChannel("stable");
  fixture = await startUpdaterFixture(options);
  await captureUpdaterStatuses("engineStatuses");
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

describe("Updater engine: cancelled download releases the engine", () => {
  before(waitForAppReady);
  after(async () => {
    if (fixture) await fixture.close();
    writeReport();
  });

  it("releases the engine at cancel: a check and a fresh download proceed, and the cancelled transfer settles silently", async () => {
    await startScenario({});
    // The artifact response is held until releaseArtifact runs.
    let releaseArtifact = () => {};
    const gate = new Promise((resolve) => {
      releaseArtifact = resolve;
    });
    fixture.server.publish({
      target: stableTarget(),
      route: osName(),
      version: VERSION,
      payload: Buffer.from("cancelled busy payload"),
      fileName: `ROSI-${VERSION}.bin`,
      gate,
    });
    try {
      await clickManualCheck();
      await waitForModal("Update Available!", { timeout: 20_000 });
      // An accepted manual check announces itself with its origin tag.
      const checkingOrigins = (await statuses())
        .filter((event) => event.status === "checking")
        .map((event) => event.origin);
      assert.ok(
        checkingOrigins.includes("manual"),
        `no manual checking status: ${JSON.stringify(checkingOrigins)}`,
      );
      const { candidateId } = await latestCandidate();
      await clickModalButton("Later");

      // A live transfer, not yet cancelled, keeps the old answers.
      await browser.execute((id) => {
        window.cbHeldResult = undefined;
        window.__TAURI__.core
          .invoke("download_update", { candidateId: id })
          .then((data) => {
            window.cbHeldResult = data;
          });
      }, candidateId);
      await browser.waitUntil(() => requestCount("/artifacts/") === 1, {
        timeout: 20_000,
        interval: 100,
        timeoutMsg: "the held transfer did not start",
      });
      await recordRow("CB8", async () => {
        const feedBefore = requestCount("/latest-");
        const statusBefore = (await statuses()).length;
        const check = await invoke("check_for_updates");
        assert.equal(check.ok, true, JSON.stringify(check));
        assert.equal(check.data?.reason, "busy", JSON.stringify(check));
        assert.equal(
          check.data?.message,
          CHECK_BUSY_TEXT,
          JSON.stringify(check),
        );
        const download = await invoke("download_update", { candidateId });
        assert.equal(
          download.data?.error,
          ALREADY_IN_PROGRESS,
          JSON.stringify(download),
        );
        await new Promise((resolve) =>
          setTimeout(resolve, STATUS_EMIT_WINDOW_MS),
        );
        assert.equal(
          (await statuses()).length,
          statusBefore,
          "a refused check emitted an updater status",
        );
        assert.equal(
          requestCount("/latest-"),
          feedBefore,
          "a check during a live download requested a feed",
        );
        return {
          liveCheckReason: check.data.reason,
          liveDownloadError: download.data.error,
        };
      });

      // Cancel: the transfer is aborted and the engine is free as soon as the
      // cancelled status is emitted.
      await invoke("cancel_update_download");
      await waitForCancelToast();
      await waitForModal(false, { timeoutMsg: "cancel opened a modal" });
      const statusBaseline = (await statuses()).length;
      const feedBaseline = requestCount("/latest-");
      const artifactBaseline = requestCount("/artifacts/");

      const checkStarted = Date.now();
      const check = await invoke("check_for_updates");
      const checkMs = Date.now() - checkStarted;

      await recordRow("CB1", async () => {
        assert.equal(check.ok, true, JSON.stringify(check));
        assert.equal(
          check.data,
          null,
          `a check right after cancel was refused: ${JSON.stringify(check)}`,
        );
        assert.ok(checkMs < ANSWER_LIMIT_MS, `check took ${checkMs} ms`);
        await browser.waitUntil(() => requestCount("/latest-") > feedBaseline, {
          timeout: 20_000,
          interval: 100,
          timeoutMsg: "the check after cancel did not request the feed",
        });
        return { refusal: check.data, checkMs };
      });

      await recordRow("CB2", async () => {
        await browser.waitUntil(
          async () =>
            (await availableSince(statusBaseline)).some(
              (event) => event.version === VERSION,
            ),
          {
            timeout: 20_000,
            interval: 100,
            timeoutMsg: "the check after cancel offered no update",
          },
        );
        const offered = (await availableSince(statusBaseline)).at(-1);
        assert.notEqual(
          offered.candidateId,
          candidateId,
          "the check reused the cancelled candidate",
        );
        return {
          offeredVersion: offered.version,
          candidateId: offered.candidateId,
        };
      });

      await recordRow("CB3", async () => {
        // The cancelled candidate was released with the transfer, so a download
        // for it is refused silently: cancelled, no error, no transfer.
        const stale = await invoke("download_update", { candidateId });
        assert.equal(stale.ok, true, JSON.stringify(stale));
        assert.equal(stale.data?.success, false, JSON.stringify(stale));
        assert.equal(stale.data?.cancelled, true, JSON.stringify(stale));
        assert.equal(stale.data?.error, null, JSON.stringify(stale));
        assert.equal(
          requestCount("/artifacts/"),
          artifactBaseline,
          "a refused download started another transfer",
        );
        return { result: stale.data };
      });

      await recordRow("CB4", async () => {
        // The aborted transfer reports back as cancelled, with no bytes kept.
        await browser.waitUntil(
          () => browser.execute(() => window.cbHeldResult !== undefined),
          {
            timeout: 20_000,
            interval: 100,
            timeoutMsg: "the cancelled transfer did not settle",
          },
        );
        const held = await browser.execute(() => window.cbHeldResult);
        assert.deepEqual(held, {
          success: false,
          cancelled: true,
          error: null,
        });
        const events = (await statuses()).slice(statusBaseline);
        assert.ok(
          !events.some(
            (event) =>
              event.status === "downloaded" &&
              event.candidateId === candidateId,
          ),
          JSON.stringify(events),
        );
        return { held };
      });
      releaseArtifact();

      await recordRow("CB5", async () => {
        // The fresh candidate downloads through one new transfer.
        const fresh = (await availableSince(statusBaseline)).at(-1);
        const download = await invoke("download_update", {
          candidateId: fresh.candidateId,
        });
        assert.equal(download.ok, true, JSON.stringify(download));
        assert.equal(download.data?.success, true, JSON.stringify(download));
        assert.equal(
          requestCount("/artifacts/"),
          artifactBaseline + 1,
          "the fresh download did not start exactly one transfer",
        );
        return {
          candidateId: fresh.candidateId,
          artifactRequests: requestCount("/artifacts/"),
        };
      });
    } finally {
      // Never leave the held response open.
      releaseArtifact();
    }
  });

  it("answers the options commands through the async command path with the same envelope", async () => {
    await recordRow("A5-1", async () => {
      const resolved = await invoke("e2e_resolve_download_options", {
        options: { url: "https://example.com/cancelled-busy-options" },
      });
      assert.equal(resolved.ok, true, JSON.stringify(resolved));
      assert.equal(resolved.data?.ok, true, JSON.stringify(resolved));
      assert.equal(
        resolved.data.data?.url,
        "https://example.com/cancelled-busy-options",
        JSON.stringify(resolved),
      );
      const preset = await invoke("resolve_preset_options", {
        options: { presetId: "cancelled-busy-missing-preset" },
      });
      assert.equal(preset.ok, true, JSON.stringify(preset));
      assert.equal(preset.data?.ok, false, JSON.stringify(preset));
      assert.ok(preset.data?.error, JSON.stringify(preset));
      return {
        resolvedUrl: resolved.data.data.url,
        presetError: preset.data.error,
      };
    });
  });
});
