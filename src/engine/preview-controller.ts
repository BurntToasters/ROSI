// Preview scheduling, caching, and request lifecycle.
import { PREVIEW_CACHE_MAX, PREVIEW_CACHE_TTL_MS, PREVIEW_DEBOUNCE_MS } from './constants';
import { batchHintUrls, isValidUrl, logError } from './core';
import { invalidateFormatRequest, resolveNextDownloadCookieChoice } from './formats';
import { looksLikePlaylistUrl, resetPlaylistScope, showPlaylistScope } from './playlist';
import {
  RosiVideoInfo,
  hideVideoPreview,
  previewState,
  renderVideoPreview,
  showPreviewLoading,
} from './preview';
import { refs } from './refs';
import {
  capturePrivacyActionToken,
  confirmPrivacySettings,
  isPrivacyActionTokenCurrent,
} from './settings-store';
import { setButtonLoading, showToast } from './ui-helpers';
import { api } from '../api';

export function readPreviewCache(url: string): RosiVideoInfo | null {
  const cached = refs.previewCache.get(url);
  if (!cached) return null;
  if (Date.now() - cached.storedAt > PREVIEW_CACHE_TTL_MS) {
    refs.previewCache.delete(url);
    return null;
  }
  return cached.info;
}

export function writePreviewCache(url: string, info: RosiVideoInfo) {
  refs.previewCache.set(url, { info, storedAt: Date.now() });
  while (refs.previewCache.size > PREVIEW_CACHE_MAX) {
    const oldestKey = refs.previewCache.keys().next().value;
    if (typeof oldestKey !== 'string') break;
    refs.previewCache.delete(oldestKey);
  }
}

export function setPreviewButtonLabel(label: string) {
  previewController.previewButtonLabel = label;
  if (!refs.previewBtn || refs.previewBtn.classList.contains('loading')) return;
  const target = refs.previewBtn.querySelector('.btn-label');
  if (target) target.textContent = label;
}

export function restorePreviewButtonLabel() {
  setPreviewButtonLabel(previewController.previewButtonLabel);
}

export function cancelScheduledPreview() {
  if (previewController.previewDebounceTimer) {
    clearTimeout(previewController.previewDebounceTimer);
    previewController.previewDebounceTimer = null;
  }
  previewController.previewTargetUrl = null;
  previewController.previewTargetContextGeneration = -1;
  previewController.pendingPreviewUrl = null;
  previewController.pendingPreviewPrivacyToken = null;
  previewController.previewRequestToken += 1;
  if (previewState.isFetchingPreview) {
    // The lookup belongs to the URL being replaced. Stop it now, so Preview does not
    // stay on "Cancel Preview" and the next URL's auto-preview is not held up.
    api.cancelVideoInfo();
    previewState.previewAbort?.();
  }
  setPreviewButtonLabel('Preview');
}

/**
 * Clear private-context metadata and any lookup that belongs to the old cookie
 * context. An automatic lookup runs again only when the caller confirms the new
 * context was saved; a failed change leaves no preview rather than one fetched
 * with the stored cookies.
 */
export function invalidatePreviewCookieContext(options: { reschedule?: boolean } = {}) {
  previewController.cookieContextGeneration += 1;
  refs.previewCache.clear();
  cancelScheduledPreview();
  hideVideoPreview();
  invalidateFormatRequest();
  previewController.lastPreviewUrl = null;
  const url = refs.urlInput?.value.trim() ?? '';
  if (options.reschedule === false) {
    // A button refresh must not re-arm this URL after a refused change.
    // The target generation stays invalid until a confirmed change schedules it.
    previewController.previewTargetUrl = url || null;
    return;
  }
  if (url && isValidUrl(url)) schedulePreview(url);
}

/**
 * Finish a confirmed cookie-context change. The change handler already
 * invalidated the old metadata, so do not invalidate again: that could cancel a
 * preview or format lookup the user started after the change. Only a fresh
 * automatic preview is scheduled when nothing newer already targets the URL.
 */
export function reschedulePreviewAfterConfirmedCookieContext(
  privacyToken: number = capturePrivacyActionToken()
) {
  refs.previewCache.clear();
  previewController.lastPreviewUrl = null;
  if (previewState.isFetchingPreview) return;
  const url = refs.urlInput?.value.trim() ?? '';
  if (!url || !isValidUrl(url)) return;
  const targetIsForThisContext =
    previewController.previewTargetUrl === url &&
    previewController.previewTargetContextGeneration === previewController.cookieContextGeneration;
  if (targetIsForThisContext) return;
  schedulePreview(url, privacyToken);
}

