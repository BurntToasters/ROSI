// Settings: a view of the Rust settings authority. An edit shows at once, goes to Rust
// one at a time in order, and the reply becomes the confirmed settings.
// Failure modes: e2e/v5-fixes/ui-polish/settings-view.failure-modes.md
import { RosiDownloadPreset, RosiSettings, logError } from './core';
import { refreshEffectiveOptionsSummary, UI_MESSAGES } from './messages';
import { showModal } from './overlays';
import { duringSettingsHandoff, settingsHandoffActive } from './lifecycle';
import { downloadState } from './progress';
import { queueController } from './queue-controller';
import { isUpdateDownloadActive, showRestartFailure } from './updater-ui';
import { api } from '../api';
import type {
  RejectedSetting,
  SaveSettingsOutcome,
  SettingsChange,
  SettingsSnapshot,
  SettingsSection,
  SettingsTicket,
} from '../generated/ipc-types';

const SAVED_FEEDBACK_MS = 4_000;
let savedFeedbackTimer: ReturnType<typeof setTimeout> | null = null;

function setSettingsSaveFeedback(state: 'idle' | 'saving' | 'saved' | 'error', message: string) {
  const feedback = document.getElementById('settingsSaveFeedback');
  if (!(feedback instanceof HTMLElement)) return;
  if (savedFeedbackTimer) {
    clearTimeout(savedFeedbackTimer);
    savedFeedbackTimer = null;
  }
  // "Settings saved." belongs to the edit that caused it, so it clears itself.
  if (state === 'saved') {
    savedFeedbackTimer = setTimeout(() => {
      savedFeedbackTimer = null;
      setSettingsSaveFeedback('idle', '');
    }, SAVED_FEEDBACK_MS);
  }
  feedback.dataset.state = state;
  const messageElement = feedback.querySelector<HTMLElement>('.settings-save-message');
  if (messageElement) messageElement.textContent = message;
  const retry = document.getElementById('retrySettingsSave') as HTMLButtonElement | null;
  if (retry) retry.hidden = state !== 'error';
}

function showSettingsSaveError(message: string, retryable = true) {
  setSettingsSaveFeedback('error', message);
  const retry = document.getElementById('retrySettingsSave') as HTMLButtonElement | null;
  if (retry) retry.hidden = !retryable;
}

// Settings that decide which private browser context a preview, format lookup,
// download, or queue run may use.
const PRIVACY_SETTING_KEYS = ['hookBrowser', 'browserChoice', 'upstreamProxy'] as const;
const PRIVACY_CHANGED_MESSAGE =
  'Your saved cookie or proxy settings changed. Review them before retrying.';
// Text inputs that a redraw must not overwrite while the user is typing in them.
const TYPED_FIELDS: Record<string, keyof RosiSettings> = {
  ffmpegPathInput: 'ffmpegPath',
  upstreamProxyInput: 'upstreamProxy',
  subtitleLangsInput: 'subtitleLangs',
};
// Room for a retried edit's new seq below the seq of the edit queued after it.
const SEQ_STEP = 1_000;

export interface SaveResult {
  saved: boolean;
  rejected: RejectedSetting[];
  presetId?: string | null;
}

const NOT_SAVED: SaveResult = { saved: false, rejected: [] };

interface Edit {
  seq: number;
  change: SettingsChange;
  // Media-triggered recovery must never repair damaged settings with defaults.
  forMedia: boolean;
  // Dropped instead of kept when it fails, because the caller undoes it.
  once: boolean;
  retried?: boolean;
  waiters: Array<(result: SaveResult) => void>;
}

