// Playlist scope controls and selection.
import { MAX_PLAYLIST_INDEX } from './constants';
import { RosiPlaylistSelection } from './core';
import { refs } from './refs';
import { showToast } from './ui-helpers';

let userSelectedScope = false;

export function markPlaylistEdited() {
  userSelectedScope = true;
}

export function getPlaylistMode(): 'current' | 'all' | 'range' {
  const selected = document.querySelector<HTMLInputElement>('input[name="playlist-scope"]:checked');
  const value = selected?.value;
  return value === 'all' || value === 'range' ? value : 'current';
}

// Marks both range inputs invalid for assistive tech. aria-describedby on the
// inputs points at the inline error, which carries the message.
function setRangeInvalid(invalid: boolean) {
  for (const input of [refs.playlistRangeStart, refs.playlistRangeEnd]) {
    if (!input) continue;
    if (invalid) input.setAttribute('aria-invalid', 'true');
    else input.removeAttribute('aria-invalid');
  }
}

export function syncPlaylistRangeVisibility() {
  refs.playlistRangeFields?.classList.toggle('hidden', getPlaylistMode() !== 'range');
}

export function resetPlaylistScope() {
  userSelectedScope = false;
  refs.playlistScope?.classList.add('hidden');
  for (const input of [refs.playlistRangeStart, refs.playlistRangeEnd]) {
    if (input) input.value = input.defaultValue;
  }
  if (refs.playlistScopeError) refs.playlistScopeError.textContent = '';
  setRangeInvalid(false);
  const currentRadio = document.querySelector<HTMLInputElement>(
    'input[name="playlist-scope"][value="current"]'
  );
  if (currentRadio) currentRadio.checked = true;
  syncPlaylistRangeVisibility();
}

export function showPlaylistScope(itemCount: number | null, preset?: RosiPlaylistSelection | null) {
  if (isPlaylistScopeVisible()) return;
  refs.playlistScope?.classList.remove('hidden');
  if (refs.playlistRangeEnd && itemCount && itemCount > 0) {
    refs.playlistRangeEnd.value = String(Math.min(itemCount, MAX_PLAYLIST_INDEX));
  }
  syncPlaylistPreset(preset);
}

/** A newly visible radio reflects the selected preset until the user overrides it. */
export function syncPlaylistPreset(preset?: RosiPlaylistSelection | null) {
  if (isPlaylistScopeVisible() && !userSelectedScope) applyPlaylistSelectionToRadios(preset);
}

/** The playlist controls at one instant, captured before an async request. */
export interface PlaylistScopeSnapshot {
  visible: boolean;
  mode: 'current' | 'all' | 'range';
  startValue: string;
  endValue: string;
}

export type PlaylistValidation =
  { ok: true; selection: RosiPlaylistSelection } | { ok: false; message: string };

/** Reads the scope without validating it or touching its inline feedback. */
export function capturePlaylistScope(): PlaylistScopeSnapshot {
  return {
    visible: isPlaylistScopeVisible(),
    mode: getPlaylistMode(),
    startValue: refs.playlistRangeStart?.value ?? '',
    endValue: refs.playlistRangeEnd?.value ?? '',
  };
}

/** True while the controls still show the captured scope values. */
export function playlistScopeMatches(snapshot: PlaylistScopeSnapshot): boolean {
  const current = capturePlaylistScope();
  return (
    current.visible === snapshot.visible &&
    current.mode === snapshot.mode &&
    current.startValue === snapshot.startValue &&
    current.endValue === snapshot.endValue
  );
}

/** Validates a captured scope, so a request keeps the controls it started with. */
export function validatePlaylistSnapshot(snapshot: PlaylistScopeSnapshot): PlaylistValidation {
  if (!snapshot.visible) return { ok: true, selection: { mode: 'current' } };
  if (snapshot.mode !== 'range') return { ok: true, selection: { mode: snapshot.mode } };
  const start = Number(snapshot.startValue);
  const end = Number(snapshot.endValue);
  if (
    !Number.isInteger(start) ||
    !Number.isInteger(end) ||
    start < 1 ||
    end < start ||
    end > MAX_PLAYLIST_INDEX
  ) {
    return {
      ok: false,
      message: `Enter a playlist range using whole numbers from 1 to ${MAX_PLAYLIST_INDEX}, with the first value no larger than the second.`,
    };
  }
  return { ok: true, selection: { mode: 'range', start, end } };
}

/** Applies a validation result to the controls and inline error. */
export function applyPlaylistValidation(result: PlaylistValidation) {
  if (result.ok) {
    if (refs.playlistScopeError) refs.playlistScopeError.textContent = '';
    setRangeInvalid(false);
    return;
  }
  if (refs.playlistScopeError) refs.playlistScopeError.textContent = result.message;
  setRangeInvalid(true);
}

/** Marks the range a refusal is about, if the controls still hold what was sent. */
export function markRefusedRange(sent: PlaylistScopeSnapshot, message: string) {
  if (playlistScopeMatches(sent)) applyPlaylistValidation({ ok: false, message });
}

/**
 * Validates the playlist scope. Updates the inline error text but never shows a
 * toast, so passive refreshes (the options summary) can call it freely.
 */
export function validatePlaylistSelection(): PlaylistValidation {
  const snapshot = capturePlaylistScope();
  const result = validatePlaylistSnapshot(snapshot);
  // A hidden scope leaves any stale inline error alone, as before.
  if (snapshot.visible) applyPlaylistValidation(result);
  else setRangeInvalid(false);
  return result;
}

/** Same result as resolvePlaylistSelection, with no toast. For passive refreshes. */
export function readPlaylistSelectionSilently(): RosiPlaylistSelection | null {
  const result = validatePlaylistSelection();
  return result.ok ? result.selection : null;
}

/**
 * Returns a validated typed selection, or null when the range is invalid. An
 * invalid range also shows a warning toast; only user actions (Download, Add to
 * queue, preset save) should call this.
 */
export function resolvePlaylistSelection(): RosiPlaylistSelection | null {
  const result = validatePlaylistSelection();
  if (!result.ok) {
    showToast(result.message, { type: 'warning' });
    return null;
  }
  return result.selection;
}

export function applyPlaylistSelectionToRadios(playlist: RosiPlaylistSelection | null | undefined) {
  userSelectedScope = false;
  const mode = playlist?.mode === 'all' || playlist?.mode === 'range' ? playlist.mode : 'current';
  const radio = document.querySelector<HTMLInputElement>(
    `input[name="playlist-scope"][value="${mode}"]`
  );
  if (radio) radio.checked = true;
  if (mode === 'range') {
    if (refs.playlistRangeStart && typeof playlist?.start === 'number') {
      refs.playlistRangeStart.value = String(playlist.start);
    }
    if (refs.playlistRangeEnd && typeof playlist?.end === 'number') {
      refs.playlistRangeEnd.value = String(playlist.end);
    }
  }
  // All/Range presets only work when the scope UI is visible; otherwise
  // resolvePlaylistSelection() invents "current" and stomps the preset.
  if (mode === 'all' || mode === 'range') {
    refs.playlistScope?.classList.remove('hidden');
  }
  syncPlaylistRangeVisibility();
  if (refs.playlistScopeError) refs.playlistScopeError.textContent = '';
  setRangeInvalid(false);
}

export function isPlaylistScopeVisible() {
  return !!(refs.playlistScope && !refs.playlistScope.classList.contains('hidden'));
}
