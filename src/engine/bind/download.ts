// Startup bindings for format fetching and the download button.
import { applyActiveDownloadProgressPhases, isValidUrl, logError } from '../core';
import { fetchFormats } from '../formats';
import {
  beginManualDownloadOperation,
  failManualDownloadStart,
  manualDownload,
  prepareManualDownloadStart,
  receiveManualDownloadStart,
  showManualDownloadRunning,
} from '../manual-download';
import {
  applyPlaylistValidation,
  capturePlaylistScope,
  playlistScopeMatches,
  validatePlaylistSnapshot,
} from '../playlist';
import {
  buildRequestOverrides,
  currentRequestRequiresFormatSelection,
  readAdvancedFormatSelections,
} from '../presets';
import { downloadState, hideProgressBar } from '../progress';
import { addUrlsToQueue, extractQueueLinks, queueController } from '../queue-controller';
import { refs } from '../refs';
import {
  capturePrivacyActionToken,
  confirmPrivacySettings,
  isPrivacyActionTokenCurrent,
  persistSettings,
  settingsStore,
} from '../settings-store';
import { appendConsoleOutput, setButtonLoading, showToast } from '../ui-helpers';
import { checkForUpdates } from '../updater-ui';
import {
  refuseDuringQueueRun,
  syncPrimaryActionState,
  updateUrlButtons,
  urlActionState,
} from '../url-actions';
import { api } from '../../api';

/**
 * True while a queue item owns the download slot. Unlike refuseDuringQueueRun,
 * this only reads state, so it never changes the readiness hint.
 */
function queueDownloadRunning(): boolean {
  return queueController.currentQueue.some((item) => item.status === 'downloading');
}

/**
 * Hides the progress bar only when no queue download is using it. A manual start
 * rejected after a queue began must not hide the queue's bar.
 */
function hideManualProgressBar() {
  if (!queueDownloadRunning()) hideProgressBar();
}