export function applyPreviewResult(url: string, info: RosiVideoInfo) {
  previewController.lastPreviewUrl = url;
  renderVideoPreview(info);
  if (info.isPlaylist) {
    showPlaylistScope(info.playlistCount);
  } else {
    resetPlaylistScope();
  }
  setPreviewButtonLabel('Refresh');
}

/** Auto-preview is best effort: failures stay silent until asked manually. */
export function schedulePreview(url: string, privacyToken = capturePrivacyActionToken()) {
  // The deferred lookup belongs to the turn that scheduled it. A refusal after
  // that turn must not let it run with the restored (stored) private context.
  if (!isPrivacyActionTokenCurrent(privacyToken) || batchHintUrls(url).length > 1) return;
  if (previewController.previewDebounceTimer) clearTimeout(previewController.previewDebounceTimer);
  previewController.previewTargetUrl = url;
  previewController.previewTargetContextGeneration = previewController.cookieContextGeneration;
  const cached = readPreviewCache(url);
  if (cached) {
    // Cache hits still bump the token so an older in-flight fetch cannot repaint.
    previewController.previewRequestToken += 1;
    applyPreviewResult(url, cached);
    return;
  }
  previewController.previewDebounceTimer = setTimeout(() => {
    previewController.previewDebounceTimer = null;
    void runVideoPreview(true, privacyToken);
  }, PREVIEW_DEBOUNCE_MS);
}

