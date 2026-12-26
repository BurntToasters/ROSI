import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { browser } from "@wdio/globals";
import {
  activityFor,
  api,
  clickById,
  clickModalButton,
  reloadRenderer,
  restoreBridge,
  setControl,
  waitFor,
  waitForAppReady,
  waitForAutoPreview,
  waitForBackendSetting,
  waitForModal,
} from "../../helpers/ui.js";
import { processesMatching, waitForNoProcess } from "../../helpers/host.js";
import { REPO_ROOT } from "../../helpers/profile.js";

// Failure modes are numbered in wave3-renderer.failure-modes.md. Each check
// lists the rows it covers. Every wait polls a state the renderer or the
// backend sets. A fixed pause appears only where a negative must hold for a
// window, and the case that uses it says so.

const MEDIA = process.env.ROSI_E2E_MEDIA_URL;
const DOWNLOADS = process.env.ROSI_E2E_DOWNLOADS;
const TERMINAL = ["completed", "failed", "cancelled"];
// Everything a fields submission may say. Option values stay out of it.
const SOURCE_KEYS = [
  "kind",
  "text",
  "mainUrl",
  "presetId",
  "presetApplied",
  "formats",
  "playlist",
];

// WebDriver key codes for browser.action("key"). Named keys such as "Escape"
// are not accepted there, so each one is written as its private-use code point.
const KEY_ESCAPE = "\uE00C";
const KEY_END = "\uE010";
const KEY_HOME = "\uE011";
const KEY_ARROW_UP = "\uE013";
const KEY_ARROW_DOWN = "\uE015";

const stamp = new Date()
  .toISOString()
  .replaceAll(":", "-")
  .replaceAll(".", "-");
const artifactDir = path.join(
  REPO_ROOT,
  "e2e",
  "artifacts",
  "v5-fixes-ui-polish",
  `${stamp}-wave3-renderer-${process.pid}`,
);
const reportPath = path.join(artifactDir, "report.json");
const report = {
  suite: "v5-fixes-ui-polish-wave3-renderer",
  startedAt: new Date().toISOString(),
  platform: process.platform,
  arch: process.arch,
  runtime: { node: process.version },
  source: null,
  checks: [],
};

let originalSettings = null;

const sha256 = (value) =>
  crypto.createHash("sha256").update(value).digest("hex");

function colorChannels(value) {
  if (Array.isArray(value)) return value;
  const hex = /^#([\da-f]{3}|[\da-f]{6})$/i.exec(value.trim());
  if (hex) {
    const expanded =
      hex[1].length === 3
        ? [...hex[1]].map((digit) => `${digit}${digit}`).join("")
        : hex[1];
    return [
      Number.parseInt(expanded.slice(0, 2), 16),
      Number.parseInt(expanded.slice(2, 4), 16),
      Number.parseInt(expanded.slice(4, 6), 16),
      1,
    ];
  }
  const match = /^rgba?\(([^)]+)\)$/i.exec(value.trim());
  assert.ok(match, `unsupported computed color ${value}`);
  const channels = match[1]
    .split(/[\s,/]+/)
    .filter(Boolean)
    .map(Number);
  assert.ok(channels.length >= 3, `unsupported computed color ${value}`);
  return [channels[0], channels[1], channels[2], channels[3] ?? 1];
}

function compositeColor(top, bottom) {
  const foreground = colorChannels(top);
  const background = colorChannels(bottom);
  const alpha = foreground[3] ?? 1;
  return [
    foreground[0] * alpha + background[0] * (1 - alpha),
    foreground[1] * alpha + background[1] * (1 - alpha),
    foreground[2] * alpha + background[2] * (1 - alpha),
    1,
  ];
}

function relativeLuminance(color) {
  const [red, green, blue] = colorChannels(color).map((channel) => {
    const value = channel / 255;
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
}

function contrastRatio(left, right) {
  const values = [relativeLuminance(left), relativeLuminance(right)].sort(
    (a, b) => b - a,
  );
  return (values[0] + 0.05) / (values[1] + 0.05);
}

function contrastOnSurface(border, background) {
  return contrastRatio(compositeColor(border, background), background);
}

// Source identity for this report: HEAD, a hash of the tracked diff, and the
// hash of each untracked file. Enough to tell which working tree produced it.
function sourceIdentity() {
  const head = execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: REPO_ROOT,
    encoding: "utf8",
  }).trim();
  const diff = execFileSync("git", ["diff", "HEAD", "--binary"], {
    cwd: REPO_ROOT,
    maxBuffer: 256 * 1024 * 1024,
  });
  const untracked = execFileSync(
    "git",
    ["ls-files", "--others", "--exclude-standard"],
    { cwd: REPO_ROOT, encoding: "utf8" },
  )
    .split("\n")
    .filter(Boolean)
    .sort();
  return {
    head,
    workingTree:
      diff.length === 0 && untracked.length === 0 ? "clean" : "dirty",
    dirtyPatchSha256: sha256(diff),
    untrackedFiles: untracked.map((file) => ({
      path: file,
      sha256: sha256(fs.readFileSync(path.join(REPO_ROOT, file))),
    })),
  };
}

function writeReport() {
  fs.mkdirSync(artifactDir, { recursive: true });
  const contents = `${JSON.stringify(report, null, 2)}\n`;
  const temporaryPath = `${reportPath}.tmp`;
  fs.writeFileSync(temporaryPath, contents);
  fs.renameSync(temporaryPath, reportPath);
  fs.writeFileSync(
    `${reportPath}.sha256`,
    `${sha256(contents)}  report.json\n`,
  );
}

// One check per E2E case. `failureModes` names the rows of
// wave3-renderer.failure-modes.md that the case exercises.
async function scenario(name, failureModes, body) {
  try {
    const details = await body();
    report.checks.push({
      name,
      failureModes,
      status: "passed",
      invariantPassed: true,
      ...details,
    });
    writeReport();
  } catch (error) {
    report.checks.push({
      name,
      failureModes,
      status: "failed",
      invariantPassed: false,
      reason: error instanceof Error ? error.message : String(error),
    });
    writeReport();
    throw error;
  }
}

// ── Settings, page state, and bridge wrappers ───────────────────────────────

// Saves a settings patch through the real backend, then reloads the renderer
// so its controls show the saved values.
// The download profile decides advancedOptions (only "custom" enables the format
// pickers), so every scenario sets the profile and the flag together.
async function applySettings(patch) {
  const current = await api("getSettings");
  const saved = await api("saveSettings", {
    ...current,
    downloadMode: "compatible",
    bestQuality: false,
    audioOnly: false,
    advancedOptions: false,
    denoReminderDismissed: true,
    ...patch,
  });
  assert.equal(saved.ok, true, `saveSettings failed: ${JSON.stringify(saved)}`);
  await reloadRenderer();
}

// A folder under the E2E downloads directory. The backend only accepts folders
// inside the profile's home or an allowed volume, and this one always is.
function scratchFolder() {
  assert.ok(DOWNLOADS, "ROSI_E2E_DOWNLOADS is not set");
  const folder = path.join(DOWNLOADS, "wave3-renderer");
  fs.mkdirSync(folder, { recursive: true });
  return folder;
}

// Sets the URL field the way typing does: value, then an input event.
async function setUrl(value) {
  await browser.execute((next) => {
    const input = document.getElementById("url");
    input.value = next;
    input.dispatchEvent(new Event("input", { bubbles: true }));
  }, value);
}

async function waitForButtonReady(message) {
  await waitFor(
    () => {
      const button = document.getElementById("downloadBtn");
      return (
        Boolean(button) &&
        !button.disabled &&
        !button.classList.contains("loading")
      );
    },
    message,
    15_000,
  );
}

// Waits in the page for `predicate`. A timeout is rethrown with the output
// summary's state and text and the readiness line, so the failure names the
// state the summary was stuck in.
async function waitForSummary(predicate, message, timeout, argument) {
  try {
    await waitFor(predicate, message, timeout, argument);
  } catch (error) {
    const seen = await browser.execute(() => ({
      state:
        document.getElementById("downloadOutputSummary")?.dataset.state ?? null,
      summary:
        document.getElementById("downloadOutputSummary")?.textContent ?? null,
      readiness:
        document.getElementById("downloadReadiness")?.textContent ?? null,
    }));
    throw new Error(
      `${error.message}; summary state=${JSON.stringify(seen.state)}; summary text=${JSON.stringify(seen.summary)}; readiness=${JSON.stringify(seen.readiness)}`,
    );
  }
}

// Clicks Next until the last .wizard-step (found in the DOM) is active and the
// Next button reads "Finish". The step count is not hard-coded.
async function advanceWizardToFinish() {
  const lastStep = await browser.execute(
    () =>
      [...document.querySelectorAll(".wizard-step")]
        .at(-1)
        ?.getAttribute("data-step") ?? null,
  );
  assert.ok(lastStep !== null, "the setup wizard has no steps");
  const activeStep = () =>
    browser.execute(
      () =>
        document
          .querySelector(".wizard-step.active")
          ?.getAttribute("data-step") ?? null,
    );
  for (let attempt = 0; attempt < 10; attempt += 1) {
    const active = await activeStep();
    if (active === lastStep) break;
    await clickById("wizard-next");
    await waitFor(
      (previous) =>
        (document
          .querySelector(".wizard-step.active")
          ?.getAttribute("data-step") ?? null) !== previous,
      `the wizard did not advance past step ${active}`,
      10_000,
      active,
    );
  }
  assert.equal(
    await activeStep(),
    lastStep,
    "the wizard did not reach its last step",
  );
  await waitFor(
    () =>
      document.getElementById("wizard-next")?.textContent.trim() === "Finish",
    `the wizard's last step (data-step ${lastStep}) did not show a Finish button`,
    10_000,
  );
}

// Types the URL and presses Download, as a user does.
async function startDownloadUi(url) {
  await setUrl(url);
  await waitForButtonReady("Download button was not ready for the URL");
  await clickById("downloadBtn");
}

// Replaces one bridge method in the page. With `value` (even null) the call is
// answered with it and never reaches the backend. Without it, the real method
// runs. Every call's arguments are recorded under `window.__wave3.calls`.
async function wrapBridge(name, ...answer) {
  await browser.execute(
    (method, answering, fake) => {
      const bridge = window.__ROSI_E2E__.api;
      const state = (window.__wave3 ??= { originals: {}, calls: {} });
      if (!(method in state.originals))
        state.originals[method] = bridge[method];
      state.calls[method] = [];
      const original = state.originals[method];
      bridge[method] = (...args) => {
        // A faked lookup has nothing stored for a cache-only read.
        if (answering && args[0]?.cache === "only") {
          return Promise.resolve({ ok: true, data: null });
        }
        state.calls[method].push(JSON.parse(JSON.stringify(args)));
        if (!answering) return original.apply(bridge, args);
        return Promise.resolve(fake);
      };
    },
    name,
    answer.length > 0,
    answer.length > 0 ? answer[0] : null,
  );
}

// Arguments of each recorded call of one wrapped method, oldest first.
async function bridgeCalls(name) {
  return browser.execute(
    (method) => window.__wave3?.calls?.[method] ?? [],
    name,
  );
}

// The fields sources of the recorded submissions or summary reads, oldest first.
async function submittedSources() {
  return (await bridgeCalls("submitDownload")).map(([sent]) => sent.source);
}

async function described(source) {
  const reply = await api("describeSubmission", source);
  assert.equal(reply.ok, true, reply.error?.message);
  return reply.data.request;
}

// Presses Download with a refused reply and returns the source it sent.
async function captureSubmission(url, refusal, label) {
  await wrapBridge("submitDownload", refusal);
  await startDownloadUi(url);
  await browser.waitUntil(
    async () => (await bridgeCalls("submitDownload")).length === 1,
    {
      timeout: 15_000,
      interval: 100,
      timeoutMsg: `the ${label} download was never submitted`,
    },
  );
  const [source] = await submittedSources();
  const extra = Object.keys(source).filter((key) => !SOURCE_KEYS.includes(key));
  assert.deepEqual(extra, [], `${label} source carried ${extra.join(", ")}`);
  return source;
}

