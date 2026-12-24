// Startup bindings for settings search, reset, and collapsible sections.
import { RosiSettings } from '../core';
import { UI_MESSAGES } from '../messages';
import { showModal } from '../overlays';
import {
  invalidatePreviewCookieContext,
  reschedulePreviewAfterConfirmedCookieContext,
} from '../preview-controller';
import { byId, refs } from '../refs';
import {
  loadDefaultSettings,
  capturePrivacyActionToken,
  persistSettings,
  settingsStore,
} from '../settings-store';
import {
  applySettingsSearch,
  setSettingsSectionCollapsed,
  updateUIFromSettings,
} from '../settings-view';
import { applyTheme } from '../theme';
import { showToast } from '../ui-helpers';
import { enforceWindowsBrowserChoice, notifyChannelIfChanged } from './settings-controls';

/** Settings search and per-section reset. */
export function initSettingsSearch() {
  // ── Settings search and per-section reset ───────────────────────────────────
  const settingsSearchInput = byId<HTMLInputElement>('settingsSearch');
  refs.settingsSearchStatus = byId<HTMLElement>('settingsSearchStatus');
  refs.settingsSections = Array.from(document.querySelectorAll<HTMLElement>('.settings-section'));

  if (settingsSearchInput) {
    settingsSearchInput.addEventListener('input', () => {
      applySettingsSearch(settingsSearchInput.value);
    });

    // Clear a stale filter when the sidebar closes, so reopening Settings never
    // shows a partially hidden list the user has forgotten about.
    const sidebarEl = document.getElementById('sidebar');
    if (sidebarEl && typeof MutationObserver === 'function') {
      let sidebarWasOpen = sidebarEl.classList.contains('open');
      const sidebarObserver = new MutationObserver(() => {
        const isOpen = sidebarEl.classList.contains('open');
        if (sidebarWasOpen && !isOpen && settingsSearchInput.value) {
          settingsSearchInput.value = '';
          applySettingsSearch('');
        }
        sidebarWasOpen = isOpen;
      });
      sidebarObserver.observe(sidebarEl, { attributes: true, attributeFilter: ['class'] });
    }
    settingsSearchInput.addEventListener('keydown', (event) => {
      if (event.key !== 'Escape' || !settingsSearchInput.value) return;
      event.stopPropagation();
      settingsSearchInput.value = '';
      applySettingsSearch('');
    });
  }

  const SECTION_RESET_KEYS: Record<string, Array<keyof RosiSettings>> = {
    download: [
      'convertEnabled',
      'convertFormat',
      'keepOriginalAfterConvert',
      'gpuAcceleration',
      'gpuType',
      'ffmpegPath',
    ],
    enhancements: [
      'embedMetadata',
      'embedThumbnail',
      'sponsorblockRemove',
      'writeSubtitles',
      'subtitleLangs',
    ],
    browser: ['hookBrowser', 'browserChoice'],
    interface: [
      'showConsoleOutput',
      'animateBackground',
      'theme',
      'notifications',
      'showTaskbarProgress',
    ],
    application: ['checkUpdatesOnStartup', 'updateChannel', 'upstreamProxy'],
  };

  document.querySelectorAll<HTMLButtonElement>('.settings-section-reset').forEach((button) => {
    button.addEventListener('click', async (event) => {
      // Keep the click from bubbling into the section collapse handler.
      event.stopPropagation();
      const sectionName = button.dataset.resetSection ?? '';
      const keys = SECTION_RESET_KEYS[sectionName];
      if (!keys) return;
      const sectionLabel =
        button.closest('.settings-section')?.querySelector('.settings-section-title')
          ?.textContent ?? sectionName;
      // Only the confirm action resets. Cancel, Escape and the close control leave
      // every value untouched and return focus to this button. Focus it first so
      // the return target is this button however the prompt was opened: a script
      // or pointer click may not focus it (Safari does not focus buttons on click).
      button.focus();
      showModal({
        title: UI_MESSAGES.settings.resetTitle(sectionLabel),
        message: UI_MESSAGES.settings.resetMessage(sectionLabel),
        buttons: [
          { label: UI_MESSAGES.settings.resetCancel },
          {
            label: UI_MESSAGES.settings.resetConfirm,
            danger: true,
            action: () => void applySectionReset(keys),
          },
        ],
      });
    });
  });
}

