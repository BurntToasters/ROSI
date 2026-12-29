// Activity rows, the queue item report, app info and the ticketed queue start.
// Failure inventory: failure-modes.md.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { browser } from "@wdio/globals";
import { api } from "../../helpers/ui.js";
import {
  DATA_DIR,
  DOWNLOADS,
  PRIVACY,
  activityPath,
  baseline,
  clearAll,
  command,
  completion,
  fields,
  newRequestId,
  openClient,
  ready,
  rows,
  startClips,
  submit,
  waitForRow,
  writeEvidence,
} from "./support.js";

const file = (name) => path.join(DOWNLOADS, name);

const stored = (id, values = {}) => ({
  id,
  owner: "manual",
  outcome: "failed",
  statusMessage: "Download failed.",
  url: `https://media.example/watch/${id}`,
  request: { outputPath: DOWNLOADS },
  startedAt: 1_000,
  completedAt: 2_000,
  ...values,
});

const snapshot = async () => {
  const reply = await api("getDownloadActivity");
  assert.equal(reply.ok, true, JSON.stringify(reply));
  return reply.data;
};

/** Records completions and returns their rows by ID. */
async function record(records) {
  assert.equal(
    await command("e2e_record_activity", { records }),
    records.length,
    "a record was refused",
  );
  const { entries, rows: drawn } = await snapshot();
  assert.deepEqual(
    drawn.map((row) => row.id),
    entries.map((entry) => entry.id),
  );
  return Object.fromEntries(drawn.map((row) => [row.id, row]));
}

