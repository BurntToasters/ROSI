import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { browser } from "@wdio/globals";
import { api, waitForAppReady } from "../../helpers/app-bridge.js";
import { processesMatching, waitForNoProcess } from "../../helpers/host.js";
import {
  activityFor,
  startQueueFromButton,
  waitFor,
} from "../../helpers/ui.js";
import { REPO_ROOT } from "../../helpers/profile.js";

// Failure modes are numbered in manual-lifecycle.failure-modes.md. Each check
// lists the rows it covers.

const MEDIA = process.env.ROSI_E2E_MEDIA_URL;

const stamp = new Date()
  .toISOString()
  .replaceAll(":", "-")
  .replaceAll(".", "-");
const artifactDir = path.join(
  REPO_ROOT,
  "e2e",
  "artifacts",
  "v5-fixes-ui-polish",
  `${stamp}-manual-lifecycle-${process.pid}`,
);
const reportPath = path.join(artifactDir, "report.json");
const report = {
  suite: "v5-fixes-ui-polish-manual-lifecycle",
  startedAt: new Date().toISOString(),
  platform: process.platform,
  arch: process.arch,
  runtime: { node: process.version },
  source: null,
  checks: [],
};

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

async function scenario(name, failureModes, body) {
  try {
    const details = await body();
    report.checks.push({
      name,
      status: "passed",
      failureModes,
      invariantPassed: true,
      ...details,
    });
    writeReport();
  } catch (error) {
    report.checks.push({
      name,
      status: "failed",
      failureModes,
      invariantPassed: false,
      reason: error instanceof Error ? error.message : String(error),
    });
    writeReport();
    throw error;
  }
}

async function resetQueue() {
  await api("cancelQueue");
  assert.equal((await api("clearQueue")).ok, true);
}

// Reads the Download button as the user sees it. Text only, so the result is ASCII.
async function readDownloadButton() {
  return browser.execute(() => {
    const button = document.getElementById("downloadBtn");
    return {
      text: button?.textContent.trim() ?? null,
      disabled: button?.disabled ?? null,
      loading: button?.classList.contains("loading") ?? false,
    };
  });
}

async function progressBarVisible() {
  return browser.execute(
    () =>
      document
        .getElementById("progress-container")
        ?.classList.contains("visible") === true,
  );
}

