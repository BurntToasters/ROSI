import { icon as lucideIcon, renderStatus } from './icons';
import { setTabAvailable } from './dock';
import { redactUrlsInText } from './format';
import {
  focusFirstElement,
  getFocusableElements,
  getTopActiveOverlayId,
  setMainContentInert,
  syncModalAccessibility,
} from '../engine/overlays';

type ToastType = 'warning' | 'error' | 'success' | 'info';

interface ToastOptions {
  type?: ToastType;
  duration?: number;
}

type UiButtonElement = HTMLButtonElement & {
  _originalClick?: HTMLButtonElement['onclick'];
};

const TOAST_ICONS: Record<ToastType, string> = {
  warning: 'triangle-alert',
  error: 'circle-x',
  success: 'circle-check',
  info: 'info',
};

function lucide(name: string, size: number) {
  return lucideIcon(name, size);
}

const OUTPUT_MAX_LINES = 4000;

export function isMac() {
  return navigator.platform.toLowerCase().includes('mac');
}

export function getModifierKeyName(): 'Cmd' | 'Ctrl' {
  return isMac() ? 'Cmd' : 'Ctrl';
}

export function isValidUrl(value: string) {
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:';
  } catch {
    return false;
  }
}

/**
 * Links to count while typing. Only `isValidUrl` decides here, so the hint may
 * show a link the backend refuses. The add path uses the backend result.
 * Auto-preview must use the same count: a space-joined batch can parse as one URL.
 */
export function batchHintUrls(raw: string): string[] {
  const seen = new Set<string>();
  raw.split(/\r?\n/).forEach((line) => {
    const trimmedLine = line.trim();
    if (!trimmedLine || trimmedLine.startsWith('#')) return;
    trimmedLine.split(/\s+/).forEach((token) => {
      if (isValidUrl(token)) seen.add(token);
    });
  });
  return [...seen];
}

/** The console lives in the dock; showing it means offering its tab. */
export function updateConsoleVisibility(show: boolean) {
  const consoleSection = document.getElementById('console-section');
  if (consoleSection) {
    consoleSection.classList.toggle('visible', !!show);
  }
  setTabAvailable('console', !!show);
  document.body.classList.toggle('console-visible', !!show);
}

function getToastContainer(type: ToastType) {
  if (type === 'error' || type === 'warning') {
    return (
      document.getElementById('toast-container-assertive') ||
      document.getElementById('toast-container')
    );
  }
  return document.getElementById('toast-container');
}

const TOAST_DEFAULT_MS = 4000;
// Errors and warnings carry a reason the user may need to read, so they stay longer.
const TOAST_ATTENTION_MS = 8000;
// After a hover or focus pause ends, the toast stays at least this long.
const TOAST_RESUME_MIN_MS = 2000;

function defaultToastDuration(type: ToastType) {
  return type === 'error' || type === 'warning' ? TOAST_ATTENTION_MS : TOAST_DEFAULT_MS;
}

