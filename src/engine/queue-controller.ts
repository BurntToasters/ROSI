// Queue rendering, actions, and status messages.
import { RosiJobProgressEvent } from './core';
import { copyText } from '../modules/clipboard';
import { selectTab as selectDockTab } from '../modules/dock';
import {
  renderQueue as renderQueueRows,
  setQueueItemError,
  updateQueueItemProgress,
} from '../modules/queue';
import { refusalNotice } from './messages';
import { capturePlaylistScope, markRefusedRange } from './playlist';
import { readSubmissionSource } from './presets';
import { refs } from './refs';
import { settingsTicket } from './settings-store';
import { ToastType, showToast } from './ui-helpers';
import { api } from '../api';

let diagnosticsAttempt = 0;
let queueStatusRevision = 0;

/** Draws what a queue add did. */
export function showQueuedReply(reply: { added: number; skipped: number; rejected: number }) {
  const parts = [
    queueMessageForCount(
      reply.added,
      'Added 1 link to the queue.',
      'Added {count} links to the queue.'
    ),
  ];
  if (reply.skipped > 0) parts.push(`${reply.skipped} already queued.`);
  if (reply.rejected > 0) parts.push(`${reply.rejected} ignored as invalid.`);
  announceQueueAction(parts.join(' '));
  selectDockTab('queue');
}

/** Sends one queue add and draws the reply. True when the links were queued. */
export async function submitQueueAdd(text: string): Promise<boolean> {
  // The lock also stops a second click while this add is open.
  if (queueController.queueActionLocks > 0) return false;
  const source = readSubmissionSource(text);
  const scope = capturePlaylistScope();
  const ticket = settingsTicket();
  const endQueueAction = beginQueueAction();
  const report = (message: string, type: ToastType) => {
    setQueueStatusMessage(message);
    showToast(message, { type });
  };
  try {
    const result = await api.submitDownload({
      requestId: crypto.randomUUID(),
      source,
      action: 'queue',
      ticket,
    });
    if (!result?.ok) {
      report(result?.error?.message || 'Could not add links to the queue.', 'error');
      return false;
    }
    const reply = result.data;
    if (reply.status === 'queued') {
      showQueuedReply(reply);
      return true;
    }
    if (reply.status === 'refused') {
      if (reply.code === 'playlist') markRefusedRange(scope, reply.message);
      const notice = refusalNotice(reply.code, reply.message);
      report(notice.message, notice.type);
    } else if (reply.status === 'cancelled' && reply.reason === 'folder') {
      setQueueStatusMessage('Nothing was queued because no folder was chosen.');
    }
    return false;
  } catch {
    report('Could not add links to the queue.', 'error');
    return false;
  } finally {
    endQueueAction();
  }
}

/** Splits pasted or dropped text into queue links with the backend's URL rules. */
export async function extractQueueLinks(
  text: string
): Promise<RosiIpcResult<RosiExtractedQueueUrls>> {
  try {
    return await api.extractQueueUrls(text);
  } catch {
    return { ok: false, error: { code: 'INTERNAL_ERROR', message: 'Could not read the links.' } };
  }
}

/** The startup read and pushed snapshots use one revision sequence. The
 * runner is still active in the gap between two downloading rows. */
export function applyQueueSnapshot(snapshot: RosiQueueSnapshot) {
  if (snapshot.revision <= queueController.revision) return;
  queueController.revision = snapshot.revision;
  queueController.running = snapshot.running;
  const previous = queueController.pauseReason;
  queueController.pauseReason = snapshot.pauseReason;
  renderQueue(snapshot.items);
  if (previous !== snapshot.pauseReason) {
    if (snapshot.pauseReason) announceQueueAction(snapshot.pauseReason, 'warning');
    else if (previous) setQueueStatusMessage('');
  }
}