/** Format fetching, the download button, and manual update checks. */
export function bindDownloadControls() {
  const { checkUpdateBtn, downloadBtn, fetchFormatsBtn, outputEl } = refs;
  if (fetchFormatsBtn) {
    fetchFormatsBtn.onclick = fetchFormats;
  }

  // download button
  if (downloadBtn) {
    downloadBtn._originalClick = async function () {
      let operation = -1;
      try {
        if (downloadState.isDownloading) return;
        // A running queue item owns the download slot. Refuse before the console,
        // progress bar, or button are touched. A multi-link paste is a queue add,
        // so it is still allowed; the extraction below decides that.
        const typedBatch = urlActionState.pendingBatchUrls.length > 1;
        if (!typedBatch && refuseDuringQueueRun()) return;
        operation = beginManualDownloadOperation();
        downloadState.isDownloading = true;
        urlActionState.hasUrlValidationIntent = true;
        syncPrimaryActionState();

        const urlInput = document.getElementById('url') as HTMLInputElement | null;
        const url = urlInput ? urlInput.value : null;
        if (!url || url.trim() === '') {
          failManualDownloadStart(operation);
          downloadState.isDownloading = false;
          syncPrimaryActionState();
          showToast('Please enter a video URL.', { type: 'warning' });
          return;
        }

        // The backend reads the privacy settings from disk when a download or
        // queue add starts. Start that save with the click, before extraction,
        // so a delayed extraction cannot dispatch with an unconfirmed value.
        const privacyToken = capturePrivacyActionToken();
        const privacyConfirmed = confirmPrivacySettings({ privacyToken });

        // Capture URL-owned choices before the first await. Extraction can take
        // a while, and a newer edit must not change what this click sends or
        // make a batch path validate a scope it does not use.
        const submittedUrl = url.trim();
        const inputGeneration = urlActionState.inputGeneration;
        const submittedValue = urlInput?.value ?? url;
        const urlIsValid = isValidUrl(submittedUrl);
        const formatSelections = readAdvancedFormatSelections(submittedUrl);
        const requiresFormatSelection = currentRequestRequiresFormatSelection();
        const playlistScope = capturePlaylistScope();
        const playlistResult = validatePlaylistSnapshot(playlistScope);
        const requestOverrides = buildRequestOverrides({
          formats: formatSelections,
          playlist:
            playlistScope.visible && playlistResult.ok ? playlistResult.selection : undefined,
        });

        // Multiple links go to the queue instead of the single-download path.
        const extracted = await extractQueueLinks(url);

        // Never dispatch with a privacy setting that was not confirmed, even
        // when the save was refused while extraction was still running.
        if (!(await privacyConfirmed) || !isPrivacyActionTokenCurrent(privacyToken)) {
          failManualDownloadStart(operation);
          downloadState.isDownloading = false;
          syncPrimaryActionState();
          showToast('Could not save download settings. Please try again.', { type: 'error' });
          return;
        }

        // The visible queue action survives native deduplication and rejection.
        if (typedBatch || (extracted.ok && extracted.data.urls.length > 1)) {
          failManualDownloadStart(operation);
          downloadState.isDownloading = false;
          if (!extracted.ok) {
            syncPrimaryActionState();
            showToast(extracted.error.message || 'Could not read the links.', {
              type: 'warning',
            });
            return;
          }
          const batch = extracted.data;
          if (batch.urls.length === 0) {
            syncPrimaryActionState();
            const ignored =
              batch.rejectedCount > 0 ? ` ${batch.rejectedCount} ignored as invalid.` : '';
            showToast(`No valid http or https links were found.${ignored}`, {
              type: 'warning',
            });
            return;
          }
          const added = await addUrlsToQueue(batch.urls, batch.rejectedCount, privacyToken);
          if (
            added &&
            urlInput &&
            inputGeneration === urlActionState.inputGeneration &&
            urlInput.value === submittedValue
          ) {
            urlActionState.inputGeneration += 1;
            urlInput.value = '';
            urlActionState.hasUrlValidationIntent = false;
            updateUrlButtons();
          }
          syncPrimaryActionState();
          return;
        }

        // The queue may have started while the link was being read.
        if (refuseDuringQueueRun()) {
          failManualDownloadStart(operation);
          downloadState.isDownloading = false;
          syncPrimaryActionState();
          return;
        }

        // Validate the URL and controls captured before extraction.
        if (!urlIsValid) {
          failManualDownloadStart(operation);
          downloadState.isDownloading = false;
          syncPrimaryActionState();
          showToast('Please enter a valid URL starting with http:// or https://', {
            type: 'warning',
          });
          return;
        }

        if (
          requiresFormatSelection &&
          !formatSelections.videoFormat &&
          !formatSelections.audioFormat
        ) {
          failManualDownloadStart(operation);
          downloadState.isDownloading = false;
          syncPrimaryActionState();
          showToast(
            'Choose a video or audio quality first. Use Check Available Formats, then select one.',
            {
              type: 'warning',
            }
          );
          return;
        }

        const playlistUnchanged =
          inputGeneration === urlActionState.inputGeneration && playlistScopeMatches(playlistScope);
        if (playlistScope.visible && !playlistResult.ok) {
          failManualDownloadStart(operation);
          downloadState.isDownloading = false;
          // A newer edit owns the controls now, so leave its inline state alone.
          if (playlistUnchanged) applyPlaylistValidation(playlistResult);
          syncPrimaryActionState();
          showToast(playlistResult.message, { type: 'warning' });
          return;
        }
        if (playlistScope.visible && playlistUnchanged) {
          applyPlaylistValidation(playlistResult);
        }
        let savePath = settingsStore.settings.askDownloadLocation
          ? null
          : settingsStore.settings.downloadFolder?.trim() || null;
        // "Ask every time" off with no folder is not a blocker: the backend saves to
        // the Downloads folder when outputPath is omitted (same as the queue path).
        const usesDefaultFolder = !settingsStore.settings.askDownloadLocation && !savePath;
        if (!savePath && !usesDefaultFolder) {
          try {
            savePath = await api.selectDownloadLocation();
          } catch (dialogError) {
            failManualDownloadStart(operation);
            logError('Error opening save dialog', dialogError);
            downloadState.isDownloading = false;
            syncPrimaryActionState();
            showToast('Could not open the save location dialog. Please try again.', {
              type: 'error',
            });
            return;
          }
          // A queue may have started while the folder dialog was open.
          if (refuseDuringQueueRun()) {
            failManualDownloadStart(operation);
            downloadState.isDownloading = false;
            syncPrimaryActionState();
            return;
          }
        }

        if (!savePath && !usesDefaultFolder) {
          failManualDownloadStart(operation);
          downloadState.isDownloading = false;
          syncPrimaryActionState();
          if (outputEl) {
            outputEl.replaceChildren();
            appendConsoleOutput(outputEl, '⚠️ Download cancelled: No save location selected.');
          }
          return;
        }
        // Rust reads settings from disk when the download starts, so flush the
        // 300ms debounce on every path. A folder chosen in "Ask every time" is for
        // this download only and is not saved as the download folder.
        const saved = await persistSettings({ immediate: true, privacyToken });
        // A queue may have started while the settings were saving.
        if (refuseDuringQueueRun()) {
          failManualDownloadStart(operation);
          downloadState.isDownloading = false;
          syncPrimaryActionState();
          return;
        }
        if (!saved) {
          failManualDownloadStart(operation);
          downloadState.isDownloading = false;
          syncPrimaryActionState();
          showToast('Could not save download settings. Please try again.', { type: 'error' });
          return;
        }
        if (outputEl) outputEl.textContent = '';
        showManualDownloadRunning(operation);

        const { videoFormat, audioFormat } = formatSelections;

        applyActiveDownloadProgressPhases(settingsStore.settings, 'Starting download...', {
          videoFormat,
          audioFormat,
        });

        prepareManualDownloadStart(operation);
        const startResult = await api.downloadVideo({
          url: submittedUrl,
          ...(savePath ? { outputPath: savePath } : {}),
          ...requestOverrides,
        });
        if (operation !== manualDownload.manualDownloadOperation) {
          // A stale reply still settles its own start (see receiveManualDownloadStart).
          if (startResult?.ok === true) receiveManualDownloadStart(startResult.data, operation);
          else failManualDownloadStart(operation);
          return;
        }
        if (!startResult || startResult.ok !== true) {
          failManualDownloadStart(operation);
          downloadState.isDownloading = false;
          setButtonLoading(downloadBtn, false);
          syncPrimaryActionState();
          hideManualProgressBar();
          showToast(
            startResult?.error?.message || 'Download request was rejected before starting.',
            { type: 'error' }
          );
        } else {
          receiveManualDownloadStart(startResult.data, operation);
        }
      } catch (downloadError) {
        if (operation < 0 || operation !== manualDownload.manualDownloadOperation) return;
        failManualDownloadStart(operation);
        logError('Unexpected error starting download', downloadError);
        downloadState.isDownloading = false;
        setButtonLoading(downloadBtn, false);
        syncPrimaryActionState();
        hideManualProgressBar();
        showToast('An unexpected error occurred while starting the download. Please try again.', {
          type: 'error',
        });
      }
    };
    downloadBtn.onclick = downloadBtn._originalClick;
  }

  if (checkUpdateBtn) {
    checkUpdateBtn.onclick = checkForUpdates;
  }
}
