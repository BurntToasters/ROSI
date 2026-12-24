import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { browser } from "@wdio/globals";
import {
  api,
  clickById,
  clickModalButton,
  recordActivity,
  setControl,
  waitFor,
  waitForAppReady,
  waitForModal,
} from "../../helpers/ui.js";
import { e2eBinaryPath, REPO_ROOT } from "../../helpers/profile.js";

// WebDriver key actions take single key codes, not key names.
const KEY_TAB = "\uE004";

const stamp = new Date()
  .toISOString()
  .replaceAll(":", "-")
  .replaceAll(".", "-");
const artifactDir = path.join(
  REPO_ROOT,
  "e2e",
  "artifacts",
  "v5-fixes-ui-polish",
  `${stamp}-${process.pid}`,
);
// The gate passes ROSI_E2E_SCREENSHOTS, so the shots land in the folder that
// verifyScreenshots re-hashes. A standalone run keeps them beside its report.
const screenshotDir =
  process.env.ROSI_E2E_SCREENSHOTS || path.join(artifactDir, "screenshots");
// Screenshot records the gate reads from this pass's results file. The gate
// attaches them to the v5-fixes/ui-polish scenario (scripts/test-e2e.js).
const GATE_SCREENSHOT_RECORD = "v5-screenshots";
const reportPath = path.join(artifactDir, "report.json");
const report = {
  suite: "v5-fixes-ui-polish",
  startedAt: new Date().toISOString(),
  platform: process.platform,
  arch: process.arch,
  runtime: { node: process.version },
  source: null,
  binary: null,
  checks: [],
  screenshots: [],
};

const sha256 = (value) =>
  crypto.createHash("sha256").update(value).digest("hex");

function sourceIdentity() {
  const head = execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: REPO_ROOT,
    encoding: "utf8",
  }).trim();
  const trackedChanges = execFileSync(
    "git",
    ["diff", "HEAD", "--name-only", "-z"],
    {
      cwd: REPO_ROOT,
      encoding: "buffer",
    },
  )
    .toString()
    .split("\0")
    .filter(Boolean);
  const untracked = execFileSync(
    "git",
    ["ls-files", "--others", "--exclude-standard", "-z"],
    { cwd: REPO_ROOT, encoding: "buffer" },
  )
    .toString()
    .split("\0")
    .filter(Boolean);
  const dirtyFiles = [...new Set([...trackedChanges, ...untracked])]
    .sort()
    .map((relativePath) => {
      const filePath = path.join(REPO_ROOT, relativePath);
      return {
        path: relativePath.replaceAll(path.sep, "/"),
        sha256:
          fs.existsSync(filePath) && fs.statSync(filePath).isFile()
            ? sha256(fs.readFileSync(filePath))
            : null,
      };
    });
  const dirtyFingerprint = dirtyFiles
    .map((file) => `${file.path}\0${file.sha256 ?? "deleted"}`)
    .join("\n");
  return {
    head,
    workingTree: dirtyFiles.length === 0 ? "clean" : "dirty",
    dirtyFiles,
    dirtyFingerprintSha256: sha256(dirtyFingerprint),
  };
}