// Calls the real bridge method immediately, but holds its acknowledgment until
// the scenario releases it. The operation itself is not mocked.
async function holdBridgeReply(name) {
  await browser.execute((method) => {
    const bridge = window.__ROSI_E2E__.api;
    const state = (window.__wave3 ??= { originals: {}, calls: {} });
    if (!(method in state.originals)) state.originals[method] = bridge[method];
    state.calls[method] = [];
    state.held = null;
    const original = state.originals[method];
    bridge[method] = (...args) => {
      state.calls[method].push(JSON.parse(JSON.stringify(args)));
      const operation = original.apply(bridge, args);
      return new Promise((resolve, reject) => {
        state.held = {
          release: () => {
            state.held = null;
            operation.then(resolve, reject);
          },
        };
      });
    };
  }, name);
}

async function setPlaylistRange(start, end) {
  await browser.execute(
    (from, to) => {
      const radio = document.querySelector(
        'input[name="playlist-scope"][value="range"]',
      );
      radio.checked = true;
      radio.dispatchEvent(new Event("change", { bubbles: true }));
      for (const [id, value] of [
        ["playlistRangeStart", from],
        ["playlistRangeEnd", to],
      ]) {
        const input = document.getElementById(id);
        input.value = String(value);
        input.dispatchEvent(new Event("input", { bubbles: true }));
        input.dispatchEvent(new Event("change", { bubbles: true }));
      }
    },
    start,
    end,
  );
}

// Puts every wrapped bridge method back and drops the page state. A held
// reply is released first, so no renderer promise waits forever.
async function restoreWrappers() {
  await browser.execute(() => {
    const state = window.__wave3;
    if (state?.held) state.held.release();
    if (state) {
      for (const [method, original] of Object.entries(state.originals)) {
        window.__ROSI_E2E__.api[method] = original;
      }
    }
    delete window.__wave3;
  });
  await restoreBridge();
}

async function waitForToast(text, message) {
  await waitFor(
    (wanted) =>
      [...document.querySelectorAll(".toast-message")].some((element) =>
        element.textContent.includes(wanted),
      ),
    message,
    15_000,
    text,
  );
}

// ── Preset helpers ──────────────────────────────────────────────────────────

async function presetPopoverState() {
  return browser.execute(() => {
    const popover = document.getElementById("presetPopover");
    return {
      open: popover ? !popover.hidden : false,
      status: document.getElementById("presetStatus")?.textContent ?? "",
      focusInside: popover?.contains(document.activeElement) === true,
      focusedId: document.activeElement?.id ?? null,
    };
  });
}

async function openPresetPopover() {
  const state = await presetPopoverState();
  if (!state.open) await clickById("presetMenuBtn");
  await waitFor(
    () => !document.getElementById("presetPopover")?.hidden,
    "the preset popover did not open",
    5_000,
  );
}

// Saves the current controls as a preset and returns its id.
async function saveCurrentPreset(name) {
  await openPresetPopover();
  await browser.execute((value) => {
    const input = document.getElementById("presetNameInput");
    input.value = value;
    input.dispatchEvent(new Event("input", { bubbles: true }));
  }, name);
  await clickById("savePresetBtn");
  await waitFor(
    (wanted) => document.getElementById("presetStatus")?.textContent === wanted,
    `preset "${name}" was not saved`,
    15_000,
    `Saved ${name}.`,
  );
  const settings = await api("getSettings");
  const preset = settings.downloadPresets.find((entry) => entry.name === name);
  assert.ok(preset, `saved preset "${name}" is missing from settings`);
  return preset.id;
}

// ── Queue helpers ───────────────────────────────────────────────────────────

async function resetQueue() {
  await browser.waitUntil(
    async () => {
      if ((await api("getQueue")).length === 0) return true;
      await api("cancelQueue");
      await api("clearQueue");
      return (await api("getQueue")).length === 0;
    },
    {
      timeout: 90_000,
      interval: 300,
      timeoutMsg: "the queue did not reset to empty",
    },
  );
}

async function addAndStartQueue(urls) {
  const added = await api("addToQueue", urls);
  assert.equal(added.ok, true, `addToQueue failed: ${JSON.stringify(added)}`);
  assert.equal(added.data.added, urls.length, "not every URL was queued");
  const started = await api("startQueue");
  assert.equal(
    started.ok,
    true,
    `startQueue failed: ${JSON.stringify(started)}`,
  );
}

// ── Shortcut helpers ────────────────────────────────────────────────────────

// Dispatches the keydown a platform modifier with Caps Lock would produce:
// the letter arrives upper case and the modifier is the platform one.
async function pressShortcut(letter) {
  await browser.execute((key) => {
    const mac = navigator.platform.toLowerCase().includes("mac");
    document.dispatchEvent(
      new KeyboardEvent("keydown", {
        key,
        metaKey: mac,
        ctrlKey: !mac,
        bubbles: true,
        cancelable: true,
      }),
    );
  }, letter);
}

async function sidebarOpen() {
  return browser.execute(
    () =>
      document.getElementById("sidebar")?.classList.contains("open") === true,
  );
}

async function setSidebar(open) {
  if ((await sidebarOpen()) === open) return;
  await clickById(open ? "settingsBtn" : "closeSidebar");
  await waitFor(
    (want) =>
      (document.getElementById("sidebar")?.classList.contains("open") ===
        true) ===
      want,
    `the settings sidebar did not ${open ? "open" : "close"}`,
    10_000,
    open,
  );
}

// Answers preview lookups from a controlled fixture and records each one. Like
// Rust, the stub reads the cookie choice from the settings, and a lookup with
// the browser hook on is private.
async function wrapPreviewLookups() {
  await browser.execute(() => {
    const bridge = window.__ROSI_E2E__.api;
    const state = (window.__wave3 ??= { originals: {}, calls: {} });
    if (!("lookUpVideo" in state.originals))
      state.originals.lookUpVideo = bridge.lookUpVideo;
    state.calls.lookUpVideo = [];
    bridge.lookUpVideo = ({ url, cache }) => {
      if (cache === "only") return Promise.resolve({ ok: true, data: null });
      const privateContext =
        window.__ROSI_E2E__.modules.settings.settingsStore.settings
          .hookBrowser === true;
      state.calls.lookUpVideo.push({ url, privateContext });
      const info = {
        title: privateContext ? "Private title" : "Public title",
        uploader: "Controlled cookie fixture",
        durationSeconds: 5,
        thumbnail: null,
        ext: "mp4",
        viewCount: null,
        isPlaylist: false,
        playlistCount: null,
        webpageUrl: null,
      };
      return Promise.resolve({
        ok: true,
        data: { info, playlistMode: "current", cached: false },
      });
    };
  });
}

// ── Spec────────────────────────────────────────────────────────────────────

