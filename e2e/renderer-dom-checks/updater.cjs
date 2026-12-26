const {
  audioFormat,
  formatList,
  videoFormat,
} = require("./format-fixtures.cjs");
const fs = require("fs");
const path = require("node:path");
const ts = require(
  path.join(path.resolve(__dirname, "../.."), "node_modules/typescript"),
);
const { JSDOM, VirtualConsole } = require(
  path.join(path.resolve(__dirname, "../.."), "node_modules/jsdom"),
);
const root = path.resolve(__dirname, "../..");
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
s.advancedOptions = true;
const ok = (data) => Promise.resolve({ ok: true, data });
const api = new Proxy(
  {
    getSettings: () => Promise.resolve(s),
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
    lookUpVideo: () => ok(null),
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

// Renderer-side updater checks. The updater engine lives in Rust
// (src-tauri/src/updater.rs) and is covered by the real-app scenarios in
// e2e/v5-fixes/updater-engine. Here the Tauri IPC layer is a fake: commands
// are recorded, and updater-status events are emitted by the test, so only
// what the renderer does with each answer and event is checked.
const { createTauriShim } = require("./tauri-shim.cjs");
const shim = createTauriShim();
const { invocations, emit, externals } = shim;
const load = require("./load-renderer.cjs").createRendererLoader(
  w,
  root,
  ts,
  externals,
  { "api.ts": { api } },
);
for (const m of ["ui", "downloads", "queue", "settings", "updates", "dock"])
  load("modules/" + m + ".ts");
const updater = load("engine/updater-ui.ts");
const { until, turn } = require("./wait.cjs");
const commandsNamed = (name) =>
  invocations.filter((entry) => entry.command === name);
const modalTitle = () => w.document.getElementById("modal-title").textContent;
const modalMessage = () =>
  w.document.getElementById("modal-message").textContent;
const clickModalButton = (label) => {
  const button = [...w.document.querySelectorAll("#modal-buttons button")].find(
    (entry) => entry.textContent.trim() === label,
  );
  button?.click();
  return button;
};

(async () => {
  // Restart Now's settings flush can be held so a manual check can start while
  // the ready prompt's install is still pending.
  let heldRestartFlush = null;
  // A flush that may install answers with the settings ticket.
  const ticket = { clientId: 1, seq: 0, privacyEpoch: 0 };
  const flushSettingsBeforeRestart = () => {
    if (!heldRestartFlush) return Promise.resolve(ticket);
    return heldRestartFlush.promise;
  };
  const holdRestartFlush = () => {
    let release;
    const promise = new Promise((resolve) => {
      release = resolve;
    });
    heldRestartFlush = { promise };
    return (value) => {
      heldRestartFlush = null;
      release(value ? ticket : null);
    };
  };
  updater.setupAutoUpdater(flushSettingsBeforeRestart);
  await turn();

  // E-H7 (Wave 3): a manual check while an update download is active is
  // refused at once. The renderer shows the refusal toast and never starts
  // the manual-check timer, so no "Update Check Timed Out" modal can follow.
  const bodyText = () => w.document.body.textContent;
  const checkButton = w.document.getElementById("checkUpdateBtn");
  const checkInvocationsBefore = commandsNamed("check_for_updates").length;
  updater.showUpdateBanner();
  // The check button's handler is bound by the download bindings, which this
  // harness does not run, so the check is started directly.
  void updater.checkForUpdates();
  await until(
    () => bodyText().includes("An update is already downloading."),
    "the busy refusal toast did not appear",
  );
  const busyRefusal = {
    toastShown: bodyText().includes("An update is already downloading."),
    buttonLoading: checkButton.classList.contains("loading"),
    checkInvocationsAdded:
      commandsNamed("check_for_updates").length - checkInvocationsBefore,
  };
  // The refusal must not open a modal later either. This is a negative
  // window: the manual-check timer is far beyond it, so one second is enough
  // to show that no modal was queued by the refused check.
  await new Promise((resolve) => setTimeout(resolve, 1000));
  busyRefusal.modalActiveAfterWindow =
    w.document.getElementById("app-modal")?.classList.contains("active") ===
    true;
  updater.hideUpdateBanner();

  // E-H7 (Wave 3): a background-origin result never ends the manual check.
  // The manual check's own result (origin "manual") does.
  void updater.checkForUpdates();
  await until(
    () => checkButton.classList.contains("loading"),
    "the manual check did not start",
  );
  // The real engine emits this manual `checking` event before any result.
  emit("updater-status", { status: "checking", origin: "manual" });
  emit("updater-status", {
    status: "not-available",
    version: "5.0.0-beta.2",
    isBeta: false,
    origin: "background",
  });
  await turn();
  const backgroundKeepsManualCheck = {
    buttonLoadingAfterBackground: checkButton.classList.contains("loading"),
  };
  emit("updater-status", {
    status: "not-available",
    version: "5.0.0-beta.2",
    isBeta: false,
    origin: "manual",
  });
  await until(
    () => !checkButton.classList.contains("loading"),
    "the manual result did not end the manual check",
  );
  backgroundKeepsManualCheck.buttonLoadingAfterManual =
    checkButton.classList.contains("loading");
  if (w.document.getElementById("app-modal")?.classList.contains("active")) {
    clickModalButton("OK");
  }

  // A stale command reply must not settle a newer check. Hold the first
  // manual check's reply, simulate the renderer timeout, start a second check,
  // then let the old busy refusal arrive. Without the epoch fence it would
  // clear the second spinner and show its toast.
  const staleReply = shim.holdNext("check_for_updates");
  void updater.checkForUpdates();
  await turn();
  updater.finishManualUpdateCheck();
  void updater.checkForUpdates();
  await turn();
  staleReply.release({
    reason: "busy",
    message: "Another update action is running.",
  });
  await turn();
  await turn();
  const oldReplyFenced = {
    buttonLoadingAfterOldReply: checkButton.classList.contains("loading"),
    toastShown: bodyText().includes("Another update action is running."),
  };
  updater.finishManualUpdateCheck();

  // Channel change: the renderer forwards the channel; Rust saves and revalidates it.
  updater.notifyUpdateChannelChanged("auto");
  await until(
    () => commandsNamed("set_update_channel").length > 0,
    "the channel change was not forwarded",
  );
  const channelForwarded = commandsNamed("set_update_channel").some(
    (entry) => entry.args?.channel === "auto",
  );

  // Two candidates in a row: the first prompt is retired by the second.
  emit("updater-status", {
    status: "available",
    candidateId: 1,
    version: "6.0.0",
    releaseNotes: null,
    isBeta: false,
    manualInstall: false,
  });
  await until(
    () => modalMessage().includes("v6.0.0"),
    "the first candidate prompt did not appear",
  );
  const firstPrompt = modalMessage();
  const oldPromptButton = [
    ...w.document.querySelectorAll("#modal-buttons button"),
  ].find((entry) => entry.textContent.trim() === "Download & Install");
  emit("updater-status", {
    status: "available",
    candidateId: 2,
    version: "7.0.0-beta.1",
    releaseNotes: null,
    isBeta: true,
    manualInstall: false,
  });
  await until(
    () => modalMessage().includes("v7.0.0-beta.1"),
    "the second candidate prompt did not replace the first",
  );
  const activePromptAfterSecondCheck = modalMessage();
  if (!oldPromptButton) {
    throw new Error(
      "the first candidate prompt had no Download & Install button to test",
    );
  }
  const oldPromptStillConnected = oldPromptButton.isConnected;

  // The superseded prompt must not start a download for candidate 1.
  oldPromptButton.click();
  // A stale click starts nothing, so there is no state to poll. One turn lets
  // any download call it would have made run.
  await turn();
  const downloadCallsAfterStale = commandsNamed("download_update").map(
    (entry) => entry.args?.candidateId,
  );

  // Downloaded candidate 2 is the only one offered for install.
  clickModalButton("Later");
  emit("updater-status", {
    status: "downloaded",
    candidateId: 2,
    version: "7.0.0-beta.1",
  });
  await until(
    () => modalTitle() === "Update Ready!",
    "the ready prompt did not appear",
  );
  const readyPromptTitle = modalTitle();
  clickModalButton("Restart Now");
  await until(
    () => commandsNamed("install_update").length > 0,
    "Restart Now did not call install_update",
  );
  // A second call, if one were made, would follow in the same chain.
  await turn();
  const installCalls = commandsNamed("install_update").map(
    (entry) => entry.args?.candidateId,
  );

  // M1: Restart Now's flush can outlive the ready prompt. A manual check (the
  // macOS menu uses the same path as the Check button) retires the candidate
  // while the flush is pending; its later success must not install that
  // retired identity.
  emit("updater-status", {
    status: "downloaded",
    candidateId: 3,
    version: "7.1.0",
  });
  await until(
    () => modalTitle() === "Update Ready!",
    "the replacement ready prompt did not appear",
  );
  const installCallsBeforeFlushRace = commandsNamed("install_update").length;
  const releaseFlush = holdRestartFlush();
  clickModalButton("Restart Now");
  await turn();
  void updater.checkForUpdates();
  await until(
    () => checkButton.classList.contains("loading"),
    "the manual check did not start during the flush",
  );
  emit("updater-status", { status: "checking", origin: "manual" });
  await turn();
  releaseFlush(true);
  await turn();
  await turn();
  const restartAfterRetiredCheck = {
    installCallsAdded:
      commandsNamed("install_update").length - installCallsBeforeFlushRace,
  };
  // The check reports the still pending candidate; restart is offered again
  // only after the user asks for it.
  emit("updater-status", {
    status: "downloaded",
    candidateId: 3,
    version: "7.1.0",
  });
  await until(
    () => modalTitle() === "Update Ready!",
    "the reused candidate prompt did not return",
  );
  restartAfterRetiredCheck.buttonLoading =
    checkButton.classList.contains("loading");
  clickModalButton("Later");

  // M1: native reuses a downloaded candidate id, so a `downloaded` event for
  // the same pending candidate can be reissued while the retired prompt's
  // flush is still pending. The reissued prompt is dismissed with Later before
  // that flush resolves: the retired Restart Now must install nothing, and the
  // stale action must not reopen the prompt.
  emit("updater-status", {
    status: "downloaded",
    candidateId: 3,
    version: "7.1.0",
  });
  await until(
    () => modalTitle() === "Update Ready!",
    "the reissue race prompt did not appear",
  );
  const installCallsBeforeReissue = commandsNamed("install_update").length;
  const releaseReissuedFlush = holdRestartFlush();
  clickModalButton("Restart Now");
  await turn();
  void updater.checkForUpdates();
  await until(
    () => checkButton.classList.contains("loading"),
    "the reissue check did not start during the flush",
  );
  emit("updater-status", { status: "checking", origin: "manual" });
  await turn();
  // The same candidate id is downloaded again, opening a new ready prompt
  // before the first prompt's flush resolves.
  emit("updater-status", {
    status: "downloaded",
    candidateId: 3,
    version: "7.1.0",
  });
  await until(
    () => modalTitle() === "Update Ready!",
    "the reissued ready prompt did not appear",
  );
  const reissuedPromptShown = modalMessage().includes("7.1.0");
  clickModalButton("Later");
  await until(
    () =>
      w.document.getElementById("app-modal")?.classList.contains("active") ===
      false,
    "the reissued ready prompt did not close after Later",
  );
  releaseReissuedFlush(true);
  await turn();
  await turn();
  const restartAfterReissuedCandidate = {
    reissuedPromptShown,
    installCallsAdded:
      commandsNamed("install_update").length - installCallsBeforeReissue,
    modalActiveAfterRelease:
      w.document.getElementById("app-modal")?.classList.contains("active") ===
      true,
  };

  // M1: a manual check accepted just before BeginInstall bumps the native
  // generation is settled by Rust with one busy feed outcome. The install owns
  // the UI, so that outcome must not open an error prompt or leave the check
  // loading until the 105 s failsafe.
  emit("updater-status", {
    status: "downloaded",
    candidateId: 4,
    version: "7.2.0",
  });
  await until(
    () => modalTitle() === "Update Ready!",
    "the install-race prompt did not appear",
  );
  const heldInstall = shim.holdNext("install_update");
  const installCallsBeforeSupersede = commandsNamed("install_update").length;
  clickModalButton("Restart Now");
  await until(
    () => commandsNamed("install_update").length > installCallsBeforeSupersede,
    "the held install was not dispatched",
  );
  void updater.checkForUpdates();
  await until(
    () => checkButton.classList.contains("loading"),
    "the install supersede check did not start",
  );
  emit("updater-status", { status: "checking", origin: "manual" });
  emit("updater-status", {
    status: "error",
    message: "Another update action is running. Check again when it finishes.",
    kind: "feed",
    origin: "manual",
  });
  await turn();
  const installSupersede = {
    buttonLoading: checkButton.classList.contains("loading"),
    modalActive:
      w.document.getElementById("app-modal")?.classList.contains("active") ===
      true,
  };
  heldInstall.release(undefined);
  await turn();

  // M1: a download can begin just after a manual check is accepted. Rust
  // settles that check before it fences the generation; the outcome must not
  // close the banner of the download that now owns the UI.
  void updater.checkForUpdates();
  await until(
    () => checkButton.classList.contains("loading"),
    "the download supersede check did not start",
  );
  updater.showUpdateBanner();
  emit("updater-status", { status: "checking", origin: "manual" });
  emit("updater-status", {
    status: "error",
    message: "Another update action is running. Check again when it finishes.",
    kind: "feed",
    origin: "manual",
  });
  await turn();
  const downloadSupersede = {
    buttonLoading: checkButton.classList.contains("loading"),
    bannerActive: w.document
      .getElementById("update-banner")
      .classList.contains("active"),
    modalActive:
      w.document.getElementById("app-modal")?.classList.contains("active") ===
      true,
  };
  updater.hideUpdateBanner();
  if (w.document.getElementById("app-modal")?.classList.contains("active")) {
    clickModalButton("OK");
  }

  console.log(
    JSON.stringify(
      {
        busyRefusal,
        backgroundKeepsManualCheck,
        oldReplyFenced,
        channelForwarded,
        firstPrompt,
        activePromptAfterSecondCheck,
        readyPromptTitle,
        firstCandidateId: 1,
        currentCandidateId: 2,
        oldPromptStillConnected,
        downloadCallsAfterStale,
        installCalls,
        restartAfterRetiredCheck,
        restartAfterReissuedCandidate,
        installSupersede,
        downloadSupersede,
      },
      null,
      2,
    ),
  );
  dom.window.close();
})();
