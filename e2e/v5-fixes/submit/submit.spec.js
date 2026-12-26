// The submit path's refusals, links, screen choices and presets, driven through
// the real commands. Failure inventory: failure-modes.md. Queue rows show the
// request each link would run without fetching anything.
import assert from "node:assert/strict";
import fs from "node:fs";
import { browser } from "@wdio/globals";
import { api } from "../../helpers/ui.js";
import {
  startMediaServer,
  deterministicBytes,
} from "../../helpers/media-server.js";
import { waitForNoProcess } from "../../helpers/host.js";
import {
  PRESET_MESSAGE,
  PRIVACY,
  activity,
  baseline,
  clearAll,
  completion,
  fields,
  link,
  newRequestId,
  nothingHappened,
  openClient,
  ready,
  rows,
  settingsPath,
  startClips,
  submit,
  waitForRow,
} from "./support.js";

const EMPTY = "Please enter a video URL.";
const BAD_URL = "Please enter a valid URL starting with http:// or https://";
const NO_LINKS = "No valid http or https links were found.";
const NO_FORMAT =
  "Choose a video or audio quality first. Use Check Available Formats, then select one.";
const RANGE =
  "Enter a playlist range using whole numbers from 1 to 10000, with the first value no larger than the second.";
const QUEUE_RUNNING =
  "A queue download is running. Download this link after the queue finishes.";
const DOWNLOAD_RUNNING = "Wait for the current download to finish first.";

const CUSTOM = {
  id: "submit-custom",
  name: "Submit custom",
  profile: "custom",
  videoFormat: "137",
  audioFormatId: "140",
  writeSubtitles: true,
  playlist: { mode: "all" },
};
const BARE = { id: "submit-bare", name: "Submit bare", profile: "custom" };
const AUDIO = { id: "submit-audio", name: "Submit audio", profile: "audio" };

const listed = (video, audio) => ({
  listed: true,
  ...(video ? { video } : {}),
  ...(audio ? { audio } : {}),
});
const range = (start, end) => ({ mode: "range", start, end });

