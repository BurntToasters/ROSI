// Rust as the owner of settings order, derived rules, presets and privacy checks,
// driven through the real commands. Failure inventory:
// settings-authority.failure-modes.md. run.mjs launches this twice on one
// profile: the "relaunch" phase reads what the "live" phase left behind.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { browser } from "@wdio/globals";
import {
  api,
  executeClosing,
  reloadRenderer,
  waitForAppReady,
} from "../../helpers/ui.js";

const phase = process.env.ROSI_AUTHORITY_PHASE;
const directory = process.env.ROSI_PERSISTENCE_ARTIFACTS;
const dataDir = process.env.ROSI_E2E_DATA_DIR;
const settingsPath = path.join(dataDir, "settings.json");
const saveSeam = path.join(dataDir, "e2e-settings-save.json");
const dialogSeam = path.join(dataDir, "e2e-settings-dialog.json");
const logPath = path.join(dataDir, "logs", "rosi.log");
const PROXY = "http://proxy.example.invalid:8080";
const SAVE_FAILED = /could not be saved/;
const STALE = /earlier window/;
const PRIVACY =
  /Your saved cookie or proxy settings changed\. Review them before retrying\./;

const readStored = () => JSON.parse(fs.readFileSync(settingsPath, "utf8"));
const readLog = () =>
  fs.existsSync(logPath) ? fs.readFileSync(logPath, "utf8") : "";
const patch = (values) => ({ type: "patch", patch: values });
const armSave = (answer) => fs.writeFileSync(saveSeam, JSON.stringify(answer));
/** The armed edit has started once it removed the seam file. */
const saveStarted = () =>
  browser.waitUntil(() => !fs.existsSync(saveSeam), {
    timeout: 5_000,
    interval: 50,
    timeoutMsg: "the armed settings save never started",
  });

async function invoke(command, args = {}) {
  return browser.executeAsync(
    (name, params, done) => {
      window.__TAURI__.core.invoke(name, params).then(
        (value) => done({ ok: true, value: value ?? null }),
        (error) => done({ ok: false, error: String(error) }),
      );
    },
    command,
    args,
  );
}

/** Starts an API call without waiting for it; `settle(key)` collects it. */
async function start(key, method, ...args) {
  await browser.execute(
    (name, call, params) => {
      window.__authority ??= {};
      window.__authority[name] = window.__ROSI_E2E__.api[call](...params).then(
        (value) => ({ value: value ?? null }),
        (error) => ({ error: String(error?.message ?? error) }),
      );
    },
    key,
    method,
    args,
  );
}

const settle = (key) =>
  browser.executeAsync((name, done) => {
    window.__authority[name].then(done);
  }, key);

/** A settings client that numbers its own edits, as the renderer will. */
async function openClient() {
  const snapshot = await api("openSettings");
  let seq = 0;
  const client = {
    id: snapshot.clientId,
    snapshot,
    next: () => ++seq,
    async send(change) {
      const sent = ++seq;
      const result = await api("updateSettings", client.id, sent, change);
      return { seq: sent, ...result };
    },
    async save(change) {
      const result = await client.send(change);
      assert.equal(result.ok, true, JSON.stringify(result));
      client.snapshot = result.data.snapshot;
      return result.data;
    },
    async failSave(change) {
      armSave({ fail: true });
      const result = await client.send(change);
      assert.equal(result.ok, false, JSON.stringify(result));
      assert.match(result.error.message, /E2E forced settings save failure/);
      return result.seq;
    },
    ticket: (ticketSeq = seq, privacyEpoch = client.snapshot.privacyEpoch) => ({
      clientId: client.id,
      seq: ticketSeq,
      privacyEpoch,
    }),
  };
  return client;
}

const probe = (ticket, lifecycle) => ({
  type: "e2eBarrier",
  ticket,
  lifecycle,
});
const barrier = (ticket, lifecycle = false) =>
  api("updateSettings", 0, 0, probe(ticket, lifecycle));

