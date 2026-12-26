// Update banner, update dialogs, and updater event wiring. The Rust updater
// (src-tauri/src/updater.rs) decides every transition; this module draws them
// and calls the updater commands. Failure modes: e2e/v5-fixes/updater-engine/failure-modes.md
// and e2e/v5-fixes/ui-polish/beta4-renderer.failure-modes.md.
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import { call, fire } from '../commands';
import type {
  CheckOrigin,
  SettingsTicket,
  UpdaterProgressEvent,
  UpdaterStatusEvent,
} from '../generated/ipc-types';
import { isStoreBuild, logError } from './core';
import { formatUpdateProgressInfo } from '../modules/updates';
import { currentModalData, modalQueue, retireModal, showModal } from './overlays';
import { duringSettingsHandoff } from './lifecycle';
import { formatBytes } from './progress';
import { openExternalLink, setButtonLoading, showToast } from './ui-helpers';

// The public ROSI website, the same host as the website and support links.
const ROSI_WEBSITE_URL = 'https://rosie.run';

// Native (src-tauri/src/updater.rs) bounds one whole check, including the
// explicit-target retry, the no-update second lookup and the compact fallback,
// to 90 s. This timer is only a failsafe above that bound: it must not report
// a timeout while native is still trying. Every manual `checking` event
// re-arms it, so a recheck near the bound gets its own window.
const MANUAL_CHECK_TIMEOUT_MS = 105_000;

// True while the user's Check button waits for its result. Only the Check
// button sets it, and only a manual-origin event from Rust clears it.
export let isManualUpdateCheck = false;
export let updateCheckTimeout: ReturnType<typeof setTimeout> | null = null;
export let updateCheckBtnRef: HTMLButtonElement | null = null;

// The accepted manual check's identity. A command reply or event from an
// older invocation must not settle a newer check.
let manualCheckEpoch = 0;
// Set by this manual check's own `checking` event. `downloaded` carries no
// origin, so it may only settle a check that announced itself first.
let manualCheckAnnounced = false;

function armManualCheckTimeout() {
  if (!isManualUpdateCheck) return;
  if (updateCheckTimeout) clearTimeout(updateCheckTimeout);
  const epoch = manualCheckEpoch;
  updateCheckTimeout = setTimeout(() => {
    if (!isManualUpdateCheck || manualCheckEpoch !== epoch) return;
    finishManualUpdateCheck();
    showModal({
      title: 'Update Check Timed Out',
      message: 'Checking for updates took too long. Please try again later.',
      buttons: [{ label: 'OK', primary: true }],
      priority: true,
    });
  }, MANUAL_CHECK_TIMEOUT_MS);
}

export function finishManualUpdateCheck() {
  isManualUpdateCheck = false;
  manualCheckAnnounced = false;
  manualCheckEpoch += 1;
  if (updateCheckTimeout) {
    clearTimeout(updateCheckTimeout);
    updateCheckTimeout = null;
  }
  if (updateCheckBtnRef) {
    setButtonLoading(updateCheckBtnRef, false);
    updateCheckBtnRef = null;
  }
}

