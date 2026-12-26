import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { browser } from "@wdio/globals";
import { processesMatching, waitForNoProcess } from "../../helpers/host.js";
import {
  activityFor,
  api,
  releaseHeldStubs,
  restoreBridge,
  stubBridge,
  waitForAppReady,
  waitForQueueRunnerExit,
} from "../../helpers/ui.js";

const env = process.env;
const MEDIA = env.ROSI_E2E_MEDIA_URL;
const DOWNLOADS = env.ROSI_E2E_DOWNLOADS;
const DATA_DIR = env.ROSI_E2E_DATA_DIR;
const TERMINAL = ["completed", "failed", "cancelled"];

async function waitForItemStatus(url, status, timeoutMsg, timeout = 60_000) {
  await browser.waitUntil(
    async () =>
      (await api("getQueue")).some(
        (item) => item.url === url && item.status === status,
      ),
    { timeout, interval: 250, timeoutMsg },
  );
}

async function waitForAllTerminal(timeoutMsg) {
  await browser.waitUntil(
    async () =>
      (await api("getQueue")).every((item) => TERMINAL.includes(item.status)),
    { timeout: 180_000, interval: 500, timeoutMsg },
  );
}

/** Wait until a process whose command line mentions `needle` is running. */
async function waitForProcess(needle, message, timeout = 30_000) {
  await browser.waitUntil(() => processesMatching(needle).length > 0, {
    timeout,
    interval: 250,
    timeoutMsg: message,
  });
}

/**
 * Wait until the activity log holds at least `count` entries for the URL, then
 * until the queue runner has exited, so a late duplicate record from the
 * runner's own result would already be in the log. Callers have no pending
 * items left.
 */
async function waitForActivityCount(url, count, message, timeout = 15_000) {
  await browser.waitUntil(
    async () => (await activityFor(url)).length >= count,
    {
      timeout,
      interval: 250,
      timeoutMsg: message,
    },
  );
  await waitForQueueRunnerExit(`${message} (runner exit)`);
}

