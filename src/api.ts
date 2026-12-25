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
    request: Commands['look_up_formats']['args']
  ) => Promise<RosiIpcResult<import('./generated/ipc-types').FormatList>>;
  /** Null when `cache` is `only` and no preview is stored. */
  lookUpVideo: (
    request: Commands['look_up_video']['args']
  ) => Promise<RosiIpcResult<import('./generated/ipc-types').VideoLookup | null>>;
  selectDownloadLocation: () => Promise<string | null>;
  openSettings: () => Promise<import('./generated/ipc-types').SettingsSnapshot>;
  updateSettings: (
    clientId: number,
    seq: number,
    change: import('./generated/ipc-types').SettingsChange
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
    source: import('./generated/ipc-types').SubmissionSource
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
  importSettings: () => Promise<RosiIpcResult<{ imported: boolean }>>;
  getStats: () => Promise<RosiDownloadStats>;
  resetStats: () => Promise<RosiIpcResult<void>>;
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
  removeFromQueue: (id: string) => Promise<RosiIpcResult<void>>;
  retryQueueItem: (id: string) => Promise<RosiIpcResult<void>>;
  reorderQueueItem: (request: {
    id: string;
    direction: 'up' | 'down';
  }) => Promise<RosiIpcResult<void>>;
  clearQueue: () => Promise<RosiIpcResult<void>>;
  clearFinishedQueue: () => Promise<RosiIpcResult<{ removed: number }>>;
  getQueue: () => Promise<RosiQueueItem[]>;
  startQueue: (
    ticket?: import('./generated/ipc-types').SettingsTicket
  ) => Promise<RosiIpcResult<{ started: boolean }>>;
  queueItemReport: (id: string) => Promise<RosiIpcResult<string>>;
  cancelQueue: () => Promise<RosiIpcResult<void>>;
  onPrepareForClose: (callback: (generation: number) => void | Promise<void>) => () => void;
  onQueueUpdate: (callback: (snapshot: RosiQueueSnapshot) => void) => () => void;
  onSettingsImported: (callback: (settings: RosiSettings) => void) => () => void;
}

let prepareForCloseRegistration: Promise<void> = Promise.resolve();

function reportBridgeError(context: string, error: unknown): void {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`[rosi] ${context}: ${message}`);
}

function subscribe<T>(event: string, callback: (payload: T) => void): () => void {
  let disposed = false;
  let unlisten: UnlistenFn | null = null;
  const registration = listen<T>(event, (message) => {
    if (!disposed) callback(message.payload);
  })
    .then((stop) => {
      if (disposed) stop();
      else unlisten = stop;
    })
    .catch((error: unknown) => {
      reportBridgeError(`listen ${event}`, error);
      throw error;
    });
  if (event === 'prepare-for-close') {
    prepareForCloseRegistration = registration.then(() => undefined);
    void prepareForCloseRegistration.catch(() => {});
  } else {
    void registration.catch(() => {});
  }
  return () => {
    disposed = true;
    unlisten?.();
    unlisten = null;
  };
}

export function waitForPrepareForCloseListener(): Promise<void> {
  return prepareForCloseRegistration;
}

export const api: RosiRendererApi = {
  restartApp: (ticket) => call('restart_app', ticket && { ticket }),
  cancelVideoInfo: () => fire('cancel_video_info'),
  lookUpFormats: (request) => call('look_up_formats', request),
  lookUpVideo: (request) => call('look_up_video', request),
  selectDownloadLocation: () => call('select_download_location'),
  openSettings: () => call('open_settings'),
  updateSettings: (clientId, seq, change) => call('update_settings', { clientId, seq, change }),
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
  cancelFormats: () => fire('cancel_formats'),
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
  retryQueueItem: (id) => call('retry_queue_item', { id }),
  reorderQueueItem: (request) => call('reorder_queue_item', { request }),
  clearQueue: () => call('clear_queue'),
  clearFinishedQueue: () => call('clear_finished_queue'),
  getQueue: () => call('get_queue'),
  startQueue: (ticket) => call('start_queue', ticket && { ticket }),
  queueItemReport: (id) => call('queue_item_report', { id }),
  cancelQueue: () => call('cancel_queue'),
  onPrepareForClose: (callback) =>
    subscribe<number>('prepare-for-close', (generation) => {
      void callback(generation);
    }),
  onQueueUpdate: (callback) => subscribe('queue-update', callback),
  onSettingsImported: (callback) => subscribe('settings-imported', callback),
};