export async function checkForUpdates() {
  if (isStoreBuild()) {
    showModal({
      title: 'Microsoft Store Version',
      message:
        'Updates for the Microsoft Store version are managed through the Microsoft Store app.',
      buttons: [
        {
          label: 'Open Store',
          primary: true,
          action: () => {
            void openExternalLink(
              'ms-windows-store://pdp/?ProductId=9P4Q134B2JW3',
              'the Microsoft Store'
            );
          },
        },
        { label: 'OK' },
      ],
    });
    return;
  }

  // The updater refuses a check during a download with no status event, so the
  // user is told here instead of waiting for the timeout below.
  if (isUpdateDownloadActive()) {
    showToast('An update is already downloading.', { type: 'info' });
    return;
  }

  if (isManualUpdateCheck) return;

  isManualUpdateCheck = true;
  manualCheckAnnounced = false;
  const epoch = ++manualCheckEpoch;
  const checkBtn = document.getElementById('checkUpdateBtn') as HTMLButtonElement | null;
  updateCheckBtnRef = checkBtn;
  if (checkBtn) {
    setButtonLoading(checkBtn, true);
  }
  armManualCheckTimeout();

  try {
    // Null means the check started; its result arrives as a manual-origin
    // updater-status event. A refusal is returned, never silently dropped.
    const refusal = await call('check_for_updates', { manual: true });
    // A newer check owns the spinner now; this reply must not settle it.
    if (!isManualUpdateCheck || manualCheckEpoch !== epoch) return;

    if (refusal?.reason === 'busy') {
      // Installing or downloading: the check is refused at once, so no spinner or timeout.
      finishManualUpdateCheck();
      showToast(refusal.message, { type: 'info' });
      return;
    }

    if (refusal?.reason === 'dev-mode') {
      finishManualUpdateCheck();
      showModal({
        title: 'Development Mode',
        message:
          'Update checking is not available when running in development mode.\n\nBuild and package the app to test auto-updates.',
        buttons: [{ label: 'OK', primary: true }],
        priority: true,
      });
      return;
    }

    if (refusal) {
      finishManualUpdateCheck();
      showModal({
        title: 'Update Check Failed',
        message: `Could not check for updates.\n\nError: ${refusal.message}`,
        buttons: [{ label: 'OK', primary: true }],
        priority: true,
      });
    }
  } catch {
    if (!isManualUpdateCheck || manualCheckEpoch !== epoch) return;
    finishManualUpdateCheck();
    showModal({
      title: 'Update Check Failed',
      message: 'Could not check for updates. Please try again later.',
      buttons: [{ label: 'OK', primary: true }],
      priority: true,
    });
  }
}

/** The origin Rust attaches to an event; downloads and cancels carry none. */
function eventOrigin(data: UpdaterStatusEvent): CheckOrigin | null {
  return 'origin' in data ? (data.origin ?? null) : null;
}

/** The channel changed; Rust saves it and revalidates the update identity. */
export function notifyUpdateChannelChanged(channel: 'auto' | 'stable' | 'beta'): void {
  fire('set_update_channel', { channel });
}

export let updaterCleanupFunctions: Array<() => void> = [];
export let updaterCandidateId: number | null = null;

/** A hidden banner is off screen, so its controls must leave the Tab order too. */
function setBannerInert(banner: HTMLElement, isInert: boolean) {
  if ('inert' in banner) {
    (banner as HTMLElement & { inert: boolean }).inert = isInert;
  }
}

// True from the Download & Install click until the banner hides, the same window
// the banner shows. The Rust updater is busy for this span.
let updateDownloadActive = false;

// True from the Restart Now install dispatch until that command returns. A
// manual check accepted in that window is settled by Rust before its generation
// is fenced; the install owns the UI, so its busy outcome must not add a prompt.
let updateInstallActive = false;

/** Whether an update download is running, so checks and restarts must wait or ask. */
export function isUpdateDownloadActive(): boolean {
  return updateDownloadActive;
}

// The pulse that shows an unknown download size. Web Animations keep it here, so
// no stylesheet rule is needed for it. They also bypass the reduced-motion CSS
// rule, so the pulse is skipped while the user asks for less motion.
let indeterminateAnimation: Animation | null = null;

// Watch motion changes while progress is indeterminate, including stalled transfers.
let reducedMotionQuery: MediaQueryList | null = null;
let indeterminateBar: HTMLElement | null = null;

