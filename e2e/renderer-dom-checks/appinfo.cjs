// Starts the shipping renderer once per `get_app_info` answer and records what
// a Store, a Flatpak, an ordinary and an unanswered build show.
const fs = require("node:fs");
const path = require("node:path");
const root = path.resolve(__dirname, "../..");
const ts = require(path.join(root, "node_modules/typescript"));
const { JSDOM, VirtualConsole } = require(
  path.join(root, "node_modules/jsdom"),
);
const { createTauriShim } = require("./tauri-shim.cjs");
const { createRendererLoader } = require("./load-renderer.cjs");
const { within, turn } = require("./wait.cjs");

const html = fs
  .readFileSync(path.join(root, "src/index.html"), "utf8")
  .replace(/<script[\s\S]*?<\/script>/gi, "");
const testSource = fs.readFileSync(
  path.join(root, "src/tests/rosiEngine.dom.test.ts"),
  "utf8",
);
const defaults = testSource.slice(
  testSource.indexOf("function defaultSettings()"),
  testSource.indexOf("function buildMockApi"),
);
const ok = (data) => Promise.resolve({ ok: true, data });
const BUILD = {
  version: "5.0.0",
  isBeta: false,
  channel: "github",
  platform: "linux",
  flatpak: false,
  packaged: true,
};

async function start(info, { firstLaunch = false, denoInstalled = true } = {}) {
  const dom = new JSDOM(html, {
    url: "http://localhost",
    runScripts: "outside-only",
    pretendToBeVisual: true,
    virtualConsole: new VirtualConsole(),
  });
  const w = dom.window;
  w.matchMedia = () => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
  });
  w.eval(defaults);
  const settings = {
    ...w.defaultSettings(),
    firstLaunch,
    hookBrowser: true,
    denoReminderDismissed: false,
  };
  const logged = [];
  let denoChecks = 0;
  const api = new Proxy(
    {
      openSettings: () =>
        Promise.resolve({
          settings,
          available: true,
          revision: 1,
          privacyEpoch: 0,
          clientId: 1,
        }),
      getAppInfo: () =>
        info
          ? Promise.resolve(info)
          : Promise.reject(new Error("app info unavailable")),
      checkDenoInstalled: () => {
        denoChecks += 1;
        return Promise.resolve(denoInstalled);
      },
      logError: (message) => logged.push(message),
      getQueue: () => Promise.resolve([]),
      getQueueSnapshot: () =>
        Promise.resolve({
          revision: 0,
          items: [],
          running: false,
          pauseReason: null,
        }),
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
  const shim = createTauriShim();
  let updaterWired = false;
  const events = shim.externals["@tauri-apps/api/event"];
  const listen = events.listen;
  events.listen = (event, handler) => {
    if (event === "updater-status") updaterWired = true;
    return listen(event, handler);
  };
  const load = createRendererLoader(w, root, ts, shim.externals, {
    "api.ts": { api },
  });
  load("rosiEngine.ts");
  await within(
    w.__ROSI_RENDERER_STARTUP_READY__,
    "the renderer did not finish starting",
  );
  await turn();
  const byId = (id) => w.document.getElementById(id);
  const hidden = (element) => element.classList.contains("hidden");
  const version = byId("versionLink");
  if (firstLaunch && !denoInstalled) {
    for (let i = 0; i < 4; i += 1) byId("wizard-next").click();
    await turn();
  }
  const state = {
    gpuOptions: Array.from(byId("gpuType").options, (option) => option.text),
    denoAction: byId("wizard-deno-action").hidden
      ? null
      : byId("wizard-deno-action").textContent,
    modalButtons: Array.from(
      w.document.querySelectorAll("#modal-buttons button"),
      (button) => button.textContent.trim(),
    ),
    version: version.textContent,
    versionHref: version.getAttribute("href"),
    checkButtonDisplay: byId("checkUpdateBtn").style.display,
    startupCheckDisplay: byId("checkUpdatesOnStartupLabel").style.display,
    startupCheckHidden: hidden(byId("checkUpdatesOnStartupLabel")),
    channelHidden: hidden(byId("updateChannelContainer")),
    channelButtonHidden: hidden(byId("showUpdateChannelBtn")),
    wizardUpdateToggleHidden: hidden(
      byId("wizard-auto-updates").closest(".wizard-toggle"),
    ),
    updaterWired,
    cookiesChecked: byId("hookBrowserToggle").checked,
    cookiesDisabled: byId("hookBrowserToggle").disabled,
    browserChoiceHidden: hidden(byId("browserChoiceContainer")),
    flatpakHintHidden: hidden(byId("browserFlatpakHint")),
    denoChecks,
    logged,
  };
  dom.window.close();
  return state;
}

(async () => {
  const store = { ...BUILD, channel: "msstore", platform: "win32" };
  const result = {
    ordinary: await start(BUILD),
    store: await start(store),
    storeWizard: await start(store, { firstLaunch: true }),
    ordinaryWizard: await start(BUILD, { firstLaunch: true }),
    flatpak: await start({ ...BUILD, flatpak: true }),
    failed: await start(null, { denoInstalled: false }),
    failedWizard: await start(null, {
      firstLaunch: true,
      denoInstalled: false,
    }),
    linuxMissing: await start(BUILD, { denoInstalled: false }),
    supportedMissing: await start(store, { denoInstalled: false }),
  };
  console.log(JSON.stringify(result, null, 2));
  process.exit(0);
})();
