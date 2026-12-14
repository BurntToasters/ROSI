// Settings state, change tracking, and serialized saves to the backend.
import { RosiDownloadPreset, RosiSettings, logError } from './core';
import { refreshEffectiveOptionsSummary, UI_MESSAGES } from './messages';
import { showModal } from './overlays';
import { downloadState } from './progress';
import { queueController } from './queue-controller';
import { checkForUpdatesOnStartup, isUpdateDownloadActive, showRestartFailure } from './updater-ui';
import { api } from '../api';

// Copy used as the backend-confirmed baseline. Plain JSON, like saved snapshots.
function cloneSettings(value: unknown): RosiSettings {
  return JSON.parse(JSON.stringify(value)) as RosiSettings;
}

export const trackSettings = (value: RosiSettings): RosiSettings => {
  settingsStore.settingsSavedRevision = settingsStore.settingsRevision;
  settingsStore.backendSettings = cloneSettings(value);
  return new Proxy(value, {
    set(target, property, next, receiver) {
      const previous = Reflect.get(target, property, receiver);
      const applied = Reflect.set(target, property, next, receiver);
      if (applied && !settingsStore.reconcilingSettings && !Object.is(previous, next)) {
        settingsStore.settingsRevision += 1;
      }
      return applied;
    },
    deleteProperty(target, property) {
      const existed = Object.prototype.hasOwnProperty.call(target, property);
      const applied = Reflect.deleteProperty(target, property);
      if (applied && existed && !settingsStore.reconcilingSettings)
        settingsStore.settingsRevision += 1;
      return applied;
    },
  });
};

export const reconcileSettingsInPlace = (value: RosiSettings) => {
  const current = settingsStore.settings as unknown as Record<string, unknown>;
  const next = value as unknown as Record<string, unknown>;
  // Reconcile is only used with values the backend confirmed (import, save).
  settingsStore.backendSettings = cloneSettings(value);
  settingsStore.reconcilingSettings = true;
  try {
    Object.keys(current).forEach((key) => {
      if (!Object.prototype.hasOwnProperty.call(next, key)) delete current[key];
    });
    Object.assign(current, next);
  } finally {
    settingsStore.reconcilingSettings = false;
  }
};

/**
 * Writes a value the renderer derived itself, such as a localStorage fallback. It is
 * not a user edit, so no revision is bumped; the next save sends it as a change.
 */
export function applyDerivedSetting<K extends keyof RosiSettings>(key: K, value: RosiSettings[K]) {
  const previous = settingsStore.reconcilingSettings;
  settingsStore.reconcilingSettings = true;
  try {
    settingsStore.settings[key] = value;
  } finally {
    settingsStore.reconcilingSettings = previous;
  }
}

/**
 * Puts a snapshot back after a wizard or skip rollback. A rollback is not a user edit,
 * so it bumps no revision. When the restored values equal the backend-confirmed state
 * and no save is pending, nothing is unsaved, so the saved revision catches up.
 */
export function restoreSettingsWithoutRevision(snapshot: RosiSettings) {
  const current = settingsStore.settings as unknown as Record<string, unknown>;
  const source = snapshot as unknown as Record<string, unknown>;
  const previous = settingsStore.reconcilingSettings;
  settingsStore.reconcilingSettings = true;
  try {
    Object.keys(current).forEach((key) => {
      if (!Object.prototype.hasOwnProperty.call(source, key)) delete current[key];
    });
    Object.assign(current, source);
  } finally {
    settingsStore.reconcilingSettings = previous;
  }
  const idle =
    !settingsStore.settingsSaveInFlight &&
    settingsStore.settingsSaveWaiters.length === 0 &&
    !settingsStore.persistDebounceTimer;
  if (idle && settingsStore.backendSettings) {
    if (settingsValuesMatch(settingsStore.settings, settingsStore.backendSettings)) {
      settingsStore.settingsSavedRevision = settingsStore.settingsRevision;
    }
  }
}