/** Applies the watched preference to an already-indeterminate bar. */
function applyIndeterminatePulse(bar: HTMLElement) {
  if (reducedMotionQuery?.matches) {
    // A static full-width bar: no animation, and no opacity left behind.
    indeterminateAnimation?.cancel();
    indeterminateAnimation = null;
    bar.style.opacity = '';
  } else if (!indeterminateAnimation && typeof bar.animate === 'function') {
    indeterminateAnimation = bar.animate([{ opacity: 0.35 }, { opacity: 1 }, { opacity: 0.35 }], {
      duration: 1500,
      iterations: Infinity,
      easing: 'ease-in-out',
    });
  }
}

/** The stable listener for the one watched list; also guards stale callbacks. */
function handleReducedMotionChange() {
  if (indeterminateBar) applyIndeterminatePulse(indeterminateBar);
}

/** Stops following changes without touching the bar. */
function stopIndeterminateMotionWatch() {
  indeterminateBar = null;
  reducedMotionQuery?.removeEventListener('change', handleReducedMotionChange);
  reducedMotionQuery = null;
}

/** Pulses the banner bar while the size is unknown: full width, no value. */
function setBannerIndeterminate(
  bar: HTMLElement | null,
  wrapper: HTMLElement | null,
  indeterminate: boolean
) {
  if (indeterminate) {
    if (bar) {
      bar.style.width = '100%';
      if (!reducedMotionQuery && typeof window.matchMedia === 'function') {
        reducedMotionQuery = window.matchMedia('(prefers-reduced-motion: reduce)');
        reducedMotionQuery.addEventListener('change', handleReducedMotionChange);
      }
      indeterminateBar = bar;
      applyIndeterminatePulse(bar);
    }
    wrapper?.removeAttribute('aria-valuenow');
    return;
  }
  stopIndeterminateMotionWatch();
  indeterminateAnimation?.cancel();
  indeterminateAnimation = null;
  if (bar) bar.style.opacity = '';
}

export function showUpdateBanner() {
  const banner = document.getElementById('update-banner');
  const bar = document.getElementById('update-banner-bar') as HTMLElement | null;
  const progressWrapper = document.getElementById('update-banner-progress');
  const info = document.getElementById('update-banner-info');
  const text = document.getElementById('update-banner-text');
  updateDownloadActive = true;
  // The size is unknown until the first progress event, so the bar pulses.
  setBannerIndeterminate(bar, progressWrapper, true);
  progressWrapper?.removeAttribute('aria-valuetext');
  if (info) info.textContent = '';
  if (text) text.textContent = 'Downloading update…';
  if (banner) {
    setBannerInert(banner, false);
    banner.classList.add('active');
    banner.setAttribute('aria-busy', 'true');
  }
}

