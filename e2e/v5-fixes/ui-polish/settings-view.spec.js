// The settings view over the Rust settings authority: edits show at once, reach
// Rust in order, and nothing is lost. Failure inventory:
// settings-view.failure-modes.md.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { browser } from "@wdio/globals";
import {
  api,
  clickById,
  reloadRenderer,
  restoreBridge,
  stubBridge,
  stubCalls,
  stubReplies,
  setControl,
  clickModalButton,
  waitForModal,
  waitFor,
  waitForAppReady,
  waitForAutoPreview,
  waitForBackendSetting,
} from "../../helpers/ui.js";
import { REPO_ROOT } from "../../helpers/profile.js";
import { legacyV4Settings } from "../../helpers/legacy-v4.js";
import { activity, startClips } from "../submit/support.js";

const DATA_DIR = process.env.ROSI_E2E_DATA_DIR;
const settingsPath = path.join(DATA_DIR ?? "", "settings.json");
const saveSeam = path.join(DATA_DIR ?? "", "e2e-settings-save.json");
const dialogSeam = path.join(DATA_DIR ?? "", "e2e-settings-dialog.json");
const PRIVACY_TEXT =
  "Your saved cookie or proxy settings changed. Review them before retrying.";
const MAX_PRESETS = 20;

const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const artifactDir = path.join(
  REPO_ROOT,
  "e2e",
  "artifacts",
  "v5-fixes-ui-polish",
  `${stamp}-settings-view-${process.pid}`,
);
const report = {
  suite: "v5-fixes-ui-polish-settings-view",
  startedAt: new Date().toISOString(),
  platform: process.platform,
  arch: process.arch,
  checks: [],
};

const sha256 = (value) =>
  crypto.createHash("sha256").update(value).digest("hex");

function sourceIdentity() {
  const git = (...args) =>
    execFileSync("git", args, {
      cwd: REPO_ROOT,
      maxBuffer: 256 * 1024 * 1024,
    });
  const untracked = git("ls-files", "--others", "--exclude-standard")
    .toString()
    .split("\n")
    .filter(Boolean)
    .sort();
  return {
    head: git("rev-parse", "HEAD").toString().trim(),
    dirtyPatchSha256: sha256(git("diff", "HEAD", "--binary")),
    untrackedFiles: untracked.map((file) => ({
      path: file,
      sha256: sha256(fs.readFileSync(path.join(REPO_ROOT, file))),
    })),
  };
}

function writeReport() {
  fs.mkdirSync(artifactDir, { recursive: true });
  const contents = `${JSON.stringify(report, null, 2)}\n`;
  fs.writeFileSync(path.join(artifactDir, "report.json"), contents);
  fs.writeFileSync(
    path.join(artifactDir, "report.json.sha256"),
    `${sha256(contents)}  report.json\n`,
  );
}

const readStored = () => JSON.parse(fs.readFileSync(settingsPath, "utf8"));
const armSave = (answer) => fs.writeFileSync(saveSeam, JSON.stringify(answer));
/** The armed edit has started once it removed the seam file. */
const saveStarted = () =>
  browser.waitUntil(() => !fs.existsSync(saveSeam), {
    timeout: 5_000,
    interval: 25,
    timeoutMsg: "the armed settings save never started",
  });

const view = () =>
  browser.execute(() => ({
    ...window.__ROSI_E2E__.modules.settings.settingsStore.settings,
  }));

const saveState = () =>
  browser.execute(() =>
    window.__ROSI_E2E__.modules.settings.settingsSaveState(),
  );

async function waitForSaveState(expected) {
  await waitFor(
    (state) =>
      window.__ROSI_E2E__.modules.settings.settingsSaveState() === state,
    `the settings never reached "${expected}"`,
    15_000,
    expected,
  );
}

/** Changes several controls in one page turn, as fast as a user could not. */
async function edit(controls) {
  await browser.execute((changes) => {
    for (const [id, value] of Object.entries(changes)) {
      const control = document.getElementById(id);
      if (!control) throw new Error(`missing control ${id}`);
      if (control.type === "checkbox") control.checked = value;
      else control.value = value;
      control.dispatchEvent(new Event("change", { bubbles: true }));
    }
  }, controls);
}

const controlValue = (id) =>
  browser.execute((target) => {
    const control = document.getElementById(target);
    return control.type === "checkbox" ? control.checked : control.value;
  }, id);

const footer = () =>
  browser.execute(() => {
    const feedback = document.getElementById("settingsSaveFeedback");
    return {
      state: feedback.dataset.state,
      text: feedback.querySelector(".settings-save-message").textContent.trim(),
      retryHidden: document.getElementById("retrySettingsSave").hidden,
    };
  });

/** Writes as another writer would: not through the renderer's settings store. */
async function writeElsewhere(values) {
  const result = await api("saveSettings", values);
  assert.equal(result.ok, true, JSON.stringify(result));
}

async function importWith(values) {
  const file = path.join(DATA_DIR, "e2e-view-import.json");
  fs.writeFileSync(
    file,
    JSON.stringify({ ...(await api("getSettings")), ...values }),
  );
  fs.writeFileSync(dialogSeam, JSON.stringify({ path: file }));
  const result = await api("importSettings");
  fs.rmSync(file, { force: true });
  assert.equal(result.ok, true, JSON.stringify(result));
}

const otherTheme = (...taken) =>
  ["light", "dark", "purple", "system"].find((theme) => !taken.includes(theme));

async function savePreset(name) {
  await browser.execute((value) => {
    document.getElementById("presetNameInput").value = value;
    document.getElementById("savePresetBtn").click();
  }, name);
}

const presetNames = () =>
  browser.execute(() =>
    [...document.getElementById("downloadPresetSelect").options].map((option) =>
      option.textContent.trim(),
    ),
  );

/** Fills the preset list to its limit and waits for the menu to show it. */
async function seedFullPresetList(options = {}) {
  const full = Array.from({ length: MAX_PRESETS }, (_, index) => ({
    id: `e2e-full-${index}`,
    name: `E2E Full ${index}`,
    profile: "best-video",
    ...options,
  }));
  await writeElsewhere({ downloadPresets: full });
  await waitFor(
    (name) =>
      [...document.getElementById("downloadPresetSelect").options].some(
        (option) => option.textContent.trim() === name,
      ),
    "the seeded presets never reached the list",
    10_000,
    full.at(-1).name,
  );
  return full;
}

async function resetApplication() {
  await browser.execute(() =>
    document.querySelector('[data-reset-section="application"]').click(),
  );
  await waitForModal("Reset Application Settings?");
  await clickModalButton("Reset Section");
  await waitForModal(false);
}