async function passes(ticket, lifecycle) {
  const result = await barrier(ticket, lifecycle);
  assert.equal(result.ok, true, JSON.stringify(result));
  return result.data.snapshot;
}

async function refuses(ticket, pattern, lifecycle) {
  const result = await barrier(ticket, lifecycle);
  assert.equal(result.ok, false, JSON.stringify(result));
  assert.match(result.error.message, pattern);
}

async function recordEvents() {
  const listening = await browser.executeAsync((done) => {
    window.__authorityEvents = [];
    Promise.all(
      ["settings-changed", "updater-status"].map((name) =>
        window.__TAURI__.event.listen(name, (event) =>
          window.__authorityEvents.push({ name, payload: event.payload }),
        ),
      ),
    ).then(
      () => done(true),
      (error) => done(String(error)),
    );
  });
  assert.equal(listening, true);
}

const events = (wanted) =>
  browser.execute(
    (name) =>
      window.__authorityEvents
        .filter((event) => event.name === name)
        .map((event) => event.payload),
    wanted,
  );
const clearEvents = () =>
  browser.execute(() => {
    window.__authorityEvents.length = 0;
  });

async function waitForEvent(name, matches, message) {
  let found;
  await browser.waitUntil(
    async () => {
      found = (await events(name)).find(matches);
      return found !== undefined;
    },
    { timeout: 10_000, interval: 100, timeoutMsg: message },
  );
  return found;
}

/** Answers the renderer's own close flush with a ticket, then closes. */
async function closeWithTicket(ticket) {
  await browser.execute((held) => {
    const bridge = window.__ROSI_E2E__.api;
    const original = bridge.notifySettingsFlushed;
    bridge.notifySettingsFlushed = (generation) => original(generation, held);
  }, ticket);
  const offset = readLog().length;
  await executeClosing(() => {
    void window.__TAURI__.window.getCurrentWindow().close();
  });
  return (line) =>
    browser.waitUntil(() => readLog().slice(offset).includes(line), {
      timeout: 20_000,
      interval: 50,
      timeoutMsg: `the log never recorded: ${line}`,
    });
}

const cases = [];

function record() {
  before(async () => {
    await waitForAppReady();
    await recordEvents();
  });
  afterEach(function () {
    const test = this.currentTest;
    cases.push({
      name: test.title,
      passed: test.state === "passed",
      milliseconds: test.duration ?? null,
    });
  });
  after(function () {
    const expected = this.test.parent.tests.length;
    fs.writeFileSync(
      path.join(directory, "observation.json"),
      `${JSON.stringify(
        {
          mode: `settings-authority-${phase}`,
          invariantPassed:
            cases.length === expected && cases.every((entry) => entry.passed),
          cases,
        },
        null,
        2,
      )}\n`,
    );
  });
}