export function hideUpdateBanner() {
  updateDownloadActive = false;
  setBannerIndeterminate(null, null, false);
  const banner = document.getElementById('update-banner');
  if (banner) {
    banner.classList.remove('active');
    banner.setAttribute('aria-busy', 'false');
    setBannerInert(banner, true);
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Shows the "Update Error" prompt. A failed download arrives twice, as an error
 * status event and as the command result, so an identical prompt that is
 * already shown or queued is not repeated.
 */
function showUpdateError(message: string) {
  const text = `An error occurred while checking or installing the update:\n${message}\n\nYou can download the latest version from ${ROSI_WEBSITE_URL}.`;
  const alreadyShown = [currentModalData, ...modalQueue].some(
    (data) => data?.title === 'Update Error' && data.message === text
  );
  if (alreadyShown) return;
  showModal({
    title: 'Update Error',
    message: text,
    // OK stays first: the dismiss helpers in the tests click the first button.
    buttons: [
      { label: 'OK', primary: true },
      {
        label: 'Get Latest Version',
        action: () => {
          void openExternalLink(ROSI_WEBSITE_URL, 'the ROSI website');
        },
      },
    ],
    priority: true,
  });
}

export function showRestartFailure(error: unknown) {
  const detail = error instanceof Error ? error.message : String(error);
  showModal({
    title: 'Could Not Restart ROSI',
    message: `ROSI could not complete the restart safely, so the app remains open.\n\n${detail}`,
    buttons: [{ label: 'OK', primary: true }],
    priority: true,
  });
}

// Flatpak builds open the release page instead of downloading. The version
// comes from the update feed, so it is encoded before it enters the URL.
export function releasePageUrl(version: string): string {
  return `https://github.com/BurntToasters/ROSI/releases/tag/v${encodeURIComponent(version)}`;
}

/** Register cleanup now and resolve only once native has installed the listener. */
function subscribe<T>(event: string, handler: (payload: T) => void): Promise<void> {
  let disposed = false;
  let stop: UnlistenFn | null = null;
  updaterCleanupFunctions.push(() => {
    disposed = true;
    stop?.();
    stop = null;
  });
  return listen<T>(event, (message) => {
    if (!disposed) handler(message.payload);
  }).then((unlisten) => {
    if (disposed) unlisten();
    else stop = unlisten;
  });
}

export function setupAutoUpdater(flushSettingsBeforeRestart: () => Promise<SettingsTicket | null>) {
  let generation: number | undefined;
  let restoredOrSuperseded = false;
  let latestProgress: UpdaterProgressEvent | null = null;
  const cancelBtn = document.getElementById('update-banner-cancel');
  const cancel = () => {
    if (updaterCandidateId === null || !updateDownloadActive) return;
    fire('cancel_update_download', { candidateId: updaterCandidateId, generation });
  };
  cancelBtn?.addEventListener('click', cancel);
  updaterCleanupFunctions.push(() => {
    restoredOrSuperseded = true;
    cancelBtn?.removeEventListener('click', cancel);
  });

  // Each ready prompt has its own identity. Native reuses a downloaded
  // candidate id for the same pending update (`decide` re-emits `downloaded`
  // with the pending sequence, updater.rs:533,555), so the id alone cannot tell
  // a reissued prompt from the retired one whose Restart Now flush is still
  // pending. Every new prompt supersedes the previous identity, even when the
  // candidate id is the same.
  let currentReadyPrompt = 0;

  // Built in one place so a failed restart flush can offer the same prompt again.
  function showUpdateReadyPrompt(candidateId: number, version: string) {
    const promptId = ++currentReadyPrompt;
    // The candidate fence alone is not enough: a reissued `downloaded` restores
    // the same id, so the prompt identity is checked with it at every step.
    const isCurrentPrompt = () =>
      currentReadyPrompt === promptId && updaterCandidateId === candidateId;
    showModal({
      title: 'Update Ready!',
      key: 'updater-downloaded',
      message: `Version ${version} has been downloaded.\n\nSelect Restart Now to install it. If you quit instead, ROSI downloads it again next time.`,
      buttons: [
        {
          label: 'Restart Now',
          primary: true,
          action: async () => {
            if (!isCurrentPrompt()) return;
            try {
              const ticket = await flushSettingsBeforeRestart();
              if (ticket) {
                // The flush waits on the settings save. A manual check or a
                // reissued `downloaded` event can retire this prompt meanwhile;
                // installing it after that would bind the retired identity
                // (possibly reused by the newer prompt) to the newer state.
                if (!isCurrentPrompt()) return;
                updateInstallActive = true;
                try {
                  await duringSettingsHandoff(() =>
                    call('install_update', { candidateId, ticket })
                  );
                } finally {
                  updateInstallActive = false;
                }
              } else if (isCurrentPrompt()) {
                // Keep Downloading or a failed save closed the prompt. Offer it
                // again, unless a newer status replaced this prompt meanwhile.
                showUpdateReadyPrompt(candidateId, version);
              }
            } catch (error) {
              // A failure for a prompt that a newer status retired must not
              // reopen an error over the state that replaced it.
              if (!isCurrentPrompt()) return;
              hideUpdateBanner();
              showUpdateError(errorMessage(error));
            }
          },
        },
        { label: 'Later' },
      ],
      priority: true,
    });
  }

  const statusReady = subscribe<UpdaterStatusEvent>('updater-status', (data) => {
    // A status delivered while the initial read is in flight owns the UI.
    restoredOrSuperseded = true;
    // Only a manual-origin result settles the user's Check button. A background
    // or startup result never consumes it. A downloaded event has no origin,
    // so it settles only after this manual check's own `checking` event:
    // an older download must not end a newer wait. Every manual `checking`
    // event re-arms the failsafe, including a background check that adopted
    // the manual origin.
    const isManualEvent = eventOrigin(data) === 'manual';
    if (isManualEvent && data.status === 'checking' && isManualUpdateCheck) {
      manualCheckAnnounced = true;
      armManualCheckTimeout();
    }
    // A terminal event settles only the check whose `checking` event arrived
    // first. An older manual or downloaded event cannot end a newer wait.
    const settlesManualCheck =
      isManualUpdateCheck &&
      manualCheckAnnounced &&
      data.status !== 'checking' &&
      (isManualEvent || data.status === 'downloaded');
    if (settlesManualCheck) {
      finishManualUpdateCheck();
    }

    switch (data.status) {
      case 'checking':
        // A check accepted just before a download or install began is
        // superseded by that action, so it must not forget the candidate the
        // action owns. The busy outcome below leaves that action's UI alone.
        if (!updateDownloadActive && !updateInstallActive) {
          updaterCandidateId = null;
        }
        retireModal('updater-candidate');
        retireModal('updater-downloaded');
        break;

      case 'available': {
        const candidateId = data.candidateId;
        updaterCandidateId = candidateId;
        retireModal('updater-candidate');
        retireModal('updater-downloaded');
        hideUpdateBanner();
        const version = data.version;
        const isBetaUpdate = data.isBeta;
        if (data.manualInstall) {
          showModal({
            title: isBetaUpdate ? 'Beta Update Available!' : 'Update Available!',
            key: 'updater-candidate',
            message: `${isBetaUpdate ? 'A new beta version' : 'A new version'} (v${version}) of ROSI is available!\n\nFlatpak builds cannot be updated inside the app. Open the release page to download and reinstall it.`,
            priority: isManualEvent,
            buttons: [
              {
                label: 'Open Release Page',
                primary: true,
                action: () => {
                  if (updaterCandidateId !== candidateId) return;
                  void openExternalLink(releasePageUrl(version), 'the release page');
                },
              },
              { label: 'Later' },
            ],
          });
          break;
        }
        showModal({
          title: isBetaUpdate ? 'Beta Update Available!' : 'Update Available!',
          key: 'updater-candidate',
          message: isBetaUpdate
            ? `A new beta version (v${version}) of ROSI is available!\n\nWould you like to download and install it?`
            : `A new version (v${version}) of ROSI is available!\n\nWould you like to download and install it?`,
          priority: isManualEvent,
          buttons: [
            {
              label: 'Download & Install',
              primary: true,
              action: async () => {
                if (updaterCandidateId !== candidateId) return;
                generation = undefined;
                showUpdateBanner();
                try {
                  const result = await call('download_update', { candidateId });
                  // A status event for a newer candidate, a check, or a cancel already
                  // changed the UI; a late settlement for this candidate must not add to it.
                  if (updaterCandidateId !== candidateId) return;
                  if (result.cancelled) {
                    // The cancelled status event owns the message.
                    hideUpdateBanner();
                  } else if (!result.success) {
                    // Covers a refused download, which arrives without a status event.
                    hideUpdateBanner();
                    showUpdateError(result.error ?? 'The update could not be downloaded.');
                  }
                } catch (error) {
                  if (updaterCandidateId !== candidateId) return;
                  hideUpdateBanner();
                  showUpdateError(errorMessage(error));
                }
              },
            },
            { label: 'Later' },
          ],
        });
        break;
      }

      case 'not-available':
        updaterCandidateId = null;
        retireModal('updater-candidate');
        retireModal('updater-downloaded');
        hideUpdateBanner();
        if (isManualEvent) {
          showModal({
            title: 'ROSI Is Up to Date!',
            message: `You are running the latest version (v${data.version}).`,
            buttons: [{ label: 'OK', primary: true }],
            priority: true,
          });
        }
        break;

      case 'error':
        // A manual check accepted just before a download or install began is
        // settled by Rust before its generation is fenced. That action owns
        // the UI, so its busy outcome must not close the banner or open an
        // error prompt for the check it superseded.
        if (
          isManualEvent &&
          data.kind === 'feed' &&
          (updateDownloadActive || updateInstallActive)
        ) {
          break;
        }
        updaterCandidateId = null;
        retireModal('updater-candidate');
        retireModal('updater-downloaded');
        hideUpdateBanner();
        if (data.kind === 'feed' && !isManualEvent) break;
        showUpdateError(data.message);
        break;

      case 'cancelled':
        updaterCandidateId = null;
        retireModal('updater-candidate');
        retireModal('updater-downloaded');
        hideUpdateBanner();
        showToast('The update download was cancelled.', { type: 'info' });
        break;

      case 'downloaded': {
        const candidateId = data.candidateId;
        updaterCandidateId = candidateId;
        retireModal('updater-candidate');
        retireModal('updater-downloaded');
        hideUpdateBanner();
        showUpdateReadyPrompt(candidateId, data.version);
        break;
      }
    }
  });

  function renderProgress(data: UpdaterProgressEvent) {
    const progressBar = document.getElementById('update-banner-bar') as HTMLElement | null;
    const progressWrapper = document.getElementById('update-banner-progress');
    const progressInfo = document.getElementById('update-banner-info');

    if (data.total > 0) {
      // The total is known: a determinate bar, as before.
      setBannerIndeterminate(progressBar, progressWrapper, false);
      if (progressBar) {
        progressBar.style.width = `${data.percent}%`;
      }
      if (progressWrapper) {
        progressWrapper.setAttribute('aria-valuenow', String(Math.round(data.percent)));
      }
    } else {
      // No Content-Length: received bytes and speed only, with a pulsing bar.
      setBannerIndeterminate(progressBar, progressWrapper, true);
    }

    if (progressInfo) {
      progressInfo.textContent = formatUpdateProgressInfo(data, formatBytes);
    }
  }

  const progressReady = subscribe<UpdaterProgressEvent>('updater-progress', (data) => {
    if (!restoredOrSuperseded) latestProgress = data;
    if (updateDownloadActive) renderProgress(data);
  });

  // macOS can keep the transfer running while its only window is closed.
  // Reconnect after both subscriptions, even if no more chunks will arrive.
  void Promise.all([statusReady, progressReady])
    .then(() => call('get_update_transfer'))
    .then((transfer) => {
      if (restoredOrSuperseded || !transfer) return;
      restoredOrSuperseded = true;
      updaterCandidateId = transfer.candidateId;
      if (transfer.phase === 'downloaded') {
        hideUpdateBanner();
        showUpdateReadyPrompt(transfer.candidateId, transfer.version);
        return;
      }
      generation = transfer.generation;
      showUpdateBanner();
      const progress = latestProgress ?? transfer.progress;
      if (progress) renderProgress(progress);
    })
    .catch((error: unknown) => logError('Could not reconnect to the updater', error));
}

export function cleanupUpdaterListeners() {
  stopIndeterminateMotionWatch();
  indeterminateAnimation?.cancel();
  indeterminateAnimation = null;
  updaterCleanupFunctions.forEach((cleanup) => {
    if (typeof cleanup === 'function') {
      try {
        cleanup();
      } catch {
        /* ignore */
      }
    }
  });
  updaterCleanupFunctions = [];
}
