// Request IDs and cancel_download by request ID. Failure inventory:
// failure-modes.md. Every download here is slow enough that only a cancel can
// end it during the test, and each carries a marker the process list shows.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { browser } from "@wdio/globals";
import { api, reloadRenderer } from "../../helpers/ui.js";
import { downloadProcessIds } from "../../helpers/host.js";
import {
  DATA_DIR,
  DOWNLOADS,
  activity,
  activityPath,
  armFolderDialog,
  baseline,
  cancelRequest,
  clearAll,
  completion,
  command,
  writeEvidence,
  dialogOpened,
  events,
  fields,
  newRequestId,
  nothingHappened,
  openClient,
  queuePath,
  ready,
  rows,
  saveSeam,
  settle,
  startClips,
  startSubmit,
  submit,
  waitForRow,
} from "./support.js";

const CANCELLED = { status: "cancelled", reason: "request" };

describe("V5 submit path: request IDs and cancel", () => {
  let client;
  let clips;

  before(async () => {
    await ready();
    clips = await startClips();
    client = await openClient();
  });

  beforeEach(async () => {
    await clearAll();
    await baseline(client);
  });

  after(async () => {
    await clearAll();
    await baseline(client);
    await clips?.close();
  });

  const slow = (label) =>
    `${clips.baseUrl}/slow.mp4?m=${label}-${newRequestId()}`;
  const waitForExit = (url) =>
    browser.waitUntil(() => downloadProcessIds(url).length === 0, {
      timeout: 15000,
      interval: 250,
      timeoutMsg: `yt-dlp survived its cancel for ${url}`,
    });

  const running = (marker) =>
    browser.waitUntil(() => downloadProcessIds(marker).length > 0, {
      timeout: 30_000,
      interval: 100,
      timeoutMsg: `yt-dlp never started for ${marker}`,
    });

  /** A cancelled submission left nothing: no process, record or event. */
  const neverStarted = async (requestId, marker) => {
    await nothingHappened(marker);
    assert.deepEqual(downloadProcessIds(marker), [], marker);
    assert.deepEqual(await events("download-complete", requestId), []);
    assert.deepEqual(await events("job-progress", requestId), []);
  };

  /** Exactly one outcome, cancelled, in the events and in the history. */
  const cancelledOnce = async (requestId, marker) => {
    const done = await completion(requestId);
    assert.equal(done.outcome, "cancelled", JSON.stringify(done));
    await waitForExit(marker);
    const records = await activity();
    assert.equal(records.length, 1, JSON.stringify(records));
    assert.equal(records[0].id, done.id);
    assert.equal(records[0].outcome, "cancelled");
    return done;
  };

  it("keeps a cancel sent during the barrier wait", async () => {
    fs.writeFileSync(saveSeam, JSON.stringify({ delayMs: 3_000 }));
    client.seq += 1;
    await browser.execute(
      (id, seq) => {
        window.__edit = window.__ROSI_E2E__.api.updateSettings(id, seq, {
          type: "patch",
          patch: { theme: "dark" },
        });
      },
      client.id,
      client.seq,
    );
    const marker = slow("barrier");
    const requestId = await startSubmit(client, fields(marker));
    await cancelRequest(requestId);
    assert.deepEqual(await settle(requestId), CANCELLED);
    await browser.executeAsync((done) => {
      window.__edit.then(() => done(true));
    });
    const unrelated = spawn(
      process.execPath,
      ["-e", "setTimeout(() => {}, 30000)", "barrier", "m=next-"],
      {
        stdio: "ignore",
        windowsHide: true,
      },
    );
    await once(unrelated, "spawn");
    try {
      await neverStarted(requestId, marker);
      assert.equal(unrelated.exitCode, null);
    } finally {
      unrelated.kill();
    }
  });

  it("stops the queue child before waiting for a settings save", async () => {
    const first = slow("cancel-before-settings");
    const second = slow("cancel-unstarted");
    assert.equal((await api("addToQueue", [first, second])).data.added, 2);
    assert.equal((await api("startQueue", client.ticket())).ok, true);
    await running(first);
    const hold = path.join(DATA_DIR, "e2e-hold-settings-lock");
    fs.writeFileSync(hold, "");
    try {
      client.seq += 1;
      await browser.execute(
        (id, seq) => {
          window.__edit = window.__ROSI_E2E__.api.updateSettings(id, seq, {
            type: "patch",
            patch: { theme: "dark" },
          });
        },
        client.id,
        client.seq,
      );
      await browser.waitUntil(() => fs.readFileSync(hold, "utf8") === "held");
      await browser.execute(() => {
        window.__cancel = window.__ROSI_E2E__.api.cancelQueue();
      });
      await browser.waitUntil(() => downloadProcessIds(first).length === 0, {
        timeout: 8000,
        timeoutMsg: "the active child waited for settings",
      });
    } finally {
      fs.rmSync(hold, { force: true });
    }
    assert.equal(
      await browser.executeAsync((done) => {
        Promise.all([window.__edit, window.__cancel]).then((results) =>
          done(results.every((r) => r.ok)),
        );
      }),
      true,
    );
    await browser.waitUntil(async () => (await activity()).length >= 2);
    assert.deepEqual(
      (await activity()).map((row) => [row.url, row.outcome]).sort(),
      [
        [first, "cancelled"],
        [second, "cancelled"],
      ].sort(),
    );
  });

  it("keeps a cancel sent while the dialog is open", async () => {
    await client.save({ askDownloadLocation: true });
    for (const [action, answer] of [
      ["download", { path: DOWNLOADS }],
      ["download", { cancel: true }],
      ["queue", { path: DOWNLOADS }],
    ]) {
      armFolderDialog({ ...answer, delayMs: 2_000 });
      const url = slow("dialog");
      const requestId = await startSubmit(client, fields(url), {
        action,
      });
      await dialogOpened();
      await cancelRequest(requestId);
      assert.deepEqual(await settle(requestId), CANCELLED, action);
      await neverStarted(requestId, url);
    }
  });

  it("keeps a cancel that arrives before its submission", async () => {
    const requestId = newRequestId();
    const url = slow("early");
    await cancelRequest(requestId);
    assert.deepEqual(
      await submit(client, fields(url), { requestId }),
      CANCELLED,
    );
    await neverStarted(requestId, url);
    assert.deepEqual(
      await submit(client, fields(slow("early")), {
        action: "queue",
        requestId,
      }),
      CANCELLED,
    );
    assert.deepEqual(await rows(), []);
  });

  it("gives one outcome to a cancel sent right after the call", async () => {
    for (let round = 0; round < 6; round += 1) {
      await api("clearDownloadActivity");
      const marker = slow(`race-${round}`);
      const requestId = newRequestId();
      await browser.execute(
        (submission) => {
          window.__submits ??= {};
          window.__submits[submission.requestId] = window.__ROSI_E2E__.api
            .submitDownload(submission)
            .then((value) => JSON.stringify(value));
          window.__ROSI_E2E__.api.cancelDownload(
            undefined,
            submission.requestId,
          );
        },
        {
          requestId,
          source: fields(marker),
          action: "download",
          ticket: client.ticket(),
        },
      );
      const reply = await settle(requestId);
      if (reply.status === "cancelled") {
        assert.deepEqual(reply, CANCELLED);
        await neverStarted(requestId, marker);
      } else {
        assert.equal(reply.status, "started", JSON.stringify(reply));
        await cancelledOnce(requestId, marker);
      }
    }
  });

  it("cancels a started download once, naming it in events alone", async () => {
    const requestId = newRequestId();
    const url = slow("started");
    const reply = await submit(client, fields(url), { requestId });
    assert.equal(reply.status, "started", JSON.stringify(reply));
    await running(url);
    await cancelRequest(requestId);
    const done = await cancelledOnce(requestId, url);
    assert.equal(done.sessionId, reply.sessionId);
    const progress = await events("job-progress", requestId);
    assert.ok(progress.length > 0, "no job-progress carried the request ID");
    assert.deepEqual(
      [...new Set(progress.map((event) => event.sessionId))],
      [reply.sessionId],
    );
    assert.equal(progress.at(-1).phase, "idle");
    assert.equal((await activity())[0].requestId, undefined);
    await browser.waitUntil(
      () =>
        fs.existsSync(activityPath) &&
        fs.readFileSync(activityPath, "utf8").includes(done.id),
      { timeout: 10_000, timeoutMsg: "the record was never written" },
    );
    const stored = fs.readFileSync(activityPath, "utf8");
    assert.equal(stored.includes("requestId"), false, stored);
    assert.equal(stored.includes(requestId), false, stored);
    const queued = newRequestId();
    await submit(client, fields(slow("stored")), {
      action: "queue",
      requestId: queued,
    });
    await browser.waitUntil(
      () =>
        fs.existsSync(queuePath) &&
        fs.readFileSync(queuePath, "utf8").includes("m=stored"),
      { timeout: 10_000, timeoutMsg: "the queue row was never written" },
    );
    const queueFile = fs.readFileSync(queuePath, "utf8");
    assert.equal(queueFile.includes("requestId"), false, queueFile);
    assert.equal(queueFile.includes(queued), false, queueFile);
  });

  it("never stops another submission", async () => {
    const stale = newRequestId();
    const first = slow("other-a");
    await submit(client, fields(first), { requestId: stale });
    await running(first);
    await cancelRequest(stale);
    await cancelledOnce(stale, first);
    await api("clearDownloadActivity");
    const requestId = newRequestId();
    const second = slow("other-b");
    const reply = await submit(client, fields(second), { requestId });
    assert.equal(reply.status, "started", JSON.stringify(reply));
    await running(second);
    for (const other of [stale, newRequestId(), "not an id", ""]) {
      assert.equal((await cancelRequest(other)).ok, true);
    }
    await browser.pause(1_000);
    assert.ok(downloadProcessIds(second).length > 0, "B was stopped");
    assert.deepEqual(await activity(), []);
    await cancelRequest(requestId);
    await cancelledOnce(requestId, second);
  });

  it("leaves a queue item alone", async () => {
    const url = slow("queue-item");
    await submit(client, fields(url), { action: "queue" });
    assert.equal((await api("startQueue")).ok, true);
    await waitForRow(url, "downloading");
    await running(url);
    await cancelRequest(newRequestId());
    await browser.pause(1_000);
    assert.equal((await rows())[0].status, "downloading");
    await api("cancelQueue");
    await waitForExit(url);
  });

  it("accepts a new submission while the cancelled one shuts down", async () => {
    for (let round = 0; round < 3; round += 1) {
      await api("clearDownloadActivity");
      const first = newRequestId();
      const firstUrl = slow(`next-a-${round}`);
      const secondUrl = slow(`next-b-${round}`);
      await submit(client, fields(firstUrl), {
        requestId: first,
      });
      await running(firstUrl);
      await browser.execute((id) => {
        window.__ROSI_E2E__.api.cancelDownload(undefined, id);
      }, first);
      const second = newRequestId();
      const reply = await submit(client, fields(secondUrl), {
        requestId: second,
      });
      assert.equal(reply.status, "started", JSON.stringify(reply));
      assert.equal((await completion(first)).outcome, "cancelled");
      await cancelRequest(second);
      assert.equal((await completion(second)).outcome, "cancelled");
      await waitForExit(firstUrl);
      await waitForExit(secondUrl);
    }
  });
});

