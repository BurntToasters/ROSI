// Custom-profile format listing and its request state.
import { isValidUrl, logError } from './core';
import { showModal } from './overlays';
import { refs } from './refs';
import {
  capturePrivacyActionToken,
  confirmPrivacySettings,
  isPrivacyActionTokenCurrent,
} from './settings-store';
import { setButtonLoading, showToast } from './ui-helpers';
import { api, type RosiCookieChoice } from '../api';

export let isFetchingFormats = false;
export let fetchFormatsAbort: (() => void) | null = null;

export let formatRequestGeneration = 0;
export let formatRequestUrl: string | null = null;

const discoveredFormatsById = new Map<string, RosiFormatEntry>();
const constraintListeners = new WeakSet<HTMLSelectElement>();
let discoveredFormatUrl: string | null = null;
const INCLUDED_AUDIO_MESSAGE = 'Audio is included in the selected video format';

/**
 * The browser-cookie choice the next download would use. Rust resolves it from
 * the same preset the download sends (the selected preset id), so listings and
 * previews match the download. `ok: false` reports a failed resolve; callers
 * must fail closed for a selected preset instead of silently sending no choice,
 * because the saved settings may re-enable cookies the preset turns off.
 */
export type NextDownloadCookieResolution =
  { ok: true; choice: RosiCookieChoice | null } | { ok: false; presetSelected: boolean };

export async function resolveNextDownloadCookieChoice(
  url: string
): Promise<NextDownloadCookieResolution> {
  const presetId = refs.downloadPresetSelect?.value || undefined;
  try {
    const resolved = await api.resolveDownloadOptions({
      url,
      ...(presetId ? { presetId } : {}),
    });
    if (!resolved || resolved.ok !== true) {
      return { ok: false, presetSelected: Boolean(presetId) };
    }
    const choice: RosiCookieChoice = {
      hookBrowser: resolved.data.hookBrowser ?? undefined,
      browserChoice: resolved.data.browserChoice ?? undefined,
    };
    return {
      ok: true,
      choice:
        choice.hookBrowser === undefined && choice.browserChoice === undefined ? null : choice,
    };
  } catch {
    return { ok: false, presetSelected: Boolean(presetId) };
  }
}

function setSelectMessage(select: HTMLSelectElement | null, message: string) {
  if (!select) return;
  const option = document.createElement('option');
  option.value = '';
  option.textContent = message;
  select.replaceChildren(option);
}

function setPickerMessage(message: string) {
  setSelectMessage(document.getElementById('videoFormat') as HTMLSelectElement | null, message);
  setSelectMessage(document.getElementById('audioFormat') as HTMLSelectElement | null, message);
}

function appendFormatOption(select: HTMLSelectElement | null, format: RosiFormatEntry) {
  if (!select) return;
  const option = document.createElement('option');
  option.value = format.formatId;
  option.textContent = format.displayLabel;
  select.appendChild(option);
}

/** Keep the custom audio picker consistent with the selected video stream. */
export function syncFormatSelectionConstraints() {
  const videoSelect = document.getElementById('videoFormat') as HTMLSelectElement | null;
  const audioSelect = document.getElementById('audioFormat') as HTMLSelectElement | null;
  if (!videoSelect || !audioSelect) return;

  const currentUrl = (document.getElementById('url') as HTMLInputElement | null)?.value.trim();
  const format =
    currentUrl === discoveredFormatUrl ? discoveredFormatsById.get(videoSelect.value) : undefined;
  const videoContainsAudio = format?.streamKind === 'audioVideo';
  const hasAudioFormats =
    currentUrl === discoveredFormatUrl &&
    [...discoveredFormatsById.values()].some((entry) => entry.streamKind === 'audio');
  const placeholder = audioSelect.options[0];
  if (placeholder?.value === '') {
    if (videoContainsAudio) {
      placeholder.textContent = INCLUDED_AUDIO_MESSAGE;
    } else if (
      currentUrl === discoveredFormatUrl &&
      discoveredFormatUrl !== null &&
      !hasAudioFormats
    ) {
      placeholder.textContent = 'No audio formats found';
    } else if (
      [...audioSelect.options].some((option) => option.value) ||
      placeholder.textContent === INCLUDED_AUDIO_MESSAGE
    ) {
      placeholder.textContent = 'Select Audio Format';
    }
  }
  if (videoContainsAudio) audioSelect.value = '';
  audioSelect.disabled = videoContainsAudio;
}