describe("V5 activity rows and app facts", () => {
  const checks = [];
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

  afterEach(function () {
    checks.push({
      name: this.currentTest.title,
      passed: this.currentTest.state === "passed",
    });
  });

  after(async () => {
    writeEvidence("submit", "rows-report.json", checks);
    await clearAll();
    await baseline(client);
    await clips?.close();
  });

  it("gives one row per record with class, counts and reveal path", async () => {
    const drawn = await record([
      stored("saved", {
        outcome: "success",
        outputPath: file("a.mp4"),
        outputPaths: [file("a.mp4")],
        profile: "audio",
        presetName: "Mine",
        sizeBytes: 1234,
      }),
      stored("partial", {
        outputPath: file("original.mp4"),
        outputPaths: [file("ok.mp4"), file("original.mp4")],
        failedPaths: [file("original.mp4")],
      }),
      stored("retained", {
        outputPaths: [file("kept.mp4")],
        failedPaths: [file("kept.mp4")],
      }),
      stored("no-set", { outputPath: file("lone.mp4") }),
      stored("many", {
        outcome: "success",
        outputPaths: [file("one.mp4"), file("two.mp4")],
      }),
      stored("stopped", { outcome: "cancelled" }),
    ]);

    assert.deepEqual(drawn.saved, {
      id: "saved",
      class: "success",
      title: "a.mp4",
      host: "media.example",
      profile: "audio",
      presetName: "Mine",
      sizeBytes: 1234,
      savedCount: 1,
      failedCount: 0,
      revealPath: file("a.mp4"),
      url: "https://media.example/watch/saved",
      error: null,
      errorKind: null,
      completedAt: 2_000,
      playlistRefused: false,
      canReplay: true,
    });
    const facts = (id) => {
      const row = drawn[id];
      return [row.class, row.savedCount, row.failedCount, row.revealPath];
    };
    assert.deepEqual(facts("partial"), ["partial", 1, 1, file("ok.mp4")]);
    assert.deepEqual(facts("retained"), ["failed", 0, 1, null]);
    assert.deepEqual(facts("no-set"), ["failed", 1, 0, null]);
    assert.deepEqual(facts("many"), ["success", 2, 0, file("one.mp4")]);
    assert.deepEqual(facts("stopped"), ["cancelled", 0, 0, null]);
    assert.equal(drawn.stopped.error, null);
  });

  it("counts both files of each conversion before trimming Activity paths", async () => {
    for (const inputs of [5000, 5001]) {
      const outputs = Array.from({ length: inputs }, (_, i) => [
        file(`${i}.mkv`),
        file(`${i}.mp4`),
      ]).flat();
      const id = `pairs-${inputs}`;
      const start = performance.now();
      const drawn = await record([
        stored(id, {
          outcome: "success",
          outputPaths: outputs,
          outputPath: outputs.at(-1),
        }),
      ]);
      assert.equal(drawn[id].savedCount, outputs.length);
      assert.equal(drawn[id].revealPath, outputs.at(-1));
      const item = JSON.parse(fs.readFileSync(activityPath, "utf8")).items[0];
      assert.ok(item.outputPaths.length <= 10000);
      if (inputs > 5000) assert.equal(item.savedCount, outputs.length);
      await clearAll();
      const reread = await record([item]);
      assert.equal(reread[id].savedCount, outputs.length);
      checks.push({
        inputs,
        outputs: outputs.length,
        retainedPaths: item.outputPaths.length,
        elapsedMs: performance.now() - start,
      });
      await clearAll();
    }
  });

  it("keeps saved totals when one Activity record exceeds the file budget", async () => {
    const record = stored("compact-record", { outcome: "success" });
    const count = await browser.executeAsync(
      (entry, separator, done) => {
        const folder =
          entry.request.outputPath +
          separator +
          ("segment".repeat(25) + separator).repeat(10);
        entry.outputPaths = Array.from(
          { length: 10000 },
          (_, i) => folder + i + ".mp4",
        );
        window.__TAURI__.core
          .invoke("e2e_record_activity", { records: [entry] })
          .then(done, (error) => done(String(error)));
      },
      record,
      path.sep,
    );
    assert.equal(count, 1);
    const saved = JSON.parse(fs.readFileSync(activityPath, "utf8")).items[0];
    assert.equal(saved.outputPaths.length, 16);
    assert.equal(saved.savedCount, 10000);
    assert.equal((await snapshot()).rows[0].savedCount, 10000);
  });

  it("falls back from file name to URL path to host for the title", async () => {
    const drawn = await record([
      stored("encoded", {
        url: "https://media.example/dir/caf%C3%A9%20one/?q=secret#part",
      }),
      stored("bad-escape", { url: "https://media.example/bad%FF" }),
      stored("root", { url: "https://media.example/" }),
    ]);
    const facts = (id) => [drawn[id].title, drawn[id].host];
    assert.deepEqual(facts("encoded"), ["caf\u00e9 one", "media.example"]);
    assert.deepEqual(facts("bad-escape"), ["bad%FF", "media.example"]);
    assert.deepEqual(facts("root"), ["media.example", null]);
  });

  it("names an error kind only for yt-dlp's forms", async () => {
    const cases = [
      ["forbidden", "ERROR: HTTP Error 403: Forbidden", "forbidden"],
      ["not-found", "HTTPError 404", "notFound"],
      ["limited", "got http error429 back", "rateLimited"],
      ["unsupported", "ERROR: Unsupported URL: x", "unsupportedUrl"],
      ["both", "HTTP Error 404 then HTTP Error 403", "forbidden"],
      ["bare", "Error 403 in file 4040", null],
      ["longer", "HTTP Error 4040", null],
      ["joined", "xHTTP Error 404", null],
    ];
    const drawn = await record(
      cases.map(([id, error]) => stored(id, { error })),
    );
    for (const [id, error, kind] of cases) {
      assert.equal(drawn[id].errorKind, kind, error);
      assert.equal(drawn[id].error, error);
    }
  });

  it("classifies real downloads and sends rows with the change event", async () => {
    await browser.executeAsync((done) => {
      window.__rowEvents = [];
      window.__TAURI__.event
        .listen("download-activity-update", (event) =>
          window.__rowEvents.push(event.payload.rows?.length ?? -1),
        )
        .then(() => done());
    });
    const run = async (url) => {
      const requestId = newRequestId();
      await submit(client, fields(url), { requestId });
      return completion(requestId);
    };
    const saved = await run(`${clips.baseUrl}/clip.mp4?r=saved`);
    const missing = await run(`${clips.baseUrl}/missing.mp4?r=missing`);
    const page = await run(`${clips.baseUrl}/page.html?r=page`);

    const { rows: drawn } = await snapshot();
    const row = (done) => drawn.find((candidate) => candidate.id === done.id);
    assert.equal(row(saved).class, "success");
    assert.equal(row(saved).title, saved.filename);
    assert.equal(row(saved).revealPath, saved.outputPath);
    assert.equal(row(missing).class, "failed");
    assert.equal(row(missing).title, "missing.mp4");
    assert.equal(row(missing).host, "127.0.0.1");
    assert.equal(row(missing).errorKind, "notFound", row(missing).error);
    assert.equal(row(page).errorKind, "unsupportedUrl", row(page).error);
    const counts = await browser.execute(() => window.__rowEvents);
    assert.deepEqual(counts, [1, 2, 3]);
  });

  it("reports a queue item with its links redacted", async () => {
    // A queued link keeps its query; its fragment is dropped on the way in.
    const secret = "?token=TOKENSECRET";
    const clip = `${clips.baseUrl}/clip.mp4${secret}`;
    const page = `${clips.baseUrl}/page.html${secret}`;
    const added = await api("addToQueue", [clip, page]);
    assert.equal(added.data?.added, 2, JSON.stringify(added));
    const report = async (id) => {
      const reply = await api("queueItemReport", id);
      assert.equal(reply.ok, true, JSON.stringify(reply));
      assert.doesNotMatch(reply.data, /SECRET/);
      return reply.data.split("\n");
    };
    const redacted = (route) => `URL: ${clips.baseUrl}/${route}?<redacted>`;
    let [first, second] = await rows();
    assert.deepEqual(await report(first.id), [
      redacted("clip.mp4"),
      "Status: pending",
    ]);

    assert.equal((await api("startQueue")).ok, true);
    await waitForRow(second.url, "failed");
    [first, second] = await rows();
    assert.deepEqual(await report(first.id), [
      redacted("clip.mp4"),
      "Status: completed",
      `File: ${first.filename}`,
    ]);
    const failed = await report(second.id);
    assert.deepEqual(failed.slice(0, 2), [
      redacted("page.html"),
      "Status: failed",
    ]);
    assert.match(failed.join("\n"), /\nError: .*\?<redacted>/);

    const unknown = await api("queueItemReport", "no-such-item");
    assert.equal(unknown.ok, false, JSON.stringify(unknown));
    assert.equal(unknown.error.code, "NOT_AVAILABLE");
    assert.equal(unknown.error.message, "Queue item not found.");
  });

  it("describes this build", async () => {
    const { version } = JSON.parse(
      fs.readFileSync(
        new URL("../../../package.json", import.meta.url),
        "utf8",
      ),
    );
    const info = await api("getAppInfo");
    assert.deepEqual(info, {
      version,
      isBeta: /-(alpha|beta|rc)/i.test(version),
      channel: "github",
      platform: process.platform,
      flatpak: false,
      packaged: false,
    });
  });

  it("starts the queue only with settings the ticket still names", async () => {
    const url = `${clips.baseUrl}/clip.mp4?r=ticket`;
    assert.equal((await api("addToQueue", [url])).data?.added, 1);
    const refused = async (ticket, message) => {
      const reply = await api("startQueue", ticket);
      assert.equal(reply.ok, false, JSON.stringify(reply));
      assert.equal(reply.error.details, "settings", JSON.stringify(reply));
      if (message) assert.match(reply.error.message, message);
      assert.equal((await rows())[0].status, "pending");
    };

    const older = client.ticket();
    client = await openClient();
    await refused(older);
    const beforeProxyEdit = client.ticket();
    // Only a refused, failed or outside privacy change makes a ticket stale.
    const edited = await client.send({
      type: "patch",
      patch: { upstreamProxy: "http://user:pass@127.0.0.1:8080" },
    });
    assert.equal(edited.ok, true, JSON.stringify(edited));
    assert.deepEqual(
      edited.data.rejected.map((entry) => entry.key),
      ["upstreamProxy"],
    );
    await refused(beforeProxyEdit, PRIVACY);

    assert.equal((await api("startQueue", client.ticket())).ok, true);
    await waitForRow(url, "completed");
    const next = `${clips.baseUrl}/clip.mp4?r=no-ticket`;
    assert.equal((await api("addToQueue", [next])).data?.added, 1);
    assert.equal((await api("startQueue")).ok, true);
    await waitForRow(next, "completed");
  });

  it("uses browser access only when the saved and current choices agree", async () => {
    // The native recorder strips the flag before spawning yt-dlp. The only
    // evidence retained is whether that flag was selected.
    const capture = path.join(DATA_DIR, "e2e-capture-browser-flag");
    const log = [];
    const captured = (expected) => {
      const value = JSON.parse(fs.readFileSync(capture, "utf8"));
      log.push(value);
      assert.equal(value, expected);
      fs.writeFileSync(capture, "");
    };
    const url = `${clips.baseUrl}/missing.mp4?browser`;
    const queue = async () => {
      const result = await submit(client, fields(url), { action: "queue" });
      assert.equal(result.status, "queued");
    };
    const run = async (enabled) => {
      const result = await api("startQueue", client.ticket());
      assert.equal(result.ok, true, JSON.stringify(result));
      await waitForRow(url, "failed");
      captured(enabled);
    };
    fs.writeFileSync(capture, "");
    try {
      await client.save({ hookBrowser: true, browserChoice: "firefox" });
      await queue();
      await run(true);
      const [{ id }] = await rows();
      await browser.waitUntil(
        async () => (await snapshot()).entries.length === 1,
      );
      const [record] = (await snapshot()).entries;
      assert.equal(record.request.hookBrowser, true);
      await client.save({ hookBrowser: false });
      await client.setProfile("compatible");
      assert.equal((await api("retryQueueItem", id)).ok, true);
      await run(false);
      const replay = async () => {
        const requestId = newRequestId();
        const result = await submit(
          client,
          { kind: "activity", id: record.id },
          { requestId },
        );
        assert.equal(result.status, "started");
        const done = await completion(requestId);
        assert.equal(done.request.profile, "best-video");
        captured(false);
      };
      await replay();
      await api("clearQueue");
      await queue();
      await client.save({ hookBrowser: true });
      await run(false);
      if (process.platform !== "win32") {
        await api("clearQueue");
        await queue();
        await client.save({ browserChoice: "brave" });
        await run(false);
        await replay();
      }
      checks.push({ name: "browser flags", passed: true, present: log });
    } finally {
      fs.rmSync(capture, { force: true });
      await client.save({ hookBrowser: false });
    }
  });

  it("replays immediately after a stored custom FFmpeg disappears", async () => {
    const directory = fs.mkdtempSync(path.join(DOWNLOADS, "replay-ffmpeg-"));
    const tool = path.join(directory, "ffmpeg");
    fs.mkdirSync(tool);
    // This empty directory is accepted as a saved choice. The runtime
    // falls back to its bundled tool, and the completion retains the choice.
    try {
      await client.save({ ffmpegPath: tool });
      const requestId = newRequestId();
      const first = await submit(
        client,
        fields(`${clips.baseUrl}/clip.mp4?ffmpeg`),
        { requestId },
      );
      assert.equal(first.status, "started");
      const done = await completion(requestId);
      assert.equal(done.outcome, "success");
      assert.equal(done.request.ffmpegPath, tool);
      fs.rmdirSync(tool);
      await client.save({ ffmpegPath: "" });
      const again = newRequestId();
      const replay = await submit(
        client,
        { kind: "activity", id: done.id },
        { requestId: again },
      );
      assert.equal(replay.status, "started", JSON.stringify(replay));
      const result = await completion(again);
      assert.equal(result.outcome, "success");
      assert.equal(result.request.ffmpegPath, "");
      assert.equal(result.request.outputPath, done.request.outputPath);
      assert.equal(result.request.profile, done.request.profile);
    } finally {
      await client.save({ ffmpegPath: "" });
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });
});
