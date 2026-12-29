// The one download the Download button or "Download again" submitted. Rust decides what
// happens to it; events count only while their request ID is the open one.
import type { ManualTerminal, SubmissionReply, SubmissionSource } from '../generated/ipc-types';
import { logError, setButtonIconLabel } from './core';
import { refreshEffectiveOptionsSummary, refusalNotice } from './messages';
import { capturePlaylistScope, markRefusedRange, showPlaylistScope } from './playlist';
import { getSelectedPreset } from './presets';
import {
  applyJobProgress,
  configureProgressPhases,
  downloadState,
  hideProgressBar,
  revealFileLocation,
  scheduleProgressHide,
  showProgressBar,
  showProgressComplete,
  showProgressFailed,
  updateProgressBar,
} from './progress';
import { queueController, showQueuedReply } from './queue-controller';
import { refs } from './refs';
import { settingsTicket } from './settings-store';
import { appendConsoleOutput, setButtonLoading, showToast } from './ui-helpers';
import {
  clearSubmittedUrl,
  showQueueRunningReason,
  syncPrimaryActionState,
  urlActionState,
} from './url-actions';
import { api } from '../api';

/**
 * What the Download button shows after a download. Label, icon, and click
 * handler live in one value so they always change together. A null handler
 * leaves the button disabled.
 */
export interface DownloadResultState {
  label: string;
  icon: string;
  onActivate: (() => void) | null;
}

/**
 * Submits one download and draws the reply. The button offers Cancel from the click,
 * and nothing else is submitted until this one ends.
 */
export async function submitManualDownload(source: SubmissionSource) {
  if (manualDownload.requestId !== null) return;
  const failure =
    source.kind === 'activity'
      ? {
          rejected: 'Could not start that download again.',
          thrown: 'Could not start that download again.',
        }
      : {
          rejected: 'Download request was rejected before starting.',
          thrown: 'An unexpected error occurred while starting the download. Please try again.',
        };
  const submitted = source.kind === 'fields' ? source.text : null;
  const generation = urlActionState.inputGeneration;
  const scope = capturePlaylistScope();
  // Taken before the first await, so it covers the edits made up to this click.
  const ticket = settingsTicket();
  const requestId = beginSubmission();
  let reply: SubmissionReply;
  try {
    const result = await api.submitDownload({ requestId, source, action: 'download', ticket });
    // Cancelled, or its completion came first: the reply changes nothing.
    if (manualDownload.requestId !== requestId) return;
    if (!result?.ok) {
      failSubmission(result?.error?.message || failure.rejected);
      return;
    }
    reply = result.data;
  } catch (error) {
    if (manualDownload.requestId !== requestId) return;
    logError('Unexpected error starting download', error);
    failSubmission(failure.thrown);
    return;
  }

  if (reply.status === 'started') {
    markSubmissionStarted();
    configureProgressPhases(reply.expectMerge, reply.expectConvert);
    return;
  }
  endSubmission();
  if (reply.status === 'queued') {
    // Rust read several links where the field looked like one.
    showQueuedReply(reply);
    if (submitted !== null) clearSubmittedUrl(submitted, generation);
  } else if (reply.status === 'refused') {
    if (reply.code === 'queueRunning') {
      showQueueRunningReason(reply.message);
      return;
    }
    if (reply.code === 'playlist') markRefusedRange(scope, reply.message);
    const notice = refusalNotice(reply.code, reply.message);
    showToast(notice.message, { type: notice.type });
  } else if (reply.reason === 'folder') {
    appendConsoleOutput(refs.outputEl, '⚠️ Download cancelled: No save location selected.');
  }
}

/** Opens a submission: the running button with Cancel. Returns its request ID. */
function beginSubmission(requestId: string = crypto.randomUUID()): string {
  const hadResult = manualDownload.downloadResult !== null;
  dropDownloadResult();
  manualDownload.requestId = requestId;
  manualDownload.started = false;
  // What the console holds now goes once the download starts. Later lines stay.
  manualDownload.consoleBeforeStart = Array.from(refs.outputEl?.childNodes ?? []);
  downloadState.isDownloading = true;
  const button = refs.downloadBtn;
  if (hadResult) {
    // The result button is still on screen. Put the idle Download button back first.
    setButtonLoading(button, false);
    syncPrimaryActionState();
  }
  setButtonLoading(button, true, () => cancelManualDownload(requestId));
  // A stale idle-state disabled class would hide the Cancel control.
  button?.classList.remove('is-disabled');
  return requestId;
}

/** The submission really started, so the console and progress bar are now its own. */
export function markSubmissionStarted() {
  if (manualDownload.started) return;
  manualDownload.started = true;
  manualDownload.consoleBeforeStart.splice(0).forEach((node) => node.remove());
  configureProgressPhases(false, false);
  showProgressBar('Starting download...');
}

function endSubmission() {
  manualDownload.requestId = null;
  manualDownload.started = false;
  manualDownload.consoleBeforeStart = [];
  downloadState.isDownloading = false;
  setButtonLoading(refs.downloadBtn, false);
  syncPrimaryActionState();
}

function failSubmission(message: string) {
  const { started } = manualDownload;
  endSubmission();
  if (started) hideProgressBar();
  showToast(message, { type: 'error' });
}

/** Stops the open submission, installed or not. Its later events count for nothing. */
export function cancelManualDownload(requestId: string) {
  if (manualDownload.requestId !== requestId) return;
  api.cancelDownload(undefined, requestId);
  const { started } = manualDownload;
  endSubmission();
  // A bar this submission did not open belongs to someone else.
  if (started) hideProgressBar();
}

