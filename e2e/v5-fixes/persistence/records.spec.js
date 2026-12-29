// The persistence runner owns each launch and retains before/after hashes.
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { browser } from "@wdio/globals";
import { api, executeClosing, waitForAppReady } from "../../helpers/ui.js";
import {
  command,
  DATA_DIR,
  DOWNLOADS,
  activityPath,
  queuePath,
} from "../submit/support.js";

const mode = process.env.ROSI_PERSISTENCE_MODE;
const file = (name) => path.join(DATA_DIR, name);
const stats = file("download-stats.json");
const copies = () =>
  fs
    .readdirSync(DATA_DIR)
    .filter((name) => name.startsWith("download-activity.recovery-"));
const snapshot = async () => (await api("getDownloadActivity")).data;
const source = path.join(
  process.env.ROSI_E2E_LEGACY_V4_DIR,
  "download-activity.json",
);
const edited = `http://127.0.0.1:${process.env.ROSI_RECORDS_PORT}/user-edit.mp4`;
const observation = { mode, startedAt: new Date().toISOString() };

async function closeWindow() {
  const log = file("logs/rosi.log");
  const offset = fs.readFileSync(log, "utf8").length;
  globalThis.rosiMainWindowClosed = true;
  await executeClosing(() => {
    void window.__TAURI__.window.getCurrentWindow().close();
  });
  await browser.waitUntil(
    () =>
      fs
        .readFileSync(log, "utf8")
        .slice(offset)
        .includes("Main window closed."),
    { timeout: 20000 },
  );
}

async function replay(row) {
  const before = (await snapshot()).entries[0].id;
  await browser.execute((id) => {
    const entry = [...document.querySelectorAll(".history-item")].find(
      (item) => item.dataset.activityId === id,
    );
    entry.querySelector('[data-activity-action="replay"]').click();
  }, row.id);
  let latest;
  await browser.waitUntil(
    async () => {
      latest = (await snapshot()).entries[0];
      return latest.id !== before;
    },
    { timeout: 25000, timeoutMsg: "replay never reached Activity" },
  );
  assert.equal(latest.request.url, row.url);
  assert.equal(latest.request.profile, "compatible");
  assert.equal(latest.request.outputPath, path.join(DOWNLOADS, "row-2"));
  assert.equal(latest.outcome, "success", latest.error);
}

