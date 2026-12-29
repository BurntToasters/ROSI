import { duringSettingsHandoff } from './engine/lifecycle';
import { bindActivityControls } from './engine/bind/activity';
import {
  bindAppShell,
  bindLicensesExternalLinks,
  bindLicensesOverlay,
} from './engine/bind/app-shell';
import { bindBackendEvents } from './engine/bind/backend-events';
import { bindDownloadControls } from './engine/bind/download';
import { initPlaylistScope } from './engine/bind/playlist';
import { initPresets } from './engine/bind/presets';
import { bindQueueControls } from './engine/bind/queue';
import {
  bindSettingsActions,
  bindSettingsControls,
  bindWindowsBrowserChoice,
} from './engine/bind/settings-controls';
import { initSettingsSearch, initSettingsSections } from './engine/bind/settings-sections';
import { bindKeyboardShortcuts } from './engine/bind/shortcuts';
import { bindUrlInput } from './engine/bind/url-input';
import { refreshEffectiveOptionsSummary } from './engine/messages';
import {
  cancelScheduledPreview,
  invalidatePreviewCookieContext,
} from './engine/preview-controller';
import { renderPresetOptions } from './engine/presets';
import { byId, refs } from './engine/refs';
import {
  flushBeforeRestart,
  flushLifecycleSettings,
  newerVersionOwnsSettings,
  openSettings,
  patchSettings,
  settingsAvailable,
  settingsStore,
  settingsTicket,
  useFallbackSettings,
} from './engine/settings-store';
import {
  maybeShowSupportModal,
  syncDockFromSettings,
  updateUIFromSettings,
} from './engine/settings-view';
import { replayActivityDownload } from './engine/url-actions';
import {
  RosiSettings,
  appInfo,
  isStoreBuild,
  loadAppInfo,
  logError,
  renderStatusText,
} from './engine/core';
import { initActivityPanel } from './modules/activity';
import { icon } from './modules/icons';
import { markUnseen } from './modules/dock';
import { resolveQueueSectionElement } from './modules/queue';
import { checkDenoInstallation } from './engine/deno';
import { fetchFormats } from './engine/formats';
import { showModal } from './engine/overlays';
import { formatRelativeTime, revealFileLocation } from './engine/progress';
import { applyTheme } from './engine/theme';
import { openExternalLink, showToast } from './engine/ui-helpers';
import { cleanupUpdaterListeners, setupAutoUpdater } from './engine/updater-ui';
import { launchSetupWizard } from './engine/wizard';
import { api } from './api';

type PrepareForCloseHandler = (generation: number) => Promise<void>;

let resolveRendererStartupReady!: () => void;
const rendererStartupReady = new Promise<void>((resolve) => {
  resolveRendererStartupReady = resolve;
});
window.__ROSI_RENDERER_STARTUP_READY__ = rendererStartupReady;

let resolvePrepareForCloseHandler!: (handler: PrepareForCloseHandler) => void;
let prepareForCloseHandlerIsSet = false;
const prepareForCloseHandlerReady = new Promise<PrepareForCloseHandler>((resolve) => {
  resolvePrepareForCloseHandler = resolve;
});

function setPrepareForCloseHandler(handler: PrepareForCloseHandler) {
  if (prepareForCloseHandlerIsSet) return;
  prepareForCloseHandlerIsSet = true;
  resolvePrepareForCloseHandler(handler);
}

/**
 * Defaults for a startup settings load that failed. Rust owns the defaults, so
 * they come from `get_default_settings`. The minimal object is used only when
 * that call fails too; its version mirrors CURRENT_SETTINGS_VERSION in
 * `src-tauri/src/constants.rs` because no backend answer exists at that point.
 */
// Must track CURRENT_SETTINGS_VERSION in src-tauri/src/constants.rs.
const MINIMAL_SETTINGS_VERSION = 7;

async function settingsAfterLoadFailure(): Promise<{
  settings: RosiSettings;
  defaultsFailed: boolean;
}> {
  try {
    const result =
      typeof api.getDefaultSettings === 'function' ? await api.getDefaultSettings() : null;
    if (!result?.ok) {
      throw new Error(result?.error?.message ?? 'get_default_settings returned no data');
    }
    return { settings: result.data as RosiSettings, defaultsFailed: false };
  } catch (error) {
    logError('Failed to load default settings', error);
    return {
      settings: {
        settingsVersion: MINIMAL_SETTINGS_VERSION,
        theme: 'system',
      } as RosiSettings,
      defaultsFailed: true,
    };
  }
}