describe("Manual download lifecycle", () => {
  let clips;
  let client;
  const evidence = [];
  const gate = (name) => path.join(DATA_DIR, "e2e-" + name);
  const armed = (name) => fs.writeFileSync(gate(name), "1");
  const consumed = (name) =>
    browser.waitUntil(() => !fs.existsSync(gate(name)), {
      timeout: 30_000,
      interval: 50,
      timeoutMsg: name + " did not reach the native gate",
    });

  before(async () => {
    await ready();
    clips = await startClips();
    client = await openClient();
    await baseline(client, { notifications: true });
  });

  beforeEach(clearAll);
  after(async () => {
    await clearAll();
    await clips?.close();
    await reloadRenderer();
    writeEvidence("submit", "lifecycle.json", evidence);
  });

  it("honours a cancel after publication and before owner finalization", async () => {
    const notices = await command("e2e_notifications");
    armed("delay-finalization");
    const id = newRequestId();
    const result = await submit(
      client,
      fields(clips.baseUrl + "/clip.mp4?late"),
      { requestId: id },
    );
    assert.equal(result.status, "started");
    await consumed("delay-finalization");
    assert.equal((await cancelRequest(id)).ok, true);
    const done = await completion(id);
    assert.equal(done.outcome, "cancelled");
    assert.ok(fs.existsSync(done.outputPath));
    const records = await activity();
    assert.deepEqual(
      records.map((entry) => [entry.id, entry.outcome]),
      [[done.id, "cancelled"]],
    );
    assert.deepEqual(await command("e2e_notifications"), notices);
    evidence.push({ case: "owner cancellation", done });
  });

  it("cancels a validated batch at admission", async () => {
    armed("delay-admission");
    const id = await startSubmit(
      client,
      fields(clips.baseUrl + "/clip.mp4\n" + clips.baseUrl + "/medium.mp4"),
      { action: "queue" },
    );
    await consumed("delay-admission");
    assert.equal((await cancelRequest(id)).ok, true);
    assert.deepEqual(await settle(id), CANCELLED);
    await nothingHappened("cancel during admission");
    evidence.push({ case: "admission", id });
  });

  it("retires a pending prompt when the main window begins closing", async () => {
    await client.save({ askDownloadLocation: true });
    armFolderDialog({ path: DOWNLOADS, delayMs: 2000 });
    const id = await startSubmit(
      client,
      fields(clips.baseUrl + "/clip.mp4?close"),
    );
    await dialogOpened();
    await browser.execute((mac) => {
      window.__ROSI_E2E__.api.notifySettingsFlushed = (generation) =>
        window.__TAURI__.core.invoke("e2e_cancel_close_request", {
          generation,
        });
      if (mac)
        void window.__TAURI__.core.invoke("e2e_macos_lifecycle", {
          action: "terminate",
        });
      else void window.__TAURI__.window.getCurrentWindow().close();
    }, process.platform === "darwin");
    assert.deepEqual(await settle(id), CANCELLED);
    await nothingHappened("close during prompt");
    await client.save({ askDownloadLocation: false });
    evidence.push({ case: "close", id });
  });

  if (process.platform === "darwin") {
    it("delivers queued menu actions once after the safety reveal", async () => {
      await browser.executeAsync((done) => {
        window.__lifecycleActions = [];
        window.__TAURI__.event
          .listen("menu-action", (event) =>
            window.__lifecycleActions.push(event.payload),
          )
          .then(() => done(true));
      });
      await command("e2e_macos_lifecycle", { action: "menu" });
      await command("mark_main_window_ready");
      await command("mark_main_window_ready");
      await browser.waitUntil(() =>
        browser.execute(() => window.__lifecycleActions.length >= 2),
      );
      const actions = await browser.execute(() => window.__lifecycleActions);
      assert.deepEqual(actions, ["open-settings", "show-licenses"]);
      evidence.push({ case: "menu", actions });
    });
  }

  it("restores Cancel on reload and recovers a lost completion from idle", async () => {
    const id = newRequestId();
    const result = await submit(
      client,
      fields(clips.baseUrl + "/slow.mp4?reload"),
      { requestId: id },
    );
    assert.equal(result.status, "started");
    await reloadRenderer();
    await ready();
    const hasCancel = () =>
      browser.execute(() =>
        document.getElementById("downloadBtn").classList.contains("loading"),
      );
    await browser.waitUntil(hasCancel, {
      timeout: 10000,
      timeoutMsg: "missing Cancel after reload",
    });
    const snapshot = await command("get_manual_download");
    assert.equal(snapshot.requestId, id);
    assert.equal(snapshot.sessionId, result.sessionId);
    await browser.execute(() => document.getElementById("downloadBtn").click());
    const cancelled = await completion(id);
    assert.equal(cancelled.outcome, "cancelled");
    const logGate = gate("hold-event-log-load");
    armed("hold-event-log-load");
    armed("lose-completion");
    await browser.execute((url) => {
      const input = document.getElementById("url");
      input.value = url;
      input.dispatchEvent(new Event("input", { bubbles: true }));
      document.getElementById("downloadBtn").click();
    }, clips.baseUrl + "/clip.mp4?lost-event");
    try {
      await consumed("lose-completion");
      await browser.waitUntil(() => fs.existsSync(logGate + ".waiting"), {
        timeout: 10_000,
        timeoutMsg: "the failed event never reached the log writer",
      });
      const started = Date.now();
      const finished = await command("get_manual_download");
      const queue = await api("getQueueSnapshot");
      await cancelRequest(id);
      const replyMs = Date.now() - started;
      assert.ok(fs.existsSync(logGate), "state owners waited on log storage");
      // A terminal snapshot keeps its session ID for idle-event reconciliation.
      assert.ok(finished.sessionId > snapshot.sessionId);
      assert.equal(finished.requestId, null);
      assert.equal(finished.completion.outcome, "success");
      assert.notEqual(finished.completion.requestId, id);
      assert.equal(queue.running, false);
      evidence.push({
        case: "state replies during a held event warning",
        replyMs,
      });
    } finally {
      fs.rmSync(logGate, { force: true });
    }
    await browser.waitUntil(async () => !(await hasCancel()), {
      timeout: 10000,
      timeoutMsg: "phantom Cancel after missed completion",
    });
    const terminal = await command("get_manual_download");
    assert.ok(terminal.revision > snapshot.revision);
    assert.equal(terminal.completion.outcome, "success");
    assert.deepEqual(
      await events("download-complete", terminal.completion.requestId),
      [],
    );
    assert.match(
      await browser.execute(
        () => document.getElementById("downloadBtn").textContent,
      ),
      /Open File Location/,
    );
    evidence.push({ case: "reload and lost event", snapshot, terminal });
  });
});