let confirmed: SettingsSnapshot | null = null;
// 0 until Rust has opened a client for this page.
let clientId = 0;
let allocatedSeq = 0;
let sentSeq = 0;
// Oldest first. The first is in flight while `sending` is true.
const pending: Edit[] = [];
// Failed, or held back by a newer file: still shown, and sent again with the next edit.
let kept: SettingsChange[] = [];
// Resets have no optimistic display. Only the Retry button may repeat one,
// and a newer edit abandons it entirely.
let failedReset: Extract<SettingsChange, { type: 'resetSection' }> | null = null;
// A settings-changed event can announce a refusal before the save reply removes
// the refused value from the controls. Tickets must still name the older epoch.
let pendingPrivacyEpoch: number | null = null;
let sending = false;
let lastSaveFailed = false;
let rejectedEdits = 0;
let privacyNotice = false;
// Set while an import the user confirmed is on its way: what it brings is no surprise.
let importExpected = false;

// The view: confirmed settings with the unconfirmed edits on top. Only this module writes it.
export const settingsStore: {
  settings: Readonly<RosiSettings>;
  refreshSettingsControls:
    ((previous: Readonly<RosiSettings>, privacyChanged: boolean) => void) | null;
  // Code and backend message of the latest save, for lifecycle callers.
  lastSettingsSaveErrorCode: string | null;
  lastSettingsSaveErrorMessage: string | null;
} = {
  settings: undefined as unknown as RosiSettings,
  refreshSettingsControls: null,
  lastSettingsSaveErrorCode: null,
  lastSettingsSaveErrorMessage: null,
};

/** What a change shows before Rust answers it. Rust works out every derived value. */
function overlay(settings: RosiSettings, change: SettingsChange): RosiSettings {
  switch (change.type) {
    case 'patch':
      return { ...settings, ...change.patch };
    case 'setProfile':
      return { ...settings, downloadMode: change.mode };
    case 'completeSetup':
      return {
        ...settings,
        ...change.patch,
        ...(change.mode ? { downloadMode: change.mode } : {}),
        firstLaunch: false,
      };
    case 'skipSetup':
      return { ...settings, firstLaunch: false };
    default:
      return settings;
  }
}

function render() {
  if (!confirmed) return;
  settingsStore.settings = [...kept, ...pending.map((edit) => edit.change)].reduce(overlay, {
    ...confirmed.settings,
  });
}

function namesPrivacy(change: SettingsChange, keys: readonly string[] = PRIVACY_SETTING_KEYS) {
  if (change.type === 'resetSection') {
    return change.section === 'browser' || change.section === 'application';
  }
  if (change.type !== 'patch' && change.type !== 'completeSetup') return false;
  return keys.some((key) => key in change.patch);
}

function adopt(snapshot: SettingsSnapshot) {
  // Events and replies can arrive in either order; the revision tells them apart.
  if (!confirmed || snapshot.revision > confirmed.revision) confirmed = snapshot;
}

/**
 * Changes the state, then redraws only if something on screen moved. `own` is set while
 * the change answers this page's edit, so a field being typed in is left alone. `redraw`
 * is for a refusal: a control can still show the refused value when the view does not.
 */
function commit(mutate: () => void, own: boolean, redraw = false) {
  const before = confirmed;
  const shown = settingsStore.settings;
  mutate();
  render();
  const after = confirmed;
  if (!before || !after) return;
  const privacyChanged =
    after.privacyEpoch > before.privacyEpoch &&
    PRIVACY_SETTING_KEYS.some(
      (key) => after.settings[key] !== before.settings[key] && shown[key] !== after.settings[key]
    );
  const unmoved = JSON.stringify(shown) === JSON.stringify(settingsStore.settings);
  if (!redraw && !privacyChanged && unmoved) return;
  const active = document.activeElement;
  const input = own && active instanceof HTMLInputElement ? active : null;
  const field = input ? TYPED_FIELDS[input.id] : undefined;
  const typed = input && field && input.value !== String(shown[field] ?? '') ? input.value : null;
  settingsStore.refreshSettingsControls?.(shown, privacyChanged);
  if (input && typed !== null) input.value = typed;
  if (privacyChanged && !importExpected) {
    failedReset = null;
    privacyNotice = true;
    showSettingsSaveError(PRIVACY_CHANGED_MESSAGE, false);
  }
}