/** Phase 1: close handshake listener and per-run renderer state. */
function registerCloseListener(): Array<() => void> {
  const ipcCleanupFunctions: Array<() => void> = (refs.ipcCleanupFunctions = []);
  ipcCleanupFunctions.push(
    api.onPrepareForClose(async (generation) => {
      try {
        const handler = await prepareForCloseHandlerReady;
        await handler(generation);
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        showModal({
          title: 'ROSI Could Not Close Safely',
          message: `ROSI could not confirm that settings and the download queue were saved. The app will remain open so you can retry.\n\n${detail}`,
          buttons: [{ label: 'OK', primary: true }],
          priority: true,
        });
      }
    })
  );
  return ipcCleanupFunctions;
}

/** Phase 2: open the saved settings and apply the theme. */
async function loadSettings() {
  try {
    await openSettings();
  } catch (error) {
    logError('Failed to load settings', error);
    const fallback = await settingsAfterLoadFailure();
    useFallbackSettings(fallback.settings);
    showModal({
      title: 'Settings Error',
      message: fallback.defaultsFailed
        ? 'Could not load settings or the default settings from the backend. ROSI is using minimal settings for this session.'
        : 'Could not load settings. Using defaults.',
      buttons: [{ label: 'OK', primary: true }],
    });
  }
  applyTheme(settingsStore.settings.theme ?? 'system');
}

/**
 * A Store build updates through the Store. This runs before the readiness report,
 * so the window never shows these controls.
 */
function hideStoreManagedUpdateControls() {
  if (!isStoreBuild()) return;
  for (const id of ['checkUpdateBtn', 'checkUpdatesOnStartupLabel']) {
    const element = document.getElementById(id);
    if (element) element.style.display = 'none';
  }
}

/** Phase 3a: show the app version and wire the release notes link. */
function applyAppVersion() {
  const versionLink = document.getElementById('versionLink');
  if (!versionLink) return;
  if (!appInfo.current) {
    // No release to open, so drop the link: plain text, not a focusable "#" anchor.
    versionLink.removeAttribute('href');
    versionLink.removeAttribute('aria-label');
    versionLink.textContent = 'Version Unknown';
    return;
  }
  const { version, isBeta } = appInfo.current;
  versionLink.textContent = `v${version}`;
  versionLink.setAttribute('aria-label', `View Release Notes for v${version} (Opens Externally)`);
  versionLink.addEventListener('click', (event) => {
    event.preventDefault();
    void openExternalLink(
      `https://github.com/BurntToasters/ROSI/releases/tag/v${version}`,
      'the release notes'
    );
  });
  if (isBeta) {
    versionLink.classList.add('beta-version');
    document.getElementById('betaBadge')?.classList.remove('hidden');
  }
}

/** Phase 3b: hide platform-specific settings. */
function applyPlatformUi() {
  const platform = appInfo.current?.platform;
  if (platform === 'linux') {
    document.getElementById('taskbarProgressSetting')?.setAttribute('hidden', '');
    document.getElementById('taskbarProgressLinuxNote')?.classList.remove('hidden');
    const amd = document.querySelector('#gpuType option[value="amd"]');
    const intel = document.querySelector('#gpuType option[value="intel"]');
    if (amd) amd.textContent = 'AMD (VA-API)';
    if (intel) intel.textContent = 'Intel (VA-API)';
  }
  if (platform === 'darwin') {
    // macOS always uses VideoToolbox; the vendor choice does not apply.
    document.getElementById('gpuTypeContainer')?.classList.add('hidden');
  }
}

/** Phase 3c: start the auto-updater. */
function startUpdater() {
  if (isStoreBuild()) return;
  try {
    setupAutoUpdater(() => flushBeforeRestart('Installing the update'));
  } catch (e) {
    logError('Failed to setup auto-updater', e);
  }
}

/**
 * Rust's answer to a flush that arrives after its close deadline. By then Rust has
 * already shown its native "Save Still Pending" dialog, so the webview must not add a second one.
 */
const EXPIRED_CLOSE_FLUSH_MESSAGE = 'The close request expired before its state flush completed.';

function isExpiredCloseFlush(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return message.includes(EXPIRED_CLOSE_FLUSH_MESSAGE);
}