/** A real automatic lookup, observed at both ends of the bridge. */
async function previewLocally(clips) {
  await stubBridge("lookUpVideo", null, { forward: true });
  const before = (await stubReplies("lookUpVideo")).length;
  const url = `${clips.baseUrl}/clip.mp4?preview=${Date.now()}`;
  await setControl("url", url, { input: true });
  await waitForAutoPreview();
  await browser.waitUntil(
    async () => (await stubReplies("lookUpVideo")).length > before,
    { timeout: 30_000, timeoutMsg: "the automatic lookup did not settle" },
  );
  await setControl("url", "", { input: true });
  return (await stubReplies("lookUpVideo")).at(-1);
}

async function prepareConversion() {
  assert.equal(process.env.ROSI_E2E_HAS_FFMPEG, "1", "requires real FFmpeg");
  const dir = fs.mkdtempSync(
    path.join(process.env.ROSI_E2E_DOWNLOADS, "keep-"),
  );
  await writeElsewhere({
    downloadFolder: dir,
    askDownloadLocation: false,
    upstreamProxy: "",
    hookBrowser: false,
    gpuAcceleration: false,
    embedMetadata: false,
    embedThumbnail: false,
    writeSubtitles: false,
    sponsorblockRemove: false,
    convertFormat: "m4a",
  });
  return dir;
}

async function checkConvertedFiles(dir, queue) {
  const url = `${process.env.ROSI_E2E_MEDIA_URL}/tone.mp4?retention=${Date.now()}`;
  assert.equal(await controlValue("keepOriginalToggle"), true);
  assert.equal(readStored().keepOriginalAfterConvert, true);
  await stubBridge("submitDownload", null, { forward: true });
  if (queue) {
    await api("clearQueue");
    await setControl("queueUrlInput", url, { input: true });
    await clickById("addToQueueBtn");
    const queued = async () =>
      (await api("getQueue")).find((row) => row.url === url);
    await browser.waitUntil(queued, { timeout: 15_000 });
    assert.equal((await queued()).request.keepOriginal, true);
    await waitFor(
      () => !document.getElementById("startQueueBtn").disabled,
      "queue start stayed disabled",
    );
    await clickById("startQueueBtn");
  } else {
    await setControl("url", url, { input: true });
    await waitFor(
      () => !document.getElementById("downloadBtn").disabled,
      "download stayed disabled",
    );
    await clickById("downloadBtn");
  }
  const result = async () => (await activity()).find((row) => row.url === url);
  await browser.waitUntil(result, {
    timeout: 60_000,
    timeoutMsg: "conversion never finished",
  });
  const row = await result();
  assert.equal(row.outcome, "success", row.statusMessage);
  assert.equal(row.request.keepOriginal, true);
  const [{ source }] = (await stubCalls("submitDownload")).at(-1);
  const described = await api("describeSubmission", source);
  assert.equal(described.data.request.keepOriginal, true);
  const files = fs.readdirSync(dir).filter((name) => /\.(mp4|m4a)$/.test(name));
  assert.deepEqual(files.map((name) => path.extname(name)).sort(), [
    ".m4a",
    ".mp4",
  ]);
  report.outputs ??= [];
  report.outputs.push({
    queue,
    presetApplied: source.presetApplied,
    hashes: files.map((name) => ({
      name,
      sha256: sha256(fs.readFileSync(path.join(dir, name))),
    })),
  });
  if (queue) await api("clearQueue");
}

/** Convert on and deleting originals, which turning Convert off must reset. */
async function seedDeletingOriginals() {
  await writeElsewhere({
    convertEnabled: true,
    keepOriginalAfterConvert: false,
    downloadMode: "compatible",
  });
  await waitFor(
    () =>
      document.getElementById("convertToggle").checked &&
      !document.getElementById("keepOriginalToggle").checked,
    "the seeded conversion settings never reached the controls",
  );
  assert.equal(readStored().keepOriginalAfterConvert, false);
}

async function assertOriginalsKept() {
  const stored = readStored();
  assert.equal(stored.convertEnabled, true, "Convert did not end up on");
  assert.equal(
    stored.keepOriginalAfterConvert,
    true,
    "Rust never saw Convert go off, so originals would still be deleted",
  );
  assert.equal(
    await controlValue("keepOriginalToggle"),
    true,
    "Keep original is not checked on screen",
  );
}

const wizard = () =>
  browser.execute(() => {
    const error = document.getElementById("wizard-error");
    return {
      active: document
        .getElementById("setup-wizard")
        .classList.contains("active"),
      nextDisabled: document.getElementById("wizard-next").disabled,
      nextText: document.getElementById("wizard-next").textContent.trim(),
      // Not named "error": WebDriver reads such a result as its own failure.
      errorText: error.hidden ? "" : error.textContent.trim(),
      appliedTheme: document.documentElement.dataset.theme,
    };
  });

async function waitForWizard(active) {
  await waitFor(
    (wanted) =>
      document.getElementById("setup-wizard")?.classList.contains("active") ===
      wanted,
    `the setup wizard did not ${active ? "open" : "close"}`,
    15_000,
    active,
  );
}

// What a click takes before it sends media work to Rust.
function takeTicket() {
  return browser.execute(() =>
    window.__ROSI_E2E__.modules.settings.settingsTicket(),
  );
}

// Whether Rust lets media work run on this ticket. A text with no link starts
// and queues nothing.
async function ticketAccepted(ticket) {
  const reply = await api("submitDownload", {
    requestId: `e2e-view-${Date.now()}`,
    source: { kind: "fields", text: "no link" },
    action: "queue",
    ticket,
  });
  assert.equal(reply.ok, true, reply.error?.message);
  assert.equal(reply.data.status, "refused", JSON.stringify(reply.data));
  return reply.data.code !== "settings";
}

