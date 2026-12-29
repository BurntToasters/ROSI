import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { browser } from "@wdio/globals";
import { api, waitForAppReady } from "./helpers/app-bridge.js";
import { executeClosing } from "./helpers/ui.js";
import {
  DATA_DIR,
  cancelRequest,
  completion as eventCompletion,
  fields,
  newRequestId,
  openClient,
  recordEvents,
  submit,
} from "./v5-fixes/submit/support.js";

const directory = process.env.ROSI_REPAIRS_DIRECTORY;
const downloads = process.env.ROSI_E2E_DOWNLOADS;
const media = process.env.ROSI_REPAIRS_MEDIA;
const observations = [];
const failures = [];
const hash = (bytes) => crypto.createHash("sha256").update(bytes).digest("hex");
const fixtures = path.dirname(process.env.ROSI_REPAIRS_FFMPEG);
const hashFile = (file) => hash(fs.readFileSync(file));

function record(name, details) {
  observations.push({ name, ...details });
  fs.writeFileSync(
    path.join(directory, "audit3-observations.json"),
    `${JSON.stringify(observations, null, 2)}\n`,
  );
  if (details.invariantPassed === false) failures.push(name);
}

async function activity(url, oldId) {
  let completion;
  await browser.waitUntil(
    async () => {
      const response = await api("getDownloadActivity");
      completion = response.data.entries.find(
        (item) => item.url === url && item.id !== oldId,
      );
      return Boolean(completion);
    },
    { timeout: 45_000, interval: 100, timeoutMsg: `No completion for ${url}` },
  );
  return completion;
}

async function download(url, overrides = {}, oldId) {
  const response = await api("downloadVideo", {
    url,
    outputPath: downloads,
    convertEnabled: false,
    hookBrowser: false,
    gpuAcceleration: false,
    ...overrides,
  });
  assert.equal(response.ok, true, JSON.stringify(response));
  return activity(url, oldId);
}

// Stages a sidecar case retains on purpose (recovery after a failed caption
// step). Later cases count only stages their own downloads leave behind.
const retainedRecoveryStages = new Set();

function stageDirectories() {
  return fs
    .readdirSync(downloads, { withFileTypes: true })
    .filter(
      (entry) =>
        entry.isDirectory() && entry.name.startsWith(".rosi-download-"),
    )
    .map((entry) => path.join(downloads, entry.name))
    .filter((directory) => !retainedRecoveryStages.has(directory));
}

function filesUnder(directoryPath) {
  if (!fs.existsSync(directoryPath)) return [];
  return fs
    .readdirSync(directoryPath, { withFileTypes: true })
    .flatMap((entry) => {
      const entryPath = path.join(directoryPath, entry.name);
      return entry.isDirectory() ? filesUnder(entryPath) : [entryPath];
    });
}

function probeStreams(filePath) {
  const result = spawnSync(
    process.env.ROSI_AUDIT3_REAL_FFPROBE,
    [
      "-v",
      "error",
      "-show_entries",
      "stream=codec_type,codec_name:stream_tags=language",
      "-of",
      "json",
      filePath,
    ],
    { encoding: "utf8" },
  );
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout).streams ?? [];
}

async function sidecarDownload(url, fixturePath, format, afterStaging) {
  // Earlier cases may correctly retain recovery stages; use only the stage
  // this download creates.
  const existingStages = new Set(stageDirectories());
  const sidecarsBefore = fs
    .readdirSync(downloads)
    .filter((entry) => entry.endsWith(".en.srt")).length;
  const response = await api("downloadVideo", {
    url,
    outputPath: downloads,
    convertEnabled: true,
    convertFormat: format,
    keepOriginal: false,
    writeSubtitles: true,
    hookBrowser: false,
    gpuAcceleration: false,
  });
  assert.equal(response.ok, true, JSON.stringify(response));
  let stage;
  let sidecar;
  await browser.waitUntil(
    () => {
      const stages = stageDirectories().filter(
        (directory) => !existingStages.has(directory),
      );
      if (stages.length !== 1) return false;
      stage = stages[0];
      const mediaPath = filesUnder(stage).find((file) => file.endsWith(".mkv"));
      if (!mediaPath) return false;
      sidecar = path.join(
        stage,
        `${path.basename(mediaPath, path.extname(mediaPath))}.en.srt`,
      );
      fs.copyFileSync(fixturePath, sidecar);
      return true;
    },
    { timeout: 15_000, interval: 25, timeoutMsg: `No staged media for ${url}` },
  );
  await afterStaging?.({ sidecar, stage });
  const completion = await activity(url);
  if (fs.existsSync(stage)) retainedRecoveryStages.add(stage);
  return {
    completion,
    stage,
    sidecar,
    sidecarCountBefore: sidecarsBefore,
    sidecarHash: hash(fs.readFileSync(fixturePath)),
  };
}

function verifyRecovery(out, completion) {
  const stage = fs
    .readdirSync(out)
    .filter((name) => name.startsWith(".rosi-download-"));
  assert.equal(stage.length, 1);
  const directory = path.join(out, stage[0]);
  const markers = filesUnder(path.join(DATA_DIR, "staging-recovery"))
    .filter((file) => file.endsWith(".json"))
    .map((file) => JSON.parse(fs.readFileSync(file, "utf8")))
    .filter((marker) => marker.stagePath === directory);
  assert.equal(markers.length, 1);
  const { dev, ino } = fs.statSync(out, { bigint: true });
  assert.equal(markers[0].parentIdentity, `${dev}:${ino}`);
  assert.ok(completion.error?.includes(directory), JSON.stringify(completion));
  const files = filesUnder(directory).filter((file) => file.endsWith(".mp4"));
  assert.ok(files.length > 0);
  const hashes = files.map(hashFile);
  assert.ok(
    hashes.every((sha) => sha === hashFile(path.join(fixtures, "tone.mp4"))),
  );
  return { marker: markers[0], files, hashes };
}

