// Startup bindings for settings controls.
import {
  RosiSettings,
  appInfo,
  isStoreBuild,
  isValidSubtitleLangs,
  isValidUrl,
  logError,
} from '../core';
import {
  UI_MESSAGES,
  configureEffectiveOptionsRequestBuilder,
  refreshEffectiveOptionsSummary,
} from '../messages';
import type { EffectiveOptionsReadiness } from '../messages';
import { showModal } from '../overlays';
import { isPlaylistScopeVisible, readPlaylistSelectionSilently } from '../playlist';
import {
  currentRequestProfile,
  readAdvancedFormatSelections,
  readSubmissionSource,
} from '../presets';
import { formatBytes, formatRelativeTime } from '../progress';
import { refs } from '../refs';
import {
  editSettings,
  expectImportedSettings,
  flushBeforeRestart,
  flushSettings,
  patchSettings,
  settingsSaveState,
  settingsStore,
} from '../settings-store';
import { bindExternalLink, updateUIFromSettings } from '../settings-view';
import { applyFlatUi, applyTheme, updateBackgroundAnimation } from '../theme';
import { notifyUpdateChannelChanged } from '../updater-ui';
import { invalidatePreviewCookieContext, prepareCookieContextPreview } from '../preview-controller';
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
  const saveState = settingsSaveState();
  if (saveState === 'saving') return { state: 'settings-saving' };
  if (saveState === 'unsaved') return { state: 'settings-unsaved' };
  // Passive refresh: validate without a toast. Download and Add to queue report.
  const playlist = readPlaylistSelectionSilently();
  if (isPlaylistScopeVisible() && !playlist) return { state: 'playlist' };

  const source = readSubmissionSource(refs.urlInput?.value ?? '');
  if (settings.askDownloadLocation) {
    // Only a Custom request can still be waiting for a format.
    const formats = readAdvancedFormatSelections(url);
    return settings.downloadMode === 'custom' && !formats.videoFormat && !formats.audioFormat
      ? { state: 'ready', source, askLocation: true }
      : { state: 'destination' };
  }
  return { state: 'ready', source, usesDefaultFolder: !settings.downloadFolder?.trim() };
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
 * Windows allows only Firefox for browser cookies, and Rust stores it that way. This
 * leaves the select offering only that and explains why.
 */
