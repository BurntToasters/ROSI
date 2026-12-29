import { copyText } from './clipboard';
import { formatBytes } from './format';
import { api } from '../api';
import type { ActivityRow, DownloadActivitySnapshot } from '../generated/ipc-types';

// window.rosiMessages is published by engine/messages.ts before any render runs.
const uiMessages = () => window.rosiMessages as NonNullable<Window['rosiMessages']>;

const HISTORY_KEY = 'rosi-download-history';

// Revision of the last activity snapshot applied. The backend emits snapshots
// after it releases its lock, so an older one can arrive after a newer one.
let appliedActivityRevision = 0;

/**
 * True when a snapshot is not older than the last applied one (equal revisions
 * are accepted, since they carry the same list and reapplying is harmless).
 * Rejects strictly lower or non-integer revisions. Accepting it records it.
 */
export function acceptActivityRevision(revision: number): boolean {
  if (!Number.isInteger(revision) || revision < appliedActivityRevision) return false;
  appliedActivityRevision = revision;
  return true;
}

interface LegacyHistoryEntry {
  filename: string;
  path?: string | null;
  timestamp: number;
  status: 'success' | 'failed' | 'cancelled';
}

/**
 * Pre-4.3 downloads were tracked in localStorage. The main process is now the
 * authoritative store, so these records are only read for display when the
 * durable activity log is still empty.
 */
function loadLegacyHistory(): LegacyHistoryEntry[] {
  try {
    const data = localStorage.getItem(HISTORY_KEY);
    const parsed: unknown = data ? JSON.parse(data) : [];
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (entry): entry is LegacyHistoryEntry =>
        entry !== null &&
        typeof entry === 'object' &&
        typeof entry.filename === 'string' &&
        (entry.path == null || typeof entry.path === 'string') &&
        Number.isFinite(entry.timestamp) &&
        ['success', 'failed', 'cancelled'].includes(entry.status)
    );
  } catch {
    return [];
  }
}

type ActivityFilter = 'all' | 'success' | 'failed' | 'cancelled';

function describeActivityProfile(row: Pick<ActivityRow, 'presetName' | 'profile'>) {
  if (row.presetName) return row.presetName;
  if (row.profile === 'compatible') return 'Compatible';
  if (row.profile === 'best-video') return 'Best Video';
  if (row.profile === 'audio') return 'Audio';
  if (row.profile === 'custom') return 'Custom';
  return '';
}

const LIVE_REGION_ID = 'activity-live-status';

/** A partly saved download is a kind of failure, for the filter and the styling. */
function activityOutcome(row: ActivityRow) {
  return row.class === 'partial' ? 'failed' : row.class;
}

function activityStatusLabel(row: ActivityRow) {
  const messages = uiMessages().activity;
  if (row.class === 'partial') return messages.partial;
  if (row.class === 'success') return messages.completed;
  return row.class === 'cancelled' ? messages.cancelled : messages.failed;
}

// The focused row action, by row id and action name, so it can be found again
// after the list is rebuilt. Null when focus is outside the list.
interface ActivityFocusKey {
  rowId: string;
  action: string;
}

function activityFocusKey(listEl: HTMLElement): ActivityFocusKey | null {
  const focused = document.activeElement;
  if (!(focused instanceof HTMLElement) || !listEl.contains(focused)) return null;
  const rowId = focused.closest<HTMLElement>('.history-item')?.dataset.activityId;
  const action = focused.dataset.activityAction;
  return rowId && action ? { rowId, action } : null;
}

function restoreActivityFocus(listEl: HTMLElement, key: ActivityFocusKey | null) {
  if (!key) return;
  const row = Array.from(listEl.querySelectorAll<HTMLElement>('.history-item')).find(
    (item) => item.dataset.activityId === key.rowId
  );
  const target = Array.from(
    row?.querySelectorAll<HTMLElement>('[data-activity-action]') ?? []
  ).find((button) => button.dataset.activityAction === key.action);
  // preventScroll: a rebuilt list must not jump to the focused row.
  target?.focus({ preventScroll: true });
}

// One polite region. Each new entry is announced by clearing the text and setting
// the new message in a later task. Progress ticks never write to it. It is a
// visually hidden child of the body, outside the dock, so it stays in the
// accessibility tree while the dock is collapsed.
function createActivityAnnouncer(): HTMLElement {
  const announcer = document.createElement('p');
  announcer.id = LIVE_REGION_ID;
  announcer.className = 'sr-only';
  announcer.setAttribute('role', 'status');
  announcer.setAttribute('aria-live', 'polite');
  announcer.setAttribute('aria-atomic', 'true');
  document.body.appendChild(announcer);
  return announcer;
}