async function applySectionReset(keys: string[]) {
  const defaults = await loadDefaultSettings();
  if (!defaults) {
    showToast(UI_MESSAGES.settings.defaultsFailed, { type: 'error' });
    return;
  }
  const settingsRecord = settingsStore.settings as unknown as Record<string, unknown>;
  const defaultsRecord = defaults as unknown as Record<string, unknown>;
  const previousChannel = settingsStore.settings.updateChannel;
  keys.forEach((key) => {
    settingsRecord[key] = defaultsRecord[key];
  });
  // Windows allows only Firefox for cookies. Re-apply the rule so a default of
  // chrome never reaches the select, which would show blank.
  enforceWindowsBrowserChoice();
  updateUIFromSettings();
  // The default language list is valid, so an earlier validation error no longer applies.
  if (keys.includes('subtitleLangs')) {
    refs.subtitleLangsInput?.removeAttribute('aria-invalid');
    const subtitleLangsError = document.getElementById('subtitleLangsError');
    if (subtitleLangsError) subtitleLangsError.textContent = '';
  }
  applyTheme(settingsStore.settings.theme ?? 'system');
  // The reset already changed the on-screen privacy values. Drop metadata from
  // the old context now, but schedule a fresh lookup only after the save
  // confirms the reset.
  const privacyReset =
    keys.includes('hookBrowser') ||
    keys.includes('browserChoice') ||
    keys.includes('upstreamProxy');
  if (privacyReset) invalidatePreviewCookieContext({ reschedule: false });
  // The updater learns the new channel only after the reset is saved. Rust writes the
  // channel to disk on this notice, so a failed reset must not change it.
  const privacyToken = capturePrivacyActionToken();
  const saved = await persistSettings({ immediate: true });
  if (saved) {
    // Same notice as the channel select, so the updater retires a candidate from the old channel.
    notifyChannelIfChanged(previousChannel, settingsStore.settings.updateChannel);
    // A cached preview may hold metadata fetched with the browser cookies just reset.
    if (privacyReset) reschedulePreviewAfterConfirmedCookieContext(privacyToken);
  }
  showToast(saved ? UI_MESSAGES.settings.resetSaved : UI_MESSAGES.settings.resetFailed, {
    type: saved ? 'success' : 'error',
  });
}

/** Collapsible settings sections. */
export function initSettingsSections() {
  const settingsHeaders = Array.from(
    document.querySelectorAll<HTMLElement>('.settings-section-header')
  ).filter((header) => header instanceof HTMLElement);

  const visibleSettingsHeaders = () =>
    settingsHeaders.filter((header) => {
      const section = header.closest('.settings-section');
      return (
        section instanceof HTMLElement &&
        !section.hidden &&
        !section.classList.contains('search-hidden') &&
        getComputedStyle(section).display !== 'none' &&
        getComputedStyle(header).visibility !== 'hidden'
      );
    });

  settingsHeaders.forEach((header, index) => {
    const section = header.closest('.settings-section');
    if (!(section instanceof HTMLElement)) return;

    const controlledId = header.getAttribute('aria-controls');
    const sectionBody =
      (controlledId ? document.getElementById(controlledId) : null) ||
      section.querySelector('.settings-section-body');
    if (sectionBody instanceof HTMLElement) {
      if (!sectionBody.id) {
        sectionBody.id = `settingsSectionBodyAuto${index + 1}`;
      }
      if (!header.getAttribute('aria-controls')) {
        header.setAttribute('aria-controls', sectionBody.id);
      }
      if (!header.id) {
        header.id = `settingsSectionHeaderAuto${index + 1}`;
      }
      if (!sectionBody.getAttribute('aria-labelledby')) {
        sectionBody.setAttribute('aria-labelledby', header.id);
      }
    }

    setSettingsSectionCollapsed(header, section.classList.contains('collapsed'));

    header.addEventListener('click', () => {
      const isCollapsed = section.classList.contains('collapsed');
      setSettingsSectionCollapsed(header, !isCollapsed);
    });
    header.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowLeft') {
        e.preventDefault();
        setSettingsSectionCollapsed(header, true);
        return;
      }
      if (e.key === 'ArrowRight') {
        e.preventDefault();
        setSettingsSectionCollapsed(header, false);
        return;
      }

      const visibleHeaders = visibleSettingsHeaders();
      if (visibleHeaders.length === 0) return;
      const currentIndex = visibleHeaders.indexOf(header);

      if (e.key === 'ArrowDown') {
        e.preventDefault();
        const nextIndex = currentIndex < 0 ? 0 : (currentIndex + 1) % visibleHeaders.length;
        visibleHeaders[nextIndex]?.focus();
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        const nextIndex =
          currentIndex < 0
            ? visibleHeaders.length - 1
            : (currentIndex - 1 + visibleHeaders.length) % visibleHeaders.length;
        visibleHeaders[nextIndex]?.focus();
      } else if (e.key === 'Home') {
        e.preventDefault();
        visibleHeaders[0]?.focus();
      } else if (e.key === 'End') {
        e.preventDefault();
        visibleHeaders[visibleHeaders.length - 1]?.focus();
      }
    });
  });
}