/** Phase 4: answer the backend close request after flushing settings. */
function installCloseHandler() {
  setPrepareForCloseHandler(async (generation) => {
    try {
      const saved = await flushLifecycleSettings(true);
      // A settings file from a newer ROSI is preserved on purpose; it must not
      // keep the app from closing.
      if (!saved && !newerVersionOwnsSettings()) {
        // Say so now. The backend only reports a pending save after its timeout.
        const detail = settingsStore.lastSettingsSaveErrorMessage;
        showToast(
          `Settings could not be saved before closing.${detail ? ` ${detail}` : ''} ROSI will stay open until the save works or you choose to close without saving.`,
          { type: 'error', duration: 12_000 }
        );
        return;
      }
      const ticket = settingsTicket();
      await duringSettingsHandoff(() => api.notifySettingsFlushed(generation, ticket));
    } catch (error) {
      if (isExpiredCloseFlush(error)) return;
      const detail = error instanceof Error ? error.message : String(error);
      showModal({
        title: 'ROSI Could Not Close Safely',
        message: `ROSI could not confirm that settings and the download queue were saved. The app will remain open so you can retry.\n\n${detail}`,
        buttons: [{ label: 'OK', primary: true }],
        priority: true,
      });
    }
  });
}

/** Phase 5: resolve DOM references and prepare the profile buttons. */
function resolveDomRefs() {
  refs.consoleToggle = byId<HTMLInputElement>('consoleToggle');
  refs.keepOriginalToggle = byId<HTMLInputElement>('keepOriginalToggle');
  refs.hookBrowserToggle = byId<HTMLInputElement>('hookBrowserToggle');
  refs.browserChoiceContainer = byId('browserChoiceContainer');
  refs.browserChoiceSelect = byId<HTMLSelectElement>('browserChoice');
  refs.convertToggle = byId<HTMLInputElement>('convertToggle');
  refs.convertFormatContainer = byId('convertFormatContainer');
  refs.convertFormatSelect = byId<HTMLSelectElement>('convertFormat');
  refs.keepOriginalLabel = byId('keepOriginalLabel');
  refs.gpuAccelerationToggle = byId<HTMLInputElement>('gpuAccelerationToggle');
  refs.gpuAccelerationLabel = byId('gpuAccelerationLabel');
  refs.gpuTypeContainer = byId('gpuTypeContainer');
  refs.gpuTypeSelect = byId<HTMLSelectElement>('gpuType');
  refs.ffmpegPathInput = byId<HTMLInputElement>('ffmpegPathInput');
  refs.upstreamProxyInput = byId<HTMLInputElement>('upstreamProxyInput');
  refs.outputEl = byId('output');
  refs.resetSettingsBtn = byId<HTMLButtonElement>('resetSettings');
  const fetchFormatsBtn = (refs.fetchFormatsBtn = byId<HTMLButtonElement>('fetchFormatsBtn'));
  const downloadBtn = (refs.downloadBtn = byId<HTMLButtonElement>('downloadBtn'));
  refs.checkUpdateBtn = byId<HTMLButtonElement>('checkUpdateBtn');
  refs.animateBackgroundToggle = byId<HTMLInputElement>('animateBackgroundToggle');
  refs.themeSelect = byId<HTMLSelectElement>('themeSelect');
  refs.flatUiToggle = byId<HTMLInputElement>('flatUiToggle');
  const profileCompatibleBtn = byId<HTMLButtonElement>('profileCompatibleBtn');
  const profileBestVideoBtn = byId<HTMLButtonElement>('profileBestVideoBtn');
  const profileAudioBtn = byId<HTMLButtonElement>('profileAudioBtn');
  const profileCustomBtn = byId<HTMLButtonElement>('profileCustomBtn');
  refs.profileAudioFormatContainer = byId('profileAudioFormatContainer');
  refs.profileAudioFormatSelect = byId<HTMLSelectElement>('profileAudioFormatSelect');
  refs.downloadFolderSummary = byId('downloadFolderSummary');
  refs.changeDownloadFolderBtn = byId<HTMLButtonElement>('changeDownloadFolderBtn');
  refs.askDownloadLocationToggle = byId<HTMLInputElement>('askDownloadLocationToggle');
  refs.notificationsToggle = byId<HTMLInputElement>('notificationsToggle');
  refs.taskbarProgressToggle = byId<HTMLInputElement>('taskbarProgressToggle');
  refs.checkUpdatesOnStartupToggle = byId<HTMLInputElement>('checkUpdatesOnStartupToggle');
  refs.checkUpdatesOnStartupLabel = byId('checkUpdatesOnStartupLabel');
  refs.updateChannelSelect = byId<HTMLSelectElement>('updateChannelSelect');
  refs.updateChannelContainer = byId('updateChannelContainer');
  refs.showUpdateChannelBtn = byId<HTMLButtonElement>('showUpdateChannelBtn');

  refs.settingsBtn = byId('settingsBtn');
  refs.closeSidebarBtn = byId('closeSidebar');
  refs.sidebarOverlay = byId('sidebar-overlay');
  refs.shortcutsBtn = byId('shortcutsBtn');
  refs.clearUrlBtn = byId<HTMLButtonElement>('clearUrl');
  refs.pasteUrlBtn = byId<HTMLButtonElement>('pasteUrl');
  refs.clearConsoleBtn = byId<HTMLButtonElement>('clearConsole');
  refs.urlInput = byId<HTMLInputElement>('url');
  refs.urlValidationMessage = byId('urlValidationMessage');
  refs.urlInputContainer = document.querySelector<HTMLElement>('.url-input-container');
  refs.downloadCard = document.querySelector<HTMLElement>('.download-card');
  refs.previewBtn = byId<HTMLButtonElement>('previewBtn');
  refs.previewCloseBtn = byId<HTMLButtonElement>('previewClose');
  refs.clearHistoryBtn = byId<HTMLButtonElement>('clearHistory');
  refs.browserCookiesHelp = byId('browserCookiesHelp');
  refs.helpLink = byId('helpLink');
  refs.supportLink = byId('supportLink');
  refs.websiteLink = byId('websiteLink');
  refs.supportProjectLink = byId('supportProjectLink');
  refs.licensesLink = byId('licensesLink');
  refs.licensesFrame = byId('licenses-frame');
  refs.exportSettingsBtn = byId<HTMLButtonElement>('exportSettingsBtn');
  refs.importSettingsBtn = byId<HTMLButtonElement>('importSettingsBtn');
  refs.viewStatsBtn = byId<HTMLButtonElement>('viewStatsBtn');
  refs.embedMetadataToggle = byId<HTMLInputElement>('embedMetadataToggle');
  refs.embedThumbnailToggle = byId<HTMLInputElement>('embedThumbnailToggle');
  refs.sponsorblockToggle = byId<HTMLInputElement>('sponsorblockToggle');
  refs.sponsorblockHelp = byId('sponsorblockHelp');
  refs.writeSubtitlesToggle = byId<HTMLInputElement>('writeSubtitlesToggle');
  refs.subtitleLangsContainer = byId('subtitleLangsContainer');
  refs.subtitleLangsInput = byId<HTMLInputElement>('subtitleLangsInput');
  refs.queueUrlInput = byId<HTMLTextAreaElement>('queueUrlInput');
  refs.addToQueueBtn = byId<HTMLButtonElement>('addToQueueBtn');
  refs.startQueueBtn = byId<HTMLButtonElement>('startQueueBtn');
  refs.clearQueueBtn = byId<HTMLButtonElement>('clearQueueBtn');
  refs.clearFinishedQueueBtn = byId<HTMLButtonElement>('clearFinishedQueueBtn');
  refs.cancelQueueBtn = byId<HTMLButtonElement>('cancelQueueBtn');
  // role and aria-live live in index.html on #queueStatusMessage, so no runtime copy here.
  refs.queueStatusMessage = byId('queueStatusMessage');
  refs.queueList = byId('queueList');
  refs.queueCount = byId('queueCount');
  refs.queueSection = resolveQueueSectionElement(document) || byId('queueSection');

  if (fetchFormatsBtn) fetchFormatsBtn._originalClick = fetchFormats;
  if (downloadBtn) downloadBtn._originalClick = null;

  bindWindowsBrowserChoice();

  refs.profileButtons = [
    ['compatible', profileCompatibleBtn],
    ['best-video', profileBestVideoBtn],
    ['audio', profileAudioBtn],
    ['custom', profileCustomBtn],
  ] as const;
}