describe("V5 submit path", () => {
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

  const refused = async (source, code, message, options) => {
    const reply = await submit(client, source, options);
    assert.equal(reply.status, "refused", JSON.stringify(reply));
    assert.equal(reply.code, code, JSON.stringify(reply));
    if (message instanceof RegExp) assert.match(reply.message, message);
    else if (message !== undefined) assert.equal(reply.message, message);
    return reply;
  };

  /** Queues one link and returns the request its row stores. */
  const queuedRequest = async (name, extra = {}) => {
    const url = link(name);
    const reply = await submit(client, fields(url, extra), {
      action: "queue",
    });
    assert.deepEqual(reply, {
      status: "queued",
      added: 1,
      skipped: 0,
      rejected: 0,
    });
    return (await rows()).find((row) => row.url === url).request;
  };

  const describeFields = async (source) => {
    const reply = await api("describeSubmission", source);
    assert.equal(reply.ok, true, JSON.stringify(reply));
    return reply.data;
  };

  it("answers only a malformed payload with an IPC error", async () => {
    const good = {
      requestId: newRequestId(),
      source: fields(link("shape")),
      action: "download",
      ticket: client.ticket(),
    };
    const bad = [
      { requestId: "" },
      { requestId: "has space" },
      { requestId: "x".repeat(65) },
      { requestId: 7 },
      { source: { kind: "nope" } },
      { source: { kind: "fields" } },
      { source: { kind: "activity" } },
      { action: "later" },
      { ticket: {} },
      { source: { kind: "activity", id: "any" }, action: "queue" },
    ];
    for (const change of bad) {
      const reply = await api("submitDownload", { ...good, ...change });
      assert.equal(reply.ok, false, JSON.stringify({ change, reply }));
      assert.equal(reply.error.code, "VALIDATION_ERROR");
    }
    const described = await api("describeSubmission", {
      kind: "activity",
      id: "any",
    });
    assert.equal(described.ok, false, JSON.stringify(described));
    await nothingHappened("malformed payloads");
  });

  it("requires both reorder fields and returns a null unit result", async () => {
    await queuedRequest("first");
    await queuedRequest("second");
    const [first, second] = await rows();
    for (const request of [{ id: second.id }, { direction: "up" }, {}]) {
      const result = await api("reorderQueueItem", request);
      assert.equal(result.ok, false);
      assert.equal(result.error.code, "VALIDATION_ERROR");
    }
    assert.equal((await rows())[0].id, first.id);
    const result = await api("reorderQueueItem", {
      id: second.id,
      direction: "up",
    });
    assert.deepEqual(result, { ok: true, data: null });
    assert.equal((await rows())[0].id, second.id);
  });

  it("refuses a ticket that the settings barrier refuses", async () => {
    const url = link("ticket");
    const stale = {
      ...client,
      ticket: () => ({ ...client.ticket(), clientId: 999_999 }),
    };
    const reply = await submit(stale, fields(url), { action: "queue" });
    assert.equal(reply.code, "settings", JSON.stringify(reply));
    assert.match(reply.message, /earlier window/);
    const moved = {
      ...client,
      ticket: () => ({ ...client.ticket(), privacyEpoch: client.epoch + 1 }),
    };
    const privacy = await submit(moved, fields(url));
    assert.equal(privacy.code, "settings", JSON.stringify(privacy));
    assert.match(privacy.message, PRIVACY);
    await nothingHappened("refused tickets");
  });

  it("refuses empty text, bad links and a paste with no usable link", async () => {
    await refused(fields("   "), "empty", EMPTY);
    await refused(fields("ftp://example.com/v"), "url", BAD_URL);
    await refused(fields("http://192.168.0.1/v"), "url", BAD_URL);
    await refused(fields("just words"), "url", BAD_URL);
    const add = { action: "queue" };
    await refused(fields("just words"), "links", NO_LINKS, add);
    await refused(
      fields("http://192.168.0.1/a plain"),
      "links",
      `${NO_LINKS} 1 ignored as invalid.`,
      add,
    );
    // Two typed links make it a queue add although neither is usable.
    await refused(
      fields("http://192.168.0.1/a http://192.168.0.2/b"),
      "links",
      `${NO_LINKS} 2 ignored as invalid.`,
    );
    await refused(
      fields(`https://example.com/${"a".repeat(256 * 1024)}`),
      "links",
      "Pasted links must not exceed 256 KiB.",
    );
    await nothingHappened("links and URLs");
  });

  it("refuses an invalid playlist range only where the range applies", async () => {
    const url = link("range");
    for (const playlist of [
      range(3, 1),
      range(0, 2),
      range(1.5, 2),
      range(1, 10_001),
      { mode: "range", start: 1 },
    ]) {
      await refused(fields(url, { playlist }), "playlist", RANGE);
      await refused(fields(url, { playlist }), "playlist", RANGE, {
        action: "queue",
      });
    }
    await nothingHappened("invalid ranges");
    const other = await queuedRequest("range-other", {
      mainUrl: url,
      playlist: range(3, 1),
    });
    assert.deepEqual(other.playlist, { mode: "current" });
  });

  it("refuses a preset that is not saved", async () => {
    const source = fields(link("gone"), { presetId: "submit-gone" });
    await refused(source, "preset", PRESET_MESSAGE);
    await refused(source, "preset", PRESET_MESSAGE, { action: "queue" });
    const described = await api("describeSubmission", source);
    assert.equal(described.ok, false, JSON.stringify(described));
    assert.equal(described.error.message, PRESET_MESSAGE);
    await nothingHappened("missing preset");
  });

  it("waits for a format in Custom mode, for downloads only", async () => {
    await client.save({ downloadPresets: [BARE, CUSTOM] });
    const url = link("format");
    // An unapplied custom preset does not wait for pickers that are hidden.
    const hidden = fields(url, { presetId: BARE.id });
    assert.equal((await describeFields(hidden)).needsFormat, false);
    await client.setProfile("custom");
    await refused(fields(url), "format", NO_FORMAT);
    await refused(fields(url, { formats: listed() }), "format", NO_FORMAT);
    await refused(hidden, "format", NO_FORMAT);
    assert.equal((await describeFields(fields(url))).needsFormat, true);
    assert.equal(
      (await describeFields(fields(url, { presetId: CUSTOM.id }))).needsFormat,
      false,
    );
    await nothingHappened("format refusals");
    // A queue add is never refused for it.
    const request = await queuedRequest("format-queued");
    assert.equal(request.videoFormat, undefined);
    assert.equal(request.audioFormat, undefined);
  });

  it("applies screen formats only in Custom mode with listed pickers", async () => {
    const url = link("screen");
    const chosen = { formats: listed("22", "251") };
    let request = (await describeFields(fields(url, chosen))).request;
    assert.equal(request.videoFormat, undefined, "outside Custom mode");
    assert.equal(request.audioFormat, undefined, "outside Custom mode");
    await client.setProfile("custom");
    request = (await describeFields(fields(url, chosen))).request;
    assert.equal(request.videoFormat, "22");
    assert.equal(request.audioFormat, "251");
    request = (
      await describeFields(
        fields(url, { formats: { listed: false, video: "22" } }),
      )
    ).request;
    assert.equal(request.videoFormat, undefined, "pickers list nothing");
    request = (
      await describeFields(
        fields(url, { ...chosen, mainUrl: link("screen-other") }),
      )
    ).request;
    assert.equal(request.videoFormat, undefined, "another link's pickers");
  });

  it("queues a pasted batch without the main link's choices", async () => {
    await client.setProfile("custom");
    const first = link("batch-one");
    const second = link("batch-two");
    const extra = {
      mainUrl: first,
      formats: listed("22"),
      playlist: range(2, 3),
    };
    const text = `${first}\n# a comment\n${second} ${first}`;
    assert.deepEqual(await submit(client, fields(text, extra)), {
      status: "queued",
      added: 2,
      skipped: 0,
      rejected: 0,
    });
    for (const row of await rows()) {
      assert.equal(row.request.videoFormat, undefined, row.url);
      assert.deepEqual(row.request.playlist, { mode: "current" }, row.url);
    }
    assert.deepEqual(await submit(client, fields(text, extra)), {
      status: "queued",
      added: 0,
      skipped: 2,
      rejected: 0,
    });
    // One usable link and one refused link is still a queue add.
    const third = link("batch-three");
    assert.deepEqual(
      await submit(
        client,
        fields(`${third} http://192.168.0.1/x`, { mainUrl: third }),
      ),
      { status: "queued", added: 1, skipped: 0, rejected: 1 },
    );
    assert.deepEqual(await activity(), []);
  });

  it("gives formats and playlist to the main link alone", async () => {
    await client.setProfile("custom");
    const extra = { formats: listed("22", "251"), playlist: range(2, 3) };
    const other = await queuedRequest("main-other", {
      ...extra,
      mainUrl: link("main-link"),
    });
    assert.equal(other.videoFormat, undefined);
    assert.deepEqual(other.playlist, { mode: "current" });
    // The fragment is dropped from both sides before they are compared.
    const url = link("main-link");
    const reply = await submit(
      client,
      fields(`${url}#t=30`, { ...extra, mainUrl: `${url}#t=5` }),
      { action: "queue" },
    );
    assert.equal(reply.added, 1, JSON.stringify(reply));
    const main = (await rows()).find((row) => row.url === url).request;
    assert.equal(main.videoFormat, "22");
    assert.equal(main.audioFormat, "251");
    assert.deepEqual(main.playlist, { mode: "range", start: 2, end: 3 });
  });

  it("lets an unapplied preset decide over the saved settings", async () => {
    await client.save({ downloadPresets: [CUSTOM] });
    const request = await queuedRequest("unapplied", { presetId: CUSTOM.id });
    assert.equal(request.presetId, CUSTOM.id);
    assert.equal(request.presetName, CUSTOM.name);
    assert.equal(request.profile, "custom");
    assert.equal(request.writeSubtitles, true);
    assert.equal(request.videoFormat, "137");
    assert.equal(request.audioFormat, "140");
    assert.deepEqual(request.playlist, { mode: "all" });
  });

  it("lets the settings decide for an applied preset", async () => {
    await client.save({ downloadPresets: [CUSTOM] });
    await client.setProfile("custom");
    const applied = { presetId: CUSTOM.id, presetApplied: true };
    // writeSubtitles was edited off after Apply.
    const request = await queuedRequest("applied", applied);
    assert.equal(request.presetId, CUSTOM.id);
    assert.equal(request.presetName, CUSTOM.name);
    assert.equal(request.writeSubtitles, false);
    assert.equal(request.videoFormat, "137");
    assert.equal(request.audioFormat, "140");
    assert.deepEqual(request.playlist, { mode: "all" });
    const screen = await queuedRequest("applied-screen", {
      ...applied,
      formats: listed("22", "251"),
      playlist: { mode: "current" },
    });
    assert.equal(screen.presetId, CUSTOM.id);
    assert.equal(screen.videoFormat, "22");
    assert.equal(screen.audioFormat, "251");
    assert.deepEqual(screen.playlist, { mode: "current" });
    // Under another profile the preset's formats do not follow.
    await client.setProfile("best-video");
    const switched = await queuedRequest("applied-switched", applied);
    assert.equal(switched.presetId, CUSTOM.id);
    assert.equal(switched.profile, "best-video");
    assert.equal(switched.videoFormat, undefined);
    assert.equal(switched.audioFormat, undefined);
  });

  it("drops an applied preset whose format the user cleared", async () => {
    await client.save({ downloadPresets: [CUSTOM] });
    await client.setProfile("custom");
    const source = {
      presetId: CUSTOM.id,
      presetApplied: true,
      formats: listed("22"),
    };
    const request = await queuedRequest("cleared", source);
    assert.equal(request.presetId, undefined);
    assert.equal(request.presetName, undefined);
    assert.equal(request.videoFormat, "22");
    assert.equal(request.audioFormat, undefined);
    assert.deepEqual(request.playlist, { mode: "current" });
    const both = { ...source, formats: listed() };
    const url = link("cleared-both");
    assert.equal((await describeFields(fields(url, both))).needsFormat, true);
    await refused(fields(url, both), "format", NO_FORMAT);
  });

  it("requires a playlist choice before fetching entries on a playlist-only page", async () => {
    const page =
      "<html><head><title>Choice</title></head><body>" +
      [1, 2, 3].map((i) => `<video src="/choice-${i}.mp4"></video>`).join("") +
      "</body></html>";
    const routes = {
      "/choice.html": { body: Buffer.from(page), contentType: "text/html" },
    };
    for (const i of [1, 2, 3])
      routes[`/choice-${i}.mp4`] = {
        body: deterministicBytes(65536, "playlist-" + i),
      };
    const origin = await startMediaServer(routes);
    try {
      for (const [source, playlist, indices] of [
        ["choice.html", { mode: "current" }, []],
        ["choice.html", undefined, []],
        ["choice-1.mp4", { mode: "current" }, [1]],
        ["choice-3.mp4?list=choice&index=3", { mode: "current" }, [3]],
        ["choice.html", range(2, 2), [2]],
        ["choice.html", { mode: "all" }, [1, 2, 3]],
      ]) {
        origin.requests.length = 0;
        const requestId = newRequestId();
        const url = origin.baseUrl + "/" + source;
        const reply = await submit(client, fields(url, { playlist }), {
          requestId,
        });
        assert.equal(reply.status, "started", JSON.stringify(reply));
        const done = await completion(requestId);
        assert.equal(
          done.outcome,
          indices.length ? "success" : "failed",
          JSON.stringify(done),
        );
        const urls = [
          ...new Set(
            origin.requests
              .filter((r) => r.method === "GET" && r.path.endsWith(".mp4"))
              .map((r) => r.path),
          ),
        ].sort();
        assert.deepEqual(
          urls,
          indices.map((i) => `/choice-${i}.mp4`),
        );
        const [record] = await activity();
        assert.equal(record.url, url);
        assert.equal(
          record.outputPaths?.length ?? 0,
          indices.length,
          JSON.stringify(record),
        );
        if (!indices.length) assert.match(record.error, /Entire playlist/);
        const files = record.outputPaths ?? [];
        assert.equal(new Set(files).size, indices.length);
        const contents = files.map((file) => fs.readFileSync(file));
        for (const i of indices) {
          const expected = routes[`/choice-${i}.mp4`].body;
          assert.ok(
            contents.some((bytes) => bytes.equals(expected)),
            JSON.stringify(files),
          );
        }
      }
    } finally {
      await origin.close();
    }
  });

  it("describes what a submit runs, without side effects", async () => {
    await client.save({ downloadPresets: [AUDIO] });
    const url = `${clips.baseUrl}/clip.mp4?m=described`;
    for (const extra of [{}, { presetId: AUDIO.id }]) {
      await api("clearDownloadActivity");
      const stored = fs.readFileSync(settingsPath, "utf8");
      const source = fields(url, { ...extra, playlist: { mode: "current" } });
      const described = await describeFields(source);
      assert.equal(described.needsFormat, false);
      assert.equal(fs.readFileSync(settingsPath, "utf8"), stored);
      await nothingHappened("describe");
      const requestId = newRequestId();
      const reply = await submit(client, source, { requestId });
      assert.equal(reply.status, "started", JSON.stringify(reply));
      const done = await completion(requestId);
      assert.equal(done.sessionId, reply.sessionId);
      const [record] = await activity();
      assert.deepEqual(record.request, described.request);
    }
  });

  it("refuses a download while the queue runs, and still queues", async () => {
    const slow = `${clips.baseUrl}/slow.mp4?m=queue-busy`;
    assert.equal(
      (await submit(client, fields(slow), { action: "queue" })).added,
      1,
    );
    assert.equal((await api("startQueue")).ok, true);
    await waitForRow(slow, "downloading");
    const url = `${clips.baseUrl}/clip.mp4?m=blocked`;
    await refused(fields(url), "queueRunning", QUEUE_RUNNING);
    await refused(
      { kind: "activity", id: "none" },
      "queueRunning",
      QUEUE_RUNNING,
    );
    const added = await submit(client, fields(url), { action: "queue" });
    assert.equal(added.added, 1);
    await api("cancelQueue");
    await waitForNoProcess("m=queue-busy", "the queue item survived cancel");
  });

  it("never replaces a running manual download", async () => {
    const slow = `${clips.baseUrl}/slow.mp4?m=running`;
    const requestId = newRequestId();
    const first = await submit(client, fields(slow), { requestId });
    assert.equal(first.status, "started", JSON.stringify(first));
    await refused(
      fields(`${clips.baseUrl}/clip.mp4?m=second`),
      "downloadRunning",
      DOWNLOAD_RUNNING,
    );
    await browser.pause(1_000);
    assert.deepEqual(await activity(), [], "the running download ended");
    await api("cancelDownload", first.sessionId);
    assert.equal((await completion(requestId)).outcome, "cancelled");
    await waitForNoProcess("m=running", "the cancelled download survived");
  });

  it("names a missing record and keeps a backend error's message", async () => {
    await refused(
      { kind: "activity", id: "submit-none" },
      "notFound",
      "Could not start that download again.",
    );
    await client.setProfile("custom");
    await refused(
      fields(link("bad-format"), { formats: listed("bad id!") }),
      "failed",
      "videoFormat must be a valid yt-dlp format ID.",
    );
    await nothingHappened("notFound and failed");
  });
});
