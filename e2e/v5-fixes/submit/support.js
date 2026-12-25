// Shared driving of submit_download, describe_submission and cancel_download
// through the real bridge. Failure inventory: failure-modes.md.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { browser } from "@wdio/globals";
import { api, waitForAppReady } from "../../helpers/ui.js";
import {
  deterministicBytes,
  startMediaServer,
} from "../../helpers/media-server.js";

export const DATA_DIR = process.env.ROSI_E2E_DATA_DIR;
export const DOWNLOADS = process.env.ROSI_E2E_DOWNLOADS;
export const activityPath = path.join(DATA_DIR ?? "", "download-activity.json");
export const queuePath = path.join(DATA_DIR ?? "", "download-queue.json");
export const settingsPath = path.join(DATA_DIR ?? "", "settings.json");
export const folderSeam = path.join(DATA_DIR ?? "", "e2e-folder-dialog.json");
export const saveSeam = path.join(DATA_DIR ?? "", "e2e-settings-save.json");

export const PRIVACY =
  /Your saved cookie or proxy settings changed\. Review them before retrying\./;
export const PRESET_MESSAGE =
  "Could not resolve the selected preset settings. Please try again.";

/** A link that passes the URL rules and is never fetched by a queue add. */
export const link = (name) => `https://rosi-e2e.invalid/watch?v=${name}`;

export const folder = (name) => {
  const directory = path.join(DOWNLOADS, "submit", name);
  fs.mkdirSync(directory, { recursive: true });
  return directory;
};

export const armFolderDialog = (answer) =>
  fs.writeFileSync(folderSeam, JSON.stringify(answer));

/** The dialog is open once it took the answer file. */
export const dialogOpened = () =>
  browser.waitUntil(() => !fs.existsSync(folderSeam), {
    timeout: 20_000,
    interval: 50,
    timeoutMsg: "the folder dialog never opened",
  });

/**
 * Small clips download at once, a `medium` one takes about 3 s and a `slow` one
 * stays in flight about 30 s. `page.html` holds no media.
 */
export function startClips() {
  const slow = {
    body: deterministicBytes(2 * 1024 * 1024, "submit:slow"),
    slow: true,
  };
  return startMediaServer({
    "/clip.mp4": { body: deterministicBytes(64 * 1024, "submit:clip") },
    "/medium.mp4": {
      body: deterministicBytes(192 * 1024, "submit:medium"),
      slow: true,
    },
    "/page.html": {
      body: Buffer.from("<!doctype html><title>x</title><p>no media</p>"),
      contentType: "text/html",
    },
    "/slow.mp4": slow,
  });
}

let sent = 0;
export const newRequestId = () =>
  `e2e-${process.pid}-${Date.now().toString(36)}-${(sent += 1)}`;

/** The URL field as the source of a submission. */
export const fields = (text, extra = {}) => ({
  kind: "fields",
  text,
  mainUrl: text,
  ...extra,
});

/** A settings client that numbers its own edits and issues tickets. */
export async function openClient() {
  const snapshot = await api("openSettings");
  const client = {
    id: snapshot.clientId,
    seq: 0,
    epoch: snapshot.privacyEpoch,
    ticket: () => ({
      clientId: client.id,
      seq: client.seq,
      privacyEpoch: client.epoch,
    }),
    async send(change) {
      client.seq += 1;
      const reply = await api("updateSettings", client.id, client.seq, change);
      if (reply.ok) client.epoch = reply.data.snapshot.privacyEpoch;
      return reply;
    },
    async save(values) {
      const reply = await client.send({ type: "patch", patch: values });
      assert.equal(reply.ok, true, JSON.stringify(reply));
      assert.deepEqual(reply.data.rejected, []);
    },
    async setProfile(mode) {
      const reply = await client.send({ type: "setProfile", mode });
      assert.equal(reply.ok, true, JSON.stringify(reply));
    },
  };
  return client;
}

/** A known starting point: saved folder, no dialog, no proxy, no presets. */
export async function baseline(client, extra = {}) {
  await client.save({
    askDownloadLocation: false,
    downloadFolder: DOWNLOADS,
    upstreamProxy: "",
    hookBrowser: false,
    gpuAcceleration: false,
    convertEnabled: false,
    writeSubtitles: false,
    embedThumbnail: false,
    embedMetadata: false,
    sponsorblockRemove: false,
    downloadPresets: [],
    ...extra,
  });
  await client.setProfile("best-video");
}

export async function clearAll() {
  fs.rmSync(folderSeam, { force: true });
  await invoke("cancel_download", {});
  await api("cancelQueue");
  await api("clearQueue");
  await api("clearDownloadActivity");
}

/** Sends a submission and returns its reply. */
export async function submit(client, source, options = {}) {
  const { action = "download", requestId = newRequestId() } = options;
  const reply = await api("submitDownload", {
    requestId,
    source,
    action,
    ticket: client.ticket(),
  });
  assert.equal(reply.ok, true, JSON.stringify(reply));
  return reply.data;
}

