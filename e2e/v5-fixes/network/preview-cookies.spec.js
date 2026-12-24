import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { browser } from "@wdio/globals";
import { api, waitForAppReady } from "../../helpers/app-bridge.js";
import {
  clickById,
  setControl,
  waitFor,
  waitForBackendSetting,
} from "../../helpers/ui.js";
import { lookUpFormats, lookUpVideo } from "../../helpers/lookup.js";

// Run by network/run.mjs. The app records each format and preview yt-dlp
// argument list to ROSI_E2E_YTDLP_ARGS_LOG, labelled get_formats and
// get_video_info, and stops before yt-dlp starts, so the cookie arguments are
// read without a browser profile. The lookups take no cookie argument, so each
// choice is saved first.
const resultsDirectory = process.env.ROSI_V5_NETWORK_RESULTS_DIR;
const captureLog = process.env.ROSI_E2E_YTDLP_ARGS_LOG;
const observations = [];
const rendererObservations = [];
const dataDir = process.env.ROSI_E2E_DATA_DIR;

// `.invalid` passes the syntactic URL check and never resolves.
const URL_UNDER_TEST = "https://rosi-e2e.invalid/watch?v=cookie-choice";
const COOKIE_FLAG = "--cookies-from-browser";

function record(name, details) {
  observations.push({ name, ...details });
  if (!resultsDirectory) return;
  fs.mkdirSync(resultsDirectory, { recursive: true });
  fs.writeFileSync(
    path.join(resultsDirectory, "preview-cookies.observations.json"),
    `${JSON.stringify(observations, null, 2)}\n`,
  );
}

function clearCaptures() {
  assert.ok(captureLog, "ROSI_E2E_YTDLP_ARGS_LOG is not set");
  fs.rmSync(captureLog, { force: true });
}

