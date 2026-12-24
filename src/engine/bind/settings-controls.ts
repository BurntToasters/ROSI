// Startup bindings for settings controls.
import { RosiSettings, isValidSubtitleLangs, isValidUrl, logError } from '../core';
import {
  UI_MESSAGES,
  configureEffectiveOptionsRequestBuilder,
  refreshEffectiveOptionsSummary,
} from '../messages';
import type { EffectiveOptionsReadiness } from '../messages';
import { showModal } from '../overlays';
import { isPlaylistScopeVisible, readPlaylistSelectionSilently } from '../playlist';
import {
  buildRequestOverrides,
  currentRequestProfile,
  currentRequestRequiresFormatSelection,
  readAdvancedFormatSelections,
} from '../presets';
import { formatBytes, formatRelativeTime } from '../progress';
import { refs } from '../refs';
import {
  flushBeforeRestart,
  capturePrivacyActionToken,
  persistSettings,
  settingsStore,
} from '../settings-store';
import { applyDownloadProfile, bindExternalLink, updateUIFromSettings } from '../settings-view';
import { applyFlatUi, applyTheme, updateBackgroundAnimation } from '../theme';
import { notifyUpdateChannelChanged } from '../updater-ui';
import {
  invalidatePreviewCookieContext,
  reschedulePreviewAfterConfirmedCookieContext,
} from '../preview-controller';
import { showToast, updateConsoleVisibility } from '../ui-helpers';
import { api } from '../../api';

function buildEffectiveOptionsReadiness(): EffectiveOptionsReadiness {
  const url = refs.urlInput?.value.trim() ?? '';
  const profile = currentRequestProfile();
  if (!url) {
    return { state: 'profile-preview', profile, audioFormat: settingsStore.settings?.audioFormat };
  }
  if (!isValidUrl(url)) return { state: 'invalid-url' };

  const settings = settingsStore.settings;
  if (
    settingsStore.persistDebounceTimer ||
    settingsStore.settingsSaveInFlight ||
    settingsStore.settingsSaveWaiters.length > 0
  ) {
    return { state: 'settings-saving' };
  }
  if (settingsStore.settingsSavedRevision !== settingsStore.settingsRevision) {
    return { state: 'settings-unsaved' };
  }
  const formatSelections = readAdvancedFormatSelections(url);
  if (
    currentRequestRequiresFormatSelection() &&
    !formatSelections.videoFormat &&
    !formatSelections.audioFormat
  ) {
    return { state: 'formats' };
  }

  // Passive refresh: validate without a toast. Download and Add to queue report.
  const playlist = readPlaylistSelectionSilently();
  const playlistVisible = isPlaylistScopeVisible();
  if (playlistVisible && !playlist) return { state: 'playlist' };

  // Download validates formats and playlist scope before it opens the folder picker.
  if (settings.askDownloadLocation) return { state: 'destination' };
  const outputPath = settings.downloadFolder?.trim() ?? '';
  const request = {
    url,
    ...(outputPath ? { outputPath } : {}),
    ...buildRequestOverrides({
      formats: formatSelections,
      playlist: playlistVisible ? (playlist ?? undefined) : undefined,
    }),
  };
  return { state: 'ready', request, usesDefaultFolder: !outputPath };
}

function setDownloadFolderFeedback(message: string) {
  const feedback = document.getElementById('downloadFolderFeedback');
  if (!feedback) return;
  feedback.textContent = message;
  feedback.hidden = message === '';
}

/**
 * Open the folder picker for the destination strip. A cancel is explained only
 * while "Ask every time" is off, as in the wizard: with it on, no folder is needed.
 */
async function chooseDownloadFolder(explainCancel: boolean): Promise<string | null> {
  setDownloadFolderFeedback('');
  try {
    const chosen = await api.selectDownloadLocation();
    if (chosen) return chosen;
    if (explainCancel) setDownloadFolderFeedback(UI_MESSAGES.wizard.folderCancelled);
    return null;
  } catch (error) {
    logError('Download folder selection failed', error);
    setDownloadFolderFeedback(UI_MESSAGES.wizard.folderFailed);
    return null;
  }
}