export function showToast(message: unknown, options: ToastOptions = {}) {
  const { type = 'info', duration = defaultToastDuration(type) } = options;
  const container = getToastContainer(type);
  if (!container) return;

  // Cap visible toasts to prevent screen flooding during rapid errors.
  const MAX_VISIBLE_TOASTS = 5;
  const existing = container.querySelectorAll('.toast');
  if (existing.length >= MAX_VISIBLE_TOASTS) {
    existing[0]?.remove();
  }

  // The container owns the live region (see index.html), so the toast itself
  // carries no role or aria-live: each message is announced once.
  const toast = document.createElement('div');
  toast.className = `toast toast-${type}`;

  const icon = document.createElement('span');
  icon.className = 'toast-icon';
  const toastIcon = lucide(TOAST_ICONS[type] || TOAST_ICONS.info, 20);
  if (toastIcon) icon.appendChild(toastIcon);

  const msg = document.createElement('span');
  msg.className = 'toast-message';
  msg.textContent = typeof message === 'string' ? message : message == null ? '' : String(message);

  const dismissBtn = document.createElement('button');
  dismissBtn.type = 'button';
  dismissBtn.className = 'toast-dismiss btn btn--ghost btn--xs btn--icon';
  dismissBtn.setAttribute('aria-label', 'Dismiss');
  const dismissIcon = lucide('x', 14);
  if (dismissIcon) dismissBtn.appendChild(dismissIcon);

  toast.appendChild(icon);
  toast.appendChild(msg);
  toast.appendChild(dismissBtn);

  container.appendChild(toast);

  let dismissed = false;
  let dismissTimer: ReturnType<typeof setTimeout> | null = null;
  let remainingMs = duration;
  let timerStartedAt = 0;
  let needsResumeFloor = false;
  let hovered = false;
  let focusWithin = false;
  const autoDismiss = duration > 0;

  const dismiss = () => {
    if (dismissed) return;
    dismissed = true;
    if (dismissTimer !== null) clearTimeout(dismissTimer);
    dismissTimer = null;
    toast.classList.remove('visible');
    toast.classList.add('hiding');
    toast.addEventListener('transitionend', () => toast.remove(), { once: true });
    setTimeout(() => toast.remove(), 500);
  };

  // Hover or keyboard focus inside the toast pauses the countdown; leaving resumes it.
  const pauseDismissTimer = () => {
    if (dismissTimer === null) return;
    clearTimeout(dismissTimer);
    dismissTimer = null;
    remainingMs = Math.max(0, remainingMs - (Date.now() - timerStartedAt));
    needsResumeFloor = true;
  };
  const startDismissTimer = () => {
    if (dismissed || dismissTimer !== null) return;
    if (needsResumeFloor) {
      remainingMs = Math.max(remainingMs, TOAST_RESUME_MIN_MS);
      needsResumeFloor = false;
    }
    timerStartedAt = Date.now();
    dismissTimer = setTimeout(dismiss, remainingMs);
  };
  const syncDismissTimer = () => {
    if (!autoDismiss) return;
    if (hovered || focusWithin) pauseDismissTimer();
    else startDismissTimer();
  };

  toast.addEventListener('mouseenter', () => {
    hovered = true;
    syncDismissTimer();
  });
  toast.addEventListener('mouseleave', () => {
    hovered = false;
    syncDismissTimer();
  });
  toast.addEventListener('focusin', () => {
    focusWithin = true;
    syncDismissTimer();
  });
  toast.addEventListener('focusout', (e: FocusEvent) => {
    if (e.relatedTarget instanceof Node && toast.contains(e.relatedTarget)) return;
    focusWithin = false;
    syncDismissTimer();
  });

  dismissBtn.addEventListener('click', dismiss);
  dismissBtn.addEventListener('keydown', (e: KeyboardEvent) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      dismiss();
    }
  });

  requestAnimationFrame(() => {
    requestAnimationFrame(() => {
      toast.classList.add('visible');
    });
  });

  if (autoDismiss) startDismissTimer();
}

/**
 * One span per line, each followed by a newline so copied text keeps its
 * line breaks. Status emoji render as Lucide icons.
 */
export function appendConsoleOutput(outputEl: HTMLElement | null, text: string) {
  if (!outputEl) return;
  // Follow new output only while the user is at the bottom (within 24 px). A hidden
  // console has no height; it counts as at the bottom so it opens on the newest line.
  const distanceFromBottom = outputEl.scrollHeight - outputEl.scrollTop - outputEl.clientHeight;
  const wasNearBottom = outputEl.clientHeight === 0 || distanceFromBottom <= 24;
  // Diagnostics can carry signed URLs from yt-dlp stderr. Redact at the display
  // boundary so queue/activity rows keep the full URL for replay.
  const lines = redactUrlsInText(String(text)).split('\n');
  for (const line of lines) {
    const lineEl = document.createElement('span');
    lineEl.className = 'console-line';
    renderStatus(lineEl, line);
    outputEl.append(lineEl, '\n');
  }
  while (outputEl.childElementCount > OUTPUT_MAX_LINES) {
    outputEl.firstChild?.remove();
    if (outputEl.firstChild?.nodeType === Node.TEXT_NODE) outputEl.firstChild.remove();
  }
  if (wasNearBottom) outputEl.scrollTop = outputEl.scrollHeight;
}