/** Phase 6: apply the loaded settings to the controls. */
function applySettingsToControls() {
  try {
    updateUIFromSettings();
  } catch (e) {
    logError('Failed to update UI from settings', e);
  }
  settingsStore.refreshSettingsControls = (previous, privacyChanged) => {
    try {
      if (privacyChanged) invalidatePreviewCookieContext({ reschedule: false });
      updateUIFromSettings();
      const { dockTab, dockCollapsed, downloadPresets } = settingsStore.settings;
      if (dockTab !== previous.dockTab || dockCollapsed !== previous.dockCollapsed) {
        syncDockFromSettings();
      }
      if (JSON.stringify(downloadPresets) !== JSON.stringify(previous.downloadPresets)) {
        renderPresetOptions();
      }
      // A newly adopted profile or preset can change the native description
      // without changing any field in the renderer's submission key.
      refreshEffectiveOptionsSummary(true);
    } catch (e) {
      logError('Failed to refresh settings controls', e);
    }
  };
  syncDockFromSettings();
}

/** Phase 7: bind feature controls and backend events. */
function bindFeatureControls(ipcCleanupFunctions: Array<() => void>) {
  // Sidebar controls
  bindAppShell();

  // ── Playlist scope ──────────────────────────────────────────────────────────
  initPlaylistScope();

  // ── Saved presets ───────────────────────────────────────────────────────────
  initPresets();

  // ── Settings search and per-section reset ───────────────────────────────────
  initSettingsSearch();

  bindUrlInput();

  // Optional history must not prevent the main controls from binding.
  try {
    refs.activityPanel = initActivityPanel({
      showToast,
      renderStatusText,
      formatRelativeTime,
      revealFileLocation,
      icon,
      markUnseen,
      onReplay: replayActivityDownload,
    });
    bindActivityControls();
  } catch (error) {
    logError('Could not initialize download activity', error);
    showToast('Could not display download activity.', { type: 'warning' });
  }

  initSettingsSections();

  bindSettingsControls();

  bindSettingsActions();

  bindQueueControls();

  bindDownloadControls();

  bindBackendEvents();

  window.addEventListener('beforeunload', () => {
    cancelScheduledPreview();
    ipcCleanupFunctions.forEach((cleanup) => {
      if (typeof cleanup === 'function') {
        try {
          cleanup();
        } catch {}
      }
    });
    cleanupUpdaterListeners();
  });
}

