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
  retryQueueItem: (id: string) => Promise<unknown> | unknown;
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

// Item ids whose failure or cancellation details the user opened. Broadcasts
// rebuild every row, so the open state lives here and is applied on each render.
const openDetailIds = new Set<string>();

// window.rosiMessages is published by engine/messages.ts before any render runs.
const uiMessages = () => window.rosiMessages as NonNullable<Window['rosiMessages']>;

export function resolveQueueSectionElement(root?: Document) {
  const doc = root ?? document;
  return doc.getElementById('queueSection') || doc.getElementById('queue-section');
}

function getHostname(url: string) {
  return hostFromUrl(url) || url.slice(0, 40);
}

/**
 * Find a row by id without building a selector, so no CSS.escape dependency
 * and no chance of a crafted id breaking the lookup.
 */
function findQueueRow(queueList: HTMLElement, id: string): HTMLElement | null {
  const rows = queueList.querySelectorAll<HTMLElement>('.queue-item');
  for (const row of rows) {
    if (row.dataset.queueId === id) return row;
  }
  return null;
}

function getUrlDisplay(url: string) {
  try {
    const parsed = new URL(url);
    return parsed.hostname + parsed.pathname.slice(0, 40);
  } catch {
    return url.slice(0, 56);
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
    className === 'queue-item-retry'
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
      button.disabled = false;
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
  Array.from(row.children)
    .filter((child) => child.classList.contains('queue-item-error'))
    .forEach((child) => child.remove());
  if (message) row.appendChild(buildRowError(message));
  return true;
}

/** Returns true when a requested focus target (row control or panel input) was focused. */
export function renderQueue(queue: QueueItem[], elements: QueueElements, deps: QueueDeps): boolean {
  const { queueList, queueSection, queueCount } = elements;
  const {
    removeFromQueue,
    retryQueueItem,
    reorderQueueItem,
    copyDiagnostics,
    openFileLocation,
    focusQueueItemId = null,
    focusQueueAction = null,
    focusPanelRequested = false,
    focusPanelControl = null,
    rowErrorFor,
  } = deps;

  if (!queueList || !queueSection) return false;
  // Forget open state for items that no longer show details.
  for (const id of Array.from(openDetailIds)) {
    const stillShowsDetails = queue.some(
      (item) => item.id === id && (item.status === 'failed' || item.status === 'cancelled')
    );
    if (!stillShowsDetails) openDetailIds.delete(id);
  }
  // Broadcasts re-render the whole list; keep keyboard focus on the same
  // control when it still exists afterwards.
  const focused = document.activeElement;
  const focusedRestore =
    !focusQueueItemId && focused instanceof HTMLElement && queueList.contains(focused)
      ? { id: focused.dataset.queueId, action: focused.dataset.queueAction }
      : null;
  if (queueCount) queueCount.textContent = String(queue.length);
  if (queue.length === 0) {
    queueSection.classList.remove('has-items');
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

  const pendingItems = queue.filter((item) => item.status === 'pending');
  queueSection.classList.add('has-items');
  queueList.replaceChildren();
  const fragment = document.createDocumentFragment();

  queue.forEach((item) => {
    const hostname = getHostname(item.url);
    const statusLabel = STATUS_LABELS[item.status];
    const row = document.createElement('div');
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
    title.title = item.filename || item.url;
    title.textContent = item.filename || getUrlDisplay(item.url);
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

    if (item.status === 'pending') {
      const pendingIndex = pendingItems.findIndex((candidate) => candidate.id === item.id);
      const up = createActionButton(
        'Up',
        'queue-item-move-up',
        item,
        () => reorderQueueItem(item.id, 'up'),
        `Move ${hostname} up in queue`
      );
      up.disabled = pendingIndex <= 0;
      if (up.disabled) {
        up.title = uiMessages().queue.first;
        up.setAttribute('aria-description', uiMessages().queue.first);
      }
      const down = createActionButton(
        'Down',
        'queue-item-move-down',
        item,
        () => reorderQueueItem(item.id, 'down'),
        `Move ${hostname} down in queue`
      );
      down.disabled = pendingIndex === pendingItems.length - 1;
      if (down.disabled) {
        down.title = uiMessages().queue.last;
        down.setAttribute('aria-description', uiMessages().queue.last);
      }
      const remove = createActionButton(
        'Remove',
        'queue-item-remove',
        item,
        () => removeFromQueue(item.id),
        `Remove ${hostname} from queue`
      );
      actions.append(up, down, remove);
      // The shortcut listens on the row so it works from any control inside
      // it. The row itself is deliberately not focusable: a long queue would
      // otherwise add hundreds of extra tab stops.
      row.addEventListener('keydown', (event) => {
        if (!event.altKey || (event.key !== 'ArrowUp' && event.key !== 'ArrowDown')) return;
        event.preventDefault();
        const direction: QueueDirection = event.key === 'ArrowUp' ? 'up' : 'down';
        if ((direction === 'up' && up.disabled) || (direction === 'down' && down.disabled)) return;
        void Promise.resolve(reorderQueueItem(item.id, direction));
      });
    } else if (item.status === 'failed' || item.status === 'cancelled') {
      const retry = createActionButton(
        item.status === 'failed' ? 'Retry' : 'Requeue',
        'queue-item-retry',
        item,
        () => retryQueueItem(item.id),
        `${item.status === 'failed' ? 'Retry' : 'Requeue'} ${hostname}`
      );
      const copy = createActionButton(
        'Copy Details',
        'queue-item-copy',
        item,
        () => copyDiagnostics(item),
        `Copy diagnostics for ${hostname}`
      );
      actions.append(retry, copy);
    } else if (item.status === 'completed' && item.outputPath && openFileLocation) {
      actions.append(
        createActionButton(
          'Open Folder',
          'queue-item-open',
          item,
          () => openFileLocation(item.outputPath as string, item.id),
          `Open folder containing ${item.filename || hostname}`
        )
      );
    }
    if (item.status === 'completed' || item.status === 'failed' || item.status === 'cancelled') {
      actions.append(
        createActionButton(
          'Remove',
          'queue-item-remove',
          item,
          () => removeFromQueue(item.id),
          `Remove ${item.filename || hostname} from queue`
        )
      );
    }

    row.append(statusEl, srEl, content);
    if (actions.childElementCount > 0) row.appendChild(actions);

    if (item.status === 'failed' || item.status === 'cancelled') {
      const details = document.createElement('details');
      details.className = 'queue-item-details';
      details.open = openDetailIds.has(item.id);
      const itemId = item.id;
      details.addEventListener('toggle', () => {
        if (details.open) openDetailIds.add(itemId);
        else openDetailIds.delete(itemId);
      });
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

    const rowError = rowErrorFor?.(item) ?? null;
    if (rowError) row.appendChild(buildRowError(rowError));

    fragment.appendChild(row);
  });

  queueList.appendChild(fragment);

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
