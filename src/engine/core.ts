// Shared renderer types and small helpers used across the engine.
import type {
  AppInfo,
  DownloadPreset,
  JobProgressEvent,
  PlaylistSelection,
  Settings,
} from '../generated/ipc-types';
import { icon, renderStatus } from '../modules/icons';
import { api } from '../api';

export { batchHintUrls, getModifierKeyName, isMac, isValidUrl } from '../modules/ui';

export function logError(context: string, error?: unknown) {
  const msg = error instanceof Error ? error.message : String(error || '');
  const text = msg ? `${context}: ${msg}` : context;
  api.logError(text);
}

// What Rust says about this build, read once at startup. Null before that and when
// the read failed, so no Store, Flatpak or platform rule applies by mistake.
export const appInfo: { current: AppInfo | null } = { current: null };

export async function loadAppInfo() {
  try {
    appInfo.current = await api.getAppInfo();
  } catch (e) {
    logError('Could not read the app info', e);
  }
}

export const isStoreBuild = () => appInfo.current?.channel === 'msstore';
export const isFlatpakBuild = () => appInfo.current?.flatpak === true;

// IPC shapes come from the Rust types (src/generated/ipc-types.ts).
export type RosiPlaylistSelection = PlaylistSelection;
export type RosiDownloadPreset = DownloadPreset;
export type RosiSettings = Settings;
export type RosiJobProgressEvent = JobProgressEvent;

/** Write a status line, showing a leading Rust status emoji as an icon. */
export function renderStatusText(target: HTMLElement, text: string) {
  renderStatus(target, text);
}

/** Replace a button's content with a Lucide icon and a text label. */
export function setButtonIconLabel(
  button: HTMLElement,
  iconName: string,
  label: string,
  size = 18
) {
  const svg = icon(iconName, size);
  const text = document.createElement('span');
  text.textContent = label;
  button.replaceChildren(...(svg ? [svg] : []), text);
}

/**
 * Show the save folder with its last segment pinned, so a long path loses its
 * middle to the ellipsis and the folder name stays readable.
 */
export function renderFolderSummary(target: HTMLElement, folderSetting: string | undefined) {
  const folder = folderSetting?.trim() ?? '';
  // With no folder set, downloads save to the Downloads folder without a prompt.
  target.title = folder || 'No folder set. Downloads save to your Downloads folder.';
  if (!folder) {
    target.textContent = 'Downloads folder (default)';
    return;
  }
  const [, parents, name] = /^(.*[\\/])([^\\/]+)[\\/]?$/.exec(folder) ?? [];
  const head = document.createElement('span');
  head.className = 'download-destination-head';
  head.textContent = parents ?? folder;
  const parts: HTMLElement[] = [head];
  if (name) {
    const tail = document.createElement('span');
    tail.className = 'download-destination-tail';
    tail.textContent = name;
    parts.push(tail);
  }
  target.replaceChildren(...parts);
}

export const SUBTITLE_LANGS_RE = /^[A-Za-z0-9.*-]+(,[A-Za-z0-9.*-]+)*$/;

export function isValidSubtitleLangs(raw: string) {
  return raw.length > 0 && raw.length <= 256 && SUBTITLE_LANGS_RE.test(raw);
}
