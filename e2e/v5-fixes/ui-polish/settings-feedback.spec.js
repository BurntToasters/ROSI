import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { browser } from "@wdio/globals";
import {
  api,
  activityFor,
  clickById,
  clickModalButton,
  releaseHeldStubs,
  restoreBridge,
  setControl,
  stubBridge,
  stubBridges,
  stubCalls,
  stubReplies,
  waitFor,
  waitForAppReady,
  waitForBackendSetting,
  waitForModal,
} from "../../helpers/ui.js";
import { REPO_ROOT } from "../../helpers/profile.js";

const stamp = new Date()
  .toISOString()
  .replaceAll(":", "-")
  .replaceAll(".", "-");
const artifactDir = path.join(
  REPO_ROOT,
  "e2e",
  "artifacts",
  "v5-fixes-ui-polish",
  `${stamp}-settings-feedback-${process.pid}`,
);
const reportPath = path.join(artifactDir, "report.json");
const report = {
  suite: "v5-fixes-ui-polish-settings-feedback",
  startedAt: new Date().toISOString(),
  platform: process.platform,
  arch: process.arch,
  runtime: { node: process.version },
  source: null,
  checks: [],
};

const PRESET_NAME = "Settings Feedback Preset";
const FAIL_SAVE = {
  ok: false,
  error: {
    code: "INTERNAL_ERROR",
    message: "settings feedback refused the save",
  },
};

const INVALID_PROXY = "http://user:pass@127.0.0.1:8080";
const PROXY_TEST_URL = "https://rosi-e2e.invalid/watch?v=privacy-gate";
const PROFILE_BUTTON_BY_MODE = {
  compatible: "profileCompatibleBtn",
  "best-video": "profileBestVideoBtn",
  audio: "profileAudioBtn",
  custom: "profileCustomBtn",
};
const countCalls = async (name) => (await stubCalls(name)).length;

const PRIVACY_REFUSAL =
  "Your saved cookie or proxy settings changed. Review them before retrying.";

// What the check keeps of a lookup reply. Rust refused it for the settings
// behind its ticket when `details` is "settings".
const outcomes = async (name) =>
  (await stubReplies(name)).map((reply) => ({
    ok: reply.ok,
    details: reply.error?.details ?? null,
    message: reply.error?.message ?? null,
  }));
const refusedForSettings = (reply) =>
  reply.ok === false && reply.details === "settings";

// Every lookup asked for so far, once each has its reply.
async function settledLookups(name) {
  await browser.waitUntil(
    async () => (await stubReplies(name)).length === (await countCalls(name)),
    { timeout: 15_000, interval: 100, timeoutMsg: `${name} was not answered` },
  );
  return outcomes(name);
}

// Wait for the renderer's serialized save queue to drain before replacing the
// save bridge, so a held call cannot be confused with the setup save.
async function waitForSettingsSettled(message) {
  await waitFor(
    () => window.__ROSI_E2E__.modules.settings.settingsSaveState() === "saved",
    message,
    15_000,
  );
}

// Change the proxy and drive one action in the same page turn, so the action
// sees the edit before its save can be answered.
async function editProxyAndClick(controlId) {
  await browser.execute(
    (target, proxy) => {
      const input = document.getElementById("upstreamProxyInput");
      input.value = proxy;
      input.dispatchEvent(new Event("change", { bubbles: true }));
      document.getElementById(target).click();
    },
    controlId,
    INVALID_PROXY,
  );
}

async function waitForProxyRestore(message) {
  await waitFor(
    () => document.getElementById("upstreamProxyInput").value === "",
    message,
    15_000,
  );
}

async function nextFrames() {
  await browser.executeAsync((done) => {
    requestAnimationFrame(() => requestAnimationFrame(() => done(true)));
  });
}

// Change the proxy, drive one action, and hold its save until the action has
// queued behind it. Releasing the held save, which is then refused, proves the
// action saw the refusal rather than the stored value.
async function runHeldProxyAction(controlId, restoreMessage, beforeRelease) {
  const enabled = await browser.execute((target) => {
    const control = document.getElementById(target);
    return (
      control instanceof HTMLButtonElement &&
      !control.disabled &&
      !control.classList.contains("is-disabled")
    );
  }, controlId);
  assert.equal(
    enabled,
    true,
    `${controlId} is disabled before the privacy gate`,
  );
  const savesBefore = await countCalls("updateSettings");
  await editProxyAndClick(controlId);
  await browser.waitUntil(
    async () => (await countCalls("updateSettings")) > savesBefore,
    {
      timeout: 15_000,
      interval: 100,
      timeoutMsg: `${controlId} did not reach the held proxy save`,
    },
  );
  // Download reads the link list before it persists; give every action time to
  // enqueue its waiter behind the held save.
  await browser.pause(500);
  await beforeRelease?.();
  assert.ok(
    (await releaseHeldStubs()) >= 1,
    `${controlId} had no held proxy save to release`,
  );
  await waitForProxyRestore(restoreMessage);
}

