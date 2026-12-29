// URL field state, primary action buttons, and activity replay.
import { batchHintUrls, isValidUrl } from './core';
import { invalidateFormatRequest } from './formats';
import { manualDownload, submitManualDownload } from './manual-download';
import { refreshEffectiveOptionsSummary } from './messages';
import { resetPlaylistScope } from './playlist';
import { hideVideoPreview } from './preview';
import { cancelScheduledPreview, previewController, schedulePreview } from './preview-controller';
import { refs } from './refs';
import { showToast } from './ui-helpers';

// ── Queue ownership of the download slot ────────────────────────────────────
let queueReasonTimer: ReturnType<typeof setTimeout> | null = null;

/** Shows why a queue run refused a download, in #downloadReadiness only. */
export function showQueueRunningReason(reason: string) {
  const hint = document.getElementById('downloadReadiness');
  if (!(hint instanceof HTMLElement)) return;
  hint.textContent = reason;
  hint.dataset.tone = 'blocked';
  if (queueReasonTimer !== null) clearTimeout(queueReasonTimer);
  queueReasonTimer = setTimeout(() => {
    queueReasonTimer = null;
    // Rebuild the readiness hint only if the reason is still the one showing.
    if (hint.textContent === reason) refreshEffectiveOptionsSummary(true);
  }, 8000);
}

/** Clears the URL field after its links were queued, unless it was edited since. */
export function clearSubmittedUrl(value: string, generation: number) {
  const input = refs.urlInput;
  if (!input || generation !== urlActionState.inputGeneration || input.value !== value) return;
  urlActionState.inputGeneration += 1;
  input.value = '';
  urlActionState.hasUrlValidationIntent = false;
  updateUrlButtons();
}

/** True when Enter or a click may start the idle Download action. */
export function isDownloadButtonIdle(): boolean {
  const button = refs.downloadBtn;
  return (
    !!button && !button.classList.contains('loading') && manualDownload.downloadResult === null
  );
}

// ── Activity replay ─────────────────────────────────────────────────────────
export function replayActivityDownload(id: string, entirePlaylist?: boolean) {
  if (manualDownload.requestId !== null) {
    // Before the start this is a second click. After it, say why nothing happens.
    if (manualDownload.started) {
      showToast('Wait for the current download to finish first.', { type: 'warning' });
    }
    return;
  }
  void submitManualDownload({
    kind: 'activity',
    id,
    ...(entirePlaylist && { entirePlaylist }),
  });
}

export function setDownloadButtonLabel(label: string) {
  if (!refs.downloadBtn) return;
  const textSpan = refs.downloadBtn.querySelector('span');
  if (textSpan) {
    textSpan.textContent = label;
  } else {
    refs.downloadBtn.textContent = label;
  }
}

export function syncPrimaryActionState() {
  const hasInput = !!refs.urlInput;
  const hasPrimaryButton = !!refs.downloadBtn;
  if (!hasInput || !hasPrimaryButton || !refs.urlInput || !refs.downloadBtn) return;
  const raw = refs.urlInput.value || '';
  const trimmed = raw.trim();
  if (trimmed !== urlActionState.lastFormatUrl) {
    urlActionState.lastFormatUrl = trimmed;
    invalidateFormatRequest();
  }
  const hasValue = trimmed.length > 0;
  const hintUrls = batchHintUrls(raw);
  urlActionState.pendingBatchUrls = hintUrls.length > 1 ? hintUrls : [];
  const isBatch = urlActionState.pendingBatchUrls.length > 1;
  const validUrl = hasValue && (isBatch || isValidUrl(trimmed));
  const showInvalid = urlActionState.hasUrlValidationIntent && hasValue && !validUrl;

  if (refs.urlInputContainer) {
    refs.urlInputContainer.classList.toggle('is-empty', !hasValue);
    refs.urlInputContainer.classList.toggle('is-valid', validUrl);
    refs.urlInputContainer.classList.toggle('is-invalid', showInvalid);
  }
  if (refs.downloadCard) {
    refs.downloadCard.classList.toggle('is-ready', validUrl);
    refs.downloadCard.classList.toggle('is-batch', isBatch);
  }
  if (showInvalid) {
    refs.urlInput.setAttribute('aria-invalid', 'true');
    if (refs.urlValidationMessage) {
      refs.urlValidationMessage.textContent = 'Enter a valid URL starting with http:// or https://';
    }
  } else {
    refs.urlInput.removeAttribute('aria-invalid');
    if (refs.urlValidationMessage) {
      refs.urlValidationMessage.textContent = isBatch
        ? `${urlActionState.pendingBatchUrls.length} links detected. They will be added to the queue.`
        : '';
    }
  }

  // The result state (Open File Location / Download complete) owns the button
  // until clearDownloadResult runs, so a sync must not relabel it.
  const isLoading = refs.downloadBtn.classList.contains('loading');
  if (!isLoading && manualDownload.downloadResult === null) {
    refs.downloadBtn.disabled = !validUrl;
    refs.downloadBtn.classList.toggle('is-disabled', !validUrl);
    setDownloadButtonLabel(
      isBatch ? `Add ${urlActionState.pendingBatchUrls.length} to Queue` : 'Download'
    );
  }

  if (
    isBatch ||
    (trimmed !== previewController.lastPreviewUrl && trimmed !== previewController.previewTargetUrl)
  ) {
    // Invalidate in-flight preview for the previous URL before scheduling the next.
    cancelScheduledPreview();
    hideVideoPreview();
    previewController.lastPreviewUrl = null;
    resetPlaylistScope();
  }
  if (!isBatch && validUrl && trimmed !== previewController.previewTargetUrl) {
    schedulePreview(trimmed);
  }
  if (refs.previewBtn && !refs.previewBtn.classList.contains('loading')) {
    refs.previewBtn.disabled = !validUrl || isBatch;
  }
  if (refs.fetchFormatsBtn && !refs.fetchFormatsBtn.classList.contains('loading')) {
    refs.fetchFormatsBtn.disabled = isBatch;
  }
}

export function updateUrlButtons() {
  const hasValue = !!(refs.urlInput && refs.urlInput.value.length > 0);
  if (refs.clearUrlBtn) refs.clearUrlBtn.classList.toggle('hidden', !hasValue);
  if (refs.pasteUrlBtn) refs.pasteUrlBtn.classList.toggle('hidden', hasValue);
  syncPrimaryActionState();
}

// Owned by the renderer controller; set during startup and updated while it runs.
export const urlActionState: {
  hasUrlValidationIntent: boolean;
  inputGeneration: number;
  lastFormatUrl: string | null;
  pendingBatchUrls: string[];
} = {
  hasUrlValidationIntent: false,
  inputGeneration: 0,
  lastFormatUrl: null,
  pendingBatchUrls: [],
};
