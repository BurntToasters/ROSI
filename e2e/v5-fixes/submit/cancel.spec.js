// Request IDs and cancel_download by request ID. Failure inventory:
// failure-modes.md. Every download here is slow enough that only a cancel can
// end it during the test, and each carries a marker the process list shows.
import assert from "node:assert/strict";
import fs from "node:fs";
import { browser } from "@wdio/globals";
import { api } from "../../helpers/ui.js";
import { processesMatching, waitForNoProcess } from "../../helpers/host.js";
import {
  DOWNLOADS,
  activity,
  activityPath,
  armFolderDialog,
  baseline,
  cancelRequest,
  clearAll,
  completion,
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

  const slow = (marker) => `${clips.baseUrl}/slow.mp4?m=${marker}`;

  const running = (marker) =>
    browser.waitUntil(() => processesMatching(marker).length > 0, {
      timeout: 30_000,
      interval: 100,
      timeoutMsg: `yt-dlp never started for ${marker}`,
    });

  /** A cancelled submission left nothing: no process, record or event. */
  const neverStarted = async (requestId, marker) => {
    await nothingHappened(marker);
    assert.deepEqual(processesMatching(marker), [], marker);
    assert.deepEqual(await events("download-complete", requestId), []);
    assert.deepEqual(await events("job-progress", requestId), []);
  };

  /** Exactly one outcome, cancelled, in the events and in the history. */
  const cancelledOnce = async (requestId, marker) => {
    const done = await completion(requestId);
    assert.equal(done.outcome, "cancelled", JSON.stringify(done));
    await waitForNoProcess(marker, `${marker} survived its cancel`);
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
    const requestId = await startSubmit(client, fields(slow("barrier")));
    await cancelRequest(requestId);
    assert.deepEqual(await settle(requestId), CANCELLED);
    await browser.executeAsync((done) => {
      window.__edit.then(() => done(true));
    });
    await neverStarted(requestId, "barrier");
  });

  it("keeps a cancel sent while the dialog is open", async () => {
    await client.save({ askDownloadLocation: true });
    for (const [action, answer] of [
      ["download", { path: DOWNLOADS }],
      ["download", { cancel: true }],
      ["queue", { path: DOWNLOADS }],
    ]) {
      armFolderDialog({ ...answer, delayMs: 2_000 });
      const requestId = await startSubmit(client, fields(slow("dialog")), {
        action,
      });
      await dialogOpened();
      await cancelRequest(requestId);
      assert.deepEqual(await settle(requestId), CANCELLED, action);
      await neverStarted(requestId, "m=dialog");
    }
  });

  it("keeps a cancel that arrives before its submission", async () => {
    const requestId = newRequestId();
    await cancelRequest(requestId);
    assert.deepEqual(
      await submit(client, fields(slow("early")), { requestId }),
      CANCELLED,
    );
    await neverStarted(requestId, "m=early");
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
      const marker = `m=race-${round}`;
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
          source: fields(slow(`race-${round}`)),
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
    const reply = await submit(client, fields(slow("started")), { requestId });
    assert.equal(reply.status, "started", JSON.stringify(reply));
    await running("m=started");
    await cancelRequest(requestId);
    const done = await cancelledOnce(requestId, "m=started");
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
    await submit(client, fields(slow("other-a")), { requestId: stale });
    await running("m=other-a");
    await cancelRequest(stale);
    await cancelledOnce(stale, "m=other-a");
    await api("clearDownloadActivity");
    const requestId = newRequestId();
    const reply = await submit(client, fields(slow("other-b")), { requestId });
    assert.equal(reply.status, "started", JSON.stringify(reply));
    await running("m=other-b");
    for (const other of [stale, newRequestId(), "not an id", ""]) {
      assert.equal((await cancelRequest(other)).ok, true);
    }
    await browser.pause(1_000);
    assert.ok(processesMatching("m=other-b").length > 0, "B was stopped");
    assert.deepEqual(await activity(), []);
    await cancelRequest(requestId);
    await cancelledOnce(requestId, "m=other-b");
  });

  it("leaves a queue item alone", async () => {
    const url = slow("queue-item");
    await submit(client, fields(url), { action: "queue" });
    assert.equal((await api("startQueue")).ok, true);
    await waitForRow(url, "downloading");
    await running("m=queue-item");
    await cancelRequest(newRequestId());
    await browser.pause(1_000);
    assert.equal((await rows())[0].status, "downloading");
    await api("cancelQueue");
    await waitForNoProcess("m=queue-item", "the queue item survived");
  });

  it("accepts a new submission while the cancelled one shuts down", async () => {
    for (let round = 0; round < 3; round += 1) {
      await api("clearDownloadActivity");
      const first = newRequestId();
      await submit(client, fields(slow(`next-a-${round}`)), {
        requestId: first,
      });
      await running(`m=next-a-${round}`);
      await browser.execute((id) => {
        window.__ROSI_E2E__.api.cancelDownload(undefined, id);
      }, first);
      const second = newRequestId();
      const reply = await submit(client, fields(slow(`next-b-${round}`)), {
        requestId: second,
      });
      assert.equal(reply.status, "started", JSON.stringify(reply));
      assert.equal((await completion(first)).outcome, "cancelled");
      await cancelRequest(second);
      assert.equal((await completion(second)).outcome, "cancelled");
      await waitForNoProcess(`m=next-`, "a cancelled download survived");
    }
  });
});
