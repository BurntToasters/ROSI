// Preview scheduling and request lifecycle. Rust picks the cookies, proxy, preset,
// playlist mode and cache use from the settings behind each lookup's ticket.
import { PREVIEW_DEBOUNCE_MS } from './constants';
import { batchHintUrls, isValidUrl, logError } from './core';
import { invalidateFormatRequest, isLookupRefusal } from './formats';
import { refreshEffectiveOptionsSummary } from './messages';
import { resetPlaylistScope, showPlaylistScope } from './playlist';
import { getSelectedPreset } from './presets';
import { hideVideoPreview, previewState, renderVideoPreview, showPreviewLoading } from './preview';
import { refs } from './refs';
import { settingsTicket } from './settings-store';
import { setButtonLoading, showToast } from './ui-helpers';
import { api } from '../api';
import type { SettingsTicket, VideoInfo } from '../generated/ipc-types';

function lookUpVideo(url: string, ticket: SettingsTicket, cache: 'only' | 'prefer' | 'refresh') {
  const presetId = refs.downloadPresetSelect?.value || undefined;
  return api.lookUpVideo({ url, presetId, ticket, cache });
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
  pendingProbe = null;
  if (previewController.previewDebounceTimer) {
    clearTimeout(previewController.previewDebounceTimer);
    previewController.previewDebounceTimer = null;
  }
  previewController.previewTargetUrl = null;
  previewController.previewTargetContextGeneration = -1;
  previewController.pendingPreviewUrl = null;
  previewController.pendingPreviewTicket = null;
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
  cancelScheduledPreview();
  hideVideoPreview();
  invalidateFormatRequest();
  refreshEffectiveOptionsSummary();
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
 * Call right after a cookie or proxy change was sent, and run the result once it
 * is confirmed. The change handler already dropped the old preview, so this only
 * schedules a fresh one. The ticket is from now: Rust refuses it if a cookie or
 * proxy change fails before the lookup runs.
 */
export function prepareCookieContextPreview(): () => void {
  const ticket = settingsTicket();
  const generation = previewController.cookieContextGeneration;
  const request = previewController.previewRequestToken;
  const url = refs.urlInput?.value.trim() ?? '';
  return () => {
    // A manual preview, Cancel, Hide, URL change or newer edit retires this callback.
    if (
      generation !== previewController.cookieContextGeneration ||
      request !== previewController.previewRequestToken ||
      url !== refs.urlInput?.value.trim()
    )
      return;
    previewController.lastPreviewUrl = null;
    if (previewState.isFetchingPreview) return;
    if (!url || !isValidUrl(url)) return;
    const targetIsForThisContext =
      previewController.previewTargetUrl === url &&
      previewController.previewTargetContextGeneration === generation;
    if (targetIsForThisContext) return;
    schedulePreview(url, ticket);
  };
}

export function applyPreviewResult(url: string, info: VideoInfo) {
  previewController.lastPreviewUrl = url;
  renderVideoPreview(info);
  if (info.isPlaylist) {
    showPlaylistScope(info.playlistCount ?? null, getSelectedPreset()?.playlist);
  } else {
    resetPlaylistScope();
  }
  refreshEffectiveOptionsSummary();
  setPreviewButtonLabel('Refresh');
}

// A probe crosses the native settings barrier even on an empty cache. Keep
// only the most recent pending target while one is still reading settings.
let probing = false;
let pendingProbe: { url: string; ticket: SettingsTicket } | null = null;

function probeStoredPreview(url: string, ticket: SettingsTicket) {
  if (probing) {
    pendingProbe = { url, ticket };
    return;
  }
  probing = true;
  showStoredPreview(url, ticket)
    .catch((error: unknown) => logError('Video preview failed', error))
    .finally(() => {
      probing = false;
      const next = pendingProbe;
      pendingProbe = null;
      if (
        next &&
        previewController.previewDebounceTimer &&
        next.url === previewController.previewTargetUrl
      ) {
        probeStoredPreview(next.url, next.ticket);
      }
    });
}

/** Shows a stored preview before the typing delay is over. */
async function showStoredPreview(url: string, ticket: SettingsTicket) {
  const requestToken = previewController.previewRequestToken;
  const result = await lookUpVideo(url, ticket, 'only');
  // A lookup, cancel or newer URL since then wins.
  if (
    requestToken !== previewController.previewRequestToken ||
    previewController.previewTargetUrl !== url ||
    refs.urlInput?.value.trim() !== url
  ) {
    return;
  }
  const stored = result?.ok ? result.data : null;
  const refused = result?.ok === false && isLookupRefusal(result.error.details);
  if (!stored && !refused) return;
  if (previewController.previewDebounceTimer) clearTimeout(previewController.previewDebounceTimer);
  previewController.previewDebounceTimer = null;
  if (stored) {
    previewController.previewRequestToken += 1;
    applyPreviewResult(url, stored.info);
  } else {
    // The same ticket would be refused again, and a newer one is the user's to take.
    setPreviewButtonLabel('Retry Preview');
  }
}

/** Auto-preview is best effort: failures stay silent until asked manually. */
export function schedulePreview(url: string, ticket?: SettingsTicket) {
  if (batchHintUrls(url).length > 1) return;
  if (previewController.previewDebounceTimer) clearTimeout(previewController.previewDebounceTimer);
  previewController.previewTargetUrl = url;
  previewController.previewTargetContextGeneration = previewController.cookieContextGeneration;
  // Taken now: the deferred lookup belongs to the turn that scheduled it.
  const scheduled = ticket ?? settingsTicket();
  previewController.previewDebounceTimer = setTimeout(() => {
    previewController.previewDebounceTimer = null;
    void runVideoPreview(true, scheduled);
  }, PREVIEW_DEBOUNCE_MS);
  probeStoredPreview(url, scheduled);
}

export async function runVideoPreview(auto = false, scheduled?: SettingsTicket) {
  if (!refs.urlInput || !refs.previewBtn) return;
  const url = refs.urlInput.value.trim();
  if (!url || batchHintUrls(url).length > 1 || !isValidUrl(url)) {
    if (!auto) showToast('Enter a valid URL first.', { type: 'warning' });
    return;
  }
  if (previewState.isFetchingPreview) {
    if (auto) {
      previewController.pendingPreviewUrl = url;
      previewController.pendingPreviewTicket = scheduled ?? null;
      return;
    }
    // Supersede the in-flight lookup so its cleanup cannot clear the loading
    // state we are about to set. Rust ends it when the new one starts; a separate
    // cancel could arrive after that and stop the new one.
    previewController.pendingPreviewUrl = null;
    previewController.pendingPreviewTicket = null;
    previewState.previewAbort?.();
  }
  if (!auto && previewController.previewDebounceTimer) {
    clearTimeout(previewController.previewDebounceTimer);
    previewController.previewDebounceTimer = null;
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
      previewController.previewRequestToken += 1;
      if (api.cancelVideoInfo) api.cancelVideoInfo();
      previewController.pendingPreviewUrl = null;
      previewController.pendingPreviewTicket = null;
      previewState.previewAbort?.();
      hideVideoPreview();
    },
    'Cancel Preview',
    'Cancel Preview'
  );

  try {
    // Before the first await, so a click names the edits made before it.
    const ticket = scheduled ?? settingsTicket();
    const result = await lookUpVideo(url, ticket, auto ? 'prefer' : 'refresh');
    if (wasCancelled || requestToken !== previewController.previewRequestToken) return;
    if (!result || result.ok !== true) {
      const message = result?.error?.message || 'Could not load preview.';
      const refused = isLookupRefusal(result?.error?.details);
      // Only the backend's NOT_AVAILABLE marks a cancel. Matching the message text
      // would also hide real failures whose message happens to contain "cancel".
      hideVideoPreview();
      if (!refused && result?.error?.code === 'NOT_AVAILABLE') return;
      if (auto) {
        setPreviewButtonLabel('Retry Preview');
      } else {
        showToast(refused ? message : `Could not load preview. ${message}`, { type: 'error' });
      }
      return;
    }
    // Only a cache-only lookup answers without data.
    if (result.data) applyPreviewResult(url, result.data.info);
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
      const queuedTicket = previewController.pendingPreviewTicket;
      previewController.pendingPreviewUrl = null;
      previewController.pendingPreviewTicket = null;
      if (queuedUrl && queuedTicket && refs.urlInput.value.trim() === queuedUrl) {
        // The queued lookup keeps the ticket from when it was scheduled, so a
        // refusal while the first lookup ran still blocks it.
        void runVideoPreview(true, queuedTicket);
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
  // Ticket taken when the queued URL was first scheduled.
  pendingPreviewTicket: SettingsTicket | null;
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
  pendingPreviewTicket: null,
  previewButtonLabel: 'Preview',
  lastPreviewUrl: null,
};
