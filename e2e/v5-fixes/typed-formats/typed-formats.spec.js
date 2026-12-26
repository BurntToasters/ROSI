import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { browser } from "@wdio/globals";
import { api, waitForAppReady } from "../../helpers/app-bridge.js";
import { lookUpFormats } from "../../helpers/lookup.js";

const MEDIA = process.env.ROSI_E2E_MEDIA_URL;
const DOWNLOADS = process.env.ROSI_E2E_DOWNLOADS;
const HAS_FFMPEG = process.env.ROSI_E2E_HAS_FFMPEG === "1";
const FFMPEG = process.env.ROSI_E2E_FFMPEG;

// HLS master with a combined variant, a video-only variant with a fractional
// frame rate (23.976 rounds to 23.98), an integer fps variant without a
// resolution, and an audio-only variant. yt-dlp lists these from the master
// alone; the download cases use a DASH fixture instead.
const HLS_MASTER = [
  "#EXTM3U",
  "#EXT-X-VERSION:3",
  '#EXT-X-STREAM-INF:BANDWIDTH=1200000,RESOLUTION=1280x720,FRAME-RATE=23.976,CODECS="avc1.64001f,mp4a.40.2"',
  "hi.m3u8",
  '#EXT-X-STREAM-INF:BANDWIDTH=600000,RESOLUTION=640x360,FRAME-RATE=29.970,CODECS="avc1.4d401e"',
  "mid.m3u8",
  '#EXT-X-STREAM-INF:BANDWIDTH=300000,FRAME-RATE=25.000,CODECS="avc1.42c01e"',
  "lo.m3u8",
  '#EXT-X-STREAM-INF:BANDWIDTH=128000,CODECS="mp4a.40.2"',
  "aud.m3u8",
  "",
].join("\n");

// Exact text the pre-5.1 renderer (formatFormatEntry) produced for these entries.
const LEGACY_LABELS = {
  128: "ID: 128 (mp4a.40.2)",
  300: "ID: 300 25fps (avc1.42c01e)",
  600: "ID: 600 640x360 29.97fps (avc1.4d401e)",
  1200: "ID: 1200 1280x720 23.98fps (avc1.64001f + mp4a.40.2) (video + audio)",
};

async function startManifestServer() {
  const requests = [];
  const server = http.createServer((request, response) => {
    requests.push(request.url?.split("?")[0] ?? "");
    if (request.url?.split("?")[0] !== "/master.m3u8") {
      response.writeHead(404).end();
      return;
    }
    response
      .writeHead(200, { "content-type": "application/vnd.apple.mpegurl" })
      .end(HLS_MASTER);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    requests,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections?.();
        server.close(resolve);
      }),
  };
}

/**
 * DASH fixture with a muxed, a video-only, and an audio-only representation.
 * Single-file fragmented MP4s keep downloads on yt-dlp's own HTTP client: HLS
 * would make yt-dlp run FFmpeg on the HTTP playlist, and ROSI's media-tool
 * guard permits only `file,pipe` inputs.
 */
