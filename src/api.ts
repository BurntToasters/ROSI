// The renderer API object. Callers import `api` and call `api.method(...)` at
// call time, so a replaced method is seen everywhere. Each method maps to a
// Rust command or a Tauri event. The E2E hook exposes this same object.
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { call, fire, type Commands } from './commands';

export interface RosiRendererApi {
  restartApp: (ticket?: import('./generated/ipc-types').SettingsTicket) => Promise<void>;
  cancelVideoInfo: () => void;
  lookUpFormats: (
    request: Omit<Commands['look_up_formats']['args'], 'lookupSeq'>
  ) => Promise<RosiIpcResult<import('./generated/ipc-types').FormatList>>;
  /** Null when `cache` is `only` and no preview is stored. */
  lookUpVideo: (
    request: Omit<Commands['look_up_video']['args'], 'lookupSeq'>
  ) => Promise<RosiIpcResult<import('./generated/ipc-types').VideoLookup | null>>;
  selectDownloadLocation: () => Promise<string | null>;
  openSettings: () => Promise<import('./generated/ipc-types').SettingsSnapshot>;
  updateSettings: (
    clientId: number,
    seq: number,
    change: import('./generated/ipc-types').SettingsChange,
    forMedia?: boolean
  ) => Promise<RosiIpcResult<import('./generated/ipc-types').SaveSettingsOutcome>>;
  onSettingsChanged: (
    callback: (snapshot: import('./generated/ipc-types').SettingsSnapshot) => void
  ) => () => void;
  getDefaultSettings: () => Promise<RosiIpcResult<RosiSettings>>;
  resetSettings: () => Promise<void>;
  openExternal: (url: string) => Promise<RosiIpcResult<{ opened: boolean }>>;
  resolvePresetOptions: (presetId: string) => Promise<RosiIpcResult<RosiDownloadRequestOptions>>;
  extractQueueUrls: (text: string) => Promise<RosiIpcResult<RosiExtractedQueueUrls>>;
  cancelDownload: (sessionId?: number, requestId?: string) => void;
  submitDownload: (
    submission: Commands['submit_download']['args']
  ) => Promise<RosiIpcResult<import('./generated/ipc-types').SubmissionReply>>;
  describeSubmission: (
    source: Commands['describe_submission']['args']['source']
  ) => Promise<RosiIpcResult<import('./generated/ipc-types').SubmissionDescription>>;
  cancelFormats: () => void;
  getAppInfo: () => Promise<import('./generated/ipc-types').AppInfo>;
  checkDenoInstalled: () => Promise<boolean>;
  installDeno: () => Promise<import('./generated/ipc-types').InstallResult>;
  onProgress: (callback: (message: string) => void) => () => void;
  onJobProgress: (callback: (data: RosiJobProgressEvent) => void) => () => void;
  onMenuAction: (
    callback: (
      action: 'check-for-updates' | 'open-settings' | 'show-licenses' | 'toggle-sidebar'
    ) => void
  ) => () => void;
  onComplete: (callback: (message: string) => void) => () => void;
  onDownloadComplete: (callback: (completion: RosiDownloadCompletion) => void) => () => void;
  openFileLocation: (filePath: string) => Promise<RosiIpcResult<{ opened: boolean }>>;
  exportSettings: () => Promise<RosiIpcResult<{ exported: boolean }>>;
  importSettings: () => Promise<Commands['import_settings']['result']>;
  getStats: () => Promise<RosiDownloadStats>;
  resetStats: () => Promise<RosiIpcResult<null>>;
  getDownloadActivity: () => Promise<
    RosiIpcResult<import('./generated/ipc-types').DownloadActivitySnapshot>
  >;
  clearDownloadActivity: () => Promise<
    RosiIpcResult<import('./generated/ipc-types').DownloadActivitySnapshot>
  >;
  onDownloadActivityUpdate: (
    callback: (activity: import('./generated/ipc-types').DownloadActivitySnapshot) => void
  ) => () => void;
  logError: (message: string) => void;
  setWindowTheme: (theme: 'light' | 'dark') => void;
  notifySettingsFlushed: (
    generation: number,
    ticket?: import('./generated/ipc-types').SettingsTicket
  ) => Promise<void>;
  removeFromQueue: (id: string) => Promise<RosiIpcResult<null>>;
  retryQueueItem: (
    id: string,
    outputPath?: string,
    entirePlaylist?: boolean
  ) => Promise<RosiIpcResult<null>>;
  reorderQueueItem: (
    request: Commands['reorder_queue_item']['args']['request']
  ) => Promise<RosiIpcResult<null>>;
  clearQueue: () => Promise<RosiIpcResult<null>>;
  clearFinishedQueue: () => Promise<RosiIpcResult<{ removed: number }>>;
  getQueue: () => Promise<RosiQueueItem[]>;
  getQueueSnapshot: () => Promise<RosiQueueSnapshot>;
  getManualDownload: () => Promise<import('./generated/ipc-types').ManualDownloadSnapshot>;
  startQueue: (
    ticket: import('./generated/ipc-types').SettingsTicket
  ) => Promise<RosiIpcResult<{ started: boolean }>>;
  queueItemReport: (id: string) => Promise<RosiIpcResult<string>>;
  cancelQueue: () => Promise<RosiIpcResult<null>>;
  onPrepareForClose: (callback: (generation: number) => void | Promise<void>) => () => void;
  onQueueUpdate: (callback: (snapshot: RosiQueueSnapshot) => void) => () => void;
  onSettingsImported: (callback: (settings: RosiSettings) => void) => () => void;
}