export function bindWindowsBrowserChoice() {
  const { browserChoiceSelect } = refs;
  if (appInfo.current?.platform !== 'win32' || !browserChoiceSelect) return;
  Array.from(browserChoiceSelect.options).forEach((opt) => {
    if (opt.value !== 'firefox') {
      browserChoiceSelect.removeChild(opt);
    }
  });
  browserChoiceSelect.value = 'firefox';
  document.getElementById('browserWindowsHint')?.classList.remove('hidden');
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
      void editSettings({ type: 'setProfile', mode });
      updateUIFromSettings();
    });
  });
  if (profileAudioFormatSelect) {
    profileAudioFormatSelect.addEventListener('change', (e) => {
      void patchSettings({ audioFormat: (e.target as HTMLSelectElement).value });
      updateUIFromSettings();
    });
  }
  if (askDownloadLocationToggle) {
    askDownloadLocationToggle.addEventListener('change', (e) => {
      const askEachTime = (e.target as HTMLInputElement).checked;
      void patchSettings({ askDownloadLocation: askEachTime });
      setDownloadFolderFeedback('');
      // With no folder and "Ask every time" off, ask for one now, so the next
      // download does not save somewhere the user never chose.
      if (!askEachTime && !settingsStore.settings.downloadFolder?.trim()) {
        void chooseDownloadFolder(true).then((savePath) => {
          if (!savePath || settingsStore.settings.askDownloadLocation) return;
          void patchSettings({ downloadFolder: savePath });
          updateUIFromSettings();
          refreshEffectiveOptionsSummary();
        });
      }
    });
  }
  if (changeDownloadFolderBtn) {
    changeDownloadFolderBtn.addEventListener('click', async () => {
      const savePath = await chooseDownloadFolder(!settingsStore.settings.askDownloadLocation);
      if (savePath) {
        void patchSettings({ downloadFolder: savePath });
        updateUIFromSettings();
      }
      // Refreshed once the dialog has closed, so the summary reads the folder as it now stands.
      refreshEffectiveOptionsSummary();
    });
  }
  if (keepOriginalToggle)
    keepOriginalToggle.addEventListener('change', (e) => {
      if (!(e.target as HTMLInputElement).disabled) {
        void patchSettings({
          keepOriginalAfterConvert: (e.target as HTMLInputElement).checked,
        });
      } else {
        e.preventDefault();
      }
    });
  if (convertToggle)
    convertToggle.addEventListener('change', (e) => {
      void patchSettings({ convertEnabled: (e.target as HTMLInputElement).checked });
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
    });
  if (convertFormatSelect)
    convertFormatSelect.addEventListener('change', (e) => {
      void patchSettings({ convertFormat: (e.target as HTMLSelectElement).value });
    });
  if (ffmpegPathInput) {
    // Commit on change only: a save per keystroke would validate partial paths.
    ffmpegPathInput.addEventListener('change', (e) => {
      void patchSettings({ ffmpegPath: (e.target as HTMLInputElement).value });
    });
  }
  // GPU acceleration toggle
  if (gpuAccelerationToggle) {
    gpuAccelerationToggle.addEventListener('change', (e) => {
      void patchSettings({ gpuAcceleration: (e.target as HTMLInputElement).checked });
      if (gpuTypeContainer) {
        if ((e.target as HTMLInputElement).checked) {
          gpuTypeContainer.classList.add('visible');
        } else {
          gpuTypeContainer.classList.remove('visible');
        }
      }
    });
  }
  if (gpuTypeSelect) {
    gpuTypeSelect.addEventListener('change', (e) => {
      void patchSettings({
        gpuType: (e.target as HTMLSelectElement).value as RosiSettings['gpuType'],
      });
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
      void patchSettings({ embedMetadata: (e.target as HTMLInputElement).checked });
    });
  }

  if (embedThumbnailToggle) {
    embedThumbnailToggle.addEventListener('change', (e) => {
      void patchSettings({ embedThumbnail: (e.target as HTMLInputElement).checked });
    });
  }

  if (sponsorblockToggle) {
    sponsorblockToggle.addEventListener('change', (e) => {
      void patchSettings({ sponsorblockRemove: (e.target as HTMLInputElement).checked });
    });
  }

  bindExternalLink(sponsorblockHelp, 'https://sponsor.ajay.app/');

  if (writeSubtitlesToggle) {
    writeSubtitlesToggle.addEventListener('change', (e) => {
      void patchSettings({ writeSubtitles: (e.target as HTMLInputElement).checked });
      if (subtitleLangsContainer) {
        subtitleLangsContainer.classList.toggle('visible', (e.target as HTMLInputElement).checked);
      }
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
      // Blur follows change with the same text, which is already saved or waiting.
      if (raw !== settingsStore.settings.subtitleLangs) void patchSettings({ subtitleLangs: raw });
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
  const persistCookieContextChange = (patch: Partial<RosiSettings>) => {
    const previous = effectiveCookieContext();
    const saving = patchSettings(patch);
    // Drop metadata and in-flight lookups for the old context now. The new
    // context is not usable until the save confirms it, so do not auto-preview
    // yet: a refused save must not fall back to the stored cookies.
    const contextChanged = previous !== effectiveCookieContext();
    if (!contextChanged) return;
    invalidatePreviewCookieContext({ reschedule: false });
    const reschedule = prepareCookieContextPreview();
    void saving.then((saved) => {
      if (saved) reschedule();
    });
  };
  if (hookBrowserToggle)
    hookBrowserToggle.addEventListener('change', (e) => {
      if (browserChoiceContainer) {
        if ((e.target as HTMLInputElement).checked) {
          browserChoiceContainer.classList.add('visible');
        } else {
          browserChoiceContainer.classList.remove('visible');
        }
      }
      persistCookieContextChange({ hookBrowser: (e.target as HTMLInputElement).checked });
    });
  if (browserChoiceSelect)
    browserChoiceSelect.addEventListener('change', (e) => {
      persistCookieContextChange({ browserChoice: (e.target as HTMLSelectElement).value });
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
      void patchSettings({ showConsoleOutput: (e.target as HTMLInputElement).checked });
      updateConsoleVisibility(settingsStore.settings.showConsoleOutput);
    });
  // Animate Background toggle
  if (animateBackgroundToggle) {
    animateBackgroundToggle.addEventListener('change', (e) => {
      void patchSettings({ animateBackground: (e.target as HTMLInputElement).checked });
      updateBackgroundAnimation((e.target as HTMLInputElement).checked);
    });
  }
  if (themeSelect) {
    themeSelect.addEventListener('change', (e) => {
      const theme = (e.target as HTMLSelectElement).value as RosiSettings['theme'];
      void patchSettings({ theme });
      applyTheme(theme);
    });
  }
  if (flatUiToggle) {
    flatUiToggle.addEventListener('change', (e) => {
      const checked = (e.target as HTMLInputElement).checked;
      void patchSettings({ flatUi: checked });
      applyFlatUi(checked);
    });
  }

  // Notifications toggle
  if (notificationsToggle) {
    notificationsToggle.addEventListener('change', (e) => {
      void patchSettings({ notifications: (e.target as HTMLInputElement).checked });
    });
  }

  if (taskbarProgressToggle) {
    taskbarProgressToggle.addEventListener('change', (e) => {
      void patchSettings({ showTaskbarProgress: (e.target as HTMLInputElement).checked });
    });
  }
}

/** Application section: proxy and update check on startup. */
function bindApplicationSectionControls() {
  const { checkUpdatesOnStartupToggle, upstreamProxyInput } = refs;
  if (upstreamProxyInput) {
    // Commit on change only: a save per keystroke would validate partial proxy URLs.
    upstreamProxyInput.addEventListener('change', (e) => {
      const previousProxy = settingsStore.settings.upstreamProxy;
      const nextProxy = (e.target as HTMLInputElement).value;
      const saving = patchSettings({ upstreamProxy: nextProxy });
      // A lookup that started under the old proxy is stale immediately, even
      // before the save answers. Do not auto-preview from the stored proxy.
      if (previousProxy !== nextProxy) invalidatePreviewCookieContext({ reschedule: false });
      const reschedule = prepareCookieContextPreview();
      void saving.then((saved) => {
        // A newer edit owns the next invalidation and reschedule.
        if (saved && settingsStore.settings.upstreamProxy === nextProxy) reschedule();
      });
    });
  }

  // Check updates on startup
  if (checkUpdatesOnStartupToggle) {
    checkUpdatesOnStartupToggle.addEventListener('change', (e) => {
      void patchSettings({ checkUpdatesOnStartup: (e.target as HTMLInputElement).checked });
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
 * The updater hears of a channel change only after its save, and in the order of
 * the user's changes. A notice that a newer change has overtaken is skipped.
 */
let channelSaveChain: Promise<void> = Promise.resolve();
let channelChangeSeq = 0;

function queueUpdateChannelSave(channel: RosiSettings['updateChannel']) {
  const seq = ++channelChangeSeq;
  const saving = patchSettings({ updateChannel: channel });
  channelSaveChain = channelSaveChain.then(async () => {
    await saving;
    // Rust saves the channel itself and retires the old update identity first.
    if (seq === channelChangeSeq && !isStoreBuild()) {
      notifyUpdateChannelChanged(channel);
    }
  });
}

/** Update channel, reset, export, import, and statistics. */
export function bindSettingsActions() {
  const retrySettingsSave = document.getElementById('retrySettingsSave');
  retrySettingsSave?.addEventListener('click', () => {
    void flushSettings();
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
      queueUpdateChannelSave(
        (e.target as HTMLSelectElement).value as RosiSettings['updateChannel']
      );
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
        if (!(await flushSettings())) return;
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
                if (!(await flushSettings())) return;
                expectImportedSettings(true);
                const result = await api.importSettings();
                // Imported settings arrive as events, which may follow this reply.
                if (!result?.ok || !result.data.imported) expectImportedSettings(false);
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
                expectImportedSettings(false);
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