/** Starts a new client. Startup calls this, and so does the next edit after a failure. */
export async function openSettings() {
  const snapshot = await api.openSettings();
  clientId = snapshot.clientId;
  commit(() => adopt(snapshot), false);
}

/** Startup could not open the settings: show these until an edit opens them. */
export function useFallbackSettings(settings: RosiSettings) {
  confirmed = { settings, available: false, revision: -1, privacyEpoch: 0, clientId: 0 };
  render();
}

export function settingsAvailable(): boolean {
  return confirmed?.available === true;
}

/** Set before the user's import runs, and cleared once its settings have arrived. */
export function expectImportedSettings(expected: boolean) {
  importExpected = expected;
  if (expected) failedReset = null;
}

/** A `settings-changed` event: an own edit, or another writer. */
export function receiveSettingsSnapshot(snapshot: SettingsSnapshot) {
  if (confirmed) commit(() => adopt(snapshot), sending);
}

// One patch for two neighbouring ones, or null when Rust must apply both in order. Rust
// turns "keep original" back on when Convert goes off, unless the same patch sets it. So
// a change to Convert stays its own edit after a "keep original" choice, which would
// cancel that reset, and after another change to Convert, as "off" then "on" would merge
// into no change and skip it.
function mergedPatch(older: SettingsChange, newer: SettingsChange): SettingsChange | null {
  if (older.type !== 'patch' || newer.type !== 'patch') return null;
  const olderHoldsConvert =
    'convertEnabled' in older.patch || 'keepOriginalAfterConvert' in older.patch;
  if ('convertEnabled' in newer.patch && olderHoldsConvert) return null;
  return { type: 'patch', patch: { ...older.patch, ...newer.patch } };
}

function append(change: SettingsChange, once: boolean, forMedia: boolean): Edit {
  if (namesPrivacy(change)) pendingPrivacyEpoch ??= confirmed?.privacyEpoch ?? 0;
  const tail = sending && pending.length === 1 ? undefined : pending[pending.length - 1];
  const merged = tail && !tail.once && !once ? mergedPatch(tail.change, change) : null;
  if (tail && merged) {
    tail.change = merged;
    tail.forMedia ||= forMedia;
    return tail;
  }
  allocatedSeq += SEQ_STEP;
  const edit: Edit = { seq: allocatedSeq, change, once, forMedia, waiters: [] };
  pending.push(edit);
  return edit;
}

function enqueue(
  change: SettingsChange,
  once = false,
  waiter?: (result: SaveResult) => void,
  forMedia = false
) {
  if (settingsHandoffActive()) {
    waiter?.(NOT_SAVED);
    return;
  }
  // Failed edits go first again, ahead of the one that brings them back.
  if (pending.length === 0) kept.splice(0).forEach((older) => append(older, false, forMedia));
  const edit = append(change, once, forMedia);
  if (waiter) edit.waiters.push(waiter);
  render();
  setSettingsSaveFeedback('saving', UI_MESSAGES.settings.saving);
  void pump();
}

/** Sends a change and reports what Rust did with it. */
export function submitSettings(
  change: SettingsChange,
  options: { once?: boolean } = {}
): Promise<SaveResult> {
  failedReset = null;
  return new Promise((resolve) => enqueue(change, options.once, resolve));
}

/** A section reset waits for a deliberate retry, never a flush or URL. */
export function failedSettingsSection() {
  return failedReset?.section;
}

export function editSettings(change: SettingsChange): Promise<boolean> {
  return submitSettings(change).then((result) => result.saved);
}

export function patchSettings(patch: Partial<RosiSettings>): Promise<boolean> {
  return editSettings({ type: 'patch', patch });
}

function settle(edit: Edit, result: SaveResult) {
  edit.waiters.splice(0).forEach((resolve) => resolve(result));
}