const sha256 = (value) =>
  crypto.createHash("sha256").update(value).digest("hex");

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
// settings-feedback.failure-modes.md that the case exercises.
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

async function setSidebarOpen(open) {
  const isOpen = await browser.execute(
    () =>
      document.getElementById("sidebar")?.classList.contains("open") === true,
  );
  if (isOpen !== open) {
    await clickById(open ? "settingsBtn" : "closeSidebar");
    await waitFor(
      (want) =>
        document.getElementById("sidebar")?.classList.contains("open") === want,
      `settings did not ${open ? "open" : "close"}`,
      10_000,
      open,
    );
  }
  if (open) {
    // A hidden page runs no animation frames, so finish the slide there.
    const visibility = await browser.execute(() => document.visibilityState);
    if (visibility !== "visible") {
      await browser.execute(() => {
        document
          .getElementById("sidebar")
          ?.getAnimations()
          .forEach((animation) => animation.finish());
      });
    }
    await waitFor(
      () => {
        const sidebar = document.getElementById("sidebar");
        if (!sidebar) return false;
        const rect = sidebar.getBoundingClientRect();
        const restingLeft = parseFloat(getComputedStyle(sidebar).left);
        return Math.abs(rect.left - restingLeft) < 1;
      },
      "settings sidebar did not finish opening",
      10_000,
    );
  }
}

// Opens the section's Reset prompt through its header button.
async function openSectionReset(section) {
  await browser.execute((name) => {
    const button = document.querySelector(`[data-reset-section="${name}"]`);
    if (!button) throw new Error(`missing reset button for ${name}`);
    button.click();
  }, section);
  await waitForModal(true);
}

// Records each toast as it is added, with its type, so a toast the renderer
// caps out of the container is still counted.
async function installToastLog() {
  await browser.execute(() => {
    window.__settingsFeedbackToastObserver?.disconnect();
    const toasts = [];
    const observer = new MutationObserver((records) => {
      for (const record of records) {
        for (const node of record.addedNodes) {
          if (!(node instanceof Element)) continue;
          const found = node.matches(".toast-message")
            ? [node]
            : [...node.querySelectorAll(".toast-message")];
          for (const element of found) {
            const toast = element.closest(".toast");
            const type =
              [...(toast?.classList ?? [])]
                .find((name) =>
                  /^toast-(info|success|warning|error)$/.test(name),
                )
                ?.replace("toast-", "") ?? null;
            toasts.push({ text: element.textContent.trim(), type });
          }
        }
      }
    });
    observer.observe(document.body, { childList: true, subtree: true });
    window.__settingsFeedbackToastObserver = observer;
    window.__settingsFeedbackToasts = toasts;
  });
}

async function toastEntries() {
  return browser.execute(() => [...(window.__settingsFeedbackToasts ?? [])]);
}

// Counts renderer calls to resetStats. The wrapper passes every call through,
// so a confirmed reset still reaches the backend.
async function installResetStatsCounter() {
  await browser.execute(() => {
    const bridge = window.__ROSI_E2E__.api;
    if (!window.__settingsFeedbackStats) {
      window.__settingsFeedbackStats = {
        original: bridge.resetStats,
        calls: 0,
      };
    }
    const state = window.__settingsFeedbackStats;
    state.calls = 0;
    bridge.resetStats = (...args) => {
      state.calls += 1;
      return state.original.apply(bridge, args);
    };
  });
}

async function resetStatsCalls() {
  return browser.execute(() => window.__settingsFeedbackStats?.calls ?? -1);
}

async function restoreResetStatsCounter() {
  await browser.execute(() => {
    const state = window.__settingsFeedbackStats;
    if (!state) return;
    window.__ROSI_E2E__.api.resetStats = state.original;
    delete window.__settingsFeedbackStats;
  });
}

async function modalButtons() {
  return browser.execute(() =>
    [...document.querySelectorAll("#modal-buttons button")].map((button) =>
      button.textContent.trim(),
    ),
  );
}

