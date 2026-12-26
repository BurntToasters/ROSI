const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const root = path.resolve(__dirname, "../..");
const artifactPath = path.join(
  root,
  "e2e/artifacts/round3-renderer/renderer-dom-checks.json",
);

function runDiagnostic(name) {
  const scriptPath = path.join(__dirname, `${name}.cjs`);
  const result = spawnSync(process.execPath, [scriptPath], {
    cwd: root,
    encoding: "utf8",
    timeout: 30_000,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(
      `${name} diagnostic failed:\n${result.stderr || result.stdout}`,
    );
  }
  try {
    return JSON.parse(result.stdout);
  } catch (error) {
    throw new Error(
      `${name} diagnostic did not return JSON: ${String(error)}\n${result.stdout}`,
    );
  }
}

const renderer = runDiagnostic("renderer");
const updater = runDiagnostic("updater");
const preview = runDiagnostic("preview");
const appinfo = runDiagnostic("appinfo");
const checks = [];
const guards = [];

function verify(name, condition, details) {
  checks.push({ name, status: condition ? "passed" : "failed", details });
}

verify(
  "overlay-focus-ownership",
  renderer.afterOpen.errorCount === 0 &&
    renderer.afterOpen.modalActive === true &&
    renderer.afterOpen.focusedInModal === true,
  renderer.afterOpen,
);
verify(
  "sidebar-remains-inert-under-modal",
  renderer.afterClose.sidebarOpen &&
    renderer.afterClose.mainAriaHidden === "true",
  renderer.afterClose,
);
verify("app-modal-stacks-above-licenses", renderer.appModalAboveLicenses, {
  appModalAboveLicenses: renderer.appModalAboveLicenses,
});
verify(
  "licenses-suspends-under-modal-and-restores-focus",
  renderer.licensesWithModal.licensesActive &&
    renderer.licensesWithModal.modalActive &&
    renderer.licensesWithModal.focusedInModal &&
    renderer.licensesWithModal.errorCount === 0 &&
    renderer.modalClosedWithLicenses.licensesActive &&
    !renderer.modalClosedWithLicenses.modalActive &&
    renderer.modalClosedWithLicenses.focusedInLicenses &&
    renderer.modalClosedWithLicenses.mainAriaHidden === "true" &&
    renderer.modalClosedWithLicenses.mainInert === true,
  {
    licensesWithModal: renderer.licensesWithModal,
    modalClosedWithLicenses: renderer.modalClosedWithLicenses,
  },
);
verify(
  "closing-license-under-modal-restores-to-visible-underlay",
  !renderer.licenseClosedUnderModal.licensesActive &&
    renderer.licenseClosedUnderModal.modalActive &&
    renderer.licenseClosedUnderModal.focusedInModal &&
    !renderer.focusAfterLicenseAndModalClose.focusInsideInactiveLicense &&
    renderer.focusAfterLicenseAndModalClose.mainAriaHidden === null,
  {
    licenseClosedUnderModal: renderer.licenseClosedUnderModal,
    focusAfterLicenseAndModalClose: renderer.focusAfterLicenseAndModalClose,
  },
);
verify(
  "old-modal-hide-timer-cannot-dismiss-replacement",
  renderer.promptAfterOldHideTimer.modalActive &&
    renderer.promptAfterOldHideTimer.title === "Update Ready!" &&
    renderer.promptAfterOldHideTimer.focusInsideModal,
  renderer.promptAfterOldHideTimer,
);
verify(
  "format-selections-clear-on-url-change",
  renderer.afterUrlChangeFormats.video === "" &&
    renderer.afterUrlChangeFormats.audio === "" &&
    !renderer.afterUrlChangeFormats.videoOptions.includes("137") &&
    !renderer.afterUrlChangeFormats.audioOptions.includes("140"),
  renderer.afterUrlChangeFormats,
);
verify(
  "stale-format-replies-are-ignored",
  renderer.staleReplyFormats.videoOptions.includes("88") &&
    renderer.staleReplyFormats.audioOptions.includes("89") &&
    !renderer.staleReplyFormats.videoOptions.includes("177") &&
    !renderer.staleReplyFormats.audioOptions.includes("178") &&
    renderer.staleReplyFormats.requests.includes("https://example.com/d") &&
    renderer.staleReplyFormats.cancelFormatsCount > 0 &&
    renderer.staleReplyFormats.fetchButtonLoading === false,
  renderer.staleReplyFormats,
);
verify(
  "download-uses-current-url-formats",
  renderer.manualSubmission?.url === "https://example.com/d" &&
    renderer.manualSubmission.videoFormat === "88" &&
    renderer.manualSubmission.audioFormat === "89",
  renderer.manualSubmission,
);
verify(
  "manual-format-snapshot-survives-url-switch-during-save",
  renderer.manualSubmission?.url === "https://example.com/d" &&
    renderer.manualSubmission.videoFormat === "88" &&
    renderer.manualSubmission.audioFormat === "89" &&
    renderer.manualSubmission.urlValue === "https://example.com/e",
  renderer.manualSubmission,
);
verify(
  "queue-format-snapshot-survives-url-switch-during-save",
  renderer.queuedSubmission?.text === "https://example.com/e" &&
    renderer.queuedSubmission.formats.video === "277" &&
    renderer.queuedSubmission.formats.audio === "278",
  renderer.queuedSubmission,
);
verify(
  "explicit-preset-survives-stale-format-reply",
  renderer.presetSurvivesStaleLookup.video === "88" &&
    renderer.presetSurvivesStaleLookup.audio === "89" &&
    !renderer.presetSurvivesStaleLookup.videoOptions.includes("477") &&
    !renderer.presetSurvivesStaleLookup.audioOptions.includes("478"),
  renderer.presetSurvivesStaleLookup,
);
verify("previous-channel-reaches-updater", updater.channelForwarded === true, {
  channelForwarded: updater.channelForwarded,
});
verify(
  "updater-prompt-retires-and-binds-candidate",
  updater.activePromptAfterSecondCheck.includes("7.0.0-beta.1") &&
    updater.readyPromptTitle === "Update Ready!" &&
    updater.installCalls[0] !== updater.firstCandidateId &&
    updater.oldPromptStillConnected === false &&
    updater.downloadCallsAfterStale.length === 0 &&
    updater.installCalls.length === 1 &&
    updater.installCalls[0] === updater.currentCandidateId,
  updater,
);
// E-H7 guards. They gate the run through the exit status, not the check list,
// because the gate's renderer check count (scripts/e2e/runners/renderer-dom-checks.js)
// is fixed at the 15 checks above. A failed guard makes run.cjs exit nonzero.
// E-H7: a manual check during an update download is refused at once, with no
// loading state and no modal (the manual-check timeout never gets a chance to open).
guards.push({
  name: "updater-busy-refusal-immediate",
  status:
    updater.busyRefusal.toastShown &&
    updater.busyRefusal.buttonLoading === false &&
    updater.busyRefusal.checkInvocationsAdded === 0 &&
    updater.busyRefusal.modalActiveAfterWindow === false
      ? "passed"
      : "failed",
  details: updater.busyRefusal,
});
// E-H7: a background-origin result leaves the manual check's button loading;
// only the manual-origin result ends it.
guards.push({
  name: "updater-background-status-keeps-manual-check",
  status:
    updater.backgroundKeepsManualCheck.buttonLoadingAfterBackground === true &&
    updater.backgroundKeepsManualCheck.buttonLoadingAfterManual === false
      ? "passed"
      : "failed",
  details: updater.backgroundKeepsManualCheck,
});
// E-H7/U4: an older command reply cannot settle a newer manual check.
guards.push({
  name: "updater-old-reply-cannot-settle-new-check",
  status:
    updater.oldReplyFenced.buttonLoadingAfterOldReply === true &&
    updater.oldReplyFenced.toastShown === false
      ? "passed"
      : "failed",
  details: updater.oldReplyFenced,
});
// M1: a successful restart flush must not install an identity that a manual
// check retired while the flush was pending. Native reuses the downloaded
// candidate id, so a reissued `downloaded` event restores the same id; the
// ready prompt's identity, not the id alone, must fence the retired action.
guards.push({
  name: "updater-restart-revalidates-after-flush",
  status:
    updater.restartAfterRetiredCheck.installCallsAdded === 0 &&
    updater.restartAfterRetiredCheck.buttonLoading === false &&
    updater.restartAfterReissuedCandidate.reissuedPromptShown === true &&
    updater.restartAfterReissuedCandidate.installCallsAdded === 0 &&
    updater.restartAfterReissuedCandidate.modalActiveAfterRelease === false
      ? "passed"
      : "failed",
  details: {
    retired: updater.restartAfterRetiredCheck,
    reissued: updater.restartAfterReissuedCandidate,
  },
});
// M1: the busy outcome that settles a download-superseded manual check must
// not close the download banner or replace it with an error prompt.
guards.push({
  name: "updater-download-supersede-keeps-banner",
  status:
    updater.downloadSupersede.buttonLoading === false &&
    updater.downloadSupersede.bannerActive === true &&
    updater.downloadSupersede.modalActive === false
      ? "passed"
      : "failed",
  details: updater.downloadSupersede,
});
// M1: the busy outcome that settles an install-superseded manual check must not
// open an error prompt or leave the Check button loading.
guards.push({
  name: "updater-install-supersede-keeps-install-ui",
  status:
    updater.installSupersede.buttonLoading === false &&
    updater.installSupersede.modalActive === false
      ? "passed"
      : "failed",
  details: updater.installSupersede,
});

// App info: what a Store, a Flatpak and an unanswered read change. The ordinary
// build is the control, so a control hidden for everyone cannot pass.
const storeRules = (state) =>
  state.checkButtonDisplay === "none" &&
  state.startupCheckDisplay === "none" &&
  state.startupCheckHidden &&
  state.channelHidden &&
  state.channelButtonHidden &&
  !state.updaterWired;
const noStoreRules = (state) =>
  state.checkButtonDisplay === "" &&
  state.startupCheckDisplay === "" &&
  !state.startupCheckHidden &&
  !state.channelHidden &&
  !state.channelButtonHidden &&
  state.updaterWired;
const noFlatpakRules = (state) =>
  state.cookiesChecked &&
  !state.cookiesDisabled &&
  !state.browserChoiceHidden &&
  state.flatpakHintHidden &&
  state.denoChecks === 1;
function guard(name, condition, details) {
  guards.push({ name, status: condition ? "passed" : "failed", details });
}
guard(
  "app-info-store-build-hides-updates",
  storeRules(appinfo.store) &&
    appinfo.storeWizard.wizardUpdateToggleHidden &&
    !appinfo.ordinaryWizard.wizardUpdateToggleHidden &&
    noStoreRules(appinfo.ordinary) &&
    noStoreRules(appinfo.flatpak),
  { store: appinfo.store, ordinary: appinfo.ordinary },
);
guard(
  "app-info-flatpak-build-has-no-browser-cookies",
  !appinfo.flatpak.cookiesChecked &&
    appinfo.flatpak.cookiesDisabled &&
    appinfo.flatpak.browserChoiceHidden &&
    !appinfo.flatpak.flatpakHintHidden &&
    appinfo.flatpak.denoChecks === 0 &&
    noFlatpakRules(appinfo.ordinary) &&
    appinfo.ordinary.version === "v5.0.0",
  appinfo.flatpak,
);
guard(
  "platform-runtime-choices",
  [appinfo.failed, appinfo.linuxMissing].every(
    ({ modalButtons }) =>
      modalButtons.includes("Open Install Instructions") &&
      !modalButtons.includes("Install"),
  ) &&
    appinfo.failedWizard.denoAction === "Open Install Instructions" &&
    appinfo.supportedMissing.modalButtons.includes("Install") &&
    appinfo.ordinary.gpuOptions.some((option) => option.includes("NVENC")) &&
    appinfo.ordinary.gpuOptions.filter((option) => option.includes("VA-API"))
      .length === 2,
  {
    failed: appinfo.failed,
    failedWizard: appinfo.failedWizard,
    linux: appinfo.ordinary,
  },
);
guard(
  "app-info-failure-keeps-a-usable-window",
  noStoreRules(appinfo.failed) &&
    noFlatpakRules(appinfo.failed) &&
    appinfo.failed.version === "Version Unknown" &&
    appinfo.failed.versionHref === null &&
    appinfo.failed.logged.some((line) => line.includes("app info unavailable")),
  appinfo.failed,
);

// Changing the URL cancels A's lookup (cancelVideoInfo) and previews B without
// parking it behind A. A's late reply must not overwrite B's preview.
verify(
  "latest-preview-runs-after-superseded-request",
  preview.previewCalls.includes("https://example.com/b") &&
    preview.cancelCallsAtBRequest >= 1 &&
    preview.parkedBehindA === null &&
    preview.input === "https://example.com/b" &&
    preview.previewTitle === "B" &&
    preview.previewVisible &&
    preview.buttonLoading === false,
  preview,
);

const report = {
  schemaVersion: 1,
  generatedAt: new Date().toISOString(),
  diagnostics: { renderer, updater, preview, appinfo },
  checks,
  guards,
};
fs.mkdirSync(path.dirname(artifactPath), { recursive: true });
fs.writeFileSync(artifactPath, `${JSON.stringify(report, null, 2)}\n`);
process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
if (checks.some((check) => check.status === "failed")) process.exitCode = 1;
if (guards.some((guard) => guard.status === "failed")) process.exitCode = 1;