const requiredListeners = new Set([
  'prepare-for-close',
  'download-complete',
  'job-progress',
  'menu-action',
]);
const startupRegistrations = new Map<string, Promise<void>>();

function reportBridgeError(context: string, error: unknown): void {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`[rosi] ${context}: ${message}`);
}

function subscribe<T>(event: string, callback: (payload: T) => void): () => void {
  let disposed = false;
  let unlisten: UnlistenFn | null = null;
  const required = requiredListeners.has(event) && !startupRegistrations.has(event);
  const register = async () => {
    let delay = 100;
    let warning: HTMLElement | null = null;
    while (!disposed) {
      try {
        const stop = await listen<T>(event, (message) => {
          if (!disposed) callback(message.payload);
        });
        if (disposed) stop();
        else unlisten = stop;
        break;
      } catch (error) {
        reportBridgeError(`listen ${event}`, error);
        if (!required) return;
        if (delay >= 800 && !warning) {
          warning = document.createElement('div');
          warning.setAttribute('role', 'alert');
          warning.textContent = 'Some app controls are unavailable. Reconnecting to ROSI…';
          document.body.prepend(warning);
        }
        await new Promise((resolve) => setTimeout(resolve, delay));
        delay = Math.min(2000, delay * 2);
      }
    }
    warning?.remove();
  };
  const registration = register();
  if (required) startupRegistrations.set(event, registration);
  return () => {
    disposed = true;
    unlisten?.();
    unlisten = null;
  };
}

export function waitForPrepareForCloseListener(): Promise<void> {
  return Promise.all(startupRegistrations.values()).then(() => undefined);
}

// Allocate the sequence before dispatch. A late native cancel must still name
// the lookup that was current when the user clicked. Cache reads are passive.
let lookupSeq = 0;
let currentVideo: Commands['cancel_video_info']['args'] | null = null;
let currentFormats: Commands['cancel_formats']['args'] | null = null;

