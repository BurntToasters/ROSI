// Download presets: listing, building, and applying.
import { RosiDownloadPreset, RosiPlaylistSelection, RosiSettings } from './core';
import { formatState, invalidateFormatRequest, syncFormatSelectionConstraints } from './formats';
import { refreshEffectiveOptionsSummary } from './messages';
import {
  applyPlaylistSelectionToRadios,
  capturePlaylistScope,
  syncPlaylistPreset,
} from './playlist';
import { refs } from './refs';
import { flushSettings, getPresets, settingsStore, submitSettings } from './settings-store';
import { updateUIFromSettings } from './settings-view';
import type { SubmissionFields } from '../commands';
import { api } from '../api';

export function getSelectedPreset(): RosiDownloadPreset | null {
  const id = refs.downloadPresetSelect?.value;
  if (!id) return null;
  return getPresets().find((preset) => preset.id === id) ?? null;
}

export function setPresetStatus(message: string) {
  if (refs.presetStatus) refs.presetStatus.textContent = message;
}

export function renderPresetOptions(selectedId = refs.downloadPresetSelect?.value ?? '') {
  const select = refs.downloadPresetSelect;
  if (!select) return;
  const presets = getPresets();
  select.replaceChildren();
  const placeholder = document.createElement('option');
  placeholder.value = '';
  placeholder.textContent = presets.length === 0 ? 'No Saved Presets' : 'Use Current Settings';
  select.appendChild(placeholder);
  presets.forEach((preset) => {
    const option = document.createElement('option');
    option.value = preset.id;
    option.textContent = preset.name;
    select.appendChild(option);
  });
  select.value = presets.some((preset) => preset.id === selectedId) ? selectedId : '';
  if (appliedPreset && !presets.some((preset) => preset.id === appliedPreset)) {
    appliedPreset = null;
  }
  select.disabled = presets.length === 0;
  if (refs.applyPresetBtn) refs.applyPresetBtn.disabled = !select.value;
  if (refs.deletePresetBtn) refs.deletePresetBtn.disabled = !select.value;
  syncPlaylistPreset(getSelectedPreset()?.playlist);
  refreshEffectiveOptionsSummary();
}

export function readAdvancedFormatSelections(targetUrl?: string): {
  videoFormat?: string;
  audioFormat?: string;
} {
  if (settingsStore.settings.downloadMode !== 'custom') return {};
  const url =
    targetUrl ?? (document.getElementById('url') as HTMLInputElement | null)?.value.trim();
  if (!url || formatState.formatSelectionsUrl !== url) return {};
  const videoSelect = document.getElementById('videoFormat') as HTMLSelectElement | null;
  const audioSelect = document.getElementById('audioFormat') as HTMLSelectElement | null;
  const videoFormat = videoSelect?.value.trim() || undefined;
  const audioFormat = audioSelect?.value.trim() || undefined;
  return { videoFormat, audioFormat };
}

export function applyFormatIdToSelect(selectId: string, formatId: string | null | undefined) {
  if (!formatId) return;
  const select = document.getElementById(selectId) as HTMLSelectElement | null;
  if (!select) return;
  if (![...select.options].some((option) => option.value === formatId)) {
    const option = document.createElement('option');
    option.value = formatId;
    option.textContent = `ID: ${formatId}`;
    select.appendChild(option);
  }
  select.value = formatId;
}

/** Rust's resolved request fields, mapped to the settings keys the controls read. */
const SETTINGS_KEY_FOR_REQUEST_FIELD: Record<string, string> = {
  profile: 'downloadMode',
  bestQuality: 'bestQuality',
  audioOnly: 'audioOnly',
  advancedOptions: 'advancedOptions',
  convertEnabled: 'convertEnabled',
  convertFormat: 'convertFormat',
  keepOriginal: 'keepOriginalAfterConvert',
  gpuAcceleration: 'gpuAcceleration',
  gpuType: 'gpuType',
  writeSubtitles: 'writeSubtitles',
  subtitleLangs: 'subtitleLangs',
  embedThumbnail: 'embedThumbnail',
  embedMetadata: 'embedMetadata',
  sponsorblockRemove: 'sponsorblockRemove',
  audioOutputFormat: 'audioFormat',
};

/**
 * Apply copies a preset into settings. Save copies settings into a preset.
 * In both cases the controls own subsequent edits until another selection.
 */
let appliedPreset: string | null = null;

