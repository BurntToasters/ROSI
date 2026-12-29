import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { browser } from "@wdio/globals";
import { api, executeClosing, waitForAppReady } from "../../helpers/ui.js";

const mode = process.env.ROSI_PERSISTENCE_MODE;
const directory = process.env.ROSI_PERSISTENCE_ARTIFACTS;
const dataDir = process.env.ROSI_E2E_DATA_DIR;
const queuePath = path.join(dataDir, "download-queue.json");
const backupPath = path.join(dataDir, "download-queue.backup.json");
const statsPath = path.join(dataDir, "download-stats.json");
const activityPath = path.join(dataDir, "download-activity.json");
const settingsPath = path.join(dataDir, "settings.json");
const logPath = path.join(dataDir, "logs", "rosi.log");

function readLog() {
  return fs.existsSync(logPath) ? fs.readFileSync(logPath, "utf8") : "";
}

function countMatches(text, needle) {
  return text.split(needle).length - 1;
}
const itemA = "https://persistence.invalid/a.mp4";
const itemB = "https://persistence.invalid/b.mp4";
const itemC = "https://persistence.invalid/c.mp4";
const itemD = "https://persistence.invalid/d.mp4";
const dupUrl = "https://persistence.invalid/dup.mp4";
const damagedQueue = '[{"id":';

const readBytes = (file) => fs.readFileSync(file);
const sha256 = (bytes) =>
  crypto.createHash("sha256").update(bytes).digest("hex");
/** Queue files are a bare array (v4) or an envelope with `items`. */
const queueRows = (bytes) => {
  const raw = JSON.parse(bytes.toString("utf8"));
  return Array.isArray(raw) ? raw : raw.items;
};
const isDirectory = (file) =>
  fs.existsSync(file) && fs.statSync(file).isDirectory();
const recoveryCopies = (stem) =>
  fs
    .readdirSync(dataDir)
    .filter((name) => name.startsWith(`${stem}.recovery-`));

/**
 * Call a bridge method and report failures as data instead of throwing. `ok`
 * is the IPC envelope result (`value.ok`), so a refused command reads as false.
 */
async function attempt(method, ...args) {
  try {
    const value = await api(method, ...args);
    return { ok: value?.ok === true, value };
  } catch (error) {
    return { ok: false, error: error.message };
  }
}

/**
 * Wait for a disk or log condition. Resolves true when it held and false on
 * timeout, so the caller's invariant records the failure with its evidence.
 */
async function waitForCondition(check, message, timeout = 5_000) {
  try {
    await browser.waitUntil(check, {
      timeout,
      interval: 100,
      timeoutMsg: message,
    });
    return true;
  } catch {
    return false;
  }
}

/** Queue saves are debounced (about 300 ms); wait until the URL reaches disk. */
function waitForPersistedUrl(url) {
  return waitForCondition(
    () => fs.existsSync(queuePath) && readBytes(queuePath).includes(url),
    `queue file never contained ${url}`,
  );
}

/** Native alerts are recorded instead of shown in E2E builds. */
async function nativeNotices() {
  const result = await browser.executeAsync((name, done) => {
    window.__TAURI__.core.invoke(name).then(
      (data) => done({ ok: true, data: data ?? null }),
      (error) => done({ ok: false, error: String(error) }),
    );
  }, "e2e_native_notices");
  assert.ok(result.ok && Array.isArray(result.data), JSON.stringify(result));
  return result.data;
}

async function waitForNativeNotice(title) {
  const appeared = await waitForCondition(async () => {
    const notices = await nativeNotices();
    return notices.some((notice) => notice.title === title);
  }, `native notice ${title} was never recorded`);
  assert.ok(appeared, `native notice ${title} was never recorded`);
  return (await nativeNotices()).filter((notice) => notice.title === title);
}

/** Close the main window and wait for the backend's close handshake to finish. */
async function closeMainWindow() {
  globalThis.rosiMainWindowClosed = true;
  await executeClosing(() => {
    void window.__TAURI__.window.getCurrentWindow().close();
  });
  return waitForCondition(
    () => readLog().includes("Main window closed."),
    "main window never closed",
    20_000,
  );
}

const PERSIST_FAILURE_LINE = "Failed to persist queue revision";