/** Forget the result state and its timer. The button itself is not touched. */
function dropDownloadResult() {
  if (manualDownload.downloadResultTimer !== null) clearTimeout(manualDownload.downloadResultTimer);
  manualDownload.downloadResultTimer = null;
  manualDownload.downloadResult = null;
}

function applyDownloadResult(result: DownloadResultState) {
  const button = refs.downloadBtn;
  if (!button) return;
  setButtonIconLabel(button, result.icon, result.label);
  button.disabled = result.onActivate === null;
  button.classList.toggle('is-disabled', result.onActivate === null);
  button.onclick = result.onActivate;
}

// After a download the button briefly offers the result ("Open File
// Location" / "Download complete") until clearDownloadResult puts Download back.
function showDownloadResult(result: DownloadResultState, ms: number) {
  dropDownloadResult();
  manualDownload.downloadResult = result;
  manualDownload.downloadResultTimer = setTimeout(clearDownloadResult, ms);
  applyDownloadResult(result);
}

export function progressIsIdle() {
  return (
    !manualDownload.started &&
    !queueController.currentQueue.some((item) => item.status === 'downloading')
  );
}

/** Put the Download button back, click handler included. */
export function clearDownloadResult() {
  if (manualDownload.downloadResult === null) return;
  dropDownloadResult();
  setButtonLoading(refs.downloadBtn, false);
  syncPrimaryActionState();
}

let manualRevision = 0;
let lastFinishedSession = 0;

/** Subscribe first. A completion or idle arriving during the read takes
 * precedence over a delayed running snapshot of that same session. */
export async function restoreManualDownload() {
  try {
    const state = await api.getManualDownload();
    if (state.revision <= manualRevision || manualDownload.requestId !== null) return;
    manualRevision = state.revision;
    if (!state.requestId || !state.sessionId || state.sessionId <= lastFinishedSession) return;
    beginSubmission(state.requestId);
    markSubmissionStarted();
    configureProgressPhases(state.expectMerge, state.expectConvert);
    if (state.progress) applyJobProgress(state.progress);
  } catch (error) {
    logError('Could not restore the active download', error);
    showToast('Could not check for a running download. Reopen ROSI to retry.', { type: 'error' });
  }
}

export async function reconcileManualIdle(event: RosiJobProgressEvent) {
  if (!event.requestId || !event.sessionId) return;
  lastFinishedSession = Math.max(lastFinishedSession, event.sessionId);
  if (event.requestId !== manualDownload.requestId) return;
  try {
    const state = await api.getManualDownload();
    if (
      state.revision <= manualRevision ||
      state.sessionId !== event.sessionId ||
      state.completion?.requestId !== event.requestId ||
      manualDownload.requestId !== event.requestId
    )
      return;
    manualRevision = state.revision;
    handleManualDownloadCompletion(state.completion);
  } catch (error) {
    logError('Could not confirm the download outcome', error);
  }
}

export function handleManualDownloadCompletion(
  completion: RosiDownloadCompletion | ManualTerminal
) {
  if ('sessionId' in completion && completion.requestId && completion.sessionId) {
    lastFinishedSession = Math.max(lastFinishedSession, completion.sessionId);
  }
  if (manualDownload.requestId === null || completion.requestId !== manualDownload.requestId) {
    return;
  }
  // The completion can be the first word of this submission.
  markSubmissionStarted();
  endSubmission();
  if (!refs.downloadBtn) return;

  const outputPaths = 'outputPaths' in completion ? completion.outputPaths : null;
  const outputPath =
    completion.outputPath ??
    (outputPaths && outputPaths.length > 0 ? outputPaths[outputPaths.length - 1] : null) ??
    null;
  if (completion.outcome === 'success') {
    updateProgressBar(100, 'Complete!', '');
    showProgressComplete();

    if (outputPath) {
      showDownloadResult(
        {
          label: 'Open File Location',
          icon: 'folder-open',
          onActivate: () => {
            void revealFileLocation(outputPath);
          },
        },
        8000
      );
    } else {
      // No path to open, so this result only reports the outcome.
      showDownloadResult({ label: 'Download Complete', icon: 'check', onActivate: null }, 2500);
    }
  } else if (completion.outcome === 'failed') {
    showProgressFailed();
    offerPlaylistScope(completion);
  }
  scheduleProgressHide(progressIsIdle);
}

/**
 * The refusal asks for a playlist choice, and only a preview shows the controls.
 * The preview can fail where the download did not, so show them here as well.
 */
function offerPlaylistScope(completion: RosiDownloadCompletion | ManualTerminal) {
  const refused =
    'refusedPlaylist' in completion
      ? completion.refusedPlaylist
      : completion.playlistRefused
        ? completion.url
        : null;
  // The controls belong to the link in the field. It may be another one by now.
  if (!refused || refs.urlInput?.value.trim() !== refused) return;
  showPlaylistScope(null, getSelectedPreset()?.playlist);
  refreshEffectiveOptionsSummary();
}

// Owned by the renderer controller; set during startup and updated while it runs.
export const manualDownload: {
  // The open submission, or null. One at a time.
  requestId: string | null;
  // Rust started it, so the console and progress bar are its own.
  started: boolean;
  consoleBeforeStart: ChildNode[];
  downloadResult: DownloadResultState | null;
  downloadResultTimer: ReturnType<typeof setTimeout> | null;
} = {
  requestId: null,
  started: false,
  consoleBeforeStart: [],
  downloadResult: null,
  downloadResultTimer: null,
};