describe("ROSI settings view over the Rust authority", () => {
  let original;

  before(async () => {
    assert.ok(DATA_DIR, "ROSI_E2E_DATA_DIR is not set");
    await waitForAppReady();
    report.source = sourceIdentity();
    writeReport();
  });

  beforeEach(async () => {
    await waitForSaveState("saved");
    original = await api("getSettings");
  });

  afterEach(async function () {
    report.checks.push({
      name: this.currentTest.title,
      status: this.currentTest.state ?? "failed",
    });
    writeReport();
    fs.rmSync(saveSeam, { force: true });
    fs.rmSync(dialogSeam, { force: true });
    await restoreBridge();
    await browser.execute(() => {
      window.__settingsViewStop?.();
      delete window.__settingsViewStop;
    });
    // Send whatever a failed case left behind before putting the values back.
    await browser.executeAsync((done) => {
      window.__ROSI_E2E__.modules.settings.flushSettings().then(done, done);
    });
    await writeElsewhere(original);
    await reloadRenderer();
  });

  after(() => {
    report.completedAt = new Date().toISOString();
    writeReport();
  });

  it("combines edits made during a slow save and loses none", async () => {
    const theme = otherTheme(original.theme);
    await browser.execute(() => {
      const bridge = window.__ROSI_E2E__.api;
      const send = bridge.updateSettings;
      window.__settingsViewSends = [];
      window.__settingsViewStop = () => {
        bridge.updateSettings = send;
      };
      bridge.updateSettings = (clientId, seq, change) => {
        window.__settingsViewSends.push({ seq, change });
        return send(clientId, seq, change);
      };
    });
    armSave({ delayMs: 2_000 });
    await edit({ notificationsToggle: !original.notifications });
    await saveStarted();
    await edit({ themeSelect: theme });
    await edit({ flatUiToggle: !original.flatUi });
    await edit({ consoleToggle: !original.showConsoleOutput });
    await waitForSaveState("saved");

    const sends = await browser.execute(() => window.__settingsViewSends);
    assert.equal(sends.length, 2, JSON.stringify(sends));
    assert.deepEqual(sends[1].change, {
      type: "patch",
      patch: {
        theme,
        flatUi: !original.flatUi,
        showConsoleOutput: !original.showConsoleOutput,
      },
    });
    assert.ok(sends[1].seq > sends[0].seq, "the sequence did not rise");
    const stored = readStored();
    const expected = {
      notifications: !original.notifications,
      theme,
      flatUi: !original.flatUi,
      showConsoleOutput: !original.showConsoleOutput,
    };
    const shown = await view();
    for (const [key, value] of Object.entries(expected)) {
      assert.equal(stored[key], value, `${key} was not stored`);
      assert.equal(shown[key], value, `${key} is not on screen`);
    }
  });

  it("keeps every newer value on screen while replies and events arrive", async () => {
    const theme = otherTheme(original.theme);
    await browser.executeAsync((done) => {
      const bridge = window.__ROSI_E2E__.api;
      const send = bridge.updateSettings;
      window.__settingsViewSamples = [];
      const sample = () =>
        setTimeout(() => {
          const { settings } =
            window.__ROSI_E2E__.modules.settings.settingsStore;
          window.__settingsViewSamples.push({
            notifications: settings.notifications,
            theme: settings.theme,
          });
        }, 0);
      bridge.updateSettings = async (...args) => {
        const result = await send(...args);
        sample();
        return result;
      };
      window.__TAURI__.event
        .listen("settings-changed", sample)
        .then((unlisten) => {
          window.__settingsViewStop = () => {
            unlisten();
            bridge.updateSettings = send;
          };
          done(true);
        });
    });
    armSave({ delayMs: 2_000 });
    await edit({ notificationsToggle: !original.notifications });
    await saveStarted();
    await edit({ themeSelect: theme });
    // Another writer lands while the first edit is still unanswered.
    await writeElsewhere({ flatUi: !original.flatUi });
    await waitFor(
      (flatUi) => document.getElementById("flatUiToggle").checked === flatUi,
      "the other writer's value never reached the controls",
      10_000,
      !original.flatUi,
    );
    assert.equal(await saveState(), "saving");
    assert.equal(
      await controlValue("notificationsToggle"),
      !original.notifications,
    );
    assert.equal(await controlValue("themeSelect"), theme);
    await waitForSaveState("saved");

    const samples = await browser.execute(() => window.__settingsViewSamples);
    assert.ok(samples.length >= 3, "too few replies and events were seen");
    for (const sample of samples) {
      assert.deepEqual(sample, {
        notifications: !original.notifications,
        theme,
      });
    }
    assert.equal((await view()).flatUi, !original.flatUi);
  });

  it("cannot let a save from before a reload overwrite a newer edit", async () => {
    const first = otherTheme(original.theme);
    const second = otherTheme(original.theme, first);
    armSave({ delayMs: 4_000 });
    const armed = Date.now();
    await edit({ themeSelect: first });
    await saveStarted();
    await reloadRenderer();
    await edit({ themeSelect: second });
    await waitForBackendSetting(
      "theme",
      second,
      "the edit after the reload was not stored",
    );
    // The held save answers after its delay and must be refused.
    await browser.pause(Math.max(0, armed + 5_000 - Date.now()));
    assert.equal(readStored().theme, second);
    assert.equal((await view()).theme, second);
    assert.equal(await saveState(), "saved");
  });

  it("keeps a failed edit over another writer and sends it with the next edit", async () => {
    const theme = otherTheme(original.theme);
    const preset = {
      id: "e2e-view-preset",
      name: "E2E View Preset",
      profile: "best-video",
    };
    armSave({ fail: true });
    await edit({ notificationsToggle: !original.notifications });
    await waitForSaveState("unsaved");
    const failed = await footer();
    assert.equal(failed.state, "error");
    assert.equal(failed.retryHidden, false);

    await writeElsewhere({
      theme,
      downloadPresets: [...(original.downloadPresets ?? []), preset],
    });
    await waitFor(
      (wanted) => document.getElementById("themeSelect").value === wanted,
      "the other writer's theme never reached the control",
      10_000,
      theme,
    );
    assert.equal(
      await browser.execute(() => document.documentElement.dataset.theme),
      theme,
    );
    assert.ok((await presetNames()).includes(preset.name));
    assert.equal(
      await controlValue("notificationsToggle"),
      !original.notifications,
      "the failed edit left the screen",
    );
    assert.equal(readStored().notifications, original.notifications);
    assert.equal(await saveState(), "unsaved");

    await edit({ flatUiToggle: !original.flatUi });
    await waitForSaveState("saved");
    const stored = readStored();
    assert.equal(stored.notifications, !original.notifications);
    assert.equal(stored.flatUi, !original.flatUi);
    assert.equal(stored.theme, theme);
  });

  it("retries a failed profile change and follows the profile", async () => {
    await clickById("profileCompatibleBtn");
    await waitForSaveState("saved");
    await edit({ convertToggle: true });
    await waitForSaveState("saved");

    armSave({ fail: true });
    await clickById("profileAudioBtn");
    await waitForSaveState("unsaved");
    assert.equal((await view()).downloadMode, "audio");
    assert.equal(readStored().downloadMode, "compatible");
    assert.equal(
      await browser.execute(
        () => document.getElementById("convertToggle").disabled,
      ),
      true,
      "Convert stayed usable under Audio Only",
    );

    await edit({ notificationsToggle: !original.notifications });
    await waitForSaveState("saved");
    const stored = readStored();
    assert.equal(stored.downloadMode, "audio");
    assert.equal(stored.audioOnly, true);
    assert.equal(stored.convertEnabled, false);
    assert.equal(stored.notifications, !original.notifications);
    assert.equal(await controlValue("convertToggle"), false);
    assert.equal((await view()).audioOnly, true);
  });

  it("shows a refused value's stored value and saves the other keys", async () => {
    const theme = otherTheme(original.theme);
    armSave({ delayMs: 1_500 });
    await edit({ notificationsToggle: !original.notifications });
    await saveStarted();
    // Both wait behind the first save, so they travel as one change.
    await edit({
      ffmpegPathInput: path.join(DATA_DIR, "missing-ffmpeg", "ffmpeg"),
      themeSelect: theme,
    });
    await waitForSaveState("saved");

    assert.equal(
      await controlValue("ffmpegPathInput"),
      original.ffmpegPath ?? "",
    );
    const stored = readStored();
    assert.equal(stored.ffmpegPath, original.ffmpegPath);
    assert.equal(stored.theme, theme);
    assert.equal(stored.notifications, !original.notifications);
    const shown = await footer();
    assert.equal(shown.state, "error");
    assert.equal(shown.retryHidden, true);
    assert.match(shown.text, /^This setting was not changed\. /);
    assert.match(shown.text, /Other settings were saved\.$/);
  });

  it("drops a failed preset and shows the refusal for a full list", async () => {
    const status = () =>
      browser.execute(() =>
        document.getElementById("presetStatus").textContent.trim(),
      );
    await seedFullPresetList();
    await savePreset("E2E One Too Many");
    await waitFor(
      () =>
        document
          .getElementById("presetStatus")
          .textContent.includes("Preset limit reached"),
      "the refusal for a full list was not shown",
    );
    assert.equal(
      await status(),
      "Preset limit reached (20). Delete one first.",
    );
    assert.ok(!(await presetNames()).includes("E2E One Too Many"));
    assert.equal(readStored().downloadPresets.length, MAX_PRESETS);
    assert.doesNotMatch((await footer()).text, /This setting was not changed/);

    await writeElsewhere({ downloadPresets: [] });
    armSave({ fail: true });
    await savePreset("E2E Failed Preset");
    await waitFor(
      () =>
        document.getElementById("presetStatus").textContent.trim() ===
        "Could not save the preset.",
      "the failed preset save was not reported",
    );
    assert.ok(!(await presetNames()).includes("E2E Failed Preset"));
    await edit({ notificationsToggle: !original.notifications });
    await waitForSaveState("saved");
    assert.deepEqual(
      readStored().downloadPresets,
      [],
      "a failed preset save was sent again",
    );
  });

  it("still repairs a failed save after a refused preset save", async () => {
    const full = await seedFullPresetList();
    const waitForPresetStatus = (text) =>
      waitFor(
        (wanted) =>
          document.getElementById("presetStatus").textContent.trim() === wanted,
        `the preset status never read "${text}"`,
        10_000,
        text,
      );
    // A failed overwrite, then a refusal, which writes nothing.
    const failThenRefuse = async () => {
      await waitForSaveState("saved");
      armSave({ fail: true });
      await savePreset(full[0].name);
      await waitForPresetStatus("Could not save the preset.");
      await savePreset("E2E One Too Many");
      await waitForPresetStatus("Preset limit reached (20). Delete one first.");
    };

    await failThenRefuse();
    assert.equal(
      await ticketAccepted(await takeTicket()),
      true,
      "downloads stayed refused after a refused preset save hid a failed one",
    );

    // Again, so the close check does not lean on the repair made just above.
    await failThenRefuse();
    const flushed = await browser.executeAsync((done) => {
      window.__ROSI_E2E__.modules.settings.flushSettings().then(done, done);
    });
    assert.equal(flushed, true, "the flush before a close did not succeed");
    const close = await api("updateSettings", 0, 0, {
      type: "e2eBarrier",
      ticket: await takeTicket(),
      lifecycle: true,
    });
    assert.equal(
      close.ok,
      true,
      `a window close would be refused after the flush: ${JSON.stringify(close)}`,
    );
  });

  for (const queue of [false, true]) {
    it(`keeps the applied preset after a ${queue ? "failed overwrite on queue replay" : "capacity refusal on Download"}`, async () => {
      const dir = await prepareConversion();
      const presets = await seedFullPresetList({
        convertEnabled: true,
        convertFormat: "m4a",
        keepOriginalAfterConvert: false,
      });
      await setControl("downloadPresetSelect", presets[0].id);
      await clickById("applyPresetBtn");
      await waitFor(
        () =>
          document
            .getElementById("presetStatus")
            .textContent.includes("Applied E2E Full 0"),
        "the deleting preset was not applied",
      );
      assert.equal(readStored().keepOriginalAfterConvert, false);
      await edit({ keepOriginalToggle: true });
      await waitForSaveState("saved");
      if (queue) armSave({ fail: true });
      await savePreset(queue ? presets[0].name : "E2E Full Extra");
      await waitFor(
        (expected) =>
          document
            .getElementById("presetStatus")
            .textContent.includes(expected),
        "the refused preset save was not reported",
        10_000,
        queue ? "Could not save" : "Preset limit",
      );
      assert.equal(await controlValue("downloadPresetSelect"), presets[0].id);
      await checkConvertedFiles(dir, queue);
    });
  }

  it("keeps a newer retention edit during a successful preset overwrite", async () => {
    const dir = await prepareConversion();
    const [preset] = await seedFullPresetList({
      convertEnabled: true,
      convertFormat: "m4a",
      keepOriginalAfterConvert: false,
    });
    await setControl("downloadPresetSelect", preset.id);
    await clickById("applyPresetBtn");
    await waitFor(
      () =>
        document
          .getElementById("presetStatus")
          .textContent.includes("Applied E2E Full 0"),
      "preset not applied",
    );
    await waitForSaveState("saved");
    armSave({ delayMs: 2000 });
    await savePreset(preset.name);
    await saveStarted();
    await edit({ keepOriginalToggle: true });
    await waitForSaveState("saved");
    assert.equal(
      readStored().downloadPresets[0].keepOriginalAfterConvert,
      false,
    );
    await checkConvertedFiles(dir, false);
  });

  for (const [section, label, control, value, key, expected] of [
    [
      "browser",
      "Browser Integration",
      "hookBrowserToggle",
      true,
      "hookBrowser",
      false,
    ],
    [
      "application",
      "Application",
      "updateChannelSelect",
      "beta",
      "updateChannel",
      "auto",
    ],
  ]) {
    it(`retires an earlier twice-failed patch after resetting ${section}`, async () => {
      await writeElsewhere({ [key]: expected });
      await waitForSaveState("saved");
      armSave({ fail: true, delayMs: 2500 });
      await edit({ [control]: value });
      await saveStarted();
      armSave({ fail: true });
      await browser.execute(
        (name) =>
          document.querySelector('[data-reset-section="' + name + '"]').click(),
        section,
      );
      await waitForModal(`Reset ${label} Settings?`);
      await clickModalButton("Reset Section");
      await waitForModal(false);
      await saveStarted();
      await waitForSaveState("saved");
      assert.equal(await controlValue(control), expected);
      await edit({ notificationsToggle: !original.notifications });
      await waitForSaveState("saved");
      assert.equal(readStored()[key], expected);
      await reloadRenderer();
      assert.equal(await controlValue(control), expected);
    });
  }

  it("overwrites at capacity without taking back a newer preset selection", async () => {
    const presets = await seedFullPresetList();
    await setControl("downloadPresetSelect", presets[0].id);
    armSave({ delayMs: 1500 });
    await savePreset(presets[0].name);
    await saveStarted();
    await setControl("downloadPresetSelect", presets[1].id);
    await waitForSaveState("saved");
    assert.equal(await controlValue("downloadPresetSelect"), presets[1].id);
    assert.equal(readStored().downloadPresets[0].id, presets[0].id);
    assert.equal(
      readStored().downloadPresets[0].profile,
      readStored().downloadMode,
    );
    assert.equal(readStored().downloadPresets.length, MAX_PRESETS);
  });

  it("never retries a failed Application reset on URL entry or over a newer route", async () => {
    const clips = await startClips();
    const firstProxy = await startClips();
    const nextProxy = await startClips();
    const proxy = firstProxy.baseUrl;
    const next = nextProxy.baseUrl;
    try {
      await edit({ upstreamProxyInput: proxy });
      await waitForSaveState("saved");
      armSave({ fail: true });
      await resetApplication();
      await waitForSaveState("unsaved");
      assert.equal((await footer()).retryHidden, false);
      assert.equal(await controlValue("upstreamProxyInput"), proxy);
      await previewLocally(clips);
      assert.equal(readStored().upstreamProxy, proxy);
      assert.equal(clips.requests.length, 0);
      assert.ok(
        firstProxy.requests.some((entry) => entry.path === "/clip.mp4"),
      );
      armSave({ fail: true, delayMs: 1500 });
      await clickById("retrySettingsSave");
      await saveStarted();
      await edit({ upstreamProxyInput: next });
      await waitForSaveState("saved");
      assert.equal(readStored().upstreamProxy, next);
      await previewLocally(clips);
      assert.equal(clips.requests.length, 0);
      assert.ok(nextProxy.requests.some((entry) => entry.path === "/clip.mp4"));
      assert.equal(readStored().upstreamProxy, next);
      await reloadRenderer();
      assert.equal(await controlValue("upstreamProxyInput"), next);
      armSave({ fail: true });
      await resetApplication();
      await waitForSaveState("unsaved");
      await clickById("retrySettingsSave");
      await waitForSaveState("saved");
      assert.equal(readStored().upstreamProxy, "");
      assert.equal(await controlValue("upstreamProxyInput"), "");
    } finally {
      await Promise.all([clips.close(), firstProxy.close(), nextProxy.close()]);
    }
  });

  it("keeps a rejected proxy ticket stale between its event and reply", async () => {
    const proxy = "http://user:pass@127.0.0.1:8080";
    const clips = await startClips();
    try {
      await edit({ upstreamProxyInput: "" });
      await waitForSaveState("saved");
      const before = await takeTicket();
      await browser.executeAsync((done) => {
        const bridge = window.__ROSI_E2E__.api;
        const send = bridge.updateSettings;
        const release = new Promise((resolve) => {
          window.__releaseSave = resolve;
        });
        bridge.updateSettings = async (...args) => {
          const reply = await send(...args);
          window.__refusedProxy = reply.data?.rejected.some(
            (item) => item.key === "upstreamProxy",
          );
          await release;
          return reply;
        };
        window.__TAURI__.event
          .listen("settings-changed", ({ payload }) => {
            window.__refusalEpoch = payload.privacyEpoch;
          })
          .then((stop) => {
            window.__settingsViewStop = () => {
              stop();
              bridge.updateSettings = send;
            };
            done(true);
          });
      });
      await edit({ upstreamProxyInput: proxy });
      await waitFor(
        (epoch) => window.__refusedProxy && window.__refusalEpoch > epoch,
        "no refusal event before the held reply",
        10_000,
        before.privacyEpoch,
      );
      assert.equal(await controlValue("upstreamProxyInput"), proxy);
      const ticket = await takeTicket();
      assert.equal(await ticketAccepted(ticket), false);
      const lookup = await api("lookUpVideo", {
        url: clips.baseUrl + "/clip.mp4",
        ticket,
        cache: "refresh",
      });
      assert.equal(lookup.error?.details, "settings", JSON.stringify(lookup));
      assert.equal(clips.requests.length, 0);
    } finally {
      await browser.execute(() => window.__releaseSave?.());
      await clips.close();
    }
    await waitForSaveState("saved");
    assert.equal(await controlValue("upstreamProxyInput"), "");
    assert.equal(await ticketAccepted(await takeTicket()), true);
  });

  it("does not repair a damaged profile on a media retry", async () => {
    const clips = await startClips();
    const bytes = fs.readFileSync(settingsPath);
    const broken = '{"theme":"dark",';
    try {
      armSave({ fail: true });
      await edit({ notificationsToggle: !original.notifications });
      await waitForSaveState("unsaved");
      fs.writeFileSync(settingsPath, broken);
      const reply = await previewLocally(clips);
      assert.equal(reply.error?.details, "settings", JSON.stringify(reply));
      assert.equal(fs.readFileSync(settingsPath, "utf8"), broken);
      assert.equal(clips.requests.length, 0);
      await waitForSaveState("unsaved");
    } finally {
      fs.writeFileSync(settingsPath, bytes);
      await clips.close();
    }
    await clickById("retrySettingsSave");
    await waitForSaveState("saved");
    assert.equal(readStored().notifications, !original.notifications);
  });

  it("keeps originals when Convert goes off and on during a slow save", async () => {
    await seedDeletingOriginals();
    armSave({ delayMs: 1_500 });
    await edit({ notificationsToggle: !original.notifications });
    await saveStarted();
    // Both wait behind the first save, so they could travel as one change.
    await edit({ convertToggle: false });
    await edit({ convertToggle: true });
    await waitForSaveState("saved");
    await assertOriginalsKept();
  });

  it("keeps originals when Convert goes back on after a failed off", async () => {
    await seedDeletingOriginals();
    armSave({ fail: true });
    await edit({ convertToggle: false });
    await waitForSaveState("unsaved");
    await edit({ convertToggle: true });
    await waitForSaveState("saved");
    await assertOriginalsKept();
  });

  it("restores retention through Audio and keeps both files after reload", async () => {
    const dir = await prepareConversion();
    await seedDeletingOriginals();
    await clickById("profileAudioBtn");
    await waitForSaveState("saved");
    assert.equal(readStored().convertEnabled, false);
    assert.equal(readStored().keepOriginalAfterConvert, true);
    await clickById("profileBestVideoBtn");
    await waitForSaveState("saved");
    await edit({ convertToggle: true });
    await waitForSaveState("saved");
    await reloadRenderer();
    await assertOriginalsKept();
    await checkConvertedFiles(dir, false);
  });

  it("keeps setup closed when the live profile is unavailable", async () => {
    await writeElsewhere({
      firstLaunch: false,
      notifications: false,
      checkUpdatesOnStartup: false,
      askDownloadLocation: true,
    });
    const saved = fs.readFileSync(settingsPath);
    const fixture = settingsPath + ".unavailable";
    fs.renameSync(settingsPath, fixture);
    try {
      fs.mkdirSync(settingsPath);
      await reloadRenderer();
      assert.equal((await wizard()).active, false);
    } finally {
      if (fs.existsSync(settingsPath)) fs.rmdirSync(settingsPath);
      fs.renameSync(fixture, settingsPath);
    }
    await reloadRenderer();
    assert.equal((await wizard()).active, false);
    assert.ok(fs.readFileSync(settingsPath).equals(saved));
  });

  for (const action of ["Skip", "Finish"]) {
    it(`respects a completed profile restored before setup ${action}`, async () => {
      await writeElsewhere({
        firstLaunch: false,
        notifications: false,
        checkUpdatesOnStartup: false,
        askDownloadLocation: true,
        theme: "purple",
      });
      const recovered = fs.readFileSync(settingsPath);
      await writeElsewhere({
        firstLaunch: true,
        notifications: true,
        checkUpdatesOnStartup: true,
        askDownloadLocation: false,
        theme: "light",
      });
      await reloadRenderer();
      await waitForWizard(true);
      if (action === "Finish") {
        await stubBridge("checkDenoInstalled", true);
        for (
          let step = 0;
          step < 10 && (await wizard()).nextText !== "Finish";
          step++
        )
          await clickById("wizard-next");
        assert.equal((await wizard()).nextText, "Finish");
      }
      fs.writeFileSync(settingsPath, recovered);
      await clickById(action === "Skip" ? "wizard-skip" : "wizard-next");
      await waitForWizard(false);
      assert.ok(fs.readFileSync(settingsPath).equals(recovered));
      for (let pass = 0; pass < 2; pass++) {
        if (pass) await reloadRenderer();
        assert.equal(await controlValue("notificationsToggle"), false);
        assert.equal(await controlValue("checkUpdatesOnStartupToggle"), false);
        assert.equal(await controlValue("askDownloadLocationToggle"), true);
        assert.equal(await controlValue("themeSelect"), "purple");
      }
    });
  }

  it("keeps values when setup cannot be saved", async () => {
    await writeElsewhere({ firstLaunch: true, theme: "light" });
    await reloadRenderer();
    await waitForWizard(true);
    await stubBridge("checkDenoInstalled", true);
    await browser.execute(() => {
      const radio = document.querySelector(
        'input[name="wizard-theme"][value="dark"]',
      );
      radio.checked = true;
      radio.dispatchEvent(new Event("change", { bubbles: true }));
    });

    const assertNothingSaved = async (action) => {
      const stored = readStored();
      assert.equal(stored.firstLaunch, true, `${action} finished setup`);
      assert.equal(stored.theme, "light", `${action} stored a theme`);
      assert.equal((await view()).theme, "light", `${action} left a theme`);
      assert.equal((await view()).firstLaunch, true);
    };

    armSave({ fail: true });
    await clickById("wizard-skip");
    await saveStarted();
    await waitFor(
      () => !document.getElementById("wizard-error").hidden,
      "a failed skip showed no error",
    );
    const skipped = await wizard();
    assert.match(skipped.errorText, /save setup/i);
    assert.equal(skipped.appliedTheme, "light", "the preview was not put back");
    await assertNothingSaved("a failed skip");

    for (let step = 0; step < 10; step += 1) {
      if ((await wizard()).nextText === "Finish") break;
      await clickById("wizard-next");
    }
    assert.equal((await wizard()).nextText, "Finish");
    armSave({ fail: true });
    await clickById("wizard-next");
    await saveStarted();
    await waitForSaveState("saved");
    await waitFor(
      () => !document.getElementById("wizard-next").disabled,
      "a failed finish left the wizard locked",
    );
    assert.equal((await wizard()).active, true);
    await assertNothingSaved("a failed finish");

    await clickById("wizard-next");
    await waitForWizard(false);
    assert.equal(readStored().theme, "dark");
    assert.equal(readStored().firstLaunch, false);
  });

  it("leaves a field the user is typing in alone", async () => {
    await clickById("profileCompatibleBtn");
    await waitForSaveState("saved");
    await edit({ convertToggle: true });
    await waitForSaveState("saved");
    if (
      !(await browser.execute(() =>
        document.getElementById("sidebar").classList.contains("open"),
      ))
    ) {
      await clickById("settingsBtn");
    }
    armSave({ delayMs: 2_000 });
    // The reply changes derived flags, so it redraws the controls.
    await clickById("profileAudioBtn");
    await saveStarted();
    const typed = "http://127.0.0.1:9";
    await waitFor(() => {
      const input = document.getElementById("upstreamProxyInput");
      input.focus();
      return document.activeElement === input;
    }, "the proxy field could not take focus");
    await browser.execute((value) => {
      const input = document.getElementById("upstreamProxyInput");
      input.value = value;
      input.dispatchEvent(new Event("input", { bubbles: true }));
    }, typed);
    await waitForSaveState("saved");
    assert.equal((await view()).audioOnly, true, "the reply was not applied");
    assert.equal(await controlValue("convertToggle"), false);
    assert.equal(await controlValue("upstreamProxyInput"), typed);
    assert.equal(
      await browser.execute(() => document.activeElement?.id),
      "upstreamProxyInput",
    );
    // Put the stored value back before anything commits the half-typed one.
    await browser.execute((value) => {
      const input = document.getElementById("upstreamProxyInput");
      input.value = value;
      input.blur();
    }, original.upstreamProxy ?? "");
  });

  it("keeps a pending edit when settings are imported", async () => {
    const theme = otherTheme(original.theme);
    armSave({ delayMs: 3_000 });
    await edit({ notificationsToggle: !original.notifications });
    await saveStarted();
    // The file still holds the old notifications value.
    await importWith({ theme });
    await waitFor(
      (wanted) => document.getElementById("themeSelect").value === wanted,
      "the imported theme never reached the control",
      10_000,
      theme,
    );
    assert.equal(await saveState(), "saving");
    assert.equal(
      await controlValue("notificationsToggle"),
      !original.notifications,
      "the import dropped the pending edit from the screen",
    );
    await waitForSaveState("saved");
    const stored = readStored();
    assert.equal(stored.notifications, !original.notifications);
    assert.equal(stored.theme, theme);
    assert.equal((await view()).theme, theme);
  });

  it("refuses unrelated JSON before migration and imports a ROSI 4 backup", async () => {
    await seedFullPresetList();
    const bytes = fs.readFileSync(settingsPath);
    const ticket = await takeTicket();
    const file = path.join(DATA_DIR, "settings-candidate.json");
    await browser.executeAsync((done) => {
      window.__transferEvents = [];
      Promise.all(
        ["settings-changed", "settings-imported"].map((name) =>
          window.__TAURI__.event.listen(name, () =>
            window.__transferEvents.push(name),
          ),
        ),
      ).then((stops) => {
        window.__settingsViewStop = () => stops.forEach((stop) => stop());
        done(true);
      });
    });
    try {
      for (const data of [
        {},
        { project: "example" },
        { theme: "dark" },
        { settingsVersion: 7 },
        { settingsVersion: "7", downloadMode: "audio" },
      ]) {
        fs.writeFileSync(file, JSON.stringify(data));
        fs.writeFileSync(dialogSeam, JSON.stringify({ path: file }));
        const result = await api("importSettings");
        assert.equal(result.ok, false, JSON.stringify(data));
        assert.ok(fs.readFileSync(settingsPath).equals(bytes));
        assert.equal((await presetNames()).length, MAX_PRESETS + 1);
        assert.equal(await ticketAccepted(ticket), true);
      }
      assert.deepEqual(
        await browser.execute(() => window.__transferEvents),
        [],
      );
      fs.writeFileSync(
        file,
        JSON.stringify(
          legacyV4Settings({
            downloadFolder: process.env.ROSI_E2E_DOWNLOADS,
            missingFfmpeg: "",
          }),
        ),
      );
      fs.writeFileSync(dialogSeam, JSON.stringify({ path: file }));
      assert.equal((await api("importSettings")).data?.imported, true);
      assert.equal(readStored().downloadPresets[0].id, "v4-podcast");
      assert.equal(readStored().theme, "purple");
    } finally {
      fs.rmSync(file, { force: true });
    }
  });

  it("never exports fallback defaults over a good backup", async () => {
    await seedFullPresetList();
    const bytes = fs.readFileSync(settingsPath);
    const backup = path.join(DATA_DIR, "last-good.json");
    fs.writeFileSync(backup, bytes);
    try {
      for (const bad of [
        "{broken",
        Buffer.alloc(2 * 1024 * 1024 + 1),
        '{"settingsVersion":999}',
      ]) {
        fs.writeFileSync(settingsPath, bad);
        fs.writeFileSync(dialogSeam, JSON.stringify({ path: backup }));
        const result = await api("exportSettings");
        assert.equal(result.ok, false, JSON.stringify(result));
        assert.match(result.error?.message, /settings/i);
        assert.equal(sha256(fs.readFileSync(backup)), sha256(bytes));
      }
      report.backupSha256 = sha256(bytes);
    } finally {
      fs.writeFileSync(settingsPath, bytes);
      fs.rmSync(backup, { force: true });
    }
  });

  it("shows cookie or proxy settings changed elsewhere and refuses older tickets", async () => {
    const proxy =
      original.upstreamProxy === "http://127.0.0.1:9"
        ? "http://127.0.0.1:8"
        : "http://127.0.0.1:9";
    const token = await takeTicket();
    await writeElsewhere({ upstreamProxy: proxy });
    await waitFor(
      (wanted) =>
        document.getElementById("upstreamProxyInput").value === wanted,
      "the changed proxy never reached the field",
      10_000,
      proxy,
    );
    assert.deepEqual(await footer(), {
      state: "error",
      text: PRIVACY_TEXT,
      retryHidden: true,
    });
    assert.equal(await ticketAccepted(token), false, "an older ticket passed");
    assert.equal(await ticketAccepted(await takeTicket()), true);
  });

  it("imports a changed proxy without an error and still refuses older tickets", async () => {
    const proxies = ["http://127.0.0.1:9", "http://127.0.0.1:8"].filter(
      (proxy) => proxy !== original.upstreamProxy,
    );
    const file = path.join(DATA_DIR, "e2e-view-proxy-import.json");
    fs.writeFileSync(
      file,
      JSON.stringify({ ...original, upstreamProxy: proxies[0] }),
    );
    await stubBridge("lookUpVideo", {
      ok: true,
      data: {
        info: { title: "E2E Cached Preview", isPlaylist: false },
        playlistMode: "current",
        cached: false,
      },
    });
    const lookups = async () => (await stubCalls("lookUpVideo")).length;
    await setControl("url", "https://rosi-e2e.invalid/watch?v=import", {
      input: true,
    });
    await browser.waitUntil(async () => (await lookups()) >= 1, {
      timeout: 10_000,
      timeoutMsg: "the URL was never previewed",
    });
    const before = await lookups();
    const token = await browser.execute(() => {
      const feedback = document.getElementById("settingsSaveFeedback");
      window.__settingsViewFeedback = [];
      const observer = new MutationObserver(() => {
        window.__settingsViewFeedback.push(feedback.textContent.trim());
      });
      observer.observe(feedback, {
        childList: true,
        subtree: true,
        characterData: true,
      });
      window.__settingsViewStop = () => observer.disconnect();
      return window.__ROSI_E2E__.modules.settings.settingsTicket();
    });

    fs.writeFileSync(dialogSeam, JSON.stringify({ path: file }));
    await clickById("importSettingsBtn");
    await waitForModal("Import Settings");
    await clickModalButton("Import");
    await waitFor(
      (wanted) =>
        document.getElementById("upstreamProxyInput").value === wanted &&
        document
          .getElementById("toast-container")
          .textContent.includes("Settings imported successfully."),
      "the import never reached the view",
      15_000,
      proxies[0],
    );
    fs.rmSync(file, { force: true });
    await browser.waitUntil(async () => (await lookups()) > before, {
      timeout: 10_000,
      timeoutMsg: "the import kept the old preview",
    });
    const seen = await browser.execute(() => window.__settingsViewFeedback);
    assert.ok(!seen.includes(PRIVACY_TEXT), JSON.stringify(seen));
    assert.notEqual((await footer()).state, "error");
    assert.equal(
      await ticketAccepted(token),
      false,
      "a ticket from before the import still passed",
    );

    await writeElsewhere({ upstreamProxy: proxies[1] });
    await waitFor(
      (text) =>
        document
          .querySelector("#settingsSaveFeedback .settings-save-message")
          .textContent.trim() === text,
      "a later change from elsewhere was not reported",
      10_000,
      PRIVACY_TEXT,
    );
  });

  it("writes each channel selection, reset and import only once in user order", async () => {
    await writeElsewhere({ updateChannel: "auto" });
    await waitFor(
      () => document.getElementById("updateChannelSelect").value === "auto",
      "channel was not Auto",
    );
    await browser.executeAsync((done) => {
      window.__settingsViewChannels = [];
      window.__settingsViewExtraWrites = [];
      window.__ROSI_E2E_IPC_STUBS__ ??= {};
      window.__ROSI_E2E_IPC_STUBS__.set_update_channel = (args, next) => {
        window.__settingsViewExtraWrites.push(args.channel);
        return next();
      };
      window.__TAURI__.event
        .listen("settings-changed", ({ payload }) => {
          window.__settingsViewChannels.push(payload.settings.updateChannel);
        })
        .then((stop) => {
          window.__settingsViewStop = () => {
            stop();
            delete window.__ROSI_E2E_IPC_STUBS__.set_update_channel;
          };
          done(true);
        });
    });
    const assertOrder = async (expected) => {
      await waitFor(
        (count) => window.__settingsViewChannels.length >= count,
        "a channel change was lost",
        10_000,
        expected.length,
      );
      await waitForSaveState("saved");
      assert.deepEqual(
        await browser.execute(() => window.__settingsViewChannels),
        expected,
      );
      assert.deepEqual(
        await browser.execute(() => window.__settingsViewExtraWrites),
        [],
      );
      assert.equal(readStored().updateChannel, expected.at(-1));
      assert.equal(await controlValue("updateChannelSelect"), expected.at(-1));
    };
    armSave({ delayMs: 2_200 });
    await edit({ updateChannelSelect: "stable" });
    await saveStarted();
    await resetApplication();
    await assertOrder(["stable", "auto"]);

    armSave({ delayMs: 2_200 });
    await resetApplication();
    await saveStarted();
    await edit({ updateChannelSelect: "beta" });
    await assertOrder(["stable", "auto", "auto", "beta"]);

    await importWith({ updateChannel: "stable" });
    await assertOrder(["stable", "auto", "auto", "beta", "stable"]);
  });

  it("names edits still waiting, and a failed one, in the ticket", async () => {
    const theme = otherTheme(original.theme);
    // Takes a ticket in the same turn as the edit, then waits on Rust's barrier.
    const passBarrier = (changes) =>
      browser.executeAsync((controls, done) => {
        for (const [id, value] of Object.entries(controls)) {
          const control = document.getElementById(id);
          if (control.type === "checkbox") control.checked = value;
          else control.value = value;
          control.dispatchEvent(new Event("change", { bubbles: true }));
        }
        const ticket = window.__ROSI_E2E__.modules.settings.settingsTicket();
        window.__ROSI_E2E__.api
          .updateSettings(0, 0, {
            type: "e2eBarrier",
            ticket,
            lifecycle: true,
          })
          .then((result) => done({ ticket, result }));
      }, changes);

    armSave({ delayMs: 2_000 });
    await edit({ notificationsToggle: !original.notifications });
    await saveStarted();
    const waiting = await passBarrier({ themeSelect: theme });
    assert.equal(waiting.result.ok, true, JSON.stringify(waiting));
    assert.equal(readStored().theme, theme, "the ticket ran ahead of an edit");
    await waitForSaveState("saved");

    armSave({ fail: true });
    await edit({ flatUiToggle: !original.flatUi });
    await waitForSaveState("unsaved");
    const retried = await passBarrier({});
    assert.equal(retried.result.ok, true, JSON.stringify(retried));
    assert.ok(retried.ticket.seq > waiting.ticket.seq);
    assert.equal(readStored().flatUi, !original.flatUi);
    await waitForSaveState("saved");
  });

  // The specs of this folder share one app, which on macOS outlives its window,
  // so the close is cancelled at the renderer's acknowledgement. main.spec.js
  // closes for real.
  it("holds the window close until a pending edit is stored", async () => {
    await browser.execute(() => {
      window.__settingsViewAck = null;
      window.__ROSI_E2E_IPC_STUBS__ ??= {};
      window.__ROSI_E2E_IPC_STUBS__.notify_settings_flushed = (args) => {
        window.__settingsViewAck = args;
        return window.__TAURI__.core.invoke("e2e_cancel_close_request", {
          generation: args.generation,
        });
      };
      window.__settingsViewStop = () => {
        delete window.__ROSI_E2E_IPC_STUBS__.notify_settings_flushed;
      };
    });
    // Shorter than the backend's close deadline, so the request stays current.
    armSave({ delayMs: 600 });
    await browser.execute((value) => {
      const toggle = document.getElementById("notificationsToggle");
      toggle.checked = value;
      toggle.dispatchEvent(new Event("change", { bubbles: true }));
      void window.__TAURI__.window.getCurrentWindow().close();
    }, !original.notifications);
    await browser.waitUntil(
      () => browser.execute(() => window.__settingsViewAck !== null),
      {
        timeout: 10_000,
        interval: 25,
        timeoutMsg: "the close was never acknowledged",
      },
    );
    assert.equal(
      readStored().notifications,
      !original.notifications,
      "the close was acknowledged before the edit was stored",
    );
    const ack = await browser.execute(() => window.__settingsViewAck);
    assert.ok(ack.ticket.seq > 0, JSON.stringify(ack));
  });
});
