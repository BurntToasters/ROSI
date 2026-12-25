// Startup bindings for backend events.
import { noteActivityUpdate } from './activity';
import { acceptActivityRevision } from '../../modules/activity';
import {
  handleManualDownloadCompletion,
  manualDownload,
  markSubmissionStarted,
  progressIsIdle,
} from '../manual-download';
import { currentModalData, showLicenses } from '../overlays';
import { applyJobProgress, scheduleProgressHide, showProgressBar } from '../progress';
import { applyQueueItemProgress, renderQueue } from '../queue-controller';
import { refs } from '../refs';
import { expectImportedSettings, receiveSettingsSnapshot } from '../settings-store';
import { appendConsoleOutput, toggleSidebar } from '../ui-helpers';
import { checkForUpdates, notifyUpdateChannelChanged } from '../updater-ui';
import { isStoreBuild } from '../core';
import { api } from '../../api';

// A visible prompt or the setup wizard must stay on top: menu actions cannot open
// the settings sidebar over them.
function isSidebarOpenBlocked(): boolean {
  return (
    currentModalData !== null ||
    document.getElementById('setup-wizard')?.classList.contains('active') === true
  );
}

/** Backend events: progress, completion, queue, activity, and menu actions. */
export function bindBackendEvents() {
  const { activityPanel, ipcCleanupFunctions, outputEl } = refs;
  // Newest queue revision rendered so far. Snapshots older than it are dropped.
  let latestQueueRevision = 0;
  // Queue snapshots received so far. The startup read carries no revision, so
  // it is applied only if no snapshot arrived while it was in flight.
  let queueSnapshotsSeen = 0;
  ipcCleanupFunctions.push(
    api.onProgress((message) => {
      if (!outputEl) return;
      appendConsoleOutput(outputEl, message);
    })
  );

  ipcCleanupFunctions.push(
    api.onJobProgress((event) => {
      if (event.queueItemId) {
        // A manual download holds the slot, so a queue event now is a stale one.
        if (manualDownload.started) return;
      } else {
        const open = manualDownload.requestId;
        if (open === null || event.requestId !== open || event.phase === 'idle') return;
        markSubmissionStarted();
      }
      const container = document.getElementById('progress-container');
      if (container && !container.classList.contains('visible') && event.phase !== 'idle') {
        showProgressBar(event.status);
      }
      applyQueueItemProgress(event);
      if (event.phase === 'idle') {
        if (event.queueItemId) scheduleProgressHide(progressIsIdle);
        return;
      }
      applyJobProgress(event);
    })
  );

  ipcCleanupFunctions.push(
    api.onMenuAction((action) => {
      if (action === 'check-for-updates') {
        void checkForUpdates();
        return;
      }
      if (action === 'open-settings') {
        const sidebar = document.getElementById('sidebar');
        if (sidebar && !sidebar.classList.contains('open') && !isSidebarOpenBlocked()) {
          toggleSidebar();
        }
        return;
      }
      if (action === 'toggle-sidebar') {
        // Closing an open sidebar is always allowed; only opening waits for the
        // prompt or setup wizard to be dismissed.
        const sidebar = document.getElementById('sidebar');
        if (sidebar?.classList.contains('open') || !isSidebarOpenBlocked()) {
          toggleSidebar();
        }
        return;
      }
      if (action === 'show-licenses') {
        showLicenses();
      }
    })
  );

  ipcCleanupFunctions.push(
    api.onComplete((statusMessage) => {
      if (outputEl) appendConsoleOutput(outputEl, statusMessage);
    })
  );

  ipcCleanupFunctions.push(
    api.onDownloadComplete((completion) => {
      handleManualDownloadCompletion(completion);
    })
  );

  ipcCleanupFunctions.push(
    api.onDownloadActivityUpdate((snapshot) => {
      noteActivityUpdate();
      if (!acceptActivityRevision(snapshot.revision)) return;
      activityPanel?.setRows(snapshot.rows);
    })
  );

  ipcCleanupFunctions.push(
    api.onQueueUpdate((snapshot) => {
      // The coordinator always publishes a revisioned snapshot.
      if (snapshot.revision < latestQueueRevision) return;
      latestQueueRevision = snapshot.revision;
      queueSnapshotsSeen += 1;
      renderQueue(snapshot.items);
    })
  );

  ipcCleanupFunctions.push(api.onSettingsChanged(receiveSettingsSnapshot));

  // Rust saves an imported channel without telling the updater. Only an import is
  // announced here: notifying on every snapshot could echo the updater's own writes.
  ipcCleanupFunctions.push(
    api.onSettingsImported((imported) => {
      // Rust sends the imported snapshot before this event.
      expectImportedSettings(false);
      if (!isStoreBuild()) {
        notifyUpdateChannelChanged(imported.updateChannel ?? 'auto');
      }
    })
  );

  const snapshotsBeforeRead = queueSnapshotsSeen;
  api
    .getQueue()
    .then((queue) => {
      if (queueSnapshotsSeen === snapshotsBeforeRead) renderQueue(queue);
    })
    .catch(() => {});
}
