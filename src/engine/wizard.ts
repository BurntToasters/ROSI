// First-run setup wizard.
import { icon } from '../modules/icons';
import { RosiSettings, isFlatpakBuild, isStoreBuild, isValidSubtitleLangs, logError } from './core';
import {
  DENO_INSTALL_DOCS,
  canInstallDeno,
  reportDenoInstallFailure,
  reportDenoInstallResult,
} from './deno';
import { UI_MESSAGES } from './messages';
import type { DownloadProfile, InstallResult } from '../generated/ipc-types';
import { editSettings, newerVersionOwnsSettings, settingsStore } from './settings-store';
import { openExternalLink } from './ui-helpers';
import {
  focusFirstElement,
  focusTopOverlayOr,
  getFocusableElements,
  getTopActiveOverlayId,
  setMainContentInert,
  showModal,
  syncModalAccessibility,
} from './overlays';
import { applyFlatUi, updateBackgroundAnimation } from './theme';
import { api } from '../api';

export interface WizardOutcome {
  skipped: boolean;
  /** A Deno result was shown on its step, or an install still owns feedback. */
  denoReviewed: boolean;
}

/** What Finish sends to Rust: the chosen values, and the default download profile. */
interface SetupChoices {
  patch: Partial<RosiSettings>;
  mode: DownloadProfile | null;
}

/** A wizard step reads its own controls into the choices when the wizard finishes. */
interface WizardStep {
  gather(choices: SetupChoices): void;
}

const wizardCheckbox = (id: string) => document.getElementById(id) as HTMLInputElement | null;

const findStepIndex = (steps: NodeListOf<HTMLElement>, name: string) =>
  Array.from(steps).findIndex((step) => step.dataset.wizardStep === name);

/** Theme step: live preview, like the look and feel cards. */
function setupThemeStep(
  overlayEl: HTMLElement,
  settings: Readonly<RosiSettings>,
  applyThemeFn: (preference: string) => void
): WizardStep {
  // Live theme preview
  const themeRadios = overlayEl.querySelectorAll<HTMLInputElement>('input[name="wizard-theme"]');
  themeRadios.forEach((radio) => {
    radio.addEventListener('change', () => {
      applyThemeFn(radio.value);
    });
  });

  // Set initial selected theme radio to match current settings
  const initialTheme = settings.theme || 'system';
  const matchingRadio = overlayEl.querySelector<HTMLInputElement>(
    `input[name="wizard-theme"][value="${initialTheme}"]`
  );
  if (matchingRadio) matchingRadio.checked = true;

  return {
    gather({ patch }) {
      const selectedTheme = overlayEl.querySelector<HTMLInputElement>(
        'input[name="wizard-theme"]:checked'
      );
      if (selectedTheme) {
        patch.theme = selectedTheme.value as RosiSettings['theme'];
        applyThemeFn(patch.theme);
      }
    },
  };
}