async function modalMessage() {
  return browser.execute(
    () => document.getElementById("modal-message")?.textContent.trim() ?? "",
  );
}

async function savedPresetNames() {
  const settings = await api("getSettings");
  return (settings.downloadPresets ?? []).map((preset) => preset.name);
}

// The renderer's view of the select: true when an option carries this name.
async function presetOptionNamed(name) {
  return browser.execute(
    (wanted) =>
      [...document.getElementById("downloadPresetSelect").options].some(
        (option) => option.textContent.trim() === wanted,
      ),
    name,
  );
}

async function presetStatusText() {
  return browser.execute(
    () => document.getElementById("presetStatus")?.textContent.trim() ?? "",
  );
}

async function savePreset(name) {
  await browser.execute((value) => {
    const input = document.getElementById("presetNameInput");
    input.value = value;
    input.dispatchEvent(new Event("input", { bubbles: true }));
  }, name);
  await clickById("savePresetBtn");
}

async function selectPresetNamed(name) {
  await browser.execute((wanted) => {
    const select = document.getElementById("downloadPresetSelect");
    const option = [...select.options].find(
      (candidate) => candidate.textContent.trim() === wanted,
    );
    if (!option) throw new Error(`no preset option ${wanted}`);
    select.value = option.value;
    select.dispatchEvent(new Event("change", { bubbles: true }));
  }, name);
}

