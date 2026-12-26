import type {
  DownloadProfile,
  DownloadRequestOptions,
  SubmissionRefusal,
} from '../generated/ipc-types';
import type { SubmissionFields } from '../commands';
import { api } from '../api';

export const UI_MESSAGES = {
  options: {
    // Names only the inputs still missing. The URL is always missing in this
    // state; the location is missing when "Ask every time" is on.
    profilePreview: (description: string, missingUrl: boolean, missingLocation: boolean) => {
      const missing =
        missingUrl && missingLocation
          ? 'Enter a valid URL and choose a save location'
          : missingLocation
            ? 'Choose a save location'
            : 'Enter a valid URL';
      return `${description}. ${missing} to see what this download will use.`;
    },
    // What each profile produces, shown before a URL exists to resolve it.
    profileDescriptions: {
      compatible:
        'Prefer MP4 when available; otherwise use the best available format. Often low resolution',
      'best-video': 'Highest available video and audio quality, merged into one file',
      audio: (audioFormat: string) => `Audio only, saved as ${audioFormat.toUpperCase()}`,
      custom: 'Pick exact video and audio formats below',
    } satisfies Record<
      DownloadRequestOptions['profile'] & string,
      string | ((format: string) => string)
    >,
    // Empty on purpose: the URL field message already explains the error.
    invalidUrl: '',
    batch: 'These links will be queued without individual format selections.',
    destination: 'Choose a save location to see what this download will use.',
    formats: 'Select a video or audio format before checking custom options.',
    playlist: 'Fix the playlist selection to see what this download will use.',
    resolving: 'Checking what this download will use…',
    settingsSaving: 'Saving settings before checking what this download will use…',
    settingsUnsaved:
      'Settings are not saved. Retry the settings save before trusting this preview.',
    failed: (reason: string) => `Could not check what this download will use. ${reason}`,
    result: (details: string) => `This download will use: ${details}`,
    profiles: {
      compatible: 'Compatible',
      'best-video': 'Best Video',
      audio: 'Audio Only',
      custom: 'Custom Formats',
    } satisfies Record<DownloadRequestOptions['profile'] & string, string>,
  },
  settings: {
    saving: 'Saving settings…',
    saved: 'Settings saved.',
    saveFailed: 'Settings did not save. Your choices are still here; retry the save.',
    // NEWER_VERSION case: a newer ROSI wrote the file, so no outside edit is implied.
    newerVersion: 'A newer ROSI version saved these settings. Changes made here are not kept.',
    retry: 'Retry Save',
    resetTitle: (section: string) => `Reset ${section} Settings?`,
    resetMessage: (section: string) =>
      `${section} settings will return to their defaults. You can cancel without changing them.`,
    resetConfirm: 'Reset Section',
    resetCancel: 'Cancel',
    resetSaved: 'Section restored to defaults.',
    resetFailed: 'Could not save the restored settings. Retry the save from Settings.',
  },
  controls: {
    convertAudioOnly: 'Conversion is unavailable while the Audio only profile is selected.',
  },
  queue: {
    pending: 'Waiting for the queue to start.',
    downloading: 'This download is in progress.',
    completed: 'This download completed.',
    failed: 'This download failed. Review its details before retrying.',
    cancelled: 'This download was cancelled. Requeue it to try again.',
    first: 'This is the first pending item in the queue.',
    last: 'This is the last pending item in the queue.',
  },
  activity: {
    completed: 'Completed',
    partial: 'Partially Completed',
    failed: 'Failed',
    cancelled: 'Cancelled',
    partialCount: (successes: number, total: number) =>
      `${successes} of ${total} entries completed`,
    filesSaved: (count: number) => `${count} file${count === 1 ? '' : 's'} saved`,
    // Only these common yt-dlp failures get a plain summary; the raw error stays
    // in the row underneath it.
    errors: {
      forbidden: 'The site refused access (HTTP 403).',
      notFound: 'The page or video was not found (HTTP 404).',
      rateLimited: 'The site is rate-limiting requests (HTTP 429). Try again later.',
      unsupportedUrl: 'This link is not a supported video page.',
    },
  },
  readiness: {
    formats:
      'Choose a video or audio format before downloading. Check available formats, then select one.',
    playlist: 'Fix the playlist range before downloading. Choose a valid start and end entry.',
    askEachTime: 'ROSI will ask where to save this download.',
    defaultFolder:
      'No download folder is set, so this download will save to your Downloads folder. Use Change… to pick another folder.',
    resolveFailed: (reason: string) =>
      `${UI_MESSAGES.options.failed(reason)} Download still checks these options when it starts.`,
    runtimeCheckFailed:
      'Could not check for Deno, so some YouTube downloads may fail. Open the install instructions, then restart ROSI to check again.',
  },
  wizard: {
    folderCancelled: 'No folder was chosen. Choose a folder or ask ROSI before each download.',
    folderFailed: 'ROSI could not open the folder picker. Try again or ask before each download.',
    saveFailed: 'ROSI could not save setup. Your choices are still here; try Finish again.',
    defaultsFailed: 'ROSI could not load default settings, so setup was not skipped. Try again.',
    denoMissing:
      'Deno is missing or older than 2.3.0. Some YouTube videos may not download until it is installed or updated.',
    denoChecking: 'Checking for Deno…',
    denoInstalling: 'Installing Deno. This may take a moment…',
    denoInstalled: 'Deno is installed. YouTube downloads are fully supported.',
    denoInstalledRestart: 'Deno is installed. Restart ROSI after setup to use it.',
    denoInstalledLater: 'Deno is installed. Restart ROSI to use it.',
    denoCancelled:
      'Deno installation was cancelled. You can install it later with the official instructions.',
    denoCheckFailed: 'Could not check for Deno. Open the official install instructions for help.',
    denoInstallFailed: (reason: string) => `Automatic install failed: ${reason}`,
    flatpakRuntime:
      'This Flatpak build includes its own JavaScript runtime. YouTube downloads are fully supported.',
    installInstructions: 'Open Install Instructions',
    installDeno: 'Install Deno',
    denoCheckUnavailableTitle: 'Deno Check Unavailable',
    later: 'Later',
  },
} as const;