function buildDashMedia() {
  if (!HAS_FFMPEG || !FFMPEG) {
    throw new Error(
      "the typed-formats format-pair download needs ROSI_E2E_FFMPEG (the E2E gate provides FFmpeg)",
    );
  }
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "rosi-dash-pair-"));
  const build = (name, args) => {
    const result = spawnSync(
      FFMPEG,
      [
        "-hide_banner",
        "-loglevel",
        "error",
        ...args,
        "-movflags",
        "frag_keyframe+empty_moov+default_base_moof",
        "-y",
        path.join(root, name),
      ],
      { encoding: "utf8" },
    );
    if (result.status !== 0) {
      throw new Error(`Could not build ${name}: ${result.stderr}`);
    }
  };
  build("muxed.mp4", [
    "-f",
    "lavfi",
    "-i",
    "testsrc=size=320x180:rate=25:duration=2",
    "-f",
    "lavfi",
    "-i",
    "sine=frequency=440:duration=2",
    "-map",
    "0:v",
    "-map",
    "1:a",
    "-c:v",
    "libx264",
    "-preset",
    "ultrafast",
    "-pix_fmt",
    "yuv420p",
    "-c:a",
    "aac",
    "-shortest",
  ]);
  build("video.mp4", [
    "-f",
    "lavfi",
    "-i",
    "testsrc=size=320x180:rate=25:duration=2",
    "-c:v",
    "libx264",
    "-preset",
    "ultrafast",
    "-pix_fmt",
    "yuv420p",
    "-an",
  ]);
  build("audio.mp4", [
    "-f",
    "lavfi",
    "-i",
    "sine=frequency=880:duration=2",
    "-c:a",
    "aac",
    "-vn",
  ]);
  const lastByte = (name) => fs.statSync(path.join(root, name)).size - 1;
  const mpd = `<?xml version="1.0" encoding="utf-8"?>
<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static" mediaPresentationDuration="PT2S" minBufferTime="PT1S" profiles="urn:mpeg:dash:profile:isoff-on-demand:2011">
  <Period>
    <AdaptationSet mimeType="video/mp4" segmentAlignment="true" startWithSAP="1">
      <Representation id="1200" bandwidth="1200000" width="320" height="180" codecs="avc1.4d401e,mp4a.40.2">
        <BaseURL>muxed.mp4</BaseURL>
        <SegmentBase><Initialization range="0-${lastByte("muxed.mp4")}"/></SegmentBase>
      </Representation>
    </AdaptationSet>
    <AdaptationSet mimeType="video/mp4" segmentAlignment="true" startWithSAP="1">
      <Representation id="600" bandwidth="600000" width="320" height="180" codecs="avc1.4d401e">
        <BaseURL>video.mp4</BaseURL>
        <SegmentBase><Initialization range="0-${lastByte("video.mp4")}"/></SegmentBase>
      </Representation>
    </AdaptationSet>
    <AdaptationSet mimeType="audio/mp4" segmentAlignment="true">
      <Representation id="128" bandwidth="128000" codecs="mp4a.40.2">
        <BaseURL>audio.mp4</BaseURL>
        <SegmentBase><Initialization range="0-${lastByte("audio.mp4")}"/></SegmentBase>
      </Representation>
    </AdaptationSet>
  </Period>
</MPD>
`;
  fs.writeFileSync(path.join(root, "manifest.mpd"), mpd);
  return root;
}

function startDashServer() {
  const mediaRoot = buildDashMedia();
  const requests = [];
  const server = http.createServer((request, response) => {
    const pathname = request.url?.split("?")[0] ?? "";
    const file = path.join(mediaRoot, pathname.replace(/^\//, ""));
    if (!file.startsWith(mediaRoot) || !fs.existsSync(file)) {
      requests.push({ pathname, status: 404 });
      response.writeHead(404).end();
      return;
    }
    const body = fs.readFileSync(file);
    let start = 0;
    let end = body.length - 1;
    const range = request.headers.range?.match(/^bytes=(\d+)-(\d*)$/);
    if (range) {
      start = Number(range[1]);
      end = range[2] ? Math.min(Number(range[2]), end) : end;
    }
    const headers = {
      "content-type":
        path.extname(file) === ".mpd" ? "application/dash+xml" : "video/mp4",
      "accept-ranges": "bytes",
      "content-length": String(end - start + 1),
    };
    if (range)
      headers["content-range"] = `bytes ${start}-${end}/${body.length}`;
    const status = range ? 206 : 200;
    requests.push({ pathname, status });
    response.writeHead(status, headers);
    response.end(body.subarray(start, end + 1));
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve({
        baseUrl: `http://127.0.0.1:${server.address().port}`,
        requests,
        close: () =>
          new Promise((done) => {
            server.closeAllConnections?.();
            server.close(() => {
              fs.rmSync(mediaRoot, { recursive: true, force: true });
              done();
            });
          }),
      });
    });
  });
}

const servedOk = (server, pathname) =>
  server.requests.some(
    (request) =>
      request.pathname === pathname &&
      request.status >= 200 &&
      request.status < 300,
  );

function companionFfprobe() {
  if (process.env.ROSI_E2E_FFPROBE) return process.env.ROSI_E2E_FFPROBE;
  if (!FFMPEG) return null;
  const candidate = path.join(
    path.dirname(FFMPEG),
    path.basename(FFMPEG).replace(/ffmpeg/i, "ffprobe"),
  );
  return fs.existsSync(candidate) ? candidate : null;
}

