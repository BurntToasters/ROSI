import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { api, waitForAppReady } from "../../helpers/app-bridge.js";

// Wave 2 sidecars.rs: a custom ffmpegPath that is a directory, a non-executable
// file, or a symlink to a non-runnable target is not used. effective_ffmpeg logs
// one warning and falls back to the bundled FFmpeg, so the download still
// succeeds. The warning text is in src-tauri/src/sidecars.rs. Each case reads
// the app's own log file (ROSI_E2E_DATA_DIR/logs/rosi.log) and the download
// result; no test is skipped for a missing FFmpeg, because the gate requires it.
const MEDIA = process.env.ROSI_E2E_MEDIA_URL;
const DOWNLOADS = process.env.ROSI_E2E_DOWNLOADS;
const DATA_DIR = process.env.ROSI_E2E_DATA_DIR;
const HAS_FFMPEG = process.env.ROSI_E2E_HAS_FFMPEG === "1";
const FALLBACK_WARNING =
  "Custom ffmpeg path is missing, remote, not a file, or not executable, falling back: ";

function readLog() {
  const file = path.join(DATA_DIR, "logs", "rosi.log");
  return fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
}

async function extractWith(ffmpegPath, label) {
  const url = `${MEDIA}/tone.mp4?ffmpeg-fallback=${label}`;
  const before = readLog().split(FALLBACK_WARNING).length - 1;
  const started = await api("downloadVideo", {
    url,
    outputPath: DOWNLOADS,
    audioOnly: true,
    audioOutputFormat: "mp3",
    ffmpegPath,
    hookBrowser: false,
    gpuAcceleration: false,
  });
  assert.equal(started.ok, true, JSON.stringify(started));
  const deadline = Date.now() + 120_000;
  let entry = null;
  while (Date.now() < deadline) {
    const rows = (await api("getDownloadActivity")).data.entries;
    entry = rows.find((item) => item.url === url) ?? null;
    if (entry) break;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  assert.ok(entry, `${label}: no activity entry for the download`);
  assert.equal(entry.outcome, "success", entry.error ?? entry.statusMessage);
  const after = readLog().split(FALLBACK_WARNING).length - 1;
  const warnings = readLog()
    .split("\n")
    .filter(
      (line) => line.includes(FALLBACK_WARNING) && line.includes(ffmpegPath),
    );
  assert.ok(
    after > before && warnings.length > 0,
    `${label}: no fallback warning naming ${ffmpegPath}`,
  );
  return { outcome: entry.outcome, warnings: warnings.length };
}

// The gate reads skip records from the results file; launcher-reuse.spec.js uses
// the same record.
function recordGateSkip(name, reason) {
  const resultsPath = process.env.ROSI_E2E_RESULTS;
  if (!resultsPath) return;
  let records = [];
  if (fs.existsSync(resultsPath)) {
    const parsed = JSON.parse(fs.readFileSync(resultsPath, "utf8"));
    if (Array.isArray(parsed)) records = parsed;
  }
  records.push({ name, skipped: true, reason });
  fs.writeFileSync(resultsPath, `${JSON.stringify(records, null, 2)}\n`);
}

describe("V5 Wave 2: a custom FFmpeg path that cannot run falls back", () => {
  let root;

  if (process.platform === "win32") {
    it("records the fallback cases as not applicable on Windows", () => {
      recordGateSkip(
        "ffmpeg-path-fallback",
        "platform: win32; the runnable check has no execute bit on Windows and accepts any file with an ffmpeg name (src-tauri/src/sidecars.rs)",
      );
    });
    return;
  }

  before(async () => {
    assert.ok(
      HAS_FFMPEG,
      "ROSI_E2E_HAS_FFMPEG is not 1; the gate needs real FFmpeg",
    );
    assert.ok(MEDIA && DOWNLOADS && DATA_DIR, "E2E env is not set");
    root = fs.mkdtempSync(path.join(DOWNLOADS, "ffmpeg-fallback-"));
    await waitForAppReady();
  });

  after(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("falls back when the custom path is a directory named ffmpeg", async () => {
    const dir = path.join(root, "dir", "ffmpeg");
    fs.mkdirSync(dir, { recursive: true });
    const result = await extractWith(dir, "directory");
    assert.equal(result.outcome, "success");
  });

  it("falls back when the custom file is not executable", async () => {
    const file = path.join(root, "noexec", "ffmpeg");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "not a program");
    fs.chmodSync(file, 0o644);
    const result = await extractWith(file, "not-executable");
    assert.equal(result.outcome, "success");
  });

  it("falls back when the custom path is a symlink to a non-runnable target", async () => {
    const target = path.join(root, "target", "ffmpeg-noexec");
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, "not a program");
    fs.chmodSync(target, 0o644);
    const link = path.join(root, "link", "ffmpeg");
    fs.mkdirSync(path.dirname(link), { recursive: true });
    fs.symlinkSync(target, link);
    const result = await extractWith(link, "symlink");
    assert.equal(result.outcome, "success");
  });
});
