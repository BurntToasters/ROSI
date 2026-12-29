import { formatBytes, hostFromUrl } from './format';

type QueueStatus = RosiQueueItem['status'];
type QueueDirection = 'up' | 'down';

type QueueItem = RosiQueueItem;

interface QueueElements {
  queueList: HTMLElement | null;
  queueSection: HTMLElement | null;
  queueCount: HTMLElement | null;
}

interface QueueDeps {
  removeFromQueue: (id: string) => Promise<unknown> | unknown;
  retryQueueItem: (id: string, entirePlaylist?: boolean) => Promise<unknown> | unknown;
  reorderQueueItem: (id: string, direction: QueueDirection) => Promise<unknown> | unknown;
  copyDiagnostics: (item: QueueItem) => Promise<unknown> | unknown;
  openFileLocation?: (filePath: string, queueItemId: string) => Promise<unknown> | unknown;
  focusQueueItemId?: string | null;
  // The action to focus in the focused row (for example after a neighbour's Remove
  // is the replacement focus). Null takes the row's first enabled control.
  focusQueueAction?: string | null;
  // Set when a removal left no row to focus; the panel control takes focus instead.
  focusPanelRequested?: boolean;
  focusPanelControl?: HTMLElement | null;
  // The inline error for a row, or null. The controller decides whether it still applies.
  rowErrorFor?: (item: QueueItem) => string | null;
}

const STATUS_LABELS: Record<QueueStatus, string> = {
  pending: 'Pending',
  downloading: 'Downloading',
  completed: 'Completed',
  failed: 'Failed',
  cancelled: 'Cancelled',
};

// Each list owns its live rows. The native snapshot stays authoritative for
// order and membership. Reusing a row also keeps open details and keyboard focus.
interface QueueRow {
  element: HTMLElement;
  item: QueueItem;
  deps: QueueDeps;
  error: string | null;
  updatePosition: (position: number, first: boolean, last: boolean) => void;
}

const renderedLists = new WeakMap<HTMLElement, Map<string, QueueRow>>();

// window.rosiMessages is published by engine/messages.ts before any render runs.
const uiMessages = () => window.rosiMessages as NonNullable<Window['rosiMessages']>;

export function resolveQueueSectionElement(root?: Document) {
  const doc = root ?? document;
  return doc.getElementById('queueSection') || doc.getElementById('queue-section');
}

function getHostname(url: string) {
  return hostFromUrl(url) || 'Unknown source';
}

/**
 * Find a row by id without building a selector, so no CSS.escape dependency
 * and no chance of a crafted id breaking the lookup.
 */
function findQueueRow(queueList: HTMLElement, id: string): HTMLElement | null {
  const row = renderedLists.get(queueList)?.get(id)?.element;
  return row?.parentElement === queueList ? row : null;
}

function queueTitle(item: QueueItem) {
  if (item.filename) return { text: item.filename, title: item.filename };
  const reference = `#${item.id.slice(-10)}`;
  try {
    const parsed = new URL(item.url);
    const path = parsed.hostname + parsed.pathname.slice(0, 40);
    // Public YouTube IDs can identify a watch link. For arbitrary query
    // data use the queue's own stable reference, never a token from the URL.
    const video =
      /(^|\.)youtube\.com$/.test(parsed.hostname) && parsed.pathname === '/watch'
        ? parsed.searchParams.get('v')
        : null;
    const tag = video && /^[a-zA-Z0-9_-]{11}$/.test(video) ? video : reference;
    const sensitive = parsed.search || parsed.hash || parsed.username || parsed.password;
    const text = sensitive || parsed.pathname.length > 40 ? `${tag} | ${path}` : path;
    return { text, title: sensitive ? text : item.url };
  } catch {
    return { text: reference, title: reference };
  }
}

function formatEta(seconds: number | null | undefined) {
  if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds < 0) return '';
  const rounded = Math.round(seconds);
  const hours = Math.floor(rounded / 3600);
  const minutes = Math.floor((rounded % 3600) / 60);
  const remaining = rounded % 60;
  return hours > 0
    ? `${hours}:${String(minutes).padStart(2, '0')}:${String(remaining).padStart(2, '0')}`
    : `${minutes}:${String(remaining).padStart(2, '0')}`;
}