function readCaptures() {
  if (!fs.existsSync(captureLog)) return [];
  return fs
    .readFileSync(captureLog, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

// The browser named by --cookies-from-browser, `null` when the flag is absent.
// A repeated flag is reported as `"multiple"` so it cannot match by accident.
function cookieBrowser(args) {
  const count = args.filter((argument) => argument === COOKIE_FLAG).length;
  if (count === 0) return null;
  if (count > 1) return "multiple";
  return args[args.indexOf(COOKIE_FLAG) + 1] ?? null;
}

// Clears the capture log, makes one lookup, and returns the single argument
// list that lookup recorded for `command`.
async function captureCall(command, lookup, url, extra) {
  clearCaptures();
  const outcome = await lookup(url, extra);
  const entries = readCaptures().filter((entry) => entry.command === command);
  return {
    outcome: { ok: outcome?.ok === true, code: outcome?.error?.code ?? null },
    count: entries.length,
    args: entries.length === 1 ? entries[0].args : null,
  };
}

// One listing and one preview, and the cookie browser each sent.
async function captureBoth(extra) {
  const formats = await captureCall(
    "get_formats",
    lookUpFormats,
    URL_UNDER_TEST,
    extra,
  );
  const preview = await captureCall(
    "get_video_info",
    lookUpVideo,
    URL_UNDER_TEST,
    extra,
  );
  const calls = [formats, preview];
  return {
    calls,
    recorded: calls.every((call) => call.count === 1),
    browsers: calls.map((call) => call.args && cookieBrowser(call.args)),
  };
}

// Kept apart from the cookie-choice observations that run.mjs counts.
function checkRenderer(name, details) {
  rendererObservations.push({ name, ...details });
  if (resultsDirectory) {
    fs.mkdirSync(resultsDirectory, { recursive: true });
    fs.writeFileSync(
      path.join(resultsDirectory, "preview-renderer.observations.json"),
      `${JSON.stringify(rendererObservations, null, 2)}\n`,
    );
  }
  assert.equal(
    details.invariantPassed,
    true,
    `${name}: ${JSON.stringify(details)}`,
  );
}

const previewSettled = (message) =>
  waitFor(
    () => !document.getElementById("previewBtn").classList.contains("loading"),
    message,
    15_000,
  );

const previewCard = () =>
  browser.execute(() => {
    const card = document.getElementById("preview-card");
    return {
      visible: card.classList.contains("visible"),
      loading: card.classList.contains("loading"),
      title: document.getElementById("preview-title").textContent,
    };
  });

const waitForPreviewTitle = (title) =>
  waitFor(
    (expected) =>
      document.getElementById("preview-title").textContent === expected &&
      !document.getElementById("previewBtn").classList.contains("loading"),
    `the preview "${title}" was not shown`,
    15_000,
    title,
  );

async function restoreCookieControls(original) {
  await setControl("url", "", { input: true });
  await setControl("hookBrowserToggle", original.hookBrowser === true);
  await waitForBackendSetting(
    "hookBrowser",
    original.hookBrowser === true,
    "the cookie hook was not restored",
  );
  // The saved browser need not be offered on this platform.
  const offered = await browser.execute(
    (choice) =>
      [...document.getElementById("browserChoice").options].some(
        (option) => option.value === choice,
      ),
    original.browserChoice,
  );
  if (!offered) return;
  await setControl("browserChoice", original.browserChoice);
  await waitForBackendSetting(
    "browserChoice",
    original.browserChoice,
    "the cookie browser was not restored",
  );
}

async function setGlobalCookies(hookBrowser, browserChoice) {
  const saved = await api("saveSettings", { hookBrowser, browserChoice });
  assert.equal(saved?.ok, true, JSON.stringify(saved));
}

// Records one check and fails the spec when its invariant does not hold.
function check(name, details) {
  const { invariantPassed, ...rest } = details;
  record(name, { ...rest, invariantPassed: invariantPassed === true });
  assert.equal(invariantPassed, true, `${name}: ${JSON.stringify(rest)}`);
}

describe("V5 preview and format cookie choice", () => {
  before(async () => {
    assert.ok(captureLog, "ROSI_E2E_YTDLP_ARGS_LOG is not set");
    await waitForAppReady();
  });

  it("follows the saved setting", async () => {
    await setGlobalCookies(true, "firefox");
    const on = await captureBoth();
    await setGlobalCookies(false, "firefox");
    const off = await captureBoth();
    check("no-argument-follows-global", {
      onBrowsers: on.browsers,
      offBrowsers: off.browsers,
      invariantPassed:
        on.recorded &&
        off.recorded &&
        on.browsers.every((browser) => browser === "firefox") &&
        off.browsers.every((browser) => browser === null),
    });
  });

  it("keeps the saved cookie choice when a preset is named", async () => {
    const preset = { id: "cookie-preset", name: "Cookies", profile: "audio" };
    const presets = (await api("getSettings")).downloadPresets;
    const save = async (downloadPresets) => {
      const saved = await api("saveSettings", { downloadPresets });
      assert.equal(saved?.ok, true, JSON.stringify(saved));
    };
    try {
      await save([preset]);
      await setGlobalCookies(true, "firefox");
      const on = await captureBoth({ presetId: preset.id });
      await setGlobalCookies(false, "firefox");
      const off = await captureBoth({ presetId: preset.id });
      check("preset-lookup-keeps-saved-cookies", {
        onBrowsers: on.browsers,
        offBrowsers: off.browsers,
        invariantPassed:
          on.recorded &&
          off.recorded &&
          on.browsers.every((browser) => browser === "firefox") &&
          off.browsers.every((browser) => browser === null),
      });
    } finally {
      await save(presets);
    }
  });

  it("applies the Windows browser rule to a saved browser", async () => {
    await setGlobalCookies(true, "chrome");
    const { platform } = await api("getAppInfo");
    const expected = platform === "win32" ? "firefox" : "chrome";
    const { calls, recorded, browsers } = await captureBoth();
    check("windows-coerces-preview-browser", {
      platform,
      expected,
      formatsBrowser: browsers[0],
      previewBrowser: browsers[1],
      calls,
      invariantPassed:
        recorded && browsers.every((browser) => browser === expected),
    });
  });

  it("applies the Windows browser rule to the resolved download request", async () => {
    await setGlobalCookies(false, "firefox");
    const { platform } = await api("getAppInfo");
    const expected = platform === "win32" ? "firefox" : "chrome";
    const resolved = await api("resolveDownloadOptions", {
      url: URL_UNDER_TEST,
      hookBrowser: true,
      browserChoice: "chrome",
    });
    const data = resolved?.data ?? null;
    check("windows-coerces-request-browser", {
      platform,
      expected,
      resolvedOk: resolved?.ok === true,
      resolvedBrowser: data?.browserChoice ?? null,
      resolvedHookBrowser: data?.hookBrowser ?? null,
      invariantPassed:
        resolved?.ok === true &&
        data?.browserChoice === expected &&
        data?.hookBrowser === true,
    });
  });

  it("records the yt-dlp arguments with the proxy value redacted", async () => {
    await setGlobalCookies(false, "firefox");
    const preview = await captureCall(
      "get_video_info",
      lookUpVideo,
      URL_UNDER_TEST,
    );
    const proxyIndex = preview.args ? preview.args.indexOf("--proxy") : -1;
    const proxyValue =
      proxyIndex === -1 ? null : (preview.args[proxyIndex + 1] ?? null);
    check("log-redacts-proxy", {
      preview,
      proxyValue,
      invariantPassed:
        preview.count === 1 && proxyIndex !== -1 && proxyValue === "<redacted>",
    });
  });

  // H2.1-H2.2. WebDriver assertion only: run.mjs counts only the A7
  // observations above. A refused disable must invalidate the old preview
  // immediately and must not auto-preview with the stored cookies.
  it("does not auto-preview after a failed cookie disable", async () => {
    const original = await api("getSettings");
    const originalHook = original.hookBrowser === true;
    const originalBrowser = original.browserChoice ?? "firefox";
    try {
      await setControl("hookBrowserToggle", true);
      await setControl("browserChoice", "firefox");
      await waitForBackendSetting(
        "hookBrowser",
        true,
        "the cookie hook did not turn on before the failed-disable case",
      );
      await waitForBackendSetting(
        "browserChoice",
        "firefox",
        "the cookie browser did not save before the failed-disable case",
      );

      await setControl("url", URL_UNDER_TEST, { input: true });
      // Let the URL's own automatic preview settle, then start from an empty
      // capture log so only the failed toggle can add a lookup.
      await browser.pause(1_200);
      await waitFor(
        () =>
          !document.getElementById("previewBtn").classList.contains("loading"),
        "the URL's automatic preview did not settle",
        15_000,
      );
      clearCaptures();

      await browser.execute(() => {
        const bridge = window.__ROSI_E2E__.api;
        window.__previewCookieSave = {
          original: bridge.updateSettings,
          calls: 0,
        };
        const state = window.__previewCookieSave;
        bridge.updateSettings = () => {
          state.calls += 1;
          return Promise.resolve({
            ok: false,
            error: {
              code: "INTERNAL_ERROR",
              message: "forced cookie disable failure",
            },
          });
        };
        const toggle = document.getElementById("hookBrowserToggle");
        toggle.checked = false;
        toggle.dispatchEvent(new Event("change", { bubbles: true }));
      });
      await browser.waitUntil(
        async () =>
          (await browser.execute(() => window.__previewCookieSave.calls)) >= 1,
        {
          timeout: 15_000,
          interval: 100,
          timeoutMsg: "the cookie disable never reached a settings save",
        },
      );
      // More than the debounce and the invalidate reschedule window.
      await browser.pause(1_200);
      const previews = readCaptures().filter(
        (entry) => entry.command === "get_video_info",
      );
      assert.deepEqual(
        previews,
        [],
        `a failed disable auto-previewed with the stored cookies: ${JSON.stringify(previews)}`,
      );
    } finally {
      await browser.execute(() => {
        const state = window.__previewCookieSave;
        if (!state) return;
        window.__ROSI_E2E__.api.updateSettings = state.original;
        delete window.__previewCookieSave;
      });
      await browser.execute(() => {
        const input = document.getElementById("url");
        input.value = "";
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await setControl("hookBrowserToggle", originalHook);
      await waitForBackendSetting(
        "hookBrowser",
        originalHook,
        "the cookie hook was not restored after the failed-disable case",
      );
      const choiceRestored = await browser.execute((choice) => {
        const select = document.getElementById("browserChoice");
        if (![...select.options].some((option) => option.value === choice)) {
          return false;
        }
        select.value = choice;
        select.dispatchEvent(new Event("change", { bubbles: true }));
        return true;
      }, originalBrowser);
      if (choiceRestored) {
        await waitForBackendSetting(
          "browserChoice",
          originalBrowser,
          "the cookie browser was not restored after the failed-disable case",
        );
      }
    }
  });

  // T1. The ticket taken by the click names the edit made just before it.
  it("sends no cookie when Preview is clicked right after cookies are turned off", async () => {
    const url = `${URL_UNDER_TEST}&same-turn=1`;
    const original = await api("getSettings");
    const cookiesSent = () =>
      readCaptures()
        .filter((entry) => entry.args.at(-1) === url)
        .map((entry) => cookieBrowser(entry.args));
    const lookedUp = async () => {
      await browser.waitUntil(() => cookiesSent().length > 0, {
        timeout: 15_000,
        interval: 100,
        timeoutMsg: "no preview lookup reached yt-dlp",
      });
      await previewSettled("the preview lookup did not settle");
    };
    try {
      await setControl("hookBrowserToggle", true);
      await setControl("browserChoice", "firefox");
      await waitForBackendSetting("hookBrowser", true, "cookies stayed off");
      await waitForBackendSetting(
        "browserChoice",
        "firefox",
        "the cookie browser did not save",
      );
      clearCaptures();
      await setControl("url", url, { input: true });
      await lookedUp();
      const before = cookiesSent();

      clearCaptures();
      await browser.execute(() => {
        const toggle = document.getElementById("hookBrowserToggle");
        toggle.checked = false;
        toggle.dispatchEvent(new Event("change", { bubbles: true }));
        document.getElementById("previewBtn").click();
      });
      await lookedUp();
      const after = cookiesSent();
      checkRenderer("same-turn-cookie-disable", {
        before,
        after,
        invariantPassed:
          before.every((browser) => browser === "firefox") &&
          after.every((browser) => browser === null),
      });
    } finally {
      await restoreCookieControls(original);
    }
  });

  // T2-T4. The fixture stands in for yt-dlp, so these lookups succeed and are
  // stored. A changed fixture title shows whether a lookup ran again.
  it("shows a stored preview at once, refreshes on Preview and drops it on a cookie change", async () => {
    const fixture = path.join(dataDir, "e2e-metadata-fixture.json");
    const answer = (title) =>
      fs.writeFileSync(fixture, JSON.stringify({ title }));
    const stored = `${URL_UNDER_TEST}&stored=1&rosi-e2e-metadata-fixture=1`;
    const other = `${URL_UNDER_TEST}&stored=2&rosi-e2e-metadata-fixture=1`;
    const original = await api("getSettings");
    try {
      await setControl("hookBrowserToggle", false);
      await waitForBackendSetting("hookBrowser", false, "cookies stayed on");
      answer("first answer");
      await setControl("url", stored, { input: true });
      await waitForPreviewTitle("first answer");
      answer("other video");
      await setControl("url", other, { input: true });
      await waitForPreviewTitle("other video");

      answer("second answer");
      await setControl("url", stored, { input: true });
      await waitForPreviewTitle("first answer");
      // Past the typing delay, so a deferred lookup would have answered.
      await browser.pause(1_200);
      const repeated = await previewCard();

      await clickById("previewBtn");
      await waitForPreviewTitle("second answer");

      answer("answer with cookies");
      const droppedAtOnce = await browser.execute(() => {
        const toggle = document.getElementById("hookBrowserToggle");
        toggle.checked = true;
        toggle.dispatchEvent(new Event("change", { bubbles: true }));
        return !document
          .getElementById("preview-card")
          .classList.contains("visible");
      });
      await waitForPreviewTitle("answer with cookies");
      checkRenderer("cached-preview-shown-at-once", {
        repeated,
        droppedAtOnce,
        invariantPassed:
          repeated.visible &&
          !repeated.loading &&
          repeated.title === "first answer" &&
          droppedAtOnce,
      });
    } finally {
      fs.rmSync(fixture, { force: true });
      await restoreCookieControls(original);
    }
  });
});