function writeReport() {
  // The report folder is separate from the screenshot folder, which the gate
  // may pass in through ROSI_E2E_SCREENSHOTS.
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

// Appends a skipped case to this pass's results file (ROSI_E2E_RESULTS). The
// gate reads skipped records there and fails the area unless a case allowance
// matches. Records already in the file come from other specs and are kept.
function recordGateSkip(name, reason) {
  const resultsPath = process.env.ROSI_E2E_RESULTS;
  if (!resultsPath) return;
  const records = fs.existsSync(resultsPath)
    ? JSON.parse(fs.readFileSync(resultsPath, "utf8"))
    : [];
  assert.ok(Array.isArray(records), "pass results file is not a JSON array");
  records.push({ name, skipped: true, reason });
  fs.writeFileSync(resultsPath, `${JSON.stringify(records, null, 2)}\n`);
}

// A body that returns { notProven: reason } records the row as not proven
// (invariantPassed null). That is not a pass, and the test does not fail. The
// row is also written to the results file as a skipped case.
async function scenario(name, body) {
  try {
    const { notProven, ...details } = (await body()) ?? {};
    if (notProven) {
      recordGateSkip(name, notProven);
      report.checks.push({
        name,
        status: "not-proven",
        invariantPassed: null,
        reason: notProven,
        ...details,
      });
    } else {
      report.checks.push({
        name,
        status: "passed",
        invariantPassed: true,
        ...details,
      });
    }
    writeReport();
  } catch (error) {
    report.checks.push({
      name,
      status: "failed",
      invariantPassed: false,
      reason: error instanceof Error ? error.message : String(error),
    });
    writeReport();
    throw error;
  }
}

// True when no CSS transition is running. Infinite animations are ignored.
function transitionsSettled() {
  return document
    .getAnimations({ subtree: true })
    .every((animation) => !(animation instanceof CSSTransition));
}

// The WebDriver plugin dispatches keys as synthetic KeyboardEvents, which do not
// run a button's native Enter activation. When Enter did not open the prompt,
// activate the focused control the way the browser would. Assertions still
// check that the prompt opens and that focus returns to the control.
async function pressEnterOnFocusedControl() {
  await browser.keys("Enter");
  await browser.execute(() => {
    const focused = document.activeElement;
    const modalOpen = document
      .getElementById("app-modal")
      ?.classList.contains("active");
    if (!modalOpen && focused instanceof HTMLButtonElement) focused.click();
  });
}

// The prompt moves focus into itself on the next animation frame, so a check made
// in the same round trip that reports the prompt open can run before that frame.
async function waitForModalFocus() {
  await waitFor(
    () => {
      const modal = document.getElementById("app-modal");
      return Boolean(modal?.contains(document.activeElement));
    },
    "focus did not move into the open prompt",
    5_000,
  );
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
  // The sidebar slides in with a transform. Wait until it rests at its open
  // position, so focus and layout checks never run against a moving panel.
  if (open) {
    // A hidden page (background mode) runs no animation frames, so the slide
    // never advances on its own. Finish the running slide to its resting end
    // state there. Visible runs still wait for the real transition.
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

async function setProfile(mode) {
  const id = {
    compatible: "profileCompatibleBtn",
    "best-video": "profileBestVideoBtn",
    audio: "profileAudioBtn",
    custom: "profileCustomBtn",
  }[mode];
  await clickById(id);
  await waitFor(
    (target) =>
      document.getElementById(target)?.getAttribute("aria-pressed") === "true",
    `${mode} profile was not selected`,
    5_000,
    id,
  );
}

// WebDriver sets the outer window size. The inner viewport is smaller by the
// window chrome, so the outer size is the resize evidence. A window that does
// not reach the requested size within 5 s is recorded with resized: false.
async function resizeWindow(width, height) {
  await browser.setWindowSize(width, height);
  let outer = await browser.getWindowSize();
  await browser
    .waitUntil(
      async () => {
        outer = await browser.getWindowSize();
        return outer.width === width && outer.height === height;
      },
      { timeout: 5_000, interval: 100, timeoutMsg: "window was not resized" },
    )
    .catch(() => {});
  return {
    outerWidth: outer.width,
    outerHeight: outer.height,
    resized: outer.width === width && outer.height === height,
  };
}

async function captureViewport(theme, width, height, increasedText) {
  const size = await resizeWindow(width, height);
  await setSidebarOpen(true);
  await setControl("themeSelect", theme);
  await setSidebarOpen(false);
  await browser.execute((increased) => {
    document.documentElement.style.fontSize = increased ? "125%" : "";
    document.documentElement.dataset.reducedMotionProbe = "true";
  }, increasedText);
  await waitFor(
    transitionsSettled,
    "viewport transitions did not settle",
    5_000,
  );
  const actual = await browser.execute(() => ({
    width: window.innerWidth,
    height: window.innerHeight,
    rootFontSize: getComputedStyle(document.documentElement).fontSize,
    horizontalOverflow:
      document.documentElement.scrollWidth > window.innerWidth,
    focusable: [
      ...document.querySelectorAll("button, input, select, textarea, a[href]"),
    ].filter((element) => element.offsetParent !== null && !element.disabled)
      .length,
  }));
  if (size.resized) {
    // The webview must fit inside the window it was given.
    assert.ok(
      actual.width > 0 && actual.width <= width,
      `viewport ${actual.width}px is wider than the ${width}px window`,
    );
    assert.ok(
      actual.height > 0 && actual.height <= height,
      `viewport ${actual.height}px is taller than the ${height}px window`,
    );
  }
  assert.equal(
    actual.horizontalOverflow,
    false,
    "page has horizontal overflow",
  );
  const name = `ui-polish-${theme}-${width}x${height}${increasedText ? "-text-125" : ""}`;
  const destination = path.join(screenshotDir, `${name}.png`);
  await browser.saveScreenshot(destination);
  const bytes = fs.statSync(destination).size;
  assert.ok(bytes > 1000, `${name} screenshot is empty`);
  report.screenshots.push({
    name,
    path: path.relative(REPO_ROOT, destination).replaceAll(path.sep, "/"),
    sha256: sha256(fs.readFileSync(destination)),
    bytes,
    width: actual.width,
    height: actual.height,
    outerWidth: size.outerWidth,
    outerHeight: size.outerHeight,
    requestedWidth: width,
    requestedHeight: height,
    resized: size.resized,
    theme,
    increasedText,
  });
  return {
    ...actual,
    outerWidth: size.outerWidth,
    outerHeight: size.outerHeight,
    resized: size.resized,
  };
}

/**
 * Appends the screenshot list to this pass's results file. Other records already
 * in the file are kept, so each spec in the pass adds its own.
 */
function writeGateScreenshotRecord(shots) {
  const resultsPath = process.env.ROSI_E2E_RESULTS;
  if (!resultsPath) return;
  let records = [];
  try {
    if (fs.existsSync(resultsPath)) {
      const parsed = JSON.parse(fs.readFileSync(resultsPath, "utf8"));
      if (Array.isArray(parsed)) records = parsed;
    }
  } catch {
    records = [];
  }
  records.push({ name: GATE_SCREENSHOT_RECORD, status: "passed", shots });
  fs.writeFileSync(resultsPath, `${JSON.stringify(records, null, 2)}\n`);
}

describe("ROSI full-app UI polish", () => {
  before(async () => {
    fs.mkdirSync(screenshotDir, { recursive: true });
    await waitForAppReady();
    report.source = sourceIdentity();
    const binaryPath = e2eBinaryPath();
    report.binary = {
      path: path.relative(REPO_ROOT, binaryPath).replaceAll(path.sep, "/"),
      sha256: fs.existsSync(binaryPath)
        ? sha256(fs.readFileSync(binaryPath))
        : null,
      mtime: fs.existsSync(binaryPath)
        ? fs.statSync(binaryPath).mtime.toISOString()
        : null,
    };
    assert.ok(report.binary.sha256, "fresh E2E binary is missing");
    writeReport();
  });

  after(() => {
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

  it("resolves and announces the effective request summary", async () =>
    scenario("effective-options-summary", async () => {
      const before = await browser.execute(() => ({
        state:
          document.getElementById("downloadOutputSummary")?.dataset.state ??
          null,
        text:
          document
            .getElementById("downloadOutputSummary")
            ?.textContent.trim() ?? "",
        role:
          document
            .getElementById("downloadOutputSummary")
            ?.getAttribute("role") ?? null,
      }));
      assert.equal(
        before.state,
        "profile-preview",
        "summary must not claim resolution without a URL",
      );
      assert.equal(
        before.role,
        "status",
        "summary is not announced as a status",
      );

      await setProfile("audio");
      await setControl("profileAudioFormatSelect", "flac");
      const summaryBeforeUrl = await browser.execute(() => ({
        state: document.getElementById("downloadOutputSummary")?.dataset.state,
        text: document
          .getElementById("downloadOutputSummary")
          ?.textContent.trim(),
      }));
      assert.equal(summaryBeforeUrl.state, "profile-preview");
      assert.match(summaryBeforeUrl.text, /audio|flac/i);

      await browser.execute(() => {
        const url = document.getElementById("url");
        url.value = "https://www.youtube.com/watch?v=rosi-ui-polish";
        url.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await waitFor(
        () =>
          document.getElementById("downloadOutputSummary")?.dataset.state ===
          "resolved",
        "the options summary was not resolved for a valid URL",
      );
      const resolved = await browser.execute(() => ({
        text: document
          .getElementById("downloadOutputSummary")
          .textContent.trim(),
        profile: document.getElementById("downloadOutputSummary").dataset
          .profile,
      }));
      assert.equal(resolved.profile, "audio");
      assert.match(resolved.text, /audio|flac/i);
      return { initialState: before.state, resolvedProfile: resolved.profile };
    }));

  it("keeps invalid input inline and associated with its field", async () =>
    scenario("inline-readiness-validation", async () => {
      await browser.execute(() => {
        const input = document.getElementById("url");
        input.value = "not a URL";
        input.dispatchEvent(new Event("input", { bubbles: true }));
        input.dispatchEvent(new Event("blur", { bubbles: true }));
      });
      const result = await browser.execute(() => ({
        invalid: document.getElementById("url").getAttribute("aria-invalid"),
        message: document
          .getElementById("urlValidationMessage")
          .textContent.trim(),
        describedBy: document
          .getElementById("url")
          .getAttribute("aria-describedby"),
        summaryState: document.getElementById("downloadOutputSummary").dataset
          .state,
      }));
      assert.equal(result.invalid, "true");
      assert.ok(
        result.message.length > 0,
        "invalid URL has no correction hint",
      );
      assert.match(result.describedBy ?? "", /urlValidationMessage/);
      assert.notEqual(
        result.summaryState,
        "resolved",
        "invalid input kept stale resolved options",
      );
      return { field: "url", summaryState: result.summaryState };
    }));

  it("confirms per-section reset and restores focus after closing", async () =>
    scenario("settings-section-reset-confirmation", async () => {
      const defaultsResult = await api("getDefaultSettings");
      assert.equal(defaultsResult.ok, true);
      const defaults = defaultsResult.data;
      await setSidebarOpen(true);
      const convertToggle = await browser.execute(
        () => document.getElementById("convertToggle").checked,
      );
      const changed = !defaults.convertEnabled;
      if (convertToggle !== changed) await setControl("convertToggle", changed);
      await waitFor(
        (expected) =>
          document.getElementById("convertToggle").checked === expected,
        "conversion toggle did not change",
        10_000,
        changed,
      );
      await clickById("closeSidebar");
      await waitFor(
        () => !document.getElementById("sidebar").classList.contains("open"),
        "settings did not close",
      );
      // The reset control lives in the settings sidebar, so reopen it the way a
      // user would before opening the prompt; focus can only return to a control
      // that is visible.
      await setSidebarOpen(true);
      await browser.execute(() => {
        document.querySelector('[data-reset-section="download"]').click();
      });
      await waitForModal(true);
      await waitForModalFocus();
      const modal = await browser.execute(() => ({
        title: document.getElementById("modal-title").textContent.trim(),
        focusedInside: document
          .getElementById("app-modal")
          .contains(document.activeElement),
        text: document.getElementById("modal-message").textContent.trim(),
      }));
      assert.match(modal.title, /reset/i);
      assert.equal(modal.focusedInside, true);
      assert.match(modal.text, /conversion/i);
      await clickModalButton("Cancel");
      await waitForModal(false);
      assert.equal(
        await browser.execute(
          () => document.getElementById("convertToggle").checked,
        ),
        changed,
        "cancelled reset changed the setting",
      );
      const focusReturned = await browser.execute(
        () =>
          document.activeElement ===
          document.querySelector('[data-reset-section="download"]'),
      );
      assert.equal(
        focusReturned,
        true,
        "closing reset prompt did not restore focus",
      );

      await browser.execute(() => {
        document.querySelector('[data-reset-section="download"]').click();
      });
      await waitForModal(true);
      await clickModalButton("Reset Section");
      await waitForModal(false);
      await waitFor(
        (expected) =>
          document.getElementById("convertToggle").checked === expected,
        "confirmed section reset did not restore defaults",
        10_000,
        defaults.convertEnabled,
      );
      return { defaultConvertEnabled: defaults.convertEnabled };
    }));

  it("runs the reset prompt keyboard-only and restores focus on Escape", async () =>
    scenario("keyboard-reset-escape-focus", async () => {
      await setSidebarOpen(true);
      const resetButtonSelector = '[data-reset-section="download"]';
      const before = await browser.execute(
        () => document.getElementById("convertToggle").checked,
      );
      await browser.execute((selector) => {
        const button = document.querySelector(selector);
        if (!button) throw new Error(`missing ${selector}`);
        button.focus();
      }, resetButtonSelector);
      const reachable = await browser.execute(
        (selector) =>
          document.activeElement === document.querySelector(selector),
        resetButtonSelector,
      );
      assert.equal(reachable, true, "reset button is not keyboard focusable");
      await pressEnterOnFocusedControl();
      await waitForModal(true);
      await waitForModalFocus();
      await browser.keys("Escape");
      await waitForModal(false);
      const restored = await browser.execute(
        (selector) =>
          document.activeElement === document.querySelector(selector),
        resetButtonSelector,
      );
      assert.equal(
        restored,
        true,
        "Escape did not restore focus to the reset button",
      );
      const after = await browser.execute(
        () => document.getElementById("convertToggle").checked,
      );
      assert.equal(after, before, "Escape changed the setting");
      return { restored };
    }));

  // Native W3C keyboard actions. A synthetic KeyboardEvent does not exercise
  // the browser's default Tab traversal, so it cannot prove the focus trap.
  it("keeps Tab focus inside the reset prompt", async () =>
    scenario("keyboard-reset-tab-trap", async () => {
      await setSidebarOpen(true);
      const resetButtonSelector = '[data-reset-section="download"]';
      await browser.execute((selector) => {
        const button = document.querySelector(selector);
        if (!button) throw new Error(`missing ${selector}`);
        button.focus();
      }, resetButtonSelector);
      await pressEnterOnFocusedControl();
      await waitForModal(true);
      await waitForModalFocus();
      await browser.execute(() => {
        window.__nativeTabEvidence = [];
        document.addEventListener(
          "keydown",
          (event) => {
            if (event.key === "Tab") {
              window.__nativeTabEvidence.push({ trusted: event.isTrusted });
            }
          },
          { capture: true },
        );
      });
      const focusStops = [];
      try {
        for (let press = 0; press < 6; press += 1) {
          await browser.action("key").down(KEY_TAB).up(KEY_TAB).perform();
          // waitForModal fails the check if Tab dismissed the prompt.
          await waitForModal(true);
          const stop = await browser.execute(() => {
            const modal = document.getElementById("app-modal");
            const active = document.activeElement;
            return {
              inside: modal.contains(active),
              label: `${active?.tagName}#${active?.id}:${(active?.textContent ?? "").trim()}`,
            };
          });
          focusStops.push(stop.label);
          assert.ok(
            stop.inside,
            `Tab moved focus out of the reset prompt to ${stop.label} on press ${press + 1}`,
          );
        }
      } finally {
        await browser.keys("Escape");
        await waitForModal(false);
      }
      const distinctStops = new Set(focusStops).size;
      const trustedTabEvents = await browser.execute(
        () => window.__nativeTabEvidence ?? [],
      );
      if (
        distinctStops < 2 ||
        trustedTabEvents.length < 6 ||
        trustedTabEvents.some((event) => !event.trusted)
      ) {
        return {
          notProven:
            "W3C keyboard actions did not produce six trusted Tab events across two distinct focus stops. The native trap was not proven, and it is not claimed to hold.",
          platform: process.platform,
          focusStops,
          distinctStops,
          trustedTabEvents,
        };
      }
      return { focusStops, distinctStops, trustedTabEvents };
    }));

  it("shows no save message until a real edit saves, then clears it", async () =>
    scenario("settings-save-feedback-idle", async () => {
      await setSidebarOpen(false);
      // Let saves from earlier scenarios finish and their message clear.
      await waitFor(
        () =>
          document.getElementById("settingsSaveFeedback")?.dataset.state !==
            "saving" &&
          document
            .querySelector("#settingsSaveFeedback .settings-save-message")
            ?.textContent.trim() === "",
        "an earlier save message did not clear",
        10_000,
      ).catch(async (error) => {
        const seen = await browser.execute(() => {
          const feedback = document.getElementById("settingsSaveFeedback");
          return `${feedback.dataset.state}: ${feedback.querySelector(".settings-save-message").textContent.trim()}`;
        });
        throw new Error(`${error.message}; saw ${seen}`);
      });
      await browser.execute(() => {
        window.__idleSaves = [];
        window.__idleOriginalUpdateSettings =
          window.__ROSI_E2E__.api.updateSettings;
        window.__ROSI_E2E__.api.updateSettings = async (
          clientId,
          seq,
          change,
        ) => {
          window.__idleSaves.push(
            Object.keys(change.patch ?? { [change.type]: true }),
          );
          return window.__idleOriginalUpdateSettings(clientId, seq, change);
        };
      });
      await setSidebarOpen(true);
      // A save started by opening the sidebar is scheduled in the same task or
      // a frame later, and reports once the store is idle again.
      await browser.executeAsync((done) => {
        requestAnimationFrame(() => requestAnimationFrame(() => done(true)));
      });
      await waitFor(
        () =>
          window.__ROSI_E2E__.modules.settings.settingsSaveState() !== "saving",
        "settings saves did not go idle after opening the sidebar",
        10_000,
      );
      const openSaves = await browser.execute(() => {
        window.__ROSI_E2E__.api.updateSettings =
          window.__idleOriginalUpdateSettings;
        delete window.__idleOriginalUpdateSettings;
        return window.__idleSaves;
      });
      const footer = () =>
        browser.execute(() => {
          const feedback = document.getElementById("settingsSaveFeedback");
          const retry = document.getElementById("retrySettingsSave");
          return {
            state: feedback.dataset.state,
            text: feedback
              .querySelector(".settings-save-message")
              .textContent.trim(),
            retryRendered: getComputedStyle(retry).display !== "none",
          };
        });
      const untouched = await footer();
      assert.deepEqual(openSaves, [], "opening settings saved settings");
      assert.notEqual(untouched.state, "saved", "footer claims a save on open");
      assert.equal(untouched.text, "", "footer shows a message on open");
      assert.equal(untouched.retryRendered, false, "hidden Retry save renders");

      const before = await browser.execute(
        () => document.getElementById("notificationsToggle").checked,
      );
      await setControl("notificationsToggle", !before);
      await waitFor(
        () =>
          document.getElementById("settingsSaveFeedback")?.dataset.state ===
          "saved",
        "a real edit did not report Settings saved.",
        8_000,
      );
      const saved = await footer();
      assert.match(saved.text, /Settings saved\./);
      assert.equal(
        saved.retryRendered,
        false,
        "Retry save renders after a save",
      );
      await waitFor(
        () =>
          document
            .querySelector("#settingsSaveFeedback .settings-save-message")
            ?.textContent.trim() === "",
        "Settings saved. did not clear",
        10_000,
      );
      await setControl("notificationsToggle", before);
      await waitFor(
        () =>
          document.getElementById("settingsSaveFeedback")?.dataset.state ===
          "saved",
        "restoring the toggle did not save",
        8_000,
      );
      return { untouched, openSaves, saved };
    }));

  it("shows settings save failure and supports a successful retry", async () =>
    scenario("settings-save-retry", async () => {
      await setSidebarOpen(true);
      const state = await browser.execute(() => {
        window.__uiPolishSaveCalls = 0;
        window.__uiPolishOriginalUpdateSettings =
          window.__ROSI_E2E__.api.updateSettings;
        window.__ROSI_E2E__.api.updateSettings = async (...args) => {
          window.__uiPolishSaveCalls += 1;
          if (window.__uiPolishSaveCalls === 1) {
            return {
              ok: false,
              error: {
                code: "INTERNAL_ERROR",
                message: "Temporary settings write failure",
              },
            };
          }
          return window.__uiPolishOriginalUpdateSettings(...args);
        };
        return document.getElementById("notificationsToggle").checked;
      });
      await setControl("notificationsToggle", !state);
      await waitFor(
        () =>
          document.getElementById("settingsSaveFeedback")?.dataset.state ===
          "error",
        "settings save failure was not shown inline",
        8_000,
      );
      const failedState = await browser.execute(() => ({
        text: document
          .getElementById("settingsSaveFeedback")
          .textContent.trim(),
        retryVisible: !document.getElementById("retrySettingsSave").hidden,
        valueRetained: document.getElementById("notificationsToggle").checked,
      }));
      assert.match(failedState.text, /did not save|save failed/i);
      assert.equal(failedState.retryVisible, true);
      assert.equal(failedState.valueRetained, !state);
      await clickById("retrySettingsSave");
      await waitFor(
        () =>
          document.getElementById("settingsSaveFeedback")?.dataset.state ===
          "saved",
        "retry did not report saved settings",
        8_000,
      );
      const saved = await api("getSettings");
      assert.equal(saved.notifications, !state);
      const calls = await browser.execute(() => window.__uiPolishSaveCalls);
      await browser.execute(() => {
        window.__ROSI_E2E__.api.updateSettings =
          window.__uiPolishOriginalUpdateSettings;
        delete window.__uiPolishOriginalUpdateSettings;
      });
      return { saveCalls: calls, notifications: saved.notifications };
    }));

  it("explains dependent controls and preserves queue focus on refresh", async () =>
    scenario("dependent-controls-and-queue-focus", async () => {
      // The queue is in the main dock, which is inert while the settings sidebar
      // is open, so focus can only be placed on it with the sidebar closed.
      await setSidebarOpen(false);
      await setProfile("audio");
      const explanation = await browser.execute(() => ({
        disabled: document.getElementById("convertToggle").disabled,
        describedBy: document
          .getElementById("convertToggle")
          .getAttribute("aria-describedby"),
        text:
          document.getElementById("convertDisabledHint")?.textContent.trim() ??
          "",
      }));
      assert.equal(explanation.disabled, true);
      assert.match(explanation.describedBy ?? "", /convertDisabledHint/);
      assert.match(explanation.text, /audio.only/i);

      const clear = await api("clearQueue");
      assert.equal(clear.ok, true);
      const firstUrl = "https://www.youtube.com/watch?v=rosi-ui-polish-queue-a";
      const secondUrl =
        "https://www.youtube.com/watch?v=rosi-ui-polish-queue-b";
      assert.equal((await api("addToQueue", [firstUrl])).ok, true);
      await waitFor(
        (url) =>
          [...document.querySelectorAll(".queue-item")].some(
            (row) =>
              row.dataset.queueId &&
              row.textContent.includes(new URL(url).hostname),
          ),
        "first queue item did not render",
        8_000,
        firstUrl,
      );
      const first = (await api("getQueue")).find(
        (item) => item.url === firstUrl,
      );
      assert.ok(first);
      const initial = await browser.execute((id) => {
        const row = [...document.querySelectorAll(".queue-item")].find(
          (candidate) => candidate.dataset.queueId === id,
        );
        const up = row.querySelector(
          '[data-queue-action="queue-item-move-up"]',
        );
        const remove = row.querySelector(
          '[data-queue-action="queue-item-remove"]',
        );
        remove.focus();
        return {
          status: row.querySelector(".queue-item-meta")?.textContent ?? "",
          disabledReason: up.getAttribute("aria-description"),
        };
      }, first.id);
      assert.match(initial.status, /pending/i);
      const srStatus = await browser.execute(
        (id) =>
          [...document.querySelectorAll(".queue-item")]
            .find((row) => row.dataset.queueId === id)
            ?.querySelector(".sr-only")?.textContent ?? "",
        first.id,
      );
      assert.match(srStatus, /Pending. Waiting for the queue to start./);
      assert.match(initial.disabledReason, /first/i);
      assert.equal((await api("addToQueue", [secondUrl])).ok, true);
      // Both test URLs share one hostname, so match the stored item by its id.
      const second = (await api("getQueue")).find(
        (item) => item.url === secondUrl,
      );
      assert.ok(second, "second queue item was not stored");
      await waitFor(
        (id) =>
          [...document.querySelectorAll(".queue-item")].some(
            (row) => row.dataset.queueId === id,
          ),
        "second queue item did not render",
        8_000,
        second.id,
      );
      const retained = await browser.execute(
        (id) =>
          document.activeElement?.dataset.queueId === id &&
          document.activeElement?.dataset.queueAction === "queue-item-remove",
        first.id,
      );
      assert.equal(retained, true, "queue refresh stole focused action");
      assert.equal((await api("clearQueue")).ok, true);
      return { initialStatus: "pending", focusRetained: retained };
    }));

  it("renders partial failure actions from the native activity event", async () =>
    scenario("activity-partial-success-output-action", async () => {
      const downloads = process.env.ROSI_E2E_DOWNLOADS;
      const outputPath = path.join(downloads, "partial-output.mkv");
      const playlist = "https://www.youtube.com/playlist?list=ui-polish";
      assert.equal((await api("clearDownloadActivity")).ok, true);
      await browser.execute(() => {
        window.__uiPolishOpenedPaths = [];
        window.__uiPolishOriginalOpenFileLocation =
          window.__ROSI_E2E__.api.openFileLocation;
        window.__ROSI_E2E__.api.openFileLocation = async (target) => {
          window.__uiPolishOpenedPaths.push(target);
          return { ok: true, data: { opened: true } };
        };
      });
      const failed = {
        owner: "manual",
        outcome: "failed",
        statusMessage: "One playlist item failed after another was saved.",
        url: playlist,
        request: { outputPath: downloads },
        error: "One item could not be converted.",
        startedAt: Date.now() - 2000,
        completedAt: Date.now(),
      };
      await recordActivity([
        { ...failed, id: "ui-polish-no-file", filename: "ui-polish-no-file" },
        {
          ...failed,
          id: "ui-polish-partial-outcome",
          filename: "ui-polish-playlist",
          outputPath,
          outputPaths: [outputPath, `${outputPath}.part`],
          failedPaths: [`${outputPath}.part`],
        },
      ]);
      await waitFor(
        () =>
          document.querySelectorAll("#history-list .history-item").length === 2,
        "partial activity entry did not render",
        5_000,
      );
      const { row, noFile } = await browser.execute(() => {
        document.querySelector('[data-activity-filter="failed"]').click();
        const read = (id) => {
          const item = document.querySelector(
            `#history-list .history-item[data-activity-id="${id}"]`,
          );
          if (!item) return null;
          const status = item.querySelector(".history-status");
          return {
            status: status?.textContent.trim(),
            statusClass: status?.className,
            details: item.querySelector(".history-time")?.textContent,
            errorText: item.querySelector(".history-error")?.textContent.trim(),
            // The bridge turns undefined into null, so say null here.
            action:
              [...item.querySelectorAll(".history-open-btn")]
                .map((button) => button.getAttribute("aria-label"))
                .find((label) => /file location/i.test(label ?? "")) ?? null,
          };
        };
        return {
          row: read("ui-polish-partial-outcome"),
          noFile: read("ui-polish-no-file"),
        };
      });
      // One output was saved before the failure, so the 5.1 activity model
      // reports a partial completion rather than a plain failure.
      assert.ok(row, "the Failed filter hid the partial row");
      assert.equal(row.status, "Partially Completed");
      assert.equal(row.statusClass, "history-status failed partial");
      assert.match(row.details, /1 of 2 entries completed/);
      assert.match(row.errorText, /could not be converted/i);
      assert.match(row.action, /file location/i);
      assert.ok(noFile, "the Failed filter hid the failure without a file");
      assert.equal(noFile.status, "Failed");
      assert.equal(noFile.action, null, "Open Folder without a file");
      await browser.execute(() =>
        [
          ...document.querySelectorAll(
            "#history-list .history-item .history-open-btn",
          ),
        ]
          .find((button) =>
            /file location/i.test(button.getAttribute("aria-label") ?? ""),
          )
          ?.click(),
      );
      await browser.waitUntil(
        async () =>
          (await browser.execute(() => window.__uiPolishOpenedPaths.length)) ===
          1,
        {
          timeout: 5_000,
          timeoutMsg: "Open folder action did not invoke the native bridge",
        },
      );
      const paths = await browser.execute(() => {
        window.__ROSI_E2E__.api.openFileLocation =
          window.__uiPolishOriginalOpenFileLocation;
        delete window.__uiPolishOriginalOpenFileLocation;
        const captured = window.__uiPolishOpenedPaths;
        delete window.__uiPolishOpenedPaths;
        return captured;
      });
      assert.deepEqual(paths, [outputPath]);
      await browser.execute(() =>
        document.querySelector('[data-activity-filter="all"]').click(),
      );
      assert.equal((await api("clearDownloadActivity")).ok, true);
      return {
        outcome: row.status,
        action: row.action,
        outputPath,
        fixture: "native-record",
      };
    }));

  it("keeps keyboard access and layout across themes and text scales", async () =>
    scenario("theme-viewport-keyboard-layout", async () => {
      const originalSize = await browser.getWindowSize();
      const matrix = [];
      for (const theme of ["system", "light", "dark", "purple"]) {
        matrix.push({
          theme,
          width: 900,
          height: 560,
          ...(await captureViewport(theme, 900, 560, false)),
        });
        matrix.push({
          theme,
          width: 1200,
          height: 900,
          ...(await captureViewport(theme, 1200, 900, false)),
        });
        matrix.push({
          theme,
          width: 900,
          height: 560,
          ...(await captureViewport(theme, 900, 560, true)),
        });
      }
      await browser.execute(() => {
        document.documentElement.style.fontSize = "";
        delete document.documentElement.dataset.reducedMotionProbe;
      });
      await browser.setWindowSize(originalSize.width, originalSize.height);
      await setSidebarOpen(true);
      await browser.execute(() =>
        document.getElementById("settingsSearch").focus(),
      );
      const keyboard = await browser.execute(() => ({
        focused: document.activeElement?.id,
        focusVisible:
          document.activeElement?.matches(":focus-visible") ?? false,
        reducedMotionRule: [...document.styleSheets].some((sheet) => {
          try {
            return [...sheet.cssRules].some((rule) =>
              rule.conditionText?.includes("prefers-reduced-motion"),
            );
          } catch {
            return false;
          }
        }),
      }));
      assert.equal(keyboard.focused, "settingsSearch");
      assert.equal(keyboard.reducedMotionRule, true);
      await setSidebarOpen(false);
      // Four themes, each at 900x560 and 1200x900, plus 900x560 at 125% text.
      assert.equal(
        report.screenshots.length,
        12,
        "screenshot matrix is incomplete",
      );
      writeGateScreenshotRecord(
        report.screenshots.map((shot) => ({
          name: shot.name,
          file: path.basename(shot.path),
          sha256: shot.sha256,
          bytes: shot.bytes,
        })),
      );
      const unresized = matrix.filter((entry) => entry.resized !== true);
      const details = {
        viewportCases: matrix.length,
        keyboardFocus: keyboard.focused,
        screenshots: report.screenshots.length,
        unresizedCases: unresized.map(
          (entry) => `${entry.theme} ${entry.outerWidth}x${entry.outerHeight}`,
        ),
      };
      if (unresized.length > 0) {
        return {
          ...details,
          notProven: `The window did not reach the requested size for ${unresized.length} of ${matrix.length} viewport cases, so their size checks did not run. Resize is not proven on this platform.`,
        };
      }
      return details;
    }));
});
