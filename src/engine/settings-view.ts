// Settings controls: rendering from settings, search, and section collapse.
import { RosiSettings, renderFolderSummary } from './core';
import { initDock } from '../modules/dock';
import { bindExternalLink as bindExternalLinkTo } from '../modules/settings';
import { refreshEffectiveOptionsSummary, UI_MESSAGES } from './messages';
import { isModalActive, modalQueue, showModal } from './overlays';
import { refs } from './refs';
import { applyDerivedSetting, persistSettings, settingsStore } from './settings-store';
import { applyFlatUi, applyTheme, updateBackgroundAnimation } from './theme';
import { openExternalLink, toggleAdvancedUI, updateConsoleVisibility } from './ui-helpers';
import { api } from '../api';

// update UI from settings
export const updateUIFromSettings = () => {
  if (
    !refs.consoleToggle ||
    !refs.keepOriginalToggle ||
    !refs.hookBrowserToggle ||
    !refs.browserChoiceContainer ||
    !refs.browserChoiceSelect ||
    !refs.convertToggle ||
    !refs.convertFormatContainer ||
    !refs.convertFormatSelect ||
    !refs.keepOriginalLabel
  )
    return;
  // Flatpak: the sandbox cannot read browser profiles, so cookies never apply.
  const isFlatpak = settingsStore.isFlatpakBuild === true;
  refs.consoleToggle.checked = settingsStore.settings.showConsoleOutput ?? false;
  refs.keepOriginalToggle.checked = settingsStore.settings.keepOriginalAfterConvert ?? true;
  refs.hookBrowserToggle.checked = isFlatpak
    ? false
    : (settingsStore.settings.hookBrowser ?? false);
  // Settings store yt-dlp's lowercase names; older builds sent TitleCase.
  refs.browserChoiceSelect.value = (settingsStore.settings.browserChoice ?? 'chrome').toLowerCase();
  refs.convertToggle.checked = settingsStore.settings.convertEnabled ?? false;
  refs.convertFormatSelect.value = settingsStore.settings.convertFormat ?? 'mp4';
  refs.keepOriginalToggle.checked = settingsStore.settings.keepOriginalAfterConvert ?? true;

  if (refs.convertToggle.checked) {
    refs.convertFormatContainer.classList.add('visible');
    refs.keepOriginalLabel.classList.add('visible');
    if (refs.gpuAccelerationLabel) refs.gpuAccelerationLabel.classList.add('visible');
  } else {
    refs.convertFormatContainer.classList.remove('visible');
    refs.keepOriginalLabel.classList.remove('visible');
    if (refs.gpuAccelerationLabel) refs.gpuAccelerationLabel.classList.remove('visible');
  }

  // GPU acceleration settings
  if (refs.gpuAccelerationToggle) {
    refs.gpuAccelerationToggle.checked = settingsStore.settings.gpuAcceleration ?? false;
  }
  if (refs.gpuTypeSelect) {
    refs.gpuTypeSelect.value = settingsStore.settings.gpuType ?? 'auto';
  }
  if (refs.gpuTypeContainer) {
    if (settingsStore.settings.gpuAcceleration) {
      refs.gpuTypeContainer.classList.add('visible');
    } else {
      refs.gpuTypeContainer.classList.remove('visible');
    }
  }

  if (refs.ffmpegPathInput) {
    refs.ffmpegPathInput.value = settingsStore.settings.ffmpegPath ?? '';
  }

  if (refs.upstreamProxyInput) {
    refs.upstreamProxyInput.value = settingsStore.settings.upstreamProxy ?? '';
  }

  if (settingsStore.settings.hookBrowser && !isFlatpak) {
    refs.browserChoiceContainer.classList.add('visible');
  } else {
    refs.browserChoiceContainer.classList.remove('visible');
  }
  if (isFlatpak) {
    refs.hookBrowserToggle.disabled = true;
    refs.hookBrowserToggle.closest('.toggle-switch')?.classList.add('disabled');
    refs.browserChoiceContainer.classList.add('hidden');
    document.getElementById('browserFlatpakHint')?.classList.remove('hidden');
  }

  updateConsoleVisibility(settingsStore.settings.showConsoleOutput);

  toggleAdvancedUI(settingsStore.settings.downloadMode === 'custom');

  // Update additional options
  if (refs.animateBackgroundToggle) {
    refs.animateBackgroundToggle.checked = settingsStore.settings.animateBackground ?? true;
    updateBackgroundAnimation(settingsStore.settings.animateBackground ?? true);
  }
  if (refs.flatUiToggle) {
    const isFlat =
      typeof settingsStore.settings.flatUi === 'boolean'
        ? settingsStore.settings.flatUi
        : localStorage.getItem('rosi-flat-ui') === 'true';
    // A derived value is not a user edit, so it must not make the settings unsaved.
    applyDerivedSetting('flatUi', isFlat);
    refs.flatUiToggle.checked = isFlat;
    applyFlatUi(isFlat);
  }
  if (refs.themeSelect) {
    const nextTheme =
      settingsStore.settings.theme === 'light' ||
      settingsStore.settings.theme === 'dark' ||
      settingsStore.settings.theme === 'purple' ||
      settingsStore.settings.theme === 'system'
        ? settingsStore.settings.theme
        : 'system';
    refs.themeSelect.value = nextTheme;
    applyTheme(nextTheme);
  }
  refs.profileButtons.forEach(([mode, button]) => {
    if (!button) return;
    const isSelected = settingsStore.settings.downloadMode === mode;
    button.classList.toggle('selected', isSelected);
    button.setAttribute('aria-pressed', String(isSelected));
  });
  if (refs.profileAudioFormatSelect) {
    refs.profileAudioFormatSelect.value = settingsStore.settings.audioFormat ?? 'mp3';
  }
  if (refs.profileAudioFormatContainer) {
    refs.profileAudioFormatContainer.classList.toggle(
      'hidden',
      settingsStore.settings.downloadMode !== 'audio'
    );
  }
  if (refs.askDownloadLocationToggle) {
    refs.askDownloadLocationToggle.checked = !!settingsStore.settings.askDownloadLocation;
  }
  if (refs.downloadFolderSummary) {
    renderFolderSummary(refs.downloadFolderSummary, settingsStore.settings.downloadFolder);
  }
  // disable convert when audio-only is enabled
  if (refs.convertToggle) {
    const conversionUnavailable = settingsStore.settings.audioOnly ?? false;
    refs.convertToggle.disabled = conversionUnavailable;
    const conversionHint = document.getElementById('convertDisabledHint');
    if (conversionUnavailable) {
      refs.convertToggle.parentElement!.classList.add('disabled');
      refs.convertToggle.parentElement!.title = UI_MESSAGES.controls.convertAudioOnly;
      refs.convertToggle.setAttribute('aria-describedby', 'convertDisabledHint');
    } else {
      refs.convertToggle.parentElement!.classList.remove('disabled');
      refs.convertToggle.parentElement!.title = '';
      refs.convertToggle.removeAttribute('aria-describedby');
    }
    if (conversionHint instanceof HTMLElement) conversionHint.hidden = !conversionUnavailable;
  }
  if (refs.notificationsToggle) {
    refs.notificationsToggle.checked = settingsStore.settings.notifications ?? true;
  }
  if (refs.taskbarProgressToggle) {
    refs.taskbarProgressToggle.checked = settingsStore.settings.showTaskbarProgress ?? true;
  }

  if (refs.embedMetadataToggle) {
    refs.embedMetadataToggle.checked = settingsStore.settings.embedMetadata ?? false;
  }
  if (refs.embedThumbnailToggle) {
    refs.embedThumbnailToggle.checked = settingsStore.settings.embedThumbnail ?? false;
  }
  if (refs.sponsorblockToggle) {
    refs.sponsorblockToggle.checked = settingsStore.settings.sponsorblockRemove ?? false;
  }
  if (refs.writeSubtitlesToggle) {
    refs.writeSubtitlesToggle.checked = settingsStore.settings.writeSubtitles ?? false;
  }
  if (refs.subtitleLangsInput) {
    refs.subtitleLangsInput.value = settingsStore.settings.subtitleLangs ?? 'en';
  }
  if (refs.subtitleLangsContainer) {
    refs.subtitleLangsContainer.classList.toggle(
      'visible',
      !!settingsStore.settings.writeSubtitles
    );
  }

  const channel = api.getChannel();
  if (refs.checkUpdatesOnStartupToggle) {
    refs.checkUpdatesOnStartupToggle.checked = settingsStore.settings.checkUpdatesOnStartup ?? true;
    if (channel === 'msstore' && refs.checkUpdatesOnStartupLabel) {
      refs.checkUpdatesOnStartupLabel.classList.add('hidden');
    }
  }

  if (refs.updateChannelSelect) {
    refs.updateChannelSelect.value = settingsStore.settings.updateChannel ?? 'auto';
    if (channel === 'msstore') {
      if (refs.updateChannelContainer) refs.updateChannelContainer.classList.add('hidden');
      if (refs.showUpdateChannelBtn) refs.showUpdateChannelBtn.classList.add('hidden');
    }
  }
  refreshEffectiveOptionsSummary();
};

