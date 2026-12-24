// The notifications Rust sends for a finished manual download and a drained
// queue run, read from the E2E record. Failure inventory: failure-modes.md.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { browser } from "@wdio/globals";
import { api } from "../../helpers/ui.js";
import {
  DATA_DIR,
  baseline,
  cancelRequest,
  clearAll,
  command,
  completion,
  fields,
  newRequestId,
  openClient,
  ready,
  rows,
  settingsPath,
  startClips,
  submit,
  waitForRow,
  writeEvidence,
} from "./support.js";

const NO_REASON = "The download could not be completed.";
const refusalFile = path.join(DATA_DIR ?? "", "e2e-refuse-queue-cancel");

/** The documented rule for a failure body, written independently of Rust. */
const reasonLine = (text) => {
  const line = text
    .split(/\r?\n/)
    .map((part) => part.trim())
    .find(Boolean);
  const characters = [...line];
  return characters.length > 160
    ? `${characters.slice(0, 159).join("").trimEnd()}\u2026`
    : line;
};

const sent = () => command("e2e_notifications");
const since = async (mark) =>
  (await sent())
    .filter((notice) => notice.order > mark)
    .map(({ title, body }) => ({ title, body }));
const mark = async () => (await sent()).at(-1)?.order ?? 0;

/** Exactly these, after any extra one had time to arrive. */
async function expectSent(from, expected, label) {
  await browser.waitUntil(
    async () => (await since(from)).length >= expected.length,
    { timeout: 60_000, timeoutMsg: `${label}: nothing was sent` },
  );
  await browser.pause(1_000);
  assert.deepEqual(await since(from), expected, label);
}

/** A send happens right after the outcome, so a short wait proves silence. */
async function expectSilence(from, label) {
  await browser.pause(1_500);
  assert.deepEqual(await since(from), [], label);
}

const queueDone = (body) => ({ title: "Queue Complete", body });