describe("ROSI Wave 3 renderer and UI fixes", () => {
  before(async () => {
    assert.ok(DOWNLOADS, "ROSI_E2E_DOWNLOADS is not set");
    await waitForAppReady();
    report.source = sourceIdentity();
    originalSettings = await api("getSettings");
    writeReport();
  });

  after(async () => {
    await restoreWrappers().catch(() => {});
    if (originalSettings) {
      const restored = await api("saveSettings", originalSettings).catch(
        (error) => ({ ok: false, error: { message: String(error) } }),
      );
      report.settingsRestored = restored.ok === true;
    }
    await reloadRenderer().catch(() => {});
    report.completedAt = new Date().toISOString();
    report.passed = report.checks.filter(
      (check) => check.status === "passed",
    ).length;
    report.failed = report.checks.filter(
      (check) => check.status === "failed",
    ).length;
    report.result =
      report.failed === 0 && report.checks.length > 0 ? "passed" : "failed";
    writeReport();
  });

  // E-H1: the stale start's stop names that start's session and no other.
  it("stops only the stale cancelled start's session while a newer download runs", async () =>
    scenario("wave3-stale-stop-is-scoped", [1, 2, 3, 4], async () => {
      assert.ok(MEDIA, "ROSI_E2E_MEDIA_URL is not set");
      await resetQueue();
      await applySettings({
        advancedOptions: false,
        askDownloadLocation: false,
        downloadFolder: scratchFolder(),
      });

      const firstNeedle = "wave3-stale-first";
      const secondNeedle = "wave3-stale-second";
      const firstUrl = `${MEDIA}/slow.mp4?ui=${firstNeedle}`;
      const secondUrl = `${MEDIA}/slow.mp4?ui=${secondNeedle}`;

      // The first submission's reply is held. Rust starts that session when
      // the call goes through, so the session exists while the reply waits.
      await browser.execute(() => {
        const bridge = window.__ROSI_E2E__.api;
        const state = (window.__wave3 ??= { originals: {}, calls: {} });
        state.originals.submitDownload = bridge.submitDownload;
        state.originals.cancelDownload = bridge.cancelDownload;
        state.calls.submitDownload = [];
        state.calls.cancelDownload = [];
        state.replies = [];
        state.holdNext = true;
        state.held = null;
        bridge.submitDownload = (submission) => {
          state.calls.submitDownload.push([submission.requestId]);
          const started = state.originals.submitDownload.call(
            bridge,
            submission,
          );
          if (!state.holdNext) return started;
          state.holdNext = false;
          return new Promise((resolve, reject) => {
            state.held = {
              release: () => {
                state.held = null;
                started.then((reply) => {
                  state.replies.push(reply);
                  resolve(reply);
                }, reject);
              },
            };
          });
        };
        bridge.cancelDownload = (...args) => {
          state.calls.cancelDownload.push([args[0] ?? null, args[1] ?? null]);
          return state.originals.cancelDownload.apply(bridge, args);
        };
      });

      await startDownloadUi(firstUrl);
      await waitFor(
        () => Boolean(window.__wave3?.held),
        "the first start never reached the held reply",
        30_000,
      );
      await browser.waitUntil(
        async () => processesMatching(firstNeedle).length > 0,
        {
          timeout: 60_000,
          interval: 250,
          timeoutMsg: "the first download never started",
        },
      );
      // Cancel while the first start's reply is still pending. The stop names
      // the submission, so it is sent at once.
      await clickById("downloadBtn");
      await waitFor(
        () =>
          !document
            .getElementById("downloadBtn")
            ?.classList.contains("loading"),
        "cancelling the pending start left the Download button loading",
        10_000,
      );
      const [[firstRequest]] = await bridgeCalls("submitDownload");
      assert.deepEqual(
        await bridgeCalls("cancelDownload"),
        [[null, firstRequest]],
        "the stop did not name the cancelled submission only",
      );

      // The newer download starts while the first reply is still held.
      await startDownloadUi(secondUrl);
      await browser.waitUntil(
        async () => processesMatching(secondNeedle).length > 0,
        {
          timeout: 60_000,
          interval: 250,
          timeoutMsg: "the newer download never started",
        },
      );

      // Release the stale reply. It changes nothing.
      await browser.execute(() => window.__wave3.held.release());
      await waitFor(
        () => window.__wave3.replies.length === 1,
        "the held start reply never arrived",
        30_000,
      );
      const staleReply = await browser.execute(() => window.__wave3.replies[0]);
      assert.equal(staleReply.ok, true, "the held start was refused");

      await browser.waitUntil(
        async () =>
          (await activityFor(firstUrl)).some(
            (entry) => entry.outcome === "cancelled",
          ),
        {
          timeout: 60_000,
          interval: 250,
          timeoutMsg: "the stale session never ended as cancelled",
        },
      );
      await waitForNoProcess(
        firstNeedle,
        "the stale session's yt-dlp survived",
        {
          timeout: 30_000,
          interval: 250,
        },
      );
      const stops = await bridgeCalls("cancelDownload");
      assert.equal(stops.length, 1, "the late reply sent another stop");

      // The newer download must still be live and still shown as in progress.
      assert.ok(
        processesMatching(secondNeedle).length > 0,
        "the newer download stopped when the stale start was cancelled",
      );
      assert.deepEqual(
        await browser.execute(() => [
          document
            .getElementById("progress-container")
            ?.classList.contains("visible"),
          document.getElementById("downloadBtn")?.classList.contains("loading"),
        ]),
        [true, true],
        "the newer download's progress bar or Cancel button closed",
      );
      assert.equal(
        (await activityFor(secondUrl)).some(
          (entry) => entry.outcome === "cancelled",
        ),
        false,
        "the newer download was recorded as cancelled",
      );

      // Stop the newer download the way a user would, then wait for it to end.
      await clickById("downloadBtn");
      await waitForNoProcess(
        secondNeedle,
        "the newer download survived cleanup",
        {
          timeout: 60_000,
          interval: 250,
        },
      );
      await restoreWrappers();
      return {
        staleRequest: firstRequest,
        stopsSent: stops.length,
        newerLiveAfterStaleStop: true,
      };
    }));

  // E-H2: the request carries the preset id and the keys the user chose.
  it("sends a preset id with only the keys the user chose", async () =>
    scenario("wave3-preset-request-shape", [5, 6, 7], async () => {
      assert.ok(MEDIA, "ROSI_E2E_MEDIA_URL is not set");
      await resetQueue();
      await applySettings({
        advancedOptions: false,
        askDownloadLocation: false,
        downloadFolder: scratchFolder(),
        embedMetadata: false,
      });
      const presetId = await saveCurrentPreset("Wave3 Request Shape");
      await setControl("downloadPresetSelect", presetId);
      await waitFor(
        () =>
          document
            .getElementById("presetStatus")
            ?.textContent.includes("selected for the next download"),
        "selecting the preset did not confirm the selection",
        5_000,
      );

      const refusal = {
        ok: false,
        error: { code: "STUB", message: "wave3 stub start refusal" },
      };
      const url = `${MEDIA}/clip-one.mp4?ui=wave3-preset-shape`;

      const storedEmbed = (await api("getSettings")).embedMetadata === true;

      // Selected but not applied: the preset id and what the screen shows.
      const unapplied = await captureSubmission(
        url,
        refusal,
        "unapplied preset",
      );
      assert.equal(unapplied.presetId, presetId, "presetId was not sent");
      assert.notEqual(unapplied.presetApplied, true);
      const unappliedRequest = await described(unapplied);
      assert.equal(unappliedRequest.presetId, presetId);
      assert.equal(unappliedRequest.embedMetadata === true, storedEmbed);
      await waitForToast(
        "wave3 stub start refusal",
        "the refusal was not shown",
      );
      await waitForButtonReady("Download did not settle after the refusal");

      // Applied and not edited: the preset is the label over the settings.
      await clickById("applyPresetBtn");
      await waitFor(
        () =>
          document
            .getElementById("presetStatus")
            ?.textContent.startsWith("Applied "),
        "Apply did not confirm the preset",
        20_000,
      );
      const applied = await captureSubmission(url, refusal, "applied preset");
      assert.equal(applied.presetId, presetId);
      assert.equal(applied.presetApplied, true);
      const appliedRequest = await described(applied);
      assert.equal(appliedRequest.presetId, presetId);
      assert.equal(appliedRequest.embedMetadata === true, storedEmbed);
      await waitForToast(
        "wave3 stub start refusal",
        "the applied refusal was not shown",
      );
      await waitForButtonReady(
        "Download did not settle after the applied refusal",
      );

      // Applied, then one control edited: the edit wins over the preset.
      await setControl("embedMetadataToggle", !storedEmbed);
      await waitForBackendSetting(
        "embedMetadata",
        !storedEmbed,
        "the edit after Apply was not saved",
      );
      const edited = await captureSubmission(url, refusal, "edited preset");
      assert.equal(edited.presetApplied, true);
      const editedRequest = await described(edited);
      assert.equal(editedRequest.presetId, presetId);
      assert.equal(editedRequest.embedMetadata === true, !storedEmbed);
      await restoreWrappers();
      return {
        unappliedKeys: Object.keys(unapplied).sort(),
        appliedKeys: Object.keys(applied).sort(),
        embedMetadata: {
          stored: storedEmbed,
          edited: editedRequest.embedMetadata === true,
        },
      };
    }));

  // E-H2: deleting a preset keeps the popover open with its status and focus.
  it("keeps the preset popover open with its status and focus after a delete", async () =>
    scenario("wave3-preset-delete-keeps-popover", [8, 9], async () => {
      await applySettings({ advancedOptions: false });
      const name = "Wave3 Delete Target";
      const presetId = await saveCurrentPreset(name);
      await setControl("downloadPresetSelect", presetId);
      await clickById("deletePresetBtn");
      await waitForModal("Delete Preset?", { timeout: 10_000 });
      await clickModalButton("Delete");
      await waitFor(
        () =>
          document
            .getElementById("presetStatus")
            ?.textContent.startsWith("Deleted "),
        "the delete did not confirm in the popover status",
        15_000,
      );
      const after = await presetPopoverState();
      assert.equal(after.open, true, "the delete closed the preset popover");
      assert.equal(
        after.status,
        `Deleted ${name}.`,
        "the delete status changed",
      );
      // The confirm dialog restores focus to the Delete button after it closes,
      // so the focus check waits for the renderer's fallback to move it.
      await waitFor(
        () => {
          const popover = document.getElementById("presetPopover");
          return (
            Boolean(popover) &&
            !popover.hidden &&
            popover.contains(document.activeElement)
          );
        },
        "focus did not stay inside the preset popover after the delete",
        5_000,
      );
      const focused = await presetPopoverState();
      assert.notEqual(
        focused.focusedId,
        "deletePresetBtn",
        "focus stayed on the disabled Delete button",
      );
      const settings = await api("getSettings");
      assert.equal(
        settings.downloadPresets.some((entry) => entry.id === presetId),
        false,
        "the deleted preset is still saved",
      );
      return { presetStatus: after.status, focusedId: focused.focusedId };
    }));

  // E-H4: the saved folder survives toggling Ask Every Time.
  it("leaves the saved download folder alone when Ask Every Time is toggled", async () =>
    scenario("wave3-ask-every-time-keeps-folder", [10], async () => {
      assert.ok(MEDIA, "ROSI_E2E_MEDIA_URL is not set");
      const folder = scratchFolder();
      await applySettings({
        advancedOptions: false,
        askDownloadLocation: false,
        downloadFolder: folder,
      });
      await setUrl(`${MEDIA}/clip-one.mp4?ui=wave3-ask-folder`);

      await setControl("askDownloadLocationToggle", true);
      await waitForBackendSetting(
        "askDownloadLocation",
        true,
        "Ask Every Time did not save",
      );
      assert.equal(
        (await api("getSettings")).downloadFolder,
        folder,
        "turning Ask Every Time on changed the saved folder",
      );

      await setControl("askDownloadLocationToggle", false);
      await waitForBackendSetting(
        "askDownloadLocation",
        false,
        "Ask Every Time did not switch off",
      );
      const finalSettings = await api("getSettings");
      assert.equal(
        finalSettings.downloadFolder,
        folder,
        "turning Ask Every Time off changed the saved folder",
      );
      return { savedFolderUnchanged: finalSettings.downloadFolder === folder };
    }));

  // E-H5: the summary follows a format choice and a cleared URL.
  it("refreshes the effective-options summary on a format change and a cleared URL", async () =>
    scenario("wave3-summary-refreshes", [11, 12], async () => {
      assert.ok(MEDIA, "ROSI_E2E_MEDIA_URL is not set");
      await applySettings({
        downloadMode: "custom",
        advancedOptions: true,
        askDownloadLocation: false,
        downloadFolder: scratchFolder(),
      });
      await wrapBridge("describeSubmission");
      const url = `${MEDIA}/clip-one.mp4?ui=wave3-summary`;
      await setUrl(url);
      await clickById("fetchFormatsBtn");
      // The lookup first adds a placeholder and then the real entries, so wait
      // for a real entry and for the lookup button to go idle.
      await waitFor(
        () =>
          !document
            .getElementById("fetchFormatsBtn")
            ?.classList.contains("loading") &&
          [...document.querySelectorAll("#videoFormat option")].some(
            (option) => option.value !== "",
          ),
        "the format lookup did not fill the video list",
        90_000,
      );
      // With the custom profile and no format chosen, the summary waits in
      // "formats". It must leave "resolving" once the lookup has filled the lists.
      await waitFor(
        () =>
          !["resolving", ""].includes(
            document.getElementById("downloadOutputSummary")?.dataset.state ??
              "",
          ),
        "the summary never settled on the URL",
        60_000,
      );

      // Choose an entry that differs from the current one, so the change
      // alters the readiness key. A synthetic entry covers a one-option list.
      const chosen = await browser.execute(() => {
        const select = document.getElementById("videoFormat");
        let option = [...select.options].find(
          (candidate) =>
            candidate.value !== "" && candidate.value !== select.value,
        );
        if (!option) {
          option = new Option("ID: wave3-probe", "wave3-probe");
          select.add(option);
        }
        select.value = option.value;
        select.dispatchEvent(new Event("change", { bubbles: true }));
        return option.value;
      });
      try {
        await browser.waitUntil(
          async () =>
            (await bridgeCalls("describeSubmission")).some(
              ([source]) => source.formats?.video === chosen,
            ),
          {
            timeout: 20_000,
            interval: 100,
            timeoutMsg: "the format change did not request a refreshed summary",
          },
        );
      } catch (error) {
        // Record what the summary saw, so a missing request can be told apart
        // from a request that carried another format.
        const seen = await browser.execute(() => ({
          chosen: document.getElementById("videoFormat").value,
          state: document.getElementById("downloadOutputSummary")?.dataset
            .state,
          summary: document.getElementById("downloadOutputSummary")
            ?.textContent,
          readiness: document.getElementById("downloadReadiness")?.textContent,
          url: document.getElementById("url").value,
        }));
        const calls = await bridgeCalls("describeSubmission");
        throw new Error(
          `${error.message}; seen=${JSON.stringify(seen)}; resolveCalls=${JSON.stringify(calls.slice(-3))}`,
        );
      }
      await waitFor(
        () =>
          ["resolved", "error"].includes(
            document.getElementById("downloadOutputSummary")?.dataset.state ??
              "",
          ),
        "the summary did not settle after the format change",
        30_000,
      );
      const beforeClear = await browser.execute(
        () => document.getElementById("downloadOutputSummary")?.dataset.state,
      );
      const resolvesBeforeClear = (await bridgeCalls("describeSubmission"))
        .length;

      await clickById("clearUrl");
      await waitFor(
        () =>
          document.getElementById("downloadOutputSummary")?.dataset.state ===
            "profile-preview" && document.getElementById("url").value === "",
        "clearing the URL left the resolved summary on screen",
        10_000,
      );
      assert.equal(
        (await bridgeCalls("describeSubmission")).length,
        resolvesBeforeClear,
        "clearing the URL requested options for an empty URL",
      );
      await restoreWrappers();
      return { chosenFormat: chosen, stateBeforeClear: beforeClear };
    }));

  // E-H8: a failed wizard skip releases the wizard, and a retry can finish it.
  it("releases the setup wizard after a failed skip so a retry can close it", async () =>
    scenario("wave3-wizard-save-failure-recovers", [15], async () => {
      await applySettings({ firstLaunch: true, denoReminderDismissed: false });
      await waitFor(
        () =>
          document.getElementById("setup-wizard")?.classList.contains("active"),
        "setup wizard did not open",
        20_000,
      );
      await wrapBridge("updateSettings", {
        ok: false,
        error: { code: "STUB", message: "wave3 stub save failure" },
      });
      await clickById("wizard-skip");
      await waitFor(
        () => {
          const error = document.getElementById("wizard-error");
          return Boolean(error) && !error.hidden;
        },
        "a failed skip did not show the wizard error",
        15_000,
      );
      const during = await browser.execute(() => ({
        active: document
          .getElementById("setup-wizard")
          .classList.contains("active"),
        nextEnabled: !document.getElementById("wizard-next").disabled,
        skipEnabled: !document.getElementById("wizard-skip").disabled,
      }));
      assert.equal(
        during.active,
        true,
        "the wizard closed after a failed save",
      );
      assert.equal(
        during.nextEnabled,
        true,
        "Next stayed disabled after a failed skip",
      );
      assert.equal(
        during.skipEnabled,
        true,
        "Skip stayed disabled after a failed skip",
      );

      await restoreWrappers();
      await clickById("wizard-skip");
      await waitFor(
        () =>
          !document
            .getElementById("setup-wizard")
            ?.classList.contains("active"),
        "a retried skip did not close the wizard",
        20_000,
      );
      // Every following case starts with the Deno reminder explicitly
      // deferred. The suite-level after hook restores the user's exact value.
      await applySettings({ firstLaunch: false, denoReminderDismissed: true });
      return {
        wizardOpenAfterFailure: during.active,
        retryClosed: true,
        denoReminderRestored: true,
      };
    }));

  // E-H8: a newer settings file refuses a download that would read stale settings.
  it("refuses a download while a newer ROSI owns the settings file", async () =>
    scenario("wave3-newer-version-refuses-download", [16], async () => {
      assert.ok(MEDIA, "ROSI_E2E_MEDIA_URL is not set");
      await applySettings({
        advancedOptions: false,
        askDownloadLocation: false,
        downloadFolder: scratchFolder(),
      });
      const needle = "wave3-newer-version";
      const url = `${MEDIA}/clip-one.mp4?ui=${needle}`;
      await setUrl(url);
      await waitForButtonReady("Download was not ready for the URL");
      const file = path.join(process.env.ROSI_E2E_DATA_DIR, "settings.json");
      const stored = fs.readFileSync(file, "utf8");
      const newer = JSON.stringify({
        ...JSON.parse(stored),
        settingsVersion: 9999,
      });
      let recorded;
      try {
        fs.writeFileSync(file, newer);
        await clickById("downloadBtn");
        await waitForToast(
          "Could not save download settings.",
          "the refused download did not explain why it stopped",
        );
        await waitForButtonReady("Download did not settle after the refusal");
        recorded = (await activityFor(url)).length;
        assert.equal(recorded, 0, "a refused download was recorded");
        assert.equal(processesMatching(needle).length, 0);
        assert.equal(
          fs.readFileSync(file, "utf8"),
          newer,
          "ROSI rewrote a newer settings file",
        );
      } finally {
        fs.writeFileSync(file, stored);
      }
      return { recorded };
    }));

  // Queue: a refused Clear is reported, and both queued items still complete.
  it("keeps a running queue draining after a refused Clear", async () =>
    scenario("wave3-queue-complete-after-failed-clear", [17], async () => {
      assert.ok(MEDIA, "ROSI_E2E_MEDIA_URL is not set");
      await resetQueue();
      await applySettings({
        advancedOptions: false,
        askDownloadLocation: false,
        downloadFolder: scratchFolder(),
      });
      await wrapBridge("clearQueue", {
        ok: false,
        error: { code: "STUB", message: "wave3 stub clear refusal" },
      });

      // Press Clear and confirm it the moment an item shows progress, so the
      // confirm is the running-queue one. Both steps run in the page.
      await browser.execute(() => {
        window.__wave3.clearArmed = false;
        window.__wave3.clearClicked = undefined;
        const observer = new MutationObserver(() => {
          if (window.__wave3.clearArmed) return;
          if (!document.querySelector(".queue-item-progress")) return;
          window.__wave3.clearArmed = true;
          observer.disconnect();
          document.getElementById("clearQueueBtn").click();
          window.__wave3.clearMessage =
            document.getElementById("modal-message")?.textContent ?? "";
          const confirm = [
            ...document.querySelectorAll("#modal-buttons button"),
          ].find((button) => button.textContent.trim() === "Clear");
          window.__wave3.clearClicked = Boolean(confirm);
          confirm?.click();
        });
        observer.observe(document.body, { childList: true, subtree: true });
      });

      const urls = [
        `${MEDIA}/clip-one.mp4?ui=wave3-drain-a`,
        `${MEDIA}/clip-two.mp4?ui=wave3-drain-b`,
      ];
      await addAndStartQueue(urls);
      await waitFor(
        () => window.__wave3.clearClicked !== undefined,
        "the Clear confirm was never reached while an item downloaded",
        60_000,
      );
      const clearClicked = await browser.execute(
        () => window.__wave3.clearClicked,
      );
      const clearMessage = await browser.execute(
        () => window.__wave3.clearMessage,
      );
      assert.equal(clearClicked, true, "the Clear confirm did not open");
      assert.match(
        clearMessage,
        /current download will be stopped too/,
        "the Clear confirm was not the running-queue confirm",
      );
      await waitForToast(
        "wave3 stub clear refusal",
        "the refused Clear was not reported",
      );

      // Put the real Clear back. The queue keeps running either way.
      await wrapBridge("clearQueue");
      await browser.waitUntil(
        async () => {
          const items = await api("getQueue");
          return (
            items.length === urls.length &&
            items.every((item) => TERMINAL.includes(item.status))
          );
        },
        {
          timeout: 180_000,
          interval: 250,
          timeoutMsg: "the queue never drained after the refused Clear",
        },
      );
      const statuses = (await api("getQueue")).map((item) => item.status);
      assert.deepEqual(statuses, ["completed", "completed"]);
      await restoreWrappers();
      return { statuses };
    }));

  // Shortcuts: Caps Lock delivers upper-case letters, and the sidebar blocks Cmd/Ctrl+F.
  it("runs Cmd/Ctrl+D and Cmd/Ctrl+F with Caps Lock, and ignores Cmd/Ctrl+F with the sidebar open", async () =>
    scenario("wave3-shortcuts-caps-lock", [18, 19], async () => {
      await applySettings({});
      await browser.execute(() => document.activeElement?.blur?.());
      await pressShortcut("D");
      await waitForModal("Restart Application", { timeout: 10_000 });
      await clickModalButton("Cancel");
      await waitForModal(false, { timeout: 10_000 });

      await browser.execute(() =>
        document.getElementById("downloadBtn").focus(),
      );
      await pressShortcut("F");
      await waitFor(
        () => document.activeElement?.id === "url",
        "Cmd/Ctrl+F with Caps Lock did not focus the URL field",
        5_000,
      );
      const selected = await browser.execute(() => {
        const input = document.getElementById("url");
        return (
          input.selectionStart === 0 &&
          input.selectionEnd === input.value.length
        );
      });
      assert.equal(
        selected,
        true,
        "Cmd/Ctrl+F did not select the URL field's text",
      );

      await setSidebar(true);
      await browser.execute(() =>
        document.getElementById("settingsSearch").focus(),
      );
      await pressShortcut("F");
      const focusWithSidebar = await browser.execute(
        () => document.activeElement?.id ?? null,
      );
      assert.notEqual(
        focusWithSidebar,
        "url",
        "Cmd/Ctrl+F moved focus to the URL field while the sidebar was open",
      );
      await setSidebar(false);
      return { capsLockDelivered: true, focusWithSidebar };
    }));

  // A11y: the header and footer sit outside main, and every chrome region goes
  // inert under a modal, including the skip link.
  it("keeps the header, footer, and skip link inert under a modal", async () =>
    scenario("wave3-a11y-regions", [20, 21], async () => {
      const layout = await browser.execute(() => ({
        topBarOutsideMain:
          document.querySelector(".top-bar") !== null &&
          document.querySelector(".top-bar").closest("#main-content") === null,
        footerOutsideMain:
          document.querySelector(".main-footer") !== null &&
          document.querySelector(".main-footer").closest("#main-content") ===
            null,
      }));
      assert.equal(
        layout.topBarOutsideMain,
        true,
        "the header sits inside main",
      );
      assert.equal(
        layout.footerOutsideMain,
        true,
        "the footer sits inside main",
      );

      const regions = [".skip-link", ".top-bar", ".main-footer"];
      const readRegions = () =>
        browser.execute(
          (selectors) =>
            selectors.map((selector) => {
              const element = document.querySelector(selector);
              return {
                selector,
                present: element !== null,
                inert: element?.inert === true,
                ariaHidden: element?.getAttribute("aria-hidden") ?? null,
              };
            }),
          regions,
        );

      await pressShortcut("D");
      await waitForModal("Restart Application", { timeout: 10_000 });
      const underModal = await readRegions();
      for (const region of underModal) {
        assert.equal(region.present, true, `${region.selector} is missing`);
        assert.equal(
          region.inert,
          true,
          `${region.selector} is not inert under a modal`,
        );
        // The skip link is only made inert; the header and footer also hide from AT.
        if (region.selector !== ".skip-link") {
          assert.equal(
            region.ariaHidden,
            "true",
            `${region.selector} is not aria-hidden under a modal`,
          );
        }
      }
      await clickModalButton("Cancel");
      await waitForModal(false, { timeout: 10_000 });
      const afterModal = await readRegions();
      for (const region of afterModal) {
        assert.equal(
          region.inert,
          false,
          `${region.selector} stayed inert after the modal`,
        );
      }
      return { underModal, afterModal };
    }));

  // A11y: the download readiness line is one persistent status region.
  it("keeps #downloadReadiness as one status region whose text changes", async () =>
    scenario("wave3-a11y-readiness-status", [22], async () => {
      assert.ok(MEDIA, "ROSI_E2E_MEDIA_URL is not set");
      await applySettings({
        advancedOptions: false,
        askDownloadLocation: false,
        downloadFolder: scratchFolder(),
      });
      await setUrl(`${MEDIA}/clip-one.mp4?ui=wave3-readiness`);
      await browser.execute(() => {
        window.__wave3Readiness = document.getElementById("downloadReadiness");
      });

      await setControl("askDownloadLocationToggle", true);
      await waitFor(
        () =>
          document
            .getElementById("downloadReadiness")
            ?.textContent.includes("will ask where to save"),
        "readiness did not say ROSI will ask where to save",
        15_000,
      );
      await setControl("askDownloadLocationToggle", false);
      await waitFor(
        () => document.getElementById("downloadReadiness")?.textContent === "",
        "readiness text did not clear once a folder was set",
        15_000,
      );
      const region = await browser.execute(() => {
        const element = document.getElementById("downloadReadiness");
        return {
          sameNode: element === window.__wave3Readiness,
          role: element?.getAttribute("role") ?? null,
          connected: element?.isConnected === true,
        };
      });
      assert.equal(region.sameNode, true, "#downloadReadiness was replaced");
      assert.equal(
        region.role,
        "status",
        "#downloadReadiness lost role=status",
      );
      assert.equal(region.connected, true, "#downloadReadiness left the page");
      return region;
    }));

  // A11y: every settings section keeps one inner wrapper for the grid accordion.
  it("gives every settings section one inner wrapper", async () =>
    scenario("wave3-a11y-section-inner", [24], async () => {
      const sections = await browser.execute(() =>
        [...document.querySelectorAll(".settings-section")].map(
          (section) =>
            section.querySelectorAll(".settings-section-inner").length,
        ),
      );
      assert.equal(
        sections.length,
        5,
        `expected 5 settings sections, found ${sections.length}`,
      );
      assert.deepEqual(
        sections,
        [1, 1, 1, 1, 1],
        `each section needs one .settings-section-inner: ${sections.join(",")}`,
      );
      return { sectionInnerCounts: sections };
    }));

  // Audit V4: NVENC visibility depends on conversion and GPU acceleration.
  it("does not match platform-hidden settings rows in search", async () =>
    scenario("wave3-a11y-settings-search", [23], async () => {
      const { platform } = await api("getAppInfo");
      await applySettings({ convertEnabled: false, gpuAcceleration: false });
      await setSidebar(true);
      let hiddenStatus = "";
      let visibleStatus = null;
      try {
        const searchNvenc = async () => {
          await browser.execute(() => {
            const input = document.getElementById("settingsSearch");
            input.value = "NVENC";
            input.dispatchEvent(new Event("input", { bubbles: true }));
          });
          const status = await browser.execute(
            () =>
              document.getElementById("settingsSearchStatus")?.textContent ??
              "",
          );
          const rows = await browser.execute(() => ({
            gpuTypeHidden: document
              .getElementById("gpuTypeContainer")
              ?.classList.contains("hidden"),
            visibleRowsWithLabel: [...document.querySelectorAll(".setting-row")]
              .filter(
                (row) =>
                  !row.classList.contains("search-hidden") &&
                  row.textContent.toLowerCase().includes("nvenc"),
              )
              .map(
                (row) =>
                  row
                    .closest(".settings-section")
                    ?.querySelector(".settings-section-title")?.textContent ??
                  "?",
              ),
          }));
          return { status, ...rows };
        };

        const hidden = await searchNvenc();
        hiddenStatus = hidden.status;
        assert.equal(
          hiddenStatus,
          "No settings match your search.",
          `search matched NVENC while its controls were hidden: "${hiddenStatus}"`,
        );
        assert.deepEqual(
          hidden.visibleRowsWithLabel,
          [],
          "a hidden NVENC row remained searchable",
        );

        if (platform !== "darwin") {
          await browser.execute(() => {
            const input = document.getElementById("settingsSearch");
            input.value = "";
            input.dispatchEvent(new Event("input", { bubbles: true }));
          });
          await setControl("convertToggle", true);
          await waitForBackendSetting(
            "convertEnabled",
            true,
            "conversion did not enable for the NVENC search",
          );
          await setControl("gpuAccelerationToggle", true);
          await waitForBackendSetting(
            "gpuAcceleration",
            true,
            "GPU acceleration did not enable for the NVENC search",
          );
          visibleStatus = (await searchNvenc()).status;
          assert.match(
            visibleStatus,
            /section matches? your search/,
            `search did not find the visible vendor control: "${visibleStatus}"`,
          );
        }

        report.observations = {
          ...(report.observations ?? {}),
          settingsSearchNvenc: {
            platform,
            hidden: { status: hidden.status, ...hidden },
            visible: visibleStatus,
          },
        };
        writeReport();
        if (platform === "darwin") {
          assert.equal(
            hiddenStatus,
            "No settings match your search.",
            `a platform-hidden GPU row matched on macOS: "${hiddenStatus}"`,
          );
        }
      } finally {
        if (platform !== "darwin") {
          await setSidebar(true);
          await setControl("convertToggle", false);
          await waitForBackendSetting(
            "convertEnabled",
            false,
            "conversion did not return to its hidden-search baseline",
          );
          await setControl("gpuAccelerationToggle", false);
          await waitForBackendSetting(
            "gpuAcceleration",
            false,
            "GPU acceleration did not return to its hidden-search baseline",
          );
        }
        await browser.execute(() => {
          const input = document.getElementById("settingsSearch");
          input.value = "";
          input.dispatchEvent(new Event("input", { bubbles: true }));
        });
        await setSidebar(false);
      }
      return { platform, hiddenStatus, visibleStatus };
    }));

  // A11y: the Flat UI state reaches the licenses frame without reopening it.
  it("mirrors Flat UI into the licenses frame as it changes", async () =>
    scenario("wave3-a11y-licenses-flat-ui", [26], async () => {
      const original = await browser.execute(
        () => document.getElementById("flatUiToggle").checked,
      );
      const frameFlat = () =>
        browser.execute(() => {
          const root =
            document.getElementById("licenses-frame")?.contentDocument
              ?.documentElement;
          return root ? root.dataset.flatUi === "true" : null;
        });
      await setControl("flatUiToggle", !original);
      await waitFor(
        (wanted) => {
          const root =
            document.getElementById("licenses-frame")?.contentDocument
              ?.documentElement;
          return root ? (root.dataset.flatUi === "true") === wanted : false;
        },
        "the licenses frame did not follow Flat UI on",
        10_000,
        !original,
      );
      const changed = await frameFlat();
      await setControl("flatUiToggle", original);
      await waitFor(
        (wanted) => {
          const root =
            document.getElementById("licenses-frame")?.contentDocument
              ?.documentElement;
          return root ? (root.dataset.flatUi === "true") === wanted : false;
        },
        "the licenses frame did not follow Flat UI back",
        10_000,
        original,
      );
      return { flatWhenToggledOn: changed, flatRestored: original };
    }));

  // A11y: queue progress updates in place, one node per row.
  it("updates a queue progress row in place across progress ticks", async () =>
    scenario("wave3-queue-progress-node", [25], async () => {
      assert.ok(MEDIA, "ROSI_E2E_MEDIA_URL is not set");
      await resetQueue();
      const slow = `${MEDIA}/slow.mp4?ui=wave3-progress-node`;
      await addAndStartQueue([slow]);
      await browser.waitUntil(
        async () =>
          (await api("getQueue")).some(
            (item) => item.url === slow && item.status === "downloading",
          ),
        {
          timeout: 60_000,
          interval: 250,
          timeoutMsg: "the queued item never started downloading",
        },
      );
      await waitFor(
        () => Boolean(document.querySelector(".queue-item-progress")),
        "the queue row never showed progress",
        30_000,
      );
      const snapshot = () =>
        browser.execute(() => {
          const row = document.querySelector(".queue-item-progress");
          return [
            row?.querySelector(".queue-item-progress-percent")?.textContent ??
              "",
            row?.querySelector(".queue-item-progress-details")?.textContent ??
              "",
          ].join("|");
        });
      await browser.execute(() => {
        document.querySelector(".queue-item-progress").dataset.wave3Probe = "1";
      });
      const first = await snapshot();
      await browser.waitUntil(async () => (await snapshot()) !== first, {
        timeout: 60_000,
        interval: 250,
        timeoutMsg: "the queue row never received a progress tick",
      });
      const sameNode = await browser.execute(() => {
        const rows = document.querySelectorAll(".queue-item-progress");
        return {
          count: rows.length,
          tagged: rows[0]?.dataset.wave3Probe === "1",
        };
      });
      assert.equal(
        sameNode.count,
        1,
        "the progress row was rebuilt as a new element",
      );
      assert.equal(
        sameNode.tagged,
        true,
        "the progress row node changed across ticks",
      );

      await api("cancelQueue");
      await browser.waitUntil(
        async () =>
          (await api("getQueue")).every((item) =>
            TERMINAL.includes(item.status),
          ),
        {
          timeout: 60_000,
          interval: 250,
          timeoutMsg: "the cancelled queue did not reach a terminal state",
        },
      );
      await resetQueue();
      return { progressTickObserved: true, rowsAfterTicks: sameNode.count };
    }));

  it("does not overwrite a saved preset from an invalid playlist range", async () =>
    scenario("audit-r1-invalid-range-does-not-overwrite", [27], async () => {
      assert.ok(MEDIA, "ROSI_E2E_MEDIA_URL is not set");
      await applySettings({ downloadPresets: [] });
      await setUrl(`${MEDIA}/list.html?ui=audit-r1-preset-range`);
      await waitFor(
        () =>
          !document
            .getElementById("playlistScope")
            ?.classList.contains("hidden"),
        "the playlist fixture did not expose its scope controls",
        60_000,
      );
      await setPlaylistRange(2, 4);
      await saveCurrentPreset("Audit Chapter Range");
      const saved = (await api("getSettings")).downloadPresets.find(
        (preset) => preset.name === "Audit Chapter Range",
      );
      assert.deepEqual(saved?.playlist, { mode: "range", start: 2, end: 4 });

      await setPlaylistRange(8, 2);
      await browser.execute((name) => {
        const input = document.getElementById("presetNameInput");
        input.value = name;
        input.dispatchEvent(new Event("input", { bubbles: true }));
      }, "Audit Chapter Range");
      await wrapBridge("updateSettings");
      await clickById("savePresetBtn");
      // Save is the action that validates the range: it fills the inline error
      // and shows a warning, so the report is awaited only after that click.
      await waitFor(
        () =>
          (document.getElementById("playlistScopeError")?.textContent ?? "")
            .length > 0,
        "the invalid range was not reported in the form",
      );
      const invalidSaveCalls = await bridgeCalls("updateSettings");
      assert.equal(
        invalidSaveCalls.length,
        0,
        "the invalid same-name range attempted to save settings",
      );

      await reloadRenderer();
      const after = (await api("getSettings")).downloadPresets.find(
        (preset) => preset.name === "Audit Chapter Range",
      );
      assert.deepEqual(
        after?.playlist,
        { mode: "range", start: 2, end: 4 },
        "the original playlist range did not survive reload",
      );
      return {
        invalidSaveCalls: invalidSaveCalls.length,
        originalRangePreserved: true,
      };
    }));

  it("uses the selected preset for readiness, manual Download, and Queue", async () =>
    scenario(
      "audit-r2-readiness-and-submit-use-selected-preset",
      [28],
      async () => {
        assert.ok(MEDIA, "ROSI_E2E_MEDIA_URL is not set");
        await resetQueue();
        const id = "audit-compatible-profile";
        const preset = { id, name: "Audit Compatible", profile: "compatible" };
        await applySettings({
          askDownloadLocation: false,
          downloadFolder: scratchFolder(),
          downloadMode: "custom",
          advancedOptions: true,
          bestQuality: false,
          audioOnly: false,
          downloadPresets: [preset],
        });
        const url = `${MEDIA}/clip-one.mp4?ui=audit-r2-effective-preset`;
        await setUrl(url);
        await setControl("downloadPresetSelect", id);
        await waitForSummary(
          () =>
            document.getElementById("downloadOutputSummary")?.dataset.state ===
            "resolved",
          "the selected Compatible preset did not resolve readiness",
          30_000,
        );
        const summary = await browser.execute(() => {
          const element = document.getElementById("downloadOutputSummary");
          return {
            state: element?.dataset.state,
            profile: element?.dataset.profile,
          };
        });
        assert.equal(summary.profile, "compatible");

        await wrapBridge("submitDownload", {
          ok: false,
          error: { code: "STUB", message: "manual request captured" },
        });
        await clickById("downloadBtn");
        await waitFor(
          () => (window.__wave3?.calls?.submitDownload?.length ?? 0) > 0,
          "manual Download was blocked before reaching the bridge",
        );
        const [manualSource] = await submittedSources();
        assert.equal(manualSource?.presetId, id);
        const manualRequest = await described(manualSource);
        assert.equal(manualRequest.profile, "compatible");
        // Queue needs the real submission again.
        await restoreWrappers();

        await setControl("queueUrlInput", url, { input: true });
        await clickById("addToQueueBtn");
        await browser.waitUntil(
          async () => (await api("getQueue")).some((item) => item.url === url),
          {
            timeout: 30_000,
            interval: 200,
            timeoutMsg: "Queue did not admit the selected preset request",
          },
        );
        const queued = (await api("getQueue")).find((item) => item.url === url);
        assert.equal(queued?.request?.presetId, id);
        assert.equal(queued?.request?.profile, "compatible");
        await resetQueue();
        return {
          summary,
          manualPresetId: manualRequest.presetId,
          queuedPresetId: queued.request.presetId,
          queuedProfile: queued.request.profile,
        };
      },
    ));

  it("keeps explicitly cleared preset formats absent from resolved and queued options", async () =>
    scenario("audit-r3-cleared-format-stays-absent", [29], async () => {
      assert.ok(MEDIA, "ROSI_E2E_MEDIA_URL is not set");
      await resetQueue();
      const id = "audit-custom-two-formats";
      const preset = {
        id,
        name: "Audit Two Format Custom",
        profile: "custom",
        advancedOptions: true,
        bestQuality: false,
        audioOnly: false,
        videoFormat: "137",
        audioFormatId: "140",
      };
      await applySettings({
        askDownloadLocation: false,
        downloadFolder: scratchFolder(),
        downloadMode: "custom",
        advancedOptions: true,
        downloadPresets: [preset],
      });
      const url = `${MEDIA}/clip-one.mp4?ui=audit-r3-cleared-format`;
      await setUrl(url);
      await wrapBridge("describeSubmission");
      const apply = async () => {
        await openPresetPopover();
        await setControl("downloadPresetSelect", id);
        await clickById("applyPresetBtn");
        await waitFor(
          () =>
            document
              .getElementById("presetStatus")
              ?.textContent.startsWith("Applied "),
          "the two-format preset did not apply",
          20_000,
        );
      };
      const resolvedRequestAfterClear = async (field, value) => {
        const before = (await bridgeCalls("describeSubmission")).length;
        await setControl(field, "");
        // `before` is a Node-side count, so it is passed in as the argument: the
        // predicate runs in the page, where the variable does not exist.
        await waitForSummary(
          (previousCount) =>
            document.getElementById("downloadOutputSummary")?.dataset.state ===
              "resolved" &&
            (window.__wave3?.calls?.describeSubmission?.length ?? 0) >
              previousCount,
          `${field} clear did not resolve effective options`,
          30_000,
          before,
        );
        const source = (await bridgeCalls("describeSubmission"))
          .map((args) => args[0])
          .filter((candidate) => candidate?.mainUrl === url)
          .at(-1);
        assert.ok(source, `no summary source was captured for ${field}`);
        const request = await described(source);
        assert.equal(
          request[field] ?? null,
          value,
          `${field} did not resolve to its explicit cleared value`,
        );
        await resetQueue();
        await setControl("queueUrlInput", url, { input: true });
        await clickById("addToQueueBtn");
        await browser.waitUntil(
          async () => (await api("getQueue")).some((item) => item.url === url),
          {
            timeout: 30_000,
            interval: 200,
            timeoutMsg: `Queue did not admit the ${field}-cleared request`,
          },
        );
        const queued = (await api("getQueue")).find((item) => item.url === url);
        assert.equal(
          queued?.request?.[field] ?? null,
          value,
          `queued request restored the cleared ${field}`,
        );
        return { resolved: request, queued: queued.request };
      };

      await apply();
      const audioCleared = await resolvedRequestAfterClear("audioFormat", null);
      await apply();
      const videoCleared = await resolvedRequestAfterClear("videoFormat", null);
      await resetQueue();
      return {
        audioFormatAbsent: audioCleared.resolved.audioFormat == null,
        videoFormatAbsent: videoCleared.resolved.videoFormat == null,
        queuedAudioAbsent: audioCleared.queued.audioFormat == null,
        queuedVideoAbsent: videoCleared.queued.videoFormat == null,
      };
    }));

  it("preserves a newer URL and preview while a batch queue acknowledgment is held", async () =>
    scenario("audit-r4-new-url-survives-batch-ack", [30], async () => {
      assert.ok(MEDIA, "ROSI_E2E_MEDIA_URL is not set");
      await resetQueue();
      await applySettings({
        askDownloadLocation: false,
        downloadFolder: scratchFolder(),
      });
      await wrapBridge("lookUpVideo", {
        ok: true,
        data: {
          info: {
            title: "C preview",
            uploader: "Audit fixture",
            durationSeconds: 5,
            thumbnail: null,
            ext: "mp4",
            viewCount: null,
            isPlaylist: false,
            playlistCount: null,
            webpageUrl: null,
          },
          playlistMode: "current",
          cached: false,
        },
      });
      await holdBridgeReply("submitDownload");
      const first = `${MEDIA}/clip-one.mp4?ui=audit-r4-first`;
      const second = `${MEDIA}/clip-two.mp4?ui=audit-r4-second`;
      const current = `${MEDIA}/clip-one.mp4?ui=audit-r4-current`;
      await setUrl(`${first} ${second}`);
      await waitForButtonReady("the batch action was not ready");
      await clickById("downloadBtn");
      await waitFor(
        () => Boolean(window.__wave3?.held),
        "the batch queue acknowledgment was not held",
        30_000,
      );

      await setUrl(current);
      await waitFor(
        () =>
          document.getElementById("preview-title")?.textContent === "C preview",
        "the newer URL did not get its own preview before acknowledgment",
        15_000,
      );
      await browser.execute(() => window.__wave3.held.release());
      await waitFor(
        () =>
          document
            .getElementById("queueStatusMessage")
            ?.textContent.includes("Added 2 links"),
        "the held batch acknowledgment did not finish",
        30_000,
      );
      const after = await browser.execute(() => ({
        url: document.getElementById("url")?.value ?? "",
        title: document.getElementById("preview-title")?.textContent ?? "",
      }));
      assert.equal(
        after.url,
        current,
        "the acknowledgment erased the newer URL",
      );
      assert.equal(after.title, "C preview", "the current preview was cleared");
      await resetQueue();
      return { currentUrlPreserved: true, currentPreview: after.title };
    }));

  it("invalidates cached and in-flight previews when cookie settings change", async () =>
    scenario("audit-pr2-preview-follows-cookie-context", [31], async () => {
      const url = "https://private.example.test/audit-preview-context";
      await applySettings({ hookBrowser: true, browserChoice: "chrome" });
      await browser.execute(() => {
        const bridge = window.__ROSI_E2E__.api;
        const state = (window.__wave3 ??= { originals: {}, calls: {} });
        state.originals.lookUpVideo = bridge.lookUpVideo;
        state.calls.lookUpVideo = [];
        state.holdPrivatePreview = false;
        state.stalePreview = null;
        const info = (title) => ({
          ok: true,
          data: {
            info: {
              title,
              uploader: "Controlled cookie fixture",
              durationSeconds: 5,
              thumbnail: null,
              ext: "mp4",
              viewCount: null,
              isPlaylist: false,
              playlistCount: null,
              webpageUrl: null,
            },
            playlistMode: "current",
            cached: false,
          },
        });
        bridge.lookUpVideo = ({ url, cache }) => {
          if (cache === "only") {
            return Promise.resolve({ ok: true, data: null });
          }
          // Rust reads the cookie hook from the settings behind the ticket.
          const privateContext =
            window.__ROSI_E2E__.modules.settings.settingsStore.settings
              .hookBrowser === true;
          state.calls.lookUpVideo.push({ url, privateContext });
          if (privateContext && state.holdPrivatePreview) {
            state.holdPrivatePreview = false;
            return new Promise((resolve) => {
              state.stalePreview = {
                resolve: () => resolve(info("Private title")),
              };
            });
          }
          return Promise.resolve(
            info(privateContext ? "Private title" : "Public title"),
          );
        };
      });

      try {
        await setUrl(url);
        await waitFor(
          () =>
            document.getElementById("preview-title")?.textContent ===
            "Private title",
          "the private-context preview did not load",
          20_000,
        );
        await setSidebar(true);
        await setControl("hookBrowserToggle", false);
        await waitForBackendSetting(
          "hookBrowser",
          false,
          "the browser-cookie setting did not turn off",
        );
        await setSidebar(false);
        await waitFor(
          () =>
            document.getElementById("preview-title")?.textContent ===
            "Public title",
          "the cached private title was reused after cookies were disabled",
          20_000,
        );

        await setSidebar(true);
        await setControl("hookBrowserToggle", true);
        await waitForBackendSetting(
          "hookBrowser",
          true,
          "the browser-cookie setting did not turn on",
        );
        await browser.execute(() => {
          window.__wave3.holdPrivatePreview = true;
        });
        await setSidebar(false);
        await waitFor(
          () => Boolean(window.__wave3?.stalePreview),
          "the controlled in-flight private preview was not held",
          20_000,
        );
        await setSidebar(true);
        await setControl("hookBrowserToggle", false);
        await waitForBackendSetting(
          "hookBrowser",
          false,
          "the browser-cookie setting did not turn off during preview",
        );
        await setSidebar(false);
        await waitFor(
          () =>
            document.getElementById("preview-title")?.textContent ===
            "Public title",
          "a fresh public-context preview did not replace the held request",
          20_000,
        );
        await browser.execute(() => window.__wave3.stalePreview.resolve());
        await browser.executeAsync((done) => {
          requestAnimationFrame(() => requestAnimationFrame(() => done(true)));
        });
        const result = await browser.execute(() => ({
          title: document.getElementById("preview-title")?.textContent ?? "",
          contexts: window.__wave3.calls.lookUpVideo.map(
            (call) => call.privateContext,
          ),
        }));
        assert.equal(
          result.title,
          "Public title",
          "the stale reply repainted the preview",
        );
        assert.ok(result.contexts.includes(true));
        assert.ok(result.contexts.includes(false));
        return result;
      } finally {
        await restoreWrappers();
        await applySettings({ hookBrowser: false });
      }
    }));

  it("presents a Deno result that settled on the next step exactly once", async () =>
    scenario("deno-result-between-next-and-finish", ["W7"], async () => {
      const checks = [];
      for (const back of [false, true]) {
        await applySettings({
          firstLaunch: true,
          denoReminderDismissed: false,
        });
        await waitFor(
          () =>
            document
              .getElementById("setup-wizard")
              .classList.contains("active"),
          "wizard did not open",
        );
        await browser.execute(() => {
          window.__denoCalls = 0;
          window.__ROSI_E2E__.api.checkDenoInstalled = () => {
            window.__denoCalls++;
            return window.__denoCalls === 1
              ? new Promise((resolve) => {
                  window.__missingDeno = resolve;
                })
              : Promise.resolve(false);
          };
        });
        await advanceWizardToFinish();
        await browser.execute(() => window.__missingDeno(false));
        await waitFor(
          () =>
            document.getElementById("wizard-deno-status").dataset.state ===
            "missing",
          "Deno result did not settle",
        );
        if (back) {
          await clickById("wizard-back");
          await clickById("wizard-back");
          await waitFor(
            () =>
              !!document.querySelector(
                ".wizard-step.active #wizard-deno-action:not([hidden])",
              ),
            "Back lost Deno recovery",
          );
          await advanceWizardToFinish();
        }
        await clickById("wizard-next");
        await waitFor(
          () =>
            !document
              .getElementById("setup-wizard")
              .classList.contains("active"),
          "Finish did not close setup",
        );
        if (!back) {
          const prompt = await waitForModal(
            "Deno Required for Full YouTube Functionality",
          );
          assert.ok(prompt.buttons.some((label) => label.includes("Install")));
          await clickModalButton("Later");
        }
        await waitForModal(false);
        const calls = await browser.execute(() => window.__denoCalls);
        assert.equal(calls, back ? 1 : 2);
        checks.push({ back, calls });
      }
      await applySettings({ firstLaunch: false, denoReminderDismissed: true });
      return { checks };
    }));

  it("keeps Deno installation recovery visible after onboarding finishes", async () =>
    scenario("audit-r5-deno-feedback-survives-finish", [32], async () => {
      const { platform } = await api("getAppInfo");
      await applySettings({
        firstLaunch: true,
        denoReminderDismissed: false,
      });
      await wrapBridge("checkDenoInstalled", false);
      await waitFor(
        () =>
          document.getElementById("setup-wizard")?.classList.contains("active"),
        "the setup wizard did not open",
        20_000,
      );
      for (let step = 0; step < 4; step += 1) {
        await clickById("wizard-next");
        await waitFor(
          (next) =>
            document
              .querySelector(".wizard-step.active")
              ?.getAttribute("data-step") === String(next),
          `the wizard did not advance to step ${step + 1}`,
          10_000,
          step + 1,
        );
      }
      await waitFor(
        () =>
          document.getElementById("wizard-deno-status")?.dataset.state ===
          "missing",
        "the wizard did not report the controlled missing Deno state",
        15_000,
      );

      if (platform === "linux") {
        await advanceWizardToFinish();
        await clickById("wizard-next");
        await waitFor(
          () =>
            !document
              .getElementById("setup-wizard")
              ?.classList.contains("active"),
          "Finish did not close the setup wizard",
          20_000,
        );
        // Beta.4: the step showed the missing result, so startup must not ask again.
        await browser.pause(1_000);
        assert.equal(
          (await bridgeCalls("checkDenoInstalled")).length,
          1,
          "startup checked Deno again after the step showed its result",
        );
        assert.equal(
          await browser.execute(
            () =>
              document
                .getElementById("app-modal")
                ?.classList.contains("active") ?? false,
          ),
          false,
          "the startup reminder reopened after the Deno step showed its result",
        );
        await restoreWrappers();
        await applySettings({
          firstLaunch: false,
          denoReminderDismissed: true,
        });
        return {
          platform,
          startupReminderShown: false,
          answeredInWizard: true,
        };
      }

      await browser.execute(() => {
        const bridge = window.__ROSI_E2E__.api;
        const state = window.__wave3;
        state.originals.installDeno = bridge.installDeno;
        state.calls.installDeno = [];
        bridge.installDeno = (...args) => {
          state.calls.installDeno.push(JSON.parse(JSON.stringify(args)));
          return new Promise((resolve) => {
            state.denoInstaller = { resolve };
          });
        };
      });
      await clickById("wizard-deno-action");
      await waitFor(
        () => Boolean(window.__wave3?.denoInstaller),
        "the controlled Deno installer did not start",
        15_000,
      );
      await advanceWizardToFinish();
      await clickById("wizard-next");
      await waitFor(
        () =>
          !document
            .getElementById("setup-wizard")
            ?.classList.contains("active"),
        "Finish did not close the setup wizard during installation (after advancing to the last wizard step and clicking Finish)",
        20_000,
      );
      await browser.execute(() =>
        window.__wave3.denoInstaller.resolve({
          success: false,
          error: "controlled installation failure",
        }),
      );
      const failure = await waitForModal("Installation Failed", {
        timeout: 15_000,
      });
      assert.ok(
        failure.buttons.some((label) => label.includes("Install Instructions")),
        "late Deno failure offered no visible recovery action",
      );
      await clickModalButton("OK");
      await waitForModal(false);
      await restoreWrappers();
      await applySettings({ firstLaunch: false, denoReminderDismissed: true });
      return {
        platform,
        lateFailureVisible: true,
        recoveryAction: failure.buttons.find((label) =>
          label.includes("Install Instructions"),
        ),
      };
    }));

  it("loads the license viewer only on first open and reuses it", async () =>
    scenario("audit-r6-license-frame-loads-on-demand", [33, 43], async () => {
      await setSidebar(false);
      const before = await browser.execute(() => {
        const frame = document.getElementById("licenses-frame");
        const noticeResources =
          frame?.contentWindow?.performance
            ?.getEntriesByType("resource")
            .map((entry) => entry.name)
            .filter((name) =>
              /(?:bundled-licenses|licenses(?:-cargo)?)\.json(?:$|\?)/i.test(
                name,
              ),
            ) ?? [];
        return {
          source: frame?.getAttribute("src") ?? null,
          cards:
            frame?.contentDocument?.querySelectorAll(".npm-package-card")
              .length ?? 0,
          noticeResources,
        };
      });
      assert.equal(
        before.source,
        null,
        "the license frame has an eager source",
      );
      assert.equal(
        before.cards,
        0,
        "package cards were built before first open",
      );
      // `source` is null and no document has rendered, so no notice manifest
      // can have been requested. Resource entries are recorded below only as an
      // optional diagnostic; WebKit does not reliably provide them.
      await browser.execute(() => {
        const frame = document.getElementById("licenses-frame");
        window.__wave3 ??= { originals: {}, calls: {} };
        window.__wave3.licenseLoadCount = 0;
        frame.addEventListener("load", () => {
          window.__wave3.licenseLoadCount += 1;
        });
      });

      await setSidebar(true);
      await clickById("licensesLink");
      await waitFor(
        () =>
          (document
            .getElementById("licenses-frame")
            ?.contentDocument?.querySelectorAll(".npm-package-card").length ??
            0) > 0,
        "license notice cards did not load on first open",
        60_000,
      );
      await waitFor(
        () => window.__wave3?.licenseLoadCount === 1,
        "the license document did not load exactly once",
        15_000,
      );
      // WKWebView on the Tauri custom protocol does not reliably record these
      // fetches in resource timing. The rendered manifest content is the
      // cross-platform proof: the FFmpeg summary comes from
      // bundled-licenses.json and the cards from licenses-cargo.json.
      await waitFor(
        () => {
          const frameDocument =
            document.getElementById("licenses-frame")?.contentDocument;
          return (
            (frameDocument?.querySelectorAll(
              "#cargo-licenses-container .npm-package-card",
            ).length ?? 0) > 0 &&
            frameDocument?.querySelector(
              "#ffmpeg-notice-summary details summary",
            )?.textContent ===
              "Component summary from the bundled FFmpeg notice"
          );
        },
        "the opened viewer did not render its bundled license manifests",
        60_000,
      );
      const first = await browser.execute(() => {
        const frame = document.getElementById("licenses-frame");
        const frameDocument = frame.contentDocument;
        frameDocument.documentElement.dataset.auditDocument = "loaded";
        const noticeResources =
          frame.contentWindow.performance
            ?.getEntriesByType("resource")
            .map((entry) => entry.name)
            .filter((name) =>
              /(?:bundled-licenses|licenses(?:-cargo)?)\.json(?:$|\?)/i.test(
                name,
              ),
            ) ?? [];
        return {
          title: frameDocument.title,
          cards: frameDocument.querySelectorAll(".npm-package-card").length,
          cargoCards: frameDocument.querySelectorAll(
            "#cargo-licenses-container .npm-package-card",
          ).length,
          bundledNotices: [
            ...frameDocument.querySelectorAll(
              "#bundled-licenses-container details > summary",
            ),
          ].map((node) => node.textContent),
          ffmpegSummary:
            frameDocument.querySelector(
              "#ffmpeg-notice-summary details summary",
            )?.textContent ?? null,
          noticeResources,
          theme: frameDocument.documentElement.dataset.theme ?? null,
        };
      });
      assert.ok(first.cards > 0);
      assert.ok(
        first.cargoCards > 0,
        "the opened viewer did not render Cargo license notices",
      );
      assert.equal(
        first.ffmpegSummary,
        "Component summary from the bundled FFmpeg notice",
        "the opened viewer did not render the bundled license manifest",
      );
      assert.ok(
        first.bundledNotices.some((label) =>
          /FFmpeg notice/i.test(label ?? ""),
        ),
        "the opened viewer did not render bundled binary notices",
      );
      await browser.action("key").down(KEY_ESCAPE).up(KEY_ESCAPE).perform();
      await waitFor(
        () =>
          !document
            .getElementById("licenses-overlay")
            ?.classList.contains("active"),
        "Escape did not close the license viewer",
      );

      await setSidebar(true);
      await setControl("themeSelect", "purple");
      await waitFor(
        () =>
          document.documentElement.dataset.theme === "purple" &&
          document.getElementById("licenses-frame")?.contentDocument
            ?.documentElement.dataset.theme === "purple",
        "the loaded license frame did not follow the theme change",
      );
      await setSidebar(false);
      await setSidebar(true);
      await clickById("licensesLink");
      await waitFor(
        () =>
          document.getElementById("licenses-frame")?.contentDocument
            ?.documentElement.dataset.auditDocument === "loaded",
        "reopening replaced the loaded license document",
      );
      await waitFor(
        () => document.activeElement?.id === "close-licenses",
        "reopening did not restore focus to the close control",
      );
      const reopened = await browser.execute(() => ({
        loads: window.__wave3.licenseLoadCount,
        theme:
          document.getElementById("licenses-frame")?.contentDocument
            ?.documentElement.dataset.theme ?? null,
        documentReused:
          document.getElementById("licenses-frame")?.contentDocument
            ?.documentElement.dataset.auditDocument === "loaded",
        closeFocused: document.activeElement?.id === "close-licenses",
      }));
      assert.equal(
        reopened.loads,
        1,
        "reopening reloaded the license document",
      );
      assert.equal(reopened.theme, "purple");
      assert.equal(reopened.documentReused, true);
      assert.equal(reopened.closeFocused, true);
      await browser.action("key").down(KEY_ESCAPE).up(KEY_ESCAPE).perform();
      await waitFor(
        () =>
          !document
            .getElementById("licenses-overlay")
            ?.classList.contains("active"),
        "the reopened license viewer did not close by keyboard",
      );
      return { before, first, reopened };
    }));

  it("keeps the unchecked Flat UI destination checkbox above 3:1 contrast", async () =>
    scenario("audit-a1-checkbox-rest-contrast", [34], async () => {
      await applySettings({
        theme: "dark",
        flatUi: true,
        askDownloadLocation: false,
      });
      await setControl("flatUiToggle", true);
      await setControl("askDownloadLocationToggle", false);
      await setSidebar(true);
      const measurements = [];
      try {
        for (const theme of ["dark", "purple", "light"]) {
          await setControl("themeSelect", theme);
          await waitFor(
            (expected) => document.documentElement.dataset.theme === expected,
            `the ${theme} theme did not resolve`,
            10_000,
            theme,
          );
          await browser.$("#settingsBtn").moveTo();
          await setSidebar(false);
          const colors = await browser.execute(() => {
            const checkbox = document.getElementById(
              "askDownloadLocationToggle",
            );
            const row = checkbox?.closest(".download-destination");
            const rootStyle = getComputedStyle(document.documentElement);
            const layers = [];
            for (
              let element = row;
              element && element !== document.documentElement;
              element = element.parentElement
            ) {
              const style = getComputedStyle(element);
              if (
                element === document.body &&
                style.backgroundImage !== "none"
              ) {
                continue;
              }
              layers.unshift(style.backgroundColor);
            }
            return {
              checked: checkbox?.checked ?? null,
              border: checkbox ? getComputedStyle(checkbox).borderTopColor : "",
              layers,
              bases: [
                rootStyle.getPropertyValue("--bg-gradient-start").trim(),
                rootStyle.getPropertyValue("--bg-gradient-mid").trim(),
                rootStyle.getPropertyValue("--bg-gradient-end").trim(),
              ],
              flatUi: document.documentElement.dataset.flatUi === "true",
            };
          });
          assert.equal(colors.checked, false, "Ask Every Time was checked");
          assert.equal(colors.flatUi, true, "Flat UI was not enabled");
          const samples = colors.bases.map((base) => {
            const background = colors.layers.reduce(
              (under, layer) => compositeColor(layer, under),
              colorChannels(base),
            );
            return {
              background,
              ratio: contrastOnSurface(colors.border, background),
            };
          });
          const ratio = Math.min(...samples.map((sample) => sample.ratio));
          assert.ok(
            ratio >= 3,
            `${theme} checkbox boundary is ${ratio.toFixed(2)}:1 (${colors.border} on ${JSON.stringify(samples.map((sample) => sample.background))})`,
          );
          measurements.push({ theme, ratio, samples, ...colors });
          if (theme !== "light") await setSidebar(true);
        }
      } finally {
        await setSidebar(false);
      }
      return { measurements };
    }));

  it("gives failed queue Copy Details controls a matching accessible name", async () =>
    scenario("audit-a2-copy-details-name", [35], async () => {
      assert.ok(MEDIA, "ROSI_E2E_MEDIA_URL is not set");
      await resetQueue();
      const url = `${MEDIA}/audit-a2-missing-resource.mp4`;
      await addAndStartQueue([url]);
      const item = await browser.waitUntil(
        async () => {
          const candidate = (await api("getQueue")).find(
            (entry) => entry.url === url,
          );
          return candidate?.status === "failed" ? candidate : false;
        },
        {
          timeout: 90_000,
          interval: 250,
          timeoutMsg: "the controlled missing media URL did not fail",
        },
      );
      const copyButton = await browser.$(
        `.queue-item[data-queue-id="${item.id}"] .queue-item-copy`,
      );
      const accessibleName = await copyButton.getComputedLabel();
      const host = new URL(url).hostname;
      assert.match(
        accessibleName,
        /^Copy Details\b/,
        `computed name does not start with the visible label: ${accessibleName}`,
      );
      assert.ok(
        accessibleName.includes(host),
        `computed name does not retain the hostname: ${accessibleName}`,
      );
      await resetQueue();
      return { accessibleName, host, rowStatus: item.status };
    }));

  it("moves Settings keyboard focus only among filtered headings", async () =>
    scenario("audit-a3-filtered-heading-navigation", [36], async () => {
      await setSidebar(true);
      let search = null;
      try {
        search = await browser.execute(() => {
          const input = document.getElementById("settingsSearch");
          const sections = [...document.querySelectorAll(".settings-section")];
          const terms = new Set(
            sections
              .flatMap(
                (section) => section.textContent.match(/[a-z0-9-]{2,}/gi) ?? [],
              )
              .map((term) => term.toLowerCase()),
          );
          for (const term of [...terms].sort()) {
            input.value = term;
            input.dispatchEvent(new Event("input", { bubbles: true }));
            const visible = sections
              .map((section, index) => ({
                index,
                header: section.querySelector(".settings-section-header"),
                hidden:
                  section.classList.contains("search-hidden") ||
                  getComputedStyle(section).display === "none",
              }))
              .filter((section) => !section.hidden && section.header);
            if (
              visible.length >= 2 &&
              visible[visible.length - 1].index - visible[0].index > 1
            ) {
              return {
                term,
                ids: visible.map((section) => section.header.id),
                indexes: visible.map((section) => section.index),
              };
            }
          }
          input.value = "";
          input.dispatchEvent(new Event("input", { bubbles: true }));
          return null;
        });
        assert.ok(
          search,
          "no query left two nonadjacent Settings headings visible",
        );
        const first = search.ids[0];
        const second = search.ids[1];
        const last = search.ids.at(-1);
        await browser.execute(() => {
          window.__filteredHeadingKeys = [];
          document.addEventListener(
            "keydown",
            (event) => {
              if (["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) {
                window.__filteredHeadingKeys.push({
                  key: event.key,
                  trusted: event.isTrusted,
                });
              }
            },
            { capture: true },
          );
        });
        const assertFocus = async (expected, label) => {
          const active = await browser.execute(
            () => document.activeElement?.id ?? null,
          );
          assert.equal(active, expected, `${label} focused ${active}`);
          const hidden = await browser.execute((id) => {
            const header = document.getElementById(id);
            const section = header?.closest(".settings-section");
            return (
              !header ||
              !section ||
              section.classList.contains("search-hidden") ||
              getComputedStyle(section).display === "none"
            );
          }, expected);
          assert.equal(hidden, false, `${label} focused a filtered heading`);
        };

        await browser.execute(
          (id) => document.getElementById(id)?.focus(),
          first,
        );
        await browser
          .action("key")
          .down(KEY_ARROW_DOWN)
          .up(KEY_ARROW_DOWN)
          .perform();
        await assertFocus(second, "Arrow Down");
        await browser
          .action("key")
          .down(KEY_ARROW_UP)
          .up(KEY_ARROW_UP)
          .perform();
        await assertFocus(first, "Arrow Up");
        await browser.action("key").down(KEY_END).up(KEY_END).perform();
        await assertFocus(last, "End");
        await browser.action("key").down(KEY_HOME).up(KEY_HOME).perform();
        await assertFocus(first, "Home");
        const keys = await browser.execute(
          () => window.__filteredHeadingKeys ?? [],
        );
        assert.deepEqual(
          keys.map((event) => event.key),
          ["ArrowDown", "ArrowUp", "End", "Home"],
        );
        // WebDriver-delivered keys can report isTrusted false on Windows. That is
        // recorded as evidence rather than asserted, as in ui-polish.spec.js.
        return {
          search,
          arrowDown: second,
          arrowUp: first,
          home: first,
          end: last,
          keys,
          keysTrusted: keys.every((event) => event.trusted),
        };
      } finally {
        await browser.execute(() => {
          const input = document.getElementById("settingsSearch");
          input.value = "";
          input.dispatchEvent(new Event("input", { bubbles: true }));
        });
        await setSidebar(false);
      }
    }));

  // E-pre (39): an unapplied Custom preset with no format IDs is not gated by
  // Custom controls the selected profile hides, and Queue agrees with Download.
  it("does not block manual Download on an unapplied Custom preset without format IDs", async () =>
    scenario(
      "audit-pre-unapplied-custom-preset-not-blocked",
      [39],
      async () => {
        assert.ok(MEDIA, "ROSI_E2E_MEDIA_URL is not set");
        await resetQueue();
        const id = "audit-pre-custom-no-formats";
        const preset = {
          id,
          name: "Audit Custom No Formats",
          profile: "custom",
          advancedOptions: true,
          bestQuality: false,
          audioOnly: false,
        };
        const refusal = {
          ok: false,
          error: { code: "STUB", message: "wave3 stub start refusal" },
        };
        const url = `${MEDIA}/clip-one.mp4?ui=audit-pre-unapplied-custom`;

        // Global profile Compatible: the Custom controls are hidden.
        await applySettings({
          askDownloadLocation: false,
          downloadFolder: scratchFolder(),
          downloadPresets: [preset],
        });
        await wrapBridge("submitDownload", refusal);
        await setUrl(url);
        await setControl("downloadPresetSelect", id);
        await waitForButtonReady(
          "Download was not ready for the unapplied Custom preset",
        );
        await clickById("downloadBtn");
        await browser.waitUntil(
          async () => (await bridgeCalls("submitDownload")).length === 1,
          {
            timeout: 15_000,
            interval: 100,
            timeoutMsg:
              "manual Download was blocked before reaching the bridge",
          },
        );
        const [manual] = await submittedSources();
        assert.equal(
          manual.presetId,
          id,
          "manual Download did not send presetId",
        );
        assert.notEqual(manual.presetApplied, true);
        assert.equal((await described(manual)).presetId, id);
        await waitForToast(
          "wave3 stub start refusal",
          "the manual refusal was not shown",
        );
        await waitForButtonReady("Download did not settle after the refusal");

        await restoreWrappers();
        await setControl("queueUrlInput", url, { input: true });
        await clickById("addToQueueBtn");
        await browser.waitUntil(
          async () => (await api("getQueue")).some((item) => item.url === url),
          {
            timeout: 30_000,
            interval: 200,
            timeoutMsg: "Queue did not admit the unapplied Custom preset",
          },
        );
        const queued = (await api("getQueue")).find((item) => item.url === url);
        assert.equal(
          queued?.request?.presetId,
          id,
          "Add to Queue did not carry the preset id Download sent",
        );
        await resetQueue();

        // Global profile Custom with empty controls: the block still applies.
        // Its own URL: the reset above recorded the queued one as cancelled.
        const needle = "ui=audit-pre-visible-custom";
        const blockedUrl = `${MEDIA}/clip-one.mp4?${needle}`;
        await applySettings({
          downloadMode: "custom",
          advancedOptions: true,
          askDownloadLocation: false,
          downloadFolder: scratchFolder(),
          downloadPresets: [preset],
        });
        await setUrl(blockedUrl);
        await setControl("downloadPresetSelect", id);
        await waitForButtonReady(
          "Download was not ready under the global Custom profile",
        );
        // The preview's yt-dlp has the link in its command line too.
        await waitForAutoPreview();
        await waitForNoProcess(
          needle,
          "the automatic preview is still running",
        );
        await clickById("downloadBtn");
        await waitForToast(
          "Choose a video or audio quality first",
          "empty visible Custom controls did not block Download",
        );
        await waitForButtonReady("Download did not settle after the block");
        assert.equal(
          (await activityFor(blockedUrl)).length,
          0,
          "empty visible Custom controls still started a download",
        );
        assert.equal(
          processesMatching(needle).length,
          0,
          "empty visible Custom controls still ran yt-dlp",
        );
        await restoreWrappers();
        return {
          manualPresetId: manual.presetId,
          queuedPresetId: queued.request.presetId,
          manualKeys: Object.keys(manual).sort(),
          blockedWhenControlsVisible: true,
        };
      },
    ));

  // E-pre (40): an applied preset whose video ID already carries audio must not
  // send its audio ID, so Rust does not receive both IDs.
  it("does not send an applied preset's audio ID alongside a muxed video ID", async () =>
    scenario("audit-pre-muxed-preset-omits-audio-id", [40], async () => {
      assert.ok(MEDIA, "ROSI_E2E_MEDIA_URL is not set");
      await resetQueue();
      const id = "audit-pre-muxed-plus-audio";
      const preset = {
        id,
        name: "Audit Muxed Plus Audio",
        profile: "custom",
        advancedOptions: true,
        bestQuality: false,
        audioOnly: false,
        videoFormat: "18",
        audioFormatId: "140",
      };
      const refusal = {
        ok: false,
        error: { code: "STUB", message: "wave3 stub start refusal" },
      };
      await applySettings({
        downloadMode: "custom",
        advancedOptions: true,
        askDownloadLocation: false,
        downloadFolder: scratchFolder(),
        downloadPresets: [preset],
      });
      const url = `${MEDIA}/clip-one.mp4?ui=audit-pre-muxed-preset`;
      await setUrl(url);
      // The format list marks "18" as carrying audio, so the picker clears audio.
      await wrapBridge("lookUpFormats", {
        ok: true,
        data: {
          formats: [
            {
              formatId: "18",
              streamKind: "audioVideo",
              displayLabel: "18 - muxed 360p",
            },
            {
              formatId: "140",
              streamKind: "audio",
              displayLabel: "140 - audio only",
            },
          ],
        },
      });
      await clickById("fetchFormatsBtn");
      await waitFor(
        () =>
          [...(document.getElementById("videoFormat")?.options ?? [])].some(
            (option) => option.value === "18",
          ),
        "the stubbed format list did not populate the video picker",
        20_000,
      );

      await openPresetPopover();
      await setControl("downloadPresetSelect", id);
      await clickById("applyPresetBtn");
      await waitFor(
        () =>
          document
            .getElementById("presetStatus")
            ?.textContent.startsWith("Applied "),
        "Apply did not confirm the muxed preset",
        20_000,
      );
      const audioAfterApply = await browser.execute(
        () => document.getElementById("audioFormat")?.value ?? null,
      );
      assert.ok(
        !audioAfterApply,
        "the muxed video ID did not clear the audio select after Apply",
      );

      const source = await captureSubmission(url, refusal, "muxed preset");
      const request = await described(source);
      const requestKeys = Object.keys(request).sort();
      assert.equal(
        request.presetId ?? undefined,
        undefined,
        "the muxed preset still sent its id with both formats",
      );
      assert.equal(
        request.audioFormat ?? undefined,
        undefined,
        "the preset's audio ID was sent with a muxed video ID",
      );
      assert.equal(
        request.videoFormat,
        "18",
        "the muxed video ID was not sent",
      );
      await waitForToast(
        "wave3 stub start refusal",
        "the muxed refusal was not shown",
      );
      await waitForButtonReady("Download did not settle after the refusal");
      await restoreWrappers();
      return { requestKeys, videoFormat: request.videoFormat };
    }));

  // E-pre (41): resetting the Browser section re-looks-up the current URL, so a
  // private-context preview cached for it is not reused.
  it("refreshes a cached private-context preview after the Browser section is reset", async () =>
    scenario("audit-pre-browser-reset-refreshes-preview", [41], async () => {
      const url = "https://private.example.test/audit-pre-browser-reset";
      await applySettings({ hookBrowser: true, browserChoice: "chrome" });
      await wrapPreviewLookups();
      try {
        await setUrl(url);
        await waitFor(
          () =>
            document.getElementById("preview-title")?.textContent ===
            "Private title",
          "the private-context preview did not load",
          20_000,
        );
        const lookupsBefore = (await bridgeCalls("lookUpVideo")).length;

        await setSidebar(true);
        await browser.execute(() =>
          document
            .querySelector(
              '.settings-section-reset[data-reset-section="browser"]',
            )
            .click(),
        );
        await waitForModal(true, {
          timeoutMsg: "the Browser reset did not ask for confirmation",
        });
        await clickModalButton("Reset Section");
        await waitForModal(false, {
          timeoutMsg: "the Browser reset confirmation did not close",
        });
        await waitForBackendSetting(
          "hookBrowser",
          false,
          "the Browser reset did not save the default cookie setting",
        );
        await setSidebar(false);
        await waitFor(
          () =>
            document.getElementById("preview-title")?.textContent ===
            "Public title",
          "the Browser reset kept the cached private-context preview",
          20_000,
        );
        const calls = await bridgeCalls("lookUpVideo");
        const fresh = calls.slice(lookupsBefore);
        assert.ok(
          fresh.some((call) => call.url === url && !call.privateContext),
          "the Browser reset did not start a lookup without browser cookies",
        );
        return {
          lookupsAfterReset: fresh.length,
          previewTitle: "Public title",
        };
      } finally {
        await restoreWrappers();
        await applySettings({ hookBrowser: false });
      }
    }));

  // E-pre (42): an import that reports imported re-looks-up the current URL.
  it("refreshes a cached private-context preview after settings are imported", async () =>
    scenario("audit-pre-import-refreshes-preview", [42], async () => {
      const url = "https://private.example.test/audit-pre-import";
      await applySettings({ hookBrowser: true, browserChoice: "chrome" });
      await wrapPreviewLookups();
      try {
        await setUrl(url);
        await waitFor(
          () =>
            document.getElementById("preview-title")?.textContent ===
            "Private title",
          "the private-context preview did not load",
          20_000,
        );
        const lookupsBefore = (await bridgeCalls("lookUpVideo")).length;

        // The native file dialog is not driven. The reply reports an import.
        await wrapBridge("importSettings", {
          ok: true,
          data: { imported: true },
        });
        await setSidebar(true);
        await clickById("importSettingsBtn");
        await waitForModal("Import Settings", {
          timeoutMsg: "Import Settings did not ask for confirmation",
        });
        await clickModalButton("Import");
        await waitForModal(false, {
          timeoutMsg: "the import confirmation did not close",
        });
        await waitForBackendSetting(
          "hookBrowser",
          true,
          "the import changed the saved browser-cookie setting",
        );
        await setSidebar(false);
        await browser.waitUntil(
          async () => (await bridgeCalls("lookUpVideo")).length > lookupsBefore,
          {
            timeout: 20_000,
            interval: 150,
            timeoutMsg: "the import kept the cached private-context preview",
          },
        );
        const calls = await bridgeCalls("lookUpVideo");
        const fresh = calls.slice(lookupsBefore);
        assert.ok(
          fresh.some((call) => call.url === url),
          "the import did not re-look-up the current URL",
        );
        await restoreWrappers();
        return { lookupsAfterImport: fresh.length };
      } finally {
        await restoreWrappers();
        await applySettings({ hookBrowser: false });
      }
    }));
});
