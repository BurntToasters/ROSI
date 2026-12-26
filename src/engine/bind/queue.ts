// Startup bindings for queue input and actions.
import { isMac } from '../core';
import { showModal } from '../overlays';
import {
  announceQueueAction,
  beginQueueAction,
  extractQueueLinks,
  queueController,
  queueMessageForCount,
  setQueueStatusMessage,
  submitQueueAdd,
  syncQueueActionBusyState,
} from '../queue-controller';
import { configureProgressPhases, showProgressBar } from '../progress';
import { refs } from '../refs';
import { settingsTicket } from '../settings-store';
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
      const submitted = queueUrlInput.value;
      if (!submitted.trim()) {
        const message = 'Enter one or more URLs, one per line.';
        setQueueStatusMessage(message);
        showToast(message, { type: 'warning' });
        return;
      }
      const added = await submitQueueAdd(submitted);
      if (added && queueUrlInput.value === submitted) queueUrlInput.value = '';
    });
  }

  if (startQueueBtn) {
    startQueueBtn.addEventListener('click', async () => {
      if (queueController.queueActionLocks > 0) return;
      // Rust starts only once every edit made up to this click is on disk.
      const ticket = settingsTicket();
      const beforeStart = queueController.revision;
      const endQueueAction = beginQueueAction();
      try {
        const result = await api.startQueue(ticket);
        if (result && result.ok) {
          // A very early pause can be delivered before the IPC reply.
          if (queueController.revision > beforeStart && queueController.pauseReason) return;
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
      const downloadRunning = queueController.running;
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
              try {
                const result = await api.clearQueue();
                if (result && result.ok) {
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
              try {
                const result = await api.cancelQueue();
                if (result && result.ok) {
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
                endQueueAction();
              }
            },
          },
        ],
      });
    });
  }
}