export function updateQueueButtonStates(queue: RosiQueueItem[]) {
  const hasPending = queue.some((item) => item.status === 'pending');
  const isRunning = queueController.running;
  if (refs.startQueueBtn) {
    // Starting while an item downloads would only queue a second runner.
    refs.startQueueBtn.disabled = queueController.queueActionLocks > 0 || !hasPending || isRunning;
  }
  if (refs.cancelQueueBtn) {
    refs.cancelQueueBtn.disabled = queueController.queueActionLocks > 0 || !isRunning;
  }
  if (refs.clearQueueBtn) {
    // Clear removes queued and completed items, so an empty queue has nothing to clear.
    refs.clearQueueBtn.disabled = queueController.queueActionLocks > 0 || queue.length === 0;
  }
  if (refs.clearFinishedQueueBtn) {
    refs.clearFinishedQueueBtn.disabled =
      queueController.queueActionLocks > 0 ||
      !queue.some((item) => ['completed', 'failed', 'cancelled'].includes(item.status));
  }
}

/** A row's inline action error. It applies only while the item keeps the status it had. */
interface QueueRowError {
  status: RosiQueueItem['status'];
  message: string;
}

function rowErrorFor(item: RosiQueueItem): string | null {
  const entry = queueController.rowErrors.get(item.id);
  return entry && entry.status === item.status ? entry.message : null;
}

function reportQueueRowError(id: string, message: string) {
  const item = queueController.currentQueue.find((candidate) => candidate.id === id);
  if (!item) return;
  queueController.rowErrors.set(id, { status: item.status, message });
  if (refs.queueList) setQueueItemError(refs.queueList, id, message);
}

function clearQueueRowError(id: string) {
  if (!queueController.rowErrors.delete(id)) return;
  if (refs.queueList) setQueueItemError(refs.queueList, id, null);
}