function bindEffectiveOptionsSummary() {
  configureEffectiveOptionsRequestBuilder(buildEffectiveOptionsReadiness);
  const watchedElements = [
    refs.urlInput,
    refs.profileAudioFormatSelect,
    refs.downloadPresetSelect,
    refs.convertToggle,
    refs.convertFormatSelect,
    refs.keepOriginalToggle,
    refs.gpuAccelerationToggle,
    refs.gpuTypeSelect,
    refs.writeSubtitlesToggle,
    refs.subtitleLangsInput,
    refs.embedMetadataToggle,
    refs.embedThumbnailToggle,
    refs.sponsorblockToggle,
    refs.askDownloadLocationToggle,
    refs.playlistRangeStart,
    refs.playlistRangeEnd,
  ].filter((element): element is NonNullable<typeof element> => element !== null);
  watchedElements.forEach((element) => {
    if (element === refs.urlInput) {
      element.addEventListener('input', () => refreshEffectiveOptionsSummary());
    }
    element.addEventListener('change', () => refreshEffectiveOptionsSummary());
  });
  // Format dropdowns are set by the user or by a fetch, so each change refreshes the summary.
  ['videoFormat', 'audioFormat'].forEach((id) => {
    document.getElementById(id)?.addEventListener('change', () => refreshEffectiveOptionsSummary());
  });
  document
    .getElementById('downloadProfilesComposer')
    ?.addEventListener('click', () => refreshEffectiveOptionsSummary());
  document
    .getElementById('playlistScope')
    ?.addEventListener('change', () => refreshEffectiveOptionsSummary());
}

/**
 * Windows allows only Firefox for browser cookies. Coerces the in-memory choice
 * and the select; returns true when the stored choice changed and needs saving.
 * Startup binding and section reset both call this, so the rule lives in one place.
 */
export function enforceWindowsBrowserChoice(): boolean {
  const { browserChoiceSelect } = refs;
  const isWindows = navigator.userAgent.includes('Windows');
  if (!isWindows || !browserChoiceSelect) return false;
  Array.from(browserChoiceSelect.options).forEach((opt) => {
    if (opt.value !== 'firefox') {
      browserChoiceSelect.removeChild(opt);
    }
  });
  browserChoiceSelect.value = 'firefox';
  const changed = settingsStore.settings.browserChoice?.toLowerCase() !== 'firefox';
  if (changed) settingsStore.settings.browserChoice = 'firefox';
  const browserWindowsHint = document.getElementById('browserWindowsHint');
  if (browserWindowsHint) browserWindowsHint.classList.remove('hidden');
  return changed;
}

/** Windows-only browser cookie choices. */
export function bindWindowsBrowserChoice() {
  if (enforceWindowsBrowserChoice()) void persistSettings();
}

/**
 * Tells the updater about a channel change so a candidate from the old channel is
 * retired. Microsoft Store builds have no channel setting, so they are skipped.
 * Returns true when the updater was notified.
 */
export function notifyChannelIfChanged(
  previous: RosiSettings['updateChannel'] | undefined,
  next: RosiSettings['updateChannel'] | undefined
): boolean {
  if (!next || previous === next) return false;
  if (api.getChannel() === 'msstore') return false;
  notifyUpdateChannelChanged(next);
  return true;
}