export async function runVideoPreview(auto = false, privacyToken = capturePrivacyActionToken()) {
  if (!isPrivacyActionTokenCurrent(privacyToken)) {
    // A privacy save was refused after this lookup was scheduled or queued.
    // Leave a newer manual lookup alone and mark the old target for retry.
    if (auto) setPreviewButtonLabel('Retry Preview');
    return;
  }
  if (!refs.urlInput || !refs.previewBtn) return;
  const url = refs.urlInput.value.trim();
  if (!url || !isValidUrl(url)) {
    if (!auto) showToast('Enter a valid URL first.', { type: 'warning' });
    return;
  }
  const cached = readPreviewCache(url);
  if (cached && auto) {
    applyPreviewResult(url, cached);
    return;
  }
  if (previewState.isFetchingPreview) {
    if (auto) {
      previewController.pendingPreviewUrl = url;
      previewController.pendingPreviewPrivacyToken = privacyToken;
      return;
    }
    // Supersede the in-flight lookup so its cleanup cannot clear the loading
    // state we are about to set.
    previewController.pendingPreviewUrl = null;
    previewController.pendingPreviewPrivacyToken = null;
    api.cancelVideoInfo();
    previewState.previewAbort?.();
  }
  // Stale in-flight replies are ignored via this generation token.
  previewController.previewRequestToken += 1;
  const requestToken = previewController.previewRequestToken;
  previewController.activePreviewRequestToken = requestToken;
  previewState.isFetchingPreview = true;

  showPreviewLoading();

  let wasCancelled = false;
  previewState.previewAbort = () => {
    wasCancelled = true;
    if (previewController.activePreviewRequestToken !== requestToken) return;
    previewController.activePreviewRequestToken = null;
    previewState.isFetchingPreview = false;
    previewState.previewAbort = null;
    setButtonLoading(refs.previewBtn, false);
  };
  setButtonLoading(
    refs.previewBtn,
    true,
    () => {
      if (api.cancelVideoInfo) api.cancelVideoInfo();
      previewController.pendingPreviewUrl = null;
      previewController.pendingPreviewPrivacyToken = null;
      previewState.previewAbort?.();
      hideVideoPreview();
    },
    'Cancel Preview',
    'Cancel Preview'
  );

  try {
    // Preview reads the cookie choice from the saved settings. Wait for a
    // pending privacy edit, and never look up with the stored context if that
    // save fails or refuses the edit.
    const privacyConfirmed = await confirmPrivacySettings({ privacyToken });
    if (wasCancelled || requestToken !== previewController.previewRequestToken) return;
    if (!privacyConfirmed || !isPrivacyActionTokenCurrent(privacyToken)) {
      hideVideoPreview();
      if (auto) {
        setPreviewButtonLabel('Retry Preview');
      } else {
        showToast('Could not save settings before loading the preview.', { type: 'error' });
      }
      return;
    }
    const playlistMode = looksLikePlaylistUrl(url) ? 'all' : 'current';
    const cookieResolution = await resolveNextDownloadCookieChoice(url);
    if (wasCancelled || requestToken !== previewController.previewRequestToken) return;
    if (!cookieResolution.ok && cookieResolution.presetSelected) {
      hideVideoPreview();
      if (auto) {
        setPreviewButtonLabel('Retry Preview');
      } else {
        showToast('Could not resolve the selected preset settings. Please try again.', {
          type: 'error',
        });
      }
      return;
    }
    const cookies = cookieResolution.ok ? cookieResolution.choice : null;
    if (!isPrivacyActionTokenCurrent(privacyToken)) {
      hideVideoPreview();
      if (auto) {
        setPreviewButtonLabel('Retry Preview');
      } else {
        showToast('Could not confirm the privacy settings. Please try again.', { type: 'error' });
      }
      return;
    }
    const result = cookies
      ? await api.getVideoInfo(url, playlistMode, cookies)
      : await api.getVideoInfo(url, playlistMode);
    if (wasCancelled || requestToken !== previewController.previewRequestToken) return;
    if (!result || result.ok !== true) {
      const message = result?.error?.message || 'Could not load preview.';
      // Only the backend's NOT_AVAILABLE marks a cancel. Matching the message text
      // would also hide real failures whose message happens to contain "cancel".
      if (result?.error?.code === 'NOT_AVAILABLE') return;
      hideVideoPreview();
      if (auto) {
        setPreviewButtonLabel('Retry Preview');
      } else {
        showToast(`Could not load preview. ${message}`, { type: 'error' });
      }
      return;
    }
    const info = result.data as RosiVideoInfo;
    writePreviewCache(url, info);
    applyPreviewResult(url, info);
  } catch (e) {
    if (!wasCancelled && requestToken === previewController.previewRequestToken) {
      hideVideoPreview();
      if (auto) {
        setPreviewButtonLabel('Retry Preview');
      } else {
        showToast('Could not load preview.', { type: 'error' });
      }
      logError('Video preview failed', e);
    }
  } finally {
    if (previewController.activePreviewRequestToken === requestToken) {
      previewController.activePreviewRequestToken = null;
      previewState.isFetchingPreview = false;
      previewState.previewAbort = null;
      setButtonLoading(refs.previewBtn, false);
      restorePreviewButtonLabel();
      const queuedUrl = previewController.pendingPreviewUrl;
      const queuedPrivacyToken = previewController.pendingPreviewPrivacyToken;
      previewController.pendingPreviewUrl = null;
      previewController.pendingPreviewPrivacyToken = null;
      if (queuedUrl && refs.urlInput.value.trim() === queuedUrl) {
        // The queued lookup keeps the epoch from when it was scheduled, so a
        // refusal while the first lookup ran still blocks it.
        void runVideoPreview(true, queuedPrivacyToken ?? capturePrivacyActionToken());
      }
    }
  }
}

export const runManualVideoPreview = () => {
  void runVideoPreview(false);
};

// Owned by the renderer controller; set during startup and updated while it runs.
export const previewController: {
  previewDebounceTimer: ReturnType<typeof setTimeout> | null;
  previewTargetUrl: string | null;
  // Cookie context the target was scheduled for. A saved change compares this
  // with cookieContextGeneration so an old target is refreshed, while a lookup
  // started after the change is left alone.
  previewTargetContextGeneration: number;
  cookieContextGeneration: number;
  previewRequestToken: number;
  activePreviewRequestToken: number | null;
  pendingPreviewUrl: string | null;
  // Refusal epoch captured when the queued URL was first scheduled.
  pendingPreviewPrivacyToken: number | null;
  previewButtonLabel: string;
  lastPreviewUrl: string | null;
} = {
  previewDebounceTimer: null,
  previewTargetUrl: null,
  previewTargetContextGeneration: -1,
  cookieContextGeneration: 0,
  previewRequestToken: 0,
  activePreviewRequestToken: null,
  pendingPreviewUrl: null,
  pendingPreviewPrivacyToken: null,
  previewButtonLabel: 'Preview',
  lastPreviewUrl: null,
};
