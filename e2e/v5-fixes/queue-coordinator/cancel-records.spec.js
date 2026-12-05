import assert from "node:assert/strict";
import { browser } from "@wdio/globals";
import { processesMatching } from "../../helpers/host.js";
import {
  api,
  waitForAppReady,
  waitForQueueRunnerExit,
} from "../../helpers/ui.js";
import {
  deterministicBytes,
  startMediaServer,
} from "../../helpers/media-server.js";

// Wave 2 cancel_queue: a cancel records only the Pending items it transitions
// (failure-modes.md, "cancel_queue records only what it transitioned"). Every
// check below reads the activity log and the queue, never a return value alone.
const TERMINAL = ["completed", "failed", "cancelled"];
// Long enough that a started yt-dlp is still running when cancel lands.
const SLOW_BYTES = 2 * 1024 * 1024;
const RUN = `${Date.now()}`;
const ATTEMPT_SAMPLES = 6;

const rowsFor = async (urls) => {
  const rows = (await api("getDownloadActivity")).data.entries;
  return urls.map((url) => rows.filter((entry) => entry.url === url));
};

async function waitForAllTerminal(message) {
  await browser.waitUntil(
    async () =>
      (await api("getQueue")).every((item) => TERMINAL.includes(item.status)),
    { timeout: 120_000, interval: 250, timeoutMsg: message },
  );
}

/** Call two renderer API methods at the same time and return both envelopes. */
async function concurrently(first, second) {
  const outcome = await browser.executeAsync(
    (a, b, done) => {
      const api = window.__ROSI_E2E__.api;
      Promise.all([api[a](), api[b]()]).then(
        (values) =>
          done({ ok: true, values: values.map((v) => v?.ok ?? null) }),
        (error) => done({ ok: false, error: String(error) }),
      );
    },
    first,
    second,
  );
  assert.equal(outcome.ok, true, outcome.error);
  return outcome.values;
}