function liveSuite() {
  record();

  it("refuses a barrier without an open client", async () => {
    await refuses({ clientId: 0, seq: 0, privacyEpoch: 0 }, STALE);
    await refuses({ clientId: 41, seq: 0, privacyEpoch: 0 }, STALE, true);
  });

  it("refuses a repeated or older seq without changing anything", async () => {
    const client = await openClient();
    await client.save(patch({ theme: "dark" }));
    const second = await client.save(patch({ theme: "light" }));
    const before = fs.readFileSync(settingsPath, "utf8");
    for (const seq of [second.seq, second.seq - 1, 0]) {
      const result = await api(
        "updateSettings",
        client.id,
        seq,
        patch({ theme: "dark" }),
      );
      assert.equal(result.ok, false, `seq ${seq} was accepted`);
      assert.match(result.error.message, /out of order/);
    }
    assert.equal(fs.readFileSync(settingsPath, "utf8"), before);
    const third = await client.save(patch({ theme: "dark" }));
    assert.equal(third.snapshot.revision, second.snapshot.revision + 1);
  });

  it("refuses an edit from before a reload", async () => {
    const old = await openClient();
    await old.save(patch({ theme: "dark" }));
    await reloadRenderer();
    await recordEvents();
    const current = await openClient();
    assert.ok(current.id > old.id, "a reload must open a new client");
    await current.save(patch({ theme: "light" }));
    const late = await old.send(patch({ theme: "system" }));
    assert.equal(late.ok, false, JSON.stringify(late));
    assert.match(late.error.message, STALE);
    assert.equal(readStored().theme, "light");
    await refuses(old.ticket(), STALE);
    await refuses(old.ticket(), STALE, true);
  });

  it("refuses a malformed change without writing", async () => {
    const client = await openClient();
    const before = fs.readFileSync(settingsPath, "utf8");
    const unknown = await client.send({ type: "nonsense" });
    assert.equal(unknown.ok, false, JSON.stringify(unknown));
    const notAnObject = await client.send(patch("theme"));
    assert.equal(notAnObject.ok, false, JSON.stringify(notAnObject));
    assert.equal(fs.readFileSync(settingsPath, "utf8"), before);
    // Still the epoch the client was opened with, and nothing to fail closed on.
    await passes(client.ticket());
  });

  it("keeps both of two concurrent writes", async () => {
    const client = await openClient();
    for (let round = 0; round < 6; round += 1) {
      const theme = round % 2 ? "light" : "dark";
      const audioFormat = round % 2 ? "flac" : "m4a";
      await start(
        "update",
        "updateSettings",
        client.id,
        client.next(),
        patch({ theme }),
      );
      await start("save", "saveSettings", { audioFormat });
      for (const key of ["update", "save"]) {
        const result = await settle(key);
        assert.equal(result.value?.ok, true, JSON.stringify(result));
      }
      const stored = readStored();
      assert.deepEqual(
        [stored.theme, stored.audioFormat],
        [theme, audioFormat],
      );
    }
  });

  it("announces every writer with a new revision", async () => {
    const client = await openClient();
    let revision = client.snapshot.revision;
    await clearEvents();
    const announced = async (writer) => {
      const event = await waitForEvent(
        "settings-changed",
        (payload) => payload.revision > revision,
        `${writer} was not announced`,
      );
      assert.equal(event.clientId, client.id);
      revision = event.revision;
      return event;
    };

    await client.save(patch({ theme: "system" }));
    await announced("update_settings");

    assert.equal((await api("saveSettings", { theme: "dark" })).ok, true);
    assert.equal((await announced("e2e_save_settings")).settings.theme, "dark");

    const channel = await invoke("set_update_channel", { channel: "beta" });
    assert.equal(channel.ok, true, JSON.stringify(channel));
    assert.equal(
      (await announced("set_update_channel")).settings.updateChannel,
      "beta",
    );

    const file = path.join(dataDir, "import.json");
    fs.writeFileSync(
      file,
      JSON.stringify({ ...(await api("getSettings")), theme: "light" }),
    );
    fs.writeFileSync(dialogSeam, JSON.stringify({ path: file }));
    assert.equal((await api("importSettings")).data?.imported, true);
    assert.equal((await announced("import")).settings.theme, "light");

    const revisions = (await events("settings-changed")).map(
      (payload) => payload.revision,
    );
    assert.deepEqual(
      revisions,
      [...new Set(revisions)].sort((a, b) => a - b),
    );
  });

  it("keeps originals when conversion is turned off", async () => {
    const client = await openClient();
    const converting = {
      convertEnabled: true,
      keepOriginalAfterConvert: false,
    };
    await client.save(patch(converting));
    let outcome = await client.save(patch({ convertEnabled: false }));
    assert.equal(outcome.snapshot.settings.keepOriginalAfterConvert, true);

    await client.save(patch(converting));
    outcome = await client.save(
      patch({ convertEnabled: false, keepOriginalAfterConvert: false }),
    );
    assert.equal(outcome.snapshot.settings.keepOriginalAfterConvert, false);

    // Conversion was already off, so nothing was turned off.
    outcome = await client.save(patch({ convertEnabled: false }));
    assert.equal(outcome.snapshot.settings.keepOriginalAfterConvert, false);
  });

  it("applies each download profile", async () => {
    const client = await openClient();
    for (const mode of ["best-video", "custom", "audio", "compatible"]) {
      await client.save(patch({ convertEnabled: true }));
      const { snapshot } = await client.save({ type: "setProfile", mode });
      const { settings } = snapshot;
      assert.deepEqual(
        {
          downloadMode: settings.downloadMode,
          bestQuality: settings.bestQuality,
          audioOnly: settings.audioOnly,
          advancedOptions: settings.advancedOptions,
          convertEnabled: settings.convertEnabled,
        },
        {
          downloadMode: mode,
          bestQuality: mode === "best-video",
          audioOnly: mode === "audio",
          advancedOptions: mode === "custom",
          convertEnabled: mode !== "audio",
        },
      );
    }
  });

  it("keeps the platform browser rule", async () => {
    const client = await openClient();
    await client.save(patch({ browserChoice: "firefox" }));
    const { snapshot } = await client.save(patch({ browserChoice: "brave" }));
    const expected = process.platform === "win32" ? "firefox" : "brave";
    assert.equal(snapshot.settings.browserChoice, expected);
    assert.equal(readStored().browserChoice, expected);
  });

  it("completes and skips setup in one write", async () => {
    const client = await openClient();
    const defaults = (await api("getDefaultSettings")).data;
    const prepared = await client.save(
      patch({
        firstLaunch: true,
        convertEnabled: true,
        convertFormat: "mov",
        gpuAcceleration: true,
        writeSubtitles: false,
        theme: "light",
      }),
    );
    assert.deepEqual(prepared.rejected, []);
    const completed = await client.save({
      type: "completeSetup",
      patch: { theme: "dark", writeSubtitles: true, subtitleLangs: "!!" },
      mode: "audio",
    });
    assert.equal(
      completed.snapshot.revision,
      prepared.snapshot.revision + 1,
      "finishing setup must be one write",
    );
    assert.deepEqual(
      completed.rejected.map((entry) => entry.key),
      ["subtitleLangs"],
    );
    const done = completed.snapshot.settings;
    assert.deepEqual(
      [
        done.firstLaunch,
        done.theme,
        done.writeSubtitles,
        done.downloadMode,
        done.audioOnly,
        done.convertEnabled,
      ],
      [false, "dark", true, "audio", true, false],
    );

    const wizardKeys = [
      "theme",
      "flatUi",
      "animateBackground",
      "askDownloadLocation",
      "downloadMode",
      "bestQuality",
      "audioOnly",
      "advancedOptions",
      "embedMetadata",
      "embedThumbnail",
      "sponsorblockRemove",
      "writeSubtitles",
      "subtitleLangs",
      "notifications",
      "checkUpdatesOnStartup",
    ];
    const prior = await client.save(
      patch({
        firstLaunch: true,
        flatUi: true,
        askDownloadLocation: true,
        embedMetadata: true,
        embedThumbnail: true,
        sponsorblockRemove: true,
        subtitleLangs: "fr",
      }),
    );
    assert.deepEqual(prior.rejected, []);
    const skipped = await client.save({ type: "skipSetup" });
    assert.equal(skipped.snapshot.revision, prior.snapshot.revision + 1);
    const expected = {
      ...prior.snapshot.settings,
      ...Object.fromEntries(wizardKeys.map((key) => [key, defaults[key]])),
      firstLaunch: false,
    };
    assert.deepEqual(skipped.snapshot.settings, expected);
    assert.equal(skipped.snapshot.settings.convertFormat, "mov");
    assert.equal(skipped.snapshot.settings.gpuAcceleration, true);
  });

  it("saves presets from the stored settings", async () => {
    const client = await openClient();
    await client.save(
      patch({ downloadPresets: [], audioFormat: "opus", gpuType: "amd" }),
    );
    await client.save({ type: "setProfile", mode: "best-video" });
    const choices = { videoFormat: "137", audioFormatId: "140" };
    const first = await client.save({
      type: "savePreset",
      name: "My Preset",
      ...choices,
      playlist: { mode: "current" },
    });
    assert.equal(first.presetId, "my-preset");
    const [plain] = first.snapshot.settings.downloadPresets;
    const stored = first.snapshot.settings;
    assert.deepEqual(
      [
        plain.name,
        plain.profile,
        plain.audioFormat,
        plain.gpuType,
        plain.bestQuality,
        plain.convertFormat,
        plain.videoFormat ?? null,
        plain.audioFormatId ?? null,
        plain.playlist ?? null,
      ],
      [
        "My Preset",
        "best-video",
        "opus",
        "amd",
        true,
        stored.convertFormat,
        null,
        null,
        null,
      ],
    );

    await client.save({ type: "setProfile", mode: "custom" });
    const second = await client.save({
      type: "savePreset",
      name: "  my   PRESET ",
      ...choices,
      playlist: { mode: "range", start: 2, end: 4 },
    });
    assert.equal(second.presetId, "my-preset");
    assert.equal(second.snapshot.settings.downloadPresets.length, 1);
    const [custom] = second.snapshot.settings.downloadPresets;
    assert.deepEqual(
      [custom.name, custom.videoFormat, custom.audioFormatId, custom.playlist],
      ["my PRESET", "137", "140", { mode: "range", start: 2, end: 4 }],
    );

    const collision = await client.save({
      type: "savePreset",
      name: "My-Preset",
    });
    assert.equal(collision.presetId, "my-preset-2");
    assert.equal(collision.snapshot.settings.downloadPresets.length, 2);
  });

  it("enforces the preset limit and name rules", async () => {
    const client = await openClient();
    await client.save({ type: "setProfile", mode: "custom" });
    const before = readStored().downloadPresets;
    const refusal = async (change, pattern) => {
      const outcome = await client.save({ type: "savePreset", ...change });
      assert.equal(outcome.presetId ?? null, null);
      assert.equal(outcome.rejected[0]?.key, "downloadPresets");
      assert.match(outcome.rejected[0].message, pattern);
    };
    await refusal({ name: "   " }, /Enter a name before saving a preset\./);
    await refusal({ name: "n".repeat(41) }, /./);
    await refusal({ name: "Bad format", videoFormat: "no spaces!" }, /./);
    assert.deepEqual(readStored().downloadPresets, before);

    const full = Array.from({ length: 20 }, (_, index) => ({
      id: `p${index}`,
      name: `P ${index}`,
      profile: "best-video",
    }));
    await client.save(patch({ downloadPresets: full }));
    await refusal(
      { name: "One too many" },
      /^Preset limit reached \(20\)\. Delete one first\.$/,
    );
    assert.equal(readStored().downloadPresets.length, 20);
    const overwrite = await client.save({ type: "savePreset", name: "p 0" });
    assert.equal(overwrite.presetId, "p0");
    assert.equal(overwrite.snapshot.settings.downloadPresets.length, 20);
  });

  it("deletes a preset by id", async () => {
    const client = await openClient();
    const before = readStored().downloadPresets;
    const change = { type: "deletePreset", id: before[1].id };
    const expected = before.filter((preset) => preset.id !== change.id);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const outcome = await client.save(change);
      assert.deepEqual(outcome.rejected, []);
      assert.deepEqual(outcome.snapshot.settings.downloadPresets, expected);
    }
  });

  it("resets each section and nothing else", async () => {
    const client = await openClient();
    const defaults = (await api("getDefaultSettings")).data;
    const sections = {
      download: {
        convertEnabled: true,
        convertFormat: "mov",
        keepOriginalAfterConvert: false,
        gpuAcceleration: true,
        gpuType: "nvidia",
        ffmpegPath: "ffmpeg",
      },
      enhancements: {
        embedMetadata: true,
        embedThumbnail: true,
        sponsorblockRemove: true,
        writeSubtitles: true,
        subtitleLangs: "fr",
      },
      browser: {
        hookBrowser: true,
        browserChoice: process.platform === "win32" ? "firefox" : "brave",
      },
      interface: {
        showConsoleOutput: true,
        animateBackground: false,
        theme: "dark",
        notifications: false,
        showTaskbarProgress: false,
      },
      application: {
        checkUpdatesOnStartup: false,
        updateChannel: "beta",
        upstreamProxy: PROXY,
      },
    };
    const everything = Object.assign({}, ...Object.values(sections));
    for (const [section, values] of Object.entries(sections)) {
      const changed = await client.save(patch(everything));
      // A refused value would leave a default in place and prove nothing.
      assert.deepEqual(changed.rejected, []);
      const before = changed.snapshot.settings;
      const after = (await client.save({ type: "resetSection", section }))
        .snapshot.settings;
      const reset = Object.fromEntries(
        Object.keys(values).map((key) => [key, defaults[key]]),
      );
      assert.deepEqual(after, { ...before, ...reset }, `reset ${section}`);
    }
  });

  it("tells the updater about a channel reset", async () => {
    const client = await openClient();
    const checking = (payload) => payload.status === "checking";
    await clearEvents();
    await invoke("set_update_channel", { channel: "stable" });
    await invoke("set_update_channel", { channel: "beta" });
    await waitForEvent("updater-status", checking, "no check for beta");
    await browser.pause(1_000);

    await clearEvents();
    const reset = { type: "resetSection", section: "application" };
    const { snapshot } = await client.save(reset);
    assert.equal(snapshot.settings.updateChannel, "auto");
    await waitForEvent(
      "updater-status",
      checking,
      "the reset started no check",
    );
    await browser.pause(1_000);

    await clearEvents();
    await client.save(reset);
    await browser.pause(1_500);
    assert.deepEqual((await events("updater-status")).filter(checking), []);
  });

  it("keeps a newer channel choice over an earlier section reset", async () => {
    const client = await openClient();
    await client.save(patch({ upstreamProxy: PROXY }));
    armSave({ delayMs: 1_500 });
    await start("reset", "updateSettings", client.id, client.next(), {
      type: "resetSection",
      section: "application",
    });
    await saveStarted();
    const chosen = await invoke("set_update_channel", { channel: "beta" });
    assert.equal(chosen.ok, true, JSON.stringify(chosen));
    const reset = await settle("reset");
    assert.equal(reset.value?.ok, true, JSON.stringify(reset));
    const stored = readStored();
    assert.deepEqual(
      [stored.updateChannel, stored.upstreamProxy],
      ["beta", ""],
    );
  });

  it("raises the privacy epoch for a refused privacy value and saves the rest", async () => {
    const client = await openClient();
    const epoch = client.snapshot.privacyEpoch;
    const stale = client.ticket(1, epoch);
    const outcome = await client.save(
      patch({ upstreamProxy: "not a proxy", theme: "light" }),
    );
    assert.deepEqual(
      outcome.rejected.map((entry) => entry.key),
      ["upstreamProxy"],
    );
    assert.equal(readStored().theme, "light");
    assert.ok(outcome.snapshot.privacyEpoch > epoch);
    await refuses(stale, PRIVACY);
  });

  it("raises the privacy epoch only for unaccepted privacy changes", async () => {
    const client = await openClient();
    await client.save(patch({ upstreamProxy: "", hookBrowser: false }));
    let epoch = client.snapshot.privacyEpoch;
    const accepted = await client.save(
      patch({ upstreamProxy: PROXY, hookBrowser: true }),
    );
    assert.equal(accepted.snapshot.privacyEpoch, epoch);
    await passes(client.ticket());

    // Each step: a click's ticket, then a change the click did not make.
    const changedUnder = async (what, change) => {
      const ticket = client.ticket();
      await change();
      await refuses(ticket, PRIVACY);
      const next = await client.save(patch({ dockCollapsed: true }));
      assert.ok(next.snapshot.privacyEpoch > epoch, `${what} kept the epoch`);
      epoch = next.snapshot.privacyEpoch;
      await passes(client.ticket());
    };
    await changedUnder("e2e_save_settings", async () => {
      const saved = await api("saveSettings", { upstreamProxy: "" });
      assert.equal(saved.ok, true, JSON.stringify(saved));
    });
    await changedUnder("import", async () => {
      const file = path.join(dataDir, "import.json");
      fs.writeFileSync(
        file,
        JSON.stringify({ ...readStored(), upstreamProxy: PROXY }),
      );
      fs.writeFileSync(dialogSeam, JSON.stringify({ path: file }));
      assert.equal((await api("importSettings")).data?.imported, true);
    });
    await changedUnder("a disk edit", () => {
      fs.writeFileSync(
        settingsPath,
        JSON.stringify({ ...readStored(), hookBrowser: false }),
      );
    });
    await changedUnder("a failed privacy save", async () => {
      await client.failSave(patch({ upstreamProxy: "" }));
      // A later success clears the failure but not the raised epoch.
      await client.save(patch({ theme: "dark" }));
    });
  });

  it("fails closed after a failed save until a later save succeeds", async () => {
    const client = await openClient();
    const epoch = client.snapshot.privacyEpoch;
    const earlier = (await client.save(patch({ theme: "light" }))).seq;
    const failed = await client.failSave(patch({ theme: "dark" }));
    assert.equal(readStored().theme, "light");
    await refuses(client.ticket(failed), SAVE_FAILED);
    await refuses(client.ticket(failed), SAVE_FAILED, true);
    await refuses(client.ticket(earlier), SAVE_FAILED);
    // Another writer's success says nothing about this client's lost edit.
    assert.equal((await api("saveSettings", { flatUi: false })).ok, true);
    await refuses(client.ticket(failed), SAVE_FAILED);

    const retried = await client.save(patch({ theme: "dark" }));
    assert.equal(retried.snapshot.privacyEpoch, epoch);
    for (const seq of [earlier, failed, retried.seq]) {
      await passes(client.ticket(seq));
      await passes(client.ticket(seq), true);
    }
  });

  it("refuses restart and install after a failed save", async () => {
    const client = await openClient();
    const failed = await client.failSave(patch({ theme: "light" }));
    const ticket = client.ticket(failed);
    await assert.rejects(api("restartApp", ticket), SAVE_FAILED);

    await clearEvents();
    const install = () => invoke("install_update", { candidateId: 1, ticket });
    assert.equal((await install()).ok, true);
    const refused = await waitForEvent(
      "updater-status",
      (payload) => payload.status === "error",
      "install ignored the failed save",
    );
    assert.equal(refused.kind, "install");
    assert.match(refused.message, SAVE_FAILED);

    await client.save(patch({ theme: "light" }));
    await clearEvents();
    assert.equal((await install()).ok, true);
    await browser.pause(1_000);
    assert.deepEqual(await events("updater-status"), []);
  });

  it("ignores the privacy epoch for lifecycle barriers", async () => {
    const client = await openClient();
    const { seq } = await client.save(patch({ theme: "dark" }));
    const ticket = client.ticket(seq, client.snapshot.privacyEpoch + 100);
    await refuses(ticket, PRIVACY);
    await passes(ticket, true);
  });

  it("waits for a slow save before answering", async () => {
    const client = await openClient();
    await client.save(patch({ theme: "dark" }));
    armSave({ delayMs: 2_000 });
    const seq = client.next();
    await start(
      "slow",
      "updateSettings",
      client.id,
      seq,
      patch({ theme: "light" }),
    );
    await saveStarted();
    assert.equal(readStored().theme, "dark");
    const started = Date.now();
    const snapshot = await passes(client.ticket(seq));
    assert.ok(Date.now() - started >= 1_000, "the barrier did not wait");
    assert.equal(snapshot.settings.theme, "light");
    assert.equal((await settle("slow")).value?.ok, true);
  });

  it("wakes a waiting barrier when a new client opens", async () => {
    const client = await openClient();
    const started = Date.now();
    await start(
      "wait",
      "updateSettings",
      0,
      0,
      probe(client.ticket(1_000), false),
    );
    await browser.pause(500);
    await openClient();
    const result = await settle("wait");
    assert.equal(result.value?.ok, false, JSON.stringify(result));
    assert.match(result.value.error.message, STALE);
    assert.ok(Date.now() - started < 8_000, "waited out the full timeout");
  });

  it("times out a barrier for an edit that never arrives", async () => {
    const client = await openClient();
    const started = Date.now();
    await refuses(client.ticket(1_000), /still saving your settings/);
    const waited = Date.now() - started;
    assert.ok(waited >= 9_500 && waited < 20_000, `waited ${waited} ms`);
  });

  it("treats a newer file as durable for lifecycle and refuses media", async () => {
    const client = await openClient();
    const original = fs.readFileSync(settingsPath, "utf8");
    const newer = JSON.stringify({
      ...JSON.parse(original),
      settingsVersion: 999,
    });
    fs.writeFileSync(settingsPath, newer);
    try {
      const theme = readStored().theme === "dark" ? "light" : "dark";
      const outcome = await client.save(patch({ theme }));
      assert.equal(outcome.status, "newerVersion");
      assert.notEqual(outcome.snapshot.settings.theme, theme);
      assert.equal(fs.readFileSync(settingsPath, "utf8"), newer);
      await refuses(client.ticket(), /newer ROSI version/);
      await passes(client.ticket(), true);
    } finally {
      fs.writeFileSync(settingsPath, original);
    }
  });

  it("refuses media on a damaged file and repairs it with a new privacy epoch", async () => {
    const client = await openClient();
    await client.save(patch({ upstreamProxy: PROXY }));
    const epoch = client.snapshot.privacyEpoch;
    const original = fs.readFileSync(settingsPath, "utf8");
    fs.writeFileSync(settingsPath, '{"settingsVersion":');
    try {
      await refuses(client.ticket(), /damaged/);
      await passes(client.ticket(), true);
      const repaired = await client.save(patch({ theme: "light" }));
      assert.equal(repaired.status, "saved");
      assert.equal(readStored().upstreamProxy, "");
      assert.ok(repaired.snapshot.privacyEpoch > epoch);
    } finally {
      fs.writeFileSync(settingsPath, original);
    }
  });

  // Last: it closes the main window.
  it("keeps a pending edit across close", async () => {
    const client = await openClient();
    await client.save(patch({ theme: "dark" }));
    armSave({ delayMs: 3_000 });
    const seq = client.next();
    await start(
      "close",
      "updateSettings",
      client.id,
      seq,
      patch({ theme: "light" }),
    );
    await saveStarted();
    assert.equal(readStored().theme, "dark", "the edit must still be pending");
    globalThis.rosiMainWindowClosed = true;
    const logged = await closeWithTicket(client.ticket(seq));
    await logged("Main window closed.");
    assert.equal(readStored().theme, "light");
  });
}

function relaunchSuite() {
  record();

  it("has the pending edit at the next launch", async () => {
    const { settings } = await api("openSettings");
    assert.equal(settings.theme, "light");
    assert.equal(readStored().theme, "light");
  });

  it("stays open when the close barrier fails", async () => {
    const client = await openClient();
    const failed = await client.failSave(patch({ theme: "dark" }));
    const offset = readLog().length;
    const logged = await closeWithTicket(client.ticket(failed));
    await logged("Close cancelled because durable state");
    assert.ok(!readLog().slice(offset).includes("Main window closed."));
    assert.equal(
      await browser.execute(() => Boolean(window.__ROSI_E2E__)),
      true,
    );
  });
}

assert.ok(["live", "relaunch"].includes(phase), `unknown phase ${phase}`);
describe(
  `settings authority (${phase})`,
  phase === "live" ? liveSuite : relaunchSuite,
);