export type EffectiveOptionsReadiness =
  | { state: 'profile-preview'; profile: DownloadProfile; audioFormat?: string }
  | { state: 'invalid-url' }
  | { state: 'batch' }
  | { state: 'destination' }
  | { state: 'formats' }
  | { state: 'playlist' }
  | { state: 'settings-saving' }
  | { state: 'settings-unsaved' }
  | { state: 'ready'; source: SubmissionFields; usesDefaultFolder: boolean }
  // "Ask every time" is on, but only Rust knows whether a format is still needed.
  | { state: 'ready'; source: SubmissionFields; askLocation: true };

type EffectiveOptionsRequestBuilder = () => EffectiveOptionsReadiness;

let requestBuilder: EffectiveOptionsRequestBuilder = () => ({
  state: 'profile-preview',
  profile: 'compatible',
});
let requestGeneration = 0;
let requestTimer: ReturnType<typeof setTimeout> | null = null;
let lastRequestKey: string | null = null;
// Readiness that the Download button hint explains, kept beside the summary state.
let lastReadiness: EffectiveOptionsReadiness | null = null;
let lastResolveError: string | null = null;
let runtimeCheckFailed = false;

function describeProfileOutput(profile: DownloadProfile, audioFormat?: string) {
  const description = UI_MESSAGES.options.profileDescriptions[profile];
  return typeof description === 'function' ? description(audioFormat || 'mp3') : description;
}

function setSummaryState(summary: HTMLElement, state: string, text: string, busy = false) {
  summary.dataset.state = state;
  summary.textContent = text;
  summary.setAttribute('aria-busy', String(busy));
}

