// Startup bindings for the preset menu.
import {
  applyPresetToControls,
  clearAppliedPreset,
  selectSavedPreset,
  getSelectedPreset,
  isPresetPopoverOpen,
  readAdvancedFormatSelections,
  renderPresetOptions,
  setPresetPopoverOpen,
  setPresetStatus,
} from '../presets';
import { showModal } from '../overlays';
import { syncFormatSelectionConstraints } from '../formats';
import { resolvePlaylistSelection, syncPlaylistPreset } from '../playlist';
import { byId, refs } from '../refs';
import { editSettings, submitSettings } from '../settings-store';

/** Longer than the confirm dialog's 200 ms close, which restores focus to its opener. */
const DIALOG_RESTORE_FOCUS_MS = 250;

/**
 * Keeps focus inside the open preset popover after a delete. Falls back to the
 * preset select, or the name field when no preset is left to select.
 */
function focusPresetPopoverFallback(
  select: HTMLSelectElement | null,
  nameInput: HTMLInputElement | null
) {
  const popover = refs.presetPopover;
  if (!popover || !isPresetPopoverOpen()) return;
  const active = document.activeElement;
  if (active instanceof Node && popover.contains(active)) return;
  const target = select && !select.disabled ? select : nameInput;
  target?.focus();
}

/** Preset menu: apply, save, delete, and the popover. */
export function initPresets() {
  // ── Saved presets ───────────────────────────────────────────────────────────
  const downloadPresetSelect = (refs.downloadPresetSelect =
    byId<HTMLSelectElement>('downloadPresetSelect'));
  const applyPresetBtn = (refs.applyPresetBtn = byId<HTMLButtonElement>('applyPresetBtn'));
  const presetNameInput = byId<HTMLInputElement>('presetNameInput');
  const savePresetBtn = byId<HTMLButtonElement>('savePresetBtn');
  const deletePresetBtn = (refs.deletePresetBtn = byId<HTMLButtonElement>('deletePresetBtn'));
  refs.presetStatus = byId<HTMLElement>('presetStatus');
  let selectionVersion = 0;

  if (downloadPresetSelect) {
    downloadPresetSelect.addEventListener('change', () => {
      selectionVersion++;
      clearAppliedPreset();
      if (applyPresetBtn) applyPresetBtn.disabled = !downloadPresetSelect.value;
      if (deletePresetBtn) deletePresetBtn.disabled = !downloadPresetSelect.value;
      const preset = getSelectedPreset();
      syncPlaylistPreset(preset?.playlist);
      if (preset && preset.profile !== 'custom') {
        for (const id of ['videoFormat', 'audioFormat']) {
          const picker = byId<HTMLSelectElement>(id);
          if (picker) picker.value = '';
        }
        syncFormatSelectionConstraints();
      }
      setPresetStatus(preset ? `${preset.name} selected for the next download.` : '');
    });
  }
  if (applyPresetBtn) {
    applyPresetBtn.addEventListener('click', async () => {
      const preset = getSelectedPreset();
      if (!preset) return;
      selectionVersion++;
      const applied = await applyPresetToControls(preset);
      setPresetStatus(applied ? `Applied ${preset.name}.` : `Could not apply ${preset.name}.`);
    });
  }
  if (savePresetBtn) {
    savePresetBtn.addEventListener('click', async () => {
      const name = presetNameInput?.value.trim() ?? '';
      if (!name) {
        setPresetStatus('Enter a name before saving a preset.');
        presetNameInput?.focus();
        return;
      }
      const playlist = resolvePlaylistSelection();
      if (!playlist) {
        setPresetStatus('Fix the playlist range before saving this preset.');
        return;
      }
      const { videoFormat, audioFormat } = readAdvancedFormatSelections();
      // The button stays disabled until the save settles, so a second click cannot submit twice.
      savePresetBtn.disabled = true;
      const selected = downloadPresetSelect?.value;
      const version = selectionVersion;
      const result = await submitSettings({
        type: 'savePreset',
        name,
        videoFormat,
        audioFormatId: audioFormat,
        playlist,
      });
      savePresetBtn.disabled = false;
      // Rust names why it refused a preset, such as a full list.
      const refusal = result.rejected.map((item) => item.message).join(' ');
      const saved = result.saved && !refusal;
      // A refused save leaves Apply in effect. Clearing it would make the old
      // preset override later choices, including Keep Original, on submission.
      if (version !== selectionVersion || selected !== downloadPresetSelect?.value) return;
      if (saved) {
        selectSavedPreset(result.presetId ?? '');
        if (presetNameInput?.value.trim() === name) presetNameInput.value = '';
        setPresetStatus(`Saved ${name}.`);
      } else {
        setPresetStatus(refusal || 'Could not save the preset.');
      }
    });
  }
  if (deletePresetBtn) {
    deletePresetBtn.addEventListener('click', () => {
      const preset = getSelectedPreset();
      if (!preset) return;
      showModal({
        title: 'Delete Preset?',
        message: `Delete the preset "${preset.name}"? This cannot be undone.`,
        buttons: [
          { label: 'Cancel' },
          {
            label: 'Delete',
            danger: true,
            action: async () => {
              deletePresetBtn.disabled = true;
              const saved = await editSettings({ type: 'deletePreset', id: preset.id });
              renderPresetOptions(saved ? '' : preset.id);
              setPresetStatus(saved ? `Deleted ${preset.name}.` : 'Could not delete the preset.');
              if (saved) {
                // The confirm dialog restores focus to the Delete button after it closes,
                // and that button is disabled now. Move focus to a live control, both now
                // and once the dialog has closed.
                focusPresetPopoverFallback(downloadPresetSelect, presetNameInput);
                window.setTimeout(
                  () => focusPresetPopoverFallback(downloadPresetSelect, presetNameInput),
                  DIALOG_RESTORE_FOCUS_MS
                );
              }
            },
          },
        ],
      });
    });
  }
  renderPresetOptions();

  const presetMenuBtn = (refs.presetMenuBtn = byId<HTMLButtonElement>('presetMenuBtn'));
  const presetPopover = (refs.presetPopover = byId<HTMLElement>('presetPopover'));

  if (presetMenuBtn && presetPopover) {
    presetMenuBtn.addEventListener('click', () => {
      setPresetPopoverOpen(!isPresetPopoverOpen());
    });
    presetPopover.addEventListener('keydown', (event) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      setPresetPopoverOpen(false);
    });
    // Close when focus or a click lands anywhere outside the trigger and popover.
    // The delete confirm dialog is opened from the popover, so its controls do not close it.
    const closesPopover = (target: Node) =>
      !presetPopover.contains(target) &&
      !presetMenuBtn.contains(target) &&
      !document.getElementById('app-modal')?.contains(target);
    document.addEventListener('pointerdown', (event) => {
      const target = event.target;
      if (!isPresetPopoverOpen() || !(target instanceof Node)) return;
      if (!closesPopover(target)) return;
      setPresetPopoverOpen(false, { restoreFocus: false });
    });
    document.addEventListener('focusin', (event) => {
      const target = event.target;
      if (!isPresetPopoverOpen() || !(target instanceof Node)) return;
      if (!closesPopover(target)) return;
      setPresetPopoverOpen(false, { restoreFocus: false });
    });
  }
}