async function waitForButtonReady(
  message = "Download button never became ready",
) {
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

// Types the link into the URL field the way a user does, then presses the button.
async function startUiDownload(url) {
  const input = await browser.$("#url");
  await input.setValue(url);
  await waitForButtonReady();
  await (await browser.$("#downloadBtn")).click();
}

// Wraps api.submitDownload so a submission waits on a gate, either before the
// backend sees it ("request") or with its reply held ("reply"), and records each
// cancel. The original methods are kept so restoreApi() can put them back.
async function installStartGate(order = "request") {
  await browser.execute((when) => {
    const api = window.__ROSI_E2E__.api;
    if (!window.__manualLifecycle) {
      window.__manualLifecycle = {
        originalSubmit: api.submitDownload,
        originalCancel: api.cancelDownload,
      };
    }
    const state = window.__manualLifecycle;
    state.requests = [];
    state.replies = 0;
    state.cancels = [];
    let openGate = () => {};
    const promise = new Promise((resolve) => {
      openGate = resolve;
    });
    state.gate = { open: () => openGate() };
    api.submitDownload = async (submission) => {
      state.requests.push(submission.requestId);
      if (when === "request") await promise;
      const operation = state.originalSubmit.call(api, submission);
      if (when === "reply") {
        operation.catch(() => {});
        await promise;
      }
      const result = await operation;
      state.replies += 1;
      return result;
    };
    api.cancelDownload = (...args) => {
      state.cancels.push({
        session: args[0] ?? null,
        request: args[1] ?? null,
        repliesBefore: state.replies,
      });
      return state.originalCancel.apply(api, args);
    };
  }, order);
}

// Records submissions and cancels without holding anything.
async function installCancelCounter() {
  await installStartGate("none");
}

async function gateState() {
  return browser.execute(() => {
    const { requests, replies, cancels } = window.__manualLifecycle;
    return { requests, replies, cancels };
  });
}

async function openGate() {
  await browser.execute(() => window.__manualLifecycle.gate.open());
}

// Records every transition of #progress-container into the visible state. A
// re-open after a cancel shows up here even when the bar is hidden again later.
async function watchProgressReopens() {
  await browser.execute(() => {
    window.__progressWatch?.observer.disconnect();
    const container = document.getElementById("progress-container");
    const watch = { reopened: 0, observer: null };
    watch.observer = new MutationObserver((records) => {
      for (const record of records) {
        const nowVisible = record.target.classList.contains("visible");
        const wasVisible = (record.oldValue ?? "")
          .split(/\s+/)
          .includes("visible");
        if (nowVisible && !wasVisible) watch.reopened += 1;
      }
    });
    watch.observer.observe(container, {
      attributes: true,
      attributeFilter: ["class"],
      attributeOldValue: true,
    });
    window.__progressWatch = watch;
  });
}

async function progressReopens() {
  return browser.execute(() => window.__progressWatch?.reopened ?? -1);
}

async function resetProgressReopens() {
  await browser.execute(() => {
    if (window.__progressWatch) window.__progressWatch.reopened = 0;
  });
}

// Opens the gate, puts the original methods back, and drops the state. Opening
// the gate first means a failed check cannot leave the renderer waiting forever.
async function restoreApi() {
  await browser.execute(() => {
    window.__progressWatch?.observer.disconnect();
    delete window.__progressWatch;
    const state = window.__manualLifecycle;
    if (!state) return;
    state.gate?.open();
    const api = window.__ROSI_E2E__.api;
    api.submitDownload = state.originalSubmit;
    api.cancelDownload = state.originalCancel;
    delete window.__manualLifecycle;
  });
}

async function cancelCount() {
  return browser.execute(() => window.__manualLifecycle?.cancels.length ?? 0);
}

// Stops a manual download the user can still cancel, then waits until its
// process is gone and the Download button is ready again. The needle names
// this case's session; the button is only pressed while it is loading.
async function stopRunningManualDownload(needle) {
  const loading = (await readDownloadButton()).loading;
  if (loading) {
    await (await browser.$("#downloadBtn")).click().catch(() => {});
  }
  await browser.waitUntil(
    async () =>
      processesMatching(needle).length === 0 &&
      !(await readDownloadButton()).loading,
    {
      timeout: 60_000,
      interval: 250,
      timeoutMsg: `manual download ${needle} did not stop during cleanup`,
    },
  );
}

// Waits until no slow.mp4 download process runs and the button is not loading.
async function waitForIdleManualDownloads() {
  await browser.waitUntil(
    async () =>
      processesMatching("slow.mp4").length === 0 &&
      !(await readDownloadButton()).loading,
    {
      timeout: 90_000,
      interval: 250,
      timeoutMsg: "a previous manual download is still running",
    },
  );
}

async function waitForFinishedActivity(url, message, timeout = 120_000) {
  let entries = [];
  await browser.waitUntil(
    async () => {
      entries = await activityFor(url);
      return entries.length > 0;
    },
    { timeout, interval: 500, timeoutMsg: message },
  );
  return entries;
}

describe("ROSI manual download lifecycle: cancel timing and progress", () => {
  before(async () => {
    await waitForAppReady();
    report.source = sourceIdentity();
    writeReport();
  });

  beforeEach(async () => {
    await resetQueue();
    // A case starts only when no manual download is still running.
    await waitForIdleManualDownloads();
  });

  afterEach(async () => {
    // Fallback for every case: open a closed gate, restore the bridge, and
    // stop any manual download still running before the next case starts.
    await browser
      .execute(() => window.__manualLifecycle?.gate?.open())
      .catch(() => {});
    await restoreApi().catch(() => {});
    if ((await readDownloadButton()).loading) {
      await (await browser.$("#downloadBtn")).click().catch(() => {});
    }
    await waitForIdleManualDownloads();
  });

  after(async () => {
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

  it("keeps the UI idle and stops the started session when Cancel lands before the start reply", async function () {
    this.timeout(240_000);
    await scenario(
      "manual-lifecycle-cancel-before-reply",
      [1, 2, 3, 4, 5, 6, 7],
      async () => {
        const orders = {};
        for (const order of ["request", "reply"]) {
          const needle = `manual-lifecycle=cancel-before-reply-${order}`;
          const url = `${MEDIA}/slow.mp4?${needle}`;
          await installStartGate(order);

          await startUiDownload(url);
          await waitFor(
            () => window.__manualLifecycle?.requests.length === 1,
            "the download was never submitted",
            15_000,
          );
          await waitFor(
            () =>
              document
                .getElementById("downloadBtn")
                ?.classList.contains("loading") === true,
            "Download did not enter its running state",
            15_000,
          );
          if (order === "reply") {
            await browser.waitUntil(
              async () => processesMatching(needle).length > 0,
              {
                timeout: 30_000,
                interval: 250,
                timeoutMsg: "the session never started behind its held reply",
              },
            );
          }

          // Cancel while the start reply is still pending (the gate is closed).
          await (await browser.$("#downloadBtn")).click();
          await waitFor(
            () =>
              !document
                .getElementById("downloadBtn")
                ?.classList.contains("loading"),
            "Cancel before the reply left the Download button loading",
            5_000,
          );
          assert.equal(
            await progressBarVisible(),
            false,
            "Cancel before the reply left the progress bar visible",
          );
          const stopped = await gateState();
          assert.deepEqual(
            stopped.cancels,
            [
              {
                session: null,
                request: stopped.requests[0],
                repliesBefore: 0,
              },
            ],
            "Cancel did not name the submission once, at the click",
          );

          await openGate();
          await waitFor(
            () => window.__manualLifecycle.replies === 1,
            "the held reply never arrived",
            30_000,
          );
          // Hold for two seconds: the late reply and any progress must not
          // flip the button or re-open the bar.
          await browser.pause(2000);
          assert.equal(
            (await readDownloadButton()).loading,
            false,
            "the late start reply turned the Download button back to loading",
          );
          assert.equal(
            await progressBarVisible(),
            false,
            "the late start reply or its progress re-opened the progress bar",
          );
          assert.equal(
            await cancelCount(),
            1,
            "cancel was sent more than once",
          );
          await waitForNoProcess(needle, "yt-dlp survived the cancel", {
            timeout: 30_000,
            interval: 250,
          });

          // A session that was running records its cancel. One that never
          // started records nothing.
          const entries =
            order === "reply"
              ? await waitForFinishedActivity(
                  url,
                  "cancelled download never reached the activity log",
                  90_000,
                )
              : await activityFor(url);
          assert.deepEqual(
            entries.map((entry) => entry.outcome),
            order === "reply" ? ["cancelled"] : [],
          );
          orders[order] = entries.length;
          await restoreApi();
        }
        return { cancelledRecords: orders };
      },
    );
  });

  it("stops the cancelled session when Download is pressed again before its start reply", async function () {
    this.timeout(240_000);
    await scenario("manual-lifecycle-cancel-then-restart", [8], async () => {
      // Distinct URLs: the first session's process must be told apart from the
      // second download.
      const firstNeedle = "manual-lifecycle=cancel-then-restart-first";
      const secondNeedle = "manual-lifecycle=cancel-then-restart-second";
      const firstUrl = `${MEDIA}/slow.mp4?${firstNeedle}`;
      const secondUrl = `${MEDIA}/slow.mp4?${secondNeedle}`;
      try {
        await installStartGate();

        // Submission N: cancelled while the backend has not seen it.
        await startUiDownload(firstUrl);
        await waitFor(
          () => window.__manualLifecycle?.requests.length === 1,
          "the first download was never submitted",
          15_000,
        );
        await (await browser.$("#downloadBtn")).click();
        await waitFor(
          () =>
            !document
              .getElementById("downloadBtn")
              ?.classList.contains("loading"),
          "Cancel before the reply left the Download button loading",
          5_000,
        );

        // Submission N+1: a different URL, pressed while N's reply is pending.
        await waitForButtonReady("Download button not ready after Cancel");
        await (await browser.$("#url")).setValue(secondUrl);
        await waitForButtonReady(
          "Download button not ready for the second URL",
        );
        await (await browser.$("#downloadBtn")).click();
        await waitFor(
          () => window.__manualLifecycle?.requests.length === 2,
          "the second download was never submitted",
          15_000,
        );
        // Opening the gate lets N reach the backend first, then N+1.
        await openGate();
        await browser.waitUntil(
          async () => processesMatching(secondNeedle).length > 0,
          {
            timeout: 30_000,
            interval: 250,
            timeoutMsg: "the second download never started",
          },
        );
        const { requests, cancels } = await gateState();
        assert.deepEqual(
          cancels.map((cancel) => cancel.request),
          [requests[0]],
          "only the first submission may be stopped",
        );
        assert.equal(processesMatching(firstNeedle).length, 0);
        assert.equal(
          (await readDownloadButton()).loading,
          true,
          "the second download lost its Cancel button",
        );
        const firstEntries = await activityFor(firstUrl);
        assert.ok(
          firstEntries.length <= 1 &&
            firstEntries.every((entry) => entry.outcome === "cancelled"),
          `the cancelled submission recorded ${JSON.stringify(firstEntries.map((entry) => entry.outcome))}`,
        );
        return { stopsSent: cancels.length, secondOutcome: "started" };
      } finally {
        // Every case leaves a clean state: open the gate if it is still closed,
        // stop the second download if it runs, and wait until it is gone.
        await browser
          .execute(() => window.__manualLifecycle?.gate?.open())
          .catch(() => {});
        await restoreApi().catch(() => {});
        await stopRunningManualDownload(secondNeedle);
      }
    });
  });

  it("does not re-open the progress bar while a cancelled download winds down", async function () {
    this.timeout(180_000);
    await scenario(
      "manual-lifecycle-cancel-after-reply-progress",
      [10, 11],
      async () => {
        const needle = "manual-lifecycle=cancel-after-reply";
        const url = `${MEDIA}/slow.mp4?${needle}`;
        await installCancelCounter();
        await watchProgressReopens();

        await startUiDownload(url);
        await waitFor(
          () =>
            document
              .getElementById("downloadBtn")
              ?.classList.contains("loading") === true,
          "Download did not enter its running state",
          15_000,
        );
        await browser.waitUntil(
          async () => processesMatching(needle).length > 0,
          {
            timeout: 30_000,
            interval: 250,
            timeoutMsg: "yt-dlp never started for the manual download",
          },
        );
        // Progress from the live session has shown the bar, so the cancel
        // below has real events in flight to race with.
        await waitFor(
          () =>
            document
              .getElementById("progress-container")
              ?.classList.contains("visible") === true,
          "the live download never showed its progress bar",
          30_000,
        );

        await resetProgressReopens();
        await (await browser.$("#downloadBtn")).click();
        await waitFor(
          () =>
            !document
              .getElementById("downloadBtn")
              ?.classList.contains("loading"),
          "Cancel left the Download button loading",
          5_000,
        );
        assert.equal(
          await progressBarVisible(),
          false,
          "Cancel left the progress bar visible",
        );
        assert.equal(await cancelCount(), 1, "Cancel sent no single stop");

        await waitForNoProcess(needle, "yt-dlp survived the Cancel control", {
          timeout: 60_000,
          interval: 100,
        });
        // Let any progress the stopped session still emits reach the renderer.
        await browser.pause(1000);
        assert.equal(
          await progressReopens(),
          0,
          "late progress from the cancelled session re-opened the bar",
        );
        assert.equal(
          await progressBarVisible(),
          false,
          "late progress from the cancelled session left the bar visible",
        );
        const entries = await waitForFinishedActivity(
          url,
          "cancelled download never reached the activity log",
          60_000,
        );
        assert.ok(
          entries.some((entry) => entry.outcome === "cancelled"),
          `Cancel ended the run as ${entries.map((entry) => entry.outcome).join(", ")}`,
        );
        return { reopens: 0, outcome: "cancelled" };
      },
    );
  });

  it("sends one submission while one is open", async function () {
    this.timeout(180_000);
    await scenario("manual-lifecycle-submit-one-open", [19], async () => {
      const needle = "manual-lifecycle=submit-one-open";
      const url = `${MEDIA}/slow.mp4?${needle}`;
      const seed = `${MEDIA}/clip-one.mp4?manual-lifecycle=replay-seed`;
      await startUiDownload(seed);
      const [entry] = await waitForFinishedActivity(
        seed,
        "the seed download did not finish",
      );
      await installStartGate();
      await startUiDownload(url);
      await waitFor(
        () => window.__manualLifecycle?.requests.length === 1,
        "the download was never submitted",
        15_000,
      );
      await browser.execute(() =>
        window.__ROSI_E2E__.modules.dock.selectTab("activity"),
      );
      await waitFor(
        (id) =>
          Boolean(
            document.querySelector(
              `.history-item[data-activity-id="${id}"] [data-activity-action="replay"]`,
            ),
          ),
        "the seed row has no Download again action",
        15_000,
        entry.id,
      );
      await browser.execute((id) => {
        document
          .querySelector(
            `.history-item[data-activity-id="${id}"] [data-activity-action="replay"]`,
          )
          .click();
        document
          .getElementById("url")
          .dispatchEvent(
            new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
          );
      }, entry.id);
      await openGate();
      await browser.waitUntil(
        async () => processesMatching(needle).length > 0,
        {
          timeout: 30_000,
          interval: 250,
          timeoutMsg: "the one submission never started",
        },
      );
      const { requests } = await gateState();
      assert.equal(requests.length, 1, "a second submission was sent");
      await restoreApi();
      await stopRunningManualDownload(needle);
      return { submissions: requests.length };
    });
  });

  it("finishes a download whose completion arrives before the reply", async function () {
    this.timeout(180_000);
    await scenario(
      "manual-lifecycle-submit-completion-first",
      [20],
      async () => {
        const url = `${MEDIA}/clip-one.mp4?manual-lifecycle=completion-first`;
        await installStartGate("reply");
        await watchProgressReopens();
        await startUiDownload(url);
        await waitFor(
          () => {
            const button = document.getElementById("downloadBtn");
            return button?.textContent.trim() === "Open File Location";
          },
          "the completion did not finish the button before the reply",
          120_000,
        );
        assert.equal((await gateState()).replies, 0);
        assert.ok((await progressReopens()) >= 1, "the bar never showed");
        const before = await readDownloadButton();
        await openGate();
        await waitFor(
          () => window.__manualLifecycle.replies === 1,
          "the held reply never arrived",
          30_000,
        );
        const after = await readDownloadButton();
        assert.equal(after.loading, false);
        assert.ok(
          after.text === before.text || after.text === "Download",
          `the late reply changed the button to ${after.text}`,
        );
        return { result: before.text };
      },
    );
  });

  it("leaves the console and a queue's progress alone when refused", async function () {
    this.timeout(180_000);
    await scenario(
      "manual-lifecycle-submit-refused-queue-running",
      [21],
      async () => {
        const needle = "manual-lifecycle=refused-queued";
        const queued = `${MEDIA}/slow.mp4?${needle}`;
        const url = `${MEDIA}/clip-one.mp4?manual-lifecycle=refused-manual`;
        assert.equal((await api("addToQueue", [queued])).data.added, 1);
        try {
          await startQueueFromButton(queued);
          await browser.waitUntil(
            async () => processesMatching(needle).length > 0,
            {
              timeout: 30_000,
              interval: 250,
              timeoutMsg: "the queued download never started",
            },
          );
          await (await browser.$("#url")).setValue(url);
          await waitForButtonReady();
          await browser.execute(() => {
            const marker = document.createElement("div");
            marker.textContent = "lifecycle-earlier-line";
            document.getElementById("output").appendChild(marker);
            document.getElementById("downloadBtn").click();
          });
          await waitFor(
            () =>
              document
                .getElementById("downloadReadiness")
                ?.textContent.includes("A queue download is running"),
            "the refusal did not say why",
            15_000,
          );
          await waitForButtonReady("the refused button did not settle");
          assert.equal(await progressBarVisible(), true);
          assert.equal(
            await browser.execute(() =>
              document
                .getElementById("output")
                .textContent.includes("lifecycle-earlier-line"),
            ),
            true,
            "the refused submission cleared the console",
          );
          assert.equal((await activityFor(url)).length, 0);
          return { queueStillRunning: processesMatching(needle).length > 0 };
        } finally {
          await resetQueue();
          await waitForNoProcess(needle, "the queued download survived", {
            timeout: 60_000,
            interval: 250,
          });
        }
      },
    );
  });

  it("keeps this run's first console lines and drops the older ones", async function () {
    this.timeout(180_000);
    await scenario("manual-lifecycle-submit-console", [22], async () => {
      const url = `${MEDIA}/clip-one.mp4?manual-lifecycle=console`;
      await (await browser.$("#url")).setValue(url);
      await waitForButtonReady();
      await browser.execute(() => {
        const marker = document.createElement("div");
        marker.textContent = "lifecycle-older-line";
        document.getElementById("output").appendChild(marker);
        document.getElementById("downloadBtn").click();
      });
      await waitForFinishedActivity(url, "the download did not finish");
      const lines = await browser.execute(() => {
        const text = document.getElementById("output").textContent;
        return {
          started: text.includes("Starting download:"),
          older: text.includes("lifecycle-older-line"),
        };
      });
      assert.deepEqual(lines, { started: true, older: false });
      return lines;
    });
  });

  it("starts nothing when a proxy edit is refused just before Download", async function () {
    this.timeout(180_000);
    await scenario("manual-lifecycle-submit-refused-proxy", [23], async () => {
      const needle = "manual-lifecycle=refused-proxy";
      const url = `${MEDIA}/clip-one.mp4?${needle}`;
      const proxy = (await api("getSettings")).upstreamProxy ?? "";
      await (await browser.$("#url")).setValue(url);
      await waitForButtonReady();
      await watchProgressReopens();
      await browser.execute(() => {
        const input = document.getElementById("upstreamProxyInput");
        input.value = "http://user:pass@127.0.0.1:8080";
        input.dispatchEvent(new Event("change", { bubbles: true }));
        document.getElementById("downloadBtn").click();
      });
      await waitForButtonReady("the refused button did not settle");
      // The negative holds for a window: nothing may start late.
      await browser.pause(2000);
      assert.equal(processesMatching(needle).length, 0, "yt-dlp started");
      assert.equal((await activityFor(url)).length, 0, "a record was written");
      assert.equal(await progressReopens(), 0, "the progress bar opened");
      await waitFor(
        (saved) =>
          document.getElementById("upstreamProxyInput").value === saved,
        "the refused proxy stayed in the field",
        15_000,
        proxy,
      );
      return { started: false };
    });
  });

  it("keeps queue progress visible past the preceding manual completion timer", async function () {
    this.timeout(180_000);
    await scenario(
      "manual-lifecycle-queue-progress-handoff",
      [18],
      async () => {
        const url = `${MEDIA}/clip-one.mp4?manual-lifecycle=handoff`;
        const queued = `${MEDIA}/slow.mp4?manual-lifecycle=handoff`;
        assert.equal((await api("addToQueue", [queued])).data.added, 1);
        await browser.execute((manualUrl) => {
          const state = { hidden: false, started: false };
          const card = document.getElementById("progress-container");
          const observer = new MutationObserver(() => {
            if (!card.classList.contains("visible")) state.hidden = true;
          });
          const stop = window.__ROSI_E2E__.api.onDownloadComplete((result) => {
            if (result.url !== manualUrl || result.outcome !== "success")
              return;
            observer.observe(card, {
              attributes: true,
              attributeFilter: ["class"],
            });
            state.started = true;
            document.getElementById("startQueueBtn").click();
          });
          window.__queueHandoff = {
            state,
            cleanup: () => {
              observer.disconnect();
              stop();
            },
          };
        }, url);
        try {
          await startUiDownload(url);
          await waitFor(
            () => window.__queueHandoff.state.started,
            "manual completion did not start the queue",
            120_000,
          );
          // A later progress tick can reopen the bar; keep the observer running across the deadline.
          await browser.pause(2300);
          const queue = await api("getQueue");
          assert.equal(
            queue.find((item) => item.url === queued)?.status,
            "downloading",
          );
          const hidden = await browser.execute(
            () => window.__queueHandoff.state.hidden,
          );
          assert.equal(
            hidden,
            false,
            "manual completion hid the running queue's progress",
          );
          assert.equal(await progressBarVisible(), true);
          return { hiddenDuringHandoff: hidden };
        } finally {
          await browser.execute(() => {
            window.__queueHandoff.cleanup();
            delete window.__queueHandoff;
          });
          await resetQueue();
        }
      },
    );
  });

  it("clears the progress details text when a download completes", async function () {
    this.timeout(180_000);
    await scenario(
      "manual-lifecycle-complete-clears-details",
      [15],
      async () => {
        // A 256 KiB clip finishes within seconds; its completion writes "Complete!"
        // with empty details, which must replace any speed or ETA text.
        const url = `${MEDIA}/clip-one.mp4?manual-lifecycle=complete`;
        await startUiDownload(url);
        await waitFor(
          () => {
            const status = document.getElementById("progress-status");
            return (
              (status?.textContent ?? "").includes("Complete") &&
              document
                .getElementById("progress-container")
                ?.classList.contains("visible") === true
            );
          },
          "the completed download never showed its Complete status",
          120_000,
        );
        const details = await browser.execute(() =>
          (document.getElementById("progress-details")?.textContent ?? "")
            .trim()
            .replace(/[^\x20-\x7e]/g, "?"),
        );
        assert.equal(
          details,
          "",
          `Complete status kept stale progress details: ${JSON.stringify(details)}`,
        );
        const entries = await waitForFinishedActivity(
          url,
          "completed download never reached the activity log",
          60_000,
        );
        assert.ok(
          entries.some((entry) => entry.outcome === "success"),
          `completed download ended as ${entries.map((entry) => entry.outcome).join(", ")}`,
        );
        return { details: "", outcome: "success" };
      },
    );
  });
});
