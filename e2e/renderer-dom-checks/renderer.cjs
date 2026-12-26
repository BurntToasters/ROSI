const {
  audioFormat,
  formatList,
  videoFormat,
} = require("./format-fixtures.cjs");
const fs = require("fs");
const path = require("node:path");
const root = path.resolve(__dirname, "../..");
const ts = require(path.join(root, "node_modules/typescript"));
const { JSDOM, VirtualConsole } = require(
  path.join(root, "node_modules/jsdom"),
);
const errors = [];
const vc = new VirtualConsole();
vc.on("jsdomError", (e) => errors.push(e.message));
const html = fs
  .readFileSync(root + "/src/index.html", "utf8")
  .replace(/<script[\s\S]*?<\/script>/gi, "");
const dom = new JSDOM(html, {
  url: "http://localhost",
  runScripts: "outside-only",
  pretendToBeVisual: true,
  virtualConsole: vc,
});
const w = dom.window;
Object.defineProperty(w.HTMLElement.prototype, "offsetParent", {
  get() {
    return this.parentElement;
  },
});
Object.defineProperty(w.HTMLElement.prototype, "inert", {
  configurable: true,
  get() {
    return this.hasAttribute("inert");
  },
  set(value) {
    if (value) this.setAttribute("inert", "");
    else this.removeAttribute("inert");
  },
});
w.matchMedia = () => ({
  matches: false,
  addEventListener() {},
  removeEventListener() {},
});
const testSource = fs.readFileSync(
  root + "/src/tests/rosiEngine.dom.test.ts",
  "utf8",
);
const defaults = testSource.slice(
  testSource.indexOf("function defaultSettings()"),
  testSource.indexOf("function buildMockApi"),
);
w.eval(defaults);
const s = w.defaultSettings();
s.downloadFolder = "/tmp/downloads";
s.downloadMode = "custom";
s.advancedOptions = true;
s.downloadPresets = [
  {
    id: "saved-custom",
    name: "Saved custom",
    profile: "custom",
    bestQuality: false,
    audioOnly: false,
    audioFormat: "mp3",
    convertEnabled: false,
    convertFormat: "mp4",
    keepOriginalAfterConvert: true,
    gpuAcceleration: false,
    gpuType: "auto",
    writeSubtitles: false,
    subtitleLangs: "en",
    embedThumbnail: false,
    embedMetadata: false,
    sponsorblockRemove: false,
    videoFormat: "88",
    audioFormatId: "89",
  },
];
// Submissions as sent, and the replies the harness still holds.
const submissions = [];
const submissionReplies = [];
let holdNextSubmission = false;
let getFormatsImpl;
let formatRequests = [];
let cancelFormatsCount = 0;
const ok = (data) => Promise.resolve({ ok: true, data });
getFormatsImpl = () =>
  ok(formatList([videoFormat("137", "1920x1080"), audioFormat("140")]));