/** Download section: profile, destination, conversion, and GPU controls. */
function bindDownloadSectionControls() {
  const {
    askDownloadLocationToggle,
    changeDownloadFolderBtn,
    convertFormatContainer,
    convertFormatSelect,
    convertToggle,
    ffmpegPathInput,
    gpuAccelerationLabel,
    gpuAccelerationToggle,
    gpuTypeContainer,
    gpuTypeSelect,
    keepOriginalLabel,
    keepOriginalToggle,
    profileAudioFormatSelect,
    profileButtons,
  } = refs;
  profileButtons.forEach(([mode, button]) => {
    button?.addEventListener('click', () => {
      applyDownloadProfile(mode);
      updateUIFromSettings();
      void persistSettings({ immediate: true });
    });
  });
  if (profileAudioFormatSelect) {
    profileAudioFormatSelect.addEventListener('change', (e) => {
      settingsStore.settings.audioFormat = (e.target as HTMLSelectElement).value;
      updateUIFromSettings();
      void persistSettings({ immediate: true });
    });
  }
  if (askDownloadLocationToggle) {
    askDownloadLocationToggle.addEventListener('change', (e) => {
      const askEachTime = (e.target as HTMLInputElement).checked;
      settingsStore.settings.askDownloadLocation = askEachTime;
      setDownloadFolderFeedback('');
      void persistSettings();
      // With no folder and "Ask every time" off, ask for one now, so the next
      // download does not save somewhere the user never chose.
      if (!askEachTime && !settingsStore.settings.downloadFolder?.trim()) {
        void chooseDownloadFolder(true).then((savePath) => {
          if (!savePath || settingsStore.settings.askDownloadLocation) return;
          settingsStore.settings.downloadFolder = savePath;
          updateUIFromSettings();
          refreshEffectiveOptionsSummary();
          void persistSettings({ immediate: true });
        });
      }
    });
  }
  if (changeDownloadFolderBtn) {
    changeDownloadFolderBtn.addEventListener('click', async () => {
      const savePath = await chooseDownloadFolder(!settingsStore.settings.askDownloadLocation);
      if (savePath) {
        settingsStore.settings.downloadFolder = savePath;
        updateUIFromSettings();
      }
      // Refreshed once the dialog has closed, so the summary reads the folder as it now stands.
      refreshEffectiveOptionsSummary();
      if (!savePath) return;
      void persistSettings({ immediate: true });
    });
  }
  if (keepOriginalToggle)
    keepOriginalToggle.addEventListener('change', (e) => {
      if (!(e.target as HTMLInputElement).disabled) {
        settingsStore.settings.keepOriginalAfterConvert = (e.target as HTMLInputElement).checked;
        void persistSettings();
      } else {
        e.preventDefault();
      }
    });
  if (convertToggle)
    convertToggle.addEventListener('change', (e) => {
      settingsStore.settings.convertEnabled = (e.target as HTMLInputElement).checked;
      if ((e.target as HTMLInputElement).checked) {
        convertFormatContainer?.classList.add('visible');
        keepOriginalLabel?.classList.add('visible');
        if (gpuAccelerationLabel) gpuAccelerationLabel.classList.add('visible');
        // The GPU select was hidden when Convert went off. Show it again only when
        // GPU acceleration is still on.
        if (gpuTypeContainer)
          gpuTypeContainer.classList.toggle(
            'visible',
            Boolean(settingsStore.settings.gpuAcceleration)
          );
      } else {
        convertFormatContainer?.classList.remove('visible');
        keepOriginalLabel?.classList.remove('visible');
        if (gpuAccelerationLabel) gpuAccelerationLabel.classList.remove('visible');
        if (gpuTypeContainer) gpuTypeContainer.classList.remove('visible');
      }
      if (!(e.target as HTMLInputElement).checked) {
        settingsStore.settings.keepOriginalAfterConvert = true;
        if (keepOriginalToggle) keepOriginalToggle.checked = true;
      }
      void persistSettings();
    });
  if (convertFormatSelect)
    convertFormatSelect.addEventListener('change', (e) => {
      settingsStore.settings.convertFormat = (
        e.target as HTMLInputElement | HTMLSelectElement
      ).value;
      void persistSettings();
    });
  if (ffmpegPathInput) {
    // Commit on change only: a save per keystroke would validate partial paths.
    ffmpegPathInput.addEventListener('change', (e) => {
      settingsStore.settings.ffmpegPath = (e.target as HTMLInputElement | HTMLSelectElement).value;
      void persistSettings();
    });
  }
  // GPU acceleration toggle
  if (gpuAccelerationToggle) {
    gpuAccelerationToggle.addEventListener('change', (e) => {
      settingsStore.settings.gpuAcceleration = (e.target as HTMLInputElement).checked;
      if (gpuTypeContainer) {
        if ((e.target as HTMLInputElement).checked) {
          gpuTypeContainer.classList.add('visible');
        } else {
          gpuTypeContainer.classList.remove('visible');
        }
      }
      void persistSettings();
    });
  }
  if (gpuTypeSelect) {
    gpuTypeSelect.addEventListener('change', (e) => {
      settingsStore.settings.gpuType = (e.target as HTMLSelectElement)
        .value as RosiSettings['gpuType'];
      void persistSettings();
    });
  }
}