describe("ROSI audit 3 native targeted repairs", () => {
  it("publishes indexed captions and limits repeated conversion diagnostics", async () => {
    await waitForAppReady();
    await recordEvents();
    const client = await openClient();
    const control = path.join(fixtures, "stage-batch");
    try {
      for (const [kind, count] of [
        ["noisy", 6],
        ["clip", 100],
        ["clip", 1000],
        ["clip", 10000],
      ]) {
        const convert = kind === "noisy";
        const out = path.join(downloads, `${kind}-${count}`);
        fs.mkdirSync(out);
        await client.save({
          downloadFolder: out,
          embedMetadata: true,
          writeSubtitles: !convert,
          convertEnabled: convert,
          convertFormat: "m4a",
          keepOriginalAfterConvert: true,
          gpuAcceleration: false,
        });
        fs.writeFileSync(control, JSON.stringify({ kind, count }));
        const requestId = newRequestId();
        const url = `${media}/stage-batch.mp4?count=${count}`;
        const start = performance.now();
        const reply = await submit(client, fields(url), { requestId });
        assert.equal(reply.status, "started", JSON.stringify(reply));
        const done = await eventCompletion(requestId, 180_000);
        const elapsedMs = performance.now() - start;
        const errorBytes = Buffer.byteLength(done.error ?? "");
        assert.equal(fs.existsSync(control), false);
        assert.equal(
          done.outcome,
          convert ? "failed" : "success",
          done.error?.slice(0, 300),
        );
        assert.equal(done.outputPaths.length, count + (convert ? 2 : 1));
        assert.equal(new Set(done.outputPaths).size, done.outputPaths.length);
        if (convert) {
          assert.equal(done.failedPaths.length, count);
          assert.ok(errorBytes < 20_000, String(errorBytes));
          assert.match(done.error, /noisy failure/);
          assert.match(done.statusMessage, /6 of 7/);
        } else {
          assert.equal(
            fs.readFileSync(path.join(out, `clip.${count - 1}.en.srt`), "utf8"),
            "last caption",
          );
        }
        const digest = crypto.createHash("sha256");
        const tone = fs.readFileSync(path.join(fixtures, "tone.mp4"));
        for (let i = 0; i < count; i++) {
          const name = `${kind}.${i}`;
          const bytes = fs.readFileSync(path.join(out, name + ".mp4"));
          assert.deepEqual(bytes, convert ? tone : Buffer.from(name));
          digest.update(bytes);
        }
        record(`batch-${kind}-${count}`, {
          count,
          elapsedMs,
          errorBytes,
          eventBytes: Buffer.byteLength(JSON.stringify(done)),
          sha256: digest.digest("hex"),
          invariantPassed: true,
        });
        await api("clearDownloadActivity");
      }
    } finally {
      fs.rmSync(control, { force: true });
      await client.save({
        downloadFolder: downloads,
        embedMetadata: false,
        writeSubtitles: false,
        convertEnabled: false,
      });
    }
  });

  it("retires a source only after a complete stream inventory", async () => {
    await waitForAppReady();
    for (const name of [
      "bilingual-interrupted",
      "bilingual-missing",
      "probe-control",
    ]) {
      const client = await openClient();
      await client.save({
        convertEnabled: true,
        convertFormat: "mp4",
        keepOriginalAfterConvert: false,
        gpuAcceleration: false,
        embedMetadata: false,
      });
      const url = `${media}/${name}.mkv`;
      const started = await submit(client, fields(url));
      assert.equal(started.status, "started", JSON.stringify(started));
      const done = await activity(url);
      assert.equal(done.outcome, "success", JSON.stringify(done));
      const outputs = done.outputPaths;
      const converted = probeStreams(done.outputPath);
      assert.equal(converted.filter((s) => s.codec_type === "audio").length, 1);
      const control = name === "probe-control";
      assert.equal(outputs.length, control ? 1 : 2);
      const original = outputs.find((file) => file.endsWith(".mkv"));
      let languages;
      if (!control) {
        assert.ok(
          fs
            .readFileSync(path.join(fixtures, "incomplete-probes"), "utf8")
            .includes(name),
        );
        assert.equal(
          hashFile(original),
          hashFile(path.join(fixtures, "bilingual.mkv")),
        );
        languages = probeStreams(original)
          .filter((s) => s.codec_type === "audio")
          .map((s) => s.tags.language);
        assert.deepEqual(languages, ["eng", "fra"]);
      } else assert.equal(original, undefined);
      record(name, {
        outputs,
        hashes: outputs.map(hashFile),
        languages,
        converted,
        invariantPassed: true,
      });
      await client.save({
        convertEnabled: false,
        keepOriginalAfterConvert: true,
      });
    }
  });

  it("advances the queue after a stalled postprocessor and lets a growing output finish", async () => {
    await waitForAppReady();
    const client = await openClient();
    const hold = path.join(fixtures, "metadata-hold");
    const timeout = path.join(DATA_DIR, "e2e-ytdlp-stall-ms");
    const urls = ["stalled", "active"].map(
      (kind) => media + "/postprocess-" + kind + ".mp4",
    );
    const out = path.join(downloads, "postprocessing");
    fs.mkdirSync(out);
    await client.save({
      downloadFolder: out,
      embedMetadata: true,
      convertEnabled: false,
      askDownloadLocation: false,
      gpuAcceleration: false,
    });
    fs.rmSync(hold + ".ready", { force: true });
    fs.rmSync(hold + ".active", { force: true });
    fs.writeFileSync(hold, "postprocess-stalled");
    const inactivityMs = 15_000;
    fs.writeFileSync(timeout, String(inactivityMs));
    try {
      const add = await submit(client, fields(urls.join("\n")), {
        action: "queue",
      });
      assert.equal(add.added, 2, JSON.stringify(add));
      const start = await api("startQueue", client.ticket());
      assert.equal(start.ok, true, JSON.stringify(start));
      const failed = await activity(urls[0]);
      assert.ok(fs.existsSync(hold + ".ready"), JSON.stringify(failed));
      assert.equal(failed.outcome, "failed");
      assert.match(failed.error, /stalled/i);
      const completed = await activity(urls[1]);
      assert.equal(completed.outcome, "success", JSON.stringify(completed));
      assert.ok(fs.existsSync(completed.outputPath));
      const writingMs = Number(fs.readFileSync(hold + ".active", "utf8"));
      assert.ok(writingMs > inactivityMs);
      record("postprocessor-inactivity", {
        failed,
        completed,
        inactivityMs,
        writingMs,
        invariantPassed: true,
      });
    } finally {
      fs.rmSync(hold, { force: true });
      fs.rmSync(timeout, { force: true });
      await api("cancelQueue");
      await api("clearQueue");
      await client.save({ downloadFolder: downloads, embedMetadata: false });
    }
  });

  it("keeps work that the computer slept through", async () => {
    await waitForAppReady();
    const client = await openClient();
    const hold = path.join(fixtures, "slept-through");
    const out = path.join(downloads, "slept");
    fs.mkdirSync(out);
    // ROSI and everything it started. The page's own processes keep running.
    const processes = () => {
      const { stdout } = spawnSync("ps", ["-axo", "pid=,ppid=,command="], {
        encoding: "utf8",
      });
      const all = stdout
        .split("\n")
        .map((line) => line.trim().match(/^(\d+)\s+(\d+)\s+(.*)$/))
        .filter(Boolean)
        .map(([, pid, parent, command]) => ({ pid, parent, command }));
      const found = all.filter(
        ({ command, parent }) =>
          command.startsWith(process.env.ROSI_E2E_BINARY) &&
          !all.some(
            (other) =>
              other.pid === parent &&
              other.command.startsWith(process.env.ROSI_E2E_BINARY),
          ),
      );
      assert.equal(found.length, 1, "exactly one ROSI must be running");
      for (const { pid } of found) {
        found.push(...all.filter(({ parent }) => parent === pid));
      }
      return found.map(({ pid }) => Number(pid));
    };
    const signal = (pids, name) =>
      pids.forEach((pid) => {
        try {
          process.kill(pid, name);
        } catch (error) {
          if (error.code !== "ESRCH") throw error;
        }
      });
    const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    try {
      // The wait before and after the sleep counts too, about 4 s in all, so
      // the limits stay well above it.
      for (const [phase, limitMs, seam] of [
        ["postprocessing", 12_000, "e2e-ytdlp-stall-ms"],
        ["conversion", 12_000, "e2e-ffmpeg-stall-ms"],
      ]) {
        const convert = phase === "conversion";
        const limit = path.join(DATA_DIR, seam);
        await client.save({
          downloadFolder: out,
          embedMetadata: !convert,
          convertEnabled: convert,
          convertFormat: "m4a",
          keepOriginalAfterConvert: false,
          gpuAcceleration: false,
        });
        fs.rmSync(`${hold}.ready`, { force: true });
        fs.writeFileSync(hold, "");
        fs.writeFileSync(limit, String(limitMs));
        const url = `${media}/slept-${phase}.mp4`;
        const reply = await submit(client, fields(url));
        assert.equal(reply.status, "started", JSON.stringify(reply));
        await browser.waitUntil(() => fs.existsSync(`${hold}.ready`), {
          timeout: 30_000,
          timeoutMsg: `${phase} never started`,
        });
        assert.equal(fs.readFileSync(`${hold}.ready`, "utf8"), phase);
        // A real sleep freezes everything at once. Here ROSI must never run
        // while a tool is stopped: macOS reports that as the tool's exit.
        const pids = processes();
        const [rosi, ...tools] = pids;
        const sleptMs = limitMs + 2_000;
        try {
          signal([rosi], "SIGSTOP");
          await pause(200);
          signal(tools, "SIGSTOP");
          await pause(sleptMs);
        } finally {
          signal(tools, "SIGCONT");
          await pause(200);
          signal([rosi], "SIGCONT");
        }
        // The first check after the wake must come before the tool goes on.
        await pause(1_500);
        fs.rmSync(hold);
        const done = await activity(url);
        assert.equal(done.outcome, "success", JSON.stringify(done));
        assert.equal(path.extname(done.outputPath), convert ? ".m4a" : ".mp4");
        assert.ok(
          probeStreams(done.outputPath).some((s) => s.codec_type === "audio"),
        );
        record(`slept-through-${phase}`, {
          limitMs,
          sleptMs,
          processes: pids.length,
          sha256: hashFile(done.outputPath),
          invariantPassed: true,
        });
        fs.rmSync(limit);
      }
    } finally {
      fs.rmSync(hold, { force: true });
      for (const seam of ["e2e-ytdlp-stall-ms", "e2e-ffmpeg-stall-ms"]) {
        fs.rmSync(path.join(DATA_DIR, seam), { force: true });
      }
      await client.save({
        downloadFolder: downloads,
        embedMetadata: false,
        convertEnabled: false,
        keepOriginalAfterConvert: true,
      });
    }
  });

  async function unreportedMedia(modes) {
    await waitForAppReady();
    const client = await openClient();
    const hold = path.join(fixtures, "metadata-hold");
    const fault = path.join(DATA_DIR, "e2e-path-list-fault");
    try {
      for (const mode of modes) {
        const out = path.join(downloads, mode);
        fs.mkdirSync(out);
        const url = `${media}/list.html?missing=${mode}`;
        const shutdown = mode === "shutdown-2";
        const index =
          shutdown || mode.startsWith("cancel") ? Number(mode.at(-1)) : 0;
        await client.save({
          downloadFolder: out,
          embedMetadata: Boolean(index),
          convertEnabled: mode === "omit-convert",
          convertFormat: "m4a",
          keepOriginalAfterConvert: true,
          gpuAcceleration: false,
        });
        if (index) {
          fs.rmSync(`${hold}.ready`, { force: true });
          fs.writeFileSync(hold, `list-${index}]`);
        } else {
          fs.writeFileSync(fault, mode === "stat" ? "stat" : "omit");
        }
        const requestId = newRequestId();
        const reply = await submit(
          client,
          fields(url, { playlist: { mode: "all" } }),
          { requestId },
        );
        assert.equal(reply.status, "started", JSON.stringify(reply));
        let siblingHash;
        let done;
        if (index) {
          try {
            await browser.waitUntil(() => fs.existsSync(`${hold}.ready`), {
              timeout: 30_000,
            });
            const before = filesUnder(out);
            const paths = before.find((name) =>
              path.basename(name).startsWith(".rosi-path-"),
            );
            const reported = fs
              .readFileSync(paths, "utf8")
              .split(/\r?\n/)
              .filter(Boolean);
            assert.equal(reported.length, index - 1);
            if (reported.length) siblingHash = hashFile(reported[0]);
            const pending = before.find((name) =>
              name.includes(`list-${index}].mp4`),
            );
            assert.equal(
              hashFile(pending),
              hashFile(path.join(fixtures, "tone.mp4")),
            );
          } finally {
            if (shutdown) {
              const approval = path.join(DATA_DIR, "e2e-confirm-active-close");
              fs.writeFileSync(approval, "");
              await browser.execute((ticket) => {
                const bridge = window.__ROSI_E2E__.api;
                const flush = bridge.notifySettingsFlushed;
                bridge.notifySettingsFlushed = (generation) =>
                  flush(generation, ticket);
              }, client.ticket());
              globalThis.rosiMainWindowClosed = true;
              await executeClosing(() => {
                void window.__TAURI__.window.getCurrentWindow().close();
              });
              const log = path.join(DATA_DIR, "logs", "rosi.log");
              await browser.waitUntil(
                () =>
                  fs.readFileSync(log, "utf8").includes("Main window closed."),
                {
                  timeout: 30_000,
                  timeoutMsg: "active download did not close",
                },
              );
              assert.equal(fs.existsSync(approval), false);
              const history = path.join(DATA_DIR, "download-activity.json");
              done = JSON.parse(fs.readFileSync(history, "utf8")).items.find(
                (row) => row.url === url,
              );
              assert.ok(done, "shutdown lost the completion");
            } else {
              await cancelRequest(requestId);
            }
          }
        }
        done ??= await activity(url);
        assert.equal(
          done.outcome,
          index ? "cancelled" : "failed",
          JSON.stringify(done),
        );
        const recovered = verifyRecovery(out, done);
        const saved = done.outputPaths ?? [];
        if (index) {
          assert.equal(saved.length, index - 1);
          if (index === 2) assert.equal(hashFile(saved[0]), siblingHash);
        } else {
          assert.equal(fs.existsSync(fault), false);
          if (mode === "stat") assert.match(done.error, /inspect/i);
          else assert.equal(saved.length, mode === "omit-convert" ? 2 : 1);
          for (const file of saved.filter((name) => name.endsWith(".mp4"))) {
            assert.equal(
              hashFile(file),
              hashFile(path.join(fixtures, "tone.mp4")),
            );
          }
        }
        assert.equal(
          saved.filter((file) => file.endsWith(".mp4")).length +
            recovered.files.length,
          index || 2,
        );
        assert.ok(saved.every((file) => path.dirname(file) === out));
        assert.equal(
          done.sizeBytes ?? 0,
          saved.reduce((n, file) => n + fs.statSync(file).size, 0),
        );
        record(`unreported-media-${mode}`, {
          done,
          recovered,
          siblingHash,
          invariantPassed: true,
        });
      }
    } finally {
      fs.rmSync(hold, { force: true });
      fs.rmSync(fault, { force: true });
      if (!globalThis.rosiMainWindowClosed)
        await client.save({
          downloadFolder: downloads,
          embedMetadata: false,
          convertEnabled: false,
        });
    }
  }

  it("keeps completed playlist entries missing from the final path list", () =>
    unreportedMedia(["cancel-1", "cancel-2", "stat", "omit", "omit-convert"]));

  it("preserves completed playlist files, captions, final paths, and GPU generations", async () => {
    await waitForAppReady();

    try {
      const url = `${media}/partial-download-list.html?audit3-ytdlp-failure=1`;
      const completion = await download(url, { playlist: { mode: "all" } });
      const outputPaths = completion.outputPaths ?? [];
      const visiblePartials = fs
        .readdirSync(downloads)
        .filter((name) => name.endsWith(".part"));
      const outputBytes = outputPaths.reduce(
        (total, file) => total + fs.statSync(file).size,
        0,
      );
      record("playlist-ytdlp-failure-preserves-complete-entry", {
        outcome: completion.outcome,
        outputPaths,
        failedPaths: completion.failedPaths ?? [],
        sizeBytes: completion.sizeBytes,
        outputBytes,
        stageDirectories: stageDirectories(),
        visiblePartials,
        invariantPassed:
          completion.outcome === "failed" &&
          outputPaths.length === 1 &&
          outputPaths.every(
            (file) => fs.existsSync(file) && !file.includes(".rosi-download-"),
          ) &&
          completion.sizeBytes === outputBytes &&
          visiblePartials.length === 0 &&
          stageDirectories().length === 0,
      });
    } catch (error) {
      record("playlist-ytdlp-failure-preserves-complete-entry", {
        error: String(error),
        invariantPassed: false,
      });
    }

    try {
      const url = `${media}/cancel-download-list.html?audit3-ytdlp-cancel=1`;
      const oldId = (await api("getDownloadActivity")).data.entries[0]?.id;
      const started = await api("downloadVideo", {
        url,
        outputPath: downloads,
        playlist: { mode: "all" },
        convertEnabled: false,
        hookBrowser: false,
      });
      assert.equal(started.ok, true, JSON.stringify(started));
      let staged = [];
      await browser.waitUntil(
        () => {
          staged = stageDirectories().flatMap(filesUnder);
          return (
            staged.some((file) => /\.(?:mp4|mkv|webm)$/i.test(file)) &&
            staged.some((file) => file.endsWith(".part"))
          );
        },
        {
          timeout: 45_000,
          interval: 50,
          timeoutMsg: "Playlist did not reach partial second entry",
        },
      );
      await api("cancelDownload");
      const completion = await activity(url, oldId);
      const outputPaths = completion.outputPaths ?? [];
      const visiblePartials = filesUnder(downloads).filter((file) =>
        file.endsWith(".part"),
      );
      const outputBytes = outputPaths.reduce(
        (total, file) => total + fs.statSync(file).size,
        0,
      );
      record("playlist-ytdlp-cancel-preserves-complete-entry", {
        outcome: completion.outcome,
        staged,
        outputPaths,
        failedPaths: completion.failedPaths ?? [],
        sizeBytes: completion.sizeBytes,
        outputBytes,
        visiblePartials,
        invariantPassed:
          completion.outcome === "cancelled" &&
          outputPaths.length === 1 &&
          outputPaths.every(
            (file) => fs.existsSync(file) && !file.includes(".rosi-download-"),
          ) &&
          completion.sizeBytes === outputBytes &&
          visiblePartials.length === 0 &&
          stageDirectories().length === 0,
      });
    } catch (error) {
      record("playlist-ytdlp-cancel-preserves-complete-entry", {
        error: String(error),
        invariantPassed: false,
      });
    }

    try {
      const ready = process.env.ROSI_REPAIRS_CODEC_PROBE_READY;
      fs.rmSync(ready, { force: true });
      const url = `${media}/cancel-same-extension-list.html?audit3-final-session-path=1`;
      const oldId = (await api("getDownloadActivity")).data.entries[0]?.id;
      const started = await api("downloadVideo", {
        url,
        outputPath: downloads,
        playlist: { mode: "all" },
        convertEnabled: true,
        convertFormat: "mp4",
        keepOriginal: false,
        hookBrowser: false,
        gpuAcceleration: false,
      });
      assert.equal(started.ok, true, JSON.stringify(started));
      await browser.waitUntil(() => fs.existsSync(ready), {
        timeout: 30_000,
        interval: 50,
        timeoutMsg: "Same-extension playlist did not reach codec probe",
      });
      const firstOutput = fs
        .readdirSync(downloads)
        .filter(
          (name) =>
            /cancel-same-extension-list-1.*\.mp4$/i.test(name) &&
            !name.startsWith(".rosi-"),
        )
        .map((name) => path.join(downloads, name));
      await api("cancelDownload");
      const completion = await activity(url, oldId);
      // The cancelled entry's original is published while cancellation
      // completes, so look for it afterwards.
      const secondOriginal = fs
        .readdirSync(downloads)
        .filter((name) => /\.webm$/i.test(name) && !name.startsWith(".rosi-"))
        .map((name) => path.join(downloads, name));
      const outputPaths = completion.outputPaths ?? [];
      const outputBytes = outputPaths.reduce(
        (total, file) => total + fs.statSync(file).size,
        0,
      );
      record("same-extension-cancel-records-final-path", {
        outcome: completion.outcome,
        firstOutput,
        secondOriginal,
        outputPaths,
        format: completion.format,
        sizeBytes: completion.sizeBytes,
        outputBytes,
        stageDirectories: stageDirectories(),
        invariantPassed:
          completion.outcome === "cancelled" &&
          firstOutput.length === 1 &&
          secondOriginal.length === 1 &&
          outputPaths.length === 2 &&
          outputPaths.includes(firstOutput[0]) &&
          outputPaths.includes(secondOriginal[0]) &&
          outputPaths.every(
            (output) =>
              fs.existsSync(output) && !output.includes(".rosi-download-"),
          ) &&
          completion.format === "webm" &&
          completion.sizeBytes === outputBytes &&
          stageDirectories().length === 0,
      });
    } catch (error) {
      record("same-extension-cancel-records-final-path", {
        error: String(error),
        invariantPassed: false,
      });
    }

    try {
      // Settings accept only an executable named ffmpeg.
      const failingDirectory = path.join(directory, "conversion-failure");
      fs.mkdirSync(failingDirectory, { recursive: true });
      const failingFfmpeg = path.join(failingDirectory, "ffmpeg");
      fs.writeFileSync(failingFfmpeg, "#!/bin/sh\nexit 23\n", { mode: 0o700 });
      fs.chmodSync(failingFfmpeg, 0o700);
      const configured = await api("saveSettings", {
        ffmpegPath: failingFfmpeg,
      });
      assert.equal(configured.ok, true, JSON.stringify(configured));
      const url = `${media}/plain-source.mkv?audit3-conversion-failure-output=1`;
      const completion = await download(url, {
        convertEnabled: true,
        convertFormat: "mp4",
        keepOriginal: false,
        writeSubtitles: false,
      });
      const outputPaths = completion.outputPaths ?? [];
      const failedPaths = completion.failedPaths ?? [];
      const preserved = fs
        .readdirSync(downloads)
        .filter((name) => /^plain-source.*\.mkv$/i.test(name))
        .map((name) => path.join(downloads, name));
      const outputBytes = outputPaths.reduce(
        (total, file) => total + fs.statSync(file).size,
        0,
      );
      record("conversion-failure-records-preserved-final-original", {
        outcome: completion.outcome,
        outputPath: completion.outputPath,
        outputPaths,
        failedPaths,
        preserved,
        format: completion.format,
        sizeBytes: completion.sizeBytes,
        outputBytes,
        invariantPassed:
          completion.outcome === "failed" &&
          preserved.length === 1 &&
          outputPaths.length === 1 &&
          outputPaths[0] === preserved[0] &&
          failedPaths.includes(preserved[0]) &&
          completion.outputPath === preserved[0] &&
          completion.format === "mkv" &&
          completion.sizeBytes === outputBytes &&
          fs.existsSync(preserved[0]) &&
          stageDirectories().length === 0,
      });
    } catch (error) {
      record("conversion-failure-records-preserved-final-original", {
        error: String(error),
        invariantPassed: false,
      });
    } finally {
      const restored = await api("saveSettings", {
        ffmpegPath: process.env.ROSI_REPAIRS_FFMPEG,
      });
      assert.equal(restored.ok, true, JSON.stringify(restored));
    }

    try {
      const url = `${media}/probe-unknown-caption.mkv?audit3-codec-probe-unreliable=1`;
      const completion = await download(url, {
        convertEnabled: true,
        convertFormat: "mp4",
        keepOriginal: false,
        writeSubtitles: false,
      });
      const outputPaths = completion.outputPaths ?? [];
      const originals = fs
        .readdirSync(downloads)
        .filter((name) => /^probe-unknown-caption.*\.mkv$/i.test(name));
      record("unreliable-codec-probe-retains-embedded-caption-source", {
        outcome: completion.outcome,
        outputPaths,
        outputPath: completion.outputPath,
        originals,
        invariantPassed:
          completion.outcome === "success" &&
          Boolean(
            completion.outputPath && fs.existsSync(completion.outputPath),
          ) &&
          originals.length === 1 &&
          outputPaths.includes(completion.outputPath) &&
          outputPaths.includes(path.join(downloads, originals[0])),
      });
    } catch (error) {
      record("unreliable-codec-probe-retains-embedded-caption-source", {
        error: String(error),
        invariantPassed: false,
      });
    }

    try {
      const url = `${media}/subtitled-source.mkv?audit3-embedded-caption=1`;
      const completion = await download(url, {
        convertEnabled: true,
        convertFormat: "mp4",
        keepOriginal: false,
        writeSubtitles: false,
      });
      const output = completion.outputPath;
      const subtitleCodecs = output
        ? probeStreams(output)
            .filter((stream) => stream.codec_type === "subtitle")
            .map((stream) => stream.codec_name)
        : [];
      const originals = fs
        .readdirSync(downloads)
        .filter((name) => /^subtitled-source.*\.mkv$/i.test(name));
      record("embedded-subtitle-survives-mp4-conversion", {
        outcome: completion.outcome,
        outputPath: output,
        subtitleCodecs,
        originals,
        invariantPassed:
          completion.outcome === "success" &&
          Boolean(output && fs.existsSync(output)) &&
          subtitleCodecs.length === 1 &&
          subtitleCodecs[0] === "mov_text" &&
          originals.length === 0,
      });
    } catch (error) {
      record("embedded-subtitle-survives-mp4-conversion", {
        error: String(error),
        invariantPassed: false,
      });
    }

    for (const [name, url, format] of [
      [
        "conversion-selects-only-the-inspected-primary-video-track",
        `${media}/mixed-video-tracks.mkv?audit3-mixed-video-tracks=1`,
        "mp4",
      ],
      [
        "conversion-excludes-attached-cover-art-from-video-selection",
        `${media}/cover-art-source.mp4?audit3-cover-art=1`,
        // MKV is no longer a conversion target; MOV exercises the same
        // video-stream selection.
        "mov",
      ],
    ]) {
      try {
        const completion = await download(url, {
          convertEnabled: true,
          convertFormat: format,
          keepOriginal: false,
          writeSubtitles: false,
        });
        const streams = completion.outputPath
          ? probeStreams(completion.outputPath)
          : [];
        const videoCodecs = streams
          .filter((stream) => stream.codec_type === "video")
          .map((stream) => stream.codec_name);
        const audioCodecs = streams
          .filter((stream) => stream.codec_type === "audio")
          .map((stream) => stream.codec_name);
        record(name, {
          outcome: completion.outcome,
          outputPath: completion.outputPath,
          videoCodecs,
          audioCodecs,
          invariantPassed:
            completion.outcome === "success" &&
            Boolean(
              completion.outputPath && fs.existsSync(completion.outputPath),
            ) &&
            videoCodecs.length === 1 &&
            videoCodecs[0] === "mpeg4" &&
            audioCodecs.length === 1 &&
            audioCodecs[0] === "aac",
        });
      } catch (error) {
        record(name, { error: String(error), invariantPassed: false });
      }
    }

    for (const [name, url, fixture, format] of [
      [
        "external-caption-survives-mp4-conversion",
        `${media}/sidecar-source.mkv?audit3-external-caption=mp4`,
        process.env.ROSI_AUDIT3_SIDECAR_FIXTURE,
        "mp4",
      ],
      [
        "external-caption-survives-audio-conversion",
        `${media}/audio-sidecar-source.mkv?audit3-external-caption=m4a`,
        process.env.ROSI_AUDIT3_AUDIO_SIDECAR_FIXTURE,
        "m4a",
      ],
    ]) {
      try {
        const attempt = await sidecarDownload(url, fixture, format);
        const completion = attempt.completion;
        const matches = fs
          .readdirSync(downloads)
          .filter((entry) => entry.endsWith(".en.srt"));
        // The staged caption is published beside the final output.
        const publishedSidecar = completion.outputPath
          ? path.join(
              downloads,
              `${path.basename(
                completion.outputPath,
                path.extname(completion.outputPath),
              )}.en.srt`,
            )
          : null;
        const sidecarExists = Boolean(
          publishedSidecar && fs.existsSync(publishedSidecar),
        );
        record(name, {
          outcome: completion.outcome,
          outputPath: completion.outputPath,
          sidecarPath: publishedSidecar,
          sidecarSha256: sidecarExists
            ? hash(fs.readFileSync(publishedSidecar))
            : null,
          expectedSidecarSha256: attempt.sidecarHash,
          matches,
          invariantPassed:
            completion.outcome === "success" &&
            Boolean(
              completion.outputPath && fs.existsSync(completion.outputPath),
            ) &&
            sidecarExists &&
            hash(fs.readFileSync(publishedSidecar)) === attempt.sidecarHash &&
            matches.length === attempt.sidecarCountBefore + 1,
        });
      } catch (error) {
        record(name, { error: String(error), invariantPassed: false });
      }
    }

    try {
      const ready = process.env.ROSI_AUDIT3_CAPTION_ENUMERATION_READY;
      const release = process.env.ROSI_AUDIT3_CAPTION_ENUMERATION_RELEASE;
      const url = `${media}/caption-enumeration-failure.mkv?audit3-caption-enumeration=1`;
      const attempt = await sidecarDownload(
        url,
        process.env.ROSI_AUDIT3_SIDECAR_FIXTURE,
        "mp4",
        async ({ sidecar }) => {
          await browser.waitUntil(() => fs.existsSync(ready), {
            timeout: 30_000,
            interval: 25,
            timeoutMsg:
              "Caption enumeration fixture did not reach its permission barrier",
          });
          fs.renameSync(sidecar, `${sidecar}.recovery`);
          fs.writeFileSync(release, "go\n");
        },
      );
      const recoveredCaption = filesUnder(attempt.stage).find(
        (file) => hash(fs.readFileSync(file)) === attempt.sidecarHash,
      );
      const outputPaths = attempt.completion.outputPaths ?? [];
      const originalMedia = fs
        .readdirSync(downloads)
        .filter((name) => /^caption-enumeration-failure.*\.mkv$/i.test(name))
        .map((name) => path.join(downloads, name));
      record("caption-enumeration-error-retains-recovery-and-final-path", {
        outcome: attempt.completion.outcome,
        outputPaths,
        outputPath: attempt.completion.outputPath,
        originalMedia,
        stage: attempt.stage,
        sidecar: attempt.sidecar,
        recoveredCaption,
        recoveredCaptionSha256: recoveredCaption
          ? hash(fs.readFileSync(recoveredCaption))
          : null,
        expectedSidecarSha256: attempt.sidecarHash,
        invariantPassed:
          attempt.completion.outcome === "failed" &&
          Boolean(
            attempt.completion.outputPath &&
            fs.existsSync(attempt.completion.outputPath),
          ) &&
          outputPaths.includes(attempt.completion.outputPath) &&
          originalMedia.length === 1 &&
          outputPaths.includes(originalMedia[0]) &&
          fs.existsSync(originalMedia[0]) &&
          recoveredCaption !== undefined &&
          hash(fs.readFileSync(recoveredCaption)) === attempt.sidecarHash &&
          fs.existsSync(attempt.stage),
      });
    } catch (error) {
      fs.writeFileSync(
        process.env.ROSI_AUDIT3_CAPTION_ENUMERATION_RELEASE,
        "go\n",
      );
      record("caption-enumeration-error-retains-recovery-and-final-path", {
        error: String(error),
        invariantPassed: false,
      });
    }

    try {
      const ready = process.env.ROSI_AUDIT3_CAPTION_RACE_READY;
      const release = process.env.ROSI_AUDIT3_CAPTION_RACE_RELEASE;
      const replacement = Buffer.from(
        "1\n00:00:00,000 --> 00:00:04,000\nreplacement caption\n\n",
      );
      const originalSidecarCount = fs
        .readdirSync(downloads)
        .filter(
          (name) =>
            name.startsWith("caption-identity-race") &&
            name.endsWith(".en.srt"),
        ).length;
      const url = `${media}/caption-identity-race.mkv?audit3-caption-identity-race=1`;
      const attempt = await sidecarDownload(
        url,
        process.env.ROSI_AUDIT3_SIDECAR_FIXTURE,
        "mp4",
        async ({ sidecar }) => {
          await browser.waitUntil(() => fs.existsSync(ready), {
            timeout: 30_000,
            interval: 25,
            timeoutMsg:
              "Caption identity fixture did not reach its publication barrier",
          });
          const replacementPath = `${sidecar}.replacement`;
          fs.writeFileSync(replacementPath, replacement);
          fs.renameSync(replacementPath, sidecar);
          fs.writeFileSync(release, "go\n");
        },
      );
      const outputPaths = attempt.completion.outputPaths ?? [];
      const originalMedia = fs
        .readdirSync(downloads)
        .filter((name) => /^caption-identity-race.*\.mkv$/i.test(name))
        .map((name) => path.join(downloads, name));
      const stageReplacement = fs.existsSync(attempt.sidecar)
        ? fs.readFileSync(attempt.sidecar)
        : null;
      const publishedSidecars = fs
        .readdirSync(downloads)
        .filter(
          (name) =>
            name.startsWith("caption-identity-race") &&
            name.endsWith(".en.srt"),
        );
      record("caption-replacement-is-not-published-as-owned-sidecar", {
        outcome: attempt.completion.outcome,
        outputPaths,
        outputPath: attempt.completion.outputPath,
        originalMedia,
        sidecar: attempt.sidecar,
        stageReplacementSha256: stageReplacement
          ? hash(stageReplacement)
          : null,
        expectedReplacementSha256: hash(replacement),
        publishedSidecars,
        originalSidecarCount,
        invariantPassed:
          attempt.completion.outcome === "failed" &&
          Boolean(
            attempt.completion.outputPath &&
            fs.existsSync(attempt.completion.outputPath),
          ) &&
          outputPaths.includes(attempt.completion.outputPath) &&
          originalMedia.length === 1 &&
          outputPaths.includes(originalMedia[0]) &&
          fs.existsSync(originalMedia[0]) &&
          stageReplacement !== null &&
          hash(stageReplacement) === hash(replacement) &&
          publishedSidecars.length === originalSidecarCount,
      });
    } catch (error) {
      fs.writeFileSync(process.env.ROSI_AUDIT3_CAPTION_RACE_RELEASE, "go\n");
      record("caption-replacement-is-not-published-as-owned-sidecar", {
        error: String(error),
        invariantPassed: false,
      });
    }

    try {
      const url = `${media}/subtitled-source.mkv?audit3-audio-container-embedded=1`;
      const completion = await download(url, {
        convertEnabled: true,
        convertFormat: "m4a",
        keepOriginal: false,
        writeSubtitles: false,
      });
      const originals = fs
        .readdirSync(downloads)
        .filter((name) => /^subtitled-source.*\.mkv$/i.test(name));
      record("audio-conversion-retains-embedded-caption-source", {
        outcome: completion.outcome,
        outputPath: completion.outputPath,
        outputPaths: completion.outputPaths ?? [],
        originals,
        invariantPassed:
          completion.outcome === "success" &&
          Boolean(
            completion.outputPath && fs.existsSync(completion.outputPath),
          ) &&
          originals.length === 1 &&
          (completion.outputPaths ?? []).includes(completion.outputPath) &&
          (completion.outputPaths ?? []).includes(
            path.join(downloads, originals[0]),
          ),
      });
    } catch (error) {
      record("audio-conversion-retains-embedded-caption-source", {
        error: String(error),
        invariantPassed: false,
      });
    }

    try {
      const savedA = await api("saveSettings", {
        ffmpegPath: process.env.ROSI_AUDIT3_GPU_PROBE_A,
      });
      assert.equal(savedA.ok, true, JSON.stringify(savedA));
      await browser.execute(() => {
        window.audit3GpuProbeA = { settled: false, result: null };
        window.__ROSI_E2E__.api.detectGpu().then(
          (result) => {
            window.audit3GpuProbeA = { settled: true, result };
          },
          (error) => {
            window.audit3GpuProbeA = { settled: true, error: String(error) };
          },
        );
      });
      await browser.waitUntil(
        () => fs.existsSync(process.env.ROSI_AUDIT3_GPU_PROBE_A_READY),
        {
          timeout: 15_000,
          interval: 25,
        },
      );
      const savedB = await api("saveSettings", {
        ffmpegPath: process.env.ROSI_AUDIT3_GPU_PROBE_B,
      });
      assert.equal(savedB.ok, true, JSON.stringify(savedB));
      fs.writeFileSync(process.env.ROSI_AUDIT3_GPU_PROBE_A_RELEASE, "go\n");
      await browser.waitUntil(
        () => browser.execute(() => window.audit3GpuProbeA?.settled === true),
        {
          timeout: 15_000,
          interval: 25,
        },
      );
      const probeA = await browser.execute(() => window.audit3GpuProbeA);
      const probeB = await api("detectGpu");
      const tracePath = process.env.ROSI_AUDIT3_GPU_PROBE_B_TRACE;
      const trace = fs.existsSync(tracePath)
        ? fs
            .readFileSync(tracePath, "utf8")
            .split(/\r?\n/)
            .filter(Boolean)
            .map((line) => JSON.parse(line))
        : [];
      record("gpu-cache-bound-to-ffmpeg-generation", {
        probeA: probeA.result ?? null,
        probeAError: probeA.error ?? null,
        probeB,
        probeBTrace: trace,
        invariantPassed:
          probeA.settled === true &&
          probeA.result?.nvidia === true &&
          probeB.nvidia === false &&
          trace.some((entry) => entry.encoder === "h264_nvenc"),
      });
      await api("saveSettings", {
        ffmpegPath: process.env.ROSI_REPAIRS_FFMPEG,
      });
    } catch (error) {
      fs.writeFileSync(process.env.ROSI_AUDIT3_GPU_PROBE_A_RELEASE, "go\n");
      record("gpu-cache-bound-to-ffmpeg-generation", {
        error: String(error),
        invariantPassed: false,
      });
    }

    assert.deepEqual(
      failures,
      [],
      `Repair invariants failed: ${failures.join(", ")}`,
    );
  });

  // Last, since this closes the real main window and reads the flushed history.
  it("preserves the second completed file at shutdown", () =>
    unreportedMedia(["shutdown-2"]));
});
