// The "Ask every time" folder dialog, answered by e2e-folder-dialog.json, and
// activity replay through submit_download. Failure inventory: failure-modes.md.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { browser } from "@wdio/globals";
import { api } from "../../helpers/ui.js";
import { waitForNoProcess } from "../../helpers/host.js";
import {
  DOWNLOADS,
  PRIVACY,
  activity,
  armFolderDialog,
  baseline,
  cancelRequest,
  clearAll,
  completion,
  dialogOpened,
  fields,
  folder,
  folderSeam,
  link,
  newRequestId,
  nothingHappened,
  openClient,
  ready,
  rows,
  settingsPath,
  settle,
  startClips,
  startSubmit,
  submit,
  waitForRow,
} from "./support.js";

const AUDIO = { id: "replay-audio", name: "Replay audio", profile: "audio" };
const PROXY = "http://proxy.example.invalid:8080";
// Outside the home directory and every external volume.
const FORBIDDEN =
  process.platform === "win32" ? "C:\\Windows\\System32" : "/etc";

const storedFolder = () =>
  JSON.parse(fs.readFileSync(settingsPath, "utf8")).downloadFolder;
const notices = () =>
  browser.executeAsync((done) => {
    window.__TAURI__.core
      .invoke("e2e_native_notices")
      .then((found) => done(found.map((notice) => notice.title)));
  });

/** Every file path or folder a record names is inside `directory`. */
const savedIn = (record, directory) => {
  assert.equal(
    path.resolve(record.request.outputPath),
    path.resolve(directory),
    JSON.stringify(record),
  );
};

