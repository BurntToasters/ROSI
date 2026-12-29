// Typed map of the Rust commands the renderer calls. Argument and result shapes
// come from src/generated/ipc-types.ts; src/tests/commands.contract.test.ts
// checks the names against the command list in src-tauri/build.rs.
import { invoke } from '@tauri-apps/api/core';
import type * as Ipc from './generated/ipc-types';

type Envelope<T> = { ok: true; data: T } | { ok: false; error: Ipc.IpcError };

export type SubmissionFields = Extract<Ipc.SubmissionSource, { kind: 'fields' }>;

// A replay can only start a manual download. Queue adds and descriptions
// always read fields from the screen.
type SubmitRequest = {
  requestId: string;
  ticket: Ipc.SettingsTicket;
} & (
  | { action: 'download'; source: Ipc.SubmissionSource }
  | { action: 'queue'; source: SubmissionFields }
);

export interface Commands {
  // Starts a new settings client; edits and tickets from older ones are refused.
  open_settings: { args: void; result: Ipc.SettingsSnapshot };
  update_settings: {
    args: { clientId: number; seq: number; change: Ipc.SettingsChange; forMedia?: boolean };
    result: Envelope<Ipc.SaveSettingsOutcome>;
  };
  get_default_settings: { args: void; result: Envelope<Ipc.Settings> };
  reset_settings: { args: void; result: void };
  export_settings: { args: void; result: Envelope<Ipc.Exported> };
  import_settings: { args: void; result: Envelope<Ipc.Imported> };
  get_stats: { args: void; result: Ipc.DownloadStats };
  reset_stats: { args: void; result: Envelope<null> };
  get_download_activity: { args: void; result: Envelope<Ipc.DownloadActivitySnapshot> };
  clear_download_activity: { args: void; result: Envelope<Ipc.DownloadActivitySnapshot> };
  cancel_formats: { args: { clientId: number; lookupSeq: number }; result: void };
  cancel_video_info: { args: { clientId: number; lookupSeq: number }; result: void };
  // Rust picks cookies, playlist mode and cache use from the settings behind the
  // ticket. A refusal's `details` is `settings` or `preset`.
  look_up_formats: {
    args: { url: string; presetId?: string; ticket: Ipc.SettingsTicket; lookupSeq: number };
    result: Envelope<Ipc.FormatList>;
  };
  look_up_video: {
    args: {
      url: string;
      presetId?: string;
      ticket: Ipc.SettingsTicket;
      lookupSeq: number;
      cache: 'only' | 'prefer' | 'refresh';
    };
    result: Envelope<Ipc.VideoLookup | null>;
  };
  resolve_preset_options: {
    args: { options: Ipc.PresetOptionsInput };
    result: Envelope<Ipc.DownloadRequestOptions>;
  };
  // Without an argument the current manual download is cancelled; with a
  // sessionId, only that session while it is still the manual one (stale ids
  // no-op); with a requestId, only that submission, even before it has started.
  cancel_download: { args: { sessionId?: number; requestId?: string } | undefined; result: void };
  // The one path for downloads and queue adds. Only a malformed payload is an
  // error; every other outcome is a reply.
  submit_download: {
    args: SubmitRequest;
    result: Envelope<Ipc.SubmissionReply>;
  };
  // What a submit of the same fields would run, for the options summary.
  describe_submission: {
    args: { source: SubmissionFields };
    result: Envelope<Ipc.SubmissionDescription>;
  };
  extract_queue_urls: {
    args: { input: Ipc.QueueTextInput };
    result: Envelope<Ipc.ExtractedQueueUrls>;
  };
  remove_from_queue: { args: { id: string }; result: Envelope<null> };
  retry_queue_item: {
    args: { id: string; outputPath?: string; entirePlaylist?: boolean };
    result: Envelope<null>;
  };
  reorder_queue_item: { args: { request: Ipc.QueueReorderInput }; result: Envelope<null> };
  clear_queue: { args: void; result: Envelope<null> };
  clear_finished_queue: { args: void; result: Envelope<Ipc.RemovedCount> };
  get_queue: { args: void; result: Ipc.QueueItem[] };
  get_queue_snapshot: { args: void; result: Ipc.QueueSnapshot };
  get_manual_download: { args: void; result: Ipc.ManualDownloadSnapshot };
  // The run waits for these edits. A refusal's `details` is `settings`.
  start_queue: {
    args: { ticket: Ipc.SettingsTicket };
    result: Envelope<Ipc.QueueStarted>;
  };
  queue_item_report: { args: { id: string }; result: Envelope<string> };
  cancel_queue: { args: void; result: Envelope<null> };
  select_download_location: { args: void; result: string | null };
  open_external: { args: { url: string }; result: Envelope<Ipc.Opened> };
  open_file_location: { args: { filePath: string }; result: Envelope<Ipc.Opened> };
  check_deno_installed: { args: void; result: boolean };
  install_deno: { args: void; result: Ipc.InstallResult };
  get_app_info: { args: void; result: Ipc.AppInfo };
  // `manual` is true only for the user's Check button; startup checks omit it.
  check_for_updates: { args: { manual?: boolean } | undefined; result: Ipc.CheckRefusal | null };
  download_update: { args: { candidateId: number }; result: Ipc.DownloadOutcome };
  install_update: {
    args: { candidateId: number; ticket?: Ipc.SettingsTicket };
    result: void;
  };
  get_update_transfer: { args: void; result: Ipc.UpdateTransfer | null };
  cancel_update_download: {
    args: { candidateId?: number; generation?: number } | undefined;
    result: void;
  };
  set_update_channel: { args: { channel: Ipc.UpdateChannel }; result: void };
  restart_app: { args: { ticket?: Ipc.SettingsTicket } | undefined; result: void };
  log_error: { args: { message: string }; result: void };
  notify_settings_flushed: {
    args: { generation: number; ticket?: Ipc.SettingsTicket };
    result: void;
  };
  mark_main_window_ready: { args: void; result: void };
}