describe("queue and session coordinator behaviour", () => {
  before(async () => {
    await waitForAppReady();
  });

  beforeEach(async () => {
    await api("cancelQueue");
    await api("clearQueue");
  });

  it("runs queued items one at a time with exactly one outcome each", async () => {
    const urls = [
      `${MEDIA}/clip-two.mp4?coord=seq`,
      `${MEDIA}/clip-three.mp4?coord=seq`,
      `${MEDIA}/clip-one.mp4?coord=seq`,
    ];
    const added = await api("addToQueue", urls);
    assert.equal(added.data.added, 3);
    assert.equal((await api("startQueue")).ok, true);
    await waitForAllTerminal("sequential queue did not finish");

    const queue = await api("getQueue");
    for (const item of queue) {
      assert.equal(item.status, "completed", item.error ?? item.url);
    }
    const completedAt = [];
    for (const url of urls) {
      const entries = await activityFor(url);
      assert.equal(
        entries.length,
        1,
        `${url} recorded ${entries.length} times`,
      );
      assert.equal(entries[0].outcome, "success");
      completedAt.push(entries[0].completedAt);
    }
    assert.deepEqual(
      completedAt,
      [...completedAt].sort((a, b) => a - b),
      "items did not finish in queue order",
    );
  });

  it("skips a duplicate of a URL that is already downloading", async () => {
    const slow = `${MEDIA}/slow.mp4?coord=dup`;
    assert.equal((await api("addToQueue", [slow])).data.added, 1);
    assert.equal((await api("startQueue")).ok, true);
    await waitForItemStatus(slow, "downloading", "item never started");
    const again = await api("addToQueue", [slow]);
    assert.equal(again.data.added, 0);
    assert.equal(again.data.skipped, 1);
    await api("cancelQueue");
    await waitForNoProcess("coord=dup", "duplicate test process survived");
  });

  it("refuses manual downloads and queue starts while the other owner runs", async () => {
    const slow = `${MEDIA}/slow.mp4?coord=admit`;
    const next = `${MEDIA}/clip-three.mp4?coord=admit`;
    assert.equal((await api("addToQueue", [slow, next])).data.added, 2);
    assert.equal((await api("startQueue")).ok, true);
    await waitForItemStatus(slow, "downloading", "queue item never started");

    const manual = await api("downloadVideo", {
      url: `${MEDIA}/clip-one.mp4?coord=manual`,
      outputPath: DOWNLOADS,
    });
    assert.equal(manual.ok, false, "manual download ran during a queue run");
    assert.match(
      manual.error.message,
      /queue download is already in progress/i,
    );

    const restart = await api("startQueue");
    assert.equal(restart.ok, false, "second queue start was accepted");
    assert.match(restart.error.message, /already running/i);

    await api("cancelQueue");
    await waitForAllTerminal("admission queue did not settle");
    await waitForNoProcess("coord=admit", "admission test process survived");
  });

  it("cancels a running item, retries it, and records one outcome per attempt", async () => {
    const slow = `${MEDIA}/slow.mp4?coord=retry`;
    assert.equal((await api("addToQueue", [slow])).data.added, 1);
    assert.equal((await api("startQueue")).ok, true);
    await waitForItemStatus(slow, "downloading", "queue item never started");
    await waitForProcess("coord=retry", "yt-dlp never started for the item");
    assert.equal((await api("cancelQueue")).ok, true);
    await waitForItemStatus(slow, "cancelled", "cancel did not land");
    await waitForNoProcess("coord=retry", "cancelled yt-dlp survived");
    await waitForActivityCount(slow, 1, "cancelled item was never recorded");
    let entries = await activityFor(slow);
    assert.equal(entries.length, 1, "cancelled item recorded more than once");
    assert.equal(entries[0].outcome, "cancelled");

    const item = (await api("getQueue")).find((entry) => entry.url === slow);
    assert.equal((await api("retryQueueItem", item.id)).ok, true);
    assert.equal((await api("startQueue")).ok, true);
    await waitForItemStatus(slow, "downloading", "retried item never started");
    await waitForProcess("coord=retry", "yt-dlp never started for the retry");
    assert.equal((await api("cancelQueue")).ok, true);
    await waitForItemStatus(
      slow,
      "cancelled",
      "retried attempt did not cancel",
    );
    await waitForNoProcess("coord=retry", "retried yt-dlp survived");
    await waitForActivityCount(slow, 2, "retried attempt was never recorded");
    entries = await activityFor(slow);
    assert.equal(entries.length, 2, JSON.stringify(entries));
    assert.deepEqual(
      entries.map((entry) => entry.outcome),
      ["cancelled", "cancelled"],
      "each attempt must record exactly one outcome",
    );
    assert.equal(
      (await api("getQueue")).find((entry) => entry.url === slow).status,
      "cancelled",
    );
  });

  it("refuses a retry that would duplicate a queued URL", async () => {
    const url = `${MEDIA}/slow.mp4?coord=retry-dup`;
    const first = path.join(DOWNLOADS, "dup-first");
    const second = path.join(DOWNLOADS, "dup-second");
    fs.mkdirSync(first, { recursive: true });
    fs.mkdirSync(second, { recursive: true });
    assert.equal(
      (await api("addToQueue", [url], { outputPath: first })).data.added,
      1,
    );
    assert.equal((await api("startQueue")).ok, true);
    await waitForItemStatus(
      url,
      "downloading",
      "duplicate-retry item never started",
    );
    await waitForProcess(
      "coord=retry-dup",
      "yt-dlp never started for the item",
    );
    assert.equal((await api("cancelQueue")).ok, true);
    await waitForItemStatus(url, "cancelled", "cancel did not land");
    await waitForNoProcess("coord=retry-dup", "cancelled yt-dlp survived");
    await waitForActivityCount(url, 1, "cancelled item was never recorded");

    const terminal = (await api("getQueue")).find((entry) => entry.url === url);
    assert.equal(terminal.request?.outputPath, first, "first destination lost");
    // A terminal row does not block Add, so the URL is queued again elsewhere.
    assert.equal(
      (await api("addToQueue", [url], { outputPath: second })).data.added,
      1,
      "Add refused a URL whose only row is terminal",
    );

    const refused = await api("retryQueueItem", terminal.id);
    assert.equal(refused.ok, false, "retry duplicated a queued URL");
    assert.match(refused.error.message, /already queued/i);
    assert.match(
      refused.error.message,
      /Remove the other entry to retry this one\./,
    );

    const rows = (await api("getQueue")).filter((entry) => entry.url === url);
    assert.deepEqual(
      rows.map((row) => row.status),
      ["cancelled", "pending"],
      JSON.stringify(rows),
    );
    assert.equal(rows[0].id, terminal.id);
    assert.equal(rows[0].request?.outputPath, first, "terminal row changed");
    assert.equal(rows[1].request?.outputPath, second, "pending row changed");

    // Both destinations reach the queue file, so a relaunch keeps both rows.
    await browser.waitUntil(
      () => {
        if (!fs.existsSync(path.join(DATA_DIR, "download-queue.json"))) {
          return false;
        }
        const raw = JSON.parse(
          fs.readFileSync(path.join(DATA_DIR, "download-queue.json"), "utf8"),
        );
        const persisted = Array.isArray(raw) ? raw : raw.items;
        return persisted.filter((item) => item.url === url).length === 2;
      },
      { timeout: 10_000, interval: 250, timeoutMsg: "queue file lost a row" },
    );
  });

  it("rejects reorder and removal of the active item while the run continues", async () => {
    const slow = `${MEDIA}/slow.mp4?coord=mutate`;
    const second = `${MEDIA}/clip-two.mp4?coord=mutate`;
    const third = `${MEDIA}/clip-three.mp4?coord=mutate`;
    assert.equal(
      (await api("addToQueue", [slow, second, third])).data.added,
      3,
    );
    assert.equal((await api("startQueue")).ok, true);
    await waitForItemStatus(slow, "downloading", "queue item never started");

    let queue = await api("getQueue");
    const active = queue.find((item) => item.url === slow);
    const pendingLast = queue.find((item) => item.url === third);

    const moved = await api("reorderQueueItem", {
      id: pendingLast.id,
      direction: "up",
    });
    assert.equal(moved.ok, true, moved.error?.message);

    const reorderActive = await api("reorderQueueItem", {
      id: active.id,
      direction: "down",
    });
    assert.equal(reorderActive.ok, false, "active item was reordered");

    const removeActive = await api("removeFromQueue", active.id);
    assert.equal(removeActive.ok, false, "active item was removed");
    assert.match(removeActive.error.message, /actively downloading/i);

    await api("cancelQueue");
    await waitForAllTerminal("mutation queue did not settle");
    await waitForNoProcess("coord=mutate", "mutation test process survived");
    queue = await api("getQueue");
    assert.equal(
      queue.filter((item) => item.url === second).length,
      1,
      "pending item was lost",
    );
  });

  it("clears a running queue without recording an outcome for removed items", async () => {
    const slow = `${MEDIA}/slow.mp4?coord=clear`;
    const next = `${MEDIA}/clip-three.mp4?coord=clear`;
    assert.equal((await api("addToQueue", [slow, next])).data.added, 2);
    assert.equal((await api("startQueue")).ok, true);
    await waitForItemStatus(slow, "downloading", "queue item never started");
    await waitForProcess("coord=clear", "yt-dlp never started for the item");
    assert.equal((await api("clearQueue")).ok, true);
    assert.deepEqual(await api("getQueue"), []);
    await waitForNoProcess("coord=clear", "cleared queue yt-dlp survived");
    await waitForActivityCount(
      slow,
      1,
      "cleared running item was never recorded",
    );
    const slowEntries = await activityFor(slow);
    assert.equal(slowEntries.length, 1, "running item recorded more than once");
    assert.equal(slowEntries[0].outcome, "cancelled");
    assert.equal(
      (await activityFor(next)).length,
      0,
      "removed item was recorded",
    );
  });

  it("keeps the persisted queue equal to the live queue after a run", async () => {
    const urls = [
      `${MEDIA}/clip-two.mp4?coord=persist`,
      `${MEDIA}/clip-one.mp4?coord=persist`,
    ];
    assert.equal((await api("addToQueue", urls)).data.added, 2);
    assert.equal((await api("startQueue")).ok, true);
    await waitForAllTerminal("persisted run did not finish");
    const live = (await api("getQueue")).map((item) => [item.url, item.status]);
    const queuePath = path.join(DATA_DIR, "download-queue.json");
    await browser.waitUntil(
      () => {
        if (!fs.existsSync(queuePath)) return false;
        const raw = JSON.parse(fs.readFileSync(queuePath, "utf8"));
        const list = Array.isArray(raw) ? raw : (raw.items ?? raw.queue ?? []);
        const onDisk = list.map((item) => [item.url, item.status]);
        return JSON.stringify(onDisk) === JSON.stringify(live);
      },
      {
        timeout: 15_000,
        interval: 250,
        timeoutMsg: "persisted queue lags the live queue",
      },
    );
  });

  it("publishes strictly increasing revisions and never renders a stale snapshot", async () => {
    // Records every revision the renderer's queue-update listener receives.
    await browser.execute(() => {
      window.__rosiQueueRevisions = [];
      window.__rosiQueueUnsubscribe = window.__ROSI_E2E__.api.onQueueUpdate(
        (snapshot) => {
          window.__rosiQueueRevisions.push(snapshot.revision);
        },
      );
    });
    try {
      const urls = [
        `${MEDIA}/clip-two.mp4?coord=revision`,
        `${MEDIA}/clip-one.mp4?coord=revision`,
      ];
      assert.equal((await api("addToQueue", urls)).data.added, 2);
      assert.equal((await api("startQueue")).ok, true);
      await waitForAllTerminal("revision run did not finish");

      const revisions = await browser.execute(() =>
        window.__rosiQueueRevisions.slice(),
      );
      assert.ok(
        revisions.length >= 3,
        `expected several snapshots, received ${revisions.length}`,
      );
      for (let index = 1; index < revisions.length; index += 1) {
        assert.ok(
          revisions[index] > revisions[index - 1],
          `revision ${revisions[index]} did not follow ${revisions[index - 1]}`,
        );
      }

      const rowCount = () =>
        browser.execute(
          () => document.querySelectorAll("#queueList .queue-item").length,
        );
      const rendered = await rowCount();
      assert.equal(rendered, 2, "the finished run did not render both rows");

      // Revision 0 is older than every snapshot the coordinator publishes. The
      // probe sends it as a real queue-update with an empty queue.
      await browser.execute(() =>
        window.__TAURI__.core.invoke("e2e_emit_stale_download_events", {
          currentSessionId: 2,
          staleQueueSnapshot: true,
        }),
      );
      await browser.waitUntil(
        () => browser.execute(() => window.__rosiQueueRevisions.includes(0)),
        {
          timeout: 10_000,
          interval: 250,
          timeoutMsg: "the stale snapshot never reached the renderer",
        },
      );
      // The app's own listener ran before this one. Two frames let any render
      // it scheduled from the stale snapshot reach the DOM.
      await browser.executeAsync((done) =>
        requestAnimationFrame(() => requestAnimationFrame(() => done(true))),
      );
      assert.equal(
        await rowCount(),
        rendered,
        "a stale queue snapshot replaced the rendered queue",
      );
      assert.equal((await api("getQueue")).length, 2);
    } finally {
      await browser.execute(() => {
        window.__rosiQueueUnsubscribe?.();
        delete window.__rosiQueueUnsubscribe;
        delete window.__rosiQueueRevisions;
      });
    }
  });

  it("cancels every pending item with one Cancelled row each and one activity update", async () => {
    // Five pending items are never started, so cancel records them from the
    // handler rather than from a runner. The batch must write one update event.
    const urls = [1, 2, 3, 4, 5].map(
      (n) => `${MEDIA}/clip-${n}.mp4?coord=cancelbatch`,
    );
    assert.equal((await api("addToQueue", urls)).data.added, 5);
    const pending = await api("getQueue");
    assert.equal(pending.length, 5);
    for (const item of pending) {
      assert.equal(item.status, "pending", item.url);
    }

    await browser.execute(() => {
      window.__rosiActivityUpdates = [];
      window.__rosiQueueCleared = false;
      window.__rosiActivityUnsubscribe =
        window.__ROSI_E2E__.api.onDownloadActivityUpdate((snapshot) => {
          window.__rosiActivityUpdates.push(
            snapshot.entries
              .map((entry) => entry.url)
              .filter((url) => url.includes("coord=cancelbatch")),
          );
        });
      window.__rosiQueueTickUnsubscribe = window.__ROSI_E2E__.api.onQueueUpdate(
        (snapshot) => {
          // Only clearFinishedQueue removes the cancelled batch items.
          if (
            !snapshot.items.some((item) =>
              item.url.includes("coord=cancelbatch"),
            )
          ) {
            window.__rosiQueueCleared = true;
          }
        },
      );
    });
    try {
      assert.equal((await api("cancelQueue")).ok, true);
      await browser.waitUntil(
        () => browser.execute(() => window.__rosiActivityUpdates.length >= 1),
        {
          timeout: 10_000,
          interval: 100,
          timeoutMsg: "cancel produced no activity update",
        },
      );
      assert.deepEqual(
        (await api("getQueue")).map((item) => item.status),
        ["cancelled", "cancelled", "cancelled", "cancelled", "cancelled"],
      );
      // A second activity event would have been emitted before the queue
      // snapshot clearFinishedQueue publishes. Events keep their order, so once
      // the renderer has that snapshot (the first without the batch), the
      // activity updates are complete. The cancel's own snapshots still list
      // the batch, so they do not end the wait.
      assert.equal((await api("clearFinishedQueue")).ok, true);
      await browser.waitUntil(
        () => browser.execute(() => window.__rosiQueueCleared === true),
        {
          timeout: 10_000,
          interval: 100,
          timeoutMsg:
            "the queue snapshot after cancel never reached the renderer",
        },
      );
      const updates = await browser.execute(() =>
        window.__rosiActivityUpdates.slice(),
      );
      assert.equal(
        updates.length,
        1,
        `cancel emitted ${updates.length} activity updates`,
      );
      assert.deepEqual(
        updates[0],
        [...urls].reverse(),
        "the update snapshot is not newest first",
      );
    } finally {
      await browser.execute(() => {
        window.__rosiActivityUnsubscribe?.();
        window.__rosiQueueTickUnsubscribe?.();
        delete window.__rosiActivityUnsubscribe;
        delete window.__rosiQueueTickUnsubscribe;
        delete window.__rosiActivityUpdates;
        delete window.__rosiQueueCleared;
      });
    }

    const rows = (await api("getDownloadActivity")).data.entries.filter(
      (entry) => entry.url.includes("coord=cancelbatch"),
    );
    for (const url of urls) {
      const matches = rows.filter((entry) => entry.url === url);
      assert.equal(matches.length, 1, `${url} recorded ${matches.length} rows`);
      assert.equal(matches[0].outcome, "cancelled");
    }
    assert.deepEqual(
      rows.map((entry) => entry.url),
      [...urls].reverse(),
      "activity rows are not newest first",
    );
  });

  it("copies redacted diagnostics while the real request keeps the link", async () => {
    // The marker stands in for a signed token. Diagnostics must drop it; the
    // yt-dlp command line must keep it.
    const url = `${MEDIA}/slow.mp4?coord=redact&rosi_marker=blueberry`;
    const otherUrl = `${MEDIA}/clip-two.mp4?coord=copy`;
    const outputPath = path.join(DOWNLOADS, "redact");
    fs.mkdirSync(outputPath, { recursive: true });
    assert.equal(
      (await api("addToQueue", [url, otherUrl], { outputPath })).data.added,
      2,
    );
    assert.equal((await api("startQueue")).ok, true);
    await waitForItemStatus(url, "downloading", "redact item never started");
    await waitForProcess(
      "rosi_marker=blueberry",
      "yt-dlp never received the real link",
    );
    await browser.waitUntil(
      () =>
        browser.execute(() =>
          (document.getElementById("output")?.textContent ?? "").includes(
            "Command: yt-dlp",
          ),
        ),
      {
        timeout: 30_000,
        interval: 250,
        timeoutMsg: "console never showed the yt-dlp command",
      },
    );
    assert.equal((await api("cancelQueue")).ok, true);
    await waitForItemStatus(url, "cancelled", "redact cancel did not land");
    await waitForNoProcess("rosi_marker=blueberry", "redact yt-dlp survived");
    await waitForActivityCount(url, 1, "cancelled redact item not recorded");

    const row = (await api("getQueue")).find((entry) => entry.url === url);
    assert.equal(row.url, url, "queue row lost the full link");

    const consoleText = await browser.execute(
      () => document.getElementById("output")?.textContent ?? "",
    );
    assert.ok(consoleText.includes("Command: yt-dlp"), "console lost Command");
    assert.ok(!consoleText.includes("blueberry"), "console showed the token");

    // Every clipboard route is captured, so the real clipboard is never touched.
    // The originals are restored in finally.
    await browser.execute(() => {
      const saved = {
        clipboard:
          Object.getOwnPropertyDescriptor(navigator, "clipboard") ?? null,
        item: Object.getOwnPropertyDescriptor(window, "ClipboardItem") ?? null,
        execCommand:
          Object.getOwnPropertyDescriptor(document, "execCommand") ?? null,
      };
      const capture = {
        saved,
        routes: [],
        text: null,
        refuseWrite: false,
        refuseText: false,
        unhandled: [],
      };
      capture.onUnhandled = (event) =>
        capture.unhandled.push(String(event.reason));
      window.addEventListener("unhandledrejection", capture.onUnhandled);
      window.__rosiClipboard = capture;
      const store = (text) => {
        capture.text = text;
      };
      Object.defineProperty(window, "ClipboardItem", {
        configurable: true,
        value: class {
          constructor(data) {
            this.data = data;
          }
        },
      });
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: {
          write: async ([item]) => {
            capture.routes.push("write");
            if (capture.refuseWrite) throw new Error("write refused");
            store(await (await item.data["text/plain"]).text());
          },
          writeText: async (value) => {
            capture.routes.push("writeText");
            if (capture.refuseText) throw new Error("writeText refused");
            store(value);
          },
        },
      });
      Object.defineProperty(document, "execCommand", {
        configurable: true,
        value: () => {
          capture.routes.push("execCommand");
          return false;
        },
      });
      document.getElementById("dockTabQueue")?.click();
    });
    const captured = () =>
      browser.execute(() => ({
        routes: window.__rosiClipboard.routes,
        text: window.__rosiClipboard.text,
        status: document.getElementById("queueStatusMessage").textContent,
      }));
    const rearm = (refusals) =>
      browser.execute((refuse) => {
        Object.assign(window.__rosiClipboard, {
          routes: [],
          text: null,
          refuseWrite: false,
          refuseText: false,
          ...refuse,
        });
        document.querySelectorAll(".toast").forEach((node) => node.remove());
      }, refusals);
    const waitForCopied = () =>
      browser.waitUntil(
        async () =>
          (await captured()).status === "Copied diagnostics to the clipboard.",
        {
          timeout: 10_000,
          interval: 100,
          timeoutMsg: "a finished copy did not say so",
        },
      );
    const waitForWarning = (timeoutMsg) =>
      browser.waitUntil(
        () =>
          browser.execute(
            () =>
              document.getElementById("queueStatusMessage").textContent ===
                "Could not copy diagnostics to the clipboard." &&
              [...document.querySelectorAll(".toast-message")].some((node) =>
                node.textContent.includes(
                  "Could not copy diagnostics to the clipboard.",
                ),
              ),
          ),
        { timeout: 10_000, interval: 100, timeoutMsg },
      );
    const waitForText = () =>
      browser.waitUntil(async () => (await captured()).text !== null, {
        timeout: 10_000,
        interval: 100,
        timeoutMsg: "Copy Details never wrote to the clipboard",
      });
    try {
      const copyButton = await browser.$(
        `.queue-item[data-queue-id="${row.id}"] .queue-item-copy`,
      );
      // The reply is held, so only a write started inside the click shows here.
      await stubBridge("queueItemReport", null, { hold: true, forward: true });
      await copyButton.click();
      const early = await captured();
      assert.deepEqual(early.routes, ["write"], "no write inside the click");
      assert.equal(early.text, null, "text was written without a report");
      assert.equal(await releaseHeldStubs(), 1, "no report was requested");
      await waitForText();
      await restoreBridge();
      const { text: copied, routes } = await captured();
      assert.deepEqual(routes, ["write"]);
      const host = new URL(url).hostname;
      assert.match(copied, /^URL: https?:\/\//m, copied);
      assert.ok(copied.includes(host), `host missing: ${copied}`);
      assert.ok(copied.includes("?<redacted>"), `query kept: ${copied}`);
      assert.ok(!copied.includes("rosi_marker"), `marker copied: ${copied}`);
      assert.ok(!copied.includes("blueberry"), `token copied: ${copied}`);
      const report = await api("queueItemReport", row.id);
      assert.equal(copied, report.data, "the copy built its own text");
      await waitForCopied();

      await rearm({ refuseWrite: true });
      await copyButton.click();
      await waitForText();
      await waitForCopied();
      const fallback = await captured();
      assert.deepEqual(fallback.routes, ["write", "writeText"]);
      assert.equal(fallback.text, report.data);

      // The older report resolves last, after the newer fallback succeeded.
      const other = (await api("getQueue")).find(
        (item) => item.url === otherUrl,
      );
      const otherReport = await api("queueItemReport", other.id);
      assert.ok(otherReport.ok);
      assert.notEqual(otherReport.data, report.data);
      await rearm({ refuseWrite: true });
      await stubBridge("queueItemReport", null, {
        holdMatch: row.id,
        forward: true,
      });
      await copyButton.click();
      assert.notEqual(
        (await captured()).status,
        "Copied diagnostics to the clipboard.",
      );
      await browser.execute(
        (id) =>
          document
            .querySelector(
              `.queue-item[data-queue-id="${id}"] .queue-item-copy`,
            )
            .click(),
        other.id,
      );
      await waitForText();
      await waitForCopied();
      assert.equal(await releaseHeldStubs(), 1);
      await browser.waitUntil(() => copyButton.isEnabled(), {
        timeout: 10_000,
      });
      assert.deepEqual(await captured(), {
        routes: ["write", "write", "writeText"],
        text: otherReport.data,
        status: "Copied diagnostics to the clipboard.",
      });
      await restoreBridge();

      // Every route refuses: a warning, no success text, nothing thrown.
      await rearm({ refuseWrite: true, refuseText: true });
      await copyButton.click();
      await waitForWarning("a copy refused by every route showed no warning");
      assert.deepEqual(await captured(), {
        routes: ["write", "writeText", "execCommand"],
        text: null,
        status: "Could not copy diagnostics to the clipboard.",
      });

      await stubBridge("queueItemReport", {
        ok: false,
        error: { code: "NOT_AVAILABLE", message: "Queue item not found." },
      });
      await rearm({});
      await copyButton.click();
      await waitForWarning("a refused report showed no warning");
      // The write was started before the refusal and must have stored nothing.
      assert.deepEqual(await captured(), {
        routes: ["write"],
        text: null,
        status: "Could not copy diagnostics to the clipboard.",
      });
      assert.deepEqual(
        await browser.execute(() => window.__rosiClipboard.unhandled),
        [],
        "a copy left an unhandled rejection",
      );
    } finally {
      await restoreBridge();
      await browser.execute(() => {
        const { saved, onUnhandled } = window.__rosiClipboard;
        window.removeEventListener("unhandledrejection", onUnhandled);
        const restore = (target, name, descriptor) => {
          if (descriptor) Object.defineProperty(target, name, descriptor);
          else delete target[name];
        };
        restore(navigator, "clipboard", saved.clipboard);
        restore(window, "ClipboardItem", saved.item);
        restore(document, "execCommand", saved.execCommand);
        delete window.__rosiClipboard;
      });
    }
  });
});