type ReadinessHint = { text: string; tone: 'blocked' | 'error' | 'warning' | 'info' };

function currentReadinessHint(): ReadinessHint | null {
  const state = lastReadiness?.state;
  if (state === 'formats') return { text: UI_MESSAGES.readiness.formats, tone: 'blocked' };
  if (state === 'playlist') return { text: UI_MESSAGES.readiness.playlist, tone: 'blocked' };
  if (lastResolveError) {
    return { text: UI_MESSAGES.readiness.resolveFailed(lastResolveError), tone: 'error' };
  }
  if (runtimeCheckFailed)
    return { text: UI_MESSAGES.readiness.runtimeCheckFailed, tone: 'warning' };
  if (state === 'destination') return { text: UI_MESSAGES.readiness.askEachTime, tone: 'info' };
  if (lastReadiness && 'usesDefaultFolder' in lastReadiness && lastReadiness.usesDefaultFolder) {
    return { text: UI_MESSAGES.readiness.defaultFolder, tone: 'info' };
  }
  return null;
}

/** Keep the reason and next action next to the Download button, not only in the summary. */
function renderReadinessHint() {
  const hint = document.getElementById('downloadReadiness');
  if (!(hint instanceof HTMLElement)) return;
  const next = currentReadinessHint();
  // The region stays rendered so that text set later is announced. Empty text collapses it.
  hint.textContent = next?.text ?? '';
  if (next) hint.dataset.tone = next.tone;
  else delete hint.dataset.tone;
}

/** The Deno check runs once at startup; its outcome feeds the Download hint. */
export function setRuntimeCheckFailed(failed: boolean) {
  if (runtimeCheckFailed === failed) return;
  runtimeCheckFailed = failed;
  renderReadinessHint();
}

function formatResolvedOptions(options: DownloadRequestOptions) {
  const profile = options.profile ?? (options.audioOnly ? 'audio' : 'compatible');
  const details = [UI_MESSAGES.options.profiles[profile]];
  if (options.presetName) details.push(`Preset: ${options.presetName}`);
  if (options.videoFormat) details.push(`Video ${options.videoFormat}`);
  if (options.audioFormat) details.push(`Audio ${options.audioFormat}`);
  if (profile === 'audio' && options.audioOutputFormat) {
    details.push(options.audioOutputFormat.toUpperCase());
  }
  if (options.convertEnabled && options.convertFormat) {
    details.push(`Convert to ${options.convertFormat.toUpperCase()}`);
  }
  if (options.writeSubtitles) details.push('Subtitles');
  if (options.embedMetadata) details.push('Metadata');
  if (options.embedThumbnail) details.push('Thumbnail');
  if (options.sponsorblockRemove) details.push('SponsorBlock');
  if (options.playlist && options.playlist.mode !== 'current') {
    details.push(
      options.playlist.mode === 'all'
        ? 'Entire playlist'
        : `Playlist entries ${options.playlist.start ?? 1}–${options.playlist.end ?? 'last'}`
    );
  }
  return { profile, text: UI_MESSAGES.options.result(details.join(' · ')) };
}

export function configureEffectiveOptionsRequestBuilder(builder: EffectiveOptionsRequestBuilder) {
  requestBuilder = builder;
  lastRequestKey = null;
  refreshEffectiveOptionsSummary();
}

/**
 * Whether a save location must be chosen before a download. The profile preview
 * is built before a URL exists, so it reads the "Ask every time" control, which
 * mirrors settings.askDownloadLocation.
 */
function locationAskedFor(): boolean {
  const toggle = document.getElementById('askDownloadLocationToggle');
  return toggle instanceof HTMLInputElement && toggle.checked;
}

