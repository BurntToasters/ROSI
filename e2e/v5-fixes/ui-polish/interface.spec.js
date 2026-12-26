// The native WebView owns layout, focus, queue snapshots and Activity reads.
// See failure-modes.md for the regressions exercised here.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { browser } from "@wdio/globals";
import {
  api,
  clickById,
  recordActivity,
  reloadRenderer,
  restoreBridge,
  setControl,
  stubBridge,
  stubCalls,
  waitFor,
  waitForAppReady,
  waitForModal,
} from "../../helpers/ui.js";
import { REPO_ROOT } from "../../helpers/profile.js";

const media = process.env.ROSI_E2E_MEDIA_URL;
const directory = path.join(
  REPO_ROOT,
  "e2e",
  "artifacts",
  "v5-fixes-ui-polish",
  `${Date.now()}-interface-${process.pid}`,
);
const report = {};
const key = (value, options = {}) =>
  browser.execute(
    (key, options) => {
      document.activeElement.dispatchEvent(
        new KeyboardEvent("keydown", {
          key,
          bubbles: true,
          cancelable: true,
          ...options,
        }),
      );
    },
    value,
    options,
  );
const emit = (name, payload) =>
  browser
    .executeAsync(
      (name, payload, done) => {
        window.__TAURI__.event.emit(name, payload).then(
          () => done(true),
          () => done(false),
        );
      },
      name,
      payload,
    )
    .then((sent) => assert.equal(sent, true));
const waitForCount = (count) =>
  waitFor(
    (n) =>
      document.querySelectorAll("#queueList .queue-item").length === n &&
      document.getElementById("queueSection").getAttribute("aria-busy") ===
        "false",
    `expected ${count} settled queue rows`,
    15_000,
    count,
  );

