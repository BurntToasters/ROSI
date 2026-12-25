// Beta.4 renderer fixes: the update banner pulse under reduced motion, and
// plain-language activity errors. Rows match beta4-renderer.failure-modes.md.
// The updater rows emit real updater-status and updater-progress events; only
// download_update is stubbed, through the E2E-only registry in src/commands.ts.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { browser } from "@wdio/globals";
import {
  api,
  clickById,
  clickModalButton,
  recordActivity,
  waitFor,
  waitForAppReady,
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
  `${stamp}-beta4-renderer-${process.pid}`,
);
const reportPath = path.join(artifactDir, "report.json");
const report = {
  suite: "v5-fixes-ui-polish-beta4-renderer",
  startedAt: new Date().toISOString(),
  platform: process.platform,
  arch: process.arch,
  checks: [],
};

const sha256 = (value) =>
  crypto.createHash("sha256").update(value).digest("hex");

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

async function emitEvent(name, payload) {
  const result = await browser.executeAsync(
    (eventName, data, done) => {
      window.__TAURI__.event.emit(eventName, data).then(
        () => done(true),
        (error) => done(String(error)),
      );
    },
    name,
    payload,
  );
  assert.equal(result, true, `${name} event was not emitted`);
}

// Replaces the reduced-motion answer only; every other query reaches the real
// matchMedia. The fake list records change listeners so a preference change can
// be delivered the way the OS delivers it, without a progress event. Restored
// by restoreMatchMedia.
async function setReducedMotion(reduced, { notify = true } = {}) {
  await browser.execute((value) => {
    window.__beta4MatchMedia ??= window.matchMedia;
    const original = window.__beta4MatchMedia;
    const state = (window.__beta4MotionState ??= {
      reduced: false,
      listeners: new Set(),
    });
    state.reduced = value;
    window.matchMedia = (query) => {
      if (query.includes("prefers-reduced-motion")) {
        return {
          get matches() {
            return state.reduced;
          },
          media: query,
          onchange: null,
          addEventListener(type, listener) {
            if (type === "change" && typeof listener === "function") {
              state.listeners.add(listener);
            }
          },
          removeEventListener(type, listener) {
            if (type === "change") state.listeners.delete(listener);
          },
          addListener(listener) {
            if (typeof listener === "function") state.listeners.add(listener);
          },
          removeListener(listener) {
            state.listeners.delete(listener);
          },
          dispatchEvent() {
            return false;
          },
        };
      }
      return original.call(window, query);
    };
  }, reduced);

  if (notify) {
    await browser.execute(() => {
      const state = window.__beta4MotionState;
      if (!state) return;
      const event = {
        matches: state.reduced,
        media: "(prefers-reduced-motion: reduce)",
      };
      for (const listener of [...state.listeners]) listener(event);
    });
  }
}

async function restoreMatchMedia() {
  await browser.execute(() => {
    if (window.__beta4MatchMedia) window.matchMedia = window.__beta4MatchMedia;
    window.__beta4MatchMedia = undefined;
    window.__beta4MotionState = undefined;
  });
}

async function motionListenerCount() {
  return browser.execute(() => window.__beta4MotionState?.listeners?.size ?? 0);
}

function bannerSnapshot() {
  const bar = document.getElementById("update-banner-bar");
  const wrapper = document.getElementById("update-banner-progress");
  const animations =
    typeof bar.getAnimations === "function" ? bar.getAnimations() : [];
  // The width transition is finite; only the pulse repeats forever. A canceled
  // animation stays idle and is not part of the element's active animations.
  const infinite = animations.filter(
    (animation) =>
      animation.playState !== "idle" &&
      animation.effect?.getTiming?.().iterations === Infinity,
  );
  return {
    width: bar.style.width,
    valuenow: wrapper.getAttribute("aria-valuenow"),
    infiniteAnimations: infinite.length,
    running: infinite.some((animation) => animation.playState === "running"),
    opacity: getComputedStyle(bar).opacity,
  };
}

async function readBanner() {
  return browser.execute(bannerSnapshot);
}

// Shows the update banner through the real available-event handler, then holds
// the download acknowledgment so the banner stays up.
async function startIndeterminateBanner() {
  bannerStopped = false;
  await emitEvent("updater-status", {
    status: "available",
    candidateId: 9404,
    version: "9.4.4",
    releaseNotes: null,
    isBeta: false,
    manualInstall: false,
    origin: "background",
  });
  await waitForModal("Update Available!");
  await browser.execute(() => {
    window.__ROSI_E2E_IPC_STUBS__ ??= {};
    window.__ROSI_E2E_IPC_STUBS__.download_update = async () => ({
      success: true,
      cancelled: false,
      error: null,
    });
  });
  await clickModalButton("Download & Install");
  await waitFor(
    () =>
      document.getElementById("update-banner")?.classList.contains("active") ===
      true,
    "the update banner did not open",
    10_000,
  );
}

let bannerStopped = false;