async function pump() {
  const edit = pending[0];
  if (sending || !edit) return;
  sending = true;
  // The code and message describe this save only, never an earlier one.
  settingsStore.lastSettingsSaveErrorCode = null;
  settingsStore.lastSettingsSaveErrorMessage = null;
  privacyNotice = false;
  let reply: Awaited<ReturnType<typeof api.updateSettings>> | null = null;
  try {
    if (!clientId) await openSettings();
    sentSeq = edit.seq;
    reply = await api.updateSettings(clientId, edit.seq, edit.change, edit.forMedia);
  } catch (error) {
    logError('Settings save failed', error);
  }
  sending = false;
  if (!reply?.ok) fail(edit, reply ? reply.error : null);
  else if (reply.data.status === 'newerVersion') holdForNewerFile(edit, reply.data);
  else accept(edit, reply.data);
  if (!pending.some((next) => namesPrivacy(next.change))) pendingPrivacyEpoch = null;
  refreshEffectiveOptionsSummary(true);
  void pump();
}

// Match section_reset in settings/sections.rs. A confirmed reset also owns
// unchanged fields, which cannot be inferred from a before/after comparison.
const RESET_FIELDS = {
  download: [
    'convertEnabled',
    'convertFormat',
    'keepOriginalAfterConvert',
    'gpuAcceleration',
    'gpuType',
    'ffmpegPath',
  ],
  enhancements: [
    'embedMetadata',
    'embedThumbnail',
    'sponsorblockRemove',
    'writeSubtitles',
    'subtitleLangs',
  ],
  browser: ['hookBrowser', 'browserChoice'],
  interface: [
    'showConsoleOutput',
    'animateBackground',
    'theme',
    'notifications',
    'showTaskbarProgress',
  ],
  application: ['checkUpdatesOnStartup', 'updateChannel', 'upstreamProxy'],
} satisfies Record<SettingsSection, (keyof RosiSettings)[]>;

// A later save wins over the same keys in an older kept patch.
function dropSuperseded(saved: readonly string[]) {
  kept = kept.flatMap((older): SettingsChange[] => {
    if (older.type !== 'patch') return [older];
    const rest = Object.entries(older.patch).filter(([key]) => !saved.includes(key));
    return rest.length ? [{ type: 'patch', patch: Object.fromEntries(rest) }] : [];
  });
}

function accept(edit: Edit, outcome: SaveSettingsOutcome) {
  const { rejected } = outcome;
  if (rejected.length) rejectedEdits++;
  const refusedPrivacy = PRIVACY_SETTING_KEYS.filter((key) =>
    rejected.some((item) => item.key === key)
  );
  // A refused preset is reported beside the preset controls, not as a setting.
  const presetRefused = edit.change.type === 'savePreset' && rejected.length > 0;
  // It also wrote nothing, so Rust still holds an earlier failed save against us.
  if (!presetRefused) lastSaveFailed = false;
  commit(
    () => {
      pending.shift();
      if (edit.change.type === 'patch') dropSuperseded(Object.keys(edit.change.patch));
      if (edit.change.type === 'resetSection') dropSuperseded(RESET_FIELDS[edit.change.section]);
      adopt(outcome.snapshot);
    },
    true,
    rejected.length > 0
  );
  // Callers behind a refused cookie or proxy value asked while it was on screen.
  if (refusedPrivacy.length) {
    pending
      .filter((next) => !namesPrivacy(next.change, refusedPrivacy))
      .forEach((next) => settle(next, NOT_SAVED));
  }
  if (rejected.length > 0 && !presetRefused) {
    const reasons = rejected.map((item) => item.message).join(' ');
    showSettingsSaveError(
      `This setting was not changed. ${reasons} Other settings were saved.`,
      false
    );
  } else if (!privacyNotice) {
    if (pending.length) setSettingsSaveFeedback('saving', UI_MESSAGES.settings.saving);
    else if (failedReset) showSettingsSaveError(UI_MESSAGES.settings.resetFailed);
    else if (kept.length) showSettingsSaveError(UI_MESSAGES.settings.saveFailed);
    else if (presetRefused) setSettingsSaveFeedback('idle', '');
    else setSettingsSaveFeedback('saved', UI_MESSAGES.settings.saved);
  }
  settle(edit, {
    saved: kept.length === 0 && refusedPrivacy.length === 0,
    rejected,
    presetId: outcome.presetId,
  });
}