export function clearAppliedPreset() {
  presetApplyGeneration++;
  appliedPreset = null;
}

export function selectSavedPreset(id: string) {
  // A newer edit may already be queued behind the preset write.
  presetApplyGeneration++;
  appliedPreset = id || null;
  renderPresetOptions(id);
}

/** What `submit_download` and `describe_submission` read from the screen. */
export function readSubmissionSource(text: string): SubmissionFields {
  const mainUrl = refs.urlInput?.value ?? '';
  const formats = currentRequestProfile() === 'custom' ? readAdvancedFormatSelections() : {};
  const presetId = refs.downloadPresetSelect?.value || undefined;
  const scope = capturePlaylistScope();
  return {
    kind: 'fields',
    text,
    mainUrl,
    presetId,
    presetApplied: presetId !== undefined && presetId === appliedPreset,
    formats: {
      listed: formatState.formatSelectionsUrl === mainUrl.trim(),
      video: formats.videoFormat,
      audio: formats.audioFormat,
    },
    playlist: !scope.visible
      ? undefined
      : scope.mode === 'range'
        ? { mode: scope.mode, start: Number(scope.startValue), end: Number(scope.endValue) }
        : { mode: scope.mode },
  };
}

/** The profile the next request will use, including an unapplied selection. */
export function currentRequestProfile(): RosiSettings['downloadMode'] {
  const selected = getSelectedPreset();
  return selected && appliedPreset !== selected.id
    ? selected.profile
    : settingsStore.settings.downloadMode;
}

let presetApplyGeneration = 0;

/**
 * Apply a preset. Rust resolves it over the saved settings, and the controls
 * show that result once it is saved. A failed save is dropped, so the settings
 * stay as they were. A newer apply that starts meanwhile wins: this call then
 * changes nothing further and returns false.
 */
export async function applyPresetToControls(preset: RosiDownloadPreset): Promise<boolean> {
  const generation = ++presetApplyGeneration;
  const isCurrent = () => generation === presetApplyGeneration;
  // Flush first so the resolution reads the controls' current settings from disk.
  if (!(await flushSettings()) || !isCurrent()) return false;
  let resolved: Awaited<ReturnType<typeof api.resolvePresetOptions>>;
  try {
    resolved = await api.resolvePresetOptions(preset.id);
  } catch {
    return false;
  }
  if (!isCurrent() || !resolved || resolved.ok !== true) return false;

  const data = resolved.data as unknown as Record<string, unknown>;
  const patch: Record<string, unknown> = {};
  for (const [field, key] of Object.entries(SETTINGS_KEY_FOR_REQUEST_FIELD)) {
    if (data[field] !== undefined && data[field] !== null) patch[key] = data[field];
  }
  const { saved } = await submitSettings({ type: 'patch', patch }, { once: true });
  if (!isCurrent() || !saved) return false;

  invalidateFormatRequest({ preserveDiscovery: true });
  updateUIFromSettings();
  const videoFormat = typeof data.videoFormat === 'string' ? data.videoFormat : undefined;
  const audioFormat = typeof data.audioFormat === 'string' ? data.audioFormat : undefined;
  applyFormatIdToSelect('videoFormat', videoFormat);
  applyFormatIdToSelect('audioFormat', audioFormat);
  if (videoFormat || audioFormat) {
    formatState.formatSelectionsUrl =
      (document.getElementById('url') as HTMLInputElement | null)?.value.trim() || null;
  }
  applyPlaylistSelectionToRadios(data.playlist as RosiPlaylistSelection | undefined);

  syncFormatSelectionConstraints();
  appliedPreset = preset.id;
  refreshEffectiveOptionsSummary();
  return true;
}

export function isPresetPopoverOpen() {
  return !!refs.presetPopover && !refs.presetPopover.hidden;
}

export function setPresetPopoverOpen(open: boolean, { restoreFocus = true } = {}) {
  if (!refs.presetPopover || !refs.presetMenuBtn) return;
  if (open === isPresetPopoverOpen()) return;
  refs.presetPopover.hidden = !open;
  refs.presetMenuBtn.setAttribute('aria-expanded', String(open));
  if (open) {
    const first = refs.presetPopover.querySelector<HTMLElement>(
      'select:not(:disabled), input, button:not(:disabled)'
    );
    first?.focus();
  } else if (restoreFocus) {
    refs.presetMenuBtn.focus();
  }
}