/**
 * A newer ROSI owns settings.json, so this renderer's saves never reach disk. Lifecycle
 * actions (close, restart, wizard finish) may proceed; saved-state actions are refused.
 */
export function newerVersionOwnsSettings(): boolean {
  return settingsStore.lastSettingsSaveErrorCode === 'NEWER_VERSION';
}

const SAVED_FEEDBACK_MS = 4_000;
let savedFeedbackTimer: ReturnType<typeof setTimeout> | null = null;

export function setSettingsSaveFeedback(
  state: 'idle' | 'saving' | 'saved' | 'error',
  message: string
) {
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

export function showSettingsSaveError(message: string, retryable = true) {
  setSettingsSaveFeedback('error', message);
  const retry = document.getElementById('retrySettingsSave') as HTMLButtonElement | null;
  if (retry) retry.hidden = !retryable;
}

export function settleSettingsSaveWaiters(
  revision: number,
  saved: boolean,
  latestRevision: number,
  rejectedPrivacy: PrivacySettingValues | null = null
) {
  if (rejectedPrivacy !== null) {
    // Mark every waiter that asked for a refused value, including an immediate
    // waiter whose revision is about to be advanced. The refusal must survive
    // the unrelated newer edit; otherwise the following save would resolve it
    // true after the refused value had already been restored.
    settingsStore.settingsSaveWaiters.forEach((waiter) => {
      if (
        PRIVACY_SETTING_KEYS.some(
          (key) =>
            Object.prototype.hasOwnProperty.call(rejectedPrivacy, key) &&
            settingsValuesMatch(waiter.privacy[key], rejectedPrivacy[key])
        )
      ) {
        waiter.privacyFailed = true;
      }
    });
  }
  const settled: typeof settingsStore.settingsSaveWaiters = [];
  const remaining: typeof settingsStore.settingsSaveWaiters = [];
  settingsStore.settingsSaveWaiters.forEach((waiter) => {
    if (waiter.revision > revision) {
      remaining.push(waiter);
    } else if (waiter.immediate && latestRevision > revision) {
      // Lifecycle callers need the latest revision, even if their original
      // snapshot succeeded while a newer edit was waiting behind it.
      waiter.revision = latestRevision;
      remaining.push(waiter);
    } else {
      const actionRefused =
        waiter.privacyToken !== undefined && !isPrivacyActionTokenCurrent(waiter.privacyToken);
      waiter.resolve(saved && !waiter.privacyFailed && !actionRefused);
      settled.push(waiter);
    }
  });
  settingsStore.settingsSaveWaiters = remaining;
  return settled;
}

export function settingsValuesMatch(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (Array.isArray(left) || Array.isArray(right)) {
    return (
      Array.isArray(left) &&
      Array.isArray(right) &&
      left.length === right.length &&
      left.every((value, index) => settingsValuesMatch(value, right[index]))
    );
  }
  if (left === null || right === null || typeof left !== 'object' || typeof right !== 'object') {
    return false;
  }
  const leftRecord = left as Record<string, unknown>;
  const rightRecord = right as Record<string, unknown>;
  const leftKeys = Object.keys(leftRecord);
  const rightKeys = Object.keys(rightRecord);
  return (
    leftKeys.length === rightKeys.length &&
    leftKeys.every(
      (key) =>
        Object.prototype.hasOwnProperty.call(rightRecord, key) &&
        settingsValuesMatch(leftRecord[key], rightRecord[key])
    )
  );
}

// Settings that decide which private browser context a preview, format lookup,
// download, or queue run may use. Actions that read them from the saved file
// must not dispatch while one of them is unconfirmed or was refused.
export const PRIVACY_SETTING_KEYS = ['hookBrowser', 'browserChoice', 'upstreamProxy'] as const;
export type PrivacySettingKey = (typeof PRIVACY_SETTING_KEYS)[number];
export type PrivacySettingValues = Partial<Record<PrivacySettingKey, unknown>>;

function isPrivacySettingKey(key: string): key is PrivacySettingKey {
  return (PRIVACY_SETTING_KEYS as readonly string[]).includes(key);
}

function readPrivacySettingValues(settings: RosiSettings): PrivacySettingValues {
  return {
    hookBrowser: settings.hookBrowser,
    browserChoice: settings.browserChoice,
    upstreamProxy: settings.upstreamProxy,
  };
}

/** True while the privacy settings differ from the backend-confirmed snapshot. */
export function hasUnsavedPrivacySettings(): boolean {
  const backend = settingsStore.backendSettings;
  if (!backend) return true;
  const backendValues = backend as unknown as Record<string, unknown>;
  return PRIVACY_SETTING_KEYS.some((key) => {
    const current = settingsStore.settings[key];
    return !settingsValuesMatch(current, backendValues[key]);
  });
}

/**
 * Capture the refusal epoch at the start of an action. If a privacy save is
 * refused while the action waits (folder dialog, URL extraction, preview
 * confirmation), the action's later persist reports false even when the refused
 * value has already been restored and the current settings look confirmed.
 */
export function capturePrivacyActionToken(): number {
  return settingsStore.privacyRefusalEpoch;
}

export function isPrivacyActionTokenCurrent(token: number): boolean {
  return settingsStore.privacyRefusalEpoch <= token;
}

function hasPendingPrivacySave(): boolean {
  if (settingsStore.privacySaveInFlight) return true;
  const backend = settingsStore.backendSettings as unknown as Record<string, unknown> | null;
  return settingsStore.settingsSaveWaiters.some((waiter) =>
    PRIVACY_SETTING_KEYS.some(
      (key) => !settingsValuesMatch(waiter.privacy[key], backend ? backend[key] : undefined)
    )
  );
}

/**
 * Confirm the privacy settings before an action that reads them from disk.
 * Returns without a save when they already match the backend snapshot, so a
 * Preview does not write settings on every click. A privacy save that is still
 * in flight counts as unconfirmed: a quick toggle back to the stored value must
 * wait for that save and re-save the visible value if the earlier one lands.
 */
export async function confirmPrivacySettings(
  options: { privacyToken?: number } = {}
): Promise<boolean> {
  const privacyToken = options.privacyToken ?? capturePrivacyActionToken();
  if (!hasUnsavedPrivacySettings() && !hasPendingPrivacySave()) {
    return isPrivacyActionTokenCurrent(privacyToken);
  }
  return persistSettings({ immediate: true, privacyToken });
}

// Top-level keys whose values differ from the backend-confirmed state, so the
// backend keeps every other stored value. Empty when nothing differs, and the
// save still reaches the backend. With no baseline, the whole snapshot is sent.
export function changedSettingsPatch(snapshot: RosiSettings): Partial<RosiSettings> {
  const baseline = settingsStore.backendSettings as unknown as Record<string, unknown> | null;
  if (!baseline) return snapshot;
  const patch: Record<string, unknown> = {};
  Object.entries(snapshot as unknown as Record<string, unknown>).forEach(([key, value]) => {
    if (!settingsValuesMatch(value, baseline[key])) patch[key] = value;
  });
  return patch as Partial<RosiSettings>;
}

export async function drainSettingsSaves() {
  if (settingsStore.settingsSaveInFlight || settingsStore.settingsSaveWaiters.length === 0) return;
  settingsStore.settingsSaveInFlight = true;
  const snapshotRevision = settingsStore.settingsRevision;
  const snapshot = JSON.parse(JSON.stringify(settingsStore.settings)) as RosiSettings;
  const patch = changedSettingsPatch(snapshot);
  const patchTouchesPrivacy = PRIVACY_SETTING_KEYS.some((key) =>
    Object.prototype.hasOwnProperty.call(patch, key)
  );
  settingsStore.privacySaveInFlight = patchTouchesPrivacy;
  let saved = false;
  let errorMessage = 'Could not save settings due to an unexpected error.';
  // The code and message below describe this save only, never an earlier one.
  settingsStore.lastSettingsSaveErrorCode = null;
  settingsStore.lastSettingsSaveErrorMessage = null;

  let rejectedMessage: string | null = null;
  let rejectedPrivacy: PrivacySettingValues | null = null;
  try {
    // A media flush must not repair a damaged settings file from defaults
    // before the request reads its proxy and cookie settings.
    const forMedia = settingsStore.settingsSaveWaiters.some(
      (waiter) => waiter.privacyToken !== undefined
    );
    const result = forMedia ? await api.saveSettings(patch, true) : await api.saveSettings(patch);
    if (result?.ok === true) {
      saved = true;
      settingsStore.lastSettingsSaveErrorCode = null;
      // The backend may normalize values. Its full result is the new baseline.
      // Reconcile only if this immutable snapshot is still the newest renderer revision.
      settingsStore.backendSettings = cloneSettings(result.data);
      if (snapshotRevision === settingsStore.settingsRevision) {
        reconcileSettingsInPlace(result.data as RosiSettings);
        settingsStore.settingsSavedRevision = snapshotRevision;
      }
    } else if (result?.error?.code === 'VALIDATION_ERROR' && result.error.details) {
      // The other fields were saved; only the listed ones were refused.
      // Restore those from disk so they are not sent again on every save.
      const refused = JSON.parse(result.error.details) as string[];
      const stored = (await api.getSettings()) as unknown as Record<string, unknown>;
      // The disk state is what the backend now holds, including the saved fields.
      settingsStore.backendSettings = cloneSettings(stored);
      const current = settingsStore.settings as unknown as Record<string, unknown>;
      const rejectedSnapshot = snapshot as unknown as Record<string, unknown>;
      const refusedPrivacy: PrivacySettingValues = {};
      refused.forEach((key) => {
        if (isPrivacySettingKey(key)) refusedPrivacy[key] = rejectedSnapshot[key];
      });
      if (Object.keys(refusedPrivacy).length > 0) {
        rejectedPrivacy = refusedPrivacy;
      }
      settingsStore.reconcilingSettings = true;
      try {
        refused.forEach((key) => {
          if (
            key in stored &&
            key in rejectedSnapshot &&
            settingsValuesMatch(current[key], rejectedSnapshot[key])
          ) {
            current[key] = stored[key];
          }
        });
      } finally {
        settingsStore.reconcilingSettings = false;
      }
      settingsStore.settingsSavedRevision = snapshotRevision;
      saved = true;
      settingsStore.lastSettingsSaveErrorCode = null;
      rejectedMessage = result.error.message;
    } else {
      settingsStore.lastSettingsSaveErrorCode = result?.error?.code ?? null;
      errorMessage = result?.error?.message || 'Could not save settings.';
    }
  } catch (error) {
    // Keep the latest renderer state available for a later retry.
    logError('Settings save failed', error);
  }
  // A media action can join an ordinary save already in flight. Recovery or
  // another writer may have changed the route even if that save succeeded.
  const stored = saved ? settingsStore.backendSettings : null;
  let privacyChanged = false;
  if (stored) {
    for (const key of PRIVACY_SETTING_KEYS) {
      if (!(key in stored) || settingsValuesMatch(snapshot[key], stored[key])) continue;
      privacyChanged = true;
      // Keep a newer edit, but do not send a stale value back on the next save.
      if (settingsValuesMatch(settingsStore.settings[key], snapshot[key])) {
        applyDerivedSetting(key, stored[key]);
      }
    }
  }
  if (!saved) settingsStore.lastSettingsSaveErrorMessage = errorMessage;
  if (rejectedPrivacy || privacyChanged || (patchTouchesPrivacy && !saved)) {
    settingsStore.privacyRefusalEpoch += 1;
  }
  if (rejectedMessage || privacyChanged) settingsStore.refreshSettingsControls?.(privacyChanged);
  settingsStore.privacySaveInFlight = false;

  const latestRevision = settingsStore.settingsRevision;
  // A newer ROSI owns settings.json: the file is preserved and the user was
  // told once. Callers proceed with the in-memory values.
  // Waiters get only the real result. Downloads and queue starts must not proceed on
  // a save that never reached disk, because Rust would read the newer file.
  const preserved = !saved && newerVersionOwnsSettings();
  settleSettingsSaveWaiters(snapshotRevision, saved, latestRevision, rejectedPrivacy);
  if (rejectedMessage) {
    showSettingsSaveError(
      `This setting was not changed. ${rejectedMessage} Other settings were saved.`,
      false
    );
  } else if (privacyChanged) {
    showSettingsSaveError(
      'Your saved cookie or proxy settings changed. Review them before retrying.',
      false
    );
  } else if (preserved && snapshotRevision === latestRevision) {
    showSettingsSaveError(UI_MESSAGES.settings.newerVersion, false);
  } else if (saved && snapshotRevision === latestRevision) {
    setSettingsSaveFeedback('saved', UI_MESSAGES.settings.saved);
  } else if (!saved && snapshotRevision === latestRevision) {
    showSettingsSaveError(`${UI_MESSAGES.settings.saveFailed} ${errorMessage}`);
  } else if (settingsStore.settingsSaveWaiters.length > 0) {
    setSettingsSaveFeedback('saving', UI_MESSAGES.settings.saving);
  }
  settingsStore.settingsSaveInFlight = false;
  refreshEffectiveOptionsSummary(true);

  // A save requested during this request either fired its debounce already,
  // or explicitly asked for an immediate flush. Preserve debounce spacing
  // for ordinary edits while draining immediate lifecycle callers now.
  const mustContinue = settingsStore.settingsSaveWaiters.some((waiter) => waiter.immediate);
  if (
    settingsStore.settingsSaveWaiters.length > 0 &&
    (mustContinue || !settingsStore.persistDebounceTimer)
  ) {
    void drainSettingsSaves();
  }
}

// `immediate` skips the debounce and drains the save queue now.
export async function persistSettings(
  options: { immediate?: boolean; privacyToken?: number } = {}
): Promise<boolean> {
  const immediate = options.immediate === true;
  setSettingsSaveFeedback('saving', UI_MESSAGES.settings.saving);
  if (settingsStore.persistDebounceTimer) {
    clearTimeout(settingsStore.persistDebounceTimer);
    settingsStore.persistDebounceTimer = null;
  }
  const promise = new Promise<boolean>((resolve) => {
    settingsStore.settingsSaveWaiters.push({
      revision: settingsStore.settingsRevision,
      immediate,
      privacy: readPrivacySettingValues(settingsStore.settings),
      privacyToken: options.privacyToken,
      resolve,
    });
  });
  if (immediate) {
    void drainSettingsSaves();
  } else {
    settingsStore.persistDebounceTimer = setTimeout(() => {
      settingsStore.persistDebounceTimer = null;
      void drainSettingsSaves();
    }, 300);
  }
  return promise;
}

/**
 * Restarts and update installs stop any active download. Ask first; an
 * interrupted queue item returns to the queue and runs again later.
 */
export function confirmInterruptActiveWork(action: string): Promise<boolean> {
  const queueActive = queueController.currentQueue.some((item) => item.status === 'downloading');
  const downloadActive = !!downloadState.isDownloading || queueActive;
  const updateActive = isUpdateDownloadActive();
  if (!downloadActive && !updateActive) return Promise.resolve(true);
  const stopped = [
    downloadActive ? 'the active download' : null,
    updateActive ? 'the active update download' : null,
  ]
    .filter(Boolean)
    .join(' and ');
  return new Promise((resolve) => {
    showModal({
      title: 'Download in Progress',
      message: `${action} stops ${stopped}.${
        queueActive ? ' The interrupted queue item goes back to the queue.' : ''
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

export async function flushBeforeRestart(action: string) {
  if (!(await confirmInterruptActiveWork(action))) return false;
  const saved = await persistSettings({ immediate: true });
  // Restart and update install keep going when a newer ROSI owns the file, as close does.
  return saved || newerVersionOwnsSettings();
}

export async function restartAfterSettingsFlush() {
  if (!(await flushBeforeRestart('Restarting ROSI'))) return;
  try {
    await api.restartApp();
  } catch (error) {
    showRestartFailure(error);
  }
}

export function getPresets(): RosiDownloadPreset[] {
  return Array.isArray(settingsStore.settings.downloadPresets)
    ? settingsStore.settings.downloadPresets
    : [];
}

export async function loadDefaultSettings(): Promise<RosiSettings | null> {
  if (settingsStore.defaultSettingsCache) return settingsStore.defaultSettingsCache;
  try {
    const result = await api.getDefaultSettings();
    if (result && result.ok) {
      settingsStore.defaultSettingsCache = result.data as RosiSettings;
      return settingsStore.defaultSettingsCache;
    }
  } catch {
    /* fall through */
  }
  return null;
}

// Check for updates on startup
export async function checkUpdatesOnStartup() {
  const channel = api.getChannel();
  if (channel === 'msstore') return;
  if (!settingsStore.settings.checkUpdatesOnStartup) return;

  try {
    const isPackaged = await api.isPackaged();
    if (!isPackaged) return;

    await new Promise((resolve) => setTimeout(resolve, 2000));
    await checkForUpdatesOnStartup();
  } catch (e) {
    logError('Startup update check failed', e);
  }
}

// Owned by the renderer controller; set during startup and updated while it runs.
export const settingsStore: {
  settingsRevision: number;
  settingsSavedRevision: number;
  settings: RosiSettings;
  reconcilingSettings: boolean;
  persistDebounceTimer: ReturnType<typeof setTimeout> | null;
  settingsSaveInFlight: boolean;
  // True while the save in flight sends a privacy key to the backend.
  privacySaveInFlight: boolean;
  // Increments on a failed, refused, or externally changed privacy save. Actions capture it
  // before they wait, so a refusal cannot be forgotten while they do.
  privacyRefusalEpoch: number;
  lastSettingsSaveErrorCode: string | null;
  // Backend message of the latest failed save, for lifecycle callers.
  lastSettingsSaveErrorMessage: string | null;
  refreshSettingsControls: ((privacyChanged: boolean) => void) | null;
  // Settings as the backend last confirmed them. Null until the load records them.
  backendSettings: RosiSettings | null;
  settingsSaveWaiters: Array<{
    revision: number;
    immediate: boolean;
    // The privacy values the caller asked to save, used to report a refused key.
    privacy: PrivacySettingValues;
    // Set by an action that started before a refusal. Sticky across revision bumps.
    privacyToken?: number;
    privacyFailed?: boolean;
    resolve: (saved: boolean) => void;
  }>;
  defaultSettingsCache: RosiSettings | null;
  isFlatpakBuild: boolean;
} = {
  settingsRevision: 0,
  settingsSavedRevision: 0,
  settings: undefined as unknown as RosiSettings,
  reconcilingSettings: false,
  persistDebounceTimer: null,
  settingsSaveInFlight: false,
  privacySaveInFlight: false,
  privacyRefusalEpoch: 0,
  lastSettingsSaveErrorCode: null,
  lastSettingsSaveErrorMessage: null,
  refreshSettingsControls: null,
  backendSettings: null,
  settingsSaveWaiters: [],
  defaultSettingsCache: null,
  isFlatpakBuild: false,
};