function fail(edit: Edit, error: { code: string; message: string } | null) {
  const message = error
    ? error.message || 'Could not save settings.'
    : 'Could not save settings due to an unexpected error.';
  settingsStore.lastSettingsSaveErrorCode = error?.code ?? null;
  settingsStore.lastSettingsSaveErrorMessage = message;
  lastSaveFailed = true;
  // Another client opened since, so open a new one before the next send.
  if (error?.code === 'NOT_AVAILABLE') clientId = 0;
  // Patches and profiles are tried again. A change Rust calls invalid
  // never can be, and the other actions report to the caller that asked for them.
  const keep =
    !edit.once &&
    error?.code !== 'VALIDATION_ERROR' &&
    ['patch', 'setProfile'].includes(edit.change.type);
  let retrying = false;
  commit(() => {
    pending.shift();
    if (!pending.length && edit.change.type === 'resetSection') failedReset = edit.change;
    if (!keep) return;
    const next = pending[0];
    if (!next || edit.retried) {
      kept.push(edit.change);
      return;
    }
    // An edit made meanwhile is the next edit, so the failed one goes again with it.
    retrying = true;
    const merged = next.once ? null : mergedPatch(edit.change, next.change);
    if (merged) {
      next.change = merged;
      next.forMedia ||= edit.forMedia;
      next.retried = true;
      next.waiters.push(...edit.waiters.splice(0));
    } else {
      edit.seq += 1;
      edit.retried = true;
      pending.unshift(edit);
    }
  }, true);
  if (!retrying) settle(edit, NOT_SAVED);
  if (!pending.length) {
    const reason = failedReset ? UI_MESSAGES.settings.resetFailed : UI_MESSAGES.settings.saveFailed;
    showSettingsSaveError(`${reason} ${message}`);
  }
}

// A newer ROSI owns settings.json. The values stay on screen for this session.
function holdForNewerFile(edit: Edit, outcome: SaveSettingsOutcome) {
  settingsStore.lastSettingsSaveErrorCode = 'NEWER_VERSION';
  settingsStore.lastSettingsSaveErrorMessage = UI_MESSAGES.settings.newerVersion;
  lastSaveFailed = true;
  commit(() => {
    pending.shift();
    const { change } = edit;
    if (change.type === 'completeSetup' || change.type === 'skipSetup') {
      kept.push({ type: 'patch', patch: overlay({} as RosiSettings, change) });
    } else if (!edit.once && (change.type === 'patch' || change.type === 'setProfile')) {
      kept.push(change);
    }
    adopt(outcome.snapshot);
  }, true);
  settle(edit, NOT_SAVED);
  if (!pending.length) showSettingsSaveError(UI_MESSAGES.settings.newerVersion, false);
}

export function settingsSaveState(): 'saving' | 'unsaved' | 'saved' {
  if (pending.length) return 'saving';
  return kept.length || failedReset ? 'unsaved' : 'saved';
}

/** Sends everything edited so far and waits for it. */
export async function flushSettings(): Promise<boolean> {
  if (!pending.length && (kept.length || lastSaveFailed || !clientId)) {
    enqueue({ type: 'patch', patch: {} });
  }
  // Edits made while this waits are part of the flush too.
  while (pending.length) {
    const tail = pending[pending.length - 1]!;
    const result = await new Promise<SaveResult>((resolve) => tail.waiters.push(resolve));
    if (!result.saved) return false;
  }
  return kept.length === 0;
}

/**
 * The ticket for a command that must see every edit made so far, waiting ones included.
 * After a failed save, or with no client open, it queues an edit that fixes that.
 */
