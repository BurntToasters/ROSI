// The "Ask every time" folder dialog, answered by e2e-folder-dialog.json, and
// activity replay through submit_download. Failure inventory: failure-modes.md.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { browser } from "@wdio/globals";
import { api } from "../../helpers/ui.js";
import { deterministicBytes } from "../../helpers/media-server.js";
import { waitForNoProcess } from "../../helpers/host.js";
import {
  DATA_DIR,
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
  writeEvidence,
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

  async function importDestination(downloadFolder) {
    const backup = path.join(DATA_DIR, "destination.json");
    fs.writeFileSync(
      backup,
      JSON.stringify({
        ...(await api("getSettings")),
        downloadFolder,
        askDownloadLocation: false,
      }),
    );
    fs.writeFileSync(
      path.join(DATA_DIR, "e2e-settings-dialog.json"),
      JSON.stringify({ path: backup }),
    );
    const imported = await api("importSettings");
    assert.equal(imported.data?.imported, true, JSON.stringify(imported));
    client = await openClient();
    return imported.data.snapshot.settings;
  }

  it("requires a local folder for a foreign drive path", async () => {
    const evidence = [];
    for (const drive of ["C:\\Users\\Alex\\Videos", "C:/Users/Alex/Videos"]) {
      const destination = process.platform === "win32" ? DOWNLOADS : drive;
      const settings = await importDestination(destination);
      const foreign = process.platform !== "win32";
      assert.equal(settings.askDownloadLocation, foreign);
      assert.equal(settings.downloadFolder, foreign ? "" : DOWNLOADS);
      armFolderDialog({ path: DOWNLOADS });
      const url = clip("foreign" + evidence.length);
      assert.equal(
        (await submit(client, fields(url), { action: "queue" })).added,
        1,
      );
      assert.equal(fs.existsSync(folderSeam), !foreign);
      const row = (await rows()).find((item) => item.url === url);
      savedIn(row, DOWNLOADS);
      evidence.push({
        destination,
        picked: foreign,
        path: row.request.outputPath,
      });
    }
    writeEvidence("submit", "portable-paths.json", evidence);
  });

  if (process.platform === "linux") {
    it("keeps a live stage and queue exclusive across session buses", async () => {
      const saved = folder("session-owner");
      await client.save({ downloadFolder: saved });
      assert.equal(
        (await submit(client, fields(link("session")), { action: "queue" }))
          .added,
        1,
      );
      const before = await rows();
      const requestId = newRequestId();
      const started = await submit(
        client,
        fields(`${clips.baseUrl}/medium.mp4`),
        { requestId },
      );
      assert.equal(started.status, "started");
      let partial;
      await browser.waitUntil(
        () => {
          partial = fs
            .readdirSync(saved, { recursive: true })
            .find((file) => file.endsWith(".part"));
          return !!partial;
        },
        { timeout: 15000, interval: 30 },
      );
      const inode = fs.statSync(path.join(saved, partial)).ino;
      const recovery = path.join(DATA_DIR, "staging-recovery");
      const markers = fs.readdirSync(recovery);
      assert.ok(markers.length);
      // This spec's loopback server cannot send more bytes during spawnSync.
      const other = spawnSync(
        "dbus-run-session",
        ["--", process.env.ROSI_E2E_BINARY],
        {
          encoding: "utf8",
          timeout: 10000,
          env: { ...process.env, TAURI_WEBDRIVER_PORT: "0" },
        },
      );
      assert.equal(other.status, 1, String(other.error ?? other.stderr));
      assert.match(other.stderr, /profile is already in use/i);
      assert.equal(fs.statSync(path.join(saved, partial)).ino, inode);
      assert.deepEqual(fs.readdirSync(recovery), markers);
      assert.deepEqual(await rows(), before);
      const done = await completion(requestId);
      assert.equal(done.outcome, "success");
      const bytes = fs.readFileSync(done.outputPath);
      assert.deepEqual(bytes, deterministicBytes(192 * 1024, "submit:medium"));
      writeEvidence("submit", "profile-lock.json", [
        {
          inode,
          markers,
          status: other.status,
          sha256: createHash("sha256").update(bytes).digest("hex"),
        },
      ]);
    });

    it("prompts for ungranted Flatpak paths and pauses a revoked queue destination", async () => {
      const mountTable = path.join(DATA_DIR, "e2e-flatpak-mountinfo");
      const granted = process.env.ROSI_E2E_XDG_DOWNLOADS;
      const denied = path.join(process.env.HOME, "Clips");
      const mount = `42 1 8:1 /Downloads ${granted} rw - ext4 /dev/fixture rw\n`;
      const revocable = await downloaded(fields(clip("before-revocation")));
      assert.equal(
        (
          await submit(client, fields(clip("queued-before")), {
            action: "queue",
          })
        ).added,
        1,
      );
      fs.writeFileSync(mountTable, mount);
      try {
        await importDestination(denied);
        armFolderDialog({ path: granted });
        const manual = await downloaded(fields(clip("flatpak-manual")));
        savedIn(manual, granted);
        assert.equal(fs.existsSync(denied), false);
        await client.save({
          askDownloadLocation: false,
          downloadFolder: granted,
        });
        armFolderDialog({ path: granted });
        const replay = await downloaded({ kind: "activity", id: revocable.id });
        savedIn(replay, granted);
        assert.equal(fs.existsSync(folderSeam), false);
        assert.equal((await api("startQueue")).ok, true);
        await browser.waitUntil(
          async () => (await rows())[0]?.needsFolder === true,
        );
        const paused = await api("getQueueSnapshot");
        assert.equal(paused.running, false);
        assert.equal(paused.items[0].status, "pending");
        const readOnly = path.join(granted, "read-only");
        fs.mkdirSync(readOnly);
        try {
          await client.save({ downloadFolder: readOnly });
          fs.chmodSync(readOnly, 0o555);
          armFolderDialog({ cancel: true });
          assert.deepEqual(
            await submit(client, fields(clip("read-only-grant"))),
            { status: "cancelled", reason: "folder" },
          );
          assert.deepEqual(fs.readdirSync(readOnly), []);
        } finally {
          fs.chmodSync(readOnly, 0o755);
        }
        await client.save({ downloadFolder: granted });
        fs.writeFileSync(mountTable, "");
        armFolderDialog({ cancel: true });
        assert.deepEqual(
          await submit(client, fields(clip("revoked-default"))),
          { status: "cancelled", reason: "folder" },
        );
        writeEvidence("submit", "flatpak-grants.json", [
          {
            granted,
            denied,
            replay: replay.outputPath,
            manual: manual.outputPath,
            pause: paused.pauseReason,
          },
        ]);
      } finally {
        fs.rmSync(mountTable, { force: true });
      }
    });
  }

  if (process.platform === "linux" || process.platform === "darwin") {
    it("accepts a linked media folder whose target Flatpak mounted", async () => {
      const table = path.join(DATA_DIR, "e2e-flatpak-mountinfo");
      const media =
        process.platform === "linux"
          ? process.env.ROSI_E2E_XDG_DOWNLOADS
          : path.join(process.env.HOME, "Movies");
      const disk = path.join(fs.realpathSync(DATA_DIR), "e2e-other-disk");
      const target = path.join(disk, "Downloads");
      const outside = path.join(disk, "Private");
      const existed = fs.existsSync(media);
      const setMount = (root, mode = "rw") =>
        fs.writeFileSync(
          table,
          `42 1 8:1 /Downloads ${root.replaceAll(" ", "\\040")} ${mode} - ext4 /dev/fixture rw\n`,
        );
      const link = (to) => {
        fs.rmSync(media, { force: true });
        fs.symlinkSync(to, media);
      };
      const choose = async (directory, accepted) => {
        armFolderDialog({ path: directory });
        assert.equal(
          await api("selectDownloadLocation"),
          accepted ? directory : null,
          directory,
        );
      };
      fs.mkdirSync(target, { recursive: true });
      fs.mkdirSync(outside);
      if (existed) fs.renameSync(media, `${media}.before`);
      try {
        // A plain folder below a linked home folder, as on this Mac's own
        // temporary path. The table always names the real location.
        fs.mkdirSync(media);
        setMount(fs.realpathSync(media));
        await choose(media, true);
        fs.rmdirSync(media);

        link(target);
        setMount(target);
        await choose(media, true);
        await choose(target, true);
        await client.save({
          askDownloadLocation: false,
          downloadFolder: media,
        });
        armFolderDialog({ cancel: true });
        const saved = await downloaded(fields(clip("linked-media")));
        savedIn(saved, media);
        assert.equal(fs.existsSync(folderSeam), true, "a dialog opened");
        const file = fs.realpathSync(saved.outputPath);
        assert.equal(path.dirname(file), target);
        const bytes = fs.readFileSync(file);
        assert.deepEqual(bytes, deterministicBytes(64 * 1024, "submit:clip"));
        fs.symlinkSync(outside, path.join(target, "escape"));
        await choose(path.join(media, "escape"), false);

        setMount(target, "ro");
        await choose(media, false);
        setMount(media);
        await choose(media, false);
        setMount(target);
        link(outside);
        await choose(media, false);
        const home = fs.realpathSync(process.env.HOME);
        link(home);
        setMount(home);
        await choose(media, false);
        assert.deepEqual(fs.readdirSync(outside), []);
        writeEvidence("submit", "flatpak-linked-media.json", [
          {
            media,
            target,
            file,
            sha256: createHash("sha256").update(bytes).digest("hex"),
          },
        ]);
      } finally {
        fs.rmSync(table, { force: true });
        fs.rmSync(folderSeam, { force: true });
        fs.rmSync(media, { recursive: true, force: true });
        if (existed) fs.renameSync(`${media}.before`, media);
      }
    });

    it("uses the Flatpak document mount and its runtime alias until the grant is revoked", async () => {
      const table = path.join(DATA_DIR, "e2e-flatpak-mountinfo");
      const run = path.join(fs.realpathSync(DATA_DIR), "e2e-flatpak-run");
      const mount = path.join(run, "flatpak/doc");
      const alias = path.join(run, "user/1000/doc");
      const exported = path.join(mount, "a1234/Clips");
      const picked = path.join(alias, "a1234/Clips");
      const setMount = (root, mode = "rw", type = "fuse.portal") => {
        const escaped = root.replaceAll(" ", "\\040");
        fs.writeFileSync(
          table,
          `43 1 0:1 /by-app/run.rosie.rosi ${escaped} ${mode},nosuid - ${type} portal rw\n`,
        );
      };
      const choose = async (directory, expected = null) => {
        armFolderDialog({ path: directory });
        assert.equal(await api("selectDownloadLocation"), expected, directory);
      };
      const outputs = [];
      const check = (entry, directory) => {
        savedIn(entry, directory);
        const file = fs.realpathSync(entry.outputPath);
        assert.equal(path.dirname(file), exported);
        const bytes = fs.readFileSync(file);
        assert.deepEqual(bytes, deterministicBytes(64 * 1024, "submit:clip"));
        outputs.push({
          path: entry.outputPath,
          sha256: createHash("sha256").update(bytes).digest("hex"),
        });
      };

      fs.mkdirSync(exported, { recursive: true });
      fs.mkdirSync(path.dirname(alias), { recursive: true });
      fs.symlinkSync("../../flatpak/doc", alias);
      setMount(mount);
      try {
        await client.save({ askDownloadLocation: true });
        armFolderDialog({ path: picked });
        const manual = await downloaded(fields(clip("portal-manual")));
        check(manual, picked);
        const imported = await importDestination(exported);
        assert.equal(imported.downloadFolder, exported);
        assert.equal(imported.askDownloadLocation, false);
        armFolderDialog({ cancel: true });
        const replay = { kind: "activity", id: manual.id };
        check(await downloaded(replay), picked);
        const enqueue = async (url) => {
          const reply = await submit(client, fields(url), { action: "queue" });
          assert.equal(reply.added, 1, JSON.stringify(reply));
        };
        const url = clip("portal-queued");
        await enqueue(url);
        assert.equal((await api("startQueue")).ok, true);
        await waitForRow(url, "completed");
        await browser.waitUntil(
          async () =>
            !(await api("getQueueSnapshot")).running &&
            (await activity()).some((entry) => entry.url === url),
        );
        check(
          (await activity()).find((entry) => entry.url === url),
          exported,
        );
        assert.equal(fs.existsSync(folderSeam), true);

        const revoked = clip("portal-revoked");
        await enqueue(revoked);
        fs.renameSync(exported, exported + ".revoked");
        assert.equal((await api("startQueue")).ok, true);
        await browser.waitUntil(async () =>
          (await rows()).some((row) => row.url === revoked && row.needsFolder),
        );
        const paused = await api("getQueueSnapshot");
        assert.equal(paused.running, false);
        assert.equal(
          paused.items.find((r) => r.url === revoked).status,
          "pending",
        );
        assert.deepEqual(await submit(client, replay), {
          status: "cancelled",
          reason: "folder",
        });
        assert.equal(fs.existsSync(folderSeam), false);
        assert.equal(fs.existsSync(exported), false);
        fs.renameSync(exported + ".revoked", exported);

        setMount(mount, "ro");
        await choose(picked);
        setMount(mount, "rw", "tmpfs");
        await choose(picked);
        setMount(mount);
        for (const mode of [0o555, 0o666]) {
          try {
            fs.chmodSync(exported, mode);
            await choose(picked);
          } finally {
            fs.chmodSync(exported, 0o755);
          }
        }
        const other = path.join(run, "other");
        fs.mkdirSync(path.join(other, "a1234/Clips"), { recursive: true });
        fs.symlinkSync(other, path.join(exported, "escape"));
        await choose(path.join(picked, "escape/new"));
        fs.symlinkSync(exported, path.join(mount, "a1234/linked"));
        await choose(path.join(alias, "a1234/linked"));
        fs.unlinkSync(alias);
        fs.symlinkSync(other, alias);
        setMount(other);
        await choose(picked);
        assert.deepEqual(fs.readdirSync(other), ["a1234"]);
        fs.unlinkSync(alias);
        fs.mkdirSync(picked, { recursive: true });
        setMount(alias);
        await choose(picked, picked);
        writeEvidence("submit", "flatpak-portal.json", [
          { mount, alias, outputs, pause: paused.pauseReason },
        ]);
      } finally {
        fs.rmSync(table, { force: true });
      }
    });
  }

  it("uses the picked folder once and never saves it", async () => {
    const picked = folder("picked");
    await client.save({ askDownloadLocation: true });
    armFolderDialog({ path: picked });
    savedIn(await downloaded(fields(clip("picked"))), picked);
    assert.equal(fs.existsSync(folderSeam), false);
    assert.equal(storedFolder(), DOWNLOADS);
  });

  it("preserves the exact folder through download, replay and queue", async () => {
    const sibling = folder("Clips");
    await client.save({ askDownloadLocation: true });
    if (process.platform === "win32") {
      const spaced = folder("Clips\u00a0");
      for (const refused of [sibling + " ", spaced, path.join(spaced, "in")]) {
        armFolderDialog({ path: refused });
        assert.equal(await api("selectDownloadLocation"), null, refused);
      }
      assert.deepEqual(fs.readdirSync(spaced), []);
    }
    const picked = folder(
      process.platform === "win32" ? "Clips\u00a02" : "Clips ",
    );
    const check = (entry) => {
      savedIn(entry, picked);
      assert.equal(path.dirname(entry.outputPath), picked);
      assert.ok(fs.statSync(entry.outputPath).size > 0);
      assert.deepEqual(fs.readdirSync(sibling), []);
    };
    armFolderDialog({ path: picked });
    const manual = await downloaded(fields(clip("exact-manual")));
    check(manual);
    await client.save({ askDownloadLocation: false, downloadFolder: sibling });
    check(await downloaded({ kind: "activity", id: manual.id }));
    await client.save({ downloadFolder: picked });
    assert.equal(storedFolder(), picked);
    const url = clip("exact-queue");
    assert.equal(
      (await submit(client, fields(url), { action: "queue" })).added,
      1,
    );
    savedIn((await rows())[0], picked);
    assert.equal((await api("startQueue")).ok, true);
    await waitForRow(url, "completed");
    await browser.waitUntil(async () =>
      (await activity()).some((entry) => entry.url === url),
    );
    check((await activity()).find((entry) => entry.url === url));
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