describe("V5 Wave 2: cancel_queue records only what it transitioned", () => {
  let server;

  before(async () => {
    server = await startMediaServer({
      "/attempt.mp4": {
        body: deterministicBytes(SLOW_BYTES, "cancel-records:attempt"),
        slow: true,
      },
      "/run-two.mp4": {
        body: deterministicBytes(SLOW_BYTES, "cancel-records:run-two"),
        slow: true,
      },
    });
    await waitForAppReady();
    await api("cancelQueue");
    await api("clearQueue");
  });

  after(async () => {
    await api("cancelQueue");
    await api("clearQueue");
    await server?.close();
  });

  it("cancel and clear issued together record each URL at most once", async () => {
    for (let round = 0; round < 3; round += 1) {
      const urls = [1, 2, 3, 4].map(
        (n) => `${server.baseUrl}/race-${n}.mp4?round=${round}&run=${RUN}`,
      );
      assert.equal((await api("addToQueue", urls)).data.added, 4);
      const [cancelled, cleared] = await concurrently(
        "cancelQueue",
        "clearQueue",
      );
      assert.equal(cancelled, true, "cancelQueue was refused");
      assert.equal(cleared, true, "clearQueue was refused");
      assert.deepEqual(await api("getQueue"), []);
      for (const [index, rows] of (await rowsFor(urls)).entries()) {
        assert.ok(
          rows.length <= 1,
          `round ${round} ${urls[index]} recorded ${rows.length} rows`,
        );
        for (const row of rows) {
          assert.equal(row.outcome, "cancelled", JSON.stringify(row));
        }
      }
    }
  });

  it("two cancels issued together record each pending URL at most once", async () => {
    const urls = [1, 2, 3].map(
      (n) => `${server.baseUrl}/double-${n}.mp4?run=${RUN}`,
    );
    assert.equal((await api("addToQueue", urls)).data.added, 3);
    const [first, second] = await concurrently("cancelQueue", "cancelQueue");
    assert.equal(first, true);
    assert.equal(second, true);
    for (const [index, rows] of (await rowsFor(urls)).entries()) {
      assert.equal(
        rows.length,
        1,
        `${urls[index]} recorded ${rows.length} rows`,
      );
      assert.equal(rows[0].outcome, "cancelled");
    }
    assert.equal((await api("clearQueue")).ok, true);
  });

  it("clear before cancel leaves no cancelled rows for the removed items", async () => {
    const urls = [1, 2].map(
      (n) => `${server.baseUrl}/cleared-${n}.mp4?run=${RUN}`,
    );
    assert.equal((await api("addToQueue", urls)).data.added, 2);
    assert.equal((await api("clearQueue")).ok, true);
    assert.equal((await api("cancelQueue")).ok, true);
    // clear_queue removes items without an activity record, and cancel finds no
    // Pending item left to record.
    for (const [index, rows] of (await rowsFor(urls)).entries()) {
      assert.equal(
        rows.length,
        0,
        `${urls[index]} recorded ${rows.length} rows`,
      );
    }
  });

  it("a cancel after a new run starts never records the earlier run's items again", async () => {
    const earlier = `${server.baseUrl}/earlier.mp4?run=${RUN}`;
    assert.equal((await api("addToQueue", [earlier])).data.added, 1);
    assert.equal((await api("cancelQueue")).ok, true);
    const [earlierRows] = await rowsFor([earlier]);
    assert.equal(
      earlierRows.length,
      1,
      "the earlier cancel did not record its item",
    );

    const newer = `${server.baseUrl}/run-two.mp4?run=${RUN}`;
    assert.equal((await api("addToQueue", [newer])).data.added, 1);
    assert.equal((await api("startQueue")).ok, true);
    await browser.waitUntil(
      async () =>
        (await api("getQueue")).some(
          (item) => item.url === newer && item.status === "downloading",
        ),
      {
        timeout: 60_000,
        interval: 250,
        timeoutMsg: "the newer run never started",
      },
    );
    assert.equal((await api("cancelQueue")).ok, true);
    await waitForQueueRunnerExit("the newer run did not exit after cancel");
    const [olderAfter, newerAfter] = await rowsFor([earlier, newer]);
    assert.equal(olderAfter.length, 1, "the earlier item was recorded again");
    assert.equal(newerAfter.length, 1, "the newer item was not recorded once");
    assert.equal(newerAfter[0].outcome, "cancelled");
    assert.equal((await api("clearQueue")).ok, true);
  });

  it("a cancel sent right after start spawns no yt-dlp that outlives it", async () => {
    // The Attempt->start window cannot be forced from IPC. Each sample cancels
    // as soon as start returns. The record says how many samples had a yt-dlp
    // request before cancel, so a run that never reached the window is visible.
    const samples = [];
    for (let sample = 0; sample < ATTEMPT_SAMPLES; sample += 1) {
      const url = `${server.baseUrl}/attempt.mp4?sample=${sample}&run=${RUN}`;
      const needle = `/attempt.mp4?sample=${sample}&run=${RUN}`;
      assert.equal((await api("addToQueue", [url])).data.added, 1);
      assert.equal((await api("startQueue")).ok, true);
      const requestsBefore = server.requests.filter(
        (request) => request.path === "/attempt.mp4",
      ).length;
      assert.equal((await api("cancelQueue")).ok, true);
      const cancelledAt = server.requests.filter(
        (request) => request.path === "/attempt.mp4",
      ).length;
      await waitForQueueRunnerExit(`sample ${sample} runner did not exit`);
      await waitForAllTerminal(`sample ${sample} queue did not settle`);
      // A yt-dlp started before the cancel is stopped by it, so none may
      // remain once the runner has exited. The bounded wait covers the
      // watchdog-less group kill.
      await browser.waitUntil(() => processesMatching(needle).length === 0, {
        timeout: 15_000,
        interval: 250,
        timeoutMsg: `yt-dlp for sample ${sample} is still running after cancel: ${processesMatching(needle).join(" | ")}`,
      });
      const requestsAfter = server.requests.filter(
        (request) => request.path === "/attempt.mp4",
      ).length;
      assert.equal(
        requestsAfter,
        cancelledAt,
        `sample ${sample} requested the media after cancel returned`,
      );
      samples.push({ sample, requestedBeforeCancel: requestsBefore > 0 });
      assert.equal((await api("clearQueue")).ok, true);
    }
    // Written to the wdio output so a focused run shows how far the window got.
    console.log(`cancel-records attempt samples: ${JSON.stringify(samples)}`);
  });
});