export function settingsTicket(): SettingsTicket {
  const unready = kept.length > 0 || lastSaveFailed || !clientId;
  if (!pending.length && unready && !newerVersionOwnsSettings()) {
    enqueue({ type: 'patch', patch: {} }, false, undefined, true);
  }
  return {
    clientId,
    seq: pending[pending.length - 1]?.seq ?? sentSeq,
    privacyEpoch: pendingPrivacyEpoch ?? confirmed?.privacyEpoch ?? 0,
  };
}

/**
 * A running queue can still claim another item between downloads.
 */
export function confirmInterruptActiveWork(action: string): Promise<boolean> {
  const queueActive = queueController.running;
  const downloadActive = !!downloadState.isDownloading || queueActive;
  const updateActive = isUpdateDownloadActive();
  if (!downloadActive && !updateActive) return Promise.resolve(true);
  const stopped = [
    queueActive ? 'the queue' : downloadActive ? 'the active download' : null,
    updateActive ? 'the active update download' : null,
  ]
    .filter(Boolean)
    .join(' and ');
  return new Promise((resolve) => {
    showModal({
      title: 'Download in Progress',
      message: `${action} stops ${stopped}.${
        queueActive
          ? ' An interrupted item returns to the queue unless it already saved files. A partially saved playlist stays cancelled to avoid duplicates.'
          : ''
      }`,
      priority: true,
      buttons: [
        { label: 'Keep Downloading', primary: true, action: () => resolve(false) },
        { label: 'Stop and Continue', danger: true, action: () => resolve(true) },
      ],
      // Escape keeps the current work, the same as the Keep Downloading button.
      onDismiss: () => resolve(false),
    });
  });
}

/** Native shortcuts do not always blur the editor. Dispatch its usual
 * validation and save before the drain, then check again if the user typed
 * more while that drain was in flight. Closing drops text that is not a valid
 * setting; a restart or reset stops at it, as the user can still correct it. */
export async function flushLifecycleSettings(closing = false): Promise<boolean> {
  let rejectedBefore = rejectedEdits;
  for (;;) {
    const active = document.activeElement;
    const input = active instanceof HTMLInputElement && TYPED_FIELDS[active.id] ? active : null;
    const field = input && TYPED_FIELDS[input.id];
    const value = input?.value;
    if (input && field && value !== String(settingsStore.settings[field] ?? '')) {
      input.dispatchEvent(new Event('change', { bubbles: true }));
    }
    if (!closing && input?.getAttribute('aria-invalid') === 'true') return false;
    const flushed = await flushSettings();
    const refused = rejectedEdits !== rejectedBefore;
    // Rust refused the text and its control shows the old value again. The next
    // turn confirms the rest; a failed save still stops the close.
    if (closing && refused && !lastSaveFailed && !kept.length) {
      rejectedBefore = rejectedEdits;
      continue;
    }
    if (!flushed || refused) return false;
    if (document.activeElement === active && input?.value === value) return true;
  }
}

/** The ticket to restart or install with, or null when that must not happen now. */
export async function flushBeforeRestart(action: string): Promise<SettingsTicket | null> {
  if (!(await confirmInterruptActiveWork(action))) return null;
  // Restart and update install keep going when a newer ROSI owns the file, as close does.
  if (!(await flushLifecycleSettings()) && !newerVersionOwnsSettings()) return null;
  return settingsTicket();
}

export async function restartAfterSettingsFlush() {
  const ticket = await flushBeforeRestart('Restarting ROSI');
  if (!ticket) return;
  try {
    await duringSettingsHandoff(() => api.restartApp(ticket));
  } catch (error) {
    showRestartFailure(error);
  }
}

export function getPresets(): RosiDownloadPreset[] {
  return Array.isArray(settingsStore.settings.downloadPresets)
    ? settingsStore.settings.downloadPresets
    : [];
}

/**
 * A newer ROSI owns settings.json, so saves never reach disk. Lifecycle actions (close,
 * restart, wizard finish) may proceed; saved-state actions are refused.
 */
export function newerVersionOwnsSettings(): boolean {
  return settingsStore.lastSettingsSaveErrorCode === 'NEWER_VERSION';
}
