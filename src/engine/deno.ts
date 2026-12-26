// Deno detection, reminder, and install flow.
import { RosiSettings, appInfo, isFlatpakBuild, logError } from './core';
import { duringSettingsHandoff } from './lifecycle';
import { UI_MESSAGES, setRuntimeCheckFailed } from './messages';
import { showModal } from './overlays';
import { openExternalLink, showToast } from './ui-helpers';
import { showRestartFailure } from './updater-ui';
import { api } from '../api';
import type { InstallResult, SettingsTicket } from '../generated/ipc-types';

// Automatic Deno install uses winget (Windows) or Homebrew (macOS) only when found.
export function canInstallDeno() {
  const platform = appInfo.current?.platform;
  return platform === 'darwin' || platform === 'win32';
}

export const DENO_INSTALL_DOCS = 'https://docs.deno.com/runtime/getting_started/installation/';

function installErrorMessage(error: unknown) {
  return (
    (error as { error?: string })?.error ||
    (error instanceof Error ? error.message : 'Unknown error')
  );
}

/**
 * Shows the outcome of a Deno install: a toast on success, a shared cancellation
 * notice, or a failure modal with a retry. Used after the wizard closes and by
 * the startup install path.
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

/**
 * Failure text shared by the startup and late install paths. An error that
 * already names the official instructions does not repeat the closing sentence.
 */
function denoFailureText(message: string) {
  return message.includes('official instructions')
    ? `Deno could not be installed automatically.\n\n${message}`
    : `Deno could not be installed automatically.\n\n${message}\n\nInstall Deno with the official instructions, then restart ROSI.`;
}

/** Failure modal for any install. Its retry button reuses the install action. */
export function reportDenoInstallFailure(message: string) {
  showModal({
    title: 'Installation Failed',
    message: denoFailureText(message),
    buttons: [
      ...(canInstallDeno()
        ? [{ label: UI_MESSAGES.wizard.installDeno, primary: true, action: retryDenoInstall }]
        : []),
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
  flushBeforeRestart: () => Promise<SettingsTicket | null>
) {
  // The Flatpak sandbox cannot run a Deno installed on the host, so the
  // reminder would ask for something that cannot help.
  if (settings.denoReminderDismissed || isFlatpakBuild()) {
    return;
  }

  try {
    const isInstalled = await api.checkDenoInstalled();
    setRuntimeCheckFailed(false);

    if (!isInstalled && !canInstallDeno()) {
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
                if (result?.cancelled) {
                  // The shared handler owns the cancellation text.
                  reportDenoInstallResult(result);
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
                        const ticket = await flushBeforeRestart();
                        if (!ticket) return;
                        try {
                          await duringSettingsHandoff(() => api.restartApp(ticket));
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
                // The shared failure prompt adds the retry and de-duplicates instructions.
                reportDenoInstallFailure(installErrorMessage(error));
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