export type CommandName = keyof Commands;
// An args type that admits `undefined` makes the argument optional, so a call
// that omits it still compiles.
export type CommandArgs<K extends CommandName> = Commands[K]['args'] extends void
  ? []
  : undefined extends Commands[K]['args']
    ? [Commands[K]['args']?]
    : [Commands[K]['args']];

// E2E-only seam: the WebDriver probe registers stubs here. A stub receives the
// command arguments and `next`, which performs the real invoke with the same
// arguments. A stub answers the call (resolve or reject) or passes it through.
type E2eIpcStub = (args: unknown, next: () => Promise<unknown>) => Promise<unknown>;
type E2eWindow = Window & {
  __ROSI_E2E_IPC_STUBS__?: Partial<Record<CommandName, E2eIpcStub>>;
};

function e2eStubFor(command: CommandName): E2eIpcStub | null {
  const stub = (window as E2eWindow).__ROSI_E2E_IPC_STUBS__?.[command];
  return typeof stub === 'function' ? stub : null;
}

/** Calls a Rust command with its typed arguments and result. */
export function call<K extends CommandName>(
  command: K,
  ...args: CommandArgs<K>
): Promise<Commands[K]['result']> {
  const [payload] = args;
  const invokeCommand = (): Promise<Commands[K]['result']> =>
    payload === undefined
      ? invoke<Commands[K]['result']>(command)
      : invoke<Commands[K]['result']>(command, payload as Record<string, unknown>);
  // Compared against the Vite define directly, so production builds drop this branch.
  if (import.meta.env.VITE_ROSI_E2E === '1') {
    const stub = e2eStubFor(command);
    if (stub) return stub(payload, invokeCommand) as Promise<Commands[K]['result']>;
  }
  return invokeCommand();
}

/** Calls a Rust command without waiting; failures are logged to the console. */
export function fire<K extends CommandName>(command: K, ...args: CommandArgs<K>): void {
  call(command, ...args).catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`[rosi] ${command}: ${message}`);
  });
}