export const applyDownloadProfile = (mode: RosiSettings['downloadMode']) => {
  settingsStore.settings.downloadMode = mode;
  settingsStore.settings.bestQuality = mode === 'best-video';
  settingsStore.settings.audioOnly = mode === 'audio';
  settingsStore.settings.advancedOptions = mode === 'custom';
  if (mode === 'audio') settingsStore.settings.convertEnabled = false;
};

// Runs after a settings pass, so the Console tab is already offered or not.
export function syncDockFromSettings() {
  initDock({
    initialTab: settingsStore.settings.dockTab,
    collapsed: settingsStore.settings.dockCollapsed,
    onChange: ({ tab, collapsed }) => {
      settingsStore.settings.dockTab = tab;
      settingsStore.settings.dockCollapsed = collapsed;
      void persistSettings();
    },
  });
}

export function maybeShowSupportModal() {
  if (settingsStore.settings.hideSupportModal || settingsStore.settings.firstLaunch) return;
  if (isModalActive || modalQueue.length > 0) {
    setTimeout(maybeShowSupportModal, 1500);
    return;
  }
  showModal({
    title: 'Support This Project?',
    message:
      'Would you like to support the development of ROSI?\nYour help keeps this project alive!',
    buttons: [
      {
        label: 'Yes Support!',
        icon: 'heart',
        primary: true,
        action: () => {
          void openExternalLink('https://rosie.run/support', 'the support page');
          settingsStore.settings.hideSupportModal = true;
          void persistSettings();
        },
      },
      {
        label: 'No Thanks',
        action: () => {
          settingsStore.settings.hideSupportModal = true;
          void persistSettings();
        },
      },
    ],
  });
}