export function refreshEffectiveOptionsSummary(force = false) {
  const summary = document.getElementById('downloadOutputSummary');
  if (!(summary instanceof HTMLElement)) return;

  const readiness = requestBuilder();
  // The location flag is not part of the readiness object, so it joins the key here.
  const key =
    JSON.stringify(readiness) +
    (readiness.state === 'profile-preview' ? `|location:${locationAskedFor()}` : '');
  if (!force && key === lastRequestKey) return;
  lastRequestKey = key;
  requestGeneration += 1;
  const generation = requestGeneration;
  if (requestTimer) clearTimeout(requestTimer);
  requestTimer = null;
  delete summary.dataset.profile;
  lastReadiness = readiness;
  lastResolveError = null;
  renderReadinessHint();

  if (readiness.state !== 'ready') {
    const messages: Record<
      Exclude<EffectiveOptionsReadiness['state'], 'ready' | 'profile-preview'>,
      string
    > = {
      'invalid-url': UI_MESSAGES.options.invalidUrl,
      batch: UI_MESSAGES.options.batch,
      destination: UI_MESSAGES.options.destination,
      formats: UI_MESSAGES.options.formats,
      playlist: UI_MESSAGES.options.playlist,
      'settings-saving': UI_MESSAGES.options.settingsSaving,
      'settings-unsaved': UI_MESSAGES.options.settingsUnsaved,
    };
    const text =
      readiness.state === 'profile-preview'
        ? UI_MESSAGES.options.profilePreview(
            describeProfileOutput(readiness.profile, readiness.audioFormat),
            true,
            locationAskedFor()
          )
        : messages[readiness.state];
    setSummaryState(summary, readiness.state, text);
    return;
  }

  setSummaryState(summary, 'resolving', UI_MESSAGES.options.resolving, true);
  const fail = (reason: string) => {
    lastResolveError = reason;
    renderReadinessHint();
    setSummaryState(summary, 'error', UI_MESSAGES.options.failed(reason));
  };
  requestTimer = setTimeout(() => {
    requestTimer = null;
    if (JSON.stringify(requestBuilder()) !== key) {
      lastRequestKey = null;
      refreshEffectiveOptionsSummary();
      return;
    }
    void api.describeSubmission(readiness.source).then(
      (result) => {
        if (generation !== requestGeneration || !summary.isConnected) return;
        if (!result || result.ok !== true) {
          fail(result?.error?.message ?? 'Try again before downloading.');
          return;
        }
        const { request, needsFormat } = result.data;
        const formats = readiness.source.kind === 'fields' ? readiness.source.formats : null;
        const chosen = !!formats?.listed && !!(formats.video || formats.audio);
        const waiting = needsFormat && !chosen;
        if (waiting || 'askLocation' in readiness) {
          const state = waiting ? 'formats' : 'destination';
          lastReadiness = { state };
          renderReadinessHint();
          setSummaryState(summary, state, UI_MESSAGES.options[state]);
          return;
        }
        const resolved = formatResolvedOptions(request);
        summary.dataset.profile = resolved.profile;
        setSummaryState(summary, 'resolved', resolved.text);
      },
      (error: unknown) => {
        if (generation !== requestGeneration || !summary.isConnected) return;
        fail(error instanceof Error ? error.message : 'Try again before downloading.');
      }
    );
  }, 180);
}

/**
 * The toast for a refused submission: Rust's message, except that a settings
 * refusal keeps the save-error wording.
 */
export function refusalNotice(
  code: SubmissionRefusal,
  message: string
): { message: string; type: 'warning' | 'error' } {
  if (code === 'settings') {
    return { message: 'Could not save download settings. Please try again.', type: 'error' };
  }
  const fixable = ['empty', 'url', 'links', 'format', 'playlist', 'downloadRunning'];
  return { message, type: fixable.includes(code) ? 'warning' : 'error' };
}

// Modules are import-free IIFEs, so they read the same strings through this handle.
declare global {
  interface Window {
    rosiMessages?: typeof UI_MESSAGES;
  }
}
if (typeof window !== 'undefined') {
  window.rosiMessages = UI_MESSAGES;
}