/** `submit` without waiting for it; `settle(requestId)` collects the reply. */
export async function startSubmit(client, source, options = {}) {
  const { action = "download", requestId = newRequestId() } = options;
  await browser.execute(
    (submission) => {
      window.__submits ??= {};
      window.__submits[submission.requestId] = window.__ROSI_E2E__.api
        .submitDownload(submission)
        .then(
          (value) => JSON.stringify(value),
          (error) => JSON.stringify({ ok: false, thrown: String(error) }),
        );
    },
    { requestId, source, action, ticket: client.ticket() },
  );
  return requestId;
}

// The reply crosses as text: WebDriver reads a returned object with an `error`
// key as its own failure.
export async function settle(requestId) {
  const reply = JSON.parse(
    await browser.executeAsync((id, done) => {
      window.__submits[id].then(done);
    }, requestId),
  );
  assert.equal(reply.ok, true, JSON.stringify(reply));
  return reply.data;
}

/** Runs a command and waits for it, unlike the fire-and-forget bridge call. */
export async function invoke(command, args) {
  return JSON.parse(
    await browser.executeAsync(
      (name, params, done) => {
        window.__TAURI__.core.invoke(name, params).then(
          (value) => done(JSON.stringify({ ok: true, value: value ?? null })),
          (error) => done(JSON.stringify({ ok: false, thrown: String(error) })),
        );
      },
      command,
      args,
    ),
  );
}

/**
 * Invokes a command and returns its value. The reply crosses as ASCII JSON: the
 * WebDriver bridge fails on other text. A rejected invoke throws.
 */
export async function command(name, args = {}) {
  const reply = JSON.parse(
    await browser.executeAsync(
      (wanted, params, done) => {
        const ascii = (value) =>
          JSON.stringify(value).replace(
            /[\u0080-\uffff]/g,
            (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`,
          );
        window.__TAURI__.core.invoke(wanted, params).then(
          (value) => done(ascii({ ok: true, value: value ?? null })),
          (error) => done(ascii({ ok: false, thrown: String(error) })),
        );
      },
      name,
      args,
    ),
  );
  assert.equal(reply.ok, true, `${name}: ${reply.thrown}`);
  return reply.value;
}

/** Writes this run's evidence beside the gate's other v5-fixes artifacts. */
export function writeEvidence(area, name, checks) {
  const directory = path.join(
    path.dirname(fileURLToPath(import.meta.url)),
    "..",
    "..",
    "artifacts",
    `v5-fixes-${area}`,
    new Date().toISOString().replace(/[:.]/g, "-"),
  );
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(
    path.join(directory, name),
    `${JSON.stringify({ area, checks }, null, 2)}\n`,
  );
}

export const cancelRequest = (requestId) =>
  invoke("cancel_download", { requestId });

export async function recordEvents() {
  const listening = await browser.executeAsync((done) => {
    // Spec files can share a window; a second listener would double events.
    if (window.__submitEvents) return done(true);
    window.__submitEvents = [];
    Promise.all(
      ["download-complete", "job-progress"].map((name) =>
        window.__TAURI__.event.listen(name, (event) =>
          window.__submitEvents.push({ name, payload: event.payload }),
        ),
      ),
    ).then(
      () => done(true),
      (error) => done(String(error)),
    );
  });
  assert.equal(listening, true);
}

export async function events(name, requestId) {
  return JSON.parse(
    await browser.execute(
      (wanted, id) =>
        JSON.stringify(
          window.__submitEvents
            .filter((event) => event.name === wanted)
            .map((event) => event.payload)
            .filter((payload) => payload.requestId === id),
        ),
      name,
      requestId,
    ),
  );
}

/** The one completion of a request, after any duplicate had time to arrive. */
export async function completion(requestId, timeout = 90_000) {
  await browser.waitUntil(
    async () => (await events("download-complete", requestId)).length > 0,
    {
      timeout,
      interval: 100,
      timeoutMsg: `no completion for request ${requestId}`,
    },
  );
  await browser.pause(500);
  const found = await events("download-complete", requestId);
  assert.equal(found.length, 1, JSON.stringify(found));
  return found[0];
}

export const activity = async () =>
  (await api("getDownloadActivity")).data.entries;

export const rows = () => api("getQueue");

/** No record and no row: the submission did nothing. */
export async function nothingHappened(label) {
  assert.deepEqual(await activity(), [], `${label}: activity written`);
  assert.deepEqual(await rows(), [], `${label}: queue row written`);
}

export async function waitForRow(url, status) {
  await browser.waitUntil(
    async () =>
      (await rows()).some((row) => row.url === url && row.status === status),
    {
      timeout: 60_000,
      interval: 100,
      timeoutMsg: `queue row never became ${status}: ${url}`,
    },
  );
}

export async function ready() {
  await waitForAppReady();
  await recordEvents();
}