/** Enhancements section: metadata, thumbnail, SponsorBlock, and subtitles. */
function bindEnhancementsSectionControls() {
  const {
    embedMetadataToggle,
    embedThumbnailToggle,
    sponsorblockHelp,
    sponsorblockToggle,
    subtitleLangsContainer,
    subtitleLangsInput,
    writeSubtitlesToggle,
  } = refs;
  if (embedMetadataToggle) {
    embedMetadataToggle.addEventListener('change', (e) => {
      settingsStore.settings.embedMetadata = (e.target as HTMLInputElement).checked;
      void persistSettings();
    });
  }

  if (embedThumbnailToggle) {
    embedThumbnailToggle.addEventListener('change', (e) => {
      settingsStore.settings.embedThumbnail = (e.target as HTMLInputElement).checked;
      void persistSettings();
    });
  }

  if (sponsorblockToggle) {
    sponsorblockToggle.addEventListener('change', (e) => {
      settingsStore.settings.sponsorblockRemove = (e.target as HTMLInputElement).checked;
      void persistSettings();
    });
  }

  bindExternalLink(sponsorblockHelp, 'https://sponsor.ajay.app/');

  if (writeSubtitlesToggle) {
    writeSubtitlesToggle.addEventListener('change', (e) => {
      settingsStore.settings.writeSubtitles = (e.target as HTMLInputElement).checked;
      if (subtitleLangsContainer) {
        subtitleLangsContainer.classList.toggle('visible', (e.target as HTMLInputElement).checked);
      }
      void persistSettings();
    });
  }

  const subtitleLangsError = document.getElementById('subtitleLangsError');
  if (subtitleLangsInput) {
    const showSubtitleLangsError = (message: string) => {
      subtitleLangsInput.setAttribute('aria-invalid', 'true');
      if (subtitleLangsError) {
        subtitleLangsError.textContent = message;
      } else {
        showToast(message, { type: 'warning' });
      }
    };
    const clearSubtitleLangsError = () => {
      subtitleLangsInput.removeAttribute('aria-invalid');
      if (subtitleLangsError) subtitleLangsError.textContent = '';
    };
    const commitSubtitleLangs = () => {
      const raw = subtitleLangsInput.value.trim();
      if (!isValidSubtitleLangs(raw)) {
        showSubtitleLangsError(
          'Enter comma-separated language codes (for example en,es) or use all.'
        );
        return;
      }
      clearSubtitleLangsError();
      settingsStore.settings.subtitleLangs = raw;
      void persistSettings();
    };
    subtitleLangsInput.addEventListener('change', commitSubtitleLangs);
    subtitleLangsInput.addEventListener('blur', commitSubtitleLangs);
    subtitleLangsInput.addEventListener('input', () => {
      if (subtitleLangsInput.hasAttribute('aria-invalid')) {
        clearSubtitleLangsError();
      }
    });
  }
}

