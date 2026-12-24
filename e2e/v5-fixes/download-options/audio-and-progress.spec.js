import assert from "node:assert/strict";
import fs from "node:fs";
import { browser } from "@wdio/globals";
import { api, waitForAppReady } from "../../helpers/app-bridge.js";
import { lookUpFormats } from "../../helpers/lookup.js";

// Wave 2 command_builders.rs, progress.rs and gpu.rs. The failure-modes inventory
// is e2e/v5-fixes/download-options/failure-modes.md ("Beta.3 wave 2"). Every
// check reads the download outcome, the output file, or the events the app sent.
const MEDIA = process.env.ROSI_E2E_MEDIA_URL;
const DOWNLOADS = process.env.ROSI_E2E_DOWNLOADS;
const HAS_FFMPEG = process.env.ROSI_E2E_HAS_FFMPEG === "1";

async function waitForEntry(url, message) {
  const deadline = Date.now() + 120_000;
  for (;;) {
    const rows = (await api("getDownloadActivity")).data.entries;
    const entry = rows.find((item) => item.url === url);
    if (entry) return entry;
    if (Date.now() > deadline) throw new Error(message);
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

/** Subscribe in the page to job-progress and progress, run the action, then return what arrived. */
async function captureEvents(action) {
  await browser.execute(() => {
    window.__dxJob = [];
    window.__dxProgress = [];
    window.__dxUnsubscribe = [
      window.__ROSI_E2E__.api.onJobProgress((event) =>
        window.__dxJob.push(event),
      ),
      window.__ROSI_E2E__.api.onProgress((message) =>
        window.__dxProgress.push(String(message)),
      ),
    ];
  });
  let failure = null;
  try {
    await action();
    await new Promise((resolve) => setTimeout(resolve, 500));
  } catch (error) {
    failure = error;
  }
  const captured = await browser.execute(() => {
    const out = {
      job: window.__dxJob.slice(),
      progress: window.__dxProgress.slice(),
    };
    for (const unsubscribe of window.__dxUnsubscribe ?? []) {
      if (typeof unsubscribe === "function") unsubscribe();
    }
    delete window.__dxJob;
    delete window.__dxProgress;
    delete window.__dxUnsubscribe;
    return out;
  });
  if (failure) throw failure;
  return captured;
}

describe("V5 Wave 2: audio extraction, progress flags, GPU status", () => {
  before(async () => {
    assert.ok(
      HAS_FFMPEG,
      "ROSI_E2E_HAS_FFMPEG is not 1; the gate needs real FFmpeg",
    );
    assert.ok(MEDIA && DOWNLOADS, "E2E env is not set");
    await waitForAppReady();
  });

  it("audioOnly with an explicit audio format ID still extracts audio", async () => {
    const url = `${MEDIA}/tone.mp4?explicit-audio=${Date.now()}`;
    const listed = await lookUpFormats(url);
    assert.equal(listed.ok, true, JSON.stringify(listed).slice(0, 300));
    const formatId = listed.data?.formats?.[0]?.formatId;
    assert.ok(formatId, "the listing has no format ID to request");
    const started = await api("downloadVideo", {
      url,
      outputPath: DOWNLOADS,
      audioOnly: true,
      audioFormat: formatId,
      audioOutputFormat: "mp3",
      hookBrowser: false,
      gpuAcceleration: false,
    });
    assert.equal(started.ok, true, JSON.stringify(started));
    const entry = await waitForEntry(
      url,
      "explicit-ID audio download never finished",
    );
    assert.equal(entry.outcome, "success", entry.error ?? entry.statusMessage);
    assert.ok(entry.outputPath.endsWith(".mp3"), entry.outputPath);
    const header = fs.readFileSync(entry.outputPath).subarray(0, 3);
    const isMp3 =
      header.toString("latin1") === "ID3" ||
      (header[0] === 0xff && (header[1] & 0xe0) === 0xe0);
    assert.ok(isMp3, `the file for format ${formatId} is not an MP3 stream`);
  });

  it("job-progress flags match each request's conversion and merge expectations", async () => {
    const cases = [
      {
        label: "plain",
        request: { audioOnly: false, convertEnabled: false },
        expectConvert: false,
        expectMerge: false,
      },
      {
        label: "mp3-conversion",
        request: {
          convertEnabled: true,
          convertFormat: "mp3",
          keepOriginal: false,
        },
        expectConvert: true,
        expectMerge: false,
      },
      {
        label: "audio-extract",
        request: { audioOnly: true, audioOutputFormat: "mp3" },
        expectConvert: false,
        expectMerge: false,
      },
    ];
    for (const kase of cases) {
      const url = `${MEDIA}/tone.mp4?flags=${kase.label}-${Date.now()}`;
      const captured = await captureEvents(async () => {
        const started = await api("downloadVideo", {
          url,
          outputPath: DOWNLOADS,
          hookBrowser: false,
          gpuAcceleration: false,
          ...kase.request,
        });
        assert.equal(
          started.ok,
          true,
          `${kase.label}: ${JSON.stringify(started)}`,
        );
        const entry = await waitForEntry(url, `${kase.label} never finished`);
        assert.equal(
          entry.outcome,
          "success",
          `${kase.label}: ${entry.error ?? entry.statusMessage}`,
        );
      });
      const flagged = captured.job.filter(
        (event) => event.expectConvert !== undefined,
      );
      assert.ok(
        flagged.length > 0,
        `${kase.label}: no job-progress events with flags`,
      );
      const converts = [
        ...new Set(flagged.map((event) => event.expectConvert)),
      ];
      const merges = [...new Set(flagged.map((event) => event.expectMerge))];
      assert.deepEqual(
        converts,
        [kase.expectConvert],
        `${kase.label} expectConvert`,
      );
      assert.deepEqual(merges, [kase.expectMerge], `${kase.label} expectMerge`);
    }
  });

  it("never sends a GPU status for MP3 or M4A conversions", async () => {
    for (const format of ["mp3", "m4a"]) {
      const url = `${MEDIA}/tone.mp4?gpu-${format}=${Date.now()}`;
      const captured = await captureEvents(async () => {
        const started = await api("downloadVideo", {
          url,
          outputPath: DOWNLOADS,
          convertEnabled: true,
          convertFormat: format,
          keepOriginal: false,
          gpuAcceleration: true,
          hookBrowser: false,
        });
        assert.equal(started.ok, true, JSON.stringify(started));
        const entry = await waitForEntry(
          url,
          `${format} conversion never finished`,
        );
        assert.equal(
          entry.outcome,
          "success",
          entry.error ?? entry.statusMessage,
        );
      });
      // The status text is "Using GPU acceleration (...)". Match the uppercase
      // word only: the echoed command line carries the lowercase URL marker.
      const gpuMessages = captured.progress.filter((message) =>
        /GPU/.test(message),
      );
      assert.deepEqual(
        gpuMessages,
        [],
        `${format} conversion sent a GPU status: ${JSON.stringify(gpuMessages)}`,
      );
    }
  });
});