export function renderQueue(queue: RosiQueueItem[]) {
  queueController.currentQueue = queue;
  // A changed status also retires the old error, even if a retry later
  // returns to the same status.
  if (queueController.rowErrors.size) {
    const statuses = new Map(queue.map((item) => [item.id, item.status]));
    for (const [id, error] of queueController.rowErrors) {
      if (statuses.get(id) !== error.status) queueController.rowErrors.delete(id);
    }
  }
  updateQueueButtonStates(queue);
  // The panel input is disabled while an action holds the lock, so its focus waits
  // for the unlock in syncQueueActionBusyState.
  const panelFocusWanted = queueController.focusPanelOnRender;
  const panelLocked = queueController.queueActionLocks > 0;
  const focusApplied = renderQueueRows(
    queue,
    { queueList: refs.queueList, queueSection: refs.queueSection, queueCount: refs.queueCount },
    {
      focusQueueItemId: queueController.focusQueueItemId,
      focusQueueAction: queueController.focusQueueAction,
      focusPanelRequested: panelFocusWanted && !panelLocked,
      focusPanelControl: refs.queueUrlInput,
      retryQueueItem: async (id: string, entirePlaylist?: boolean) => {
        if (refuseDuringQueueAction()) return;
        queueController.focusQueueItemId = id;
        const endQueueAction = beginQueueAction();
        try {
          const needsFolder = queueController.currentQueue.find(
            (item) => item.id === id
          )?.needsFolder;
          const folder = needsFolder ? await api.selectDownloadLocation() : undefined;
          if (needsFolder && !folder) {
            queueController.focusQueueItemId = null;
            return;
          }
          const result = folder
            ? await api.retryQueueItem(id, folder)
            : entirePlaylist
              ? await api.retryQueueItem(id, undefined, true)
              : await api.retryQueueItem(id);
          if (!result || !result.ok) {
            queueController.focusQueueItemId = null;
            const message = result?.error?.message || 'Could not retry the queue item.';
            setQueueStatusMessage(message);
            showToast(message, { type: 'error' });
            reportQueueRowError(id, message);
          } else {
            clearQueueRowError(id);
            // A running queue picks the item up on its own; otherwise the
            // user still has to start it.
            announceQueueAction(
              queueController.running
                ? 'Queued the item again. It will run after the current download.'
                : 'Queued the item again. Start the queue to run it.'
            );
          }
        } catch {
          queueController.focusQueueItemId = null;
          const message = 'Could not retry the queue item.';
          setQueueStatusMessage(message);
          showToast(message, { type: 'error' });
          reportQueueRowError(id, message);
        } finally {
          endQueueAction();
        }
      },
      reorderQueueItem: async (id: string, direction: 'up' | 'down') => {
        if (refuseDuringQueueAction()) return;
        queueController.focusQueueItemId = id;
        const endQueueAction = beginQueueAction();
        try {
          const result = await api.reorderQueueItem({ id, direction });
          if (!result || !result.ok) {
            queueController.focusQueueItemId = null;
            const message = result?.error?.message || 'Could not reorder the queue item.';
            setQueueStatusMessage(message);
            reportQueueRowError(id, message);
          } else {
            clearQueueRowError(id);
            setQueueStatusMessage(`Moved item ${direction} in the queue.`);
          }
        } catch {
          queueController.focusQueueItemId = null;
          setQueueStatusMessage('Could not reorder the queue item.');
          reportQueueRowError(id, 'Could not reorder the queue item.');
        } finally {
          endQueueAction();
        }
      },
      copyDiagnostics: async (item: RosiQueueItem) => {
        const attempt = ++diagnosticsAttempt;
        const current = () => attempt === diagnosticsAttempt;
        setQueueStatusMessage('');
        const statusRevision = queueStatusRevision;
        // Not awaited here: copyText has to start its write inside the click.
        const report = (async () => {
          const reply = await api.queueItemReport(item.id);
          if (!current() || !reply?.ok) throw new Error('No current queue report.');
          return reply.data;
        })();
        const copied = await copyText(report, current);
        if (!current() || statusRevision !== queueStatusRevision) return;
        if (copied) {
          setQueueStatusMessage('Copied diagnostics to the clipboard.');
        } else {
          announceQueueAction('Could not copy diagnostics to the clipboard.', 'warning');
        }
      },
      openFileLocation: async (filePath: string, id: string) => {
        const message = 'Could not open that file location.';
        try {
          const result = await api.openFileLocation(filePath);
          if (!result || !result.ok) {
            const failure = result?.error?.message || message;
            showToast(failure, { type: 'warning' });
            reportQueueRowError(id, failure);
          } else {
            clearQueueRowError(id);
          }
        } catch {
          showToast(message, { type: 'warning' });
          reportQueueRowError(id, message);
        }
      },
      rowErrorFor,
      removeFromQueue: async (id: string) => {
        if (refuseDuringQueueAction()) return;
        // Focus moves to the Remove control of the next row, else the previous
        // row, else the queue panel's URL input. Downloading rows have no Remove.
        const queue = queueController.currentQueue;
        const removeIndex = queue.findIndex((item) => item.id === id);
        const hasRemove = (item: RosiQueueItem) => item.status !== 'downloading';
        const neighbour =
          removeIndex >= 0
            ? (queue.slice(removeIndex + 1).find(hasRemove) ??
              queue.slice(0, removeIndex).reverse().find(hasRemove) ??
              null)
            : null;
        queueController.focusQueueItemId = neighbour?.id ?? null;
        queueController.focusQueueAction = neighbour ? 'queue-item-remove' : null;
        queueController.focusPanelOnRender = neighbour === null;
        const endQueueAction = beginQueueAction();
        try {
          const result = await api.removeFromQueue(id);
          if (!result || !result.ok) {
            clearRemoveFocus();
            const message = result?.error?.message || 'Could not remove the queue item.';
            setQueueStatusMessage(message);
            showToast(message, { type: 'error' });
            reportQueueRowError(id, message);
          } else {
            setQueueStatusMessage('Removed item from the queue.');
          }
        } catch {
          clearRemoveFocus();
          const message = 'Could not remove the queue item.';
          setQueueStatusMessage(message);
          showToast(message, { type: 'error' });
          reportQueueRowError(id, message);
        } finally {
          endQueueAction();
        }
      },
    }
  );
  if (panelFocusWanted && panelLocked) {
    queueController.panelFocusPending = true;
    queueController.focusPanelOnRender = false;
  }
  // A pending target waits for a render that can show it. While an action holds the
  // lock, an unrelated update that does not apply it leaves it in place.
  if (focusApplied || queueController.queueActionLocks === 0) {
    queueController.focusQueueItemId = null;
    queueController.focusQueueAction = null;
    queueController.focusPanelOnRender = false;
  }
}

/**
 * Row actions wait for the queue action in flight, the same as the panel controls.
 * Returns true, after saying so, when the action must not start.
 */
function refuseDuringQueueAction(): boolean {
  if (queueController.queueActionLocks === 0) return false;
  setQueueStatusMessage('Wait for the current queue action to finish.');
  return true;
}

