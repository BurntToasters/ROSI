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
const previewCalls = [];
let cancelVideoInfoCalls = 0;
const ok = (data) => Promise.resolve({ ok: true, data });
const previewResolutions = new Map();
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
    saveSettings: (v) => ok(v),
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
    lookUpFormats: () =>
      ok(formatList([videoFormat("137", "1920x1080"), audioFormat("140")])),
    lookUpVideo: ({ url, cache }) => {
      // Nothing is stored, so the cache-only read answers at once without data.
      if (cache === "only") return ok(null);
      previewCalls.push(url);
      return new Promise((r) => {
        previewResolutions.set(url, r);
      });
    },
    cancelVideoInfo: () => {
      cancelVideoInfoCalls += 1;
    },
    describeSubmission: () =>
      ok({ request: { profile: "compatible" }, needsFormat: false }),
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
const load = require("./load-renderer.cjs").createRendererLoader(
  w,
  root,
  ts,
  createTauriShim().externals,
  { "api.ts": { api } },
);
for (const m of ["ui", "downloads", "queue", "settings", "updates", "dock"])
  load("modules/" + m + ".ts");
load("rosiEngine.ts");
const { previewController } = load("engine/preview-controller.ts");
const { until, within } = require("./wait.cjs");
(async () => {
  await within(
    w.__ROSI_RENDERER_STARTUP_READY__,
    "the renderer did not finish starting",
  );

  const input = w.document.getElementById("url");
  input.value = "https://example.com/a";
  input.dispatchEvent(new w.Event("input", { bubbles: true }));
  await until(
    () => previewCalls.includes("https://example.com/a"),
    "the preview for A was not requested",
  );
  input.value = "https://example.com/b";
  input.dispatchEvent(new w.Event("input", { bubbles: true }));
  // Changing the URL cancels A's lookup and does not park B behind it. B's
  // debounce fires and its lookup is requested while A has not settled.
  await until(
    () => previewCalls.includes("https://example.com/b"),
    "the preview for B waited behind the in-flight preview for A",
  );
  const cancelCallsAtBRequest = cancelVideoInfoCalls;
  const parkedBehindA = previewController.pendingPreviewUrl;
  previewResolutions.get("https://example.com/b")?.({
    ok: true,
    data: { info: { title: "B", isPlaylist: false }, cached: false },
  });
  await until(
    () =>
      w.document.getElementById("preview-title").textContent === "B" &&
      !w.document.getElementById("previewBtn").classList.contains("loading"),
    "the preview for B was not shown",
  );
  // A settles late. Its reply is stale and must not overwrite B's preview or
  // clear B's loading state.
  previewResolutions.get("https://example.com/a")?.({
    ok: true,
    data: { info: { title: "A", isPlaylist: false }, cached: false },
  });
  // A stale reply has no state to poll for, so one turn lets it run.
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  console.log(
    JSON.stringify(
      {
        previewCalls,
        cancelVideoInfoCalls,
        cancelCallsAtBRequest,
        parkedBehindA,
        input: input.value,
        previewVisible: w.document
          .getElementById("preview-card")
          .classList.contains("visible"),
        previewTitle: w.document.getElementById("preview-title").textContent,
        buttonLoading: w.document
          .getElementById("previewBtn")
          .classList.contains("loading"),
      },
      null,
      2,
    ),
  );
  dom.window.close();
})();