function announceNewEntries(announcer: HTMLElement, rows: ActivityRow[], newIds: Set<string>) {
  const newRows = rows.filter((row) => newIds.has(row.id));
  const [only] = newRows;
  if (!only) return;
  const message =
    newRows.length === 1
      ? `${activityStatusLabel(only)}: ${only.title}.`
      : `${newRows.length} new downloads recorded.`;
  // Clear first, then set the text in a later task: a screen reader announces a
  // change to the text, so identical text would otherwise be silent.
  announcer.textContent = '';
  setTimeout(() => {
    announcer.textContent = message;
  }, 0);
}

/** Detail text followed by the relative time, the form every row's time line uses. */
function activityTimeText(
  details: string,
  timestamp: number,
  formatRelativeTime: RosiActivityPanelDeps['formatRelativeTime']
) {
  // A row without a valid time must not render "Invalid Date".
  const when = Number.isFinite(timestamp) ? formatRelativeTime(timestamp) : 'Unknown time';
  return [details, when].filter(Boolean).join(' • ');
}

/** The pre-4.3 records in the shape of a row. They cannot be replayed. */
function legacyRows(): ActivityRow[] {
  return loadLegacyHistory().map((entry, index) => ({
    id: `legacy-${index}`,
    class: entry.status,
    title: entry.filename || 'Unknown file',
    host: null,
    profile: null,
    presetName: null,
    sizeBytes: null,
    savedCount: 0,
    failedCount: 0,
    revealPath: entry.status === 'success' ? (entry.path ?? null) : null,
    url: '',
    error: null,
    errorKind: null,
    playlistRefused: false,
    completedAt: entry.timestamp,
    canReplay: false,
  }));
}

// The row's detail text without the relative time, which refreshes on its own.
function activityDetails(row: ActivityRow) {
  const messages = uiMessages().activity;
  return [
    row.host,
    describeActivityProfile(row),
    formatBytes(row.sizeBytes),
    row.failedCount === null
      ? messages.filesSaved(row.savedCount)
      : row.failedCount > 0
        ? messages.partialCount(row.savedCount, row.savedCount + row.failedCount)
        : row.savedCount > 1
          ? messages.filesSaved(row.savedCount)
          : '',
  ]
    .filter(Boolean)
    .join(' • ');
}

function filterActivityRows(rows: ActivityRow[], filter: ActivityFilter): ActivityRow[] {
  return filter === 'all' ? rows : rows.filter((row) => activityOutcome(row) === filter);
}

function createActivityActionButton(
  icon: RosiActivityPanelDeps['icon'],
  iconName: string,
  label: string,
  ariaLabel: string,
  actionKey: 'replay' | 'playlist' | 'copy' | 'reveal',
  action: () => void
) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'history-open-btn btn btn--ghost btn--xs btn--icon btn--accent-hover';
  button.dataset.activityAction = actionKey;
  button.setAttribute('aria-label', ariaLabel);
  button.title = label;
  const svg = icon(iconName, 16) ?? null;
  if (svg) button.appendChild(svg);
  else button.textContent = label;
  button.addEventListener('focus', () => button.classList.add('is-focused'));
  button.addEventListener('blur', () => button.classList.remove('is-focused'));
  button.addEventListener('click', (event) => {
    event.stopPropagation();
    action();
  });
  return button;
}

// Replay, copy source, and open folder buttons for one row, in that order.
function appendActivityRowActions(
  actions: HTMLElement,
  row: ActivityRow,
  deps: RosiActivityPanelDeps
) {
  const { showToast, revealFileLocation, icon, onReplay } = deps;
  if (row.canReplay && row.playlistRefused) {
    // Downloading the same link again would be refused again.
    actions.appendChild(
      createActivityActionButton(
        icon,
        'list',
        'Download Entire Playlist',
        `Download the entire playlist for ${row.title}`,
        'playlist',
        () => {
          onReplay(row.id, true);
        }
      )
    );
  } else if (row.canReplay) {
    actions.appendChild(
      createActivityActionButton(
        icon,
        'rotate-ccw',
        'Download Again',
        `Download ${row.title} again`,
        'replay',
        () => {
          onReplay(row.id);
        }
      )
    );
  }
  if (row.url) {
    const sourceUrl = row.url;
    actions.appendChild(
      createActivityActionButton(
        icon,
        'link',
        'Copy Source',
        `Copy source link for ${row.title}`,
        'copy',
        () => {
          void copyText(sourceUrl).then((copied) =>
            copied
              ? showToast('Source link copied.', { type: 'info' })
              : showToast('Could not copy the source link.', { type: 'warning' })
          );
        }
      )
    );
  }
  if (row.revealPath) {
    const filePath = row.revealPath;
    actions.appendChild(
      createActivityActionButton(
        icon,
        'folder-open',
        'Open Folder',
        `Open file location for ${row.title}`,
        'reveal',
        () => {
          void revealFileLocation(filePath);
        }
      )
    );
  }
}

