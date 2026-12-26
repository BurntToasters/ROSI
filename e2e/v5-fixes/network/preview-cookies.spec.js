import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { browser } from "@wdio/globals";
import { api, waitForAppReady } from "../../helpers/app-bridge.js";
import {
  clickById,
  clickModalButton,
  waitForModal,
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

  it("does not restart a withdrawn preview when a delayed proxy save finishes", async () => {
    const original = await api("getSettings");
    const save = path.join(dataDir, "e2e-settings-save.json");
    const results = [];
    try {
      for (const close of ["previewBtn", "previewClose"]) {
        const proxy =
          "http://proxy.example.invalid:" +
          (close === "previewBtn" ? "8080" : "8081");
        const url = URL_UNDER_TEST + "&withdraw=" + close;
        clearCaptures();
        fs.writeFileSync(save, JSON.stringify({ delayMs: 1500 }));
        const loading = await browser.execute(
          (url, proxy, close) => {
            const input = document.getElementById("url");
            input.value = url;
            input.dispatchEvent(new Event("input", { bubbles: true }));
            const route = document.getElementById("upstreamProxyInput");
            route.value = proxy;
            route.dispatchEvent(new Event("change", { bubbles: true }));
            const preview = document.getElementById("previewBtn");
            preview.click();
            const busy = preview.classList.contains("loading");
            document.getElementById(close).click();
            return busy;
          },
          url,
          proxy,
          close,
        );
        await waitForBackendSetting(
          "upstreamProxy",
          proxy,
          "the delayed proxy save did not settle",
        );
        await browser.pause(900);
        const withdrawn = await previewCard();
        const unwanted = readCaptures().filter(
          (entry) => entry.args.at(-1) === url,
        ).length;
        await clickById("previewBtn");
        await previewSettled("manual retry did not settle");
        const retries = readCaptures().filter(
          (entry) => entry.args.at(-1) === url,
        ).length;
        results.push({ close, loading, withdrawn, unwanted, retries });
      }
      checkRenderer("withdraw-during-proxy-save", {
        results,
        invariantPassed: results.every(
          ({ loading, withdrawn, unwanted, retries }) =>
            loading &&
            !withdrawn.visible &&
            !withdrawn.loading &&
            unwanted === 0 &&
            retries === 1,
        ),
      });
    } finally {
      fs.rmSync(save, { force: true });
      await setControl("url", "", { input: true });
      await setControl("upstreamProxyInput", original.upstreamProxy);
      await waitForBackendSetting(
        "upstreamProxy",
        original.upstreamProxy,
        "proxy restore failed",
      );
    }
  });

  it("coalesces cache probes while the user types through a pending save", async () => {
    const fixture = path.join(dataDir, "e2e-metadata-fixture.json");
    const save = path.join(dataDir, "e2e-settings-save.json");
    const final =
      URL_UNDER_TEST + "&rosi-e2e-metadata-fixture=1&query=" + "x".repeat(100);
    const original = await api("getSettings");
    fs.writeFileSync(fixture, JSON.stringify({ title: "Final target" }));
    fs.writeFileSync(save, JSON.stringify({ delayMs: 1200 }));
    try {
      await browser.execute((target) => {
        const bridge = window.__ROSI_E2E__.api;
        const state = (window.__probeStats = {
          calls: [],
          active: 0,
          peak: 0,
          original: bridge.lookUpVideo,
        });
        bridge.lookUpVideo = async (request) => {
          if (request.cache !== "only") return state.original(request);
          state.calls.push(request.url);
          state.peak = Math.max(state.peak, ++state.active);
          try {
            return await state.original(request);
          } finally {
            state.active--;
          }
        };
        document.getElementById("notificationsToggle").click();
        const input = document.getElementById("url");
        for (
          let length = target.length - 100;
          length <= target.length;
          length++
        ) {
          input.value = target.slice(0, length);
          input.dispatchEvent(new Event("input", { bubbles: true }));
        }
      }, final);
      await waitForPreviewTitle("Final target");
      await waitFor(
        () => window.__probeStats.active === 0,
        "cache probe did not settle",
      );
      const { peak, calls } = await browser.execute(() => {
        const { peak, calls } = window.__probeStats;
        return { peak, calls };
      });
      checkRenderer("typing-bounds-cache-probes", {
        peak,
        calls,
        invariantPassed:
          peak === 1 &&
          calls.length <= 2 &&
          calls.every((url) => url === final || url === final.slice(0, -100)),
      });
    } finally {
      await browser.execute(() => {
        window.__ROSI_E2E__.api.lookUpVideo = window.__probeStats.original;
        delete window.__probeStats;
      });
      await setControl("url", "", { input: true });
      await setControl("notificationsToggle", original.notifications);
      fs.rmSync(save, { force: true });
      fs.rmSync(fixture, { force: true });
    }
  });

  it("drops completed formats with a changed route and keeps batches out of single-link checks", async () => {
    const original = await api("getSettings");
    const url = URL_UNDER_TEST + "&rosi-e2e-protocol-fixture=1";
    const second = URL_UNDER_TEST + "&second=1";
    try {
      await setControl("askDownloadLocationToggle", false);
      await clickById("profileCustomBtn");
      await waitForBackendSetting(
        "downloadMode",
        "custom",
        "Custom was not selected",
      );
      await setControl("url", url, { input: true });
      const fetch = async () => {
        await clickById("fetchFormatsBtn");
        await waitFor(
          () => !!document.querySelector('#videoFormat option[value="18"]'),
          "combined stream missing",
        );
        await setControl("videoFormat", "18");
      };
      await fetch();
      const proxy = "http://proxy.example.invalid:8082";
      await setControl("upstreamProxyInput", proxy);
      await waitForBackendSetting(
        "upstreamProxy",
        proxy,
        "proxy was not saved",
      );
      await waitFor(
        () =>
          document.getElementById("downloadOutputSummary").dataset.state ===
          "formats",
        "summary retained old stream",
      );
      const cleared = await browser.execute(() =>
        ["audioFormat", "videoFormat"].every((id) => {
          const picker = document.getElementById(id);
          return (
            !picker.disabled &&
            ![...picker.options].some((option) => option.value)
          );
        }),
      );
      await setControl("queueUrlInput", url, { input: true });
      await clickById("addToQueueBtn");
      await browser.waitUntil(async () =>
        (await api("getQueue")).some((row) => row.url === url),
      );
      const request = (await api("getQueue")).find(
        (row) => row.url === url,
      ).request;
      await api("clearQueue");
      const batch = [url, second, url].join(" ");
      await setControl("url", batch, { input: true });
      await waitFor(
        () =>
          document.getElementById("downloadOutputSummary").dataset.state ===
          "batch",
        "a batch still requests single-link format choices",
      );
      const controls = await browser.execute(() => ({
        formats: document.getElementById("fetchFormatsBtn").disabled,
        preview: document.getElementById("previewBtn").disabled,
        state: document.getElementById("downloadOutputSummary").dataset.state,
      }));
      await clickById("downloadBtn");
      await browser.waitUntil(async () => (await api("getQueue")).length === 2);
      const queued = (await api("getQueue")).map((row) => row.url);
      await setControl("url", url, { input: true });
      await fetch();
      checkRenderer("completed-formats-and-batches", {
        controls,
        queued,
        cleared,
        invariantPassed:
          cleared &&
          !request.audioFormat &&
          !request.videoFormat &&
          controls.formats &&
          controls.preview &&
          controls.state === "batch" &&
          queued[0] === url &&
          queued[1] === second,
      });
    } finally {
      await setControl("url", "", { input: true });
      await api("clearQueue");
      await setControl("upstreamProxyInput", original.upstreamProxy);
      await waitForBackendSetting(
        "upstreamProxy",
        original.upstreamProxy,
        "proxy restore failed",
      );
      await api("saveSettings", {
        downloadMode: original.downloadMode,
        askDownloadLocation: original.askDownloadLocation,
      });
    }
  });

  it("reveals the effective preset range, preserves user edits and resets for another URL", async () => {
    const original = await api("getSettings");
    const fixture = path.join(dataDir, "e2e-metadata-fixture.json");
    const preset = {
      id: "ranges",
      name: "Ranges",
      profile: "compatible",
      playlist: { mode: "range", start: 8, end: 9 },
    };
    const url = URL_UNDER_TEST + "&list=abc&rosi-e2e-metadata-fixture=1";
    const write = (title, count) =>
      fs.writeFileSync(
        fixture,
        JSON.stringify({
          title,
          _type: "playlist",
          entries: Array(count).fill({}),
        }),
      );
    const scope = () =>
      browser.execute(() => [
        document.querySelector('input[name="playlist-scope"]:checked').value,
        document.getElementById("playlistRangeStart").value,
        document.getElementById("playlistRangeEnd").value,
      ]);
    try {
      await api("saveSettings", {
        askDownloadLocation: false,
        downloadPresets: [preset],
      });
      await waitFor(
        () =>
          !!document.querySelector(
            '#downloadPresetSelect option[value="ranges"]',
          ),
        "range preset missing",
      );
      await setControl("downloadPresetSelect", preset.id);
      write("Long playlist", 12);
      await browser.execute(() => {
        const bridge = window.__ROSI_E2E__.api;
        window.__realVideo = bridge.lookUpVideo;
        bridge.lookUpVideo = async (request) => {
          if (request.cache === "prefer")
            await new Promise((release) => {
              window.__releasePreview = release;
            });
          return window.__realVideo(request);
        };
      });
      await setControl("url", url, { input: true });
      await waitFor(
        () =>
          window.__releasePreview &&
          document
            .getElementById("downloadOutputSummary")
            .textContent.includes("Playlist entries 8–9"),
        "summary failed to resolve the hidden preset range",
      );
      await browser.execute(() => window.__releasePreview());
      await waitForPreviewTitle("Long playlist");
      const revealed = await scope();
      await setControl("queueUrlInput", url, { input: true });
      await clickById("addToQueueBtn");
      await browser.waitUntil(async () =>
        (await api("getQueue")).some((row) => row.url === url),
      );
      const queued = (await api("getQueue")).find((row) => row.url === url)
        .request.playlist;
      await browser.execute(() => {
        window.__ROSI_E2E__.api.lookUpVideo = window.__realVideo;
        document
          .querySelector('input[name="playlist-scope"][value="current"]')
          .click();
      });
      write("Refreshed playlist", 12);
      await clickById("previewBtn");
      await waitForPreviewTitle("Refreshed playlist");
      const override = await scope();
      await setControl("downloadPresetSelect", "");
      write("Short playlist", 3);
      await setControl("url", url + "&short=1", { input: true });
      await waitForPreviewTitle("Short playlist");
      const short = await scope();
      await setControl("playlistRangeStart", "2", { input: true });
      await setControl("playlistRangeEnd", "3", { input: true });
      write("Truncated playlist", 500);
      await setControl("url", url + "&truncated=1", { input: true });
      await waitForPreviewTitle("Truncated playlist");
      const truncated = await scope();
      checkRenderer("playlist-defaults-and-edits", {
        revealed,
        override,
        short,
        truncated,
        queued,
        invariantPassed:
          revealed.join() === "range,8,9" &&
          override.join() === "current,8,9" &&
          short.join() === "current,1,3" &&
          truncated.join() === "current,1,10" &&
          queued.mode === "range" &&
          queued.start === 8 &&
          queued.end === 9,
      });
    } finally {
      await browser.execute(() => {
        if (window.__realVideo)
          window.__ROSI_E2E__.api.lookUpVideo = window.__realVideo;
        delete window.__realVideo;
        delete window.__releasePreview;
      });
      await setControl("url", "", { input: true });
      await api("clearQueue");
      await api("saveSettings", {
        askDownloadLocation: original.askDownloadLocation,
        downloadPresets: original.downloadPresets,
      });
      fs.rmSync(fixture, { force: true });
    }
  });

  it("refreshes the preview and summary on the imported revision", async () => {
    const original = await api("getSettings");
    const fixture = path.join(dataDir, "e2e-metadata-fixture.json");
    const backup = path.join(dataDir, "import-lookup.json");
    const seam = path.join(dataDir, "e2e-settings-dialog.json");
    const delayEvent = path.join(dataDir, "e2e-delay-settings-event");
    const url = URL_UNDER_TEST + "&import=1&rosi-e2e-metadata-fixture=1";
    const observations = [];
    try {
      fs.writeFileSync(fixture, JSON.stringify({ title: "Before import" }));
      await setControl("url", url, { input: true });
      await waitForPreviewTitle("Before import");
      for (const [profile, proxy] of [
        ["audio", "http://proxy.example.invalid:8083"],
        ["compatible", ""],
      ]) {
        const title = "Imported " + profile;
        const replyFirst = profile === "compatible";
        fs.writeFileSync(fixture, JSON.stringify({ title }));
        fs.writeFileSync(
          backup,
          JSON.stringify({
            ...original,
            firstLaunch: false,
            askDownloadLocation: false,
            downloadMode: profile,
            audioOnly: profile === "audio",
            upstreamProxy: proxy,
          }),
        );
        fs.writeFileSync(seam, JSON.stringify({ path: backup }));
        await clickById("importSettingsBtn");
        await waitForModal("Import Settings");
        if (replyFirst) fs.writeFileSync(delayEvent, "1");
        await clickModalButton("Import");
        await waitForPreviewTitle(title);
        await waitFor(
          (mode) =>
            document.getElementById("downloadOutputSummary").dataset.profile ===
            mode,
          "the imported profile was not described",
          10_000,
          profile,
        );
        await browser.pause(750);
        const card = await previewCard();
        observations.push({
          profile,
          replyFirst,
          card,
          eventDelayUsed: !fs.existsSync(delayEvent),
          expected: title,
        });
      }
      checkRenderer("import-on-adopted-revision", {
        observations,
        invariantPassed: observations.every(
          ({ card, expected, eventDelayUsed }) =>
            card.visible && card.title === expected && eventDelayUsed,
        ),
      });
    } finally {
      await setControl("url", "", { input: true });
      for (const file of [fixture, backup, seam, delayEvent])
        fs.rmSync(file, { force: true });
      const { askDownloadLocation, downloadMode, upstreamProxy } = original;
      await api("saveSettings", {
        askDownloadLocation,
        downloadMode,
        upstreamProxy,
      });
    }
  });
});