function createActionButton(
  label: string,
  className: string,
  item: QueueItem,
  action: () => Promise<unknown> | unknown,
  ariaLabel = label
) {
  const button = document.createElement('button');
  button.type = 'button';
  const variant =
    className === 'queue-item-retry' || className === 'queue-item-playlist'
      ? 'btn--primary'
      : className === 'queue-item-remove'
        ? 'btn--neutral btn--danger-hover'
        : 'btn--neutral';
  button.className = `queue-item-action ${className} btn btn--xs ${variant}`;
  button.dataset.queueId = item.id;
  button.dataset.queueAction = className;
  button.setAttribute('aria-label', ariaLabel);
  button.textContent = label;
  button.addEventListener('click', () => {
    button.disabled = true;
    button.setAttribute('aria-busy', 'true');
    void Promise.resolve(action()).finally(() => {
      button.disabled = button.hasAttribute('aria-description');
      button.removeAttribute('aria-busy');
    });
  });
  return button;
}

type QueueProgress = NonNullable<QueueItem['progress']>;

// The progress state a row shows, or null when the row shows no progress block.
function visibleProgress(item: QueueItem): QueueProgress | null {
  const progress = item.progress;
  if (item.status !== 'downloading' || !progress || progress.phase === 'idle') return null;
  return progress;
}

// An empty progress block. fillProgressBlock writes the state into it, so the
// same element can be updated on later ticks instead of being replaced.
function createProgressBlock(): HTMLElement {
  const row = document.createElement('div');
  row.className = 'queue-item-progress';
  const header = document.createElement('div');
  header.className = 'queue-item-progress-header';
  const status = document.createElement('span');
  status.className = 'queue-item-progress-status';
  const percent = document.createElement('span');
  percent.className = 'queue-item-progress-percent';
  header.append(status, percent);

  const track = document.createElement('div');
  track.className = 'queue-item-progress-track';
  track.setAttribute('role', 'progressbar');
  track.setAttribute('aria-valuemin', '0');
  track.setAttribute('aria-valuemax', '100');
  const bar = document.createElement('div');
  bar.className = 'queue-item-progress-bar';
  track.appendChild(bar);

  row.append(header, track);
  return row;
}

// Writes the progress state into a block from createProgressBlock. Returns false
// when the block lacks its parts. The bar element is kept, so the width transition
// and the indeterminate shimmer keep running across ticks.
function fillProgressBlock(row: HTMLElement, item: QueueItem, progress: QueueProgress): boolean {
  const status = row.querySelector<HTMLElement>('.queue-item-progress-status');
  const percent = row.querySelector<HTMLElement>('.queue-item-progress-percent');
  const track = row.querySelector<HTMLElement>('.queue-item-progress-track');
  const bar = row.querySelector<HTMLElement>('.queue-item-progress-bar');
  if (!status || !percent || !track || !bar) return false;

  const clamped = Math.max(0, Math.min(100, progress.itemOverallPercent));
  status.textContent = progress.status || STATUS_LABELS.downloading;
  percent.textContent = progress.indeterminate ? 'Working…' : `${Math.round(clamped)}%`;
  track.setAttribute('aria-label', `${getHostname(item.url)} Download Progress`);
  if (progress.indeterminate) {
    bar.classList.add('indeterminate');
    bar.style.width = '';
    track.removeAttribute('aria-valuenow');
    track.setAttribute('aria-valuetext', progress.status || 'Working');
  } else {
    bar.classList.remove('indeterminate');
    bar.style.width = `${clamped}%`;
    track.removeAttribute('aria-valuetext');
    track.setAttribute('aria-valuenow', String(Math.round(clamped)));
  }

  const detailParts: string[] = [];
  if (progress.details) detailParts.push(progress.details);
  const speed = formatBytes(progress.speedBytesPerSecond);
  if (speed) detailParts.push(`${speed}/s`);
  const eta = formatEta(progress.etaSeconds);
  if (eta) detailParts.push(`ETA ${eta}`);
  const detailText = detailParts.join(' • ');
  const details = row.querySelector<HTMLElement>('.queue-item-progress-details');
  if (!detailText) {
    details?.remove();
  } else if (details) {
    details.textContent = detailText;
  } else {
    const created = document.createElement('div');
    created.className = 'queue-item-progress-details';
    created.textContent = detailText;
    row.appendChild(created);
  }
  return true;
}

function buildProgressBlock(item: QueueItem): HTMLElement | null {
  const progress = visibleProgress(item);
  if (!progress) return null;
  const row = createProgressBlock();
  fillProgressBlock(row, item, progress);
  return row;
}

function appendProgress(content: HTMLElement, item: QueueItem) {
  const block = buildProgressBlock(item);
  if (block) content.appendChild(block);
}

/**
 * Patch only the active row's progress block. Progress arrives several times
 * a second, so re-rendering the whole list would be wasteful and would steal
 * focus from any queue control the user is currently on. Returns false when
 * the row is not present, so the caller can fall back to a full render.
 */