export const api: RosiRendererApi = {
  restartApp: (ticket) => call('restart_app', ticket && { ticket }),
  cancelVideoInfo: () => {
    if (currentVideo) fire('cancel_video_info', currentVideo);
    currentVideo = null;
  },
  lookUpFormats: (request) => {
    currentFormats = { clientId: request.ticket?.clientId, lookupSeq: ++lookupSeq };
    return call('look_up_formats', { ...request, lookupSeq });
  },
  lookUpVideo: (request) => {
    if (request.cache !== 'only') {
      currentVideo = { clientId: request.ticket?.clientId, lookupSeq: ++lookupSeq };
    }
    return call('look_up_video', { ...request, lookupSeq });
  },
  selectDownloadLocation: () => call('select_download_location'),
  openSettings: () => call('open_settings'),
  updateSettings: (clientId, seq, change, forMedia) =>
    call('update_settings', { clientId, seq, change, forMedia }),
  onSettingsChanged: (callback) => subscribe('settings-changed', callback),
  getDefaultSettings: () => call('get_default_settings'),
  resetSettings: () => call('reset_settings'),
  openExternal: (url) => call('open_external', { url }),
  resolvePresetOptions: (presetId) => call('resolve_preset_options', { options: { presetId } }),
  extractQueueUrls: (text) => call('extract_queue_urls', { input: { text } }),
  cancelDownload: (sessionId, requestId) =>
    fire(
      'cancel_download',
      sessionId === undefined && requestId === undefined ? undefined : { sessionId, requestId }
    ),
  submitDownload: (submission) => call('submit_download', submission),
  describeSubmission: (source) => call('describe_submission', { source }),
  cancelFormats: () => {
    if (currentFormats) fire('cancel_formats', currentFormats);
    currentFormats = null;
  },
  getAppInfo: () => call('get_app_info'),
  checkDenoInstalled: () => call('check_deno_installed'),
  installDeno: () => call('install_deno'),
  onProgress: (callback) => subscribe('progress', callback),
  onJobProgress: (callback) => subscribe('job-progress', callback),
  onMenuAction: (callback) => subscribe('menu-action', callback),
  onComplete: (callback) => subscribe('complete', callback),
  onDownloadComplete: (callback) => subscribe('download-complete', callback),
  openFileLocation: (filePath) => call('open_file_location', { filePath }),
  exportSettings: () => call('export_settings'),
  importSettings: () => call('import_settings'),
  getStats: () => call('get_stats'),
  resetStats: () => call('reset_stats'),
  getDownloadActivity: () => call('get_download_activity'),
  clearDownloadActivity: () => call('clear_download_activity'),
  onDownloadActivityUpdate: (callback) => subscribe('download-activity-update', callback),
  logError: (message) => fire('log_error', { message }),
  setWindowTheme: (theme) => {
    getCurrentWindow()
      .setTheme(theme)
      .catch((error: unknown) => reportBridgeError('setTheme', error));
  },
  notifySettingsFlushed: (generation, ticket) =>
    call('notify_settings_flushed', ticket ? { generation, ticket } : { generation }),
  removeFromQueue: (id) => call('remove_from_queue', { id }),
  retryQueueItem: (id, outputPath, entirePlaylist) =>
    call('retry_queue_item', {
      id,
      ...(outputPath && { outputPath }),
      ...(entirePlaylist && { entirePlaylist }),
    }),
  reorderQueueItem: (request) => call('reorder_queue_item', { request }),
  clearQueue: () => call('clear_queue'),
  clearFinishedQueue: () => call('clear_finished_queue'),
  getQueue: () => call('get_queue'),
  getQueueSnapshot: () => call('get_queue_snapshot'),
  getManualDownload: () => call('get_manual_download'),
  startQueue: (ticket) => call('start_queue', { ticket }),
  queueItemReport: (id) => call('queue_item_report', { id }),
  cancelQueue: () => call('cancel_queue'),
  onPrepareForClose: (callback) =>
    subscribe<number>('prepare-for-close', (generation) => {
      void callback(generation);
    }),
  onQueueUpdate: (callback) => subscribe('queue-update', callback),
  onSettingsImported: (callback) => subscribe('settings-imported', callback),
};