describe("v5 persistence acceptance (findings 2, 3, 15, 16)", () => {
  it(`records the ${mode} invariant in the real application`, async () => {
    await waitForAppReady();
    const observation = { mode, startedAt: new Date().toISOString() };

    if (mode === "stats-damaged") {
      const damaged = readBytes(statsPath);
      observation.reset = await attempt("resetStats");
      observation.recovery = recoveryCopies("download-stats");
      const preserved =
        observation.recovery.length === 1 &&
        readBytes(path.join(dataDir, observation.recovery[0])).equals(damaged);
      observation.secondReset = await attempt("resetStats");
      observation.recoveryAfterSecondSave =
        recoveryCopies("download-stats").length;
      observation.invariantPassed =
        observation.reset.ok === true &&
        preserved &&
        JSON.parse(readBytes(statsPath)).schemaVersion === 1 &&
        observation.secondReset.ok === true &&
        observation.recoveryAfterSecondSave === 1;
    } else if (mode === "stats-unreadable") {
      observation.reset = await attempt("resetStats");
      observation.invariantPassed =
        observation.reset.ok === false && isDirectory(statsPath);
    } else if (mode === "stats-newer-schema") {
      const before = readBytes(statsPath);
      observation.reset = await attempt("resetStats");
      observation.invariantPassed =
        observation.reset.ok === false && readBytes(statsPath).equals(before);
    } else if (mode === "stats-legacy-object") {
      const stats = await api("getStats");
      observation.stats = stats;
      observation.invariantPassed = stats.totalDownloads === 7;
    } else if (mode === "activity-damaged") {
      const damaged = readBytes(activityPath);
      observation.clear = await attempt("clearDownloadActivity");
      observation.recovery = recoveryCopies("download-activity");
      observation.invariantPassed =
        observation.clear.ok === true &&
        observation.recovery.length === 1 &&
        readBytes(path.join(dataDir, observation.recovery[0])).equals(
          damaged,
        ) &&
        JSON.parse(readBytes(activityPath)).schemaVersion === 1;
    } else if (mode === "activity-unreadable") {
      observation.clear = await attempt("clearDownloadActivity");
      observation.invariantPassed =
        observation.clear.ok === false && isDirectory(activityPath);
    } else if (mode === "activity-initial-read-unavailable") {
      // The startup read failed because the activity path is a directory. A
      // queue cancel still records a completion in memory. That record must be
      // kept, and the original file must be merged rather than overwritten
      // when the path becomes readable again.
      const beforeUrl = "https://persistence.invalid/before.mp4";
      const home = path.join(path.dirname(dataDir), "home");
      const beforeRecord = {
        id: "activity-before-initial-read",
        owner: "manual",
        outcome: "success",
        statusMessage: "Download complete.",
        url: beforeUrl,
        request: {
          url: beforeUrl,
          outputPath: path.join(home, "Downloads", "rosi-e2e", "before.mp4"),
        },
        filename: "before.mp4",
        sizeBytes: 1000,
        format: "mp4",
        startedAt: 1000,
        completedAt: 2000,
      };
      observation.pathWasDirectory = isDirectory(activityPath);
      observation.add = await attempt("addToQueue", [itemB]);
      assert.ok(await waitForPersistedUrl(itemB), "queue never saved B");
      observation.cancel = await attempt("cancelQueue");
      const during = await api("getDownloadActivity");
      const accepted = during.data.entries.find((entry) => entry.url === itemB);
      observation.memoryCount = during.data.entries.filter(
        (entry) => entry.url === itemB,
      ).length;
      observation.diskStillDirectory = isDirectory(activityPath);
      assert.ok(
        accepted,
        "Activity lost the completion accepted while the file was unreadable",
      );
      // The restored file already has the accepted record, so the retry must
      // merge by id: keep the old record, keep the accepted record once.
      const repaired = {
        schemaVersion: 1,
        items: [accepted, beforeRecord],
      };
      fs.rmSync(activityPath, { recursive: true, force: true });
      fs.writeFileSync(activityPath, JSON.stringify(repaired));
      observation.closeLogged = await closeMainWindow();
      const saved = JSON.parse(readBytes(activityPath));
      const savedUrls = saved.items.map((entry) => entry.url);
      observation.finalSchemaVersion = saved.schemaVersion;
      observation.finalUrls = savedUrls;
      observation.finalAcceptedCount = savedUrls.filter(
        (url) => url === itemB,
      ).length;
      observation.finalBeforeCount = savedUrls.filter(
        (url) => url === beforeUrl,
      ).length;
      observation.invariantPassed =
        observation.pathWasDirectory &&
        observation.add.ok === true &&
        observation.cancel.ok === true &&
        observation.memoryCount === 1 &&
        observation.diskStillDirectory &&
        observation.closeLogged &&
        observation.finalSchemaVersion === 1 &&
        observation.finalAcceptedCount === 1 &&
        observation.finalBeforeCount === 1 &&
        savedUrls[0] === itemB &&
        savedUrls[1] === beforeUrl;
    } else if (mode === "activity-newer-schema") {
      const before = readBytes(activityPath);
      observation.clear = await attempt("clearDownloadActivity");
      observation.invariantPassed =
        observation.clear.ok === false &&
        readBytes(activityPath).equals(before);
    } else if (mode === "activity-legacy-array") {
      const activity = await api("getDownloadActivity");
      observation.activityCount = activity.data.entries.length;
      observation.invariantPassed = activity.data.entries.length === 1;
    } else if (mode === "queue-legacy-array") {
      const before = await api("getQueue");
      const blocked = before.find((row) => row.id === "old-root");
      assert.equal(blocked.needsFolder, true);
      assert.equal(blocked.request.videoFormat, "137");
      assert.equal(blocked.request.presetId, "archived-preset");
      assert.deepEqual(blocked.request.playlist, {
        mode: "range",
        start: 3,
        end: 5,
      });
      assert.equal(before[0].request, undefined);
      await browser.waitUntil(
        () =>
          browser.execute(
            () =>
              !!document.querySelector(
                '[data-queue-id="old-root"] .queue-item-folder',
              ),
          ),
        { timeout: 10_000, timeoutMsg: "folder repair action did not appear" },
      );
      assert.equal(
        (await api("retryQueueItem", blocked.id, "relative")).ok,
        false,
      );
      // Each action goes through the row itself (Q-3).
      const order = async () => (await api("getQueue")).map((row) => row.id);
      const focused = () =>
        browser.execute(() => [
          document.activeElement?.dataset.queueId,
          document.activeElement?.dataset.queueAction,
        ]);
      const press = (id, action) =>
        browser.execute(
          (row, name) => {
            const button = document.querySelector(
              `[data-queue-id="${row}"] .${name}`,
            );
            button.focus();
            button.click();
          },
          id,
          action,
        );
      const becomes = async (expected, focus) => {
        await browser.waitUntil(
          async () =>
            JSON.stringify(await order()) === JSON.stringify(expected),
          {
            timeout: 10_000,
            timeoutMsg: `the queue never became ${expected}`,
          },
        );
        await browser.waitUntil(
          async () => JSON.stringify(await focused()) === JSON.stringify(focus),
          {
            timeout: 10_000,
            timeoutMsg: `focus never reached ${focus}`,
          },
        );
      };
      await press("old-unwanted", "queue-item-remove");
      await becomes(
        ["legacy-a", "old-root"],
        ["old-root", "queue-item-remove"],
      );
      await press("old-root", "queue-item-move-up");
      await browser.waitUntil(async () => (await order())[0] === "old-root", {
        timeout: 10_000,
        timeoutMsg: "the row did not move up",
      });
      for (const [key, expected] of [
        ["ArrowDown", ["legacy-a", "old-root"]],
        ["ArrowUp", ["old-root", "legacy-a"]],
      ]) {
        await browser.execute((name) => {
          const button = document.querySelector(
            '[data-queue-id="old-root"] .queue-item-folder',
          );
          button.focus();
          button.dispatchEvent(
            new KeyboardEvent("keydown", {
              key: name,
              altKey: true,
              bubbles: true,
              cancelable: true,
            }),
          );
        }, key);
        await becomes(expected, ["old-root", "queue-item-folder"]);
      }
      assert.ok(
        await waitForCondition(() => {
          const [row] = queueRows(readBytes(queuePath));
          return (
            row.id === blocked.id &&
            row.request?.outputPath === blocked.request.outputPath
          );
        }, "the saved request disappeared from the primary"),
      );
      const replacement = process.env.ROSI_E2E_DOWNLOADS;
      assert.ok(replacement && path.isAbsolute(replacement));
      const repairedResult = await api(
        "retryQueueItem",
        blocked.id,
        replacement,
      );
      assert.equal(repairedResult.ok, true, JSON.stringify(repairedResult));
      const [repaired] = await api("getQueue");
      assert.ok(!repaired.needsFolder);
      assert.deepEqual(repaired.request, {
        ...blocked.request,
        outputPath: replacement,
      });
      observation.repaired = repaired.request;
      assert.equal((await api("removeFromQueue", blocked.id)).ok, true);
      observation.beforeCount = (await api("getQueue")).length;
      observation.add = await attempt("addToQueue", [itemB]);
      const after = await api("getQueue");
      observation.afterUrls = after.map((item) => item.url);
      observation.invariantPassed =
        before.length === 3 &&
        after.length === 2 &&
        after[0].url === itemA &&
        (await waitForPersistedUrl(itemB)) &&
        JSON.parse(readBytes(queuePath)).schemaVersion === 1;
    } else if (mode === "queue-backup-previous") {
      observation.firstAdd = await attempt("addToQueue", [itemB]);
      await waitForPersistedUrl(itemB);
      const firstGeneration = readBytes(queuePath);
      observation.secondAdd = await attempt("addToQueue", [itemC]);
      await waitForPersistedUrl(itemC);
      // The backup is written just after the primary; wait for that write
      // instead of racing it.
      // The wait's result is asserted: waitForCondition returns false on timeout.
      assert.ok(
        await waitForCondition(
          () =>
            fs.existsSync(backupPath) && readBytes(backupPath).includes(itemB),
          "backup file never contained the first generation",
        ),
        "backup file never contained the first generation",
      );
      const backup = JSON.parse(readBytes(backupPath));
      observation.backupUrls = (
        Array.isArray(backup) ? backup : backup.items
      ).map((item) => item.url);
      observation.primaryUrls = JSON.parse(readBytes(queuePath)).items.map(
        (item) => item.url,
      );
      observation.invariantPassed =
        firstGeneration.includes(itemB) &&
        observation.backupUrls.includes(itemB) &&
        !observation.backupUrls.includes(itemC) &&
        observation.primaryUrls.includes(itemC) &&
        (await api("getQueue")).some((item) => item.url === itemC);
    } else if (mode === "queue-damaged-primary") {
      const backup = readBytes(backupPath);
      observation.loaded = (await api("getQueue")).map((item) => item.url);
      observation.add = await attempt("addToQueue", [itemC]);
      await waitForPersistedUrl(itemC);
      observation.recovery = recoveryCopies("download-queue");
      // A damaged primary must keep its recovery path, not be mistaken for a
      // startup I/O failure that pauses every queue change.
      observation.unavailableNotices = (await nativeNotices()).filter(
        (notice) => notice.title === "Download Queue Unavailable",
      ).length;
      observation.invariantPassed =
        observation.loaded.includes(itemA) &&
        observation.recovery.length === 1 &&
        readBytes(backupPath).equals(backup) &&
        observation.unavailableNotices === 0;
    } else if (mode === "queue-startup-unavailable") {
      // The primary path is a directory at startup, so the coordinator falls
      // back to the valid backup but must not replace the unread primary.
      // run.mjs seeds download-queue.json as a directory and the backup as A.
      observation.loadedUrls = (await api("getQueue")).map((item) => item.url);
      observation.primaryStillDirectory = isDirectory(queuePath);
      const backupBefore = sha256(readBytes(backupPath));
      observation.addWhileUnavailable = await attempt("addToQueue", [itemB]);
      observation.notice = await waitForNativeNotice(
        "Download Queue Unavailable",
      );
      observation.backupWhileBlocked = sha256(readBytes(backupPath));
      observation.primaryAfterRefusal = isDirectory(queuePath);
      // The path becomes readable again with a newer valid generation. The
      // retry must adopt that file before any destructive command or append.
      const restored = {
        schemaVersion: 1,
        items: [
          {
            id: "restored-primary",
            url: itemD,
            status: "pending",
            addedAt: 1,
          },
        ],
      };
      fs.rmSync(queuePath, { recursive: true, force: true });
      fs.writeFileSync(queuePath, JSON.stringify(restored));
      // A destructive command must not act on the freshly reconciled queue
      // before the user has seen it. The refusal publishes D for review; the
      // later add is append-only and may proceed transparently.
      observation.clearAfterRestore = await attempt("clearQueue");
      observation.queueAfterClearRefusal = (await api("getQueue")).map(
        (item) => item.url,
      );
      observation.addAfterRestore = await attempt("addToQueue", [itemB]);
      assert.ok(
        await waitForPersistedUrl(itemB),
        "queue never saved B after the primary was restored",
      );
      observation.afterUrls = (await api("getQueue")).map((item) => item.url);
      observation.primaryUrls = queueRows(readBytes(queuePath)).map(
        (item) => item.url,
      );
      // The backup receives the previous generation just after the primary.
      assert.ok(
        await waitForCondition(
          () =>
            fs.existsSync(backupPath) &&
            queueRows(readBytes(backupPath)).some((item) => item.url === itemD),
          "backup never held the restored primary generation",
        ),
        "backup never held the restored primary generation",
      );
      observation.backupSha256Before = sha256(readBytes(backupPath));
      observation.primarySha256BeforeClose = sha256(readBytes(queuePath));
      const notice = observation.notice[0] ?? {};
      const clearMessage =
        observation.clearAfterRestore?.value?.error?.message ?? "";
      observation.invariantPassed =
        observation.loadedUrls.length === 1 &&
        observation.loadedUrls[0] === itemA &&
        observation.primaryStillDirectory === true &&
        observation.addWhileUnavailable.ok === false &&
        observation.notice.length === 1 &&
        notice.kind === "warning" &&
        observation.backupWhileBlocked === backupBefore &&
        observation.primaryAfterRefusal === true &&
        observation.clearAfterRestore.ok === false &&
        /review the updated queue/i.test(clearMessage) &&
        observation.queueAfterClearRefusal.includes(itemD) &&
        !observation.queueAfterClearRefusal.includes(itemA) &&
        observation.addAfterRestore.ok === true &&
        observation.afterUrls.includes(itemD) &&
        observation.afterUrls.includes(itemB) &&
        !observation.afterUrls.includes(itemA) &&
        observation.primaryUrls.includes(itemD) &&
        observation.primaryUrls.includes(itemB) &&
        !observation.primaryUrls.includes(itemA);
      observation.closeLogged = await closeMainWindow();
      observation.invariantPassed =
        observation.invariantPassed === true && observation.closeLogged;
    } else if (mode === "queue-startup-unavailable-idle-close") {
      // Startup sees a directory primary and falls back to backup A. The
      // primary is restored to valid D, then the window closes with no queue
      // change. The idle close must leave both files byte-for-byte intact.
      observation.loadedUrls = (await api("getQueue")).map((item) => item.url);
      observation.primaryWasDirectory = isDirectory(queuePath);
      observation.backupSha256Before = sha256(readBytes(backupPath));
      const restored = {
        schemaVersion: 1,
        items: [
          {
            id: "restored-primary",
            url: itemD,
            status: "pending",
            addedAt: 1,
          },
        ],
      };
      fs.rmSync(queuePath, { recursive: true, force: true });
      fs.writeFileSync(queuePath, JSON.stringify(restored));
      observation.primarySha256BeforeClose = sha256(readBytes(queuePath));
      observation.invariantPassed =
        observation.loadedUrls.length === 1 &&
        observation.loadedUrls[0] === itemA &&
        observation.primaryWasDirectory === true;
      observation.closeLogged = await closeMainWindow();
      observation.invariantPassed =
        observation.invariantPassed === true && observation.closeLogged;
    } else if (mode === "queue-startup-unavailable-only-backup") {
      // The primary is missing and the only copy (the backup) is a directory
      // at startup (run.mjs seed). The empty fallback must not replace the
      // backup, and restoring it must reconcile before an add.
      observation.loadedCount = (await api("getQueue")).length;
      observation.addWhileUnavailable = await attempt("addToQueue", [itemB]);
      observation.notice = await waitForNativeNotice(
        "Download Queue Unavailable",
      );
      observation.backupStillDirectory = isDirectory(backupPath);
      const restored = {
        schemaVersion: 1,
        items: [
          {
            id: "restored-backup",
            url: itemA,
            status: "pending",
            addedAt: 1,
          },
        ],
      };
      fs.rmSync(backupPath, { recursive: true, force: true });
      fs.writeFileSync(backupPath, JSON.stringify(restored));
      observation.addAfterRestore = await attempt("addToQueue", [itemB]);
      assert.ok(
        await waitForPersistedUrl(itemB),
        "queue never saved B after the backup was restored",
      );
      observation.primaryUrls = queueRows(readBytes(queuePath)).map(
        (item) => item.url,
      );
      observation.backupUrls = queueRows(readBytes(backupPath)).map(
        (item) => item.url,
      );
      observation.backupSha256Before = sha256(readBytes(backupPath));
      observation.primarySha256BeforeClose = sha256(readBytes(queuePath));
      observation.invariantPassed =
        observation.loadedCount === 0 &&
        observation.addWhileUnavailable.ok === false &&
        observation.notice.length === 1 &&
        observation.backupStillDirectory === true &&
        observation.addAfterRestore.ok === true &&
        observation.primaryUrls.includes(itemA) &&
        observation.primaryUrls.includes(itemB) &&
        observation.backupUrls.length === 1 &&
        observation.backupUrls[0] === itemA;
      observation.closeLogged = await closeMainWindow();
      observation.invariantPassed =
        observation.invariantPassed === true && observation.closeLogged;
    } else if (mode === "queue-newer-schema") {
      const before = readBytes(queuePath);
      observation.add = await attempt("addToQueue", [itemB]);
      // Each refused save logs one persist failure, so the count shows the
      // writer got past each add before the notice count is read.
      const refusedAfterFirst = await waitForCondition(
        () => countMatches(readLog(), PERSIST_FAILURE_LINE) >= 1,
        "first add never reached a refused queue save",
      );
      const firstCount = countMatches(readLog(), PERSIST_FAILURE_LINE);
      observation.secondAdd = await attempt("addToQueue", [itemC]);
      const refusedAfterSecond = await waitForCondition(
        () => countMatches(readLog(), PERSIST_FAILURE_LINE) > firstCount,
        "second add never reached a refused queue save",
      );
      const log = readLog();
      observation.userNotices = countMatches(
        log,
        "Told the user that a newer ROSI version owns Download queue",
      );
      observation.invariantPassed =
        refusedAfterFirst &&
        refusedAfterSecond &&
        readBytes(queuePath).equals(before) &&
        observation.userNotices === 1;
    } else if (mode === "queue-newer-schema-backup") {
      // The primary is current and saveable; the backup is a v2 shape this
      // build cannot read as a list. Savings must update the primary and leave
      // the newer backup byte-for-byte alone, with one truthful warning.
      const backupBefore = readBytes(backupPath);
      observation.backupSha256Before = sha256(backupBefore);
      observation.backupSchemaVersionAtStart =
        JSON.parse(backupBefore).schemaVersion;
      observation.loadedUrls = (await api("getQueue")).map((item) => item.url);
      observation.firstAdd = await attempt("addToQueue", [itemB]);
      assert.ok(await waitForPersistedUrl(itemB), "queue never saved B");
      observation.secondAdd = await attempt("addToQueue", [itemC]);
      assert.ok(await waitForPersistedUrl(itemC), "queue never saved C");
      observation.notices = await waitForNativeNotice(
        "Newer Queue Backup Kept",
      );
      const primary = JSON.parse(readBytes(queuePath));
      observation.primarySchemaVersion = primary.schemaVersion;
      observation.primaryUrls = queueRows(readBytes(queuePath)).map(
        (item) => item.url,
      );
      observation.backupSha256AfterSaves = sha256(readBytes(backupPath));
      observation.backupRecoveryCopies = fs
        .readdirSync(dataDir)
        .filter((name) =>
          name.startsWith("download-queue.backup.recovery-"),
        ).length;
      observation.primarySha256BeforeClose = sha256(readBytes(queuePath));
      const notice = observation.notices[0] ?? {};
      observation.notice = notice;
      observation.invariantPassed =
        observation.loadedUrls.length === 1 &&
        observation.loadedUrls[0] === itemA &&
        observation.backupSchemaVersionAtStart === 2 &&
        observation.firstAdd.ok === true &&
        observation.secondAdd.ok === true &&
        observation.primarySchemaVersion === 1 &&
        [itemA, itemB, itemC].every((url) =>
          observation.primaryUrls.includes(url),
        ) &&
        observation.backupSha256AfterSaves === observation.backupSha256Before &&
        observation.backupRecoveryCopies === 0 &&
        observation.notices.length === 1 &&
        notice.kind === "warning" &&
        notice.message.includes("kept that backup unchanged") &&
        notice.message.includes("current queue is saved") &&
        !notice.message.includes("will not be kept");
      observation.closeLogged = await closeMainWindow();
      observation.invariantPassed =
        observation.invariantPassed === true && observation.closeLogged;
    } else if (mode === "queue-newer-schema-backup-damaged-primary") {
      // The damaged primary falls back to the newer backup. The save still
      // writes a current primary, preserves the newer backup, and keeps the
      // original damaged bytes in a recovery copy.
      const damaged = Buffer.from(damagedQueue);
      const backupBefore = readBytes(backupPath);
      observation.backupSha256Before = sha256(backupBefore);
      observation.backupSchemaVersionAtStart =
        JSON.parse(backupBefore).schemaVersion;
      observation.loadedUrls = (await api("getQueue")).map((item) => item.url);
      observation.add = await attempt("addToQueue", [itemB]);
      assert.ok(await waitForPersistedUrl(itemB), "queue never saved B");
      observation.notices = await waitForNativeNotice(
        "Newer Queue Backup Kept",
      );
      const primary = JSON.parse(readBytes(queuePath));
      observation.primarySchemaVersion = primary.schemaVersion;
      observation.primaryUrls = queueRows(readBytes(queuePath)).map(
        (item) => item.url,
      );
      observation.recovery = recoveryCopies("download-queue");
      observation.recoveryPreservedDamage =
        observation.recovery.length === 1 &&
        readBytes(path.join(dataDir, observation.recovery[0])).equals(damaged);
      observation.backupSha256AfterSave = sha256(readBytes(backupPath));
      observation.primarySha256BeforeClose = sha256(readBytes(queuePath));
      const notice = observation.notices[0] ?? {};
      observation.notice = notice;
      observation.invariantPassed =
        observation.loadedUrls.includes(itemD) &&
        observation.backupSchemaVersionAtStart === 2 &&
        observation.add.ok === true &&
        observation.primarySchemaVersion === 1 &&
        observation.primaryUrls.includes(itemD) &&
        observation.primaryUrls.includes(itemB) &&
        observation.recoveryPreservedDamage === true &&
        observation.backupSha256AfterSave === observation.backupSha256Before &&
        observation.notices.length === 1 &&
        notice.kind === "warning" &&
        notice.message.includes("kept that backup unchanged") &&
        notice.message.includes("current queue is saved") &&
        !notice.message.includes("will not be kept");
      observation.closeLogged = await closeMainWindow();
      observation.invariantPassed =
        observation.invariantPassed === true && observation.closeLogged;
    } else if (mode === "queue-retry-duplicate") {
      // Q1 reopen: a cancelled row and a pending row for one URL both load,
      // and a retry of the cancelled row is refused with the queued message.
      const rows = (await api("getQueue")).filter(
        (item) => item.url === dupUrl,
      );
      const cancelled = rows.find((item) => item.status === "cancelled");
      observation.loaded = rows.map((item) => ({
        status: item.status,
        outputPath: item.request?.outputPath ?? null,
      }));
      observation.retry = cancelled
        ? await attempt("retryQueueItem", cancelled.id)
        : null;
      const refusal = observation.retry?.value?.error?.message ?? "";
      observation.afterRetry = (await api("getQueue")).filter(
        (item) => item.url === dupUrl,
      ).length;
      observation.invariantPassed =
        rows.length === 2 &&
        rows[0].status === "cancelled" &&
        rows[1].status === "pending" &&
        path.basename(rows[0].request?.outputPath ?? "") === "dup-first" &&
        path.basename(rows[1].request?.outputPath ?? "") === "dup-second" &&
        observation.retry?.value?.ok === false &&
        /already queued/i.test(refusal) &&
        observation.afterRetry === 2;
    } else if (mode === "queue-idle-close-backup") {
      const queueGate = path.join(dataDir, "e2e-hold-queue-load");
      const activityGate = path.join(dataDir, "e2e-hold-activity-load");
      await browser.waitUntil(
        () =>
          fs.existsSync(queueGate + ".waiting") &&
          fs.existsSync(activityGate + ".waiting"),
        { timeout: 8_000, timeoutMsg: "storage gates never engaged" },
      );
      // The main window and renderer must exist before either load completes.
      assert.ok(fs.existsSync(queueGate));
      observation.readyDuringRestore = true;
      fs.unlinkSync(queueGate);
      // Q2: the first save rotates the seeded generation A into the backup.
      // A clean close flushes the unchanged queue again; the backup must keep A.
      observation.add = await attempt("addToQueue", [itemB]);
      await waitForPersistedUrl(itemB);
      assert.ok(
        await waitForCondition(
          () =>
            fs.existsSync(backupPath) &&
            queueRows(readBytes(backupPath)).some((item) => item.url === itemA),
          "backup file never held the seeded generation",
        ),
        "backup file never held the seeded generation",
      );
      const backupBytes = readBytes(backupPath);
      observation.backupSha256Before = sha256(backupBytes);
      observation.backupUrlsBeforeClose = queueRows(backupBytes).map(
        (item) => item.url,
      );
      observation.primaryUrlsBeforeClose = queueRows(readBytes(queuePath)).map(
        (item) => item.url,
      );
      // The runner hashes the backup again after the app exits and compares it
      // with backupSha256Before.
      // The close exits ROSI on Windows/Linux, so the teardown must not try to
      // request a graceful shutdown from an app that is already gone.
      globalThis.rosiMainWindowClosed = true;
      await executeClosing(() => {
        void window.__TAURI__.window.getCurrentWindow().close();
      });
      observation.closeLogged = await waitForCondition(
        () => readLog().includes("Main window closed."),
        "main window never closed",
        20_000,
      );
      observation.idleCloseDuringLoad = fs.existsSync(activityGate);
      fs.rmSync(activityGate, { force: true });
      observation.invariantPassed =
        observation.idleCloseDuringLoad &&
        observation.add.ok === true &&
        observation.closeLogged &&
        observation.backupUrlsBeforeClose.length === 1 &&
        observation.backupUrlsBeforeClose[0] === itemA &&
        observation.primaryUrlsBeforeClose.includes(itemB);
    } else if (mode === "queue-cancelled-error") {
      // Q3: a cancelled row keeps its recovery error across the load and the
      // next save. The loader caps the error at 2,000 characters.
      const before = await api("getQueue");
      const shortBefore = before.find((item) => item.id === "cancelled-short");
      const longBefore = before.find((item) => item.id === "cancelled-long");
      observation.add = await attempt("addToQueue", [itemB]);
      await waitForPersistedUrl(itemB);
      const saved = queueRows(readBytes(queuePath));
      const shortSaved = saved.find((item) => item.id === "cancelled-short");
      const longSaved = saved.find((item) => item.id === "cancelled-long");
      observation.errorLengths = {
        loadedShort: shortBefore?.error?.length ?? null,
        loadedLong: longBefore?.error?.length ?? null,
        savedShort: shortSaved?.error?.length ?? null,
        savedLong: longSaved?.error?.length ?? null,
      };
      observation.invariantPassed =
        shortBefore?.status === "cancelled" &&
        shortBefore.error.includes("Staging retained for recovery at ") &&
        shortSaved?.error === shortBefore.error &&
        longBefore?.status === "cancelled" &&
        observation.errorLengths.loadedLong === 2000 &&
        observation.errorLengths.savedLong === 2000;
    } else if (mode === "settings-unreadable") {
      const before = await api("getSettings");
      observation.startupDefaults = {
        theme: before.theme,
        downloadFolder: before.downloadFolder,
        hookBrowser: before.hookBrowser,
      };
      const nextTheme = before.theme === "light" ? "dark" : "light";
      // `hookBrowser` is a privacy setting (PRIVACY_SETTING_KEYS in
      // settings-store.ts). Its false value is also the documented default, so
      // the refused save covers an edit back to a default, not only a changed
      // one.
      observation.save = await attempt("saveSettings", {
        theme: nextTheme,
        hookBrowser: false,
      });
      observation.saveMessage = observation.save.value?.error?.message ?? "";
      observation.loaded = await api("getSettings");
      // H6: network-facing request resolution and queue snapshots must fail
      // closed while the file cannot be read, not use default settings.
      observation.resolve = await attempt("resolveDownloadOptions", {
        url: itemA,
      });
      observation.add = await attempt("addToQueue", [itemB]);
      observation.queueUrls = (await api("getQueue")).map((item) => item.url);
      const resolveMessage = observation.resolve?.value?.error?.message ?? "";
      const addMessage = observation.add?.value?.error?.message ?? "";
      observation.settingsErrorMessages = [resolveMessage, addMessage];
      observation.directoryPreserved = isDirectory(settingsPath);
      // H6 follow-up: once the file is valid again, the same privacy edit must
      // disable cookies and keep the values the edit did not mention.
      const unrelated = {
        theme: "dark",
        notifications: false,
        downloadFolder: path.join(process.env.HOME, "Downloads", "rosi-e2e"),
      };
      fs.rmdirSync(settingsPath);
      fs.writeFileSync(
        settingsPath,
        JSON.stringify({ ...unrelated, hookBrowser: true }),
      );
      const restored = await api("getSettings");
      observation.restored = {
        hookBrowser: restored.hookBrowser,
        theme: restored.theme,
        notifications: restored.notifications,
        downloadFolder: restored.downloadFolder,
      };
      observation.retry = await attempt("saveSettings", {
        hookBrowser: false,
      });
      observation.retried = await api("getSettings");
      const savedFile = JSON.parse(readBytes(settingsPath));
      observation.retrySettings = {
        hookBrowser: observation.retried.hookBrowser,
        theme: observation.retried.theme,
        notifications: observation.retried.notifications,
        downloadFolder: observation.retried.downloadFolder,
      };
      observation.retryFileSettings = {
        hookBrowser: savedFile.hookBrowser,
        theme: savedFile.theme,
        notifications: savedFile.notifications,
        downloadFolder: savedFile.downloadFolder,
      };
      observation.settingsRecovery = recoveryCopies("settings");
      // H6 media flush: the GUI saves immediately before a native request. A
      // damaged file must be refused, not repaired into a valid defaults file
      // that load_for_network would accept for that request.
      const damagedSettings = Buffer.from('{"theme": "dark",');
      fs.writeFileSync(settingsPath, damagedSettings);
      observation.mediaSave = await attempt("saveSettings", {}, true);
      observation.mediaSaveMessage =
        observation.mediaSave.value?.error?.message ?? "";
      observation.damagedBytesPreserved =
        readBytes(settingsPath).equals(damagedSettings);
      observation.mediaRecovery = recoveryCopies("settings");
      observation.mediaResolve = await attempt("resolveDownloadOptions", {
        url: itemA,
      });
      const mediaResolveMessage =
        observation.mediaResolve?.value?.error?.message ?? "";
      // An ordinary save keeps its recovery path: the damaged bytes are copied
      // aside before the defaults-based patch replaces them.
      observation.recoveredSave = await attempt("saveSettings", {
        theme: "light",
      });
      observation.damagedRecovery = recoveryCopies("settings");
      const recoveredBytes =
        observation.damagedRecovery.length === 1
          ? readBytes(path.join(dataDir, observation.damagedRecovery[0]))
          : null;
      observation.recoveredTheme = (() => {
        try {
          return JSON.parse(readBytes(settingsPath).toString("utf8")).theme;
        } catch {
          return null;
        }
      })();
      observation.invariantPassed =
        observation.startupDefaults.theme === "system" &&
        observation.startupDefaults.downloadFolder === "" &&
        observation.startupDefaults.hookBrowser === false &&
        observation.save.ok === false &&
        /could not read your settings file/i.test(observation.saveMessage) &&
        observation.directoryPreserved &&
        observation.loaded.theme === before.theme &&
        observation.loaded.theme !== nextTheme &&
        observation.loaded.hookBrowser === false &&
        observation.resolve.ok === false &&
        /could not read your settings file/i.test(resolveMessage) &&
        observation.add.ok === false &&
        /could not read your settings file/i.test(addMessage) &&
        observation.queueUrls.length === 0 &&
        observation.restored.hookBrowser === true &&
        observation.restored.theme === unrelated.theme &&
        observation.restored.notifications === unrelated.notifications &&
        observation.restored.downloadFolder === unrelated.downloadFolder &&
        observation.retry.ok === true &&
        observation.retried.hookBrowser === false &&
        savedFile.hookBrowser === false &&
        observation.retried.theme === unrelated.theme &&
        savedFile.theme === unrelated.theme &&
        observation.retried.notifications === unrelated.notifications &&
        savedFile.notifications === unrelated.notifications &&
        observation.retried.downloadFolder === unrelated.downloadFolder &&
        savedFile.downloadFolder === unrelated.downloadFolder &&
        observation.settingsRecovery.length === 0 &&
        observation.mediaSave.ok === false &&
        /could not read your settings file/i.test(
          observation.mediaSaveMessage,
        ) &&
        observation.damagedBytesPreserved &&
        observation.mediaRecovery.length === 0 &&
        observation.mediaResolve.ok === false &&
        /could not read your settings file/i.test(mediaResolveMessage) &&
        observation.recoveredSave.ok === true &&
        observation.damagedRecovery.length === 1 &&
        recoveredBytes !== null &&
        recoveredBytes.equals(damagedSettings) &&
        observation.recoveredTheme === "light";
    } else {
      throw new Error(`Unknown persistence mode: ${mode}`);
    }

    observation.finishedAt = new Date().toISOString();
    fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(
      path.join(directory, "observation.json"),
      `${JSON.stringify(observation, null, 2)}\n`,
    );
    if (observation.invariantPassed !== true) {
      throw new Error(`Invariant failed for ${mode}`);
    }
  });
});