async function withMedia(route, run) {
  const body = Buffer.alloc(65536, 42);
  const server = http.createServer((request, response) => {
    if (request.url !== route) return response.writeHead(404).end();
    response.writeHead(200, {
      "Content-Type": "video/mp4",
      "Content-Length": body.length,
    });
    response.end(body);
  });
  await new Promise((resolve, reject) =>
    server
      .on("error", reject)
      .listen(Number(process.env.ROSI_RECORDS_PORT), "127.0.0.1", resolve),
  );
  try {
    await run();
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}

async function repair(row) {
  await withMedia("/row-2.mp4", async () => {
    // The first completion must stay pending when the original cannot be backed up.
    const original = fs.readFileSync(activityPath);
    const block = file("e2e-fail-activity-recovery");
    fs.writeFileSync(block, "");
    fs.mkdirSync(stats);
    await replay(row);
    assert.ok(fs.readFileSync(activityPath).equals(original));
    assert.equal(copies().length, 0);
    assert.equal((await api("clearDownloadActivity")).ok, false);
    assert.ok(fs.readFileSync(activityPath).equals(original));
    await assert.rejects(api("getStats"));
    fs.rmSync(block);
    fs.rmdirSync(stats);
    fs.writeFileSync(
      stats,
      JSON.stringify({ totalDownloads: 7, successfulDownloads: 7 }),
    );
    await replay(row);
    assert.equal((await api("getStats")).totalDownloads, 9);
    assert.equal(copies().length, 1);
    assert.ok(fs.readFileSync(file(copies()[0])).equals(original));
    for (const [index, fault] of ["before", "after"].entries()) {
      const seam = file("e2e-stats-write-fault");
      fs.writeFileSync(seam, fault);
      await replay(row);
      assert.equal(fs.existsSync(seam), false);
      assert.equal(
        JSON.parse(fs.readFileSync(stats)).totalDownloads,
        fault === "before" ? 9 : 11,
      );
      assert.equal((await api("getStats")).totalDownloads, 10 + index);
      assert.equal((await api("getStats")).totalDownloads, 10 + index);
    }
    const sample = path.join(DOWNLOADS, "partial.mp4");
    assert.equal(
      await command("e2e_record_activity", {
        records: [
          {
            id: "compact",
            owner: "manual",
            outcome: "failed",
            url: row.url,
            request: { outputPath: DOWNLOADS },
            partialPlaylist: true,
            outputPaths: [sample],
            savedCount: 9000,
          },
        ],
      }),
      1,
    );
    // A normal close must settle the final uncommitted increment.
    fs.writeFileSync(file("e2e-stats-write-fault"), "before");
    await replay(row);
    assert.equal(JSON.parse(fs.readFileSync(stats)).totalDownloads, 11);
    observation.replayed = row;
    await closeWindow();
    assert.equal(JSON.parse(fs.readFileSync(stats)).totalDownloads, 12);
  });
}

async function startAfterOptOut(item) {
  assert.equal(item.request.hookBrowser, true);
  assert.equal((await api("getSettings")).hookBrowser, false);
  await withMedia("/user-edit.mp4", async () => {
    const capture = file("e2e-capture-browser-flag");
    fs.writeFileSync(capture, "");
    try {
      assert.equal((await api("startQueue")).ok, true);
      await browser.waitUntil(
        async () => !(await api("getQueueSnapshot")).running,
        { timeout: 25_000, timeoutMsg: "reopened queue never finished" },
      );
      const [row] = await api("getQueue");
      assert.equal(row.status, "completed", row.error);
      observation.browserFlag = JSON.parse(fs.readFileSync(capture, "utf8"));
      assert.equal(observation.browserFlag, false);
    } finally {
      fs.rmSync(capture, { force: true });
    }
  });
}

describe("History and statistics recovery", () => {
  after(function () {
    observation.invariantPassed = this.test.parent.tests.every(
      (test) => test.state === "passed",
    );
    observation.finishedAt = new Date().toISOString();
    fs.writeFileSync(
      path.join(process.env.ROSI_PERSISTENCE_ARTIFACTS, "observation.json"),
      JSON.stringify(observation, null, 2),
    );
  });
  it(mode, async () => {
    await waitForAppReady();
    const { entries, rows } = await snapshot();
    assert.equal(new Set(rows.map((row) => row.id.trim())).size, rows.length);
    assert.equal(rows.length, mode === "records-reopen" ? 9 : 3);
    const original = rows.slice(-3);
    assert.deepEqual(
      original.map((row) => row.profile),
      ["audio", "compatible", "audio"],
    );
    assert.deepEqual(
      entries.slice(-3).map((entry) => entry.request.profile),
      ["audio", "compatible", "audio"],
    );
    const marker = JSON.parse(fs.readFileSync(file("legacy-v4-import.json")));
    observation.retry = marker.retryFiles;
    const queue = await api("getQueue");
    observation.queue = queue.map((item) => item.url);
    if (mode.startsWith("records-idle") || mode === "records-edit") {
      assert.equal(marker.outcome, "partial");
      assert.deepEqual(marker.retryFiles, ["download-queue.json"]);
      assert.deepEqual(queue, []);
      const notices = await command("e2e_native_notices");
      assert.ok(
        notices.some(
          (notice) =>
            notice.title === "ROSI Profile Recovery" &&
            /download-queue.json/.test(notice.message),
        ),
      );
      if (mode === "records-edit") {
        await api("saveSettings", {
          hookBrowser: true,
          browserChoice: "firefox",
        });
        assert.equal((await api("addToQueue", [edited])).data.added, 1);
        await api("saveSettings", { hookBrowser: false });
      }
      await closeWindow();
      assert.equal(fs.existsSync(queuePath), mode === "records-edit");
      assert.equal(copies().length, 0);
      assert.deepEqual(
        JSON.parse(fs.readFileSync(source)),
        JSON.parse(fs.readFileSync(activityPath)),
      );
      return;
    }
    assert.deepEqual(marker.retryFiles, []);
    assert.equal(queue.length, 1);
    if (mode === "records-preserved") {
      assert.equal(queue[0].url, edited);
      return startAfterOptOut(queue[0]);
    }
    assert.equal(queue[0].id, "legacy-a");
    assert.equal(queue[0].status, "pending");
    if (mode === "records-repair") return repair(original[1]);
    assert.equal(copies().length, 1);
    const compact = rows.find((row) => row.id === "compact");
    assert.equal(compact.class, "partial");
    assert.equal(compact.savedCount, 9000);
    assert.equal(compact.failedCount, null);
    observation.stats = await api("getStats");
    assert.equal(observation.stats.totalDownloads, 12);
    assert.equal(observation.stats.successfulDownloads, 12);
    assert.equal(observation.stats.totalBytesDownloaded, 5 * 65536);
    const malformed = JSON.stringify({
      totalDownloads: 12,
      successfulDownloads: "bad",
    });
    fs.writeFileSync(stats, malformed);
    await assert.rejects(api("getStats"));
    assert.equal(fs.readFileSync(stats, "utf8"), malformed);
    assert.equal((await api("resetStats")).ok, true);
    assert.equal((await api("getStats")).totalDownloads, 0);
    // Q-1: a file that is not statistics must not hold the window open.
    fs.writeFileSync(stats, malformed);
    await withMedia("/row-2.mp4", () => replay(original[1]));
    assert.equal(fs.readFileSync(stats, "utf8"), malformed);
    const [saved] = (await snapshot()).entries;
    await closeWindow();
    assert.equal(fs.readFileSync(stats, "utf8"), malformed);
    assert.match(
      fs.readFileSync(file("logs/rosi.log"), "utf8"),
      /download statistics.*not saved/i,
    );
    assert.equal(
      JSON.parse(fs.readFileSync(activityPath)).items[0].id,
      saved.id,
    );
  });
});