/** Browser section: cookie browser hook and choice. */
function bindBrowserSectionControls() {
  const { browserChoiceContainer, browserChoiceSelect, hookBrowserToggle } = refs;
  const effectiveCookieContext = () =>
    settingsStore.settings.hookBrowser
      ? `browser:${settingsStore.settings.browserChoice?.trim().toLowerCase() ?? ''}`
      : 'default';
  const persistCookieContextChange = (previous: string) => {
    // A refusal during this save must suppress the reschedule even when the
    // save resolves after an overlapping edit has already been refused.
    const privacyToken = capturePrivacyActionToken();
    // Drop metadata and in-flight lookups for the old context now. The new
    // context is not usable until the save confirms it, so do not auto-preview
    // yet: a refused save must not fall back to the stored cookies.
    const contextChanged = previous !== effectiveCookieContext();
    if (contextChanged) invalidatePreviewCookieContext({ reschedule: false });
    void persistSettings({ immediate: true }).then((saved) => {
      if (!saved) return;
      // A later toggle owns its own save and invalidation; only schedule here
      // when this confirmed context is still the on-screen one.
      if (previous !== effectiveCookieContext()) {
        reschedulePreviewAfterConfirmedCookieContext(privacyToken);
      }
    });
  };
  if (hookBrowserToggle)
    hookBrowserToggle.addEventListener('change', (e) => {
      const previousContext = effectiveCookieContext();
      settingsStore.settings.hookBrowser = (e.target as HTMLInputElement).checked;
      if (browserChoiceContainer) {
        if ((e.target as HTMLInputElement).checked) {
          browserChoiceContainer.classList.add('visible');
        } else {
          browserChoiceContainer.classList.remove('visible');
        }
      }
      persistCookieContextChange(previousContext);
    });
  if (browserChoiceSelect)
    browserChoiceSelect.addEventListener('change', (e) => {
      const previousContext = effectiveCookieContext();
      settingsStore.settings.browserChoice = (
        e.target as HTMLInputElement | HTMLSelectElement
      ).value;
      persistCookieContextChange(previousContext);
    });
}

/** Interface section: console, appearance, notifications, and taskbar progress. */
function bindInterfaceSectionControls() {
  const {
    animateBackgroundToggle,
    consoleToggle,
    flatUiToggle,
    notificationsToggle,
    taskbarProgressToggle,
    themeSelect,
  } = refs;
  if (consoleToggle)
    consoleToggle.addEventListener('change', (e) => {
      settingsStore.settings.showConsoleOutput = (e.target as HTMLInputElement).checked;
      void persistSettings();
      updateConsoleVisibility(settingsStore.settings.showConsoleOutput);
    });
  // Animate Background toggle
  if (animateBackgroundToggle) {
    animateBackgroundToggle.addEventListener('change', (e) => {
      settingsStore.settings.animateBackground = (e.target as HTMLInputElement).checked;
      updateBackgroundAnimation((e.target as HTMLInputElement).checked);
      void persistSettings();
    });
  }
  if (themeSelect) {
    themeSelect.addEventListener('change', (e) => {
      settingsStore.settings.theme = (e.target as HTMLSelectElement).value as RosiSettings['theme'];
      applyTheme(settingsStore.settings.theme);
      void persistSettings();
    });
  }
  if (flatUiToggle) {
    flatUiToggle.addEventListener('change', (e) => {
      const checked = (e.target as HTMLInputElement).checked;
      settingsStore.settings.flatUi = checked;
      applyFlatUi(checked);
      void persistSettings();
    });
  }

  // Notifications toggle
  if (notificationsToggle) {
    notificationsToggle.addEventListener('change', (e) => {
      settingsStore.settings.notifications = (e.target as HTMLInputElement).checked;
      void persistSettings();
    });
  }

  if (taskbarProgressToggle) {
    taskbarProgressToggle.addEventListener('change', (e) => {
      settingsStore.settings.showTaskbarProgress = (e.target as HTMLInputElement).checked;
      void persistSettings();
    });
  }
}

/** Application section: proxy and update check on startup. */
function bindApplicationSectionControls() {
  const { checkUpdatesOnStartupToggle, upstreamProxyInput } = refs;
  if (upstreamProxyInput) {
    // Commit on change only: a save per keystroke would validate partial proxy URLs.
    upstreamProxyInput.addEventListener('change', (e) => {
      // The reschedule below belongs to this edit: a refusal that lands while
      // the save waits must suppress its automatic preview.
      const privacyToken = capturePrivacyActionToken();
      const previousProxy = settingsStore.settings.upstreamProxy;
      const nextProxy = (e.target as HTMLInputElement).value;
      settingsStore.settings.upstreamProxy = nextProxy;
      // A lookup that started under the old proxy is stale immediately, even
      // before the save answers. Do not auto-preview from the stored proxy.
      if (previousProxy !== nextProxy) invalidatePreviewCookieContext({ reschedule: false });
      void persistSettings({ immediate: true }).then((saved) => {
        if (!saved) return;
        // A newer edit owns the next invalidation and reschedule.
        if (settingsStore.settings.upstreamProxy === nextProxy) {
          reschedulePreviewAfterConfirmedCookieContext(privacyToken);
        }
      });
    });
  }

  // Check updates on startup
  if (checkUpdatesOnStartupToggle) {
    checkUpdatesOnStartupToggle.addEventListener('change', (e) => {
      settingsStore.settings.checkUpdatesOnStartup = (e.target as HTMLInputElement).checked;
      void persistSettings();
    });
  }
}