describe("V5 notifications", () => {
  const checks = [];
  let client;
  let clips;

  const at = (route, marker) => `${clips.baseUrl}/${route}?n=${marker}`;

  const add = async (...urls) => {
    const reply = await api("addToQueue", urls);
    assert.equal(reply.ok, true, JSON.stringify(reply));
    assert.equal(reply.data.added, urls.length, JSON.stringify(reply));
  };
  const start = async () => {
    const reply = await api("startQueue");
    assert.equal(reply.ok, true, JSON.stringify(reply));
  };
  const settled = () =>
    browser.waitUntil(
      async () =>
        (await rows()).every(
          (row) => !["pending", "downloading"].includes(row.status),
        ),
      { timeout: 90_000, timeoutMsg: "the queue never drained" },
    );

  const download = async (url) => {
    const requestId = newRequestId();
    const reply = await submit(client, fields(url), { requestId });
    assert.equal(reply.status, "started", JSON.stringify(reply));
    return completion(requestId);
  };

  before(async () => {
    await ready();
    clips = await startClips();
    client = await openClient();
  });

  beforeEach(async () => {
    fs.rmSync(refusalFile, { force: true });
    await clearAll();
    await baseline(client, { notifications: true });
  });

  afterEach(function () {
    checks.push({
      name: this.currentTest.title,
      passed: this.currentTest.state === "passed",
      sent: null,
    });
  });

  after(async () => {
    checks.push({ name: "record", passed: true, sent: await sent() });
    writeEvidence("submit", "notify-report.json", checks);
    await clearAll();
    await baseline(client, { notifications: false });
    await clips?.close();
  });

  it("notifies once for a saved manual download, naming the file", async () => {
    const from = await mark();
    const done = await download(at("clip.mp4", "saved"));
    assert.equal(done.outcome, "success", JSON.stringify(done));
    await expectSent(
      from,
      [{ title: "Download Complete!", body: `Saved: ${done.filename}` }],
      "manual success",
    );
  });

  it("notifies once with the reason of a failed manual download", async () => {
    const from = await mark();
    const done = await download(at("missing.mp4", "failed"));
    assert.equal(done.outcome, "failed", JSON.stringify(done));
    await expectSent(
      from,
      [{ title: "Download Failed", body: reasonLine(done.error) }],
      "manual failure",
    );
  });

  it("shortens the reason to one line of 160 characters", async () => {
    const failed = (error, statusMessage = "Status line") => ({
      outcome: "failed",
      error,
      statusMessage,
    });
    const wide = "\u00e9\u{1F600}".repeat(100);
    const cases = [
      [failed("x".repeat(160)), "x".repeat(160)],
      [failed("x".repeat(161)), `${"x".repeat(159)}\u2026`],
      [
        failed(`${"a".repeat(158)} ${"b".repeat(9)}`),
        `${"a".repeat(158)}\u2026`,
      ],
      [failed("\n  \r\n  first line  \nsecond line"), "first line"],
      [failed(wide), `${[...wide].slice(0, 159).join("")}\u2026`],
      [failed(""), "Status line"],
      [failed("  \n ", "\n Second status "), "Second status"],
      [failed(undefined), "Status line"],
      [failed("", ""), NO_REASON],
    ];
    for (const [finished, body] of cases) {
      const from = await mark();
      await command("e2e_notifications", { finished });
      assert.deepEqual(
        await since(from),
        [{ title: "Download Failed", body }],
        JSON.stringify(finished),
      );
    }
    for (const [finished, body] of [
      [{ outcome: "success" }, "Your download has finished."],
      [
        { outcome: "success", outputPath: "C:\\Videos\\a clip.mp4" },
        "Saved: a clip.mp4",
      ],
    ]) {
      const from = await mark();
      await command("e2e_notifications", { finished });
      assert.deepEqual(await since(from), [
        { title: "Download Complete!", body },
      ]);
    }
    const from = await mark();
    await command("e2e_notifications", {
      finished: { outcome: "cancelled", error: "kept staging" },
    });
    await expectSilence(from, "cancelled text");
  });

  it("says nothing about a cancelled manual download", async () => {
    const from = await mark();
    const requestId = newRequestId();
    await submit(client, fields(at("slow.mp4", "cancel")), { requestId });
    await cancelRequest(requestId);
    assert.equal((await completion(requestId)).outcome, "cancelled");
    await expectSilence(from, "cancelled download");
  });

  it("sends nothing while the setting is off", async () => {
    await client.save({ notifications: false });
    const from = await mark();
    await download(at("clip.mp4", "off"));
    await download(at("missing.mp4", "off"));
    await add(at("clip.mp4", "off-queue"));
    await start();
    await settled();
    await expectSilence(from, "setting off");
  });

  it("notifies once when a run drains, counting only that run", async () => {
    let from = await mark();
    await add(
      at("clip.mp4", "one"),
      at("missing.mp4", "two"),
      at("clip.mp4", "three"),
    );
    await start();
    await settled();
    await expectSent(from, [queueDone("2 completed, 1 failed.")], "first run");

    from = await mark();
    await add(at("clip.mp4", "four"));
    await start();
    await settled();
    await expectSent(from, [queueDone("1 completed, 0 failed.")], "second run");
  });

  it("counts an item retried inside a run once", async () => {
    const from = await mark();
    const missing = at("missing.mp4", "retried");
    await add(missing, at("medium.mp4", "retried"));
    await start();
    await waitForRow(at("medium.mp4", "retried"), "downloading");
    const failed = (await rows()).find((row) => row.url === missing);
    assert.equal(failed.status, "failed", JSON.stringify(failed));
    assert.equal((await api("retryQueueItem", failed.id)).ok, true);
    await settled();
    await expectSent(from, [queueDone("1 completed, 1 failed.")], "retry");
  });

  it("stays silent for a cancelled run", async () => {
    const from = await mark();
    await add(at("clip.mp4", "c-done"), at("slow.mp4", "c-active"));
    await start();
    await waitForRow(at("slow.mp4", "c-active"), "downloading");
    assert.equal((await api("cancelQueue")).ok, true);
    await settled();
    await expectSilence(from, "cancelled run");
  });

  it("stays silent for a cleared run", async () => {
    const from = await mark();
    await add(at("clip.mp4", "x-done"), at("slow.mp4", "x-active"));
    await start();
    await waitForRow(at("slow.mp4", "x-active"), "downloading");
    assert.equal((await api("clearQueue")).ok, true);
    await expectSilence(from, "cleared run");
  });

  it("stays silent for a stopped run", async () => {
    const from = await mark();
    const active = at("slow.mp4", "s-active");
    await add(at("clip.mp4", "s-done"), active);
    await start();
    await waitForRow(active, "downloading");
    // Runs the real shutdown steps, which stop the queue, and keeps the app.
    await command("e2e_updater_install_probe");
    await waitForRow(active, "pending");
    await expectSilence(from, "stopped run");
  });

  it("stays silent for a paused run and drops its outcomes", async () => {
    const first = at("medium.mp4", "p-first");
    const second = at("clip.mp4", "p-second");
    const from = await mark();
    await add(first, second);
    await start();
    await waitForRow(first, "downloading");
    const saved = fs.readFileSync(settingsPath, "utf8");
    try {
      // Unreadable settings pause the run before the next item.
      fs.writeFileSync(settingsPath, "{ damaged");
      await waitForRow(first, "completed");
      await browser.pause(1_000);
      await waitForRow(second, "pending");
    } finally {
      fs.writeFileSync(settingsPath, saved);
    }
    await expectSilence(from, "paused run");
    await start();
    await settled();
    await expectSent(from, [queueDone("1 completed, 0 failed.")], "resumed");
  });

  it("still notifies after a refused cancel", async () => {
    const active = at("medium.mp4", "refused");
    const from = await mark();
    await add(active);
    await start();
    await waitForRow(active, "downloading");
    fs.writeFileSync(refusalFile, "");
    const reply = await api("cancelQueue");
    assert.equal(reply.ok, false, JSON.stringify(reply));
    await settled();
    await expectSent(from, [queueDone("1 completed, 0 failed.")], "refused");
  });
});
