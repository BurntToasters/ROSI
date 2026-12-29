import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import assert from "node:assert/strict";
import { browser } from "@wdio/globals";
import {
  api,
  clickModalButton,
  reloadRenderer,
  waitFor,
  waitForAppReady,
  waitForBackendSetting,
  waitForModal,
} from "./helpers/ui.js";
import { readListFile } from "./helpers/persisted.js";
import {
  captureUpdaterStatuses,
  clickManualCheck,
  setUpdateChannel,
  startUpdaterFixture,
} from "./helpers/updater-engine-fixture.js";

const DATA_DIR = process.env.ROSI_E2E_DATA_DIR;
const RESULT_PATH = process.env.ROSI_STATE_REPAIR_RESULTS;
const MEDIA_URL = process.env.ROSI_E2E_MEDIA_URL;
const observations = [];
// The first download's result button clears itself after 8 s. Nothing in the
// page shows a timer that was cancelled, so the scenario waits out the window.
const STALE_RESULT_TIMER_WINDOW_MS = 8_500;

function record(name, details) {
  observations.push({ name, status: "passed", ...details });
  if (RESULT_PATH) {
    fs.writeFileSync(RESULT_PATH, `${JSON.stringify(observations, null, 2)}\n`);
  }
}

// The app log persists across launches in the shared data directory, and the
// WebdriverIO Tauri launcher can restart the app mid-run. Read only what this
// scenario appended, so an earlier instance's close line cannot satisfy a wait
// or fail a negative assertion.
function readLogSince(filePath, offset) {
  let contents;
  try {
    contents = fs.readFileSync(filePath);
  } catch (error) {
    if (error.code === "ENOENT") return "";
    throw error;
  }
  // Rotation or truncation can leave a shorter file; then start over from 0.
  const start = contents.length < offset ? 0 : offset;
  return contents.subarray(start).toString("utf8");
}

async function waitForStoredSetting(key, value, timeoutMsg) {
  const settingsFile = path.join(DATA_DIR, "settings.json");
  await browser.waitUntil(
    () => {
      try {
        return JSON.parse(fs.readFileSync(settingsFile, "utf8"))[key] === value;
      } catch {
        return false;
      }
    },
    { timeout: 10_000, interval: 100, timeoutMsg },
  );
}

async function clickDownload(url) {
  await browser.execute((target) => {
    const input = document.getElementById("url");
    const button = document.getElementById("downloadBtn");
    input.value = target;
    input.dispatchEvent(new Event("input", { bubbles: true }));
    if (button._originalClick) button.onclick = button._originalClick;
    button.click();
  }, url);
}

// A cancelled update download reports itself as an info toast, not a modal.
async function waitForCancelToast() {
  await browser.waitUntil(
    () =>
      browser.execute(() =>
        [...document.querySelectorAll(".toast.toast-info .toast-message")].some(
          (element) =>
            element.textContent.includes("The update download was cancelled."),
        ),
      ),
    {
      timeout: 20_000,
      interval: 100,
      timeoutMsg: "the cancelled update download showed no info toast",
    },
  );
}

async function dismissModal(titleText, buttonText) {
  await waitForModal(titleText, { match: "includes" });
  await clickModalButton(buttonText);
}

// The settings store is idle when no edit is waiting for Rust's answer.
async function waitForSettingsSaved(message) {
  await waitFor(
    () => window.__ROSI_E2E__.modules.settings.settingsSaveState() !== "saving",
    message,
  );
}

// A channel change rechecks in the background, before the feed is configured.
// A check made now goes through the same engine queue, so it ends after that
// recheck has been handled.
async function settleChannelRecheck() {
  const result = await engineInvoke("check_for_updates");
  assert.ok(result.ok, JSON.stringify(result));
}

async function engineInvoke(command, args) {
  return browser.executeAsync(
    (name, payload, done) => {
      window.__TAURI__.core.invoke(name, payload).then(
        (data) => done({ ok: true, data: data ?? null }),
        (error) => done({ error: String(error) }),
      );
    },
    command,
    args,
  );
}

async function engineProbe() {
  const result = await engineInvoke("e2e_updater_probe");
  assert.ok(result.ok, JSON.stringify(result));
  return result.data;
}