function createActivityRowElement(row: ActivityRow, deps: RosiActivityPanelDeps) {
  const { renderStatusText, formatRelativeTime } = deps;
  const details = activityDetails(row);
  const item = document.createElement('div');
  item.className = 'history-item';
  item.dataset.activityId = row.id;
  item.setAttribute('role', 'listitem');

  const statusLabel = activityStatusLabel(row);

  const info = document.createElement('div');
  info.className = 'history-item-info';
  const filenameEl = document.createElement('span');
  filenameEl.className = 'history-filename';
  filenameEl.title = row.url || row.title;
  filenameEl.textContent = row.title;
  const timeEl = document.createElement('span');
  timeEl.className = 'history-time';
  // The refresh timer rewrites this text from the stored details and timestamp.
  timeEl.dataset.details = details;
  timeEl.dataset.timestamp = String(row.completedAt);
  timeEl.textContent = activityTimeText(details, row.completedAt, formatRelativeTime);
  info.append(filenameEl, timeEl);
  if (row.error) {
    const summary = row.errorKind ? uiMessages().activity.errors[row.errorKind] : null;
    const errorEl = document.createElement('span');
    errorEl.className = 'history-error';
    renderStatusText(errorEl, summary ?? row.error);
    info.appendChild(errorEl);
    if (summary) {
      // The raw yt-dlp text stays visible and in the accessibility tree.
      const detailEl = document.createElement('span');
      detailEl.className = 'history-error-detail';
      renderStatusText(detailEl, row.error);
      info.appendChild(detailEl);
    }
  }

  const actions = document.createElement('div');
  actions.className = 'history-item-actions';
  const statusEl = document.createElement('span');
  statusEl.className = `history-status ${activityOutcome(row)}${row.class === 'partial' ? ' partial' : ''}`;
  statusEl.textContent = statusLabel;
  actions.appendChild(statusEl);

  appendActivityRowActions(actions, row, deps);

  item.append(info, actions);
  return item;
}

function renderActivityList(
  rows: ActivityRow[],
  activityFilter: ActivityFilter,
  deps: RosiActivityPanelDeps
) {
  const historySection = document.getElementById('download-history');
  const listEl = document.getElementById('history-list');
  const countEl = document.getElementById('history-count');
  if (!listEl || !historySection) return;

  const visibleRows = filterActivityRows(rows, activityFilter);
  if (countEl) countEl.textContent = String(rows.length);

  // Read before the rows are replaced: removing the focused node moves focus
  // to BODY, and the same action is focused again after the rebuild.
  const focusKey = activityFocusKey(listEl);

  // The panel now stays mounted so the empty state remains discoverable.
  historySection.classList.add('visible');
  listEl.replaceChildren();

  if (visibleRows.length === 0) {
    const empty = document.createElement('p');
    empty.className = 'history-empty';
    // #history-list has role="list", so its only child must be a listitem.
    empty.setAttribute('role', 'listitem');
    empty.textContent =
      rows.length === 0
        ? 'No downloads yet. Finished, failed, and cancelled downloads will appear here.'
        : 'No downloads match this filter.';
    listEl.appendChild(empty);
    return;
  }

  const fragment = document.createDocumentFragment();
  visibleRows.forEach((row) => {
    fragment.appendChild(createActivityRowElement(row, deps));
  });
  listEl.appendChild(fragment);
  restoreActivityFocus(listEl, focusKey);
}

function syncActivityFilterButtons(filter: ActivityFilter) {
  document.querySelectorAll<HTMLButtonElement>('.activity-filter').forEach((button) => {
    const isSelected = button.dataset.activityFilter === filter;
    button.classList.toggle('selected', isSelected);
    button.setAttribute('aria-pressed', String(isSelected));
  });
}

function bindActivityFilterButtons(setActivityFilter: (filter: ActivityFilter) => void) {
  document.querySelectorAll<HTMLButtonElement>('.activity-filter').forEach((button) => {
    button.addEventListener('click', () => {
      const filter = button.dataset.activityFilter;
      if (
        filter === 'all' ||
        filter === 'success' ||
        filter === 'failed' ||
        filter === 'cancelled'
      ) {
        setActivityFilter(filter);
      }
    });
  });
}