function watchVideoFormatSelection(select: HTMLSelectElement | null) {
  if (!select || constraintListeners.has(select)) return;
  select.addEventListener('change', syncFormatSelectionConstraints);
  constraintListeners.add(select);
}

export function clearAdvancedFormatSelections() {
  setSelectMessage(
    document.getElementById('videoFormat') as HTMLSelectElement | null,
    'Select Video Format'
  );
  setSelectMessage(
    document.getElementById('audioFormat') as HTMLSelectElement | null,
    'Select Audio Format'
  );
  formatState.formatSelectionsUrl = null;
  syncFormatSelectionConstraints();
}

export function invalidateFormatRequest() {
  if (formatRequestUrl === null) return;
  formatRequestGeneration += 1;
  formatRequestUrl = null;
  isFetchingFormats = false;
  fetchFormatsAbort = null;
  api.cancelFormats?.();
  const btn = document.getElementById('fetchFormatsBtn') as HTMLButtonElement | null;
  if (btn) setButtonLoading(btn, false);
  // The interrupted check left both lists on "Loading...".
  clearAdvancedFormatSelections();
}

export async function fetchFormats() {
  const privacyToken = capturePrivacyActionToken();
  const btn = document.getElementById('fetchFormatsBtn') as HTMLButtonElement | null;
  const urlInput = document.getElementById('url') as HTMLInputElement | null;
  const videoSelect = document.getElementById('videoFormat') as HTMLSelectElement | null;
  const audioSelect = document.getElementById('audioFormat') as HTMLSelectElement | null;
  const videoUrl = urlInput?.value.trim() || null;

  try {
    if (!btn || !videoUrl) {
      showToast('Please enter a video URL first.', { type: 'warning' });
      return;
    }

    if (!isValidUrl(videoUrl)) {
      clearAdvancedFormatSelections();
      setPickerMessage('Invalid URL');
      showToast('Please enter a valid URL starting with http:// or https://', {
        type: 'warning',
      });
      return;
    }

    if (isFetchingFormats) return;
    isFetchingFormats = true;
    const requestGeneration = ++formatRequestGeneration;
    formatRequestUrl = videoUrl;
    formatState.formatSelectionsUrl = null;
    discoveredFormatsById.clear();
    discoveredFormatUrl = null;
    watchVideoFormatSelection(videoSelect);
    if (audioSelect) audioSelect.disabled = false;
    const isCurrentRequest = () =>
      requestGeneration === formatRequestGeneration && formatRequestUrl === videoUrl;
    let wasCancelled = false;
    fetchFormatsAbort = () => {
      if (!isCurrentRequest()) return;
      wasCancelled = true;
      formatRequestGeneration += 1;
      formatRequestUrl = null;
      formatState.formatSelectionsUrl = null;
      isFetchingFormats = false;
      fetchFormatsAbort = null;
      setPickerMessage('Format check cancelled');
      setButtonLoading(btn, false);
    };
    setButtonLoading(
      btn,
      true,
      () => {
        api.cancelFormats();
        fetchFormatsAbort?.();
      },
      'Cancel Format Check'
    );
    setSelectMessage(videoSelect, 'Loading...');
    setSelectMessage(audioSelect, 'Loading...');

    try {
      // Formats resolve the same cookie choice as a download. Do not start the
      // lookup with an unconfirmed or refused privacy setting.
      const privacyConfirmed = await confirmPrivacySettings({ privacyToken });
      if (wasCancelled || !isCurrentRequest()) return;
      if (!privacyConfirmed || !isPrivacyActionTokenCurrent(privacyToken)) {
        setPickerMessage('Could not save settings before loading formats');
        showToast('Could not save settings before loading formats.', { type: 'error' });
        return;
      }
      const cookieResolution = await resolveNextDownloadCookieChoice(videoUrl);
      if (wasCancelled || !isCurrentRequest()) return;
      if (!cookieResolution.ok && cookieResolution.presetSelected) {
        setPickerMessage('Could not resolve the preset settings');
        showToast('Could not resolve the selected preset settings. Please try again.', {
          type: 'error',
        });
        return;
      }
      const cookies = cookieResolution.ok ? cookieResolution.choice : null;
      if (!isPrivacyActionTokenCurrent(privacyToken)) {
        setPickerMessage('Could not confirm the privacy settings');
        showToast('Could not confirm the privacy settings. Please try again.', { type: 'error' });
        return;
      }
      const formatResult = cookies
        ? await api.getFormats(videoUrl, cookies)
        : await api.getFormats(videoUrl);
      if (wasCancelled || !isCurrentRequest()) return;
      if (!formatResult || formatResult.ok !== true) {
        if (formatResult?.error?.code === 'NOT_AVAILABLE') {
          formatState.formatSelectionsUrl = null;
          setPickerMessage('Format check cancelled');
          return;
        }
        const errorMessage = formatResult?.error?.message || 'Unknown error';
        setPickerMessage('Error loading formats');
        showModal({
          title: 'Format Fetch Failed',
          message: `Could not retrieve formats.\nError: ${errorMessage}`,
          buttons: [{ label: 'OK', primary: true }],
        });
        return;
      }

      const formats = formatResult.data.formats;
      if (!Array.isArray(formats)) throw new Error('Format metadata did not contain a list.');
      formats.forEach((format) => discoveredFormatsById.set(format.formatId, format));
      discoveredFormatUrl = videoUrl;
      const videoFormats = formats.filter((format) => format.streamKind !== 'audio');
      const audioFormats = formats.filter((format) => format.streamKind === 'audio');
      setSelectMessage(videoSelect, 'Select Video Format');
      setSelectMessage(audioSelect, 'Select Audio Format');
      videoFormats.forEach((format) => appendFormatOption(videoSelect, format));
      audioFormats.forEach((format) => appendFormatOption(audioSelect, format));
      if (videoFormats.length === 0) setSelectMessage(videoSelect, 'No video formats found');
      if (audioFormats.length === 0) setSelectMessage(audioSelect, 'No audio formats found');
      formatState.formatSelectionsUrl = formats.length > 0 ? videoUrl : null;
      syncFormatSelectionConstraints();
    } catch (e) {
      if (!isCurrentRequest()) return;
      const errorMessage = typeof e === 'string' ? e : (e as Error)?.message || 'Unknown error';
      setPickerMessage('Error loading formats');
      showModal({
        title: 'Format Fetch Failed',
        message: `Could not retrieve formats.\nError: ${errorMessage}`,
        buttons: [{ label: 'OK', primary: true }],
      });
    } finally {
      if (isCurrentRequest()) {
        isFetchingFormats = false;
        formatRequestUrl = null;
        fetchFormatsAbort = null;
        setButtonLoading(btn, false);
      }
    }
  } catch (outerError) {
    logError('Unexpected error in fetchFormats', outerError);
    isFetchingFormats = false;
    if (btn) setButtonLoading(btn, false);
    setPickerMessage('Error loading formats');
    showModal({
      title: 'Unexpected Error',
      message: 'An unexpected error occurred while fetching formats. Please try again.',
      buttons: [{ label: 'OK', primary: true }],
    });
  }
}

// Shared with the renderer controller, which updates these while it runs.
export const formatState: {
  formatSelectionsUrl: string | null;
} = {
  formatSelectionsUrl: null,
};