/** Destination step: the folder is optional when asking every time. Also owns the default profile. */
function setupDestinationStep(
  overlayEl: HTMLElement,
  settings: Readonly<RosiSettings>
): WizardStep {
  let wizardChosenFolder = settings.downloadFolder || '';
  const wizardFolderSummary = document.getElementById('wizard-folder-summary');
  const wizardFolderError = document.getElementById('wizard-folder-error');
  const wizardChooseFolderBtn = document.getElementById(
    'wizard-choose-folder'
  ) as HTMLButtonElement | null;
  const wizardAskLocation = document.getElementById(
    'wizard-ask-location'
  ) as HTMLInputElement | null;

  const syncWizardFolderSummary = () => {
    if (!wizardFolderSummary) return;
    if (wizardAskLocation?.checked) {
      wizardFolderSummary.textContent = 'ROSI will ask before every download';
      wizardFolderSummary.title = '';
      return;
    }
    wizardFolderSummary.textContent =
      wizardChosenFolder || 'Choose a folder or ask before each download';
    wizardFolderSummary.title = wizardChosenFolder;
  };
  const clearFolderError = () => {
    if (wizardFolderError) {
      wizardFolderError.textContent = '';
      wizardFolderError.hidden = true;
    }
  };
  const showFolderError = (message: string) => {
    if (wizardFolderError) {
      wizardFolderError.textContent = message;
      wizardFolderError.hidden = false;
    }
  };
  if (wizardAskLocation) {
    wizardAskLocation.checked = !!settings.askDownloadLocation;
    wizardAskLocation.addEventListener('change', () => {
      clearFolderError();
      syncWizardFolderSummary();
    });
  }
  if (wizardChooseFolderBtn) {
    wizardChooseFolderBtn.addEventListener('click', async () => {
      wizardChooseFolderBtn.disabled = true;
      wizardChooseFolderBtn.setAttribute('aria-busy', 'true');
      clearFolderError();
      try {
        const chosen = await api.selectDownloadLocation();
        if (chosen) {
          wizardChosenFolder = chosen;
          if (wizardAskLocation) wizardAskLocation.checked = false;
          syncWizardFolderSummary();
        } else if (!wizardAskLocation?.checked) {
          showFolderError(UI_MESSAGES.wizard.folderCancelled);
        }
      } catch (error) {
        logError('Wizard folder selection failed', error);
        showFolderError(UI_MESSAGES.wizard.folderFailed);
      } finally {
        wizardChooseFolderBtn.disabled = false;
        wizardChooseFolderBtn.removeAttribute('aria-busy');
      }
    });
  }
  const initialProfileValue =
    settings.downloadMode === 'best-video' || settings.downloadMode === 'audio'
      ? settings.downloadMode
      : 'compatible';
  const initialProfileRadio = overlayEl.querySelector<HTMLInputElement>(
    `input[name="wizard-profile"][value="${initialProfileValue}"]`
  );
  if (initialProfileRadio) initialProfileRadio.checked = true;
  syncWizardFolderSummary();

  return {
    gather(choices) {
      // Destination
      const askLocation = document.getElementById('wizard-ask-location') as HTMLInputElement | null;
      if (askLocation) choices.patch.askDownloadLocation = askLocation.checked;
      if (wizardChosenFolder) choices.patch.downloadFolder = wizardChosenFolder;

      // Default profile
      const selectedProfile = overlayEl.querySelector<HTMLInputElement>(
        'input[name="wizard-profile"]:checked'
      );
      const profile = selectedProfile?.value;
      choices.mode = profile === 'best-video' || profile === 'audio' ? profile : 'compatible';
    },
  };
}

/** Look and feel step: preview live, like the theme cards. */
function setupLookAndFeelStep(settings: Readonly<RosiSettings>): WizardStep {
  const flatUiInput = wizardCheckbox('wizard-flat-ui');
  const animateBgInput = wizardCheckbox('wizard-animate-bg');
  if (flatUiInput) {
    flatUiInput.checked = !!settings.flatUi;
    flatUiInput.addEventListener('change', () => applyFlatUi(flatUiInput.checked));
  }
  if (animateBgInput) {
    animateBgInput.checked = settings.animateBackground ?? true;
    animateBgInput.addEventListener('change', () =>
      updateBackgroundAnimation(animateBgInput.checked)
    );
  }

  return {
    gather({ patch }) {
      if (flatUiInput) patch.flatUi = flatUiInput.checked;
      if (animateBgInput) patch.animateBackground = animateBgInput.checked;
    },
  };
}

/** Preferences step: start from the saved values, and read them back when the wizard finishes. */
function setupPreferencesStep(settings: Readonly<RosiSettings>): WizardStep {
  const notifications = wizardCheckbox('wizard-notifications');
  const autoUpdates = wizardCheckbox('wizard-auto-updates');
  if (notifications) notifications.checked = settings.notifications ?? true;
  if (autoUpdates) {
    autoUpdates.checked = settings.checkUpdatesOnStartup ?? true;
    // Store builds update through the Store, so the update check is not offered.
    if (isStoreBuild()) {
      autoUpdates.closest('.wizard-toggle')?.classList.add('hidden');
    }
  }
  return {
    gather({ patch }) {
      if (notifications) patch.notifications = notifications.checked;
      if (autoUpdates) patch.checkUpdatesOnStartup = autoUpdates.checked;
    },
  };
}