function probeMedia(file) {
  const ffprobe = companionFfprobe();
  if (!ffprobe) throw new Error("ffprobe is not configured for the E2E run");
  const result = spawnSync(
    ffprobe,
    [
      "-v",
      "error",
      "-show_entries",
      "stream=codec_type,codec_name",
      "-of",
      "json",
      file,
    ],
    { encoding: "utf8" },
  );
  if (result.status !== 0) {
    throw new Error(
      `Could not probe ${file}: ${result.stderr || result.error}`,
    );
  }
  return JSON.parse(result.stdout).streams.map((stream) => ({
    type: stream.codec_type,
    codec: stream.codec_name,
  }));
}

async function waitForDownload(url, timeout, message) {
  let entry = null;
  await browser.waitUntil(
    async () => {
      const response = await api("getDownloadActivity");
      entry = (response?.data?.entries ?? []).find(
        (candidate) => candidate.url === url && candidate.completedAt,
      );
      return Boolean(entry);
    },
    { timeout, interval: 250, timeoutMsg: message },
  );
  return entry;
}

async function startPairDownload(url, formats, outputPath = DOWNLOADS) {
  const started = await api("downloadVideo", {
    url,
    outputPath,
    profile: "custom",
    videoFormat: formats.video,
    audioFormat: formats.audio,
    convertEnabled: false,
    hookBrowser: false,
    gpuAcceleration: false,
  });
  assert.equal(started.ok, true, started.error?.message);
  assert.equal(started.data?.started, true);
  return waitForDownload(
    url,
    120_000,
    "the format-pair download did not finish",
  );
}

async function setUrlAndFetch(url) {
  await browser.execute((value) => {
    const input = document.getElementById("url");
    input.value = value;
    input.dispatchEvent(new Event("input", { bubbles: true }));
    document.getElementById("fetchFormatsBtn").click();
  }, url);
}

async function readFormatPickers() {
  return browser.execute(() => {
    const read = (id) => {
      const select = document.getElementById(id);
      return [...select.options].map((option) => ({
        value: option.value,
        text: option.textContent,
      }));
    };
    return {
      video: read("videoFormat"),
      audio: read("audioFormat"),
    };
  });
}