/** The Deno reminder gets a copy to write to; dismissing it is sent as an edit. */
function checkDeno() {
  void checkDenoInstallation(
    { ...settingsStore.settings },
    () => patchSettings({ denoReminderDismissed: true }),
    () => flushBeforeRestart('Restarting ROSI')
  );
}

/** Phase 8: first-run wizard, or the regular startup checks. */
function startWizardOrStartupChecks() {
  if (!settingsAvailable()) return;
  if (settingsStore.settings.firstLaunch) {
    launchSetupWizard(applyTheme, (outcome) => {
      updateUIFromSettings();
      if (!outcome.denoReviewed) checkDeno();
    });
  } else {
    checkDeno();
    setTimeout(maybeShowSupportModal, 1500);
  }
}

/** Phase 9: overlay and keyboard bindings that follow the wizard launch. */
function bindOverlaysAndShortcuts() {
  bindLicensesOverlay();
  bindLicensesExternalLinks();

  bindKeyboardShortcuts();
}

async function initializeRenderer() {
  const ipcCleanupFunctions = registerCloseListener();
  await loadAppInfo();
  hideStoreManagedUpdateControls();
  await loadSettings();
  applyAppVersion();
  applyPlatformUi();
  startUpdater();
  installCloseHandler();
  resolveDomRefs();
  applySettingsToControls();
  bindFeatureControls(ipcCleanupFunctions);
  startWizardOrStartupChecks();
  bindOverlaysAndShortcuts();
}

document.addEventListener('DOMContentLoaded', () => {
  void initializeRenderer()
    .catch((error: unknown) => {
      const detail = error instanceof Error ? error.message : String(error);
      logError('Renderer startup failed', error);
      setPrepareForCloseHandler(async () => {
        showModal({
          title: 'ROSI Could Not Close Safely',
          message: `ROSI could not finish startup and will remain open.\n\n${detail}`,
          buttons: [{ label: 'OK', primary: true }],
          priority: true,
        });
      });
    })
    .finally(resolveRendererStartupReady);
});