async function stopBanner() {
  if (bannerStopped) return;
  bannerStopped = true;
  await emitEvent("updater-status", { status: "cancelled" });
  await browser.execute(() => {
    if (window.__ROSI_E2E_IPC_STUBS__) {
      delete window.__ROSI_E2E_IPC_STUBS__.download_update;
    }
  });
}

const ERROR_ROWS = [
  {
    id: "beta4-403",
    error:
      "[generic] missing: Unable to download webpage: HTTP Error 403: Forbidden (caused by <HTTPError 403: Forbidden>) (yt-dlp exited with code 1)",
  },
  {
    id: "beta4-404",
    error:
      "[generic] missing: Unable to download webpage: HTTP Error 404: Not Found (caused by <HTTPError 404: Not Found>) (yt-dlp exited with code 1)",
  },
  {
    id: "beta4-429",
    error:
      "[generic] missing: Unable to download webpage: HTTP Error 429: Too Many Requests (caused by <HTTPError 429: Too Many Requests>) (yt-dlp exited with code 1)",
  },
  {
    id: "beta4-unsupported",
    error:
      "[generic] missing: Unsupported URL: https://example.test/not-a-video (yt-dlp exited with code 1)",
  },
  { id: "beta4-other", error: "network unreachable" },
  { id: "beta4-not-a-status", error: "Could not open video-404.mp4" },
];

const SUMMARIES = {
  "beta4-403": "The site refused access (HTTP 403).",
  "beta4-404": "The page or video was not found (HTTP 404).",
  "beta4-429":
    "The site is rate-limiting requests (HTTP 429). Try again later.",
  "beta4-unsupported": "This link is not a supported video page.",
};

describe("V5 fix: the update pulse respects reduced motion", () => {
  before(async () => {
    await waitForAppReady();
  });

  it("keeps the pulse only when motion is allowed", async () => {
    await scenario(
      "beta4-indeterminate-reduced-motion",
      [1, 2, 3, 4, 5, 6],
      async () => {
        try {
          // The host's own preference must not decide the first assertion.
          await setReducedMotion(false);
          await startIndeterminateBanner();
          const pulsing = await readBanner();
          assert.equal(
            pulsing.width,
            "100%",
            "the pulse bar is not full width",
          );
          assert.equal(
            pulsing.infiniteAnimations,
            1,
            `expected one infinite pulse, saw ${pulsing.infiniteAnimations}`,
          );
          assert.equal(pulsing.running, true, "the pulse is not running");
          assert.equal(
            pulsing.valuenow,
            null,
            "an indeterminate bar kept aria-valuenow",
          );

          // Change the preference while the bar is stalled. No progress event
          // follows, so only a change listener can stop the pulse now.
          await setReducedMotion(true);
          await waitFor(
            () => {
              const bar = document.getElementById("update-banner-bar");
              const animations =
                typeof bar.getAnimations === "function"
                  ? bar.getAnimations()
                  : [];
              return animations.every(
                (animation) =>
                  animation.playState === "idle" ||
                  animation.effect?.getTiming?.().iterations !== Infinity,
              );
            },
            "the pulse still runs under reduced motion without a progress event",
            10_000,
          );
          const still = await readBanner();
          assert.equal(still.width, "100%", "the static bar lost full width");
          assert.equal(
            still.infiniteAnimations,
            0,
            "the static bar still has an infinite animation",
          );
          assert.equal(
            still.opacity,
            "1",
            "the static bar kept a faded opacity",
          );
          assert.equal(
            still.valuenow,
            null,
            "the static indeterminate bar kept aria-valuenow",
          );

          // Moving back to motion-safe must restart the pulse immediately too,
          // still without a progress event.
          await setReducedMotion(false);
          await waitFor(
            () => {
              const bar = document.getElementById("update-banner-bar");
              const animations =
                typeof bar.getAnimations === "function"
                  ? bar.getAnimations()
                  : [];
              return animations.some(
                (animation) =>
                  animation.playState === "running" &&
                  animation.effect?.getTiming?.().iterations === Infinity,
              );
            },
            "the pulse did not resume after motion was allowed again",
            10_000,
          );
          const resumed = await readBanner();
          assert.equal(
            resumed.width,
            "100%",
            "the resumed bar lost full width",
          );
          assert.equal(
            resumed.infiniteAnimations,
            1,
            `expected one resumed pulse, saw ${resumed.infiniteAnimations}`,
          );
          assert.equal(
            resumed.running,
            true,
            "the resumed pulse is not running",
          );
          assert.equal(
            resumed.valuenow,
            null,
            "the resumed indeterminate bar kept aria-valuenow",
          );

          // Back to reduced motion, still stalled, then a determinate total.
          await setReducedMotion(true);
          await emitEvent("updater-progress", {
            percent: 40,
            bytesPerSecond: 1024,
            transferred: 400,
            total: 1000,
          });
          await waitFor(
            () =>
              document.getElementById("update-banner-bar")?.style.width ===
              "40%",
            "the determinate bar did not take its width",
            10_000,
          );
          const determinate = await readBanner();
          assert.equal(determinate.width, "40%");
          assert.equal(determinate.valuenow, "40");
          assert.equal(determinate.infiniteAnimations, 0);

          // Return to an unknown total so the listener is active again. Hiding a
          // stalled banner must remove it; a later preference change must not
          // animate the hidden bar.
          await emitEvent("updater-progress", {
            percent: 0,
            bytesPerSecond: 1024,
            transferred: 2048,
            total: 0,
          });
          await waitFor(
            () =>
              document.getElementById("update-banner-bar")?.style.width ===
              "100%",
            "the bar did not return to the indeterminate state",
            10_000,
          );
          await stopBanner();
          const listenersAfterHide = await motionListenerCount();
          assert.equal(
            listenersAfterHide,
            0,
            "the reduced-motion listener survived the banner",
          );
          await setReducedMotion(false);
          const hidden = await readBanner();
          assert.equal(
            hidden.infiniteAnimations,
            0,
            "a hidden update bar restarted its pulse",
          );
          return {
            pulsing,
            still,
            resumed,
            determinate,
            listenersAfterHide,
          };
        } finally {
          await restoreMatchMedia();
          await stopBanner();
        }
      },
    );
  });
});

