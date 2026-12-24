// Startup bindings for queue input and actions.
import { isMac } from '../core';
import { showModal } from '../overlays';
import {
  addUrlsToQueue,
  announceQueueAction,
  beginQueueAction,
  extractQueueLinks,
  noteQueueStoppedByUser,
  queueController,
  undoQueueStoppedByUser,
  queueMessageForCount,
  setQueueStatusMessage,
  syncQueueActionBusyState,
} from '../queue-controller';
import { configureProgressPhases, showProgressBar } from '../progress';
import { refs } from '../refs';
import { capturePrivacyActionToken, persistSettings } from '../settings-store';
import { showToast } from '../ui-helpers';
import { api } from '../../api';

/** Queue input and queue action buttons. */
export function bindQueueControls() {
  const {
    addToQueueBtn,
    cancelQueueBtn,
    clearFinishedQueueBtn,
    clearQueueBtn,
    queueUrlInput,
    startQueueBtn,
  } = refs;
  refs.queueActionButtons = [
    addToQueueBtn,
    startQueueBtn,
    clearQueueBtn,
    clearFinishedQueueBtn,
    cancelQueueBtn,
  ].filter((button) => button instanceof HTMLButtonElement);
  syncQueueActionBusyState();

  if (addToQueueBtn && queueUrlInput) {
    // Allow Ctrl/Cmd+Enter to submit from the textarea (standard multi-line UX).
    queueUrlInput.addEventListener('keydown', (e) => {
      const modKey = isMac() ? e.metaKey : e.ctrlKey;
      if (modKey && e.key === 'Enter') {
        e.preventDefault();
        addToQueueBtn.click();
      }
    });

    // Accept drag-and-drop of URLs into the queue textarea.
    queueUrlInput.addEventListener('dragover', (e) => {
      e.preventDefault();
      queueUrlInput.classList.add('drag-over');
    });
    queueUrlInput.addEventListener('dragleave', () => {
      queueUrlInput.classList.remove('drag-over');
    });
    queueUrlInput.addEventListener('drop', async (e) => {
      const dragEvent = e as DragEvent;
      dragEvent.preventDefault();
      queueUrlInput.classList.remove('drag-over');
      // A busy queue disables the textarea, so a drop must not write into it.
      const busyMessage = 'Wait for the current queue action to finish, then drop the links again.';
      if (queueController.queueActionLocks > 0 || queueUrlInput.disabled) {
        showToast(busyMessage, { type: 'warning' });
        return;
      }
      const dt = dragEvent.dataTransfer;
      const text = dt ? dt.getData('text/uri-list') || dt.getData('text/plain') : '';
      const extracted = await extractQueueLinks(text);
      // The lock may have been taken while the links were read.
      if (queueController.queueActionLocks > 0 || queueUrlInput.disabled) {
        showToast(busyMessage, { type: 'warning' });
        return;
      }
      const urls = extracted.ok ? extracted.data.urls : [];
      const dropped = urls.length > 0 ? urls.join('\n') : '';
      if (dropped) {
        const existing = queueUrlInput.value.trim();
        queueUrlInput.value = existing ? `${existing}\n${dropped}` : dropped;
        queueUrlInput.dispatchEvent(new Event('input'));
      } else if (text.trim()) {
        showToast('Dropped content did not contain a valid http or https link.', {
          type: 'warning',
        });
      }
    });

    addToQueueBtn.addEventListener('click', async () => {
      if (queueController.queueActionLocks > 0) return;
      const privacyToken = capturePrivacyActionToken();
      const raw = queueUrlInput.value.trim();
      if (!raw) {
        const message = 'Enter one or more URLs, one per line.';
        setQueueStatusMessage(message);
        showToast(message, { type: 'warning' });
        return;
      }
      // Hold the queue lock while the backend splits the text, so a second click waits.
      const endQueueAction = beginQueueAction();
      let extracted: Awaited<ReturnType<typeof extractQueueLinks>>;
      try {
        extracted = await extractQueueLinks(raw);
      } finally {
        endQueueAction();
      }
      if (!extracted.ok) {
        const message = extracted.error.message;
        setQueueStatusMessage(message);
        showToast(message, { type: 'warning' });
        return;
      }
      const { urls, rejectedCount } = extracted.data;
      if (urls.length === 0) {
        const message = 'No valid http or https links were found.';
        setQueueStatusMessage(message);
        showToast(message, { type: 'warning' });
        return;
      }
      const added = await addUrlsToQueue(urls, rejectedCount, privacyToken);
      if (added) queueUrlInput.value = '';
    });
  }

  if (startQueueBtn) {
    startQueueBtn.addEventListener('click', async () => {
      if (queueController.queueActionLocks > 0) return;
      const privacyToken = capturePrivacyActionToken();
      const endQueueAction = beginQueueAction();
      try {
        // A queued run reads proxy, cookie, and download settings from disk.
        // Flush first and do not start when a privacy value was refused.
        const saved = await persistSettings({ immediate: true, privacyToken });
        if (!saved) {
          const message = 'Could not save download settings. Please try again.';
          setQueueStatusMessage(message);
          showToast(message, { type: 'error' });
          return;
        }
        const result = await api.startQueue();
        if (result && result.ok) {
          // The queue start reply carries no phase flags, and global settings may not
          // match the queued items. Show only the download phase until a job event
          // reports this session's merge and convert flags.
          configureProgressPhases(false, false);
          showProgressBar('Queue download...');
          announceQueueAction('Queue started processing.');
        } else {
          const message = result?.error?.message || 'Could not start the queue.';
          setQueueStatusMessage(message);
          showToast(message, { type: 'warning' });
        }
      } catch {
        const message = 'Could not start the queue.';
        setQueueStatusMessage(message);
        showToast(message, { type: 'warning' });
      } finally {
        endQueueAction();
      }
    });
  }

  if (clearQueueBtn) {
    clearQueueBtn.addEventListener('click', () => {
      if (queueController.queueActionLocks > 0) return;
      const downloadRunning = queueController.currentQueue.some(
        (item) => item.status === 'downloading'
      );
      showModal({
        title: 'Clear Queue',
        // The backend removes every item, including failed and cancelled ones.
        message: downloadRunning
          ? 'Remove every item from the queue? The current download will be stopped too.'
          : 'Remove every item from the queue?',
        buttons: [
          { label: 'Cancel' },
          {
            label: 'Clear',
            danger: true,
            action: async () => {
              const endQueueAction = beginQueueAction();
              noteQueueStoppedByUser();
              let stopped = false;
              try {
                const result = await api.clearQueue();
                if (result && result.ok) {
                  stopped = true;
                  announceQueueAction('Queue cleared.');
                } else {
                  const message = result?.error?.message || 'Could not clear the queue.';
                  setQueueStatusMessage(message);
                  showToast(message, { type: 'error' });
                }
              } catch {
                const message = 'Could not clear the queue.';
                setQueueStatusMessage(message);
                showToast(message, { type: 'error' });
              } finally {
                if (!stopped) undoQueueStoppedByUser();
                endQueueAction();
              }
            },
          },
        ],
      });
    });
  }

  if (clearFinishedQueueBtn) {
    clearFinishedQueueBtn.addEventListener('click', async () => {
      if (queueController.queueActionLocks > 0) return;
      const endQueueAction = beginQueueAction();
      try {
        const result = await api.clearFinishedQueue();
        if (result && result.ok) {
          announceQueueAction(
            queueMessageForCount(
              result.data.removed,
              'Removed 1 finished item.',
              'Removed {count} finished items.'
            )
          );
        } else {
          const message = result?.error?.message || 'Could not remove finished items.';
          setQueueStatusMessage(message);
          showToast(message, { type: 'error' });
        }
      } catch {
        const message = 'Could not remove finished items.';
        setQueueStatusMessage(message);
        showToast(message, { type: 'error' });
      } finally {
        endQueueAction();
      }
    });
  }

  if (cancelQueueBtn) {
    cancelQueueBtn.addEventListener('click', () => {
      if (queueController.queueActionLocks > 0) return;
      showModal({
        title: 'Cancel Queue',
        message: 'Stops the active download and marks every pending item as cancelled.',
        buttons: [
          { label: 'Keep Running' },
          {
            label: 'Cancel Queue',
            danger: true,
            action: async () => {
              const endQueueAction = beginQueueAction();
              noteQueueStoppedByUser();
              let stopped = false;
              try {
                const result = await api.cancelQueue();
                if (result && result.ok) {
                  stopped = true;
                  announceQueueAction('Queue cancelled.');
                } else {
                  const message = result?.error?.message || 'Could not cancel the queue.';
                  setQueueStatusMessage(message);
                  showToast(message, { type: 'error' });
                }
              } catch {
                const message = 'Could not cancel the queue.';
                setQueueStatusMessage(message);
                showToast(message, { type: 'error' });
              } finally {
                if (!stopped) undoQueueStoppedByUser();
                endQueueAction();
              }
            },
          },
        ],
      });
    });
  }
}