export function updateQueueItemProgress(item: QueueItem, elements: QueueElements): boolean {
  const { queueList } = elements;
  if (!queueList) return false;
  const row = findQueueRow(queueList, item.id);
  if (!row || !row.classList.contains(`queue-${item.status}`)) return false;
  const content = row.querySelector<HTMLElement>('.queue-item-content');
  if (!content) return false;

  const existing = content.querySelector<HTMLElement>('.queue-item-progress');
  const progress = visibleProgress(item);
  if (!progress) {
    existing?.remove();
    return true;
  }
  if (existing && fillProgressBlock(existing, item, progress)) return true;
  // Fallback: the block is missing its parts, so build a fresh one in its place.
  const block = createProgressBlock();
  fillProgressBlock(block, item, progress);
  if (existing) {
    existing.replaceWith(block);
  } else {
    content.appendChild(block);
  }
  return true;
}

function buildRowError(message: string) {
  const error = document.createElement('p');
  error.className = 'queue-item-error';
  error.textContent = message;
  return error;
}

/**
 * Show or clear a row's inline action error without re-rendering the list, so
 * the row's controls and focus stay where the user left them. Returns false
 * when the row is not present; the controller then keeps the message for the
 * next full render.
 */
export function setQueueItemError(
  queueList: HTMLElement,
  id: string,
  message: string | null
): boolean {
  const row = findQueueRow(queueList, id);
  if (!row) return false;
  const state = renderedLists.get(queueList)?.get(id);
  if (state) state.error = message;
  Array.from(row.children)
    .filter((child) => child.classList.contains('queue-item-error'))
    .forEach((child) => child.remove());
  if (message) row.appendChild(buildRowError(message));
  return true;
}

function updateBoundary(button: HTMLButtonElement, disabled: boolean, reason: string) {
  if (button.hasAttribute('aria-description') === disabled) return;
  button.disabled = disabled || button.hasAttribute('aria-busy');
  if (disabled) {
    button.title = reason;
    button.setAttribute('aria-description', reason);
  } else {
    button.removeAttribute('title');
    button.removeAttribute('aria-description');
  }
}

