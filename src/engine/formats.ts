// Custom-profile format listing and its request state.
import { batchHintUrls, isValidUrl, logError } from './core';
import { refreshEffectiveOptionsSummary } from './messages';
import { showModal } from './overlays';
import { refs } from './refs';
import { settingsTicket } from './settings-store';
import { setButtonLoading, showToast } from './ui-helpers';
import { api } from '../api';

export let isFetchingFormats = false;
export let fetchFormatsAbort: (() => void) | null = null;

export let formatRequestGeneration = 0;
export let formatRequestUrl: string | null = null;

const discoveredFormatsById = new Map<string, RosiFormatEntry>();
const constraintListeners = new WeakSet<HTMLSelectElement>();
let discoveredFormatUrl: string | null = null;
const INCLUDED_AUDIO_MESSAGE = 'Audio is included in the selected video format';

/**
 * True when Rust refused a lookup for its settings or preset; its message is shown
 * as it is. Read before the code: a refusal can also carry NOT_AVAILABLE.
 */
export function isLookupRefusal(details: string | null | undefined): boolean {
  return details === 'settings' || details === 'preset';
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

function clearAdvancedFormatSelections(preserveDiscovery = false) {
  if (!preserveDiscovery) {
    discoveredFormatsById.clear();
    discoveredFormatUrl = null;
  }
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

export function invalidateFormatRequest({ preserveDiscovery = false } = {}) {
  if (formatRequestUrl !== null) {
    formatRequestGeneration += 1;
    formatRequestUrl = null;
    isFetchingFormats = false;
    fetchFormatsAbort = null;
    api.cancelFormats?.();
    const btn = document.getElementById('fetchFormatsBtn') as HTMLButtonElement | null;
    if (btn) setButtonLoading(btn, false);
  }
  // Completed lists and their stream constraints belong to the old URL or
  // browser context too. Apply alone reuses metadata from the same discovery.
  clearAdvancedFormatSelections(preserveDiscovery);
}

export async function fetchFormats() {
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

    if (batchHintUrls(videoUrl).length > 1) {
      showToast('Check formats for one link at a time.', { type: 'warning' });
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
    refreshEffectiveOptionsSummary();

    try {
      // Rust reads the cookies, proxy and preset behind the ticket, or refuses.
      const formatResult = await api.lookUpFormats({
        url: videoUrl,
        presetId: refs.downloadPresetSelect?.value || undefined,
        ticket: settingsTicket(),
      });
      if (wasCancelled || !isCurrentRequest()) return;
      if (!formatResult || formatResult.ok !== true) {
        const refusal = formatResult?.error;
        if (refusal && isLookupRefusal(refusal.details)) {
          setPickerMessage(refusal.message);
          showToast(refusal.message, { type: 'error' });
          return;
        }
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
        refreshEffectiveOptionsSummary();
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