describe("V5 submit path: folder dialog and replay", () => {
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

  const clip = (name) => `${clips.baseUrl}/clip.mp4?m=${name}`;

  /** Starts a download, waits for its completion and returns its record. */
  const downloaded = async (source) => {
    const requestId = newRequestId();
    const reply = await submit(client, source, { requestId });
    assert.equal(reply.status, "started", JSON.stringify(reply));
    const done = await completion(requestId);
    assert.equal(done.outcome, "success", JSON.stringify(done));
    return (await activity()).find((entry) => entry.id === done.id);
  };

  it("does not ask when the setting is off", async () => {
    const saved = folder("off");
    await client.save({ downloadFolder: saved });
    armFolderDialog({ cancel: true });
    savedIn(await downloaded(fields(clip("off"))), saved);
    assert.equal(fs.existsSync(folderSeam), true, "a dialog opened");
  });

  it("uses the picked folder once and never saves it", async () => {
    const picked = folder("picked");
    await client.save({ askDownloadLocation: true });
    armFolderDialog({ path: picked });
    savedIn(await downloaded(fields(clip("picked"))), picked);
    assert.equal(fs.existsSync(folderSeam), false);
    assert.equal(storedFolder(), DOWNLOADS);
  });

  it("does nothing when the dialog is dismissed or cannot open", async () => {
    await client.save({ askDownloadLocation: true });
    for (const action of ["download", "queue"]) {
      armFolderDialog({ cancel: true });
      assert.deepEqual(await submit(client, fields(clip(action)), { action }), {
        status: "cancelled",
        reason: "folder",
      });
      armFolderDialog({ fail: true });
      assert.deepEqual(await submit(client, fields(clip(action)), { action }), {
        status: "refused",
        code: "folderDialog",
        message: "Could not open the save location dialog. Please try again.",
      });
    }
    await nothingHappened("dismissed and failed dialogs");
  });

  it("treats a refused folder as dismissed and says why", async () => {
    await client.save({ askDownloadLocation: true });
    const before = (await notices()).length;
    armFolderDialog({ path: FORBIDDEN });
    assert.deepEqual(await submit(client, fields(clip("forbidden"))), {
      status: "cancelled",
      reason: "folder",
    });
    assert.deepEqual((await notices()).slice(before), ["Folder Not Allowed"]);
    await nothingHappened("refused folder");
  });

  it("asks once for a whole batch", async () => {
    const picked = folder("batch");
    await client.save({ askDownloadLocation: true });
    armFolderDialog({ path: picked });
    const text = `${link("ask-one")}\n${link("ask-two")}`;
    const reply = await submit(client, fields(text));
    assert.equal(reply.added, 2, JSON.stringify(reply));
    for (const row of await rows()) {
      assert.equal(
        path.resolve(row.request.outputPath),
        path.resolve(picked),
        row.url,
      );
    }
  });

  it("opens no dialog for a submission it will refuse", async () => {
    await client.save({ askDownloadLocation: true });
    armFolderDialog({ path: DOWNLOADS });
    for (const source of [
      fields("  "),
      fields("not a url"),
      fields(clip("range"), {
        playlist: { mode: "range", start: 3, end: 1 },
      }),
      fields(clip("preset"), { presetId: "replay-gone" }),
    ]) {
      const reply = await submit(client, source);
      assert.equal(reply.status, "refused", JSON.stringify(reply));
    }
    assert.equal(fs.existsSync(folderSeam), true, "a dialog opened");

    await client.save({ askDownloadLocation: false });
    const slow = `${clips.baseUrl}/slow.mp4?m=ask-running`;
    const running = newRequestId();
    const first = await submit(client, fields(slow), { requestId: running });
    assert.equal(first.status, "started", JSON.stringify(first));
    await client.save({ askDownloadLocation: true });
    const second = await submit(client, fields(clip("ask-second")));
    assert.equal(second.code, "downloadRunning", JSON.stringify(second));
    assert.equal(fs.existsSync(folderSeam), true, "a dialog opened");
    await cancelRequest(running);
    assert.equal((await completion(running)).outcome, "cancelled");
    await waitForNoProcess("m=ask-running", "the download survived cancel");
  });

  it("stops after a proxy edit refused or changed during the dialog", async () => {
    await client.save({ askDownloadLocation: true });
    const edits = [
      async () => {
        const reply = await client.send({
          type: "patch",
          patch: { upstreamProxy: "not a proxy" },
        });
        assert.equal(reply.ok, true, JSON.stringify(reply));
        assert.equal(reply.data.rejected[0].key, "upstreamProxy");
      },
      // Another writer's proxy change.
      async () => {
        const saved = await api("saveSettings", { upstreamProxy: PROXY });
        assert.equal(saved.ok, true, JSON.stringify(saved));
      },
    ];
    for (const edit of edits) {
      await client.save({ upstreamProxy: "" });
      client = await openClient();
      armFolderDialog({ path: DOWNLOADS, delayMs: 2_000 });
      const requestId = await startSubmit(client, fields(clip("proxy")));
      await dialogOpened();
      await edit();
      const reply = await settle(requestId);
      assert.equal(reply.status, "refused", JSON.stringify(reply));
      assert.equal(reply.code, "settings", JSON.stringify(reply));
      assert.match(reply.message, PRIVACY);
    }
    client = await openClient();
    await nothingHappened("proxy changed during the dialog");
  });

  it("stops when a queue run starts during the dialog", async () => {
    const slow = `${clips.baseUrl}/slow.mp4?m=dialog-queue`;
    assert.equal(
      (await submit(client, fields(slow), { action: "queue" })).added,
      1,
    );
    await client.save({ askDownloadLocation: true });
    armFolderDialog({ path: DOWNLOADS, delayMs: 3_000 });
    const requestId = await startSubmit(client, fields(clip("late")));
    await dialogOpened();
    assert.equal((await api("startQueue")).ok, true);
    const reply = await settle(requestId);
    assert.equal(reply.code, "queueRunning", JSON.stringify(reply));
    await waitForRow(slow, "downloading");
    await api("cancelQueue");
    await waitForNoProcess("m=dialog-queue", "the queue item survived");
    assert.equal(
      (await activity()).some((entry) => entry.url === clip("late")),
      false,
    );
  });

  it("serves the old folder command from the same answer file", async () => {
    const picked = folder("old-command");
    for (const [answer, expected] of [
      [{ path: picked }, picked],
      [{ cancel: true }, null],
      [{ fail: true }, null],
      [{ path: FORBIDDEN }, null],
    ]) {
      armFolderDialog(answer);
      const found = await api("selectDownloadLocation");
      assert.equal(
        found && path.resolve(found),
        expected && path.resolve(expected),
        JSON.stringify(answer),
      );
      assert.equal(fs.existsSync(folderSeam), false);
    }
  });

  it("replays a record after its preset was deleted", async () => {
    const stored = folder("replay-stored");
    const other = folder("replay-other");
    const picked = folder("replay-picked");
    await client.save({ downloadFolder: stored, downloadPresets: [AUDIO] });
    const url = clip("replay");
    const requestId = newRequestId();
    await submit(client, fields(url, { presetId: AUDIO.id }), { requestId });
    const first = await completion(requestId);
    const [record] = await activity();
    assert.equal(record.id, first.id);
    assert.equal(record.request.presetId, AUDIO.id);

    await client.save({ downloadFolder: other, downloadPresets: [] });
    const source = { kind: "activity", id: record.id };
    const replay = async () => {
      const id = newRequestId();
      const reply = await submit(client, source, { requestId: id });
      assert.equal(reply.status, "started", JSON.stringify(reply));
      const done = await completion(id);
      return (await activity()).find((entry) => entry.id === done.id);
    };
    // Ask off: the record's own folder, not the one saved now.
    const again = await replay();
    assert.deepEqual(again.request, record.request);

    await client.save({ askDownloadLocation: true });
    armFolderDialog({ path: picked });
    const moved = await replay();
    savedIn(moved, picked);
    assert.deepEqual(
      { ...moved.request, outputPath: record.request.outputPath },
      record.request,
    );
    assert.equal(storedFolder(), other);

    armFolderDialog({ cancel: true });
    const count = (await activity()).length;
    assert.deepEqual(await submit(client, source), {
      status: "cancelled",
      reason: "folder",
    });
    assert.equal((await activity()).length, count);
  });
});