function createQueueRow(
  item: QueueItem,
  deps: QueueDeps,
  error: string | null,
  detailsOpen: boolean
): QueueRow {
  const hostname = getHostname(item.url);
  const display = queueTitle(item);
  const name = item.filename ? `${item.filename} (${hostname})` : display.text;
  const state: QueueRow = {
    element: document.createElement('div'),
    item,
    deps,
    error,
    updatePosition,
  };
  const repair = item.needsFolder && item.status !== 'completed' && item.status !== 'downloading';
  const statusLabel = repair ? 'Saved folder unavailable' : STATUS_LABELS[item.status];
  const row = state.element;
  row.className = `queue-item queue-${item.status}`;
  row.setAttribute('role', 'listitem');
  row.dataset.queueId = item.id;

  const statusEl = document.createElement('span');
  statusEl.className = 'queue-item-status';
  statusEl.setAttribute('aria-hidden', 'true');
  const srEl = document.createElement('span');
  srEl.className = 'sr-only';
  srEl.textContent = `${statusLabel}. ${uiMessages().queue[item.status]}`;

  const content = document.createElement('div');
  content.className = 'queue-item-content';
  const title = document.createElement('span');
  title.className = 'queue-item-title';
  title.title = display.title;
  title.textContent = display.text;
  const meta = document.createElement('span');
  meta.className = 'queue-item-meta';
  const metaParts = [statusLabel];
  if (item.filename) metaParts.push(hostname);
  const size = formatBytes(item.sizeBytes);
  if (size) metaParts.push(size);
  meta.textContent = metaParts.join(' • ');
  content.append(title, meta);
  appendProgress(content, item);

  const actions = document.createElement('div');
  actions.className = 'queue-item-actions';

  let up: HTMLButtonElement | undefined;
  let down: HTMLButtonElement | undefined;
  if (repair) {
    actions.append(
      createActionButton(
        'Choose Folder',
        'queue-item-folder',
        item,
        () => state.deps.retryQueueItem(item.id),
        `Choose a replacement folder for ${name}`
      )
    );
  }
  if (item.status === 'pending') {
    up = createActionButton(
      'Up',
      'queue-item-move-up',
      item,
      () => state.deps.reorderQueueItem(item.id, 'up'),
      `Move ${name} up in queue`
    );
    down = createActionButton(
      'Down',
      'queue-item-move-down',
      item,
      () => state.deps.reorderQueueItem(item.id, 'down'),
      `Move ${name} down in queue`
    );
    const remove = createActionButton(
      'Remove',
      'queue-item-remove',
      item,
      () => state.deps.removeFromQueue(item.id),
      `Remove ${name} from queue`
    );
    actions.append(up, down, remove);
    // The shortcut listens on the row so it works from any control inside
    // it. The row itself is deliberately not focusable: a long queue would
    // otherwise add hundreds of extra tab stops.
    row.addEventListener('keydown', (event) => {
      if (!event.altKey || (event.key !== 'ArrowUp' && event.key !== 'ArrowDown')) return;
      event.preventDefault();
      const direction: QueueDirection = event.key === 'ArrowUp' ? 'up' : 'down';
      if ((direction === 'up' && up?.disabled) || (direction === 'down' && down?.disabled)) return;
      void Promise.resolve(state.deps.reorderQueueItem(item.id, direction));
    });
  } else if (!repair && (item.status === 'failed' || item.status === 'cancelled')) {
    // A plain retry of a refused playlist is refused again.
    const retry = item.playlistRefused
      ? createActionButton(
          'Entire Playlist',
          'queue-item-playlist',
          item,
          () => state.deps.retryQueueItem(item.id, true),
          `Download the entire playlist for ${name}`
        )
      : createActionButton(
          item.status === 'failed' ? 'Retry' : 'Requeue',
          'queue-item-retry',
          item,
          () => state.deps.retryQueueItem(item.id),
          `${item.status === 'failed' ? 'Retry' : 'Requeue'} ${name}`
        );
    const copy = createActionButton(
      'Copy Details',
      'queue-item-copy',
      item,
      () => state.deps.copyDiagnostics(state.item),
      `Copy Details for ${name}`
    );
    actions.append(retry, copy);
  } else if (item.status === 'completed' && item.outputPath && deps.openFileLocation) {
    actions.append(
      createActionButton(
        'Open Folder',
        'queue-item-open',
        item,
        () => state.deps.openFileLocation?.(item.outputPath as string, item.id),
        `Open folder containing ${name}`
      )
    );
  }
  if (item.status === 'completed' || item.status === 'failed' || item.status === 'cancelled') {
    actions.append(
      createActionButton(
        'Remove',
        'queue-item-remove',
        item,
        () => state.deps.removeFromQueue(item.id),
        `Remove ${name} from queue`
      )
    );
  }

  row.append(statusEl, srEl, content);
  if (actions.childElementCount > 0) row.appendChild(actions);

  if (item.status === 'failed' || item.status === 'cancelled') {
    const details = document.createElement('details');
    details.className = 'queue-item-details';
    details.open = detailsOpen;
    const summary = document.createElement('summary');
    // The focus restore after a broadcast finds controls by these keys.
    summary.dataset.queueId = item.id;
    summary.dataset.queueAction = 'details';
    summary.textContent = item.status === 'failed' ? 'Failure Details' : 'Cancellation Details';
    const message = document.createElement('p');
    message.textContent =
      item.error ||
      (item.status === 'cancelled'
        ? 'This item was cancelled before it completed.'
        : 'The download failed without additional diagnostic information.');
    details.append(summary, message);
    row.appendChild(details);
  }

  if (error) row.appendChild(buildRowError(error));
  const labels = Array.from(actions.querySelectorAll('button'), (button) => ({
    button,
    label: button.getAttribute('aria-label'),
  }));
  let currentPosition = 0;
  function updatePosition(position: number, first: boolean, last: boolean) {
    if (currentPosition !== position) {
      currentPosition = position;
      for (const { button, label } of labels)
        button.setAttribute('aria-label', `${label}, item ${position}`);
    }
    if (up) updateBoundary(up, first, uiMessages().queue.first);
    if (down) updateBoundary(down, last, uiMessages().queue.last);
  }
  return state;
}

function sameContent(previous: QueueItem, item: QueueItem) {
  return (
    previous.status === item.status &&
    previous.url === item.url &&
    previous.needsFolder === item.needsFolder &&
    previous.playlistRefused === item.playlistRefused &&
    previous.filename === item.filename &&
    previous.outputPath === item.outputPath &&
    previous.sizeBytes === item.sizeBytes &&
    previous.error === item.error
  );
}