describe("History recovery, queue access and progress feedback", () => {
  let settings;
  let size;
  before(async () => {
    await waitForAppReady();
    fs.mkdirSync(directory, { recursive: true });
    settings = await api("getSettings");
    size = await browser.getWindowSize();
    assert.ok(
      (
        await api("saveSettings", {
          ...settings,
          firstLaunch: false,
          denoReminderDismissed: true,
          downloadMode: "compatible",
          advancedOptions: false,
          audioOnly: false,
          askDownloadLocation: false,
          downloadFolder: process.env.ROSI_E2E_DOWNLOADS,
        })
      ).ok,
    );
    await api("clearQueue");
    await reloadRenderer();
  });
  after(async () => {
    fs.writeFileSync(
      path.join(directory, "report.json"),
      JSON.stringify(report, null, 2),
    );
    await restoreBridge();
    await browser.execute(() =>
      localStorage.removeItem("rosi-download-history"),
    );
    await api("clearQueue");
    if (size) await browser.setWindowSize(size.width, size.height);
    if (settings) await api("saveSettings", settings);
    await reloadRenderer();
  });

  it("keeps controls bound on repeated reloads with damaged legacy history", async () => {
    await api("clearDownloadActivity");
    await browser.execute(() =>
      localStorage.setItem(
        "rosi-download-history",
        JSON.stringify([
          null,
          {},
          {
            filename: "legacy.webm",
            status: "success",
            path: null,
            timestamp: Date.now(),
          },
          { filename: {}, status: "failed", timestamp: 1 },
        ]),
      ),
    );
    for (let pass = 0; pass < 2; pass++) {
      await reloadRenderer();
      await waitFor(
        () =>
          document.querySelector(".history-filename")?.textContent ===
          "legacy.webm",
        "valid legacy row missing",
      );
      assert.equal(
        await browser.execute(
          () => document.querySelectorAll(".history-item").length,
        ),
        1,
      );
      await clickById("settingsBtn");
      await waitFor(
        () => document.getElementById("sidebar").classList.contains("open"),
        "Settings did not open",
      );
      await key("Escape");
      await waitFor(
        () => !document.getElementById("sidebar").classList.contains("open"),
        "Escape did not close Settings",
      );
      await stubBridge("submitDownload", {
        ok: true,
        data: { status: "cancelled", reason: "folder" },
      });
      await setControl("url", `${media}/tone.mp4`, { input: true });
      await clickById("downloadBtn");
      assert.equal((await stubCalls("submitDownload")).length, 1);
      await restoreBridge();
    }
    await recordActivity([
      {
        id: "native-history",
        owner: "manual",
        outcome: "failed",
        url: `${media}/tone.mp4`,
        request: { outputPath: process.env.ROSI_E2E_DOWNLOADS },
        filename: "native.mp4",
        statusMessage: "Failed",
        startedAt: Date.now() - 1000,
        completedAt: Date.now(),
      },
    ]);
    await reloadRenderer();
    await waitFor(
      () =>
        document.querySelector(".history-item")?.dataset.activityId ===
        "native-history",
      "native history did not take precedence",
    );
    assert.equal(
      await browser.execute(
        () => document.querySelectorAll(".history-item").length,
      ),
      1,
    );
    report.history = { reloads: 3, nativePrecedence: true };
    await api("clearDownloadActivity");
    await browser.execute(() =>
      localStorage.removeItem("rosi-download-history"),
    );
  });

  it("keeps the last queue action reachable and moves keyed rows without disclosing queries", async () => {
    await browser.setWindowSize(900, 560);
    await clickById("dockTabQueue");
    const urls = Array.from(
      { length: 500 },
      (_, n) => `${media}/watch?private=secret-${n}`,
    );
    await setControl("queueUrlInput", urls.slice(0, 2).join("\n"), {
      input: true,
    });
    await clickById("addToQueueBtn");
    await waitForCount(2);
    await waitFor(
      () => !!document.getElementById("queueStatusMessage").textContent,
      "no add feedback",
    );
    const names = () =>
      browser.execute(() =>
        [...document.querySelectorAll("#queueList .queue-item")]
          .slice(0, 2)
          .map((row) => ({
            id: row.dataset.queueId,
            title: row.querySelector(".queue-item-title").textContent,
            description: row.querySelector(".queue-item-title").title,
            action: row
              .querySelector(".queue-item-remove")
              .getAttribute("aria-label"),
          })),
      );
    const [left, right] = await names();
    assert.notEqual(left.title, right.title);
    assert.notEqual(left.action, right.action);
    assert.ok(!JSON.stringify([left, right]).includes("secret-"));
    assert.equal((await api("addToQueue", urls.slice(2))).data.added, 498);
    await waitForCount(500);
    const snapshot = await api("getQueueSnapshot");
    const full = await api("getQueue");
    assert.deepEqual(
      snapshot.items.map((item) => item.id),
      full.map((item) => item.id),
    );
    assert.ok(snapshot.items.every((item) => !("request" in item)));
    assert.ok(full.every((item) => item.request?.url === item.url));
    report.bytes = {
      display: Buffer.byteLength(JSON.stringify(snapshot.items)),
      full: Buffer.byteLength(JSON.stringify(full)),
    };
    assert.ok(report.bytes.display < report.bytes.full);
    await clickById("profileCustomBtn");
    await setControl("queueUrlInput", urls.slice(0, 3).join("\n"), {
      input: true,
    });
    report.geometry = [];
    for (const scale of ["100%", "125%"]) {
      const observed = await browser.execute((scale) => {
        document.documentElement.style.fontSize = scale;
        const input = document.getElementById("queueUrlInput");
        const list = document.getElementById("queueList");
        const row = list.lastElementChild;
        const button = row.querySelector(".queue-item-remove");
        input.focus();
        const focusedHeight = list.clientHeight;
        input.blur();
        button.focus();
        row.scrollIntoView({ block: "end" });
        const box = button.getBoundingClientRect();
        const hit = document.elementFromPoint(
          box.left + box.width / 2,
          box.top + box.height / 2,
        );
        return {
          scale,
          width: innerWidth,
          height: innerHeight,
          focusedHeight,
          list: list.clientHeight,
          row: row.offsetHeight,
          hit: button.contains(hit),
        };
      }, scale);
      report.geometry.push(observed);
      await browser.saveScreenshot(
        path.join(directory, `queue-${scale.slice(0, -1)}.png`),
      );
      assert.ok(
        observed.focusedHeight >= observed.row &&
          observed.list >= observed.row &&
          observed.hit,
        JSON.stringify(observed),
      );
    }
    await browser.execute(() => {
      document.documentElement.style.fontSize = "";
      window.__queueBefore = [
        ...document.querySelectorAll("#queueList .queue-item"),
      ];
      window.__queueBefore[1].querySelector(".queue-item-remove").focus();
    });
    await key("ArrowUp", { altKey: true });
    await waitFor(
      (id) =>
        document.getElementById("queueList").firstElementChild?.dataset
          .queueId === id &&
        document.getElementById("queueSection").getAttribute("aria-busy") ===
          "false",
      "keyboard reorder failed",
      10_000,
      right.id,
    );
    const [moved, next] = await names();
    assert.equal(moved.title, right.title);
    assert.equal(next.title, left.title);
    assert.notEqual(moved.action, right.action);
    report.queue = await browser.execute(() => {
      const list = document.getElementById("queueList");
      const unchanged = window.__queueBefore.filter(
        (row) => row.parentElement === list,
      ).length;
      delete window.__queueBefore;
      return {
        unchanged,
        firstDisabled: list.firstElementChild.querySelector(
          ".queue-item-move-up",
        ).disabled,
        lastDisabled: list.lastElementChild.querySelector(
          ".queue-item-move-down",
        ).disabled,
      };
    });
    assert.deepEqual(report.queue, {
      unchanged: 500,
      firstDisabled: true,
      lastDisabled: true,
    });
    await browser.execute(() =>
      document.querySelector("#queueList .queue-item-remove").click(),
    );
    await waitForCount(499);
    const survivors = (await api("getQueue")).map((row) => row.id);
    assert.ok(survivors.includes(left.id) && !survivors.includes(right.id));
    await api("clearQueue");
    await clickById("profileCompatibleBtn");
  });

  it("tabs from OK into a long prompt and restores the opener", async () => {
    await browser.setWindowSize(900, 560);
    const open = (message) =>
      browser.execute((message) => {
        document.getElementById("url").focus();
        window.__ROSI_E2E__.modules.overlays.showModal({
          title: "Format error",
          message,
          buttons: [{ label: "OK" }],
        });
      }, message);
    await open("Format check failed.\n".repeat(120) + "Final reason");
    await waitFor(
      () => document.activeElement?.textContent === "OK",
      "initial focus missed OK",
    );
    await key("Tab");
    const atMessage = () =>
      browser.execute(() => document.activeElement.id === "modal-message");
    assert.ok(await atMessage());
    await key("Tab", { shiftKey: true });
    assert.equal(
      await browser.execute(() => document.activeElement.textContent),
      "OK",
    );
    await key("Tab");
    await browser.execute(() => {
      for (let n = 0; n < 32; n++)
        document.activeElement.dispatchEvent(
          new KeyboardEvent("keydown", {
            key: "PageDown",
            bubbles: true,
            cancelable: true,
          }),
        );
    });
    report.dialog = await browser.execute(() => {
      const el = document.getElementById("modal-message");
      return {
        top: el.scrollTop,
        height: el.clientHeight,
        end: el.scrollHeight,
      };
    });
    assert.ok(
      report.dialog.top > 0 &&
        report.dialog.top + report.dialog.height >= report.dialog.end - 1,
    );
    await key("Escape");
    await waitForModal(false);
    await waitFor(
      () => document.activeElement.id === "url",
      "opener did not regain focus",
    );
    await open("Short.");
    assert.equal(
      await browser.execute(
        () => document.getElementById("modal-message").tabIndex,
      ),
      -1,
    );
    await key("Escape");
    await waitForModal(false);
    await browser.setWindowSize(size.width, size.height);
  });

  it("fills unknown progress after zero and a percentage, then announces failure", async () => {
    await reloadRenderer();
    await stubBridge("submitDownload", {
      ok: true,
      data: {
        status: "started",
        sessionId: 1,
        expectMerge: true,
        expectConvert: true,
      },
    });
    await setControl("url", `${media}/tone.mp4`, { input: true });
    await clickById("downloadBtn");
    const [[{ requestId }]] = await stubCalls("submitDownload");
    report.progress = [];
    for (const percent of [null, 37, null]) {
      await emit("job-progress", {
        requestId,
        sessionId: 1,
        phase: "download",
        status: percent === null ? "Checking" : "Downloading",
        overallPercent: percent,
        indeterminate: percent === null,
      });
      await waitFor(
        (value) => {
          const bar = document.getElementById("progress-bar");
          const wrapper = document.getElementById("progress-bar-wrapper");
          return (
            wrapper.getAttribute("aria-valuenow") ===
              (value === null ? null : String(value)) &&
            Math.abs(
              (100 * bar.offsetWidth) / wrapper.clientWidth - (value ?? 100),
            ) < 1
          );
        },
        "progress geometry did not settle",
        5000,
        percent,
      );
      report.progress.push(
        await browser.execute(
          () => document.getElementById("progress-bar").offsetWidth,
        ),
      );
    }
    await emit("download-complete", {
      requestId,
      sessionId: 1,
      outcome: "failed",
    });
    await waitFor(
      () =>
        document
          .getElementById("progress-bar-wrapper")
          .getAttribute("aria-valuetext") === "Download failed",
      "failure kept the old progress label",
    );
    await restoreBridge();
  });
});