/**
 * Busy content: a decorative CSS spinner drawn in currentColor, then a visible
 * label. The label says what the button does while it is busy.
 */
function busyContent(label: string): Node[] {
  const spinner = document.createElement('span');
  spinner.className = 'btn-spinner';
  spinner.setAttribute('aria-hidden', 'true');
  const text = document.createElement('span');
  text.className = 'btn-busy-label';
  text.textContent = label;
  return [spinner, text];
}

export function setButtonLoading(
  button: UiButtonElement | null,
  isLoading: boolean,
  onCancel?: (() => void) | null,
  cancelLabel = 'Cancel Download',
  cancelText = 'Cancel'
) {
  if (!button) return;
  if (!button.dataset.defaultHtml) {
    button.dataset.defaultHtml = button.innerHTML;
  }
  if (!button.dataset.defaultText) {
    button.dataset.defaultText = button.textContent?.trim() ?? '';
  }
  if (isLoading) {
    if (button._originalClick === undefined) {
      button._originalClick = button.onclick;
    }
    const cancellable = typeof onCancel === 'function';
    button.classList.add('loading');
    button.replaceChildren(
      ...busyContent(cancellable ? cancelText : button.dataset.defaultText || 'Loading')
    );
    button.disabled = false;
    button.setAttribute('aria-busy', 'true');
    if (typeof onCancel === 'function') {
      button.setAttribute('aria-label', cancelLabel);
    } else {
      button.removeAttribute('aria-label');
    }
    button.onclick = typeof onCancel === 'function' ? onCancel : null;
  } else {
    button.classList.remove('loading');
    // eslint-disable-next-line no-unsanitized/property -- restores the button's own markup captured earlier from button.innerHTML; trusted app content, no user input.
    button.innerHTML = button.dataset.defaultHtml || button.dataset.defaultText || 'Action';
    button.disabled = false;
    button.removeAttribute('aria-busy');
    button.removeAttribute('aria-label');
    button.onclick = button._originalClick ?? null;
  }
}

let sidebarTrapHandler: ((event: KeyboardEvent) => void) | null = null;
let sidebarFocusinHandler: ((event: FocusEvent) => void) | null = null;

/** A closed sidebar must leave the Tab order, not only the accessibility tree. */
function setSidebarInert(sidebar: HTMLElement, isInert: boolean) {
  if ('inert' in sidebar) {
    (sidebar as HTMLElement & { inert: boolean }).inert = isInert;
  }
}

let previousSidebarFocus: HTMLElement | null = null;

function focusFirstSidebarElement(sidebar: HTMLElement): boolean {
  if (focusFirstElement(sidebar)) return true;
  const closeBtn = sidebar.querySelector<HTMLElement>('#closeSidebar');
  if (closeBtn) {
    closeBtn.focus();
    return true;
  }
  return false;
}

const FOCUSABLE_SELECTOR =
  'a[href], button, input, select, textarea, summary, iframe, [contenteditable="true"], [tabindex]';

/**
 * Whether an element can take focus now: attached, not hidden or inert (itself or
 * through an ancestor), not disabled, and focusable by its tag or tabindex.
 */
function canTakeFocus(element: HTMLElement | null): element is HTMLElement {
  if (!(element instanceof HTMLElement) || !element.isConnected) return false;
  if (element.inert || element.closest('[inert]')) return false;
  if (element.closest('[hidden]')) return false;
  if (element.matches(':disabled')) return false;
  // Where supported, checkVisibility also refuses a control inside a closed <details>.
  if (typeof element.checkVisibility === 'function' && !element.checkVisibility()) return false;
  return element.matches(FOCUSABLE_SELECTOR);
}

/**
 * Puts focus back after the sidebar closes. The saved element wins only while it can
 * take focus. Otherwise the Settings button, then #main-content, takes it, so focus
 * never stays on a control that the sidebar just made inert.
 */
