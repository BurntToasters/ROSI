// Deno detection, reminder, and install flow.
import { RosiSettings, logError } from './core';
import { UI_MESSAGES, setRuntimeCheckFailed } from './messages';
import { showModal } from './overlays';
import { openExternalLink, showToast } from './ui-helpers';
import { showRestartFailure } from './updater-ui';
import { api } from '../api';
import type { InstallResult } from '../generated/ipc-types';

// Automatic Deno install uses winget (Windows) or Homebrew (macOS) only when found.
export function isLinuxPlatform() {
  return /linux/i.test(navigator.userAgent) && !/android/i.test(navigator.userAgent);
}

export const DENO_INSTALL_DOCS = 'https://docs.deno.com/runtime/getting_started/installation/';

function installErrorMessage(error: unknown) {
  return (
    (error as { error?: string })?.error ||
    (error instanceof Error ? error.message : 'Unknown error')
  );
}

/**
 * Shows the outcome of a Deno install that ended after the setup wizard closed:
 * a toast on success, a cancellation notice, or a failure modal with a retry.
 */
export function reportDenoInstallResult(result: InstallResult | undefined) {
  if (result?.cancelled) {
    showModal({
      title: 'Installation Cancelled',
      message: UI_MESSAGES.wizard.denoCancelled,
      buttons: [{ label: 'OK', primary: true }],
      priority: true,
    });
    return;
  }
  if (result?.success === true) {
    showToast(UI_MESSAGES.wizard.denoInstalledLater, { type: 'success' });
    return;
  }
  reportDenoInstallFailure(result?.error || 'Deno installation did not complete successfully.');
}

/** Failure modal for a late install. Its retry button reuses the install action. */
export function reportDenoInstallFailure(message: string) {
  showModal({
    title: 'Installation Failed',
    message: `Deno could not be installed automatically.\n\n${message}\n\nInstall Deno with the official instructions, then restart ROSI.`,
    buttons: [
      {
        label: UI_MESSAGES.wizard.installDeno,
        primary: true,
        action: () => retryDenoInstall(),
      },
      {
        label: UI_MESSAGES.wizard.installInstructions,
        action: () => {
          void openExternalLink(DENO_INSTALL_DOCS, 'the Deno instructions');
        },
      },
      { label: 'OK' },
    ],
    priority: true,
  });
}

function retryDenoInstall() {
  showToast(UI_MESSAGES.wizard.denoInstalling, { type: 'info' });
  void api
    .installDeno()
    .then(reportDenoInstallResult, (error: unknown) =>
      reportDenoInstallFailure(installErrorMessage(error))
    );
}

// check for Deno
export async function checkDenoInstallation(
  settings: RosiSettings,
  persist: () => Promise<boolean>,
  flushBeforeRestart: () => Promise<boolean>,
  isFlatpak = false
) {
  // The Flatpak sandbox cannot run a Deno installed on the host, so the
  // reminder would ask for something that cannot help.
  if (settings.denoReminderDismissed || isFlatpak) {
    return;
  }

  try {
    const isInstalled = await api.checkDenoInstalled();
    setRuntimeCheckFailed(false);

    if (!isInstalled && isLinuxPlatform()) {
      showModal({
        title: 'Deno Required for Full YouTube Functionality',
        message:
          'Recent updates to yt-dlp require Deno for full YouTube functionality. Deno is missing or older than 2.3.0.\n\nInstall Deno with the official instructions (or your package manager), then restart ROSI.',
        buttons: [
          {
            label: UI_MESSAGES.wizard.installInstructions,
            primary: true,
            action: () => {
              void openExternalLink(DENO_INSTALL_DOCS, 'the Deno instructions');
            },
          },
          { label: UI_MESSAGES.wizard.later },
          {
            label: "No, Don't Remind Me",
            action: () => {
              settings.denoReminderDismissed = true;
              void persist();
            },
          },
        ],
      });
    } else if (!isInstalled) {
      showModal({
        title: 'Deno Required for Full YouTube Functionality',
        message:
          'Recent updates to yt-dlp require Deno for full YouTube functionality. Deno is missing or older than 2.3.0.\n\nWould you like to install Deno now?\n\nDeno is the default JS interpreter for yt-dlp and is recommended due to its lightweight nature.',
        buttons: [
          {
            label: 'Install',
            primary: true,
            action: async () => {
              showModal({
                title: 'Installing Deno...',
                message: 'Please wait while Deno is being installed. This may take a moment.',
                buttons: [{ label: 'Installing...', primary: true, disabled: true }],
                priority: true,
                busy: true,
              });

              try {
                const result = await api.installDeno();
                if (result && result.cancelled) {
                  showModal({
                    title: 'Installation Cancelled',
                    message: 'Deno installation was cancelled.',
                    buttons: [{ label: 'OK', primary: true }],
                    priority: true,
                  });
                  return;
                }
                if (result?.success !== true) {
                  throw new Error(
                    result?.error || 'Deno installation did not complete successfully.'
                  );
                }
                showModal({
                  title: 'Installation Complete',
                  message:
                    'Deno has been successfully installed!\nRestarting the app can help pick up the updated environment.',
                  buttons: [
                    {
                      label: 'Restart Now',
                      primary: true,
                      action: async () => {
                        if (!(await flushBeforeRestart())) return;
                        try {
                          await api.restartApp();
                        } catch (error) {
                          showRestartFailure(error);
                        }
                      },
                    },
                    { label: 'Later' },
                  ],
                  priority: true,
                });
              } catch (error) {
                const errMsg =
                  (error as { error?: string })?.error ||
                  (error instanceof Error ? error.message : 'Unknown error');
                const instructionsInError = errMsg.includes('official instructions');
                showModal({
                  title: 'Installation Failed',
                  message: instructionsInError
                    ? `Deno could not be installed automatically.\n\n${errMsg}`
                    : `Deno could not be installed automatically.\n\n${errMsg}\n\nInstall Deno with the official instructions, then restart ROSI.`,
                  buttons: [
                    {
                      label: UI_MESSAGES.wizard.installInstructions,
                      primary: true,
                      action: () => {
                        void openExternalLink(DENO_INSTALL_DOCS, 'the Deno instructions');
                      },
                    },
                    { label: 'OK' },
                  ],
                  priority: true,
                });
              }
            },
          },
          { label: 'Later' },
          {
            label: "No, Don't Remind Me",
            action: () => {
              settings.denoReminderDismissed = true;
              void persist();
            },
          },
        ],
      });
    }
  } catch (error) {
    logError('Error checking Deno installation', error);
    setRuntimeCheckFailed(true);
    showModal({
      title: UI_MESSAGES.wizard.denoCheckUnavailableTitle,
      message: UI_MESSAGES.wizard.denoCheckFailed,
      buttons: [
        {
          label: UI_MESSAGES.wizard.installInstructions,
          primary: true,
          action: () => {
            void openExternalLink(DENO_INSTALL_DOCS, 'the Deno instructions');
          },
        },
        { label: 'Later' },
      ],
    });
  }
}