// Rust's preset-to-request mapping (settings::preset_to_request_options) for the
// fields this harness uses, so resolvePresetOptions answers like the backend.
function presetRequestFields(preset) {
  return {
    profile: preset.profile,
    bestQuality: preset.bestQuality,
    audioOnly: preset.audioOnly,
    advancedOptions: preset.profile === "custom",
    audioOutputFormat: preset.audioFormat,
    audioFormat: preset.audioFormatId,
    videoFormat: preset.videoFormat,
    convertEnabled: preset.convertEnabled,
    convertFormat: preset.convertFormat,
    keepOriginal: preset.keepOriginalAfterConvert,
    gpuAcceleration: preset.gpuAcceleration,
    gpuType: preset.gpuType,
    writeSubtitles: preset.writeSubtitles,
    subtitleLangs: preset.subtitleLangs,
    embedThumbnail: preset.embedThumbnail,
    embedMetadata: preset.embedMetadata,
    sponsorblockRemove: preset.sponsorblockRemove,
  };
}
// Stands in for the Rust settings authority: one client that applies patches.
let revision = 0;
const snapshot = () => ({
  settings: JSON.parse(JSON.stringify(s)),
  revision: ++revision,
  privacyEpoch: 0,
  available: true,
  clientId: 1,
});
const api = new Proxy(
  {
    getSettings: () => Promise.resolve(s),
    openSettings: () => Promise.resolve(snapshot()),
    updateSettings: (_clientId, seq, change) => {
      Object.assign(s, change.patch);
      return ok({ snapshot: snapshot(), seq, rejected: [], status: "saved" });
    },
    describeSubmission: () =>
      ok({ request: { profile: s.downloadMode }, needsFormat: false }),
    // Apply's URL-less preset resolution, answered like resolve_preset_options.
    resolvePresetOptions: (presetId) => {
      const preset = s.downloadPresets.find((p) => p.id === presetId);
      if (!preset) {
        return Promise.resolve({
          ok: false,
          error: {
            code: "VALIDATION_ERROR",
            message: "presetId does not match a saved preset.",
          },
        });
      }
      return ok({
        url: "",
        outputPath: "/tmp/rosi",
        profile: preset.profile,
        ...presetRequestFields(preset),
        presetId: preset.id,
        presetName: preset.name,
      });
    },
    getAppInfo: () =>
      Promise.resolve({
        version: "5.0.0-beta.2",
        isBeta: true,
        channel: "github",
        platform: "darwin",
        flatpak: false,
        packaged: false,
      }),
    checkDenoInstalled: () => Promise.resolve(true),
    getManualDownload: () => Promise.resolve({
      revision: 0, sessionId: null, requestId: null,
      expectMerge: false, expectConvert: false, progress: null, completion: null,
    }),
    getQueue: () => Promise.resolve([]),
    getQueueSnapshot: () =>
      Promise.resolve({
        revision: 0,
        items: [],
        running: false,
        pauseReason: null,
      }),
    lookUpFormats: ({ url }) => {
      formatRequests.push(url);
      return getFormatsImpl(url);
    },
    cancelFormats: () => {
      cancelFormatsCount++;
    },
    lookUpVideo: () => ok(null),
    submitDownload: (sent) => {
      submissions.push(sent);
      const reply =
        sent.action === "queue"
          ? { status: "queued", added: 1, skipped: 0, rejected: 0 }
          : {
              status: "started",
              sessionId: 1,
              expectMerge: false,
              expectConvert: false,
            };
      if (!holdNextSubmission) return ok(reply);
      holdNextSubmission = false;
      return new Promise((resolve) =>
        submissionReplies.push(() => resolve({ ok: true, data: reply })),
      );
    },
    // Same split as extract_queue_urls for plain http(s) tokens.
    extractQueueUrls: (text) => {
      const urls = [];
      for (const token of String(text).split(/\s+/)) {
        if (/^https?:\/\//.test(token) && !urls.includes(token))
          urls.push(token);
      }
      return ok({ urls, rejected: [], rejectedCount: 0 });
    },
    getDownloadActivity: () => ok({ revision: 1, rows: [] }),
  },
  {
    get: (o, k) =>
      k in o
        ? o[k]
        : String(k).startsWith("on")
          ? () => () => {}
          : () => ok({}),
  },
);
const { createTauriShim } = require("./tauri-shim.cjs");
const tauriShim = createTauriShim();
const emitUpdaterStatus = (event) => tauriShim.emit("updater-status", event);
const load = require("./load-renderer.cjs").createRendererLoader(
  w,
  root,
  ts,
  tauriShim.externals,
  { "api.ts": { api } },
);
const ui = load("modules/ui.ts");
for (const m of ["downloads", "queue", "settings", "updates", "dock"])
  load("modules/" + m + ".ts");
load("rosiEngine.ts");
const { until, turn, nextFrame, within } = require("./wait.cjs");
// A hide timer is 200 ms; a replaced prompt's old timer is cancelled, so there
// is no state that shows it did not fire. This window is the timer plus margin.
const OLD_HIDE_TIMER_WINDOW_MS = 260;
const isActive = (id) =>
  w.document.getElementById(id).classList.contains("active");
const optionValues = (id) =>
  [...w.document.getElementById(id).options].map((o) => o.value);
(async () => {
  await within(
    w.__ROSI_RENDERER_STARTUP_READY__,
    "the renderer did not finish starting",
  );
  w.document.getElementById("settingsBtn").click();
  w.document.getElementById("resetSettings").click();
  await until(() => isActive("app-modal"), "the reset prompt did not open");
  // The frame callback is the last place the prompt moves focus.
  await nextFrame(w);
  const afterOpen = {
    modalActive: w.document
      .getElementById("app-modal")
      .classList.contains("active"),
    sidebarOpen: w.document
      .getElementById("sidebar")
      .classList.contains("open"),
    focus:
      w.document.activeElement.id ||
      w.document.activeElement.textContent.trim(),
    focusedInModal: w.document
      .getElementById("app-modal")
      .contains(w.document.activeElement),
    errors: errors.slice(0, 3),
    errorCount: errors.length,
  };
  w.document
    .getElementById("app-modal")
    .dispatchEvent(
      new w.KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
    );
  await until(() => !isActive("app-modal"), "the reset prompt did not close");
  const afterClose = {
    sidebarOpen: w.document
      .getElementById("sidebar")
      .classList.contains("open"),
    mainAriaHidden: w.document
      .getElementById("main-content")
      .getAttribute("aria-hidden"),
    mainInert: w.document.getElementById("main-content").inert,
  };
  ui.closeSidebar();

  w.document.getElementById("licensesLink").click();
  await until(() => isActive("licenses-overlay"), "licenses did not open");
  await nextFrame(w);
  emitUpdaterStatus({
    status: "available",
    candidateId: 11,
    version: "6.0.0",
  });
  await until(
    () => isActive("app-modal"),
    "the prompt did not open over licenses",
  );
  await nextFrame(w);
  const licensesWithModal = {
    licensesActive: w.document
      .getElementById("licenses-overlay")
      .classList.contains("active"),
    modalActive: w.document
      .getElementById("app-modal")
      .classList.contains("active"),
    focusId: w.document.activeElement.id,
    focusedInModal: w.document
      .getElementById("app-modal")
      .contains(w.document.activeElement),
    mainAriaHidden: w.document
      .getElementById("main-content")
      .getAttribute("aria-hidden"),
    errorCount: errors.length,
  };
  w.document.activeElement.dispatchEvent(
    new w.KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
  );
  await until(
    () => !isActive("app-modal"),
    "the prompt did not close over licenses",
  );
  const modalClosedWithLicenses = {
    licensesActive: w.document
      .getElementById("licenses-overlay")
      .classList.contains("active"),
    modalActive: w.document
      .getElementById("app-modal")
      .classList.contains("active"),
    focusedInLicenses: w.document
      .getElementById("licenses-overlay")
      .contains(w.document.activeElement),
    mainAriaHidden: w.document
      .getElementById("main-content")
      .getAttribute("aria-hidden"),
    mainInert: w.document.getElementById("main-content").inert,
  };
  emitUpdaterStatus({
    status: "available",
    candidateId: 12,
    version: "6.0.1",
  });
  await until(
    () => isActive("app-modal"),
    "the second prompt did not open over licenses",
  );
  await nextFrame(w);
  w.document.getElementById("close-licenses").click();
  const licenseClosedUnderModal = {
    licensesActive: w.document
      .getElementById("licenses-overlay")
      .classList.contains("active"),
    modalActive: w.document
      .getElementById("app-modal")
      .classList.contains("active"),
    focusedInModal: w.document
      .getElementById("app-modal")
      .contains(w.document.activeElement),
    mainAriaHidden: w.document
      .getElementById("main-content")
      .getAttribute("aria-hidden"),
  };
  w.document.activeElement.dispatchEvent(
    new w.KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
  );
  await until(
    () => !isActive("app-modal"),
    "the second prompt did not close after licenses",
  );
  const focusAfterLicenseAndModalClose = {
    focusId: w.document.activeElement.id,
    focusInsideInactiveLicense: w.document
      .getElementById("licenses-overlay")
      .contains(w.document.activeElement),
    mainAriaHidden: w.document
      .getElementById("main-content")
      .getAttribute("aria-hidden"),
  };

  emitUpdaterStatus({
    status: "available",
    candidateId: 13,
    version: "6.0.2",
  });
  await until(() => isActive("app-modal"), "the third prompt did not open");
  await nextFrame(w);
  w.document.querySelector("#modal-buttons button:last-child").click();
  emitUpdaterStatus({
    status: "downloaded",
    candidateId: 14,
    version: "7.0.0",
  });
  await new Promise((resolve) => setTimeout(resolve, OLD_HIDE_TIMER_WINDOW_MS));
  const promptAfterOldHideTimer = {
    modalActive: w.document
      .getElementById("app-modal")
      .classList.contains("active"),
    title: w.document.getElementById("modal-title").textContent,
    focusInsideModal: w.document
      .getElementById("app-modal")
      .contains(w.document.activeElement),
  };
  w.document.querySelector("#modal-buttons button:last-child").click();
  await until(() => !isActive("app-modal"), "the ready prompt did not close");

  const input = w.document.getElementById("url");
  input.value = "https://example.com/a";
  input.dispatchEvent(new w.Event("input", { bubbles: true }));
  w.document.getElementById("fetchFormatsBtn").click();
  await until(
    () => optionValues("videoFormat").includes("137"),
    "the formats for A were not listed",
  );
  w.document.getElementById("videoFormat").value = "137";
  w.document.getElementById("audioFormat").value = "140";
  input.value = "https://example.com/b";
  input.dispatchEvent(new w.Event("input", { bubbles: true }));
  const afterUrlChangeFormats = {
    video: w.document.getElementById("videoFormat").value,
    audio: w.document.getElementById("audioFormat").value,
    videoOptions: [...w.document.getElementById("videoFormat").options].map(
      (o) => o.value,
    ),
    audioOptions: [...w.document.getElementById("audioFormat").options].map(
      (o) => o.value,
    ),
  };

  let resolveFirst;
  let resolveSecond;
  getFormatsImpl = (url) =>
    new Promise((resolve) => {
      if (url.endsWith("/c")) resolveFirst = resolve;
      else resolveSecond = resolve;
    });
  input.value = "https://example.com/c";
  input.dispatchEvent(new w.Event("input", { bubbles: true }));
  w.document.getElementById("fetchFormatsBtn").click();
  await until(
    () => resolveFirst !== undefined,
    "the formats for C were not requested",
  );
  input.value = "https://example.com/d";
  input.dispatchEvent(new w.Event("input", { bubbles: true }));
  w.document.getElementById("fetchFormatsBtn").click();
  await until(
    () => resolveSecond !== undefined,
    "the formats for D were not requested",
  );
  resolveSecond?.({
    ok: true,
    data: formatList([videoFormat("88", "1280x720"), audioFormat("89")]),
  });
  await until(
    () => optionValues("videoFormat").includes("88"),
    "the formats for D were not listed",
  );
  resolveFirst?.({
    ok: true,
    data: formatList([videoFormat("177", "3840x2160"), audioFormat("178")]),
  });
  // The stale reply changes nothing, so there is no state to poll. One turn
  // lets its handler run before the options are read.
  await turn();
  const staleReplyFormats = {
    requests: formatRequests.slice(),
    videoOptions: [...w.document.getElementById("videoFormat").options].map(
      (o) => o.value,
    ),
    audioOptions: [...w.document.getElementById("audioFormat").options].map(
      (o) => o.value,
    ),
    cancelFormatsCount,
    fetchButtonLoading: w.document
      .getElementById("fetchFormatsBtn")
      .classList.contains("loading"),
  };

  const presetSelect = w.document.getElementById("downloadPresetSelect");
  presetSelect.value = "saved-custom";
  presetSelect.dispatchEvent(new w.Event("change", { bubbles: true }));
  w.document.getElementById("applyPresetBtn").click();
  await until(
    () =>
      w.document.getElementById("videoFormat").value === "88" &&
      w.document.getElementById("audioFormat").value === "89",
    "the saved preset was not applied",
  );
  const beforeManualDownload = {
    url: input.value,
    videoFormat: w.document.getElementById("videoFormat").value,
    audioFormat: w.document.getElementById("audioFormat").value,
    videoOptions: [...w.document.getElementById("videoFormat").options].map(
      (o) => o.value,
    ),
    audioOptions: [...w.document.getElementById("audioFormat").options].map(
      (o) => o.value,
    ),
    downloadButtonDisabled: w.document.getElementById("downloadBtn").disabled,
    mainAriaHidden: w.document
      .getElementById("main-content")
      .getAttribute("aria-hidden"),
  };
  holdNextSubmission = true;
  w.document.getElementById("downloadBtn").click();
  await until(
    () => submissionReplies.length >= 1,
    "the download was not submitted",
  );
  input.value = "https://example.com/e";
  input.dispatchEvent(new w.Event("input", { bubbles: true }));
  getFormatsImpl = () =>
    ok(formatList([videoFormat("277", "1920x1080"), audioFormat("278")]));
  w.document.getElementById("fetchFormatsBtn").click();
  await until(
    () => optionValues("videoFormat").includes("277"),
    "the formats for E were not listed",
  );
  w.document.getElementById("videoFormat").value = "277";
  w.document.getElementById("audioFormat").value = "278";
  submissionReplies[0]?.();
  // The rest of the reply path is promise-only; one turn finishes it.
  await turn();
  const downloadSource = submissions[0]?.source;
  const manualSubmission = {
    url: downloadSource?.text,
    videoFormat: downloadSource?.formats?.video,
    audioFormat: downloadSource?.formats?.audio,
    presetOptions: [...presetSelect.options].map((option) => option.value),
    presetValue: presetSelect.value,
    urlValue: input.value,
    downloadButtonDisabled: w.document.getElementById("downloadBtn").disabled,
    formatRequests: formatRequests.slice(),
    toast: w.document.getElementById("toast-container").textContent,
  };

  w.document.getElementById("queueUrlInput").value = "https://example.com/e";
  holdNextSubmission = true;
  w.document.getElementById("addToQueueBtn").click();
  await until(
    () => submissionReplies.length >= 2,
    "the queue add was not submitted",
  );
  input.value = "https://example.com/f";
  input.dispatchEvent(new w.Event("input", { bubbles: true }));
  getFormatsImpl = () =>
    ok(formatList([videoFormat("377", "1920x1080"), audioFormat("378")]));
  w.document.getElementById("fetchFormatsBtn").click();
  await until(
    () => optionValues("videoFormat").includes("377"),
    "the formats for F were not listed",
  );
  w.document.getElementById("videoFormat").value = "377";
  w.document.getElementById("audioFormat").value = "378";
  submissionReplies[1]?.();
  await turn();
  const queuedSubmission = submissions[1]?.source;

  let resolvePresetLookup;
  getFormatsImpl = () =>
    new Promise((resolve) => {
      resolvePresetLookup = resolve;
    });
  input.value = "https://example.com/g";
  input.dispatchEvent(new w.Event("input", { bubbles: true }));
  w.document.getElementById("fetchFormatsBtn").click();
  await until(
    () => resolvePresetLookup !== undefined,
    "the formats for G were not requested",
  );
  w.document.getElementById("applyPresetBtn").click();
  await until(
    () =>
      w.document.getElementById("videoFormat").value === "88" &&
      w.document.getElementById("audioFormat").value === "89",
    "the saved preset was not applied over the pending lookup",
  );
  resolvePresetLookup?.({
    ok: true,
    data: formatList([videoFormat("477", "1920x1080"), audioFormat("478")]),
  });
  // The late reply must change nothing, so there is no state to poll. One turn
  // lets its handler run before the selection is read.
  await turn();
  const presetSurvivesStaleLookup = {
    video: w.document.getElementById("videoFormat").value,
    audio: w.document.getElementById("audioFormat").value,
    videoOptions: [...w.document.getElementById("videoFormat").options].map(
      (o) => o.value,
    ),
    audioOptions: [...w.document.getElementById("audioFormat").options].map(
      (o) => o.value,
    ),
  };

  // Inject the real base and overlay stylesheets, then read the computed
  // stacking of the live elements. jsdom resolves var() and calc() here.
  const liveStyle = w.document.createElement("style");
  liveStyle.textContent = [
    fs.readFileSync(root + "/src/css/01-base.css", "utf8"),
    fs.readFileSync(root + "/src/css/05-overlays.css", "utf8"),
  ].join("\n");
  w.document.head.appendChild(liveStyle);
  const stackingOf = (id) =>
    Number(w.getComputedStyle(w.document.getElementById(id)).zIndex);
  const appModalAboveLicenses =
    Number.isFinite(stackingOf("app-modal")) &&
    Number.isFinite(stackingOf("licenses-overlay")) &&
    stackingOf("app-modal") > stackingOf("licenses-overlay");

  w.document.getElementById("downloadBtn").click();
  // The click starts nothing observable here; one turn lets its promise chain run.
  await turn();
  console.log(
    JSON.stringify(
      {
        afterOpen,
        afterClose,
        licensesWithModal,
        modalClosedWithLicenses,
        licenseClosedUnderModal,
        focusAfterLicenseAndModalClose,
        promptAfterOldHideTimer,
        afterUrlChangeFormats,
        staleReplyFormats,
        beforeManualDownload,
        manualSubmission,
        queuedSubmission,
        presetSurvivesStaleLookup,
        appModalAboveLicenses,
      },
      null,
      2,
    ),
  );
  dom.window.close();
})();