describe("V5 fix: common yt-dlp errors read plainly in Activity", () => {
  before(async () => {
    await waitForAppReady();
  });

  it("summarizes common failures and keeps the raw error readable", async () => {
    await scenario(
      "beta4-activity-error-summaries",
      [7, 8, 9, 10, 11],
      async () => {
        const before = await api("getDownloadActivity");
        assert.equal(before.ok, true, JSON.stringify(before));
        const request = { outputPath: process.env.ROSI_E2E_DOWNLOADS };
        const now = Date.now();
        const entries = ERROR_ROWS.map((row, index) => ({
          id: row.id,
          owner: "manual",
          outcome: "failed",
          statusMessage: "failed",
          url: `https://example.test/${row.id}`,
          request,
          filename: `${row.id}.mp4`,
          error: row.error,
          startedAt: now - 1000,
          completedAt: now - index,
        }));
        entries.push({
          id: "beta4-success",
          owner: "manual",
          outcome: "success",
          statusMessage: "done",
          url: "https://example.test/beta4-success",
          request,
          filename: "beta4-success.mp4",
          startedAt: now - 1000,
          completedAt: now,
        });

        const selectedTab = await browser.execute(
          () =>
            document.querySelector('.dock-tab[aria-selected="true"]')?.id ??
            null,
        );

        try {
          await clickById("dockTabActivity");
          await waitFor(
            () => document.getElementById("download-history")?.hidden === false,
            "the activity panel did not open",
            5_000,
          );
          assert.equal((await api("clearDownloadActivity")).ok, true);
          await recordActivity(entries);
          await waitFor(
            () =>
              document.querySelectorAll("#history-list .history-item")
                .length === 7,
            "the activity rows did not render",
            10_000,
          );
          const view = await browser.execute(() => {
            const rows = {};
            for (const row of document.querySelectorAll(
              "#history-list .history-item",
            )) {
              const summary = row.querySelector(".history-error");
              const detail = row.querySelector(".history-error-detail");
              rows[row.dataset.activityId] = {
                summary: summary?.textContent ?? null,
                detail: detail?.textContent ?? null,
                summaryTitle: summary?.getAttribute("title") ?? null,
                detailAriaHidden: detail?.getAttribute("aria-hidden") ?? null,
                detailRendered: detail
                  ? detail.getClientRects().length > 0
                  : null,
              };
            }
            return rows;
          });

          for (const [id, expected] of Object.entries(SUMMARIES)) {
            const row = view[id];
            const raw = ERROR_ROWS.find(
              (candidate) => candidate.id === id,
            ).error;
            assert.equal(row.summary, expected, `${id} summary`);
            assert.equal(row.detail, raw, `${id} raw error line`);
            assert.equal(
              row.detailRendered,
              true,
              `${id} raw error is not rendered text`,
            );
            assert.equal(
              row.detailAriaHidden,
              null,
              `${id} raw error is hidden from assistive technology`,
            );
            assert.equal(
              row.summaryTitle,
              null,
              `${id} raw error is a hover-only title`,
            );
          }
          for (const id of ["beta4-other", "beta4-not-a-status"]) {
            const row = view[id];
            const raw = ERROR_ROWS.find(
              (candidate) => candidate.id === id,
            ).error;
            assert.equal(row.summary, raw, `${id} should keep its raw text`);
            assert.equal(row.detail, null, `${id} gained a detail line`);
          }
          assert.equal(view["beta4-success"].summary, null);
          assert.equal(view["beta4-success"].detail, null);
          return { summaries: SUMMARIES, rows: Object.keys(view).length };
        } finally {
          await api("clearDownloadActivity");
          // The last record is listed first.
          await recordActivity([...before.data.entries].reverse());
          if (selectedTab) {
            try {
              await clickById(selectedTab);
            } catch {
              /* the previous tab is best-effort */
            }
          }
        }
      },
    );
  });
});
