import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { browser } from "@wdio/globals";
import { api, waitForAppReady } from "../../helpers/app-bridge.js";
import { processesMatching } from "../../helpers/host.js";
import { activityFor, waitFor } from "../../helpers/ui.js";
import { REPO_ROOT } from "../../helpers/profile.js";

// Failure modes are numbered in primary-action.failure-modes.md. Each check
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
  `${stamp}-primary-action-${process.pid}`,
);
const reportPath = path.join(artifactDir, "report.json");
const report = {
  suite: "v5-fixes-ui-polish-primary-action",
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

// Resolves after two animation frames, so every microtask and frame callback
// queued by the last action has run.
async function nextFrames() {
  await browser.executeAsync((done) => {
    requestAnimationFrame(() => requestAnimationFrame(() => done(true)));
  });
}

// Wraps bridge methods so the page counts their calls. Each call passes
// through. restoreStubs() puts the real methods back.
async function countBridgeCalls(...names) {
  await browser.execute((methods) => {
    const bridge = window.__ROSI_E2E__.api;
    const watch = (window.__primaryWatch ??= { original: {}, count: {} });
    for (const name of methods) {
      if (!(name in watch.original)) watch.original[name] = bridge[name];
      watch.count[name] = 0;
      bridge[name] = (...args) => {
        watch.count[name] += 1;
        return watch.original[name].apply(bridge, args);
      };
    }
  }, names);
}

function watchedCallCount(name) {
  return browser.execute(
    (method) => window.__primaryWatch?.count[method] ?? 0,
    name,
  );
}

// Counts every write to the readiness hint. A queue refusal rewrites the hint
// text each time, even when the text is the same.
async function watchHintWrites() {
  await browser.execute(() => {
    window.__primaryHintObserver?.disconnect();
    window.__primaryHintWrites = 0;
    const hint = document.getElementById("downloadReadiness");
    const observer = new MutationObserver((records) => {
      window.__primaryHintWrites += records.length;
    });
    observer.observe(hint, {
      childList: true,
      characterData: true,
      subtree: true,
    });
    window.__primaryHintObserver = observer;
  });
}

async function waitForHintWrite(message) {
  await waitFor(() => window.__primaryHintWrites >= 1, message, 10_000);
}

async function waitForActivity(predicate, message, timeout = 120_000) {
  let match = null;
  await browser.waitUntil(
    async () => {
      match =
        (await api("getDownloadActivity")).data.entries.find(predicate) ?? null;
      return Boolean(match);
    },
    { timeout, interval: 500, timeoutMsg: message },
  );
  return match;
}

async function waitForQueueStatus(url, status, message, timeout = 60_000) {
  await browser.waitUntil(
    async () =>
      (await api("getQueue")).some(
        (item) => item.url === url && item.status === status,
      ),
    { timeout, interval: 250, timeoutMsg: message },
  );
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

// The readiness hint can hold non-ASCII text, which the WebDriver bridge rejects.
async function readHint() {
  return browser.execute(() => {
    const hint = document.getElementById("downloadReadiness");
    return {
      text: (hint?.textContent ?? "").trim().replace(/[^\x20-\x7e]/g, "?"),
      hidden: hint?.hidden ?? true,
      tone: hint?.dataset.tone ?? null,
    };
  });
}

// The console can hold non-ASCII text, so the check runs in the page.
function consoleContains(needle) {
  return browser.execute(
    (text) =>
      (document.getElementById("output")?.textContent ?? "").includes(text),
    needle,
  );
}

function stubCallCount() {
  return browser.execute(() => window.__primaryDownloadCalls ?? 0);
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

async function setUrl(url) {
  const input = await browser.$("#url");
  await input.setValue(url);
  await waitForButtonReady();
}

async function stubOpenFileLocation(response) {
  await browser.execute((result) => {
    window.__primaryOpened = [];
    if (!window.__primaryOriginalOpen) {
      window.__primaryOriginalOpen = window.__ROSI_E2E__.api.openFileLocation;
    }
    window.__ROSI_E2E__.api.openFileLocation = async (filePath) => {
      window.__primaryOpened.push(filePath);
      return result;
    };
  }, response);
}

// The stub refuses the request, so a click that is not gated shows up as a call
// without starting a real download.
async function stubDownloadVideo() {
  await browser.execute(() => {
    window.__primaryDownloadCalls = 0;
    window.__primaryDownloadRequests = [];
    if (!window.__primaryOriginalDownload) {
      window.__primaryOriginalDownload = window.__ROSI_E2E__.api.downloadVideo;
    }
    window.__ROSI_E2E__.api.downloadVideo = async (request) => {
      window.__primaryDownloadCalls += 1;
      window.__primaryDownloadRequests.push(
        JSON.parse(JSON.stringify(request ?? null)),
      );
      return {
        ok: false,
        error: {
          code: "INTERNAL_ERROR",
          message: "Primary action stub refused the request.",
        },
      };
    };
  });
}

function recordedDownloadRequests() {
  return browser.execute(() => window.__primaryDownloadRequests ?? []);
}

async function stubGetFormats(formats) {
  await browser.execute((entries) => {
    if (!window.__primaryOriginalGetFormats) {
      window.__primaryOriginalGetFormats = window.__ROSI_E2E__.api.getFormats;
    }
    window.__ROSI_E2E__.api.getFormats = async () => ({
      ok: true,
      data: { formats: entries },
    });
  }, formats);
}

// Changes the in-memory option flag only. The scenario restores it before the
// download persists settings, so no saved settings or later spec see it.
async function setAdvancedOptionsInMemory(value) {
  await browser.execute((next) => {
    const settings = window.__ROSI_E2E__.modules.settings.settingsStore;
    if (window.__primaryOriginalAdvancedOptions === undefined) {
      window.__primaryOriginalAdvancedOptions =
        settings.settings.advancedOptions;
    }
    settings.settings.advancedOptions = next;
    window.__ROSI_E2E__.modules.ui.toggleAdvancedUI(next);
  }, value);
}

// Puts the flag back without persisting. Called after the click captured its
// format, before the held extraction can reach persistSettings.
async function restoreAdvancedOptionsInMemory() {
  await browser.execute(() => {
    if (window.__primaryOriginalAdvancedOptions === undefined) return;
    window.__ROSI_E2E__.modules.settings.settingsStore.settings.advancedOptions =
      window.__primaryOriginalAdvancedOptions;
    window.__ROSI_E2E__.modules.ui.toggleAdvancedUI(
      window.__primaryOriginalAdvancedOptions,
    );
    delete window.__primaryOriginalAdvancedOptions;
  });
}

// Sets a range and clicks Download in the same task, so no preview reply can
// reset the scope between the two user actions.
async function setPlaylistRangeAndClick(start, end) {
  await browser.execute(
    (from, to) => {
      const scope = document.getElementById("playlistScope");
      if (!scope) throw new Error("playlist scope is missing");
      scope.classList.remove("hidden");
      const radio = document.querySelector(
        'input[name="playlist-scope"][value="range"]',
      );
      if (!radio) throw new Error("playlist range radio is missing");
      radio.checked = true;
      radio.dispatchEvent(new Event("change", { bubbles: true }));
      for (const [id, value] of [
        ["playlistRangeStart", from],
        ["playlistRangeEnd", to],
      ]) {
        const input = document.getElementById(id);
        if (!input) throw new Error(`missing ${id}`);
        input.value = String(value);
        input.dispatchEvent(new Event("input", { bubbles: true }));
        input.dispatchEvent(new Event("change", { bubbles: true }));
      }
      document.getElementById("downloadBtn")?.click();
    },
    start,
    end,
  );
}

function pendingExtractCount() {
  return browser.execute(() => window.__primaryPendingExtracts?.length ?? 0);
}

async function restoreStubs() {
  await browser.execute(() => {
    if (window.__primaryOriginalOpen) {
      window.__ROSI_E2E__.api.openFileLocation = window.__primaryOriginalOpen;
    }
    if (window.__primaryOriginalDownload) {
      window.__ROSI_E2E__.api.downloadVideo = window.__primaryOriginalDownload;
    }
    if (window.__primaryOriginalExtract) {
      window.__ROSI_E2E__.api.extractQueueUrls =
        window.__primaryOriginalExtract;
    }
    if (window.__primaryOriginalGetFormats) {
      window.__ROSI_E2E__.api.getFormats = window.__primaryOriginalGetFormats;
    }
    if (window.__primaryOriginalAdvancedOptions !== undefined) {
      window.__ROSI_E2E__.modules.settings.settingsStore.settings.advancedOptions =
        window.__primaryOriginalAdvancedOptions;
      window.__ROSI_E2E__.modules.ui.toggleAdvancedUI(
        window.__primaryOriginalAdvancedOptions,
      );
    }
    // Drop held replies unresolved: a failed test must not settle them later
    // into a field that a following test already owns.
    window.__primaryPendingExtracts?.splice(0);
    delete window.__primaryOriginalOpen;
    delete window.__primaryOriginalDownload;
    delete window.__primaryOriginalExtract;
    delete window.__primaryOriginalGetFormats;
    delete window.__primaryOriginalAdvancedOptions;
    delete window.__primaryDownloadRequests;
    delete window.__primaryPendingExtracts;
    if (window.__primaryWatch) {
      Object.assign(window.__ROSI_E2E__.api, window.__primaryWatch.original);
      delete window.__primaryWatch;
    }
    window.__primaryHintObserver?.disconnect();
    delete window.__primaryHintObserver;
    if (window.__primaryUnsubscribe) window.__primaryUnsubscribe();
    delete window.__primaryUnsubscribe;
    // Clipboard overrides are own properties; deleting them restores the prototype.
    delete navigator.clipboard.writeText;
    if (window.__primaryClipboardHadReadText) {
      navigator.clipboard.readText = window.__primaryOriginalReadText;
    } else {
      delete navigator.clipboard.readText;
    }
    delete window.__primaryOriginalReadText;
    delete window.__primaryClipboardCaptured;
    delete window.__primaryClipboardHadReadText;
    delete window.__primaryClipboardText;
    delete document.execCommand;
    document
      .querySelectorAll("body > textarea")
      .forEach((node) => node.remove());
  });
}

// Holds extract_queue_urls replies so a test can finish them out of order.
async function stubDelayedExtraction() {
  await browser.execute(() => {
    window.__primaryPendingExtracts = [];
    if (!window.__primaryOriginalExtract) {
      window.__primaryOriginalExtract =
        window.__ROSI_E2E__.api.extractQueueUrls;
    }
    window.__ROSI_E2E__.api.extractQueueUrls = () =>
      new Promise((resolve) => window.__primaryPendingExtracts.push(resolve));
  });
}

async function waitForPendingExtracts(count, message) {
  await waitFor(
    (expected) => (window.__primaryPendingExtracts?.length ?? 0) >= expected,
    message,
    10_000,
    count,
  );
}

async function resolvePendingExtract(index, result) {
  await browser.execute(
    (position, value) => {
      const pending = window.__primaryPendingExtracts;
      if (!pending?.[position]) {
        throw new Error(`no pending extraction at ${position}`);
      }
      pending[position](value);
    },
    index,
    result,
  );
}

async function stubClipboardReadText(text) {
  await browser.execute((value) => {
    const clipboard = navigator.clipboard;
    if (!clipboard) throw new Error("navigator.clipboard is not available");
    // Keep the first original; later calls only change the text to paste.
    if (!window.__primaryClipboardCaptured) {
      window.__primaryClipboardCaptured = true;
      window.__primaryClipboardHadReadText =
        Object.prototype.hasOwnProperty.call(clipboard, "readText");
      window.__primaryOriginalReadText = clipboard.readText;
    }
    window.__primaryClipboardText = value;
    clipboard.readText = () => Promise.resolve(window.__primaryClipboardText);
  }, text);
}

// Dispatches a drop with plain text. The dataTransfer object is stubbed so the
// check does not need the OS drag machinery.
async function dropText(text) {
  await browser.execute((value) => {
    const card = document.querySelector(".download-card");
    if (!card) throw new Error("download card is missing");
    const event = new Event("drop", { bubbles: true, cancelable: true });
    Object.defineProperty(event, "dataTransfer", {
      value: {
        getData: (type) => (type === "text/uri-list" ? "" : value),
      },
    });
    card.dispatchEvent(event);
  }, text);
}

// Drops a uri-list, the format file managers use. Comment lines are part of
// that format and must not become links.
async function dropUriList(text) {
  await browser.execute((value) => {
    const card = document.querySelector(".download-card");
    if (!card) throw new Error("download card is missing");
    const event = new Event("drop", { bubbles: true, cancelable: true });
    Object.defineProperty(event, "dataTransfer", {
      value: {
        getData: (type) => (type === "text/uri-list" ? value : ""),
      },
    });
    card.dispatchEvent(event);
  }, text);
}

// Dispatches a cancelable paste with a clipboard fixture at the given
// selection. Returns the default state and the field after the handler ran; a
// synthetic event has no default insertion, so a handler write is visible.
async function pasteText(text, initial, start, end) {
  return browser.execute(
    (value, preset, selectionStart, selectionEnd) => {
      const input = document.getElementById("url");
      if (!input) throw new Error("URL field is missing");
      input.value = preset;
      input.dispatchEvent(new Event("input", { bubbles: true }));
      input.focus();
      input.setSelectionRange(selectionStart, selectionEnd);
      const event = new Event("paste", { bubbles: true, cancelable: true });
      Object.defineProperty(event, "clipboardData", {
        value: {
          getData: (type) => (type === "text/plain" ? value : ""),
        },
      });
      input.dispatchEvent(event);
      return {
        prevented: event.defaultPrevented,
        value: input.value,
        selectionStart: input.selectionStart,
        selectionEnd: input.selectionEnd,
      };
    },
    text,
    initial,
    start,
    end,
  );
}

async function setUrlValueInPage(value) {
  await browser.execute((next) => {
    const input = document.getElementById("url");
    input.value = next;
    input.dispatchEvent(new Event("input", { bubbles: true }));
  }, value);
}

async function clearToasts() {
  await browser.execute(() => {
    document.querySelectorAll(".toast").forEach((node) => node.remove());
  });
}

function lastToast() {
  return browser.execute(() => {
    const text =
      [...document.querySelectorAll(".toast .toast-message")].pop()
        ?.textContent ?? "";
    return text.trim().replace(/[^\x20-\x7e]/g, "?");
  });
}

async function waitForLastToast(matches, message) {
  let text = null;
  await browser.waitUntil(
    async () => {
      text = await lastToast();
      return matches(text ?? "");
    },
    {
      timeout: 10_000,
      interval: 200,
      timeoutMsg: `${message}: last toast was ${JSON.stringify(text)}`,
    },
  );
  return text;
}

async function selectActivityRow(id, action) {
  await browser.execute(() =>
    window.__ROSI_E2E__.modules.dock.selectTab("activity"),
  );
  await waitFor(
    ([target, name]) =>
      [...document.querySelectorAll(".history-item")].some(
        (row) =>
          row.dataset.activityId === target &&
          Boolean(row.querySelector(`[data-activity-action="${name}"]`)),
      ),
    `activity row has no ${action} action`,
    15_000,
    [id, action],
  );
}

describe("ROSI primary action: Enter, queue refusal, result state, copy source", () => {
  before(async () => {
    await waitForAppReady();
    report.source = sourceIdentity();
    writeReport();
  });

  beforeEach(async () => {
    await resetQueue();
  });

  afterEach(async () => {
    await restoreStubs().catch(() => {});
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

  it("keeps a running manual download running when Enter is pressed in the URL field", async function () {
    this.timeout(240_000);
    await scenario("primary-action-enter-keeps-download", [1, 22], async () => {
      // Matched in process command lines. The per-scenario query marker keeps
      // this scenario's yt-dlp apart from any other slow.mp4 run on the machine.
      const enterMarker = "primary-action=enter";
      const url = `${MEDIA}/slow.mp4?${enterMarker}`;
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
        async () => processesMatching(enterMarker).length > 0,
        {
          timeout: 30_000,
          interval: 250,
          timeoutMsg: "yt-dlp never started for the manual download",
        },
      );

      await countBridgeCalls("cancelDownload", "downloadVideo");
      await (await browser.$("#url")).click();
      await browser.keys("Enter");
      // Enter is handled in the same task, so a wrong Cancel or a second
      // start would already have called the bridge; the frames flush the rest.
      await nextFrames();
      assert.equal(
        await watchedCallCount("cancelDownload"),
        0,
        "Enter called cancelDownload",
      );
      assert.equal(
        await watchedCallCount("downloadVideo"),
        0,
        "Enter started another download",
      );
      // Hold for the full 4 s the row claims. Each 250 ms poll must still show no
      // cancel, no second start, and the loading state, so a late effect fails here.
      const holdUntil = Date.now() + 4_000;
      do {
        await browser.pause(250);
        assert.equal(
          await watchedCallCount("cancelDownload"),
          0,
          "Enter called cancelDownload during the 4 s hold",
        );
        assert.equal(
          await watchedCallCount("downloadVideo"),
          0,
          "Enter started another download during the 4 s hold",
        );
        assert.equal(
          (await readDownloadButton()).loading,
          true,
          "Enter ended the loading state during the 4 s hold",
        );
      } while (Date.now() < holdUntil);

      const during = await readDownloadButton();
      const cancelledDuringRun = (await activityFor(url)).some(
        (entry) => entry.outcome === "cancelled",
      );
      assert.equal(
        cancelledDuringRun,
        false,
        "Enter cancelled the running download",
      );
      assert.equal(
        during.loading,
        true,
        "Enter changed the running Download control",
      );
      // The run must stay alive after Enter. Activity is written only when a run
      // ends, so the yt-dlp process and the loading state are the signals here.
      const stillRunning = processesMatching(enterMarker).length > 0;
      const stillLoading = (await readDownloadButton()).loading === true;
      const cancelledLater = (await activityFor(url)).some(
        (entry) => entry.outcome === "cancelled",
      );
      assert.equal(stillRunning, true, "Enter stopped yt-dlp");
      assert.equal(stillLoading, true, "Enter ended the loading state");
      assert.equal(
        cancelledLater,
        false,
        "Enter cancelled the running download",
      );

      // Stop the run through the Cancel control the user would click. The slow
      // fixture needs about 8.5 minutes to finish, so this check does not wait
      // for completion.
      await (await browser.$("#downloadBtn")).click();
      const stopped = await waitForActivity(
        (entry) => entry.url === url,
        "cancelled download never reached the activity log",
        60_000,
      );
      assert.equal(
        stopped.outcome,
        "cancelled",
        `Cancel control ended the run as ${stopped.outcome}`,
      );
      await browser.waitUntil(
        async () => processesMatching(enterMarker).length === 0,
        {
          timeout: 30_000,
          interval: 250,
          timeoutMsg: "yt-dlp survived the Cancel control",
        },
      );
      assert.equal(
        (await activityFor(url)).length,
        1,
        "Enter started a second download",
      );
      return {
        runningAfterEnter: stillRunning,
        outcome: stopped.outcome,
        completionProven: false,
      };
    });
  });

  it("refuses Download, Enter, and Download again during a queue run without touching the console", async function () {
    this.timeout(240_000);
    await scenario(
      "primary-action-queue-refusal",
      [3, 5, 6, 7, 8, 9, 10],
      async () => {
        const seed = `${MEDIA}/clip-one.mp4?primary-action=queue-seed`;
        const slow = `${MEDIA}/slow.mp4?primary-action=queue`;
        const single = `${MEDIA}/clip-two.mp4?primary-action=queue-single`;
        const batchA = `${MEDIA}/clip-one.mp4?primary-action=queue-batch-a`;
        const batchB = `${MEDIA}/clip-three.mp4?primary-action=queue-batch-b`;
        const sentinel = "primary-action-console-sentinel";

        // A finished download gives the activity row for the replay check.
        const seeded = await api("downloadVideo", { url: seed });
        assert.equal(seeded.ok, true, "seed download did not start");
        const seedEntry = await waitForActivity(
          (entry) => entry.url === seed && entry.outcome === "success",
          "seed download did not complete",
        );
        await selectActivityRow(seedEntry.id, "replay");

        assert.equal((await api("addToQueue", [slow])).data.added, 1);
        assert.equal((await api("startQueue")).ok, true);
        await waitForQueueStatus(
          slow,
          "downloading",
          "slow item never started",
        );
        await waitFor(
          () =>
            Boolean(document.querySelector(".queue-item.queue-downloading")),
          "queue row never showed as downloading",
          60_000,
        );
        await waitFor(
          () =>
            document
              .getElementById("progress-container")
              ?.classList.contains("visible") === true,
          "queue progress bar never showed",
          60_000,
        );

        await stubDownloadVideo();
        await setUrl(single);
        await browser.execute((text) => {
          document.getElementById("output").textContent = text;
        }, sentinel);

        // Download click during the queue run.
        await (await browser.$("#downloadBtn")).click();
        await waitFor(
          () => {
            const hint = document.getElementById("downloadReadiness");
            return (
              hint instanceof HTMLElement &&
              !hint.hidden &&
              /queue/i.test(hint.textContent)
            );
          },
          "refusal reason never reached #downloadReadiness",
          10_000,
        );
        const refused = await readHint();
        assert.equal(refused.tone, "blocked", "refusal tone is not blocked");
        assert.equal(
          await stubCallCount(),
          0,
          "Download sent a request during a queue run",
        );
        assert.equal(
          await consoleContains(sentinel),
          true,
          "Download changed the console during a queue run",
        );
        assert.equal(
          await progressBarVisible(),
          true,
          "Download reset the queue progress bar",
        );

        // Enter with the same link goes through the same gate.
        await (await browser.$("#url")).click();
        await watchHintWrites();
        await browser.keys("Enter");
        await waitForHintWrite("Enter was not refused with the queue reason");
        assert.equal(
          await stubCallCount(),
          0,
          "Enter sent a download request during a queue run",
        );

        // Download again from the activity row goes through the same gate. The hint
        // write and request counters are reset first, so the wait below sees this
        // click's refusal only.
        await browser.execute(() => {
          window.__primaryHintWrites = 0;
          window.__primaryDownloadCalls = 0;
        });
        await browser.execute((id) => {
          const row = [...document.querySelectorAll(".history-item")].find(
            (candidate) => candidate.dataset.activityId === id,
          );
          const replay = row?.querySelector('[data-activity-action="replay"]');
          if (!replay) throw new Error("seed row has no Download again action");
          replay.click();
        }, seedEntry.id);
        await waitForHintWrite("Download again was not refused");
        // A replay that is not refused would send its request within this window.
        await browser.pause(1_000);
        assert.equal(
          await stubCallCount(),
          0,
          "Download again sent a request during a queue run",
        );
        assert.equal(
          await consoleContains(sentinel),
          true,
          "Download again cleared the console during a queue run",
        );
        assert.equal(
          (await activityFor(seed)).length,
          1,
          "Download again added an activity entry during a queue run",
        );

        // The reason clears on its own, so it cannot go stale after the queue ends.
        await waitFor(
          () =>
            !(
              document.getElementById("downloadReadiness")?.textContent ?? ""
            ).includes("A queue download is running"),
          "refusal reason stayed in #downloadReadiness",
          12_000,
        );

        // Several links pasted during the run are a queue add, not a refusal.
        await setUrl(`${batchA} ${batchB}`);
        await waitFor(
          () =>
            document
              .getElementById("downloadBtn")
              ?.textContent.includes("Add 2 to Queue") === true,
          "two links did not switch the button to Add to Queue",
          10_000,
        );
        await (await browser.$("#downloadBtn")).click();
        await browser.waitUntil(
          async () => {
            const urls = (await api("getQueue")).map((item) => item.url);
            return urls.includes(batchA) && urls.includes(batchB);
          },
          {
            timeout: 20_000,
            interval: 250,
            timeoutMsg: "pasted links were not added to the running queue",
          },
        );
        assert.equal(
          await stubCallCount(),
          0,
          "a multi-link paste started a manual download",
        );

        // Once the queue stops, Download starts a download again.
        assert.equal((await api("cancelQueue")).ok, true);
        await waitForQueueStatus(
          slow,
          "cancelled",
          "cancel did not stop the running item",
          60_000,
        );
        await waitFor(
          () => !document.querySelector(".queue-item.queue-downloading"),
          "queue row still showed as downloading after cancel",
          20_000,
        );
        await setUrl(single);
        await (await browser.$("#downloadBtn")).click();
        await browser.waitUntil(async () => (await stubCallCount()) === 1, {
          timeout: 10_000,
          interval: 200,
          timeoutMsg: "Download stayed blocked after the queue stopped",
        });
        return {
          refusal: refused.text,
          queueAddedLinks: 2,
          replayRefused: true,
        };
      },
    );
  });

  it("opens the folder from the result button and keeps the result when the button loses focus", async function () {
    this.timeout(180_000);
    await scenario("primary-action-result-open", [2, 12, 14, 15], async () => {
      const url = `${MEDIA}/clip-one.mp4?primary-action=open`;
      await stubOpenFileLocation({ ok: true, data: { opened: true } });
      await startUiDownload(url);
      const entry = await waitForActivity(
        (item) => item.url === url && item.outcome === "success",
        "result download did not complete",
      );
      assert.ok(entry.outputPath, "completed download has no output path");
      await waitFor(
        () =>
          document
            .getElementById("downloadBtn")
            ?.textContent.includes("Open File Location") === true,
        "result button did not offer Open File Location",
        10_000,
      );

      // Focus the URL field and leave it: that blur runs a readiness sync.
      await (await browser.$("#url")).click();
      await browser.execute(() => document.activeElement?.blur());
      // The blur handler runs in the same task; the frames flush the rest.
      await nextFrames();
      const afterBlur = await readDownloadButton();
      assert.equal(
        afterBlur.text,
        "Open File Location",
        "blur relabeled the result button",
      );

      // Enter in the URL field in the result state must not open the folder (row 2).
      await (await browser.$("#url")).click();
      await browser.keys("Enter");
      await nextFrames();
      const openedByEnter = await browser.execute(
        () => (window.__primaryOpened ?? []).length,
      );
      assert.equal(
        openedByEnter,
        0,
        "Enter opened the file location in the result state",
      );

      await (await browser.$("#downloadBtn")).click();
      await browser.waitUntil(
        async () =>
          browser.execute(() => (window.__primaryOpened ?? []).length >= 1),
        {
          timeout: 10_000,
          interval: 200,
          timeoutMsg: "result button did not call openFileLocation",
        },
      );
      const openedMatches = await browser.execute(
        (expected) =>
          (window.__primaryOpened ?? []).length === 1 &&
          window.__primaryOpened[0] === expected,
        entry.outputPath,
      );
      assert.equal(openedMatches, true, "result button opened the wrong path");

      // Typing a new link is the one thing that ends the result state early.
      const next = `${MEDIA}/clip-three.mp4?primary-action=open-next`;
      await (await browser.$("#url")).setValue(next);
      await waitFor(
        () =>
          document.getElementById("downloadBtn")?.textContent.trim() ===
          "Download",
        "typing a new link did not return the button to Download",
        10_000,
      );
      return {
        openedPathMatches: openedMatches,
        labelAfterBlur: afterBlur.text,
      };
    });
  });

  it("reports a refused open and returns the result button to Download after it expires", async function () {
    this.timeout(180_000);
    await scenario("primary-action-result-open-failure", [11, 17], async () => {
      const url = `${MEDIA}/clip-two.mp4?primary-action=open-fail`;
      await stubOpenFileLocation({
        ok: false,
        error: { code: "NOT_AVAILABLE", message: "Primary action refusal." },
      });
      await startUiDownload(url);
      await waitForActivity(
        (item) => item.url === url && item.outcome === "success",
        "failed-open download did not complete",
      );
      await waitFor(
        () =>
          document
            .getElementById("downloadBtn")
            ?.textContent.includes("Open File Location") === true,
        "result button did not offer Open File Location",
        10_000,
      );

      await clearToasts();
      await (await browser.$("#downloadBtn")).click();
      const toast = await waitForLastToast(
        (text) => text.includes("Primary action refusal."),
        "a refused open showed no message",
      );
      const openCalls = await browser.execute(
        () => (window.__primaryOpened ?? []).length,
      );
      assert.equal(openCalls, 1, "the refused open was not attempted once");

      // After the result expires, the same button starts a download.
      await browser.waitUntil(
        async () => (await readDownloadButton()).text === "Download",
        {
          timeout: 12_000,
          interval: 250,
          timeoutMsg: "result did not expire back to Download",
        },
      );
      await stubDownloadVideo();
      await (await browser.$("#downloadBtn")).click();
      await browser.waitUntil(async () => (await stubCallCount()) === 1, {
        timeout: 10_000,
        interval: 200,
        timeoutMsg: "expired result button did not start a download",
      });
      const openAfterExpiry = await browser.execute(
        () => (window.__primaryOpened ?? []).length,
      );
      assert.equal(
        openAfterExpiry,
        1,
        "expired result button opened the folder instead of downloading",
      );
      return { refusalToast: toast };
    });
  });

  it("shows Download complete without starting a download when there is no path to open", async function () {
    this.timeout(180_000);
    await scenario("primary-action-result-no-path", [13], async () => {
      const url = `${MEDIA}/clip-three.mp4?primary-action=no-path`;
      await browser.execute(() => {
        window.__primaryCompletions = [];
        if (window.__primaryUnsubscribe) window.__primaryUnsubscribe();
        window.__primaryUnsubscribe =
          window.__ROSI_E2E__.api.onDownloadComplete((completion) => {
            window.__primaryCompletions.push(completion);
          });
      });
      await startUiDownload(url);
      await waitForActivity(
        (item) => item.url === url && item.outcome === "success",
        "no-path download did not complete",
      );
      await waitFor(
        () =>
          document
            .getElementById("downloadBtn")
            ?.textContent.includes("Open File Location") === true,
        "result button did not offer Open File Location",
        10_000,
      );

      // Re-emit the completion the renderer just handled, without an output path.
      // The renderer then shows the no-path result state. The stub goes in only
      // now, so the real download above was not refused.
      await stubDownloadVideo();
      await browser.waitUntil(
        async () =>
          browser.execute(() => window.__primaryCompletions.length >= 1),
        {
          timeout: 10_000,
          interval: 200,
          timeoutMsg: "no completion captured",
        },
      );
      await browser.execute(() => {
        const real = window.__primaryCompletions.at(-1);
        void window.__TAURI__.event.emit("download-complete", {
          ...real,
          outputPath: null,
          outputPaths: null,
        });
      });
      await waitFor(
        () =>
          document.getElementById("downloadBtn")?.textContent.trim() ===
          "Download Complete",
        "no-path completion did not show Download complete",
        10_000,
      );
      const noPath = await readDownloadButton();
      assert.equal(
        noPath.disabled,
        true,
        "Download complete is still clickable",
      );

      await browser.execute(() => {
        document.getElementById("downloadBtn")?.click();
      });
      // A disabled button dispatches no click, so nothing can start; the frames
      // flush any handler that was queued anyway.
      await nextFrames();
      assert.equal(
        await stubCallCount(),
        0,
        "Download complete started a new download",
      );

      await browser.waitUntil(
        async () => (await readDownloadButton()).text === "Download",
        {
          timeout: 8_000,
          interval: 250,
          timeoutMsg: "Download complete did not clear back to Download",
        },
      );
      return { labelBeforeClear: noPath.text, disabled: noPath.disabled };
    });
  });

  it("copies the source link with the native clipboard, the fallback, and reports a failed copy", async function () {
    this.timeout(180_000);
    await scenario(
      "primary-action-copy-source",
      [18, 19, 20, 21, 23],
      async () => {
        const url = `${MEDIA}/clip-one.mp4?primary-action=copy`;
        const started = await api("downloadVideo", { url });
        assert.equal(started.ok, true, "copy seed download did not start");
        const entry = await waitForActivity(
          (item) => item.url === url && item.outcome === "success",
          "copy seed download did not complete",
        );
        await selectActivityRow(entry.id, "copy");
        const copySelector = `.history-item[data-activity-id="${entry.id}"] [data-activity-action="copy"]`;
        const isCopyResult = (text) =>
          text === "Source link copied." ||
          text === "Could not copy the source link.";

        // Normal route. A focused page uses the real clipboard. Background runs
        // (the Windows default) never focus the page, so the real write is refused
        // there; those runs record the writeText call for this click only.
        const pageFocused = await browser.execute(() => document.hasFocus());
        const clipboardRoute = pageFocused ? "real" : "recorded-unfocused";
        let normal = null;
        let normalWrites = null;
        await clearToasts();
        try {
          if (clipboardRoute === "recorded-unfocused") {
            const installed = await browser.execute(() => {
              const clipboard = navigator.clipboard;
              if (!clipboard) return false;
              window.__primaryWrites = [];
              clipboard.writeText = (text) => {
                window.__primaryWrites.push(String(text));
                return Promise.resolve();
              };
              return true;
            });
            assert.ok(installed, "page has no navigator.clipboard to record");
          }
          await (await browser.$(copySelector)).click();
          normal = await waitForLastToast(
            isCopyResult,
            "copy showed no result",
          );
          assert.equal(
            normal,
            "Source link copied.",
            "normal copy reported a failure",
          );
          if (clipboardRoute === "recorded-unfocused") {
            normalWrites = await browser.execute(() => window.__primaryWrites);
            assert.deepEqual(
              normalWrites,
              [url],
              `Copy passed ${JSON.stringify(normalWrites)} to writeText, expected only the source URL`,
            );
          }
        } finally {
          if (clipboardRoute === "recorded-unfocused") {
            await browser.execute(() => {
              delete navigator.clipboard.writeText;
              delete window.__primaryWrites;
            });
          }
        }

        // Clipboard API refused: the textarea fallback must still copy. Background
        // runs record execCommand('copy') and report it as successful, so the
        // fallback logic is checked without the OS clipboard. Focused runs use the
        // real execCommand.
        await browser.execute((recorded) => {
          window.__primaryCopied = [];
          navigator.clipboard.writeText = () =>
            Promise.reject(
              new DOMException("Clipboard refused.", "NotAllowedError"),
            );
          document.execCommand = function (command, ...rest) {
            if (command === "copy") {
              window.__primaryCopied.push(
                document.querySelector("body > textarea")?.value ?? null,
              );
              if (recorded) return true;
            }
            return Document.prototype.execCommand.call(
              document,
              command,
              ...rest,
            );
          };
        }, clipboardRoute === "recorded-unfocused");
        await clearToasts();
        await (await browser.$(copySelector)).click();
        const fallback = await waitForLastToast(
          isCopyResult,
          "fallback copy showed no result",
        );
        assert.equal(
          fallback,
          "Source link copied.",
          "the fallback copy was reported as a failure",
        );
        const copiedUrl = await browser.execute(
          (expected) => (window.__primaryCopied ?? []).includes(expected),
          url,
        );
        assert.equal(
          copiedUrl,
          true,
          "the fallback did not copy the source URL",
        );
        const leftover = await browser.execute(
          () => document.querySelectorAll("body > textarea").length,
        );
        assert.equal(leftover, 0, "the fallback left its textarea in the page");
        const focusKept = await browser.execute((id) => {
          const active = document.activeElement;
          return (
            active?.dataset.activityAction === "copy" &&
            active.closest(".history-item")?.dataset.activityId === id
          );
        }, entry.id);
        assert.equal(
          focusKept,
          true,
          "focus did not return to the Copy source button",
        );

        // Both routes refused: the user must hear that the copy failed.
        await browser.execute(() => {
          document.execCommand = () => false;
        });
        await clearToasts();
        await (await browser.$(copySelector)).click();
        const refused = await waitForLastToast(
          isCopyResult,
          "refused copy showed no result",
        );
        assert.equal(
          refused,
          "Could not copy the source link.",
          "a refused copy was reported as success",
        );
        return {
          normal,
          fallbackCopied: copiedUrl,
          focusKept,
          clipboardRoute,
          pageFocused,
          normalWrites,
        };
      },
    );
  });

  it("keeps typed fragment batches on the queue path when extraction dedupes, refuses, or fails", async function () {
    this.timeout(180_000);
    await scenario(
      "primary-action-batch-typed-intent",
      [24, 25, 26],
      async () => {
        const normalized = `${MEDIA}/clip-one.mp4?primary-action=batch-fragment`;
        const variants = `${normalized}#t=5 ${normalized}#t=10`;

        // The backend strips the fragment from both variants and keeps one URL.
        await stubDownloadVideo();
        await setUrl(variants);
        await waitFor(
          () =>
            document.getElementById("downloadBtn")?.textContent.trim() ===
            "Add 2 to Queue",
          "fragment variants did not switch the button to Add to Queue",
          10_000,
        );
        await (await browser.$("#downloadBtn")).click();
        await browser.waitUntil(
          async () =>
            (await api("getQueue")).some((item) => item.url === normalized),
          {
            timeout: 20_000,
            interval: 250,
            timeoutMsg: "the deduped fragment variants were not queued",
          },
        );
        await waitFor(
          () => document.getElementById("url")?.value === "",
          "the queued batch stayed in the URL field",
          10_000,
        );
        assert.equal(
          await stubCallCount(),
          0,
          "the deduped fragment variants started a manual download",
        );
        assert.equal(
          (await api("getQueue")).length,
          1,
          "the deduped fragment variants queued more than one link",
        );
        assert.deepEqual(
          await activityFor(normalized),
          [],
          "the deduped fragment variants wrote an activity entry",
        );

        // A refused extraction keeps the typed batch and reports its reason.
        await api("clearQueue");
        await browser.execute(() => {
          if (!window.__primaryOriginalExtract) {
            window.__primaryOriginalExtract =
              window.__ROSI_E2E__.api.extractQueueUrls;
          }
          window.__ROSI_E2E__.api.extractQueueUrls = async () => ({
            ok: false,
            error: {
              code: "INTERNAL_ERROR",
              message: "Batch extraction was refused for the test.",
            },
          });
        });
        await clearToasts();
        await setUrl(variants);
        await waitFor(
          () =>
            document.getElementById("downloadBtn")?.textContent.trim() ===
            "Add 2 to Queue",
          "fragment variants did not return to Add to Queue",
          10_000,
        );
        await (await browser.$("#downloadBtn")).click();
        const refusedToast = await waitForLastToast(
          (text) => text === "Batch extraction was refused for the test.",
          "a refused extraction fell through without its reason",
        );
        assert.equal(
          await stubCallCount(),
          0,
          "a refused extraction started a manual download",
        );
        assert.equal(
          (await api("getQueue")).length,
          0,
          "a refused extraction queued a link",
        );
        assert.equal(
          await browser.execute(() => document.getElementById("url")?.value),
          variants,
          "a refused extraction cleared the typed links",
        );

        // Links the backend refuses stay on the queue path too.
        await browser.execute(() => {
          window.__ROSI_E2E__.api.extractQueueUrls =
            window.__primaryOriginalExtract;
        });
        const privateBase = "http://192.168.1.10/primary-action.mp4";
        const rejected = `${privateBase}#t=1 ${privateBase}#t=2`;
        await clearToasts();
        await setUrl(rejected);
        await waitFor(
          () =>
            document.getElementById("downloadBtn")?.textContent.trim() ===
            "Add 2 to Queue",
          "refused links did not switch the button to Add to Queue",
          10_000,
        );
        await (await browser.$("#downloadBtn")).click();
        const rejectedToast = await waitForLastToast(
          (text) =>
            text.includes("No valid http or https links were found.") &&
            text.includes("2 ignored as invalid."),
          "refused links fell through without the queue refusal",
        );
        assert.equal(
          await stubCallCount(),
          0,
          "refused links started a manual download",
        );
        assert.equal(
          (await api("getQueue")).length,
          0,
          "refused links reached the queue",
        );
        await setUrlValueInPage("");
        return { dedupedQueued: 1, refusedToast, rejectedToast };
      },
    );
  });

  it("keeps later URL edits, clears, pastes, and drops when an earlier paste or drop finishes", async function () {
    this.timeout(180_000);
    await scenario(
      "primary-action-url-input-races",
      [27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 37, 38, 39, 40, 41, 42, 43, 44],
      async () => {
        const first = `${MEDIA}/clip-one.mp4?primary-action=race-first`;
        const second = `${MEDIA}/clip-two.mp4?primary-action=race-second`;
        const typed = `${MEDIA}/clip-three.mp4?primary-action=race-typed`;
        const resultFor = (url) => ({
          ok: true,
          data: { urls: [url], rejected: [], rejectedCount: 0 },
        });
        const inputValue = () =>
          browser.execute(() => document.getElementById("url").value);

        await setUrlValueInPage("");
        await stubDelayedExtraction();
        await stubClipboardReadText(first);

        // A paste resolving after typing must not replace the typed link.
        await (await browser.$("#pasteUrl")).click();
        await waitForPendingExtracts(1, "the paste never reached extraction");
        await setUrl(typed);
        await resolvePendingExtract(0, resultFor(first));
        await nextFrames();
        assert.equal(
          await inputValue(),
          typed,
          "a late paste replaced later typing",
        );

        // A paste resolving after Clear must leave the field empty.
        await setUrlValueInPage("");
        await stubClipboardReadText(first);
        await (await browser.$("#pasteUrl")).click();
        await waitForPendingExtracts(
          2,
          "the second paste never reached extraction",
        );
        // Type first so Clear is a real user action while the paste is held.
        await setUrl(typed);
        await (await browser.$("#clearUrl")).click();
        await resolvePendingExtract(1, resultFor(first));
        await nextFrames();
        assert.equal(
          await inputValue(),
          "",
          "a late paste refilled a cleared field",
        );

        // The later paste wins even when the earlier reply arrives last.
        await stubClipboardReadText(first);
        await (await browser.$("#pasteUrl")).click();
        await waitForPendingExtracts(
          3,
          "the earlier paste never reached extraction",
        );
        await stubClipboardReadText(second);
        await (await browser.$("#pasteUrl")).click();
        await waitForPendingExtracts(
          4,
          "the later paste never reached extraction",
        );
        await resolvePendingExtract(3, resultFor(second));
        await nextFrames();
        await resolvePendingExtract(2, resultFor(first));
        await nextFrames();
        assert.equal(
          await inputValue(),
          second,
          "an earlier paste replaced the later paste",
        );

        // A drop resolving after typing must not replace the typed link.
        await setUrlValueInPage("");
        await dropText(first);
        await waitForPendingExtracts(5, "the drop never reached extraction");
        await setUrl(typed);
        await resolvePendingExtract(4, resultFor(first));
        await nextFrames();
        assert.equal(
          await inputValue(),
          typed,
          "a late drop replaced later typing",
        );

        // A drop resolving after Clear must leave the field empty.
        await setUrlValueInPage("");
        await dropText(first);
        await waitForPendingExtracts(
          6,
          "the clear drop never reached extraction",
        );
        // Type first so Clear is a real user action while the drop is held.
        await setUrl(typed);
        await (await browser.$("#clearUrl")).click();
        await resolvePendingExtract(5, resultFor(first));
        await nextFrames();
        assert.equal(
          await inputValue(),
          "",
          "a late drop refilled a cleared field",
        );

        // The later drop wins even when the earlier reply arrives last.
        await dropText(first);
        await waitForPendingExtracts(
          7,
          "the earlier drop never reached extraction",
        );
        await dropText(second);
        await waitForPendingExtracts(
          8,
          "the later drop never reached extraction",
        );
        await resolvePendingExtract(7, resultFor(second));
        await nextFrames();
        await resolvePendingExtract(6, resultFor(first));
        await nextFrames();
        assert.equal(
          await inputValue(),
          second,
          "an earlier drop replaced the later drop",
        );

        // H7: pasted fragment variants normalize to one link but the field
        // keeps both tokens, so the primary action stays a queue add.
        const normalized = `${MEDIA}/clip-one.mp4?primary-action=race-duplicate`;
        const duplicateBlock = `${normalized}#one ${normalized}#two`;
        await api("clearQueue");
        await setUrlValueInPage("");
        await stubClipboardReadText(duplicateBlock);
        const pasteStart = await pendingExtractCount();
        await (await browser.$("#pasteUrl")).click();
        await waitForPendingExtracts(
          pasteStart + 1,
          "the duplicate paste never reached extraction",
        );
        await resolvePendingExtract(pasteStart, resultFor(normalized));
        await nextFrames();
        const pastedField = await inputValue();
        assert.equal(
          pastedField,
          duplicateBlock,
          "the duplicate paste lost its batch tokens",
        );
        await waitFor(
          () =>
            document.getElementById("downloadBtn")?.textContent.trim() ===
            "Add 2 to Queue",
          "the duplicate paste did not keep the batch action",
          10_000,
        );
        await stubDownloadVideo();
        const pasteSubmit = await pendingExtractCount();
        await (await browser.$("#downloadBtn")).click();
        await waitForPendingExtracts(
          pasteSubmit + 1,
          "the duplicate paste submit never reached extraction",
        );
        await resolvePendingExtract(pasteSubmit, resultFor(normalized));
        await browser.waitUntil(
          async () =>
            (await api("getQueue")).some((item) => item.url === normalized),
          {
            timeout: 20_000,
            interval: 250,
            timeoutMsg: "the duplicate paste was not queued",
          },
        );
        await waitFor(
          () => document.getElementById("url")?.value === "",
          "the queued duplicate paste stayed in the URL field",
          10_000,
        );
        assert.equal(
          await stubCallCount(),
          0,
          "the duplicate paste started a manual download",
        );
        assert.equal(
          (await api("getQueue")).length,
          1,
          "the duplicate paste queued more than one link",
        );

        // H7: a uri-list drop keeps the same intent, ignores its comment line,
        // and queues one normalized link.
        await api("clearQueue");
        await setUrlValueInPage("");
        const dropStart = await pendingExtractCount();
        await dropUriList(
          `# dropped links\r\n${normalized}#one\r\n${normalized}#two`,
        );
        await waitForPendingExtracts(
          dropStart + 1,
          "the duplicate drop never reached extraction",
        );
        await resolvePendingExtract(dropStart, resultFor(normalized));
        await nextFrames();
        const droppedField = await inputValue();
        assert.equal(
          droppedField,
          duplicateBlock,
          "the duplicate drop lost its batch tokens",
        );
        await waitFor(
          () =>
            document.getElementById("downloadBtn")?.textContent.trim() ===
            "Add 2 to Queue",
          "the duplicate drop did not keep the batch action",
          10_000,
        );
        await stubDownloadVideo();
        const dropSubmit = await pendingExtractCount();
        await (await browser.$("#downloadBtn")).click();
        await waitForPendingExtracts(
          dropSubmit + 1,
          "the duplicate drop submit never reached extraction",
        );
        await resolvePendingExtract(dropSubmit, resultFor(normalized));
        await browser.waitUntil(
          async () =>
            (await api("getQueue")).some((item) => item.url === normalized),
          {
            timeout: 20_000,
            interval: 250,
            timeoutMsg: "the duplicate drop was not queued",
          },
        );
        await waitFor(
          () => document.getElementById("url")?.value === "",
          "the queued duplicate drop stayed in the URL field",
          10_000,
        );
        assert.equal(
          await stubCallCount(),
          0,
          "the duplicate drop started a manual download",
        );
        assert.equal(
          (await api("getQueue")).length,
          1,
          "the duplicate drop queued more than one link",
        );

        // H7: a rejected token stays in the field so the backend's ignored
        // count is reported again on submit.
        const privateLink = "http://192.168.1.10/primary-action-race.mp4";
        const rejectedBlock = `${normalized}#one ${privateLink} ${normalized}#two`;
        const rejectedResult = {
          ok: true,
          data: {
            urls: [normalized],
            rejected: [privateLink],
            rejectedCount: 1,
          },
        };
        await api("clearQueue");
        await setUrlValueInPage("");
        const rejectedStart = await pendingExtractCount();
        await dropText(rejectedBlock);
        await waitForPendingExtracts(
          rejectedStart + 1,
          "the rejected drop never reached extraction",
        );
        await resolvePendingExtract(rejectedStart, rejectedResult);
        await nextFrames();
        assert.equal(
          await inputValue(),
          rejectedBlock,
          "the rejected token was dropped from the batch",
        );
        await waitFor(
          () =>
            document.getElementById("downloadBtn")?.textContent.trim() ===
            "Add 3 to Queue",
          "the rejected drop did not keep its batch count",
          10_000,
        );
        await stubDownloadVideo();
        const rejectedSubmit = await pendingExtractCount();
        await (await browser.$("#downloadBtn")).click();
        await waitForPendingExtracts(
          rejectedSubmit + 1,
          "the rejected drop submit never reached extraction",
        );
        await resolvePendingExtract(rejectedSubmit, rejectedResult);
        await browser.waitUntil(
          async () =>
            browser.execute(() =>
              /1 ignored as invalid\./.test(
                document.getElementById("queueStatusMessage")?.textContent ??
                  "",
              ),
            ),
          {
            timeout: 10_000,
            interval: 150,
            timeoutMsg: "the submit lost the ignored count",
          },
        );
        const rejectedStatus = await browser.execute(
          () =>
            document.getElementById("queueStatusMessage")?.textContent ?? "",
        );
        assert.equal(
          await stubCallCount(),
          0,
          "the rejected drop started a manual download",
        );
        assert.equal(
          (await api("getQueue")).length,
          1,
          "the rejected drop queued more than the safe link",
        );

        // H7: a drop with no valid links must not replace the field. It keeps
        // the existing URL and reports the drop warning instead.
        const secondPrivate = "http://192.168.1.11/primary-action-race.mp4";
        await api("clearQueue");
        await setUrl(typed);
        await clearToasts();
        const emptyDropStart = await pendingExtractCount();
        await dropText(`${privateLink} ${secondPrivate}`);
        await waitForPendingExtracts(
          emptyDropStart + 1,
          "the all-rejected drop never reached extraction",
        );
        await resolvePendingExtract(emptyDropStart, {
          ok: true,
          data: {
            urls: [],
            rejected: [privateLink, secondPrivate],
            rejectedCount: 2,
          },
        });
        await nextFrames();
        assert.equal(
          await inputValue(),
          typed,
          "an all-rejected drop replaced the URL field",
        );
        await waitForLastToast(
          (text) =>
            text ===
            "Dropped content did not contain a valid http or https link.",
          "an all-rejected drop did not show the drop warning",
        );
        assert.equal(
          (await api("getQueue")).length,
          0,
          "an all-rejected drop queued a link",
        );

        // H7: comments stay out and a single link is normalized.
        await api("clearQueue");
        await setUrlValueInPage("");
        await stubClipboardReadText(`# note\n${normalized}#frag`);
        const singleStart = await pendingExtractCount();
        await (await browser.$("#pasteUrl")).click();
        await waitForPendingExtracts(
          singleStart + 1,
          "the commented paste never reached extraction",
        );
        await resolvePendingExtract(singleStart, resultFor(normalized));
        await nextFrames();
        assert.equal(
          await inputValue(),
          normalized,
          "a commented single paste was not normalized",
        );
        assert.equal(
          (await readDownloadButton()).text,
          "Download",
          "a commented single paste stayed a batch",
        );

        // H7 follow-up: #url is a single-line input, so a native multiline
        // paste joins the lines into one broken token. The paste handler takes
        // over only that shape and replaces the current selection.
        const nativeBatch = `${normalized}#one\n# note\n${normalized}#two`;
        const preset = "prefix ";
        const pastedBatch = await pasteText(
          nativeBatch,
          preset,
          preset.length,
          preset.length,
        );
        assert.equal(
          pastedBatch.prevented,
          true,
          "a multiline batch paste was not cancelled",
        );
        assert.equal(
          pastedBatch.value,
          `${preset}${normalized}#one ${normalized}#two`,
          "a multiline paste lost its batch tokens or comment filtering",
        );
        assert.equal(
          pastedBatch.selectionStart,
          pastedBatch.value.length,
          "the multiline paste left the caret before the batch",
        );
        assert.equal(
          pastedBatch.selectionEnd,
          pastedBatch.value.length,
          "the multiline paste left a selection in the field",
        );
        await waitFor(
          () =>
            document.getElementById("downloadBtn")?.textContent.trim() ===
            "Add 2 to Queue",
          "a multiline paste did not keep the batch action",
          10_000,
        );

        // A single normal paste stays native: no cancel and no handler write.
        const singlePaste = await pasteText(
          typed,
          typed,
          typed.length,
          typed.length,
        );
        assert.equal(
          singlePaste.prevented,
          false,
          "a single URL paste was taken over by the batch handler",
        );
        assert.equal(
          singlePaste.value,
          typed,
          "a single URL paste wrote the field",
        );

        // A native paste claims the field like a typed edit, so a held paste
        // reply that resolves later must not replace the new batch.
        await setUrlValueInPage("");
        await stubClipboardReadText(first);
        const nativeStart = await pendingExtractCount();
        await (await browser.$("#pasteUrl")).click();
        await waitForPendingExtracts(
          nativeStart + 1,
          "the held paste never reached extraction",
        );
        const heldBatch = await pasteText(nativeBatch, "", 0, 0);
        assert.equal(
          heldBatch.prevented,
          true,
          "the held native paste was not cancelled",
        );
        await resolvePendingExtract(nativeStart, resultFor(first));
        await nextFrames();
        assert.equal(
          await inputValue(),
          `${normalized}#one ${normalized}#two`,
          "a held paste reply replaced the native paste batch",
        );
        await waitFor(
          () =>
            document.getElementById("downloadBtn")?.textContent.trim() ===
            "Add 2 to Queue",
          "the native paste batch did not survive the held reply",
          10_000,
        );

        // H8: A's playlist range and format are captured before extraction,
        // so typing B during the held reply cannot change A's request.
        await api("clearQueue");
        await setUrlValueInPage("");
        await setAdvancedOptionsInMemory(true);
        await stubGetFormats([
          {
            formatId: "race-video",
            streamKind: "video",
            displayLabel: "ID: race-video",
          },
        ]);
        const playlistUrl = `${MEDIA}/clip-one.mp4?primary-action=race-playlist`;
        await setUrl(playlistUrl);
        await (await browser.$("#fetchFormatsBtn")).click();
        await waitFor(
          () =>
            !document
              .getElementById("fetchFormatsBtn")
              ?.classList.contains("loading") &&
            [...document.querySelectorAll("#videoFormat option")].some(
              (option) => option.value === "race-video",
            ),
          "the stubbed format lookup did not finish",
          15_000,
        );
        await browser.execute(() => {
          const select = document.getElementById("videoFormat");
          select.value = "race-video";
          select.dispatchEvent(new Event("change", { bubbles: true }));
        });
        await stubDownloadVideo();
        const manualStart = await pendingExtractCount();
        await setPlaylistRangeAndClick(2, 4);
        // The click captured its format synchronously; restore the flag now so
        // the later persistSettings writes the original value, not the probe.
        await restoreAdvancedOptionsInMemory();
        await waitForPendingExtracts(
          manualStart + 1,
          "the playlist click never reached extraction",
        );
        await setUrlValueInPage(typed);
        await resolvePendingExtract(manualStart, resultFor(playlistUrl));
        await browser.waitUntil(
          async () => (await recordedDownloadRequests()).length === 1,
          {
            timeout: 15_000,
            interval: 100,
            timeoutMsg: "the delayed extraction did not start A",
          },
        );
        const [manualRequest] = await recordedDownloadRequests();
        assert.equal(
          manualRequest.url,
          playlistUrl,
          "the delayed click sent the newer URL",
        );
        assert.deepEqual(
          manualRequest.playlist,
          { mode: "range", start: 2, end: 4 },
          "the delayed click lost A's playlist range",
        );
        assert.equal(
          manualRequest.videoFormat,
          "race-video",
          "the delayed click lost A's format selection",
        );
        assert.equal(
          await inputValue(),
          typed,
          "the delayed click replaced the newer edit",
        );
        const delayedEditKept = (await inputValue()) === typed;
        await waitForLastToast(
          (text) => text.includes("Primary action stub refused the request."),
          "the delayed click never settled",
        );

        // H8: extraction can reveal a batch after the click. That path must not
        // validate or toast for an unrelated range, and its late completion
        // must not clear the newer edit.
        await api("clearQueue");
        await setUrlValueInPage("");
        const batchOne = `${MEDIA}/clip-one.mp4?primary-action=race-batch-a`;
        const batchTwo = `${MEDIA}/clip-three.mp4?primary-action=race-batch-b`;
        const batchSource = `${MEDIA}/clip-one.mp4?primary-action=race-batch-source`;
        await setUrl(batchSource);
        await clearToasts();
        await stubDownloadVideo();
        const batchStart = await pendingExtractCount();
        await setPlaylistRangeAndClick(5, 2);
        await waitForPendingExtracts(
          batchStart + 1,
          "the batch click never reached extraction",
        );
        await setUrlValueInPage(typed);
        await resolvePendingExtract(batchStart, {
          ok: true,
          data: { urls: [batchOne, batchTwo], rejected: [], rejectedCount: 0 },
        });
        await browser.waitUntil(
          async () => {
            const urls = (await api("getQueue")).map((item) => item.url);
            return urls.includes(batchOne) && urls.includes(batchTwo);
          },
          {
            timeout: 20_000,
            interval: 250,
            timeoutMsg: "the batch with an unrelated range was not queued",
          },
        );
        // Flush the submit's post-add sync and any late toast.
        await browser.pause(500);
        assert.equal(
          await inputValue(),
          typed,
          "the late batch add cleared the newer edit",
        );
        assert.equal(
          await stubCallCount(),
          0,
          "the revealed batch started a manual download",
        );
        const batchPlaylistToast = await browser.execute(() =>
          [...document.querySelectorAll(".toast-message")].some((node) =>
            /playlist range/i.test(node.textContent ?? ""),
          ),
        );
        assert.equal(
          batchPlaylistToast,
          false,
          "a batch add validated an unrelated playlist range",
        );

        await api("clearQueue");
        await setUrlValueInPage("");
        return {
          races: 6,
          duplicatePaste: pastedField,
          duplicateDrop: droppedField,
          ignoredCount: rejectedStatus,
          nativePaste: {
            prevented: pastedBatch.prevented,
            singleFellThrough: singlePaste.prevented === false,
            batch: pastedBatch.value,
          },
          delayedExtraction: {
            url: manualRequest.url,
            playlist: manualRequest.playlist,
            videoFormat: manualRequest.videoFormat,
            newerEditKept: delayedEditKept,
          },
          batchPlaylistToast,
        };
      },
    );
  });
});
