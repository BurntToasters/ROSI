// Tracks that yt-dlp lists as subtitles but that are not captions.
// Failure inventory: failure-modes.md, "Subtitle tracks that are not captions".
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { startMediaServer } from "../../helpers/media-server.js";
import {
  DATA_DIR,
  activity,
  baseline,
  clearAll,
  completion,
  fields,
  folder,
  newRequestId,
  openClient,
  ready,
  submit,
  writeEvidence,
} from "../submit/support.js";

const FFMPEG = process.env.ROSI_E2E_FFMPEG;
const VTT = "WEBVTT\n\n00:00.000 --> 00:01.000\nHello\n";
const CHAT = '{"replayChatItemAction":{}}\n';
const DFXP =
  '<?xml version="1.0"?><tt xmlns="http://www.w3.org/ns/ttml"><body><div><p begin="0s" end="1s">Hello</p></div></body></tt>';

describe("V5 subtitle tracks that are not captions", () => {
  const checks = [];
  let server;
  let client;

  const page = (...tracks) => ({
    body: Buffer.from(
      `<!doctype html><html><head><title>Tracks</title></head><body><video src="/song.mp4">${tracks
        .map(
          ([language, file]) =>
            `<track kind="subtitles" srclang="${language}" src="/${file}">`,
        )
        .join("")}</video></body></html>`,
    ),
    contentType: "text/html",
  });

  before(async () => {
    assert.ok(FFMPEG, "ROSI_E2E_FFMPEG is not set");
    await ready();
    const song = path.join(DATA_DIR, "subtitle-tracks.mp4");
    execFileSync(FFMPEG, [
      ...["-y", "-loglevel", "error"],
      ...["-f", "lavfi", "-i", "testsrc=size=160x120:rate=10:duration=1"],
      ...["-f", "lavfi", "-i", "sine=duration=1"],
      ...["-c:v", "mpeg4", "-c:a", "aac", "-shortest", song],
    ]);
    const body = fs.readFileSync(song);
    fs.rmSync(song);
    const text = (value, contentType) => ({
      body: Buffer.from(value),
      contentType,
    });
    server = await startMediaServer({
      "/song.mp4": { body },
      "/en.vtt": text(VTT, "text/vtt"),
      "/chat.json": text(CHAT, "application/json"),
      "/fr.dfxp": text(DFXP, "application/ttaf+xml"),
      "/chat.html": page(["en", "en.vtt"], ["live_chat", "chat.json"]),
      "/json.html": page(["en", "en.vtt"], ["rechat", "chat.json"]),
      "/dfxp.html": page(["fr", "fr.dfxp"]),
    });
  });

  beforeEach(async () => {
    await clearAll();
    client = await openClient();
    server.requests.length = 0;
  });

  afterEach(function () {
    checks.push({
      name: this.currentTest.title,
      passed: this.currentTest.state === "passed",
    });
  });

  after(async () => {
    writeEvidence("download-options", "subtitle-tracks-report.json", checks);
    await clearAll();
    client = await openClient();
    await baseline(client);
    await server?.close();
  });

  /** Downloads a page into its own folder and returns what it saved there. */
  const run = async (name, langs, { profile, ...settings } = {}) => {
    const directory = folder(`tracks-${name}`);
    await baseline(client, {
      downloadFolder: directory,
      writeSubtitles: true,
      subtitleLangs: langs,
      ...settings,
    });
    if (profile) await client.setProfile(profile);
    const requestId = newRequestId();
    const url = `${server.baseUrl}/${name.split("-")[0]}.html`;
    const reply = await submit(client, fields(url), { requestId });
    assert.equal(reply.status, "started", JSON.stringify(reply));
    const done = await completion(requestId, 120_000);
    const [entry] = await activity();
    assert.equal(done.outcome, "success", JSON.stringify(entry));
    const names = fs.readdirSync(directory).sort();
    assert.ok(
      names.every((item) => !item.startsWith(".rosi-")),
      `staging was left behind: ${names}`,
    );
    return { directory, entry, names };
  };
  const requested = (route) =>
    server.requests.some((request) => request.path === route);

  it("leaves chat replay out of every pattern", async () => {
    for (const [index, langs] of ["all", ".*", "en,l.*"].entries()) {
      server.requests.length = 0;
      const { entry } = await run(`chat-${index}`, langs);
      assert.equal(requested("/en.vtt"), true, langs);
      assert.equal(requested("/chat.json"), false, langs);
      assert.equal(entry.request.subtitleLangs, langs);
    }
  });

  it("saves another JSON track beside the video", async () => {
    for (const [name, settings] of [
      ["json-plain", {}],
      ["json-converted", { convertEnabled: true, convertFormat: "mov" }],
    ]) {
      const { directory, entry, names } = await run(name, "all", settings);
      const media = path.parse(entry.outputPath);
      const track = names.find((item) => item.endsWith(".json"));
      assert.ok(track, `${name}: ${names}`);
      assert.equal(fs.readFileSync(path.join(directory, track), "utf8"), CHAT);
      assert.equal(track, `${media.name}.rechat.json`);
    }
    // A second run must keep the first track.
    const { directory, names } = await run("json-plain", "all");
    assert.equal(names.filter((item) => item.endsWith(".json")).length, 2);
    for (const item of names.filter((entry) => entry.endsWith(".json")))
      assert.equal(fs.readFileSync(path.join(directory, item), "utf8"), CHAT);
  });

  it("saves a DFXP track beside audio that cannot hold it", async () => {
    const { directory, names } = await run("dfxp-audio", "fr", {
      profile: "audio",
      audioFormat: "mp3",
    });
    const track = names.find((item) => item.endsWith(".dfxp"));
    assert.ok(track, String(names));
    assert.equal(fs.readFileSync(path.join(directory, track), "utf8"), DFXP);
  });
});