/** Settings toggles, selects, and inputs that save on change. */
export function bindSettingsControls() {
  bindDownloadSectionControls();
  bindEnhancementsSectionControls();
  bindBrowserSectionControls();
  bindInterfaceSectionControls();
  bindApplicationSectionControls();
  // Last, so its change listeners run after the handlers above have written the settings.
  bindEffectiveOptionsSummary();
}

/**
 * Update-channel saves run one at a time, in the order of the user's changes.
 * A queued save that a newer change has overtaken is skipped: the newest change
 * saves the channel it reads when its turn comes.
 */
let channelSaveChain: Promise<void> = Promise.resolve();
let channelChangeSeq = 0;

function queueUpdateChannelSave() {
  const seq = ++channelChangeSeq;
  channelSaveChain = channelSaveChain.then(async () => {
    if (seq !== channelChangeSeq) return;
    const channel = settingsStore.settings.updateChannel;
    try {
      await persistSettings({ immediate: true });
    } catch (error: unknown) {
      logError('Could not save the update channel', error);
    }
    // Rust saves the channel itself and retires the old update identity first.
    if (channel && api.getChannel() !== 'msstore') notifyUpdateChannelChanged(channel);
  });
}

/** Update channel, reset, export, import, and statistics. */
export function bindSettingsActions() {
  const retrySettingsSave = document.getElementById('retrySettingsSave');
  retrySettingsSave?.addEventListener('click', () => {
    void persistSettings({ immediate: true });
  });
  const {
    exportSettingsBtn,
    importSettingsBtn,
    resetSettingsBtn,
    showUpdateChannelBtn,
    updateChannelContainer,
    updateChannelSelect,
    viewStatsBtn,
  } = refs;
  if (showUpdateChannelBtn && updateChannelContainer) {
    const syncUpdateChannelAria = () => {
      const isVisible = updateChannelContainer.classList.contains('visible');
      updateChannelContainer.setAttribute('aria-hidden', String(!isVisible));
      showUpdateChannelBtn.setAttribute('aria-expanded', String(isVisible));
    };
    syncUpdateChannelAria();
    showUpdateChannelBtn.addEventListener('click', () => {
      const isVisible = updateChannelContainer.classList.contains('visible');
      updateChannelContainer.classList.toggle('visible', !isVisible);
      // The label and chevron stay in the markup; CSS rotates the chevron from aria-expanded.
      syncUpdateChannelAria();
    });
  }

  if (updateChannelSelect) {
    updateChannelSelect.addEventListener('change', (e) => {
      settingsStore.settings.updateChannel = (e.target as HTMLSelectElement)
        .value as RosiSettings['updateChannel'];
      queueUpdateChannelSave();
    });
  }

  if (resetSettingsBtn)
    resetSettingsBtn.addEventListener('click', () => {
      showModal({
        title: 'Confirm Reset',
        message: 'Are you sure you want to reset all settings to default? ROSI will restart.',
        buttons: [
          { label: 'Cancel' },
          {
            label: 'Reset & Restart',
            icon: 'refresh-cw',
            danger: true,
            action: async () => {
              if (!(await flushBeforeRestart('Resetting settings'))) return;
              localStorage.removeItem('rosi-flat-ui');
              localStorage.removeItem('rosi-theme');
              // A queued channel save must land before the reset writes the defaults.
              // The updater does not hear about the channel here: Rust writes the default
              // channel with the reset and restarts, which discards the old updater state.
              await channelSaveChain;
              try {
                await api.resetSettings();
              } catch (error) {
                localStorage.setItem(
                  'rosi-flat-ui',
                  settingsStore.settings.flatUi ? 'true' : 'false'
                );
                if (settingsStore.settings.theme)
                  localStorage.setItem('rosi-theme', settingsStore.settings.theme);
                const detail = error instanceof Error ? error.message : String(error);
                showModal({
                  title: 'Reset Did Not Complete',
                  message: `ROSI could not confirm durable state and complete the reset. Your settings were not reset, and the app remains open.\n\n${detail}`,
                  buttons: [{ label: 'OK', primary: true }],
                  priority: true,
                });
              }
            },
          },
        ],
      });
    });

  if (exportSettingsBtn) {
    exportSettingsBtn.addEventListener('click', async () => {
      try {
        if (!(await persistSettings({ immediate: true }))) return;
        const result = await api.exportSettings();
        // A cancelled save dialog returns ok with exported: false; it is not an error.
        if (result && result.ok) {
          if (result.data.exported) {
            showToast('Settings exported successfully.', { type: 'success' });
          }
        } else if (result && !result.ok) {
          showToast(result.error?.message || 'Export failed.', { type: 'error' });
        }
      } catch {
        showToast('An unexpected error occurred during export.', { type: 'error' });
      }
    });
  }

  if (importSettingsBtn) {
    importSettingsBtn.addEventListener('click', async () => {
      showModal({
        title: 'Import Settings',
        message: 'Importing settings will overwrite your current settings. Continue?',
        buttons: [
          { label: 'Cancel' },
          {
            label: 'Import',
            primary: true,
            action: async () => {
              try {
                if (!(await persistSettings({ immediate: true }))) return;
                const result = await api.importSettings();
                // A cancelled open dialog returns ok with imported: false; no toast.
                if (result && result.ok) {
                  if (result.data.imported) {
                    showToast('Settings imported successfully.', { type: 'success' });
                    // Imported settings can change the browser cookies a cached preview used.
                    invalidatePreviewCookieContext();
                  }
                } else {
                  showToast(result?.error?.message || 'Import failed.', {
                    type: 'error',
                  });
                }
              } catch {
                showToast('An unexpected error occurred during import.', { type: 'error' });
              }
            },
          },
        ],
      });
    });
  }

  if (viewStatsBtn) {
    viewStatsBtn.addEventListener('click', async () => {
      try {
        const stats = await api.getStats();
        const formatList = Object.entries(stats.formatCounts || {})
          .sort((a, b) => b[1] - a[1])
          .slice(0, 5)
          .map(([fmt, count]) => `${fmt}: ${count}`)
          .join(', ');
        showModal({
          title: 'Download Statistics',
          message: [
            `Total downloads: ${stats.totalDownloads}`,
            `Successful: ${stats.successfulDownloads}`,
            `Failed: ${stats.failedDownloads}`,
            `Cancelled: ${stats.cancelledDownloads}`,
            `Total downloaded: ${formatBytes(stats.totalBytesDownloaded)}`,
            formatList ? `Top formats: ${formatList}` : '',
            stats.lastDownloadAt
              ? `Last download: ${formatRelativeTime(stats.lastDownloadAt)}`
              : '',
          ]
            .filter(Boolean)
            .join('\n'),
          buttons: [
            {
              label: 'Reset Stats',
              action: () => {
                // Cancel leaves the statistics as they are.
                showModal({
                  title: 'Reset Statistics?',
                  message: 'Reset all download statistics to zero? This cannot be undone.',
                  buttons: [
                    { label: 'Cancel' },
                    {
                      label: 'Reset Stats',
                      danger: true,
                      action: async () => {
                        try {
                          const result = await api.resetStats();
                          if (!result.ok) {
                            showToast('Could not reset statistics. Please try again.', {
                              type: 'error',
                            });
                            return;
                          }
                          showToast('Statistics reset.', { type: 'info' });
                        } catch {
                          showToast('Could not reset statistics. Please try again.', {
                            type: 'error',
                          });
                        }
                      },
                    },
                  ],
                });
              },
            },
            { label: 'Close', primary: true },
          ],
        });
      } catch {
        showToast('Could not load statistics.', { type: 'error' });
      }
    });
  }
}