function reconcileRows(queueList: HTMLElement, queue: QueueItem[], deps: QueueDeps) {
  const rows = renderedLists.get(queueList) ?? new Map<string, QueueRow>();
  renderedLists.set(queueList, rows);
  const ids = new Set(queue.map((item) => item.id));
  for (const [id, state] of rows) {
    if (ids.has(id)) continue;
    state.element.remove();
    rows.delete(id);
  }
  const pendingCount = queue.reduce((count, item) => count + Number(item.status === 'pending'), 0);
  let pending = 0;
  let cursor = queueList.firstElementChild;
  queue.forEach((item, index) => {
    if (item.status === 'pending') pending++;
    const error = deps.rowErrorFor?.(item) ?? null;
    let state = rows.get(item.id);
    if (
      !state ||
      state.element.parentElement !== queueList ||
      !sameContent(state.item, item) ||
      state.error !== error ||
      !!state.deps.openFileLocation !== !!deps.openFileLocation
    ) {
      const open = state?.element.querySelector('details')?.open ?? false;
      const replacement = createQueueRow(item, deps, error, open);
      if (state?.element.parentElement === queueList) {
        state.element.replaceWith(replacement.element);
        if (cursor === state.element) cursor = replacement.element;
      }
      state = replacement;
      rows.set(item.id, state);
    } else {
      state.item = item;
      state.deps = deps;
      if (item.status === 'downloading')
        updateQueueItemProgress(item, { queueList, queueSection: null, queueCount: null });
    }
    state.updatePosition(index + 1, pending === 1, pending === pendingCount);
    if (state.element !== cursor) queueList.insertBefore(state.element, cursor);
    cursor = state.element.nextElementSibling;
  });
  // Drop the old empty state or any orphaned elements on a resync.
  while (cursor) {
    const orphan = cursor;
    cursor = cursor.nextElementSibling;
    orphan.remove();
  }
}

/** Returns true when a requested focus target (row control or panel input) was focused. */
export function renderQueue(queue: QueueItem[], elements: QueueElements, deps: QueueDeps): boolean {
  const { queueList, queueSection, queueCount } = elements;
  const {
    focusQueueItemId = null,
    focusQueueAction = null,
    focusPanelRequested = false,
    focusPanelControl = null,
  } = deps;

  if (!queueList || !queueSection) return false;
  // A reorder can detach the focused control, and a status change can
  // replace its row. Restore it by ID and action if still available.
  const focused = document.activeElement;
  const focusedRestore =
    !focusQueueItemId && focused instanceof HTMLElement && queueList.contains(focused)
      ? { id: focused.dataset.queueId, action: focused.dataset.queueAction }
      : null;
  if (queueCount && queueCount.textContent !== String(queue.length))
    queueCount.textContent = String(queue.length);
  if (queue.length === 0) {
    queueSection.classList.remove('has-items');
    renderedLists.delete(queueList);
    queueList.replaceChildren();
    const emptyMessage = document.createElement('p');
    emptyMessage.className = 'queue-empty-message';
    // The list container has role="list", so its only child must be a listitem.
    emptyMessage.setAttribute('role', 'listitem');
    emptyMessage.textContent = 'No items in queue. Paste one or more links above to get started.';
    queueList.appendChild(emptyMessage);
    if (focusPanelRequested && focusPanelControl) {
      focusPanelControl.focus();
      return true;
    }
    return false;
  }

  queueSection.classList.add('has-items');
  reconcileRows(queueList, queue, deps);

  if (!focusQueueItemId && focusedRestore?.id && focusedRestore.action) {
    const row = findQueueRow(queueList, focusedRestore.id);
    const target = row
      ? Array.from(row.querySelectorAll<HTMLElement>('[data-queue-action]')).find(
          (control) =>
            control.dataset.queueAction === focusedRestore.action &&
            !control.hasAttribute('disabled')
        )
      : null;
    target?.focus();
  }

  let focusApplied = false;
  if (focusQueueItemId) {
    // Prefer an enabled control: after a retry or removal the first action can
    // be disabled (for example "Up" on the new first item), and focusing a
    // disabled button silently drops focus to the body.
    const focusRow = findQueueRow(queueList, focusQueueItemId);
    const focusTarget = focusRow
      ? Array.from(focusRow.querySelectorAll<HTMLElement>('[data-queue-action]')).find(
          (control) =>
            !control.hasAttribute('disabled') &&
            (focusQueueAction === null || control.dataset.queueAction === focusQueueAction)
        )
      : undefined;
    if (focusTarget) {
      focusTarget.focus();
      focusApplied = true;
    } else if (focusPanelRequested && focusPanelControl) {
      focusPanelControl.focus();
      focusApplied = true;
    }
  } else if (focusPanelRequested && focusPanelControl) {
    focusPanelControl.focus();
    focusApplied = true;
  }
  return focusApplied;
}