/** Download extras step: the subtitle languages can block leaving the step. */
function setupExtrasStep(settings: Readonly<RosiSettings>): WizardStep & { validate(): boolean } {
  const extraInputs: [
    HTMLInputElement | null,
    'embedMetadata' | 'embedThumbnail' | 'sponsorblockRemove' | 'writeSubtitles',
  ][] = [
    [wizardCheckbox('wizard-embed-metadata'), 'embedMetadata'],
    [wizardCheckbox('wizard-embed-thumbnail'), 'embedThumbnail'],
    [wizardCheckbox('wizard-sponsorblock'), 'sponsorblockRemove'],
    [wizardCheckbox('wizard-subtitles'), 'writeSubtitles'],
  ];
  extraInputs.forEach(([input, key]) => {
    if (input) input.checked = !!settings[key];
  });
  const subtitlesInput = wizardCheckbox('wizard-subtitles');
  const subtitleLangsRow = document.getElementById('wizard-subtitle-langs-row');
  const subtitleLangsInput = wizardCheckbox('wizard-subtitle-langs');
  const subtitleLangsError = document.getElementById('wizard-subtitle-langs-error');
  if (subtitleLangsInput) subtitleLangsInput.value = settings.subtitleLangs || 'en';
  const setSubtitleLangsError = (message: string) => {
    if (subtitleLangsError) subtitleLangsError.textContent = message;
    if (message) subtitleLangsInput?.setAttribute('aria-invalid', 'true');
    else subtitleLangsInput?.removeAttribute('aria-invalid');
  };
  const syncSubtitleRow = () => {
    if (subtitleLangsRow) subtitleLangsRow.hidden = !subtitlesInput?.checked;
    if (!subtitlesInput?.checked) setSubtitleLangsError('');
  };
  subtitlesInput?.addEventListener('change', syncSubtitleRow);
  subtitleLangsInput?.addEventListener('input', () => setSubtitleLangsError(''));
  syncSubtitleRow();

  return {
    /** Block leaving the extras step with languages the backend would reject. */
    validate() {
      if (!subtitlesInput?.checked || !subtitleLangsInput) return true;
      if (isValidSubtitleLangs(subtitleLangsInput.value.trim())) return true;
      setSubtitleLangsError('Enter language codes such as en,es, or use all.');
      subtitleLangsInput.focus();
      return false;
    },
    gather({ patch }) {
      // Download extras
      extraInputs.forEach(([input, key]) => {
        if (input) patch[key] = input.checked;
      });
      const langs = subtitleLangsInput?.value.trim() ?? '';
      if (patch.writeSubtitles && isValidSubtitleLangs(langs)) patch.subtitleLangs = langs;
    },
  };
}

/**
 * YouTube helper step: check for Deno the first time the step is shown. Any
 * settled result shown here counts as reviewed, so startup does not ask again.
 */