describe("typed format discovery", () => {
  before(async () => {
    await waitForAppReady();
  });

  after(async () => {
    await browser.execute(() => {
      const original = window.__typedFormatsOriginalApi;
      if (!original) return;
      window.__ROSI_E2E__.api.lookUpFormats = original.lookUpFormats;
      window.__ROSI_E2E__.api.cancelFormats = original.cancelFormats;
      delete window.__typedFormatsOriginalApi;
      delete window.__typedFormatsPending;
    });
  });

  it("returns typed entries and renders their exact IDs in the matching picker", async () => {
    const url = HAS_FFMPEG
      ? `${MEDIA}/dash/manifest.mpd`
      : `${MEDIA}/clip-one.mp4`;
    const result = await lookUpFormats(url);
    assert.equal(result.ok, true, result.error?.message);
    assert.ok(Array.isArray(result.data.formats));
    assert.ok(
      result.data.formats.length > 0,
      "yt-dlp returned no media formats",
    );
    assert.ok(
      result.data.formats.every(
        (format) =>
          typeof format.formatId === "string" &&
          ["audio", "video", "audioVideo"].includes(format.streamKind),
      ),
      JSON.stringify(result.data.formats),
    );

    const wrappedUrl = HAS_FFMPEG
      ? `${MEDIA}/dash/manifest.mpd?list=local-wrapper`
      : `${MEDIA}/clip-one.mp4?list=local-wrapper`;
    const wrapped = await lookUpFormats(wrappedUrl);
    assert.equal(wrapped.ok, true, wrapped.error?.message);
    assert.ok(Array.isArray(wrapped.data.formats));
    if (HAS_FFMPEG) {
      assert.ok(
        wrapped.data.formats.length > 0,
        "playlist-like URL did not return the current manifest's formats",
      );
    }

    await setUrlAndFetch(url);
    await browser.waitUntil(
      async () =>
        browser.execute(
          () =>
            !document
              .getElementById("fetchFormatsBtn")
              .classList.contains("loading"),
        ),
      { timeout: 60_000, timeoutMsg: "format picker did not finish loading" },
    );
    const pickers = await readFormatPickers();
    for (const format of result.data.formats) {
      const expectedPicker =
        format.streamKind === "audio" ? pickers.audio : pickers.video;
      assert.ok(
        expectedPicker.some((option) => option.value === format.formatId),
        `format ${format.formatId} was not rendered as an exact option value`,
      );
    }
  });

  it("labels each option with the backend displayLabel, matching the pre-5.1 text", async () => {
    const server = await startManifestServer();
    try {
      const url = `${server.baseUrl}/master.m3u8`;
      const result = await lookUpFormats(url);
      assert.equal(result.ok, true, result.error?.message);
      const formats = result.data.formats;
      const byId = new Map(formats.map((format) => [format.formatId, format]));

      for (const [formatId, legacy] of Object.entries(LEGACY_LABELS)) {
        const format = byId.get(formatId);
        assert.ok(format, `manifest format ${formatId} was not listed`);
        assert.equal(
          format.displayLabel,
          legacy,
          `displayLabel for ${formatId}`,
        );
      }
      assert.equal(byId.get("128").streamKind, "audio");
      assert.equal(byId.get("300").streamKind, "video");
      assert.equal(byId.get("1200").streamKind, "audioVideo");

      // Fixtures report no byte sizes, so no label may carry a size or "~".
      for (const format of formats) {
        assert.equal(typeof format.displayLabel, "string", format.formatId);
        assert.ok(
          format.displayLabel.startsWith(`ID: ${format.formatId}`),
          format.displayLabel,
        );
        assert.doesNotMatch(
          format.displayLabel,
          /~| (B|KB|MB|GB|TB|PB)$/,
          format.displayLabel,
        );
      }

      const clip = await lookUpFormats(`${MEDIA}/clip-one.mp4`);
      assert.equal(clip.ok, true, clip.error?.message);
      const mp4 = clip.data.formats.find((format) => format.formatId === "mp4");
      assert.ok(mp4, "direct MP4 fixture was not listed");
      assert.equal(mp4.displayLabel, "ID: mp4 (video + audio)");

      await setUrlAndFetch(url);
      await browser.waitUntil(
        async () =>
          browser.execute(
            () =>
              !document
                .getElementById("fetchFormatsBtn")
                .classList.contains("loading"),
          ),
        {
          timeout: 60_000,
          timeoutMsg: "manifest format lookup did not finish",
        },
      );
      const pickers = await readFormatPickers();
      for (const format of formats) {
        const picker =
          format.streamKind === "audio" ? pickers.audio : pickers.video;
        const option = picker.find((entry) => entry.value === format.formatId);
        assert.ok(option, `format ${format.formatId} has no picker option`);
        assert.equal(option.text, format.displayLabel);
      }
    } finally {
      await server.close();
    }
  });

  it("filters unsupported transports and prevents ambiguous muxed selections", async () => {
    const url = `${MEDIA}/clip-one.mp4?rosi-e2e-protocol-fixture=1`;
    const result = await lookUpFormats(url);
    assert.equal(result.ok, true, result.error?.message);
    const ids = result.data.formats.map((format) => format.formatId);
    assert.deepEqual(ids, ["137", "140", "18"]);

    await setUrlAndFetch(url);
    await browser.waitUntil(
      async () =>
        browser.execute(
          () =>
            !document
              .getElementById("fetchFormatsBtn")
              .classList.contains("loading"),
        ),
      { timeout: 10_000, timeoutMsg: "transport fixture did not render" },
    );
    let pickers = await readFormatPickers();
    assert.deepEqual(
      pickers.video.map((option) => option.value).filter(Boolean),
      ["137", "18"],
    );
    assert.deepEqual(
      pickers.audio.map((option) => option.value).filter(Boolean),
      ["140"],
    );

    await browser.execute(() => {
      const video = document.getElementById("videoFormat");
      video.value = "18";
      video.dispatchEvent(new Event("change", { bubbles: true }));
    });
    let selection = await browser.execute(() => {
      const audio = document.getElementById("audioFormat");
      return {
        disabled: audio.disabled,
        value: audio.value,
        placeholder: audio.options[0]?.textContent,
      };
    });
    assert.deepEqual(selection, {
      disabled: true,
      value: "",
      placeholder: "Audio is included in the selected video format",
    });

    await browser.execute(() => {
      const video = document.getElementById("videoFormat");
      video.value = "137";
      video.dispatchEvent(new Event("change", { bubbles: true }));
    });
    selection = await browser.execute(() => {
      const audio = document.getElementById("audioFormat");
      return {
        disabled: audio.disabled,
        placeholder: audio.options[0]?.textContent,
      };
    });
    assert.deepEqual(selection, {
      disabled: false,
      placeholder: "Select Audio Format",
    });
  });

  it("extracts audio for an Audio preset despite a stale Custom video selection", async () => {
    const server = await startDashServer();
    const original = await api("getSettings");
    const preset = {
      id: "listen",
      name: "Listen",
      profile: "audio",
      audioFormat: "mp3",
    };
    try {
      const saved = await api("saveSettings", {
        downloadMode: "custom",
        downloadPresets: [preset],
        askDownloadLocation: false,
        downloadFolder: DOWNLOADS,
        convertEnabled: false,
      });
      assert.equal(saved.ok, true, JSON.stringify(saved));
      await browser.waitUntil(
        async () =>
          browser.execute(
            () =>
              window.__ROSI_E2E__.modules.settings.settingsStore.settings
                .downloadMode === "custom" &&
              !!document.querySelector(
                '#downloadPresetSelect option[value="listen"]',
              ),
          ),
        {
          timeout: 10000,
          timeoutMsg: "Custom profile and Audio preset were not loaded",
        },
      );
      for (const [video, action] of [
        ["1200", "download"],
        ["600", "queue"],
      ]) {
        const url = server.baseUrl + "/manifest.mpd?audio=" + action;
        const source = {
          kind: "fields",
          text: url,
          mainUrl: url,
          presetId: preset.id,
          formats: { listed: true, video },
        };
        const description = await api("describeSubmission", source);
        assert.equal(
          description.data?.request?.profile,
          "audio",
          JSON.stringify(description),
        );
        assert.equal(description.data.request.videoFormat, undefined);
        assert.equal(description.data.needsFormat, false);
        const ticket = await browser.execute(() =>
          window.__ROSI_E2E__.modules.settings.settingsTicket(),
        );
        const result = await api("submitDownload", {
          requestId: "audio-" + action,
          action,
          source,
          ticket,
        });
        if (action === "queue") {
          assert.equal(result.data?.status, "queued", JSON.stringify(result));
          const item = (await api("getQueue")).find((row) => row.url === url);
          assert.equal(item.request.profile, "audio");
          assert.equal(item.request.videoFormat, undefined);
          assert.equal((await api("startQueue", ticket)).ok, true);
        } else {
          assert.equal(result.data?.status, "started", JSON.stringify(result));
        }
        const entry = await waitForDownload(
          url,
          90_000,
          "Audio preset download did not finish",
        );
        assert.equal(entry.outcome, "success", JSON.stringify(entry));
        assert.deepEqual(probeMedia(entry.outputPath), [
          { type: "audio", codec: "mp3" },
        ]);
      }
    } finally {
      await api("clearFinishedQueue");
      const {
        downloadMode,
        downloadPresets,
        askDownloadLocation,
        downloadFolder,
        convertEnabled,
      } = original;
      await api("saveSettings", {
        downloadMode,
        downloadPresets,
        askDownloadLocation,
        downloadFolder,
        convertEnabled,
      });
      await server.close();
    }
  });

  it("uses a muxed video format on its own when a separate audio ID is also set", async () => {
    const server = await startDashServer();
    try {
      const url = `${server.baseUrl}/manifest.mpd?pair=muxed`;
      const entry = await startPairDownload(url, {
        video: "1200",
        audio: "128",
      });
      assert.equal(entry.outcome, "success", JSON.stringify(entry));
      assert.ok(entry.outputPath, "completion is missing outputPath");
      const streams = probeMedia(entry.outputPath);
      assert.ok(
        streams.some(
          (stream) => stream.type === "video" && stream.codec === "h264",
        ),
        `the muxed fallback output has no H.264 video: ${JSON.stringify(streams)}`,
      );
      assert.ok(
        streams.some(
          (stream) => stream.type === "audio" && stream.codec === "aac",
        ),
        `the muxed fallback output has no AAC audio: ${JSON.stringify(streams)}`,
      );
      const consoleText = await browser.execute(
        () => document.getElementById("output")?.textContent ?? "",
      );
      assert.ok(
        consoleText.includes("video format 1200 already includes audio"),
        "the status line did not name the on-its-own fallback",
      );
      assert.ok(
        consoleText.includes("1200[acodec=?none][protocol~=") &&
          consoleText.includes("+128[protocol~=") &&
          consoleText.includes("/1200[vcodec!=none][acodec!=none][protocol~="),
        `the console did not show the constrained selector: ${consoleText}`,
      );
      assert.ok(
        servedOk(server, "/manifest.mpd") && servedOk(server, "/muxed.mp4"),
        `the DASH fixture did not serve the muxed pair: ${JSON.stringify(server.requests)}`,
      );
      return entry.outputPath;
    } finally {
      await server.close();
    }
  });

  it("fails closed when a video-only format's selected audio is unavailable", async () => {
    const server = await startDashServer();
    try {
      const url = `${server.baseUrl}/manifest.mpd?pair=video-only`;
      const outputPath = path.join(DOWNLOADS, "video-only-fallback");
      fs.mkdirSync(outputPath, { recursive: true });
      const entry = await startPairDownload(
        url,
        { video: "600", audio: "999" },
        outputPath,
      );
      assert.equal(entry.outcome, "failed", JSON.stringify(entry));
      assert.ok(
        !entry.outputPath,
        `the constrained fallback published a video-only file: ${entry.outputPath}`,
      );
      assert.equal(
        entry.outputPaths?.length ?? 0,
        0,
        "the constrained fallback published output paths",
      );
      assert.match(
        entry.error ?? entry.statusMessage ?? "",
        /Requested format is not available/i,
        "the download failed for a reason other than the constrained selector",
      );
      const consoleText = await browser.execute(
        () => document.getElementById("output")?.textContent ?? "",
      );
      assert.ok(
        consoleText.includes("600[acodec=?none][protocol~=") &&
          consoleText.includes("+999[protocol~=") &&
          consoleText.includes("/600[vcodec!=none][acodec!=none][protocol~="),
        `the console did not show the constrained selector: ${consoleText}`,
      );
      assert.ok(
        servedOk(server, "/manifest.mpd"),
        `the DASH fixture did not serve the manifest: ${JSON.stringify(server.requests)}`,
      );
    } finally {
      await server.close();
    }
  });

  it("still merges a video-only format with the selected audio", async () => {
    const server = await startDashServer();
    try {
      const url = `${server.baseUrl}/manifest.mpd?pair=split`;
      const entry = await startPairDownload(url, {
        video: "600",
        audio: "128",
      });
      assert.equal(entry.outcome, "success", JSON.stringify(entry));
      assert.ok(entry.outputPath, "completion is missing outputPath");
      const streams = probeMedia(entry.outputPath);
      assert.ok(
        streams.some(
          (stream) => stream.type === "video" && stream.codec === "h264",
        ),
        `the merged output has no H.264 video: ${JSON.stringify(streams)}`,
      );
      assert.ok(
        streams.some(
          (stream) => stream.type === "audio" && stream.codec === "aac",
        ),
        `the merged output has no AAC audio: ${JSON.stringify(streams)}`,
      );
      assert.equal(
        entry.outputPaths?.length ?? 1,
        1,
        "the split pair left more than one published file",
      );
      const consoleText = await browser.execute(
        () => document.getElementById("output")?.textContent ?? "",
      );
      assert.ok(
        consoleText.includes("600[acodec=?none][protocol~=") &&
          consoleText.includes("+128[protocol~=") &&
          consoleText.includes("/600[vcodec!=none][acodec!=none][protocol~="),
        `the console did not show the split selector: ${consoleText}`,
      );
      assert.ok(
        servedOk(server, "/manifest.mpd") &&
          servedOk(server, "/video.mp4") &&
          servedOk(server, "/audio.mp4"),
        `the DASH fixture did not serve both split streams: ${JSON.stringify(server.requests)}`,
      );
      return entry.outputPath;
    } finally {
      await server.close();
    }
  });

  it("clears cancelled and stale replies before they can restore selections", async () => {
    await browser.execute(() => {
      window.__typedFormatsOriginalApi = {
        lookUpFormats: window.__ROSI_E2E__.api.lookUpFormats,
        cancelFormats: window.__ROSI_E2E__.api.cancelFormats,
      };
      window.__typedFormatsPending = [];
      window.__ROSI_E2E__.api.lookUpFormats = () =>
        new Promise((resolve) => window.__typedFormatsPending.push(resolve));
    });

    await setUrlAndFetch(`${MEDIA}/clip-one.mp4`);
    await browser.waitUntil(
      async () =>
        browser.execute(() => window.__typedFormatsPending?.length === 1),
      {
        timeout: 10_000,
        timeoutMsg: "controlled format request did not start",
      },
    );
    await browser.execute(() =>
      document.getElementById("fetchFormatsBtn").click(),
    );
    await browser.execute(() =>
      window.__typedFormatsPending[0]({
        ok: true,
        data: {
          formats: [
            {
              formatId: "stale-cancelled",
              streamKind: "video",
              vcodec: "avc1",
            },
          ],
        },
      }),
    );
    await browser.waitUntil(
      async () =>
        browser.execute(() =>
          [...document.getElementById("videoFormat").options].every(
            (option) => option.value !== "stale-cancelled",
          ),
        ),
      {
        timeout: 10_000,
        timeoutMsg: "cancelled reply restored a format option",
      },
    );

    await setUrlAndFetch(`${MEDIA}/clip-one.mp4`);
    await browser.waitUntil(
      async () =>
        browser.execute(() => window.__typedFormatsPending?.length === 2),
      {
        timeout: 10_000,
        timeoutMsg: "second controlled format request did not start",
      },
    );
    await browser.execute((value) => {
      const input = document.getElementById("url");
      input.value = value;
      input.dispatchEvent(new Event("input", { bubbles: true }));
    }, `${MEDIA}/clip-two.mp4`);
    await browser.execute(() =>
      window.__typedFormatsPending[1]({
        ok: true,
        data: {
          formats: [
            { formatId: "stale-url", streamKind: "audio", acodec: "mp4a" },
          ],
        },
      }),
    );
    await browser.waitUntil(
      async () =>
        browser.execute(() =>
          [...document.getElementById("audioFormat").options].every(
            (option) => option.value !== "stale-url",
          ),
        ),
      {
        timeout: 10_000,
        timeoutMsg: "stale URL reply restored a format option",
      },
    );
    const pickers = await readFormatPickers();
    assert.ok(
      [...pickers.video, ...pickers.audio].every((option) => !option.value),
    );
  });

  it("shows explicit empty and failure states without usable selections", async () => {
    await browser.execute(() => {
      window.__ROSI_E2E__.api.lookUpFormats = async () => ({
        ok: true,
        data: { formats: [] },
      });
    });
    await setUrlAndFetch(`${MEDIA}/clip-one.mp4`);
    await browser.waitUntil(
      async () =>
        browser.execute(
          () =>
            !document
              .getElementById("fetchFormatsBtn")
              .classList.contains("loading"),
        ),
      { timeout: 10_000, timeoutMsg: "empty format lookup did not finish" },
    );
    let pickers = await readFormatPickers();
    assert.equal(pickers.video[0].text, "No video formats found");
    assert.equal(pickers.audio[0].text, "No audio formats found");

    await browser.execute(() => {
      window.__ROSI_E2E__.api.lookUpFormats = async () => ({
        ok: false,
        error: { code: "INTERNAL_ERROR", message: "fixture failure" },
      });
    });
    await setUrlAndFetch(`${MEDIA}/clip-one.mp4`);
    await browser.waitUntil(
      async () =>
        browser.execute(
          () =>
            !document
              .getElementById("fetchFormatsBtn")
              .classList.contains("loading"),
        ),
      { timeout: 10_000, timeoutMsg: "failed format lookup did not finish" },
    );
    pickers = await readFormatPickers();
    assert.equal(pickers.video[0].text, "Error loading formats");
    assert.equal(pickers.audio[0].text, "Error loading formats");
    assert.ok(
      [...pickers.video, ...pickers.audio].every((option) => !option.value),
    );
  });
});
