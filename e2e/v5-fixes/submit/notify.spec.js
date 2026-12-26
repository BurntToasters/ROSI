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
  saveSeam,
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
    const reply = await api("startQueue", client.ticket());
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

  it("redacts source queries before clipping a failure notification", async () => {
    const url = at("page.html", "private-source-query");
    const from = await mark();
    const done = await download(url);
    assert.equal(done.outcome, "failed");
    assert.equal(done.request.url, url);
    assert.match(done.error, /private-source-query/);
    const sanitized = done.error.replace(
      "?n=private-source-query",
      "?<redacted>",
    );
    await expectSent(
      from,
      [{ title: "Download Failed", body: reasonLine(sanitized) }],
      "query redaction",
    );
  });

  it("drops split URL tokens in the helper line and stderr tail buffers", async () => {
    const extra = path.join(DATA_DIR, "e2e-stderr-suffix");
    const url = at("page.html", "long-diagnostics");
    const marker = "PRIVATE_DIAGNOSTIC_SUFFIX";
    const diagnostics = [
      "",
      ...Array(5).fill(
        `ERROR: https://example.invalid/a?${"d".repeat(27000)}${marker}`,
      ),
      `ERROR: Clipped https://example.invalid/b?${"x".repeat(41000)}${marker} still visible`,
      "",
    ].join("\n");
    fs.writeFileSync(extra, diagnostics);
    try {
      const from = await mark();
      const done = await download(url);
      assert.equal(done.outcome, "failed");
      assert.match(done.error, /Clipped.*truncated.*still visible/);
      await expectSent(
        from,
        [{ title: "Download Failed", body: reasonLine(done.error) }],
        "safe retained error",
      );
      fs.writeFileSync(extra, diagnostics);
      await add(url);
      await start();
      await settled();
      const report = await api("queueItemReport", (await rows())[0].id);
      assert.equal(report.ok, true);
      const consoleSafe = await browser.execute((secret) => {
        const output = document.getElementById("output").textContent;
        return output.includes("still visible") && !output.includes(secret);
      }, marker);
      assert.ok(consoleSafe);
      const log = fs.readFileSync(
        path.join(DATA_DIR, "logs", "rosi.log"),
        "utf8",
      );
      for (const text of [report.data, log]) {
        assert.ok(text.includes("still visible"));
        assert.equal(text.includes(marker), false);
      }
      await expectSent(
        from,
        [
          { title: "Download Failed", body: reasonLine(done.error) },
          queueDone("0 completed, 1 failed."),
        ],
        "clipped queue error",
      );
    } finally {
      fs.rmSync(extra, { force: true });
    }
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
      [
        failed(`Link https://host.invalid/?private=${"x".repeat(200)} end`),
        "Link https://host.invalid/?<redacted> end",
      ],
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

  it("requires readable, confirmed settings at manual and final queue completion", async () => {
    await client.save({ notifications: false });
    const saved = fs.readFileSync(settingsPath);
    const from = await mark();
    try {
      for (const owner of ["manual", "queue"]) {
        const url = at("medium.mp4", owner);
        const requestId = newRequestId();
        if (owner === "manual") {
          assert.equal(
            (await submit(client, fields(url), { requestId })).status,
            "started",
          );
        } else {
          await add(url);
          await start();
          await waitForRow(url, "downloading");
        }
        fs.writeFileSync(settingsPath, "{damaged");
        if (owner === "manual")
          assert.equal((await completion(requestId)).outcome, "success");
        else await settled();
        await expectSilence(from, owner);
        fs.writeFileSync(settingsPath, saved);
      }
      for (const text of [
        "{damaged",
        "{}",
        '{"notifications":"true"}',
        '{"settingsVersion":999,"notifications":true}',
        null,
      ]) {
        if (text === null) fs.rmSync(settingsPath);
        else fs.writeFileSync(settingsPath, text);
        await command("e2e_notifications", {
          finished: { outcome: "failed", error: "failure" },
        });
      }
      fs.mkdirSync(settingsPath);
      await command("e2e_notifications", {
        finished: { outcome: "failed", error: "failure" },
      });
      assert.deepEqual(await since(from), []);
    } finally {
      if (fs.statSync(settingsPath, { throwIfNoEntry: false })?.isDirectory())
        fs.rmdirSync(settingsPath);
      fs.writeFileSync(settingsPath, saved);
    }
  });

  it("uses the latest valid notification toggle during a transfer", async () => {
    for (const notifications of [false, true]) {
      const requestId = newRequestId();
      const from = await mark();
      await submit(client, fields(at("medium.mp4", String(notifications))), {
        requestId,
      });
      await client.save({ notifications });
      const done = await completion(requestId);
      assert.equal(done.outcome, "success");
      if (!notifications) await expectSilence(from, "toggled off");
      else
        await expectSent(
          from,
          [{ title: "Download Complete!", body: `Saved: ${done.filename}` }],
          "toggled on",
        );
    }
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

  it("retires removed IDs without losing results between items", async () => {
    const from = await mark();
    const hold = path.join(DATA_DIR, "e2e-hold-after-queue-item");
    const first = at("clip.mp4", "retired");
    const second = at("medium.mp4", "retired");
    await add(first, second);
    fs.writeFileSync(hold, "");
    try {
      await start();
      await waitForRow(first, "completed");
      const snapshot = await api("getQueueSnapshot");
      assert.equal(snapshot.running, true);
      assert.equal(snapshot.liveOutcomeCount, 1);
      assert.equal(snapshot.items[1].status, "pending");
      await browser.waitUntil(
        () =>
          browser.execute(
            () =>
              document.getElementById("startQueueBtn").disabled &&
              !document.getElementById("cancelQueueBtn").disabled &&
              !!document.querySelector(".queue-item.queue-completed"),
          ),
        {
          timeout: 10_000,
          timeoutMsg: "queue controls became idle between items",
        },
      );
      assert.equal(
        (await api("removeFromQueue", snapshot.items[0].id)).ok,
        true,
      );
      assert.equal((await api("getQueueSnapshot")).liveOutcomeCount, 0);
      await add(at("clip.mp4", "refill"));
    } finally {
      fs.rmSync(hold, { force: true });
    }
    await waitForRow(second, "downloading");
    const last = at("medium.mp4", "refill");
    await add(last);
    await waitForRow(last, "downloading");
    assert.equal((await api("clearFinishedQueue")).data.removed, 2);
    assert.equal((await api("getQueueSnapshot")).liveOutcomeCount, 0);
    await settled();
    await expectSent(from, [queueDone("4 completed, 0 failed.")], "retirement");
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

  for (const change of [
    "damaged",
    "future",
    "external",
    "failed",
    "refused",
    "accepted",
  ]) {
    it(`checks the next row after a ${change} settings change`, async () => {
      const first = at("medium.mp4", "p-first");
      const second = at("clip.mp4", "p-second");
      const from = await mark();
      const proxy = await startClips();
      const count = (server) =>
        server.requests.filter((r) => r.path === "/clip.mp4").length;
      const before = count(clips);
      const saved = fs.readFileSync(settingsPath, "utf8");
      try {
        await add(first, second);
        const id = (await rows())[1].id;
        await start();
        await waitForRow(first, "downloading");
        const patch = { upstreamProxy: proxy.baseUrl };
        if (change === "failed" || change === "refused") {
          if (change === "failed")
            fs.writeFileSync(saveSeam, JSON.stringify({ fail: true }));
          const reply = await client.send({
            type: "patch",
            patch:
              change === "failed" ? patch : { upstreamProxy: "not a proxy" },
          });
          if (change === "failed") assert.equal(reply.ok, false);
          else assert.equal(reply.data.rejected[0].key, "upstreamProxy");
        } else if (change === "accepted") {
          await client.save(patch);
        } else {
          const edit = change === "future" ? { settingsVersion: 999 } : patch;
          fs.writeFileSync(
            settingsPath,
            change === "damaged"
              ? "{ damaged"
              : JSON.stringify({ ...JSON.parse(saved), ...edit }),
          );
        }
        await waitForRow(first, "completed");
        await browser.waitUntil(
          async () => !(await api("getQueueSnapshot")).running,
          { timeout: 60_000, timeoutMsg: "queue did not pause or drain" },
        );
        const snapshot = await api("getQueueSnapshot");
        assert.equal(snapshot.items[1].id, id);
        assert.equal(count(clips), before);
        checks.push({
          name: change,
          passed: true,
          direct: count(clips) - before,
          proxy: count(proxy),
          id,
        });
        if (change === "accepted") {
          assert.equal(snapshot.items[1].status, "completed");
          assert.ok(count(proxy) > 0);
          await expectSent(from, [queueDone("2 completed, 0 failed.")], change);
          return;
        }
        assert.equal(count(proxy), 0);
        assert.equal(snapshot.items[1].status, "pending");
        assert.match(snapshot.pauseReason, /settings/i);
        await browser.waitUntil(() =>
          browser.execute(() =>
            /paused.*settings/i.test(
              document.getElementById("queueStatusMessage").textContent,
            ),
          ),
        );
        await expectSilence(from, "paused run");
      } finally {
        fs.writeFileSync(settingsPath, saved);
        await client.save({
          upstreamProxy: "",
          theme: JSON.parse(saved).theme === "dark" ? "light" : "dark",
        });
        await proxy.close();
      }
      await start();
      await settled();
      await expectSent(from, [queueDone("1 completed, 0 failed.")], "resumed");
    });
  }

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