describe("ROSI settings feedback: channel disclosure, Interface reset, confirms", () => {
  before(async () => {
    await waitForAppReady();
    report.source = sourceIdentity();
    await installToastLog();
    writeReport();
  });

  after(async () => {
    await restoreBridge();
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

  it("keeps the update channel label and chevron, and tracks aria-expanded", async () =>
    scenario("update-channel-disclosure-keeps-chevron", [1, 2, 3], async () => {
      await setSidebarOpen(true);
      await browser.execute(() => {
        window.__settingsFeedbackChevron = document.querySelector(
          "#showUpdateChannelBtn .settings-link-chevron",
        );
      });
      assert.equal(
        await browser.execute(
          () => window.__settingsFeedbackChevron instanceof Element,
        ),
        true,
        "channel button has no chevron icon before the first toggle",
      );
      const snapshot = () =>
        browser.execute(() => {
          const button = document.getElementById("showUpdateChannelBtn");
          return {
            text: button.textContent.trim(),
            expanded: button.getAttribute("aria-expanded"),
            panelVisible: document
              .getElementById("updateChannelContainer")
              .classList.contains("visible"),
            chevronIsSameNode:
              button.querySelector(".settings-link-chevron") ===
              window.__settingsFeedbackChevron,
          };
        });

      const started = await snapshot();
      assert.equal(started.text, "Channel", "label changed before any toggle");
      assert.equal(started.expanded, "false");
      assert.equal(started.panelVisible, false);

      for (const expectOpen of [true, false]) {
        await clickById("showUpdateChannelBtn");
        await waitFor(
          (want) =>
            document
              .getElementById("updateChannelContainer")
              .classList.contains("visible") === want,
          `update channel panel did not ${expectOpen ? "open" : "close"}`,
          5_000,
          expectOpen,
        );
        const state = await snapshot();
        assert.equal(state.text, "Channel", "toggle changed the button label");
        assert.equal(
          state.expanded,
          String(expectOpen),
          `aria-expanded did not match the panel after opening=${expectOpen}`,
        );
        assert.equal(state.panelVisible, expectOpen);
        assert.equal(
          state.chevronIsSameNode,
          true,
          "toggle replaced the chevron icon",
        );
      }
      return { label: "Channel", chevron: "same node after two toggles" };
    }));

  it("keeps Flat UI on when the Interface section resets", async () =>
    scenario("interface-reset-keeps-flat-ui", [4], async () => {
      const originalFlatUi = (await api("getSettings")).flatUi === true;
      await setSidebarOpen(true);
      await setControl("flatUiToggle", true);
      await waitForBackendSetting(
        "flatUi",
        true,
        "Flat UI did not save before the Interface reset",
      );

      const successesBefore = (await toastEntries()).filter(
        (entry) => entry.type === "success",
      ).length;
      await openSectionReset("interface");
      await clickModalButton("Reset Section");
      await waitForModal(false);
      await browser.waitUntil(
        async () =>
          (await toastEntries()).filter((entry) => entry.type === "success")
            .length > successesBefore,
        {
          timeout: 15_000,
          interval: 150,
          timeoutMsg: "Interface reset did not finish",
        },
      );

      assert.equal(
        (await api("getSettings")).flatUi,
        true,
        "Interface reset turned Flat UI off",
      );
      assert.equal(
        await browser.execute(
          () => document.getElementById("flatUiToggle").checked,
        ),
        true,
        "Flat UI toggle changed after Interface reset",
      );

      await setControl("flatUiToggle", originalFlatUi);
      await waitForBackendSetting(
        "flatUi",
        originalFlatUi,
        "Flat UI was not restored",
      );
      return { flatUiAfterInterfaceReset: true };
    }));

  it("asks before Reset Stats and resets only when confirmed", async () =>
    scenario("reset-stats-asks-first", [6, 7, 8], async () => {
      await installResetStatsCounter();
      try {
        const totalsBefore = (await api("getStats")).totalDownloads;
        await clickById("viewStatsBtn");
        await waitForModal("Download Statistics");
        await clickModalButton("Reset Stats");
        await waitForModal("Reset Statistics?", {
          timeoutMsg: "Reset Stats did not ask for confirmation",
        });
        assert.equal(
          await resetStatsCalls(),
          0,
          "Reset Stats reset the statistics before confirmation",
        );
        assert.deepEqual(await modalButtons(), ["Cancel", "Reset Stats"]);
        assert.match(
          await modalMessage(),
          /Reset all download statistics to zero\? This cannot be undone\./,
        );

        await clickModalButton("Cancel");
        await waitForModal(false);
        assert.equal(
          await resetStatsCalls(),
          0,
          "Cancel on Reset Stats still reset the statistics",
        );
        assert.equal(
          (await api("getStats")).totalDownloads,
          totalsBefore,
          "Cancel on Reset Stats changed the stored totals",
        );

        await clickById("viewStatsBtn");
        await waitForModal("Download Statistics");
        await clickModalButton("Reset Stats");
        await waitForModal("Reset Statistics?", {
          timeoutMsg: "second Reset Stats did not ask for confirmation",
        });
        await clickModalButton("Reset Stats");
        await waitForModal(false);
        // The renderer reports the reset once the backend answers; check that
        // report first, then read the backend totals.
        await browser.waitUntil(
          async () =>
            (await toastEntries()).some(
              (entry) =>
                entry.type === "info" && entry.text === "Statistics reset.",
            ),
          {
            timeout: 10_000,
            interval: 150,
            timeoutMsg: "confirmed Reset Stats was not reported",
          },
        );
        assert.equal(
          await resetStatsCalls(),
          1,
          "confirmed Reset Stats did not call the backend once",
        );
        assert.equal(
          (await api("getStats")).totalDownloads,
          0,
          "confirmed Reset Stats did not clear the totals",
        );
        return { cancelledCalls: 0, confirmedCalls: 1 };
      } finally {
        await restoreResetStatsCounter();
      }
    }));

  it("asks before deleting a preset and keeps the preset on failure", async () =>
    scenario("preset-confirm-and-rollback", [9, 10, 11, 12, 13], async () => {
      // A save the backend refuses must not leave the unsaved preset in memory.
      await stubBridge("updateSettings", FAIL_SAVE);
      try {
        await savePreset(PRESET_NAME);
        await browser.waitUntil(
          async () =>
            (await presetStatusText()) === "Could not save the preset.",
          {
            timeout: 15_000,
            interval: 150,
            timeoutMsg: "refused preset save was not reported",
          },
        );
      } finally {
        await restoreBridge();
      }
      assert.equal(
        await presetOptionNamed(PRESET_NAME),
        false,
        "a refused save left the preset in the select",
      );
      assert.equal(
        (await savedPresetNames()).includes(PRESET_NAME),
        false,
        "a refused save stored the preset",
      );

      await savePreset(PRESET_NAME);
      // The renderer re-renders the select before it reports the save, so wait
      // for that report and the option before reading the backend.
      await browser.waitUntil(
        async () =>
          (await presetStatusText()) === `Saved ${PRESET_NAME}.` &&
          (await presetOptionNamed(PRESET_NAME)),
        {
          timeout: 15_000,
          interval: 150,
          timeoutMsg: "preset save was not reported in the select",
        },
      );
      assert.equal(
        (await savedPresetNames()).includes(PRESET_NAME),
        true,
        "a reported save is missing from the backend",
      );
      await selectPresetNamed(PRESET_NAME);
      await waitFor(
        () => !document.getElementById("deletePresetBtn").disabled,
        "Delete preset stayed disabled with a preset selected",
        5_000,
      );

      await clickById("deletePresetBtn");
      await waitForModal("Delete Preset?");
      assert.match(await modalMessage(), /"Settings Feedback Preset"/);
      assert.deepEqual(await modalButtons(), ["Cancel", "Delete"]);
      await clickModalButton("Cancel");
      await waitForModal(false);
      assert.equal(
        (await savedPresetNames()).includes(PRESET_NAME),
        true,
        "Cancel on preset Delete removed the preset",
      );
      assert.equal(
        await presetOptionNamed(PRESET_NAME),
        true,
        "Cancel on preset Delete removed the select option",
      );

      // A refused delete keeps the preset and its selection.
      await stubBridge("updateSettings", FAIL_SAVE);
      try {
        await clickById("deletePresetBtn");
        await waitForModal("Delete Preset?");
        await clickModalButton("Delete");
        await waitForModal(false);
        await browser.waitUntil(
          async () =>
            (await presetStatusText()) === "Could not delete the preset.",
          {
            timeout: 15_000,
            interval: 150,
            timeoutMsg: "refused preset delete was not reported",
          },
        );
      } finally {
        await restoreBridge();
      }
      assert.equal(
        await presetOptionNamed(PRESET_NAME),
        true,
        "a refused delete dropped the preset from the select",
      );
      assert.equal(
        await browser.execute(
          (wanted) =>
            document
              .getElementById("downloadPresetSelect")
              .selectedOptions[0]?.textContent.trim() === wanted,
          PRESET_NAME,
        ),
        true,
        "a refused delete cleared the preset selection",
      );
      assert.equal(
        (await savedPresetNames()).includes(PRESET_NAME),
        true,
        "a refused delete removed the preset",
      );

      await clickById("deletePresetBtn");
      await waitForModal("Delete Preset?");
      await clickModalButton("Delete");
      await waitForModal(false);
      // Wait for the renderer to drop the option and report the delete first.
      await browser.waitUntil(
        async () =>
          (await presetStatusText()) === `Deleted ${PRESET_NAME}.` &&
          !(await presetOptionNamed(PRESET_NAME)),
        {
          timeout: 15_000,
          interval: 150,
          timeoutMsg: "confirmed preset Delete was not reported in the select",
        },
      );
      assert.equal(
        (await savedPresetNames()).includes(PRESET_NAME),
        false,
        "a reported delete is still in the backend",
      );
      return {
        refusedSaveRolledBack: true,
        refusedDeleteKept: true,
        confirmedDeleteRemoved: true,
      };
    }));

  // H3 rows: e2e/v5-fixes/network/failure-modes.md, the inventory for this
  // renderer privacy fix.
  it("blocks Preview, Formats, Download, and Queue start on a rejected proxy edit", async () =>
    scenario(
      "proxy-rejection-blocks-privacy-actions",
      ["H3.1", "H3.2", "H3.3", "H3.4", "H3.5", "H3.9", "H3.11"],
      async () => {
        const original = await api("getSettings");
        const originalProxy = original.upstreamProxy ?? "";
        const originalAskLocation = original.askDownloadLocation === true;
        const originalProfile = original.downloadMode ?? "compatible";
        try {
          await setControl("upstreamProxyInput", "");
          await waitForBackendSetting(
            "upstreamProxy",
            "",
            "the proxy did not clear before the privacy gate case",
          );
          // Keep the download path off the native folder dialog. The finally
          // block puts the starting value back.
          await browser.execute(() => {
            void window.__ROSI_E2E__.modules.settings.patchSettings({
              askDownloadLocation: false,
            });
          });
          await waitForSettingsSettled(
            "the setup saves were still in flight before the privacy gate case",
          );
          // No preset override here: this case is about the saved privacy
          // settings, and a stale preset selection would add another resolve.
          await browser.execute(() => {
            const select = document.getElementById("downloadPresetSelect");
            if (!select) return;
            select.value = "";
            select.dispatchEvent(new Event("change", { bubbles: true }));
          });
          await setControl("url", PROXY_TEST_URL, { input: true });
          await waitFor(
            () => !document.getElementById("downloadBtn").disabled,
            "Download did not enable for the privacy gate URL",
            15_000,
          );
          await browser.pause(1_200);
          await waitFor(
            () =>
              !document
                .getElementById("previewBtn")
                .classList.contains("loading"),
            "the automatic preview did not settle before the gate case",
            15_000,
          );

          const queueUrl = `${PROXY_TEST_URL}&queued=${Date.now()}`;
          const added = await api("addToQueue", [queueUrl]);
          assert.equal(added?.ok, true, JSON.stringify(added));
          await waitFor(
            () => !document.getElementById("startQueueBtn").disabled,
            "Start Queue did not enable for the pending item",
            15_000,
          );

          const stored = await api("getSettings");
          await stubBridges({ getSettings: stored });
          await stubBridge("submitDownload", null, { forward: true });
          await stubBridge("lookUpVideo", null, { forward: true });
          await stubBridge("updateSettings", null, {
            hold: true,
            forward: true,
          });

          await runHeldProxyAction(
            "downloadBtn",
            "the rejected proxy was not restored before Download",
            async () =>
              assert.deepEqual(
                await stubReplies("submitDownload"),
                [],
                "Download was answered while the proxy edit was unconfirmed",
              ),
          );
          await waitFor(
            () =>
              !document
                .getElementById("downloadBtn")
                .classList.contains("loading"),
            "Download did not settle after the refused proxy save",
            15_000,
          );
          await nextFrames();
          await settledLookups("submitDownload");
          const downloadReplies = (await stubReplies("submitDownload")).map(
            (reply) => [reply.data?.status, reply.data?.code],
          );
          assert.deepEqual(
            downloadReplies,
            [["refused", "settings"]],
            "Download was not refused for the rejected proxy edit",
          );
          assert.equal(
            (await activityFor(PROXY_TEST_URL)).length,
            0,
            "Download started after the rejected proxy edit",
          );

          await runHeldProxyAction(
            "previewBtn",
            "the rejected proxy was not restored before Preview",
            async () =>
              assert.deepEqual(
                await outcomes("lookUpVideo"),
                [],
                "Preview was answered while the proxy edit was unconfirmed",
              ),
          );
          await waitFor(
            () =>
              !document
                .getElementById("previewBtn")
                .classList.contains("loading"),
            "Preview did not settle after the refused proxy save",
            15_000,
          );
          await nextFrames();
          const previewReplies = await settledLookups("lookUpVideo");
          assert.ok(
            previewReplies.length > 0 &&
              previewReplies.every(refusedForSettings),
            `Preview looked up after the rejected proxy edit: ${JSON.stringify(previewReplies)}`,
          );
          const refused = await browser.execute(() => ({
            errorToasts: document.getElementById("toast-container-assertive")
              .textContent,
            cardVisible: document
              .getElementById("preview-card")
              .classList.contains("visible"),
          }));
          assert.ok(
            refused.errorToasts.includes(PRIVACY_REFUSAL),
            `the refused Preview did not show the reason: ${JSON.stringify(refused.errorToasts)}`,
          );
          assert.equal(
            refused.cardVisible,
            false,
            "the refused Preview kept a preview card",
          );

          // Formats live in the Custom profile's advanced area. Switch through
          // the real control before testing that a refused proxy blocks them.
          await restoreBridge();
          await clickById("profileCustomBtn");
          await waitForBackendSetting(
            "downloadMode",
            "custom",
            "the Custom profile did not save before the Formats check",
          );
          await waitFor(
            () =>
              document
                .getElementById("formatOptions")
                .classList.contains("visible"),
            "the format controls did not become visible in the Custom profile",
            15_000,
          );
          await waitForSettingsSettled(
            "the profile save was still in flight before the Formats check",
          );

          const customStored = await api("getSettings");
          await stubBridges({ getSettings: customStored });
          await stubBridge("startQueue", null, { forward: true });
          await stubBridge("lookUpFormats", null, { forward: true });
          await stubBridge("updateSettings", null, {
            hold: true,
            forward: true,
          });
          const savesBaseline = await countCalls("updateSettings");

          await runHeldProxyAction(
            "fetchFormatsBtn",
            "the rejected proxy was not restored before Formats",
            async () =>
              assert.deepEqual(
                await outcomes("lookUpFormats"),
                [],
                "Formats was answered while the proxy edit was unconfirmed",
              ),
          );
          await waitFor(
            () =>
              !document
                .getElementById("fetchFormatsBtn")
                .classList.contains("loading"),
            "Formats did not settle after the refused proxy save",
            15_000,
          );
          await nextFrames();
          const formatReplies = await settledLookups("lookUpFormats");
          assert.ok(
            formatReplies.length > 0 && formatReplies.every(refusedForSettings),
            `Formats looked up after the rejected proxy edit: ${JSON.stringify(formatReplies)}`,
          );
          assert.equal(
            await browser.execute(
              () => document.getElementById("videoFormat").value,
            ),
            "",
            "the refused format check left a selectable format",
          );

          await runHeldProxyAction(
            "startQueueBtn",
            "the rejected proxy was not restored before Queue start",
          );
          await waitFor(
            () =>
              document
                .getElementById("startQueueBtn")
                .getAttribute("aria-busy") !== "true",
            "Queue start stayed busy after the refused proxy save",
            15_000,
          );
          await nextFrames();
          const queueReplies = await settledLookups("startQueue");
          assert.ok(
            queueReplies.length > 0 && queueReplies.every(refusedForSettings),
            `Queue start was not refused: ${JSON.stringify(queueReplies)}`,
          );
          assert.equal(
            (await api("getQueue")).find((item) => item.url === queueUrl)
              ?.status,
            "pending",
            "the queue started after the rejected proxy edit",
          );
          assert.ok(
            (await countCalls("updateSettings")) > savesBaseline,
            "the proxy edit never reached a settings save",
          );

          return {
            rejectedProxyRestored: true,
            formatsVisible: true,
            downloadReplies,
            previewReplies,
            formatReplies,
            queueReplies,
          };
        } finally {
          await restoreBridge();
          await api("clearQueue");
          await browser.execute(() => {
            const input = document.getElementById("url");
            input.value = "";
            input.dispatchEvent(new Event("input", { bubbles: true }));
          });
          await setControl("upstreamProxyInput", originalProxy);
          await waitForBackendSetting(
            "upstreamProxy",
            originalProxy,
            "the proxy was not restored after the privacy gate case",
          );
          await clickById(
            PROFILE_BUTTON_BY_MODE[originalProfile] ?? "profileCompatibleBtn",
          );
          await waitForBackendSetting(
            "downloadMode",
            originalProfile,
            "the download profile was not restored after the privacy gate case",
          );
          await browser.execute((askDownloadLocation) => {
            void window.__ROSI_E2E__.modules.settings.patchSettings({
              askDownloadLocation,
            });
          }, originalAskLocation);
          await waitForBackendSetting(
            "askDownloadLocation",
            originalAskLocation,
            "Ask every time was not restored after the privacy gate case",
          );
        }
      },
    ));

  // H3.14/H3.15 rows: the refusal holds for the action taken with the refused
  // value, and not for the next one.
  it("settles waiters from the refused proxy value", async () =>
    scenario(
      "proxy-refusal-settles-tokenless-save",
      ["H3.1", "H3.14", "H3.15"],
      async () => {
        const original = await api("getSettings");
        const originalProxy = original.upstreamProxy ?? "";
        try {
          await setControl("upstreamProxyInput", "");
          await waitForBackendSetting(
            "upstreamProxy",
            "",
            "the proxy did not clear before the refusal case",
          );
          await waitForSettingsSettled(
            "the setup saves were still in flight before the refusal case",
          );
          const queued = `${PROXY_TEST_URL}&corrected=${Date.now()}`;
          await browser.execute(
            (url, proxy) => {
              document.getElementById("queueUrlInput").value = url;
              const input = document.getElementById("upstreamProxyInput");
              input.value = proxy;
              input.dispatchEvent(new Event("change", { bubbles: true }));
              document.getElementById("addToQueueBtn").click();
            },
            queued,
            INVALID_PROXY,
          );
          await waitFor(
            () =>
              document
                .getElementById("queueStatusMessage")
                .textContent.includes("Could not save download settings."),
            "the add taken with the refused proxy was not refused",
            15_000,
          );
          const rowsFor = async () =>
            (await api("getQueue")).filter((item) => item.url === queued)
              .length;
          assert.equal(await rowsFor(), 0, "the refused add queued the link");
          await waitForProxyRestore(
            "the rejected proxy was not restored after the refused add",
          );
          await waitForSettingsSettled("the restore did not settle");
          await clickById("addToQueueBtn");
          await browser.waitUntil(async () => (await rowsFor()) === 1, {
            timeout: 15_000,
            timeoutMsg: "the earlier refusal blocked the next add",
          });
          return { refusedRows: 0, correctedRows: 1 };
        } finally {
          await api("clearQueue");
          await browser.execute(() => {
            document.getElementById("queueUrlInput").value = "";
          });
          await setControl("upstreamProxyInput", originalProxy);
          await waitForBackendSetting(
            "upstreamProxy",
            originalProxy,
            "the proxy was not restored after the refusal case",
          );
        }
      },
    ));

  // H3.16 row: the scheduled preview keeps the epoch from the turn that armed
  // its debounce, so a refusal before the timer fires cannot reach the lookup.
  it("blocks a scheduled auto-preview after a quick proxy refusal", async () =>
    scenario(
      "scheduled-preview-blocked-after-quick-refusal",
      ["H3.2", "H3.3", "H3.16"],
      async () => {
        const original = await api("getSettings");
        const originalProxy = original.upstreamProxy ?? "";
        // Answered by the metadata fixture hook, so no lookup reaches yt-dlp.
        const previewUrl = `${PROXY_TEST_URL}&scheduled=${Date.now()}&rosi-e2e-metadata-fixture=1`;
        try {
          await setControl("upstreamProxyInput", "");
          await waitForBackendSetting(
            "upstreamProxy",
            "",
            "the proxy did not clear before the scheduled preview case",
          );
          await waitForSettingsSettled(
            "the setup saves were still in flight before the scheduled preview case",
          );
          await browser.execute(() => {
            const input = document.getElementById("url");
            input.value = "";
            input.dispatchEvent(new Event("input", { bubbles: true }));
            const select = document.getElementById("downloadPresetSelect");
            if (!select || select.value === "") return;
            select.value = "";
            select.dispatchEvent(new Event("change", { bubbles: true }));
          });
          await waitForSettingsSettled(
            "clearing the preset was still saving before the scheduled preview case",
          );
          const stored = await api("getSettings");
          await stubBridges({ getSettings: stored });
          await stubBridge("lookUpVideo", null, { forward: true });
          await stubBridge("updateSettings", null, { forward: true });
          const savesBaseline = await countCalls("updateSettings");

          await browser.execute(
            (proxy, url) => {
              const proxyInput = document.getElementById("upstreamProxyInput");
              proxyInput.value = proxy;
              proxyInput.dispatchEvent(new Event("change", { bubbles: true }));
              // The URL is scheduled in the same page turn, before the
              // refusal lands, so the debounce keeps this turn's epoch.
              const urlInput = document.getElementById("url");
              urlInput.value = url;
              urlInput.dispatchEvent(new Event("input", { bubbles: true }));
            },
            INVALID_PROXY,
            previewUrl,
          );
          await waitForProxyRestore(
            "the refused proxy was not restored before the scheduled preview ran",
          );
          assert.ok(
            (await countCalls("updateSettings")) > savesBaseline,
            "the proxy edit never reached a settings save",
          );
          // Measured from after the refusal settled, which is already past the
          // scheduling turn; 1.2 s is well beyond the 450 ms debounce.
          await browser.pause(1_200);
          const scheduled = await settledLookups("lookUpVideo");
          assert.ok(
            scheduled.length > 0 && scheduled.every(refusedForSettings),
            `a scheduled preview ran after the proxy edit was refused: ${JSON.stringify(scheduled)}`,
          );
          const shown = await browser.execute(() => ({
            card: document
              .getElementById("preview-card")
              .classList.contains("visible"),
            button: document.querySelector("#previewBtn .btn-label")
              ?.textContent,
          }));
          assert.deepEqual(shown, { card: false, button: "Retry Preview" });

          // The refusal is not permanent: a new manual action confirms the
          // restored settings and issues exactly one lookup.
          await clickById("previewBtn");
          await browser.waitUntil(
            async () =>
              (await countCalls("lookUpVideo")) === scheduled.length + 1,
            {
              timeout: 15_000,
              interval: 150,
              timeoutMsg: "the manual Preview after the refusal did not run",
            },
          );
          await waitFor(
            () =>
              !document
                .getElementById("previewBtn")
                .classList.contains("loading"),
            "Preview did not settle after the manual retry",
            15_000,
          );
          const manual = (await settledLookups("lookUpVideo")).at(-1);
          assert.equal(
            refusedForSettings(manual),
            false,
            `the manual Preview was still refused: ${JSON.stringify(manual)}`,
          );
          return { scheduledReplies: scheduled, manualPreviewCalls: 1 };
        } finally {
          await restoreBridge();
          await browser.execute(() => {
            const input = document.getElementById("url");
            input.value = "";
            input.dispatchEvent(new Event("input", { bubbles: true }));
          });
          await setControl("upstreamProxyInput", originalProxy);
          await waitForBackendSetting(
            "upstreamProxy",
            originalProxy,
            "the proxy was not restored after the scheduled preview case",
          );
        }
      },
    ));
});