export const bindExternalLink = (element: HTMLElement | null, url: string) => {
  // Look the bridge up per click so it is never a stale reference.
  bindExternalLinkTo(element, url, (target) => {
    void openExternalLink(target, 'the link');
  });
};

export function applySettingsSearch(rawQuery: string) {
  const query = rawQuery.trim().toLowerCase();
  if (!query) {
    refs.settingsSections.forEach((section, index) => {
      section.classList.remove('search-hidden');
      section.querySelectorAll<HTMLElement>('.search-hidden').forEach((child) => {
        child.classList.remove('search-hidden');
      });
      // Restore the collapse state the user had before searching, through the same
      // path as a header click so aria-expanded, aria-hidden, and inert agree.
      if (settingsViewState.collapseStateBeforeSearch) {
        const wasCollapsed = settingsViewState.collapseStateBeforeSearch[index] === true;
        const header = section.querySelector<HTMLElement>('.settings-section-header');
        if (header) {
          setSettingsSectionCollapsed(header, wasCollapsed);
        } else {
          section.classList.toggle('collapsed', wasCollapsed);
        }
      }
    });
    settingsViewState.collapseStateBeforeSearch = null;
    if (refs.settingsSearchStatus) refs.settingsSearchStatus.textContent = '';
    return;
  }

  if (!settingsViewState.collapseStateBeforeSearch) {
    settingsViewState.collapseStateBeforeSearch = refs.settingsSections.map((section) =>
      section.classList.contains('collapsed')
    );
  }

  // Clear the previous filter first, so the layout checks below see only what the
  // platform and build hide.
  refs.settingsSections.forEach((section) => {
    section.classList.remove('search-hidden');
    section.querySelectorAll<HTMLElement>('.search-hidden').forEach((child) => {
      child.classList.remove('search-hidden');
    });
  });

  let matches = 0;
  refs.settingsSections.forEach((section) => {
    // A row the platform or build hides is never searched, so it cannot make an
    // empty section appear.
    const controls = Array.from(
      section.querySelectorAll<HTMLElement>('.setting-row, .settings-btn')
    ).filter((control) => !isExcludedFromSearch(control, section));
    const titleElement = section.querySelector<HTMLElement>('.settings-section-title');
    const title = (titleElement ? visibleTextOf(titleElement) : '').toLowerCase();
    const titleMatches = title.includes(query);
    let sectionMatches = false;
    controls.forEach((control) => {
      // Text inside hidden descendants (a hidden sub-control, a platform-only note)
      // is not on screen, so it never counts as a match.
      const isMatch = titleMatches || visibleTextOf(control).toLowerCase().includes(query);
      control.classList.toggle('search-hidden', !isMatch);
      if (isMatch) sectionMatches = true;
    });
    // A section with no visible rows is empty, even when its title matches.
    if (controls.length === 0) sectionMatches = false;
    section.classList.toggle('search-hidden', !sectionMatches);
    if (sectionMatches) {
      matches += 1;
      const header = section.querySelector<HTMLElement>('.settings-section-header');
      if (header) {
        setSettingsSectionCollapsed(header, false);
      } else {
        section.classList.remove('collapsed');
      }
    }
  });

  if (refs.settingsSearchStatus) {
    refs.settingsSearchStatus.textContent =
      matches === 0
        ? 'No settings match your search.'
        : `${matches} ${matches === 1 ? 'section matches' : 'sections match'} your search.`;
  }
}