describe("state and updater repair E2E", () => {
  before(waitForAppReady);

  it("refuses to start a second E2E instance without an isolated profile", () => {
    const home = fs.mkdtempSync(path.join(DATA_DIR, "invalid-profile-"));
    const data = path.join(home, "data");
    const nativeProfile = path.join(
      process.platform === "darwin"
        ? path.join(home, "Library", "Application Support")
        : data,
      "run.rosie.rosi",
    );
    fs.mkdirSync(nativeProfile, { recursive: true });
    const sentinel = path.join(nativeProfile, "settings.json");
    fs.writeFileSync(sentinel, "isolated sentinel");
    try {
      const env = {
        ...process.env,
        HOME: home,
        USERPROFILE: home,
        APPDATA: data,
        XDG_DATA_HOME: data,
      };
      for (const dir of [undefined, "", "relative-profile"]) {
        if (dir === undefined) delete env.ROSI_E2E_DATA_DIR;
        else env.ROSI_E2E_DATA_DIR = dir;
        const result = spawnSync(process.env.ROSI_E2E_BINARY, [], {
          cwd: home,
          env,
          encoding: "utf8",
          timeout: 15000,
          windowsHide: true,
        });
        assert.equal(result.status, 2, result.error?.message ?? result.stderr);
        assert.equal(fs.readFileSync(sentinel, "utf8"), "isolated sentinel");
        assert.deepEqual(fs.readdirSync(nativeProfile), ["settings.json"]);
        assert.equal(fs.existsSync(path.join(home, "relative-profile")), false);
      }
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it("keeps a newer settings revision after an older response returns", async () => {
    const initial = await api("getSettings");
    const desiredTheme = initial.theme === "dark" ? "light" : "dark";

    await browser.execute(() => {
      window.auditOriginalSave = window.__ROSI_E2E__.api.updateSettings;
      window.auditSaveCalls = [];
      window.auditSaveHeld = false;
      let heldFirstResponse = false;
      window.__ROSI_E2E__.api.updateSettings = async (
        clientId,
        seq,
        change,
      ) => {
        const response = await window.auditOriginalSave(clientId, seq, change);
        window.auditSaveCalls.push(JSON.parse(JSON.stringify(change.patch)));
        if (!heldFirstResponse) {
          heldFirstResponse = true;
          window.auditSaveHeld = true;
          await new Promise((resolve) => {
            window.auditReleaseSave = resolve;
          });
        }
        return response;
      };
      const notifications = document.getElementById("notificationsToggle");
      notifications.checked = !notifications.checked;
      notifications.dispatchEvent(new Event("change", { bubbles: true }));
    });

    try {
      await browser.waitUntil(
        () => browser.execute(() => Boolean(window.auditSaveHeld)),
        { timeout: 10_000, timeoutMsg: "first settings response was not held" },
      );
      await browser.execute((theme) => {
        const control = document.getElementById("themeSelect");
        control.value = theme;
        control.dispatchEvent(new Event("change", { bubbles: true }));
        window.auditReleaseSave();
      }, desiredTheme);
      await browser.waitUntil(
        () => browser.execute(() => window.auditSaveCalls.length >= 2),
        {
          timeout: 10_000,
          timeoutMsg: "newer settings revision was not saved",
        },
      );
      await browser.waitUntil(
        async () => (await api("getSettings")).theme === desiredTheme,
        {
          timeout: 10_000,
          interval: 100,
          timeoutMsg: "latest theme did not persist",
        },
      );
      const saved = await api("getSettings");
      const state = await browser.execute(() => ({
        visibleTheme: document.getElementById("themeSelect").value,
        saveThemes: window.auditSaveCalls.map((snapshot) => snapshot.theme),
      }));
      assert.equal(state.visibleTheme, desiredTheme);
      assert.equal(saved.theme, desiredTheme);
      record("settings-response-revision", {
        initialTheme: initial.theme,
        desiredTheme,
        visibleTheme: state.visibleTheme,
        persistedTheme: saved.theme,
        submittedThemes: state.saveThemes,
      });
    } finally {
      await browser.execute((settings) => {
        if (window.auditReleaseSave) window.auditReleaseSave();
        if (window.auditOriginalSave)
          window.__ROSI_E2E__.api.updateSettings = window.auditOriginalSave;
        const theme = document.getElementById("themeSelect");
        theme.value = settings.theme;
        theme.dispatchEvent(new Event("change", { bubbles: true }));
        const notifications = document.getElementById("notificationsToggle");
        notifications.checked = settings.notifications;
        notifications.dispatchEvent(new Event("change", { bubbles: true }));
      }, initial);
      await waitForBackendSetting(
        "theme",
        initial.theme,
        "restored theme did not persist",
      );
      await waitForBackendSetting(
        "notifications",
        initial.notifications,
        "restored notifications did not persist",
      );
      await waitForSettingsSaved("restored settings were still saving");
    }
  });

  it("preserves a newer refused-field edit across save and settings reads", async () => {
    assert.ok(DATA_DIR, "ROSI_E2E_DATA_DIR is not set");
    const original = await api("getSettings");
    const settingsFile = path.join(DATA_DIR, "settings.json");
    const invalidPath = path.join(DATA_DIR, "missing-ffmpeg", "ffmpeg");
    const editedDuringSave = path.join(
      DATA_DIR,
      "newer-missing-ffmpeg",
      "ffmpeg",
    );
    const desiredTheme = original.theme === "dark" ? "light" : "dark";

    await browser.execute(
      (invalidFfmpegPath, theme) => {
        window.auditOriginalSettingsSave =
          window.__ROSI_E2E__.api.updateSettings;
        window.auditInvalidSettingsSaveHeld = false;
        window.auditSettingsSaveSnapshot = null;
        window.auditSettingsSaveResponse = null;
        window.__ROSI_E2E__.api.updateSettings = async (
          clientId,
          seq,
          change,
        ) => {
          const snapshot = JSON.parse(JSON.stringify(change.patch ?? {}));
          const response = await window.auditOriginalSettingsSave(
            clientId,
            seq,
            change,
          );
          if (snapshot.ffmpegPath === invalidFfmpegPath) {
            window.auditSettingsSaveSnapshot = snapshot;
            window.auditSettingsSaveResponse = response;
            window.auditInvalidSettingsSaveHeld = true;
            await new Promise((resolve) => {
              window.auditReleaseInvalidSettingsSave = resolve;
            });
          }
          return response;
        };

        const ffmpegInput = document.getElementById("ffmpegPathInput");
        ffmpegInput.value = invalidFfmpegPath;
        ffmpegInput.dispatchEvent(new Event("input", { bubbles: true }));
        ffmpegInput.dispatchEvent(new Event("change", { bubbles: true }));
        const themeSelect = document.getElementById("themeSelect");
        themeSelect.value = theme;
        themeSelect.dispatchEvent(new Event("change", { bubbles: true }));
      },
      invalidPath,
      desiredTheme,
    );

    try {
      await browser.waitUntil(
        () => browser.execute(() => window.auditInvalidSettingsSaveHeld),
        {
          timeout: 10_000,
          timeoutMsg: "invalid FFmpeg save response was not held",
        },
      );
      await browser.execute((nextPath) => {
        const ffmpegInput = document.getElementById("ffmpegPathInput");
        ffmpegInput.value = nextPath;
        ffmpegInput.dispatchEvent(new Event("input", { bubbles: true }));
      }, editedDuringSave);
      // The refusal arrives in the reply itself, so the newer committed edit is
      // made while that reply is held.
      await browser.execute(() => {
        const ffmpegInput = document.getElementById("ffmpegPathInput");
        ffmpegInput.value = "ffmpeg";
        ffmpegInput.dispatchEvent(new Event("input", { bubbles: true }));
        ffmpegInput.dispatchEvent(new Event("change", { bubbles: true }));
        window.auditReleaseInvalidSettingsSave();
      });

      await browser.waitUntil(
        () => {
          try {
            const stored = JSON.parse(fs.readFileSync(settingsFile, "utf8"));
            return (
              stored.ffmpegPath === "ffmpeg" && stored.theme === desiredTheme
            );
          } catch {
            return false;
          }
        },
        {
          timeout: 10_000,
          interval: 100,
          timeoutMsg: "newer settings were not persisted after rejection",
        },
      );

      const result = await browser.execute(() => ({
        response: window.auditSettingsSaveResponse,
        submittedPath: window.auditSettingsSaveSnapshot?.ffmpegPath,
        visiblePath: document.getElementById("ffmpegPathInput").value,
        visibleTheme: document.getElementById("themeSelect").value,
      }));
      const stored = JSON.parse(fs.readFileSync(settingsFile, "utf8"));
      result.storedPath = stored.ffmpegPath;
      result.storedTheme = stored.theme;
      assert.equal(result.response.ok, true);
      const rejectedFields = result.response.data.rejected.map(
        (item) => item.key,
      );
      assert.deepEqual(rejectedFields, ["ffmpegPath"]);
      assert.equal(result.submittedPath, invalidPath);
      assert.equal(result.visiblePath, "ffmpeg");
      assert.equal(result.storedPath, "ffmpeg");
      assert.equal(result.visibleTheme, desiredTheme);
      assert.equal(result.storedTheme, desiredTheme);
      record("settings-rejection-preserves-newer-field", {
        rejectedPath: result.submittedPath,
        editedDuringSave,
        visiblePath: result.visiblePath,
        storedPath: result.storedPath,
        visibleTheme: result.visibleTheme,
        storedTheme: result.storedTheme,
        rejectedFields,
      });
    } finally {
      await browser.execute(() => {
        window.auditReleaseInvalidSettingsSave?.();
        if (window.auditOriginalSettingsSave) {
          window.__ROSI_E2E__.api.updateSettings =
            window.auditOriginalSettingsSave;
        }
      });
      const restored = await api("saveSettings", original);
      assert.equal(restored.ok, true, restored.error?.message);
      await reloadRenderer();
    }
  });

  it("waits for settings changed during an immediate close flush", async () => {
    assert.ok(DATA_DIR, "ROSI_E2E_DATA_DIR is not set");
    const original = await api("getSettings");
    const desiredTheme = original.theme === "dark" ? "light" : "dark";
    const settingsFile = path.join(DATA_DIR, "settings.json");

    await browser.executeAsync((done) => {
      window.auditOriginalSaveSettings = window.__ROSI_E2E__.api.updateSettings;
      window.auditOriginalNotifySettingsFlushed =
        window.__ROSI_E2E__.api.notifySettingsFlushed;
      window.auditLifecycleSaveCalls = [];
      window.auditLifecycleAckGenerations = [];
      window.auditSaveAStarted = false;
      window.auditSaveBStarted = false;
      window.auditCloseRequested = false;
      window.__ROSI_E2E__.api.updateSettings = async (
        clientId,
        seq,
        change,
      ) => {
        window.auditLifecycleSaveCalls.push(
          JSON.parse(JSON.stringify(change.patch ?? {})),
        );
        if (window.auditLifecycleSaveCalls.length === 1) {
          const result = await window.auditOriginalSaveSettings(
            clientId,
            seq,
            change,
          );
          window.auditSaveAStarted = true;
          await new Promise((resolve) => {
            window.auditReleaseSaveA = resolve;
          });
          return result;
        }
        if (window.auditLifecycleSaveCalls.length === 2) {
          window.auditSaveBStarted = true;
          await new Promise((resolve) => {
            window.auditReleaseSaveB = resolve;
          });
        }
        return window.auditOriginalSaveSettings(clientId, seq, change);
      };
      window.__ROSI_E2E__.api.notifySettingsFlushed = async (generation) => {
        window.auditCloseInert = document.body.inert;
        window.auditLifecycleAckGenerations.push(generation);
        return window.__TAURI__.core.invoke("e2e_cancel_close_request", {
          generation,
        });
      };
      window.__TAURI__.event
        .listen("prepare-for-close", () => {
          window.auditCloseRequested = true;
        })
        .then(() => done(true));
    });
    // Save A is an edit still in flight when the window is asked to close.
    await browser.execute(() => {
      const toggle = document.getElementById("notificationsToggle");
      toggle.checked = !toggle.checked;
      toggle.dispatchEvent(new Event("change", { bubbles: true }));
      // Keep the real settings field focused across the native close request.
      const proxy = document.getElementById("upstreamProxyInput");
      document.body.append(proxy);
      proxy.focus();
      proxy.value = "http://127.0.0.1:18089";
      proxy.dispatchEvent(new Event("input", { bubbles: true }));
      void window.__TAURI__.window.getCurrentWindow().close();
    });

    try {
      await browser.waitUntil(
        () =>
          browser.execute(
            () => window.auditSaveAStarted && window.auditCloseRequested,
          ),
        { timeout: 10_000, timeoutMsg: "immediate close save A did not start" },
      );
      await browser.execute((theme) => {
        const control = document.getElementById("themeSelect");
        control.value = theme;
        control.dispatchEvent(new Event("change", { bubbles: true }));
      }, desiredTheme);
      assert.equal(
        await browser.execute(() =>
          window.__ROSI_E2E__.modules.settings.settingsSaveState(),
        ),
        "saving",
        "save B did not reach the queue behind the held save A",
      );
      assert.equal(
        await browser.execute(() => window.auditLifecycleSaveCalls.length),
        1,
        "save B should remain queued behind the held save A",
      );
      assert.equal(
        await browser.execute(() => window.auditLifecycleAckGenerations.length),
        0,
        "close acknowledged while save A was still pending",
      );

      await browser.execute(() => window.auditReleaseSaveA?.());
      await browser.waitUntil(
        () => browser.execute(() => window.auditSaveBStarted),
        { timeout: 10_000, timeoutMsg: "latest revision save B did not start" },
      );
      assert.equal(
        JSON.parse(fs.readFileSync(settingsFile, "utf8")).theme,
        original.theme,
        "save B should still be blocked before writing its snapshot",
      );
      assert.equal(
        await browser.execute(() => window.auditLifecycleAckGenerations.length),
        0,
        "close acknowledgement ran before latest settings were durable",
      );

      await browser.execute(() => window.auditReleaseSaveB?.());
      await browser.waitUntil(
        () =>
          browser.execute(
            () => window.auditLifecycleAckGenerations.length === 1,
          ),
        {
          timeout: 10_000,
          timeoutMsg:
            "close did not acknowledge after latest settings were saved",
        },
      );
      const persisted = JSON.parse(fs.readFileSync(settingsFile, "utf8"));
      assert.equal(persisted.theme, desiredTheme);
      assert.equal(persisted.upstreamProxy, "http://127.0.0.1:18089");
      assert.equal(await browser.execute(() => window.auditCloseInert), true);
      await browser.waitUntil(() =>
        browser.execute(() => !document.body.inert),
      );
      record("settings-lifecycle-latest-revision", {
        persistedProxy: persisted.upstreamProxy,
        inertAtAcknowledgement: true,
        initialTheme: original.theme,
        desiredTheme,
        saveRevisions: await browser.execute(() =>
          window.auditLifecycleSaveCalls.map((snapshot) => snapshot.theme),
        ),
        acknowledgementCount: 1,
        persistedTheme: persisted.theme,
      });
    } finally {
      await browser.execute(() => {
        window.auditReleaseSaveA?.();
        window.auditReleaseSaveB?.();
        window.__ROSI_E2E__.api.updateSettings =
          window.auditOriginalSaveSettings;
        window.__ROSI_E2E__.api.notifySettingsFlushed =
          window.auditOriginalNotifySettingsFlushed;
      });
      const restored = await api("saveSettings", original);
      assert.equal(restored.ok, true, restored.error?.message);
      await reloadRenderer();
    }
  });

  it("closes over text that was never a setting", async () => {
    const original = await api("getSettings");
    const seeded = await api("saveSettings", {
      ...original,
      writeSubtitles: true,
      subtitleLangs: "en",
      upstreamProxy: "",
    });
    assert.equal(seeded.ok, true, JSON.stringify(seeded));
    const settingsFile = path.join(DATA_DIR, "settings.json");
    const closed = [];
    try {
      for (const [id, key, text, stored] of [
        ["subtitleLangsInput", "subtitleLangs", "en, es", "en"],
        ["subtitleLangsInput", "subtitleLangs", "", "en"],
        ["upstreamProxyInput", "upstreamProxy", "ftp://127.0.0.1:1", ""],
      ]) {
        await reloadRenderer();
        await browser.execute(
          (field, value) => {
            const bridge = window.__ROSI_E2E__.api;
            window.auditNotify = bridge.notifySettingsFlushed;
            window.auditFlushed = 0;
            // Answer the close without letting the window go.
            bridge.notifySettingsFlushed = async (generation) => {
              await window.__TAURI__.core.invoke("e2e_cancel_close_request", {
                generation,
              });
              window.auditFlushed += 1;
            };
            const input = document.getElementById(field);
            // Keep the real field focused while the native close arrives.
            document.body.append(input);
            input.focus();
            input.value = value;
            input.dispatchEvent(new Event("input", { bubbles: true }));
            void window.__TAURI__.window.getCurrentWindow().close();
          },
          id,
          text,
        );
        await browser.waitUntil(
          () => browser.execute(() => window.auditFlushed === 1),
          {
            timeout: 1_400,
            interval: 50,
            timeoutMsg: `${id} "${text}" kept the window open`,
          },
        );
        const page = await browser.execute(() => {
          window.__ROSI_E2E__.api.notifySettingsFlushed = window.auditNotify;
          return document.body.innerText;
        });
        assert.doesNotMatch(page, /could not be saved before closing/);
        assert.equal(
          JSON.parse(fs.readFileSync(settingsFile, "utf8"))[key],
          stored,
        );
        closed.push({ id, text, stored });
      }
      record("settings-close-over-invalid-text", { closed });
    } finally {
      const restored = await api("saveSettings", original);
      assert.equal(restored.ok, true, restored.error?.message);
      await reloadRenderer();
    }
  });

  it("keeps wizard and Deno settings attached across successive saves", async () => {
    assert.ok(DATA_DIR, "ROSI_E2E_DATA_DIR is not set");
    const original = await api("getSettings");
    const seeded = await api("saveSettings", {
      ...original,
      firstLaunch: true,
      denoReminderDismissed: false,
    });
    assert.equal(seeded.ok, true, JSON.stringify(seeded));
    await reloadRenderer();

    try {
      await browser.waitUntil(
        () =>
          browser.execute(() =>
            document
              .getElementById("setup-wizard")
              ?.classList.contains("active"),
          ),
        { timeout: 10_000, timeoutMsg: "setup wizard did not open" },
      );
      await browser.execute(() => {
        window.__ROSI_E2E__.api.checkDenoInstalled = async () => false;
        document.getElementById("wizard-skip").click();
      });
      await browser.waitUntil(
        () =>
          browser.execute(() => {
            const modal = document.getElementById("app-modal");
            return (
              modal?.classList.contains("active") &&
              document.getElementById("modal-title")?.textContent ===
                "Deno Required for Full YouTube Functionality"
            );
          }),
        {
          timeout: 10_000,
          timeoutMsg: "Deno reminder did not follow wizard save",
        },
      );

      const nextNotifications = !original.notifications;
      await browser.execute((checked) => {
        const toggle = document.getElementById("notificationsToggle");
        toggle.checked = checked;
        toggle.dispatchEvent(new Event("change", { bubbles: true }));
      }, nextNotifications);
      await waitForStoredSetting(
        "notifications",
        nextNotifications,
        "intervening settings mutation was not saved",
      );

      await browser.execute(() => {
        [...document.querySelectorAll("#modal-buttons button")]
          .find((button) => button.textContent.includes("No, Don't Remind Me"))
          ?.click();
      });
      await waitForStoredSetting(
        "denoReminderDismissed",
        true,
        "Deno reminder mutation was lost after the intervening save",
      );
      record("settings-captured-wizard-deno", {
        notifications: nextNotifications,
        denoReminderDismissed: true,
      });
    } finally {
      const saved = await api("saveSettings", original);
      assert.equal(saved.ok, true, saved.error?.message);
      await reloadRenderer();
    }
  });

  it("describes Compatible output as a preference with a fallback", async () => {
    const contract = await browser.execute(() => {
      const button = document.getElementById("profileCompatibleBtn");
      return {
        label: button?.textContent?.trim() ?? "",
        title: button?.getAttribute("title") ?? "",
        summary:
          document.getElementById("downloadOutputSummary")?.textContent ?? "",
      };
    });
    assert.equal(contract.label, "Compatible");
    assert.match(contract.title, /prefer|when available/i);
    assert.match(contract.title, /fallback|otherwise|may use/i);
    assert.doesNotMatch(contract.title, /one mp4 file that plays everywhere/i);
    assert.match(contract.summary, /prefer mp4 when available/i);
    assert.match(contract.summary, /otherwise|fallback|best available/i);
    assert.doesNotMatch(
      contract.summary,
      /one mp4 file that plays everywhere/i,
    );
    record("compatible-profile-wording", contract);
  });

  it("renders only backend-provided image data and clears remote thumbnails", async () => {
    const previousInfo = {
      title: "Remote thumbnail control",
      uploader: null,
      durationSeconds: null,
      thumbnail: "https://thumbnail.invalid/pixel.jpg",
      ext: "mp4",
      viewCount: null,
      isPlaylist: false,
      playlistCount: null,
      webpageUrl: "https://video.invalid/remote-thumb",
    };
    const safeInfo = {
      ...previousInfo,
      title: "Bounded thumbnail fixture",
      thumbnail:
        "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+cRbkAAAAASUVORK5CYII=",
      webpageUrl: "https://video.invalid/data-thumb",
    };
    const oversizedInfo = {
      ...safeInfo,
      title: "Oversized thumbnail fixture",
      thumbnail: null,
      webpageUrl: "https://video.invalid/oversized-thumb",
    };

    await browser.execute(
      (responses) => {
        window.auditOriginalLookUpVideo = window.__ROSI_E2E__.api.lookUpVideo;
        window.auditPreviewCalls = [];
        window.__ROSI_E2E__.api.lookUpVideo = async ({ url, cache }) => {
          if (cache === "only") return { ok: true, data: null };
          window.auditPreviewCalls.push(url);
          const data = url.endsWith("remote-thumb")
            ? responses.remote
            : url.endsWith("data-thumb")
              ? responses.safe
              : {
                  ...responses.oversized,
                  thumbnail: `data:image/png;base64,${"A".repeat(2_796_208)}`,
                };
          return {
            ok: true,
            data: { info: data, playlistMode: "current", cached: false },
          };
        };
        const url = document.getElementById("url");
        url.value = "https://video.invalid/remote-thumb";
        url.dispatchEvent(new Event("input", { bubbles: true }));
        document.getElementById("previewBtn").click();
      },
      { remote: previousInfo, safe: safeInfo, oversized: oversizedInfo },
    );

    const requestPreview = async (url, expectedTitle) => {
      await browser.execute((target) => {
        const input = document.getElementById("url");
        input.value = target;
        input.dispatchEvent(new Event("input", { bubbles: true }));
      }, url);
      await browser.waitUntil(
        () =>
          browser.execute(
            () => !document.getElementById("previewBtn")?.disabled,
          ),
        {
          timeout: 5_000,
          timeoutMsg: `preview button was not enabled for ${url}`,
        },
      );
      await browser.execute(() =>
        document.getElementById("previewBtn").click(),
      );
      await browser.waitUntil(
        () =>
          browser.execute(
            (target) => window.auditPreviewCalls.includes(target),
            url,
          ),
        {
          timeout: 5_000,
          timeoutMsg: `preview IPC was not called for ${url}`,
        },
      );
      await browser.waitUntil(
        () =>
          browser.execute(
            (title) =>
              document.getElementById("preview-title")?.textContent === title,
            expectedTitle,
          ),
        {
          timeout: 10_000,
          timeoutMsg: `preview result did not render for ${url}`,
        },
      );
    };

    try {
      await requestPreview(
        "https://video.invalid/remote-thumb",
        "Remote thumbnail control",
      );
      const remoteSrc = await browser.execute(() =>
        document.getElementById("preview-thumb").getAttribute("src"),
      );
      assert.ok(!remoteSrc || remoteSrc.startsWith("data:image/"));

      await requestPreview(
        "https://video.invalid/data-thumb",
        "Bounded thumbnail fixture",
      );
      const safeSrc = await browser.execute(() =>
        document.getElementById("preview-thumb").getAttribute("src"),
      );
      assert.match(safeSrc ?? "", /^data:image\/(?:png|jpeg|webp);base64,/);

      await requestPreview(
        "https://video.invalid/oversized-thumb",
        "Oversized thumbnail fixture",
      );
      const oversizedSrc = await browser.execute(() =>
        document.getElementById("preview-thumb").getAttribute("src"),
      );
      assert.equal(oversizedSrc, null);
      record("guarded-preview-thumbnail", { remoteSrc, safeSrc, oversizedSrc });
    } finally {
      await browser.execute(() => {
        if (window.auditOriginalLookUpVideo) {
          window.__ROSI_E2E__.api.lookUpVideo = window.auditOriginalLookUpVideo;
        }
        document.getElementById("url").value = "";
        document
          .getElementById("url")
          .dispatchEvent(new Event("input", { bubbles: true }));
      });
    }
  });

  it("persists an empty queue after rapid queue mutation", async () => {
    assert.ok(DATA_DIR, "ROSI_E2E_DATA_DIR is not set");
    await api("clearQueue");
    const added = await api("addToQueue", [
      "https://93.184.216.34/first",
      "https://93.184.216.34/second",
      "https://93.184.216.34/third",
    ]);
    assert.equal(added.ok, true, JSON.stringify(added));
    const queued = await api("getQueue");
    assert.equal(queued.length, 3);
    const queueFile = path.join(DATA_DIR, "download-queue.json");
    const readQueueFile = () => {
      try {
        return readListFile(queueFile);
      } catch {
        return null;
      }
    };
    // Wait for the three-item snapshot itself. An empty file left by an
    // earlier clear must not stand in for it.
    await browser.waitUntil(() => readQueueFile()?.length === 3, {
      timeout: 10_000,
      interval: 100,
      timeoutMsg: "three-item queue snapshot was not persisted",
    });
    await api("clearQueue");

    await browser.waitUntil(() => readQueueFile()?.length === 0, {
      timeout: 10_000,
      interval: 100,
      timeoutMsg: "latest empty queue was not persisted",
    });
    // Queue writes are debounced by 300 ms. Re-read after that window so the
    // empty file is the last write, not a copy that a later write replaces.
    await browser.pause(1_000);
    const settled = readQueueFile();
    assert.ok(settled, "queue file was unreadable after the debounce");
    assert.equal(
      settled.length,
      0,
      `persisted queue grew back to ${settled.length} item(s) after the clear`,
    );
    record("queue-latest-snapshot", {
      itemCountBeforeClear: queued.length,
      persistedCount: settled.length,
    });
  });

  it("ignores stale session events and prior result timers", async () => {
    assert.ok(MEDIA_URL, "ROSI_E2E_MEDIA_URL is not set");
    const firstUrl = `${MEDIA_URL}/clip-one.mp4?state-session=first`;
    const slowUrl = `${MEDIA_URL}/slow.mp4?state-session=second`;

    await browser.execute(() => {
      window.auditOriginalSubmit = window.__ROSI_E2E__.api.submitDownload;
      window.auditOriginalOpenFileLocation =
        window.__ROSI_E2E__.api.openFileLocation;
      window.auditStartedSessionIds = [];
      window.auditStaleEventsDuringPendingStart = false;
      window.__ROSI_E2E__.api.submitDownload = async (request) => {
        const result = await window.auditOriginalSubmit(request);
        if (result?.data?.status === "started") {
          window.auditStartedSessionIds.push(result.data.sessionId ?? null);
          if (window.auditStartedSessionIds.length === 2) {
            await window.__TAURI__.core.invoke(
              "e2e_emit_stale_download_events",
              { currentSessionId: result.data.sessionId },
            );
            window.auditStaleEventsDuringPendingStart = true;
          }
        }
        return result;
      };
    });

    try {
      await clickDownload(firstUrl);
      await browser.waitUntil(
        () => browser.execute(() => window.auditStartedSessionIds.length >= 1),
        {
          timeout: 10_000,
          timeoutMsg: "first download did not return a session ID",
        },
      );
      const firstSessionId = await browser.execute(
        () => window.auditStartedSessionIds[0],
      );
      assert.equal(typeof firstSessionId, "number");
      let firstCompletion;
      await browser.waitUntil(
        async () => {
          const activity = await api("getDownloadActivity");
          firstCompletion = activity.data.entries.find(
            (entry) =>
              entry.sessionId === firstSessionId && entry.outcome === "success",
          );
          return Boolean(firstCompletion);
        },
        {
          timeout: 60_000,
          interval: 200,
          timeoutMsg: "first download did not complete",
        },
      );
      await browser.waitUntil(
        () =>
          browser.execute(() => {
            const button = document.getElementById("downloadBtn");
            return (
              !button.classList.contains("loading") &&
              /Open File Location|Download Complete/.test(button.textContent)
            );
          }),
        {
          timeout: 10_000,
          timeoutMsg: "first completion result was not shown",
        },
      );
      assert.ok(
        firstCompletion.outputPath,
        "structured completion omitted its output path",
      );
      await browser.execute(() => {
        window.auditOpenedFilePath = null;
        window.__ROSI_E2E__.api.openFileLocation = async (filePath) => {
          window.auditOpenedFilePath = filePath;
          return { ok: true, data: { opened: true } };
        };
        document.getElementById("downloadBtn").click();
      });
      await browser.waitUntil(
        () => browser.execute(() => Boolean(window.auditOpenedFilePath)),
        {
          timeout: 10_000,
          timeoutMsg: "structured result did not open its output path",
        },
      );
      const openedFilePath = await browser.execute(
        () => window.auditOpenedFilePath,
      );
      assert.equal(openedFilePath, firstCompletion.outputPath);

      await clickDownload(slowUrl);
      await browser.waitUntil(
        () => browser.execute(() => window.auditStartedSessionIds.length >= 2),
        {
          timeout: 10_000,
          timeoutMsg: "second download did not return a session ID",
        },
      );
      const secondSessionId = await browser.execute(
        () => window.auditStartedSessionIds[1],
      );
      assert.equal(typeof secondSessionId, "number");
      assert.ok(secondSessionId > firstSessionId);
      assert.equal(
        await browser.execute(() => window.auditStaleEventsDuringPendingStart),
        true,
      );
      await browser.waitUntil(
        () =>
          browser.execute(() =>
            document
              .getElementById("downloadBtn")
              ?.classList.contains("loading"),
          ),
        { timeout: 10_000, timeoutMsg: "second download never became active" },
      );

      await browser.executeAsync((currentSessionId, done) => {
        window.__TAURI__.core
          .invoke("e2e_emit_stale_download_events", { currentSessionId })
          .then(
            () => done(null),
            (error) => done(String(error)),
          );
      }, secondSessionId);
      await new Promise((resolve) =>
        setTimeout(resolve, STALE_RESULT_TIMER_WINDOW_MS),
      );

      const activeUi = await browser.execute(() => ({
        loading: document
          .getElementById("downloadBtn")
          ?.classList.contains("loading"),
        progressVisible: document
          .getElementById("progress-container")
          ?.classList.contains("visible"),
        buttonText: document.getElementById("downloadBtn")?.textContent?.trim(),
      }));
      assert.equal(
        activeUi.loading,
        true,
        "stale completion or timer cleared the new job",
      );
      assert.equal(
        activeUi.progressVisible,
        true,
        "stale timer hid current progress",
      );
      assert.doesNotMatch(activeUi.buttonText ?? "", /stale/i);

      await api("cancelDownload");
      let secondCompletion;
      await browser.waitUntil(
        async () => {
          const activity = await api("getDownloadActivity");
          secondCompletion = activity.data.entries.find(
            (entry) =>
              entry.sessionId === secondSessionId &&
              entry.outcome === "cancelled",
          );
          return Boolean(secondCompletion);
        },
        {
          timeout: 30_000,
          interval: 200,
          timeoutMsg: "second download cancellation was not recorded",
        },
      );
      const activity = await api("getDownloadActivity");
      assert.ok(
        activity.data.entries.some(
          (entry) =>
            entry.sessionId === firstSessionId && entry.outcome === "success",
        ),
        "first completion disappeared from Activity",
      );
      record("download-session-isolation", {
        firstSessionId,
        firstOutputPath: firstCompletion.outputPath ?? null,
        openedFilePath,
        secondSessionId,
        secondOutcome: secondCompletion.outcome,
        activeUi,
        activityEntries: activity.data.entries.filter((entry) =>
          [firstSessionId, secondSessionId].includes(entry.sessionId),
        ).length,
      });
    } finally {
      await api("cancelDownload");
      await browser.execute(() => {
        if (window.auditOriginalSubmit) {
          window.__ROSI_E2E__.api.submitDownload = window.auditOriginalSubmit;
        }
        if (window.auditOriginalOpenFileLocation) {
          window.__ROSI_E2E__.api.openFileLocation =
            window.auditOriginalOpenFileLocation;
        }
      });
    }
  });

  it("fences updater generations and retries a refused install with retained bytes", async () => {
    assert.ok(DATA_DIR, "ROSI_E2E_DATA_DIR is not set");
    const queueFile = path.join(DATA_DIR, "download-queue.json");
    const backupPath = path.join(DATA_DIR, "download-queue.backup.json");
    const platformOs =
      process.platform === "darwin"
        ? "darwin"
        : process.platform === "linux"
          ? "linux"
          : "windows";
    const betaTarget = "darwin-beta-aarch64-app";
    const platformArch = { arm64: "aarch64", x64: "x86_64" }[process.arch];
    const stableTarget = `${platformOs}-${platformArch}`;
    let priorBackup = null;
    // Released in finally too, so a failed step never leaves the held B
    // response open (the server could not close and the engine stays busy).
    let releaseB = () => {};
    await reloadRenderer();
    // The channel change rechecks in the background; set it before the feed.
    await setUpdateChannel("beta");
    await settleChannelRecheck();
    const fixture = await startUpdaterFixture({
      betaTarget,
      disableCompact: true,
    });
    await captureUpdaterStatuses("auditGenerationStatuses");
    const feedRequests = () =>
      fixture.server.requests.filter((request) =>
        request.path.startsWith("/latest-"),
      ).length;
    const artifactRequests = () =>
      fixture.server.requests.filter((request) =>
        request.path.startsWith("/artifacts/"),
      ).length;
    const statusesNow = () =>
      browser.execute(() => window.auditGenerationStatuses.slice());
    const latestAvailable = async (version) =>
      (await statusesNow())
        .filter(
          (event) => event.status === "available" && event.version === version,
        )
        .at(-1);
    const waitForAvailable = (version, after = 0) =>
      browser.waitUntil(
        async () =>
          (await statusesNow()).filter(
            (event) =>
              event.status === "available" && event.version === version,
          ).length > after,
        {
          timeout: 20_000,
          interval: 100,
          timeoutMsg: `update ${version} was not offered`,
        },
      );

    try {
      priorBackup = fs.existsSync(backupPath)
        ? fs.readFileSync(backupPath)
        : null;
      const probeBefore = await engineProbe();

      // Generation A is offered and downloaded, then superseded by B.
      fixture.server.publish({
        target: betaTarget,
        version: "9.0.0-beta.1",
        payload: Buffer.from("generation A payload"),
        fileName: "ROSI-A.bin",
      });
      await clickManualCheck();
      await waitForAvailable("9.0.0-beta.1");
      const candidateA = await latestAvailable("9.0.0-beta.1");
      await dismissModal("Update Available", "Later");
      const downloadA = await engineInvoke("download_update", {
        candidateId: candidateA.candidateId,
      });
      assert.equal(downloadA.data?.success, true, JSON.stringify(downloadA));
      await dismissModal("Update Ready", "Later");

      // Generation B downloads behind a held response.
      const gateB = new Promise((resolve) => {
        releaseB = resolve;
      });
      fixture.server.publish({
        target: betaTarget,
        version: "9.0.0-beta.2",
        payload: Buffer.from("generation B payload"),
        fileName: "ROSI-B.bin",
        gate: gateB,
      });
      await clickManualCheck();
      await waitForAvailable("9.0.0-beta.2");
      const candidateB = await latestAvailable("9.0.0-beta.2");
      await dismissModal("Update Available", "Later");
      await browser.execute((id) => {
        window.auditDownloadBResult = undefined;
        window.__TAURI__.core
          .invoke("download_update", { candidateId: id })
          .then((data) => {
            window.auditDownloadBResult = data;
          });
      }, candidateB.candidateId);
      await browser.waitUntil(() => artifactRequests() >= 2, {
        timeout: 20_000,
        interval: 100,
        timeoutMsg: "B download did not start",
      });

      // While B downloads: a second download is single-flight, and a check is refused.
      const feedBeforeBlocked = feedRequests();
      const second = await engineInvoke("download_update", {
        candidateId: candidateB.candidateId,
      });
      assert.equal(
        second.data?.error,
        "A download is already in progress.",
        JSON.stringify(second),
      );
      const blockedCheck = await engineInvoke("check_for_updates");
      // A check during an active download is refused with a busy reason, not null.
      assert.equal(
        blockedCheck.data?.reason,
        "busy",
        JSON.stringify(blockedCheck),
      );
      assert.equal(
        typeof blockedCheck.data?.message,
        "string",
        JSON.stringify(blockedCheck),
      );
      assert.equal(
        feedRequests(),
        feedBeforeBlocked,
        "a check during download requested a feed",
      );

      // Channel change and cancel while B is in flight. The cancel alone resolves
      // B at once and drops its transfer; B's held response is released only after
      // that, so the fixture server is not left hanging.
      fixture.server.publish({
        target: stableTarget,
        route: platformOs,
        version: "9.0.0",
        payload: Buffer.from("generation C payload"),
        fileName: "ROSI-C.bin",
      });
      await setUpdateChannel("stable");
      await engineInvoke("cancel_update_download");
      await waitForCancelToast();
      // Released by the cancel, not by releaseB(), so this proves the cancel ended B.
      await browser.waitUntil(
        () => browser.execute(() => window.auditDownloadBResult !== undefined),
        {
          timeout: 20_000,
          interval: 100,
          timeoutMsg: "B did not settle after cancel",
        },
      );
      assert.deepEqual(
        await browser.execute(() => window.auditDownloadBResult),
        { success: false, cancelled: true, error: null },
      );
      releaseB();
      assert.ok(
        !(await statusesNow()).some(
          (event) =>
            event.status === "downloaded" &&
            event.candidateId === candidateB.candidateId,
        ),
        "the cancelled candidate was reported as downloaded",
      );

      // Generation C (stable target) is offered; install before download is refused.
      await waitForAvailable("9.0.0");
      await dismissModal("Update Available", "Later");
      const countBeforeC = (await statusesNow()).filter(
        (event) => event.status === "available" && event.version === "9.0.0",
      ).length;
      await clickManualCheck();
      await waitForAvailable("9.0.0", countBeforeC);
      const candidateC = await latestAvailable("9.0.0");
      assert.equal(candidateC.isBeta, false);
      await dismissModal("Update Available", "Later");
      const installProbeBefore = await engineProbe();
      await engineInvoke("install_update", {
        candidateId: candidateC.candidateId,
      });
      await dismissModal("Update Error", "OK");
      assert.equal(
        (await engineProbe()).installs - installProbeBefore.installs,
        0,
        "candidate was installed without its downloaded bytes",
      );

      // Download C, then fault the queue backup so the install's restart is refused.
      const downloadC = await engineInvoke("download_update", {
        candidateId: candidateC.candidateId,
      });
      assert.equal(downloadC.data?.success, true, JSON.stringify(downloadC));
      await dismissModal("Update Ready", "Later");

      await engineInvoke("clear_queue");
      fs.rmSync(backupPath, { recursive: true, force: true });
      fs.mkdirSync(backupPath);
      const queued = await engineInvoke("e2e_add_to_queue", {
        urls: ["https://93.184.216.34/updater-install-backup-fault"],
        options: null,
      });
      // e2e_add_to_queue answers with the IpcResult wrapper ({ ok, data }).
      assert.equal(queued.data?.data?.added, 1, JSON.stringify(queued));
      const queue = await engineInvoke("get_queue");
      const latestQueueId = queue.data.at(-1)?.id;
      assert.ok(latestQueueId);
      await browser.waitUntil(
        () => {
          try {
            return readListFile(queueFile).some(
              (item) => item.id === latestQueueId,
            );
          } catch {
            return false;
          }
        },
        {
          timeout: 10_000,
          interval: 100,
          timeoutMsg:
            "faulted profile queue item did not reach the primary file",
        },
      );

      const probeBeforeRefusal = await engineProbe();
      await engineInvoke("install_update", {
        candidateId: candidateC.candidateId,
      });
      await dismissModal("Update Error", "OK");
      const afterRefusal = await engineProbe();
      // The flush refuses before the install, so no install is recorded.
      assert.equal(afterRefusal.installs - probeBeforeRefusal.installs, 0);
      assert.equal(afterRefusal.restarts - probeBeforeRefusal.restarts, 0);
      assert.ok(
        readListFile(queueFile).some((item) => item.id === latestQueueId),
        "refused restart dropped the queued item",
      );

      // The retry installs the kept bytes once, then restarts.
      fs.rmSync(backupPath, { recursive: true, force: true });
      if (priorBackup) fs.writeFileSync(backupPath, priorBackup);
      const retry = await engineInvoke("install_update", {
        candidateId: candidateC.candidateId,
      });
      assert.ok(retry.ok, JSON.stringify(retry));
      await browser.waitUntil(
        async () => (await engineProbe()).restarts - afterRefusal.restarts >= 1,
        {
          timeout: 10_000,
          interval: 100,
          timeoutMsg: "the retried install did not restart",
        },
      );
      const afterRetry = await engineProbe();
      // Measured from the refusal: the refused flush recorded no install.
      assert.equal(afterRetry.installs - afterRefusal.installs, 1);
      assert.equal(afterRetry.restarts - afterRefusal.restarts, 1);
      assert.equal(
        afterRetry.shutdownStarted,
        false,
        "the simulated restart left the shutdown marker latched",
      );
      record("updater-generation-retry", {
        feedTargets: fixture.server.requests
          .map((request) => request.path)
          .filter((item) => item.startsWith("/latest-")),
        staleDownloadResult: { cancelled: true },
        singleflightRefused: second.data.error,
        refusedInstallBytesKept: true,
        retryRestarts: afterRetry.restarts - afterRefusal.restarts,
        installsAfterRefusal: afterRefusal.installs - probeBefore.installs,
        shutdownMarkerAfterRetry: afterRetry.shutdownStarted,
      });
    } finally {
      releaseB();
      fs.rmSync(backupPath, { recursive: true, force: true });
      if (priorBackup) fs.writeFileSync(backupPath, priorBackup);
      await browser.execute(() => {
        if (
          document.getElementById("app-modal")?.classList.contains("active")
        ) {
          const close = [
            ...document.querySelectorAll("#modal-buttons button"),
          ].find((button) =>
            ["Later", "OK"].includes(button.textContent.trim()),
          );
          close?.click();
        }
      });
      await fixture.close();
      await engineInvoke("clear_queue");
      await browser.waitUntil(
        () => {
          try {
            return (
              readListFile(queueFile).length === 0 &&
              Array.isArray(readListFile(backupPath))
            );
          } catch {
            return false;
          }
        },
        {
          timeout: 10_000,
          interval: 100,
          timeoutMsg: "updater retry test queue did not clean up",
        },
      );
    }
  });

  it("falls back from the 5.1 compact macOS target to the legacy feed", async () => {
    // A fresh renderer drops updater state left by the previous scenario.
    await reloadRenderer();
    // The channel change rechecks in the background. Set it before the feed is
    // configured and let that recheck finish, so the manual check is the only
    // feed attempt that is asserted.
    await setUpdateChannel("beta");
    await settleChannelRecheck();
    const fixture = await startUpdaterFixture({
      compactTarget: "darwin-beta-aarch64-app-zst",
      betaTarget: "darwin-beta-aarch64-app",
      disableCompact: false,
    });
    try {
      // The compact feed is missing; only the legacy feed publishes an update.
      fixture.server.respond("darwin-beta-aarch64-app-zst", 404);
      fixture.server.publish({
        target: "darwin-beta-aarch64-app",
        version: "9.0.0-beta.9",
        payload: Buffer.from("controlled legacy payload"),
        fileName: "legacy-app.tar.gz",
      });
      await captureUpdaterStatuses("auditCompactStatuses");
      await clickManualCheck();
      await browser.waitUntil(
        () =>
          browser.execute(() =>
            window.auditCompactStatuses.some((event) =>
              ["available", "not-available", "error"].includes(event.status),
            ),
          ),
        {
          timeout: 15_000,
          timeoutMsg: "compact fallback check did not settle",
        },
      );
      const statuses = await browser.execute(() =>
        window.auditCompactStatuses.slice(),
      );
      // A channel change rechecks in the background, so the manual check can
      // overlap it, and each check makes its own feed attempts. Every attempt
      // must be the compact feed (404) followed by the legacy feed.
      const feeds = fixture.server.requests
        .map((request) => request.path)
        .filter((item) => item.startsWith("/latest-"));
      const attempts = [];
      for (let index = 0; index < feeds.length; index += 2) {
        attempts.push(feeds.slice(index, index + 2));
      }
      assert.ok(attempts.length >= 1, "no compact fallback attempt was made");
      for (const attempt of attempts) {
        assert.deepEqual(
          attempt,
          [
            "/latest-darwin-beta-aarch64-app-zst.json",
            "/latest-darwin-beta-aarch64-app.json",
          ],
          `compact fallback feed requests were ${JSON.stringify(feeds)}`,
        );
      }
      assert.equal(feeds.length, attempts.length * 2, "unpaired feed request");
      const available = statuses.find((event) => event.status === "available");
      assert.ok(
        available,
        `compact fallback did not emit available: ${JSON.stringify(statuses)}`,
      );
      assert.equal(available.version, "9.0.0-beta.9");
      assert.equal(available.isBeta, true);
      const log = fs.readFileSync(
        path.join(DATA_DIR, "logs", "rosi.log"),
        "utf8",
      );
      assert.ok(
        log.includes(
          "updater: darwin-beta-aarch64-app-zst check failed, falling back to darwin-beta-aarch64-app target",
        ),
        "compact fallback was not logged",
      );
      await dismissModal("Update Available", "Later");
      record("updater-compact-target-fallback", {
        feedTargets: feeds.map((item) =>
          item.replace(/^\/latest-|\.json$/g, ""),
        ),
        compactAttemptThrew: true,
        legacyAttemptReturned: true,
        availableVersion: available.version,
        controlledBoundary:
          "local signed update server (e2e_configure_updater)",
        nativeCompactFeedExercised: true,
      });
    } finally {
      await fixture.close();
      await reloadRenderer();
    }
  });

  it("refuses close and restart when the actual queue backup path is blocked", async () => {
    assert.ok(DATA_DIR, "ROSI_E2E_DATA_DIR is not set");
    const queueFile = path.join(DATA_DIR, "download-queue.json");
    const backupPath = path.join(DATA_DIR, "download-queue.backup.json");
    await api("clearQueue");
    const priorBackup = fs.existsSync(backupPath)
      ? fs.readFileSync(backupPath)
      : null;

    try {
      fs.rmSync(backupPath, { recursive: true, force: true });
      fs.mkdirSync(backupPath);
      const added = await api("addToQueue", [
        "https://93.184.216.34/queue-disk-fault",
      ]);
      assert.equal(added.ok, true, JSON.stringify(added));
      const queued = await api("getQueue");
      assert.equal(queued.length, 1);
      const latestId = queued[0].id;

      await browser.waitUntil(
        () => {
          try {
            const onDisk = readListFile(queueFile);
            return onDisk.length === 1 && onDisk[0].id === latestId;
          } catch {
            return false;
          }
        },
        {
          timeout: 10_000,
          interval: 100,
          timeoutMsg: "latest queue state was not written",
        },
      );

      await browser.execute(() => {
        void window.__TAURI__.window.getCurrentWindow().close();
      });
      await browser.waitUntil(
        () =>
          browser.execute(() => {
            const modal = document.getElementById("app-modal");
            return (
              modal?.classList.contains("active") &&
              document.getElementById("modal-title")?.textContent ===
                "ROSI Could Not Close Safely"
            );
          }),
        {
          timeout: 10_000,
          timeoutMsg: "close did not report backup write failure",
        },
      );

      const closeMessage = await browser.execute(
        () => document.getElementById("modal-message")?.textContent ?? "",
      );
      assert.match(closeMessage, /backup/i);
      await assert.rejects(() => api("restartApp"), /backup|queue|durably/i);
      const stillRunning = await api("getQueue");
      assert.equal(stillRunning[0].id, latestId);
      const primary = readListFile(queueFile);
      assert.equal(primary[0].id, latestId);
      record("queue-flush-backup-failure", {
        primaryCount: primary.length,
        retainedId: latestId,
        closeMessage,
        restartRefused: true,
      });
    } finally {
      fs.rmSync(backupPath, { recursive: true, force: true });
      if (priorBackup) fs.writeFileSync(backupPath, priorBackup);
      await browser.execute(() => {
        const ok = [...document.querySelectorAll("#modal-buttons button")].find(
          (button) => button.textContent.trim() === "OK",
        );
        ok?.click();
      });
      await api("clearQueue");
      await browser.waitUntil(
        () => {
          try {
            return (
              readListFile(queueFile).length === 0 &&
              Array.isArray(readListFile(backupPath))
            );
          } catch {
            return false;
          }
        },
        {
          timeout: 10_000,
          interval: 100,
          timeoutMsg: "queue cleanup did not persist",
        },
      );
    }
  });

  it("releases the shutdown marker when the reset save fails after its preflush", async () => {
    assert.ok(DATA_DIR, "ROSI_E2E_DATA_DIR is not set");
    const settingsFile = path.join(DATA_DIR, "settings.json");
    const original = fs.readFileSync(settingsFile);
    // The reset's write must be the one that fails, not a debounced save.
    await waitForSettingsSaved(
      "settings did not settle before the reset fault",
    );
    const probeBefore = await engineProbe();
    assert.equal(
      probeBefore.shutdownStarted,
      false,
      "a previous scenario left the shutdown marker latched",
    );
    try {
      // Fault: settings.json is a directory, so save_all cannot replace it.
      // The queue and activity preflush has already succeeded at this point.
      fs.rmSync(settingsFile, { recursive: true, force: true });
      fs.mkdirSync(settingsFile);
      let failure = null;
      try {
        await api("resetSettings");
      } catch (error) {
        failure = error instanceof Error ? error.message : String(error);
      }
      assert.ok(
        failure !== null,
        "reset settings succeeded with an unwritable path",
      );
      assert.match(
        failure,
        /settings|regular file|Is a directory|directory|denied|os error/i,
        `reset failed for an unrelated reason: ${failure}`,
      );
      const afterReset = await engineProbe();
      assert.equal(
        afterReset.shutdownStarted,
        false,
        "the failed reset left the shutdown marker latched",
      );
      // The app still answers, and the shutdown worker released its fence.
      const defaults = await api("getDefaultSettings");
      assert.equal(typeof defaults.data?.settingsVersion, "number");
      record("settings-reset-shutdown-release", {
        failure,
        shutdownBefore: probeBefore.shutdownStarted,
        shutdownAfter: afterReset.shutdownStarted,
      });
    } finally {
      fs.rmSync(settingsFile, { recursive: true, force: true });
      fs.writeFileSync(settingsFile, original);
      await reloadRenderer();
      const restored = await api("getSettings");
      assert.equal(typeof restored.settingsVersion, "number");
    }
  });

  it("keeps another operation's shutdown claim when the held install fails", async () => {
    assert.ok(DATA_DIR, "ROSI_E2E_DATA_DIR is not set");
    const settingsFile = path.join(DATA_DIR, "settings.json");
    const original = fs.readFileSync(settingsFile);
    const platformOs =
      process.platform === "darwin"
        ? "darwin"
        : process.platform === "linux"
          ? "linux"
          : "windows";
    const platformArch = { arm64: "aarch64", x64: "x86_64" }[process.arch];
    await setUpdateChannel("stable");
    await settleChannelRecheck();
    const fixture = await startUpdaterFixture({
      installWriteHoldMs: 6_000,
      restartRefusals: 1,
    });
    await captureUpdaterStatuses("claimStatuses");
    try {
      fixture.server.publish({
        target: `${platformOs}-${platformArch}`,
        route: platformOs,
        version: "9.14.0",
        payload: Buffer.from("shutdown claim overlap payload"),
        fileName: "ROSI-9.14.0.bin",
      });
      await clickManualCheck();
      await browser.waitUntil(
        () =>
          browser.execute(() =>
            window.claimStatuses.some(
              (event) =>
                event.status === "available" && event.version === "9.14.0",
            ),
          ),
        {
          timeout: 20_000,
          interval: 100,
          timeoutMsg: "the claim-overlap update was not offered",
        },
      );
      const candidateId = await browser.execute(
        () =>
          window.claimStatuses
            .filter(
              (event) =>
                event.status === "available" && event.version === "9.14.0",
            )
            .at(-1).candidateId,
      );
      await dismissModal("Update Available", "Later");
      const download = await engineInvoke("download_update", { candidateId });
      assert.equal(download.data?.success, true, JSON.stringify(download));
      await dismissModal("Update Ready", "Later");
      // Finish any debounced save before the reset fault, so the reset's write
      // is the only one that runs while the install holds.
      await waitForSettingsSaved(
        "settings did not settle before the overlapping reset",
      );
      const beforeInstall = await engineProbe();
      assert.equal(
        beforeInstall.shutdownStarted,
        false,
        "a previous scenario left the shutdown marker latched",
      );

      // Not awaited: the install holds after its successful preflush.
      await browser.execute((id) => {
        window.claimInstallSettled = false;
        window.__TAURI__.core
          .invoke("install_update", { candidateId: id })
          .catch(() => {})
          .finally(() => {
            window.claimInstallSettled = true;
          });
      }, candidateId);
      await browser.waitUntil(
        async () => (await engineProbe()).shutdownStarted === true,
        {
          timeout: 10_000,
          interval: 100,
          timeoutMsg: "the held install did not claim the shutdown",
        },
      );

      // A reset joins the held install, then fails its own save. It must give
      // back only its claim: the marker still belongs to the install.
      fs.rmSync(settingsFile, { recursive: true, force: true });
      fs.mkdirSync(settingsFile);
      let resetFailure = null;
      try {
        await api("resetSettings");
      } catch (error) {
        resetFailure = error instanceof Error ? error.message : String(error);
      } finally {
        fs.rmSync(settingsFile, { recursive: true, force: true });
        fs.writeFileSync(settingsFile, original);
      }
      assert.ok(
        resetFailure !== null,
        "the overlapping reset unexpectedly succeeded",
      );
      assert.equal(
        (await engineProbe()).shutdownStarted,
        true,
        "the failed reset cleared the install's shutdown claim",
      );

      // The refused restart releases the install's claim; the marker clears.
      await browser.waitUntil(
        () => browser.execute(() => window.claimInstallSettled === true),
        {
          timeout: 20_000,
          interval: 100,
          timeoutMsg: "the held install did not settle",
        },
      );
      await dismissModal("Update Error", "OK");
      await browser.waitUntil(
        async () => (await engineProbe()).shutdownStarted === false,
        {
          timeout: 10_000,
          interval: 100,
          timeoutMsg: "the failed install left a shutdown claim",
        },
      );
      record("shutdown-claim-overlap", {
        resetFailure,
        installClaimVisibleDuringReset: true,
        markerClearedAfterInstallFailure: true,
      });
    } finally {
      fs.rmSync(settingsFile, { recursive: true, force: true });
      fs.writeFileSync(settingsFile, original);
      try {
        // If the main path failed mid-install, let the held install settle
        // before the next scenario starts on this app process.
        await browser.waitUntil(
          () => browser.execute(() => window.claimInstallSettled !== false),
          {
            timeout: 20_000,
            interval: 100,
            timeoutMsg: "the held install did not settle before cleanup",
          },
        );
      } catch {
        // The scenario's own failure is reported; cleanup still runs.
      }
      await fixture.close();
      await browser.execute(() => {
        if (
          document.getElementById("app-modal")?.classList.contains("active")
        ) {
          const close = [
            ...document.querySelectorAll("#modal-buttons button"),
          ].find((button) =>
            ["Later", "OK"].includes(button.textContent.trim()),
          );
          close?.click();
        }
      });
    }
  });

  it("keeps the app open when a renderer close flush outlives its deadline", async () => {
    assert.ok(DATA_DIR, "ROSI_E2E_DATA_DIR is not set");
    const logFile = path.join(DATA_DIR, "logs", "rosi.log");
    // The shared log outlives app launches, and the launcher may have restarted
    // the app. Only lines appended from here on belong to this scenario.
    const logOffset = fs.existsSync(logFile) ? fs.statSync(logFile).size : 0;
    const originalNotifications = (await api("getSettings")).notifications;
    await browser.execute(() => {
      window.auditOriginalSaveSettings = window.__ROSI_E2E__.api.updateSettings;
      window.auditOriginalNotifySettingsFlushed =
        window.__ROSI_E2E__.api.notifySettingsFlushed;
      window.auditSaveRelease = null;
      // The expired acknowledgement is rejected by Rust. Record the rejection
      // here: the renderer's close handler must swallow it without a modal.
      window.auditStaleAckRejection = null;
      window.__ROSI_E2E__.api.updateSettings = async (...args) => {
        await new Promise((resolve) => {
          window.auditSaveRelease = resolve;
        });
        return window.auditOriginalSaveSettings(...args);
      };
      window.__ROSI_E2E__.api.notifySettingsFlushed = async (...args) => {
        try {
          return await window.auditOriginalNotifySettingsFlushed(...args);
        } catch (error) {
          window.auditStaleAckRejection =
            error instanceof Error ? error.message : String(error);
          throw error;
        }
      };
      // The held edit is what the close flush waits for.
      const toggle = document.getElementById("notificationsToggle");
      toggle.checked = !toggle.checked;
      toggle.dispatchEvent(new Event("change", { bubbles: true }));
      void window.__TAURI__.window.getCurrentWindow().close();
    });

    try {
      await browser.waitUntil(
        () =>
          browser.execute(() => typeof window.auditSaveRelease === "function"),
        {
          timeout: 10_000,
          timeoutMsg: "close did not start the held settings flush",
        },
      );
      await browser.waitUntil(
        () => {
          const log = readLogSince(logFile, logOffset);
          return log.includes(
            "Timed out waiting for renderer settings flush; leaving the app open.",
          );
        },
        {
          timeout: 10_000,
          interval: 100,
          timeoutMsg: "close timeout did not cancel the attempt",
        },
      );

      await browser.execute(() => window.auditSaveRelease?.());
      // The renderer's close handler records the rejection on the bridge
      // wrapper. Wait for it, then check the modal state: the expired-close
      // rejection must not open the "ROSI Could Not Close Safely" modal.
      await browser.waitUntil(
        () =>
          browser.execute(
            () =>
              typeof window.auditStaleAckRejection === "string" &&
              window.auditStaleAckRejection.length > 0,
          ),
        {
          timeout: 10_000,
          timeoutMsg: "expired close acknowledgement was not rejected",
        },
      );
      const rejection = await browser.execute(
        () => window.auditStaleAckRejection,
      );
      assert.match(
        rejection,
        /The close request expired before its state flush completed\./,
        `stale acknowledgement was rejected for another reason: ${rejection}`,
      );
      // The handler's catch runs after the wrapper records the rejection, and
      // this probe runs in a later task, so a modal the handler opened is in the DOM.
      const modal = await browser.execute(() => {
        const element = document.getElementById("app-modal");
        return {
          active: element?.classList.contains("active") === true,
          title: document.getElementById("modal-title")?.textContent ?? "",
        };
      });
      assert.equal(
        modal.title === "ROSI Could Not Close Safely" && modal.active,
        false,
        "the expired close rejection opened the webview modal",
      );
      await api("getSettings");
      const log = readLogSince(logFile, logOffset);
      assert.doesNotMatch(
        log,
        /Settings and download queue flushed; closing main window\./,
      );
      record("close-pending-timeout", {
        appRemainedOpen: true,
        staleAckRejected: true,
        staleAckRejection: rejection,
        closeModalActive: modal.active,
        closeModalTitle: modal.title,
      });
    } finally {
      await browser.execute(() => {
        window.auditSaveRelease?.();
        window.__ROSI_E2E__.api.updateSettings =
          window.auditOriginalSaveSettings;
        window.__ROSI_E2E__.api.notifySettingsFlushed =
          window.auditOriginalNotifySettingsFlushed;
        // Only a regression leaves a modal open; dismiss it so later cases start clean.
        const ok = [...document.querySelectorAll("#modal-buttons button")].find(
          (button) => button.textContent.trim() === "OK",
        );
        ok?.click();
      });
      await waitForSettingsSaved("the held edit was still saving");
      await browser.execute((checked) => {
        const toggle = document.getElementById("notificationsToggle");
        toggle.checked = checked;
        toggle.dispatchEvent(new Event("change", { bubbles: true }));
      }, originalNotifications);
      await waitForBackendSetting(
        "notifications",
        originalNotifications,
        "notifications were not restored after the close timeout",
      );
    }
  });

  it("renders the Rust defaults when settings.json is corrupt at startup", async () => {
    await waitForSettingsSaved(
      "an earlier edit was still saving before the damage fixture",
    );
    const settingsFile = path.join(DATA_DIR, "settings.json");
    const original = fs.readFileSync(settingsFile);
    try {
      const seeded = JSON.parse(original.toString("utf8"));
      const damaged = '{"theme":"purple","B3_DAMAGED_SETTINGS":';
      fs.writeFileSync(settingsFile, damaged);
      const mediaFlush = await browser.executeAsync((done) => {
        const { api, modules } = window.__ROSI_E2E__;
        // A text with no link starts nothing, whatever Rust answers.
        api
          .submitDownload({
            requestId: `e2e-damaged-${Date.now()}`,
            source: { kind: "fields", text: "no link" },
            action: "queue",
            ticket: modules.settings.settingsTicket(),
          })
          .then((reply) => done(reply.data ?? reply));
      });
      assert.equal(mediaFlush.status, "refused", JSON.stringify(mediaFlush));
      assert.equal(mediaFlush.code, "settings", JSON.stringify(mediaFlush));
      assert.match(mediaFlush.message, /damaged/);
      assert.equal(fs.readFileSync(settingsFile, "utf8"), damaged);
      // A renderer reload runs startup again: open_settings reads the damaged
      // file from disk and answers with the Rust defaults.
      await reloadRenderer();

      const defaults = (await api("getDefaultSettings")).data;
      const loaded = await api("getSettings");
      const rendered = await browser.execute((controls) => {
        const read = (control) => {
          const element = document.getElementById(control.id);
          if (
            !(element instanceof HTMLInputElement) &&
            !(element instanceof HTMLSelectElement)
          )
            return null;
          return control.kind === "checked" ? element.checked : element.value;
        };
        return Object.fromEntries(
          controls.map((control) => [control.id, read(control)]),
        );
      }, SIDEBAR_CONTROLS);

      const expectedFor = (control, source) => {
        const value = source[control.key];
        return control.id === "browserChoice"
          ? String(value).toLowerCase()
          : value;
      };
      const differsFromSeed = SIDEBAR_CONTROLS.filter(
        (control) => seeded[control.key] !== defaults[control.key],
      ).map((control) => control.key);
      assert.ok(
        differsFromSeed.length > 0,
        "seeded settings must differ from the defaults for this check to prove anything",
      );
      for (const control of SIDEBAR_CONTROLS) {
        const expected = expectedFor(control, defaults);
        assert.equal(
          rendered[control.id],
          expected,
          `sidebar ${control.id} shows ${JSON.stringify(rendered[control.id])}; get_default_settings ${control.key}=${JSON.stringify(defaults[control.key])}`,
        );
        assert.equal(
          expectedFor(control, loaded),
          expected,
          `e2e_get_settings ${control.key} differs from get_default_settings`,
        );
      }

      // The recovery notice is recorded, not shown: WebDriver cannot dismiss a
      // native alert (e2e/native-notices.failure-modes.md). the settings read reports
      // it once per process, so it is found anywhere in the record.
      const notices = await engineInvoke("e2e_native_notices");
      assert.ok(notices.ok, JSON.stringify(notices));
      const recovery = notices.data.find(
        (notice) => notice.title === "ROSI Profile Recovery",
      );
      assert.ok(recovery, JSON.stringify(notices.data));
      assert.equal(recovery.kind, "warning");

      record("settings-corrupt-defaults", {
        settingsFile: "settings.json",
        mediaFlush,
        recoveryNotice: recovery.message,
        defaultsSource: "get_default_settings",
        controlsCompared: SIDEBAR_CONTROLS.map((control) => control.id),
        seededKeysDiffering: differsFromSeed,
      });
    } finally {
      fs.writeFileSync(settingsFile, original);
      await reloadRenderer();
    }
  });

  it("keeps backend values the renderer did not change across a save", async () => {
    assert.ok(DATA_DIR, "ROSI_E2E_DATA_DIR is not set");
    const settingsFile = path.join(DATA_DIR, "settings.json");
    const original = fs.readFileSync(settingsFile);
    const before = await api("getSettings");
    const desiredNotifications = !before.notifications;
    const addedPreset = {
      id: "e2e-backend-preset",
      name: "E2E Backend Preset",
      profile: "best-video",
    };

    try {
      // The renderer keeps its loaded copy. Only the file has the new preset and proxy.
      const stored = JSON.parse(original.toString("utf8"));
      stored.downloadPresets = [...(stored.downloadPresets ?? []), addedPreset];
      stored.upstreamProxy = before.upstreamProxy
        ? ""
        : "http://127.0.0.1:8888";
      fs.writeFileSync(settingsFile, JSON.stringify(stored, null, 2));

      await browser.execute(() => {
        window.auditPatchOriginalSave = window.__ROSI_E2E__.api.updateSettings;
        window.auditPatchKeys = [];
        window.__ROSI_E2E__.api.updateSettings = async (
          clientId,
          seq,
          change,
        ) => {
          window.auditPatchKeys.push(Object.keys(change.patch ?? {}));
          return window.auditPatchOriginalSave(clientId, seq, change);
        };
      });
      const flushes = await browser.executeAsync((value, done) => {
        const toggle = document.getElementById("notificationsToggle");
        toggle.checked = value;
        toggle.dispatchEvent(new Event("change", { bubbles: true }));
        const { api, modules } = window.__ROSI_E2E__;
        const edit = modules.settings.flushSettings();
        // Media work on the ticket of this click. A text with no link starts
        // nothing, so a ticket that passes is refused for the link instead.
        const media = api
          .submitDownload({
            requestId: `e2e-external-${Date.now()}`,
            source: { kind: "fields", text: "no link" },
            action: "queue",
            ticket: modules.settings.settingsTicket(),
          })
          .then((reply) => reply.data?.code !== "settings");
        Promise.all([edit, media]).then(([saved, mayStart]) =>
          done({
            saved,
            mayStart,
            displayedProxy: document.getElementById("upstreamProxyInput").value,
          }),
        );
      }, desiredNotifications);
      assert.deepEqual(flushes, {
        saved: true,
        mayStart: false,
        displayedProxy: stored.upstreamProxy,
      });
      await waitForStoredSetting(
        "notifications",
        desiredNotifications,
        "unrelated notifications change was not saved",
      );

      const sentKeys = await browser.execute(() => window.auditPatchKeys);
      const persisted = JSON.parse(fs.readFileSync(settingsFile, "utf8"));
      const presetIds = persisted.downloadPresets.map((preset) => preset.id);
      const rendererPresetIds = (await api("getSettings")).downloadPresets.map(
        (preset) => preset.id,
      );
      assert.ok(sentKeys.length > 0, "no settings save reached the backend");
      for (const keys of sentKeys) {
        assert.deepEqual(keys, ["notifications"], "save sent unchanged keys");
      }
      assert.ok(
        presetIds.includes(addedPreset.id),
        "backend preset was overwritten by the renderer's stale copy",
      );
      assert.ok(rendererPresetIds.includes(addedPreset.id));
      assert.equal(persisted.notifications, desiredNotifications);
      record("settings-patch-preserves-backend-values", {
        addedPresetId: addedPreset.id,
        flushes,
        changedKey: "notifications",
        sentKeysPerSave: sentKeys,
        storedNotifications: persisted.notifications,
        storedPresetIds: presetIds,
        rendererPresetIds,
      });
    } finally {
      await browser.execute(() => {
        if (window.auditPatchOriginalSave) {
          window.__ROSI_E2E__.api.updateSettings =
            window.auditPatchOriginalSave;
        }
      });
      fs.writeFileSync(settingsFile, original);
      await reloadRenderer();
    }
  });
});

// Sidebar controls and the settings key each one renders. Every value is
// compared with `get_default_settings` at run time, not with a fixed table.
const SIDEBAR_CONTROLS = [
  ["consoleToggle", "showConsoleOutput", "checked"],
  ["keepOriginalToggle", "keepOriginalAfterConvert", "checked"],
  ["hookBrowserToggle", "hookBrowser", "checked"],
  ["browserChoice", "browserChoice", "value"],
  ["convertToggle", "convertEnabled", "checked"],
  ["convertFormat", "convertFormat", "value"],
  ["gpuAccelerationToggle", "gpuAcceleration", "checked"],
  ["gpuType", "gpuType", "value"],
  ["ffmpegPathInput", "ffmpegPath", "value"],
  ["upstreamProxyInput", "upstreamProxy", "value"],
  ["animateBackgroundToggle", "animateBackground", "checked"],
  ["themeSelect", "theme", "value"],
  ["flatUiToggle", "flatUi", "checked"],
  ["askDownloadLocationToggle", "askDownloadLocation", "checked"],
  ["notificationsToggle", "notifications", "checked"],
  ["taskbarProgressToggle", "showTaskbarProgress", "checked"],
  ["checkUpdatesOnStartupToggle", "checkUpdatesOnStartup", "checked"],
  ["updateChannelSelect", "updateChannel", "value"],
  ["embedMetadataToggle", "embedMetadata", "checked"],
  ["embedThumbnailToggle", "embedThumbnail", "checked"],
  ["sponsorblockToggle", "sponsorblockRemove", "checked"],
  ["writeSubtitlesToggle", "writeSubtitles", "checked"],
  ["subtitleLangsInput", "subtitleLangs", "value"],
].map(([id, key, kind]) => ({ id, key, kind }));