function restoreSidebarFocus(saved: HTMLElement | null, settingsBtn: HTMLElement | null) {
  const mainContent = document.getElementById('main-content');
  const target = [saved, settingsBtn, mainContent].find(
    (candidate): candidate is HTMLElement =>
      canTakeFocus(candidate) && !candidate.closest('#sidebar')
  );
  target?.focus();
}

export function closeSidebar() {
  const sidebar = document.getElementById('sidebar');
  const overlay = document.getElementById('sidebar-overlay');
  if (sidebar instanceof HTMLElement) {
    sidebar.classList.remove('open');
    sidebar.setAttribute('aria-hidden', 'true');
    setSidebarInert(sidebar, true);
    if (sidebarTrapHandler) {
      sidebar.removeEventListener('keydown', sidebarTrapHandler);
    }
    sidebarTrapHandler = null;
    if (sidebarFocusinHandler) {
      document.removeEventListener('focusin', sidebarFocusinHandler, true);
    }
    sidebarFocusinHandler = null;
  }
  if (overlay) overlay.classList.remove('active');
  document.body.classList.remove('sidebar-open');
  setMainContentInert(false);
  syncModalAccessibility();
  const settingsBtn = document.getElementById('settingsBtn');
  if (settingsBtn instanceof HTMLElement) settingsBtn.setAttribute('aria-expanded', 'false');
  if (!getTopActiveOverlayId()) {
    restoreSidebarFocus(previousSidebarFocus, settingsBtn);
  }
  previousSidebarFocus = null;
}

export function toggleSidebar() {
  const sidebar = document.getElementById('sidebar');
  const overlay = document.getElementById('sidebar-overlay');
  if (!(sidebar instanceof HTMLElement)) return;

  if (sidebar.classList.contains('open')) {
    closeSidebar();
    return;
  }

  previousSidebarFocus =
    document.activeElement instanceof HTMLElement ? document.activeElement : null;
  sidebar.classList.add('open');
  sidebar.setAttribute('aria-hidden', 'false');
  setSidebarInert(sidebar, false);
  if (overlay) overlay.classList.add('active');
  document.body.classList.add('sidebar-open');
  setMainContentInert(true);
  syncModalAccessibility();
  const settingsBtn = document.getElementById('settingsBtn');
  if (settingsBtn instanceof HTMLElement) {
    settingsBtn.setAttribute('aria-expanded', 'true');
  }

  const closeBtn = document.getElementById('closeSidebar');
  if (closeBtn instanceof HTMLElement) {
    closeBtn.focus();
  } else {
    focusFirstSidebarElement(sidebar);
  }

  sidebarTrapHandler = (event: KeyboardEvent) => {
    if (getTopActiveOverlayId() !== 'sidebar') return;
    if (event.key === 'Escape') {
      event.preventDefault();
      closeSidebar();
      return;
    }
    if (event.key !== 'Tab') return;

    const focusable = getFocusableElements(sidebar);
    if (focusable.length === 0) return;

    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    if (!first || !last) return;
    const active = document.activeElement as HTMLElement | null;

    if (event.shiftKey) {
      if (!active || active === first) {
        event.preventDefault();
        last.focus();
      }
    } else if (!active || active === last) {
      event.preventDefault();
      first.focus();
    }
  };

  sidebar.addEventListener('keydown', sidebarTrapHandler);

  sidebarFocusinHandler = (event: FocusEvent) => {
    if (!sidebar.classList.contains('open') || getTopActiveOverlayId() !== 'sidebar') return;
    const target = event.target;
    if (target instanceof Node && sidebar.contains(target)) return;
    focusFirstSidebarElement(sidebar);
  };
  document.addEventListener('focusin', sidebarFocusinHandler, true);
}

export function toggleAdvancedUI(show: boolean) {
  const formatSection = document.getElementById('formatOptions');
  if (formatSection) {
    if (show) {
      formatSection.classList.add('visible');
    } else {
      formatSection.classList.remove('visible');
    }
  }
}