/**
 * True when the platform or build hides the control. Collapsed sections only shrink
 * through max-height, so a collapsed row still counts as visible here.
 */
/** Whether the element itself is hidden from the page, by attribute, class or display. */
function isHiddenElement(element: HTMLElement): boolean {
  if (element.hidden || element.classList.contains('hidden')) return true;
  return window.getComputedStyle(element).display === 'none';
}

/** The text a user can read in the element: text under hidden descendants is skipped. */
function visibleTextOf(root: HTMLElement): string {
  const parts: string[] = [];
  const collect = (parent: Node) => {
    parent.childNodes.forEach((child) => {
      if (child.nodeType === Node.TEXT_NODE) {
        parts.push(child.textContent ?? '');
      } else if (child instanceof HTMLElement && !isHiddenElement(child)) {
        collect(child);
      }
    });
  };
  collect(root);
  return parts.join(' ');
}

function isExcludedFromSearch(control: HTMLElement, section: HTMLElement): boolean {
  for (let node: HTMLElement | null = control; node; node = node.parentElement) {
    if (isHiddenElement(node)) return true;
    if (node === section) break;
  }
  return false;
}

export const setSettingsSectionCollapsed = (header: HTMLElement, collapsed: boolean) => {
  if (!(header instanceof HTMLElement)) return false;
  const section = header.closest('.settings-section');
  if (!(section instanceof HTMLElement)) return false;
  section.classList.toggle('collapsed', !!collapsed);
  const isCollapsed = section.classList.contains('collapsed');
  header.setAttribute('aria-expanded', String(!isCollapsed));
  const controlledId = header.getAttribute('aria-controls');
  const sectionBody =
    (controlledId ? document.getElementById(controlledId) : null) ||
    section.querySelector('.settings-section-body');
  if (sectionBody) {
    sectionBody.setAttribute('aria-hidden', String(isCollapsed));
    if (sectionBody instanceof HTMLElement) {
      sectionBody.inert = isCollapsed;
    }
    if (!controlledId && sectionBody.id) {
      header.setAttribute('aria-controls', sectionBody.id);
    }
  }
  return isCollapsed;
};

// Owned by the renderer controller; set during startup and updated while it runs.
export const settingsViewState: {
  collapseStateBeforeSearch: boolean[] | null;
} = {
  collapseStateBeforeSearch: null,
};