function setupDenoStep(steps: NodeListOf<HTMLElement>) {
  const stepIndex = findStepIndex(steps, 'deno');
  const denoStatus = document.getElementById('wizard-deno-status');
  const denoDescription = document.getElementById('wizard-deno-description');
  const denoAction = document.getElementById('wizard-deno-action') as HTMLButtonElement | null;
  let denoChecked = false;
  let denoReviewed = false;
  let installPending = false;
  let unseenInstall: (() => void) | null = null;

  function noteVisibleResult() {
    if (!steps[stepIndex]?.classList.contains('active') || !wizardIsActive()) return;
    const state = denoStatus?.dataset.state;
    denoReviewed = state === 'missing' || state === 'error' || state === 'installed';
    if (denoReviewed) unseenInstall = null;
  }

  function wizardIsActive() {
    return document.getElementById('setup-wizard')?.classList.contains('active') === true;
  }

  function setDenoStatus(
    state: 'checking' | 'installed' | 'missing' | 'installing' | 'error',
    text: string
  ) {
    if (!denoStatus) return;
    denoStatus.dataset.state = state;
    const iconName = {
      checking: 'hourglass',
      installing: 'hourglass',
      installed: 'circle-check',
      missing: 'triangle-alert',
      error: 'circle-x',
    }[state];
    const iconSlot = denoStatus.querySelector<HTMLElement>('.wizard-status-icon');
    const textSlot = denoStatus.querySelector<HTMLElement>('.wizard-status-text');
    const svg = icon(iconName, 18);
    if (iconSlot) iconSlot.replaceChildren(...(svg ? [svg] : []));
    if (textSlot) textSlot.textContent = text;
    denoReviewed = false;
    noteVisibleResult();
  }

  function setDenoAction(label: string | null, action: (() => void) | null) {
    if (!denoAction) return;
    denoAction.hidden = !label;
    denoAction.disabled = false;
    denoAction.textContent = label ?? '';
    denoAction.onclick = action;
  }

  function showDenoMissing() {
    setDenoStatus('missing', UI_MESSAGES.wizard.denoMissing);
    if (!canInstallDeno()) {
      setDenoAction(UI_MESSAGES.wizard.installInstructions, () => {
        void openExternalLink(DENO_INSTALL_DOCS, 'the Deno instructions');
      });
    } else {
      setDenoAction(UI_MESSAGES.wizard.installDeno, () => void installDenoFromWizard());
    }
  }

  async function installDenoFromWizard() {
    installPending = true;
    setDenoStatus('installing', UI_MESSAGES.wizard.denoInstalling);
    if (denoAction) denoAction.disabled = true;
    let result: InstallResult | undefined;
    let failure: string | null = null;
    try {
      result = await api.installDeno();
    } catch (error) {
      failure =
        (error as { error?: string })?.error ||
        (error instanceof Error ? error.message : 'Unknown error');
    }
    installPending = false;
    const report = () => {
      if (failure !== null) reportDenoInstallFailure(failure);
      else reportDenoInstallResult(result);
    };
    if (!wizardIsActive()) {
      report();
      return;
    }
    // Back presents the status on the step. Otherwise Finish must report
    // the actual install outcome, including restart advice after success.
    unseenInstall = report;
    if (failure !== null || result?.success !== true) {
      if (result?.cancelled) {
        showDenoMissing();
        return;
      }
      const message =
        failure ?? (result?.error || 'Deno installation did not complete successfully.');
      setDenoStatus('error', UI_MESSAGES.wizard.denoInstallFailed(message));
      setDenoAction(UI_MESSAGES.wizard.installInstructions, () => {
        void openExternalLink(DENO_INSTALL_DOCS, 'the Deno instructions');
      });
      return;
    }
    setDenoStatus('installed', UI_MESSAGES.wizard.denoInstalledRestart);
    setDenoAction(null, null);
  }

  async function checkDenoForWizard() {
    if (denoChecked) return;
    denoChecked = true;
    setDenoAction(null, null);
    if (isFlatpakBuild()) {
      // The Flatpak bundles Node.js for yt-dlp, so no host Deno is needed.
      if (denoDescription) {
        denoDescription.textContent =
          'yt-dlp uses a small JavaScript runtime for full YouTube support. This Flatpak build includes its own.';
      }
      setDenoStatus('installed', UI_MESSAGES.wizard.flatpakRuntime);
      return;
    }
    setDenoStatus('checking', UI_MESSAGES.wizard.denoChecking);
    try {
      if (await api.checkDenoInstalled()) {
        setDenoStatus('installed', UI_MESSAGES.wizard.denoInstalled);
      } else {
        showDenoMissing();
      }
    } catch (error) {
      logError('Wizard Deno check failed', error);
      setDenoStatus('error', UI_MESSAGES.wizard.denoCheckFailed);
      setDenoAction(UI_MESSAGES.wizard.installInstructions, () => {
        void openExternalLink(DENO_INSTALL_DOCS, 'the Deno instructions');
      });
    }
  }

  return {
    stepIndex,
    /** Called each time the Deno step becomes the current step. */
    onShown() {
      void checkDenoForWizard();
      noteVisibleResult();
    },
    finish(skipped: boolean) {
      if (unseenInstall) {
        unseenInstall();
        return true;
      }
      return installPending || (!skipped && denoReviewed);
    },
  };
}