// Relative times ("5 min ago") age while the panel is on screen.
const RELATIVE_TIME_REFRESH_MS = 60_000;

/** The panel is on screen when it is not hidden and the dock is not collapsed. */
function isActivityPanelShowing(): boolean {
  const panel = document.getElementById('download-history');
  const dock = document.getElementById('dock');
  return !!panel && !panel.hidden && !dock?.classList.contains('collapsed');
}

/** Rewrites only the time text of each rendered row; the list is not rebuilt. */
function refreshRelativeTimes(formatRelativeTime: RosiActivityPanelDeps['formatRelativeTime']) {
  const listEl = document.getElementById('history-list');
  if (!listEl) return;
  listEl.querySelectorAll<HTMLElement>('.history-time[data-timestamp]').forEach((timeEl) => {
    const timestamp = Number(timeEl.dataset.timestamp);
    if (!Number.isFinite(timestamp)) return;
    const text = activityTimeText(timeEl.dataset.details ?? '', timestamp, formatRelativeTime);
    if (timeEl.textContent !== text) timeEl.textContent = text;
  });
}

// Owns the download activity list. Call once, from the engine's startup.
export function initActivityPanel(deps: RosiActivityPanelDeps): RosiActivityPanel {
  const { showToast, formatRelativeTime, markUnseen } = deps;

  let activityRows: ActivityRow[] = [];
  let activityFilter: ActivityFilter = 'all';
  let activityLoaded = false;
  let relativeTimeTimer: ReturnType<typeof setInterval> | null = null;

  const announcer = createActivityAnnouncer();

  // Start the timer while the panel shows and clear it when the panel hides.
  function syncRelativeTimeTimer() {
    if (isActivityPanelShowing()) {
      if (relativeTimeTimer !== null) return;
      refreshRelativeTimes(formatRelativeTime);
      relativeTimeTimer = setInterval(
        () => refreshRelativeTimes(formatRelativeTime),
        RELATIVE_TIME_REFRESH_MS
      );
    } else if (relativeTimeTimer !== null) {
      clearInterval(relativeTimeTimer);
      relativeTimeTimer = null;
    }
  }
  // The dock toggles the panel's hidden state and the collapsed class on tab changes.
  const dock = document.getElementById('dock');
  if (dock && typeof MutationObserver !== 'undefined') {
    new MutationObserver(syncRelativeTimeTimer).observe(dock, {
      attributes: true,
      attributeFilter: ['class', 'hidden'],
      subtree: true,
    });
  }

  function renderActivity() {
    // Consult browser history only after the native read confirms an empty log.
    renderActivityList(
      activityLoaded && activityRows.length === 0 ? legacyRows() : activityRows,
      activityFilter,
      deps
    );
    syncRelativeTimeTimer();
  }

  function setActivityRows(rows: ActivityRow[]) {
    const previousIds = new Set(activityRows.map((row) => row.id));
    activityRows = Array.isArray(rows) ? rows : [];
    // Compare ids, not counts: the backend caps the log, so a full list can gain
    // a new entry without growing. The first load is history, which is not news.
    const newIds = new Set(
      activityRows.filter((row) => !previousIds.has(row.id)).map((row) => row.id)
    );
    if (activityLoaded && newIds.size > 0) {
      markUnseen('activity');
    }
    if (activityLoaded) {
      announceNewEntries(announcer, activityRows, newIds);
    }
    activityLoaded = true;
    renderActivity();
  }

  function setActivityFilter(filter: ActivityFilter) {
    activityFilter = filter;
    syncActivityFilterButtons(filter);
    renderActivity();
  }

  async function clearActivity(): Promise<boolean> {
    let cleared: DownloadActivitySnapshot;
    try {
      const result = await api.clearDownloadActivity();
      if (!result || !result.ok) {
        showToast(result?.error?.message || 'Could not clear activity.', { type: 'error' });
        return false;
      }
      cleared = result.data;
    } catch {
      showToast('Could not clear activity.', { type: 'error' });
      return false;
    }
    try {
      localStorage.removeItem(HISTORY_KEY);
    } catch {
      /* ignore */
    }
    // A late acknowledgment must not hide a completion that arrived after the clear.
    if (acceptActivityRevision(cleared.revision)) setActivityRows(cleared.rows);
    return true;
  }
  renderActivity();

  bindActivityFilterButtons(setActivityFilter);

  return {
    setRows: setActivityRows,
    clear: clearActivity,
    markLoadFailed: () => {
      activityLoaded = true;
    },
  };
}