/** Drops a pending focus move after a removal failed, so it cannot apply later. */
function clearRemoveFocus() {
  queueController.focusQueueItemId = null;
  queueController.focusQueueAction = null;
  queueController.focusPanelOnRender = false;
  queueController.panelFocusPending = false;
}

/**
 * Attach transient per-item progress to the matching queue row. Progress is
 * never persisted; a later queue-update broadcast replaces it wholesale.
 */
export function applyQueueItemProgress(event: RosiJobProgressEvent) {
  if (!event.queueItemId) return;
  const target = queueController.currentQueue.find((item) => item.id === event.queueItemId);
  if (!target) return;
  if (event.phase === 'idle') {
    delete target.progress;
  } else {
    target.progress = event;
  }
  // Patch the single active row; only fall back to a full render if the row
  // is missing, so frequent progress ticks cannot steal focus.
  const patched = updateQueueItemProgress(target, {
    queueList: refs.queueList,
    queueSection: refs.queueSection,
    queueCount: refs.queueCount,
  });
  if (!patched) renderQueue(queueController.currentQueue);
}

export function setQueueStatusMessage(message: unknown) {
  queueStatusRevision++;
  const statusEl = refs.queueStatusMessage;
  if (!statusEl) return;
  if (queueController.queueStatusTimer) {
    clearTimeout(queueController.queueStatusTimer);
    queueController.queueStatusTimer = null;
  }

  const nextMessage =
    typeof message === 'string' ? message.trim() : message == null ? '' : String(message).trim();
  statusEl.textContent = '';

  if (!nextMessage) return;

  queueController.queueStatusTimer = setTimeout(() => {
    statusEl.textContent = nextMessage;
    queueController.queueStatusTimer = null;
  }, 0);
}

export function queueMessageForCount(count: number, singular: string, plural: string) {
  return count === 1 ? singular : plural.replace('{count}', String(count));
}

export function announceQueueAction(message: string, toastType?: ToastType) {
  setQueueStatusMessage(message);
  if (toastType === 'error' || toastType === 'warning') {
    showToast(message, { type: toastType });
  }
}

export function syncQueueActionBusyState() {
  const isBusy = queueController.queueActionLocks > 0;
  refs.queueActionButtons.forEach((button) => {
    button.setAttribute('aria-busy', String(isBusy));
  });
  if (refs.addToQueueBtn) refs.addToQueueBtn.disabled = isBusy;
  updateQueueButtonStates(queueController.currentQueue);
  if (refs.queueUrlInput) {
    refs.queueUrlInput.disabled = isBusy;
  }
  if (refs.queueSection) {
    refs.queueSection.setAttribute('aria-busy', String(isBusy));
  }
  // Focus can land on the input only once it is enabled, so apply a deferred move now.
  if (!isBusy && queueController.panelFocusPending) {
    queueController.panelFocusPending = false;
    refs.queueUrlInput?.focus();
  }
}

export function beginQueueAction() {
  queueController.queueActionLocks += 1;
  syncQueueActionBusyState();
  return () => {
    queueController.queueActionLocks = Math.max(0, queueController.queueActionLocks - 1);
    syncQueueActionBusyState();
  };
}

// Owned by the renderer controller; set during startup and updated while it runs.
export const queueController: {
  focusQueueItemId: string | null;
  // The action to focus in the focused row; null takes the first enabled control.
  focusQueueAction: string | null;
  // Set when a removal left no row to focus, so the queue panel control takes focus.
  focusPanelOnRender: boolean;
  // A panel focus that was due while the action lock disabled the input. Applied on unlock.
  panelFocusPending: boolean;
  currentQueue: RosiQueueItem[];
  running: boolean;
  revision: number;
  pauseReason: string | null;
  queueStatusTimer: ReturnType<typeof setTimeout> | null;
  queueActionLocks: number;
  rowErrors: Map<string, QueueRowError>;
} = {
  focusQueueItemId: null,
  focusQueueAction: null,
  focusPanelOnRender: false,
  panelFocusPending: false,
  currentQueue: [],
  running: false,
  revision: -1,
  pauseReason: null,
  queueStatusTimer: null,
  queueActionLocks: 0,
  rowErrors: new Map(),
};