export function launchSetupWizard(
  applyThemeFn: (preference: string) => void,
  onComplete: (outcome: WizardOutcome) => void
) {
  const settings = settingsStore.settings;
  let currentStep = 0;

  const overlay = document.getElementById('setup-wizard');
  const progressBar = document.getElementById('wizard-progress-bar') as HTMLElement | null;
  const backBtn = document.getElementById('wizard-back') as HTMLButtonElement | null;
  const nextBtn = document.getElementById('wizard-next');
  const steps = overlay
    ? overlay.querySelectorAll<HTMLElement>('.wizard-step')
    : ([] as unknown as NodeListOf<HTMLElement>);

  if (!overlay || !progressBar || !backBtn || !nextBtn || steps.length === 0) {
    void editSettings({ type: 'patch', patch: { firstLaunch: false } }).then((saved) => {
      if (saved) onComplete({ skipped: true, denoReviewed: false });
    });
    return;
  }
  const TOTAL_STEPS = steps.length;

  const overlayEl = overlay;
  const progressBarEl = progressBar;
  const wizardProgress = overlayEl.querySelector<HTMLElement>('.wizard-progress');
  wizardProgress?.setAttribute('aria-valuemax', String(TOTAL_STEPS));
  const skipBtn = document.getElementById('wizard-skip') as HTMLButtonElement | null;
  const stepAnnounce = document.getElementById('wizard-step-announce');
  const backBtnEl = backBtn;
  const nextBtnEl = nextBtn;
  const wizardError = document.getElementById('wizard-error');

  const themeStep = setupThemeStep(overlayEl, settings, applyThemeFn);
  const destinationStep = setupDestinationStep(overlayEl, settings);
  const lookAndFeelStep = setupLookAndFeelStep(settings);
  const extrasStep = setupExtrasStep(settings);
  const preferencesStep = setupPreferencesStep(settings);
  const extrasStepIndex = findStepIndex(steps, 'extras');
  const denoStep = setupDenoStep(steps);

  function updateUI() {
    // Steps
    steps.forEach((step, i) => {
      step.classList.toggle('active', i === currentStep);
    });
    // Name the dialog after the visible step's heading, not the first step's.
    const activeHeading = steps[currentStep]?.querySelector<HTMLElement>('h2');
    if (activeHeading) {
      if (!activeHeading.id) activeHeading.id = `wizard-step-heading-${currentStep}`;
      overlayEl.setAttribute('aria-labelledby', activeHeading.id);
    }

    progressBarEl.style.width = ((currentStep + 1) / TOTAL_STEPS) * 100 + '%';
    if (wizardProgress) {
      wizardProgress.setAttribute('aria-valuenow', String(currentStep + 1));
    }
    if (stepAnnounce) {
      stepAnnounce.textContent = `Step ${currentStep + 1} of ${TOTAL_STEPS}`;
    }

    if (currentStep === 0) {
      backBtnEl.setAttribute('hidden', '');
      backBtnEl.disabled = true;
      backBtnEl.setAttribute('tabindex', '-1');
    } else {
      backBtnEl.removeAttribute('hidden');
      backBtnEl.disabled = false;
      backBtnEl.removeAttribute('tabindex');
    }

    if (skipBtn) skipBtn.hidden = currentStep === TOTAL_STEPS - 1;
    if (currentStep === denoStep.stepIndex) denoStep.onShown();

    // Next button text
    if (currentStep === 0) {
      nextBtnEl.textContent = 'Get Started';
    } else if (currentStep === TOTAL_STEPS - 1) {
      nextBtnEl.textContent = 'Finish';
    } else {
      nextBtnEl.textContent = 'Next';
    }
  }

  function gatherChoices(): SetupChoices {
    const choices: SetupChoices = { patch: {}, mode: null };
    themeStep.gather(choices);
    destinationStep.gather(choices);
    preferencesStep.gather(choices);
    lookAndFeelStep.gather(choices);
    extrasStep.gather(choices);
    return choices;
  }

  function previewAppearance(shown: Partial<RosiSettings>) {
    applyThemeFn(shown.theme || 'system');
    applyFlatUi(!!shown.flatUi);
    updateBackgroundAnimation(shown.animateBackground ?? true);
  }

  /** Skip: show what the defaults look like while Rust puts them back. */
  async function previewDefaults() {
    try {
      const result = await api.getDefaultSettings();
      if (result && result.ok) {
        previewAppearance(result.data);
        return true;
      }
    } catch (error) {
      logError('Could not load default settings for setup skip', error);
    }
    return false;
  }

  async function finalizeWizard(skipped: boolean): Promise<boolean> {
    try {
      const saved = await editSettings(
        skipped ? { type: 'skipSetup' } : { type: 'completeSetup', ...gatherChoices() }
      );
      // A newer ROSI owns the file, so the wizard finishes with the values on screen.
      return saved || newerVersionOwnsSettings();
    } catch (error) {
      logError('Setup wizard could not save settings', error);
      return false;
    }
  }

  nextBtn.addEventListener('click', () => {
    // A skip or finish in progress owns the settings; Next waits for it.
    if (wizardSkipping || wizardSaving) return;
    if (currentStep === extrasStepIndex && !extrasStep.validate()) return;
    if (currentStep < TOTAL_STEPS - 1) {
      currentStep++;
      updateUI();
    } else {
      void closeWizard(false);
    }
  });

  backBtnEl.addEventListener('click', () => {
    if (wizardSkipping || wizardSaving) return;
    if (currentStep > 0) {
      currentStep--;
      updateUI();
    }
  });

  let wizardPreviousFocus: Element | null = null;
  let wizardTrapHandler: ((e: KeyboardEvent) => void) | null = null;
  let wizardFocusinHandler: ((e: FocusEvent) => void) | null = null;

  let wizardSkipping = false;
  let wizardClosed = false;
  let wizardSaving = false;

  /** Locks Next, Back, and Skip while a skip or finish owns the settings. */
  function setWizardBusy(busy: boolean) {
    (nextBtn as HTMLButtonElement).disabled = busy;
    backBtnEl.disabled = busy || currentStep === 0;
    if (skipBtn) skipBtn.disabled = busy;
  }

  async function skipWizard() {
    if (wizardSkipping || wizardSaving || wizardClosed) return;
    wizardSkipping = true;
    setWizardBusy(true);
    if (!(await previewDefaults())) {
      wizardSkipping = false;
      setWizardBusy(false);
      if (wizardError) {
        wizardError.textContent = UI_MESSAGES.wizard.defaultsFailed;
        wizardError.hidden = false;
      }
      return;
    }
    try {
      await closeWizard(true);
    } catch (error) {
      logError('Setup skip failed to save settings', error);
      wizardSaving = false;
      wizardSkipping = false;
      setWizardBusy(false);
      if (wizardError) {
        wizardError.textContent = UI_MESSAGES.wizard.saveFailed;
        wizardError.hidden = false;
      }
    }
    // A failed skip saved nothing, so the appearance goes back to the settings on screen.
    if (!wizardClosed) previewAppearance(settingsStore.settings);
  }
  skipBtn?.addEventListener('click', () => void skipWizard());

  async function closeWizard(skipped = false) {
    if (wizardClosed || wizardSaving) return;
    // Finish must not run over the defaults that a skip is saving.
    if (wizardSkipping && !skipped) return;
    wizardSaving = true;
    setWizardBusy(true);
    // Any failure here, thrown or not, must release wizardSaving and the busy controls.
    let saved = false;
    try {
      saved = await finalizeWizard(skipped);
    } catch (error) {
      logError('Setup wizard close failed', error);
    }
    if (!saved) {
      wizardSaving = false;
      wizardSkipping = false;
      setWizardBusy(false);
      if (wizardError) {
        wizardError.textContent = UI_MESSAGES.wizard.saveFailed;
        wizardError.hidden = false;
      }
      return;
    }
    if (wizardError) {
      wizardError.textContent = '';
      wizardError.hidden = true;
    }
    wizardClosed = true;
    if (wizardTrapHandler) {
      overlayEl.removeEventListener('keydown', wizardTrapHandler);
      wizardTrapHandler = null;
    }
    if (wizardFocusinHandler) {
      document.removeEventListener('focusin', wizardFocusinHandler, true);
      wizardFocusinHandler = null;
    }
    overlayEl.classList.remove('active');
    overlayEl.setAttribute('aria-hidden', 'true');
    syncModalAccessibility();
    setMainContentInert(false);
    focusTopOverlayOr(wizardPreviousFocus);
    wizardPreviousFocus = null;
    onComplete({ skipped, denoReviewed: denoStep.finish(skipped) });
  }

  wizardPreviousFocus = document.activeElement;
  overlayEl.setAttribute('aria-hidden', 'false');
  setMainContentInert(true);

  wizardTrapHandler = (e: KeyboardEvent) => {
    if (getTopActiveOverlayId() !== 'setup-wizard') return;
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      showModal({
        title: 'Skip Setup?',
        message: 'Skip setup and start with the default settings?',
        buttons: [
          { label: 'Keep Setting Up', primary: true },
          { label: 'Skip Setup', action: () => void skipWizard() },
        ],
      });
      return;
    }
    if (e.key !== 'Tab') return;
    const focusable = getFocusableElements(overlayEl);
    if (focusable.length === 0) return;
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    const active = document.activeElement;
    if (e.shiftKey) {
      if (!active || active === first) {
        e.preventDefault();
        last?.focus();
      }
    } else if (!active || active === last) {
      e.preventDefault();
      first?.focus();
    }
  };
  overlayEl.addEventListener('keydown', wizardTrapHandler);

  wizardFocusinHandler = (e: FocusEvent) => {
    if (!overlayEl.classList.contains('active') || getTopActiveOverlayId() !== 'setup-wizard') {
      return;
    }
    const target = e.target;
    if (target instanceof Node && overlayEl.contains(target)) return;
    if (!focusFirstElement(overlayEl) && typeof overlayEl.focus === 'function') {
      overlayEl.focus();
    }
  };
  document.addEventListener('focusin', wizardFocusinHandler, true);

  updateUI();
  overlayEl.classList.add('active');
  syncModalAccessibility();
  requestAnimationFrame(() => {
    if (getTopActiveOverlayId() !== 'setup-wizard') return;
    if (!focusFirstElement(overlayEl)) {
      nextBtnEl.focus();
    }
  });
}
