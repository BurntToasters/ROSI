// Startup bindings for the URL field and preview.
import { getModifierKeyName, isValidUrl } from '../core';
import { refreshEffectiveOptionsSummary } from '../messages';
import { clearDownloadResult } from '../manual-download';
import { hideVideoPreview, previewState } from '../preview';
import {
  cancelScheduledPreview,
  previewController,
  runManualVideoPreview,
} from '../preview-controller';
import { extractQueueLinks } from '../queue-controller';
import { refs } from '../refs';
import { showToast } from '../ui-helpers';
import {
  isDownloadButtonIdle,
  syncPrimaryActionState,
  updateUrlButtons,
  urlActionState,
} from '../url-actions';
import { api } from '../../api';

type ExtractedLinks = Awaited<ReturnType<typeof extractQueueLinks>>;

/**
 * Link-looking tokens from pasted or dropped text, in order and not
 * normalized. Keeping the user's tokens preserves a batch that the backend
 * collapses to one URL, and keeps rejected tokens so a submit reports the same
 * count. Comment lines and prose are not links and stay out of the field.
 */
function linkTokens(text: string): string[] {
  const tokens: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    const trimmedLine = line.trim();
    if (!trimmedLine || trimmedLine.startsWith('#')) continue;
    for (const token of trimmedLine.split(/\s+/)) {
      const lower = token.toLowerCase();
      if (isValidUrl(token) || token.includes('://') || lower.startsWith('www.')) {
        tokens.push(token);
      }
    }
  }
  return tokens;
}

/**
 * The URL field value after a paste or drop. The batch hint counts only
 * `isValidUrl` tokens, so two raw links that normalize to one must both stay
 * in the field for the button and the submit path to keep that intent. A
 * single link is stored normalized; plain text is only kept for a paste.
 */
function fieldValueAfterExtraction(
  text: string,
  extracted: ExtractedLinks,
  keepPlainText: boolean
): string {
  const urls = extracted.ok ? extracted.data.urls : [];
  // A drop with nothing valid keeps whatever the field already had and gets
  // the warning, so rejected tokens cannot replace a useful URL.
  if (!keepPlainText && urls.length === 0) return '';
  const tokens = linkTokens(text);
  const hintCount = new Set(tokens.filter((token) => isValidUrl(token))).size;
  if (hintCount > 1) return tokens.join(' ');
  if (urls.length > 1) return urls.join(' ');
  if (urls.length === 1) return urls[0] as string;
  return keepPlainText ? text.trim() : '';
}

/**
 * Replaces a pasted multiline batch in place. The field is a single-line input,
 * so the native paste drops the newlines and joins the links into one broken
 * URL. Only that shape is taken over: the current selection is replaced with
 * the space-separated link tokens, so a single link, plain text, or a batch
 * with one distinct URL keeps the browser's native paste.
 */
function replaceWithPastedBatch(event: ClipboardEvent, input: HTMLInputElement) {
  const clipboard = event.clipboardData;
  const text = clipboard ? clipboard.getData('text/plain') || clipboard.getData('text') : '';
  if (!text.includes('\n') && !text.includes('\r')) return;
  const tokens = linkTokens(text);
  if (new Set(tokens.filter((token) => isValidUrl(token))).size < 2) return;
  const value = tokens.join(' ');
  event.preventDefault();
  // setRangeText does not fire input, so run the same edit and validation path
  // a typed change uses; it also keeps the caret after the inserted batch.
  const start = input.selectionStart ?? input.value.length;
  const end = input.selectionEnd ?? start;
  input.setRangeText(value, start, end, 'end');
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

/** URL field: clear, paste, drop, and preview buttons. */
export function bindUrlInput() {
  const {
    clearUrlBtn,
    downloadBtn,
    downloadCard,
    pasteUrlBtn,
    previewBtn,
    previewCloseBtn,
    urlInput,
  } = refs;
  if (clearUrlBtn && urlInput) {
    clearUrlBtn.addEventListener('click', () => {
      urlActionState.inputGeneration += 1;
      urlInput.value = '';
      urlInput.focus();
      urlActionState.hasUrlValidationIntent = false;
      updateUrlButtons();
      // Clearing sets the value in code, so no input event reaches the summary.
      refreshEffectiveOptionsSummary();
    });
    urlInput.addEventListener('input', () => {
      urlActionState.inputGeneration += 1;
      urlActionState.hasUrlValidationIntent = true;
      // A new link means a new download, not the last one's result.
      clearDownloadResult();
      updateUrlButtons();
    });
    urlInput.addEventListener('blur', () => {
      urlActionState.hasUrlValidationIntent = true;
      syncPrimaryActionState();
    });
    urlInput.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter') return;
      e.preventDefault();
      // Enter starts only the idle Download action. During a download the same
      // button is Cancel, and after one it opens the folder, so Enter does nothing.
      if (!isDownloadButtonIdle()) return;
      if (downloadBtn && !downloadBtn.disabled) {
        downloadBtn.click();
      } else {
        urlActionState.hasUrlValidationIntent = true;
        syncPrimaryActionState();
      }
    });
    updateUrlButtons();
  }

  if (urlInput) {
    urlInput.addEventListener('paste', (e) => {
      replaceWithPastedBatch(e, urlInput);
    });
  }

  if (pasteUrlBtn && urlInput) {
    pasteUrlBtn.addEventListener('click', async () => {
      // Claim this paste before the first await: any later edit, clear, paste, or
      // drop bumps the generation, so a stale reply can never write the field.
      const generation = urlActionState.inputGeneration + 1;
      urlActionState.inputGeneration = generation;
      try {
        const text = await navigator.clipboard.readText();
        if (generation !== urlActionState.inputGeneration) return;
        if (!text || !text.trim()) return;
        const extracted = await extractQueueLinks(text);
        if (generation !== urlActionState.inputGeneration) return;
        urlInput.value = fieldValueAfterExtraction(text, extracted, true);
        urlInput.dispatchEvent(new Event('input'));
        urlInput.focus();
        urlActionState.hasUrlValidationIntent = true;
        syncPrimaryActionState();
      } catch {
        // A failure after the user moved on must not add a stale message.
        if (generation !== urlActionState.inputGeneration) return;
        showToast(`Unable to read clipboard. Try pasting with ${getModifierKeyName()}+V.`, {
          type: 'info',
        });
      }
    });
  }

  if (downloadCard && urlInput) {
    downloadCard.addEventListener('dragover', (e) => {
      e.preventDefault();
      downloadCard.classList.add('drag-over');
    });
    downloadCard.addEventListener('dragleave', () => {
      downloadCard.classList.remove('drag-over');
    });
    downloadCard.addEventListener('drop', async (e) => {
      const dragEvent = e as DragEvent;
      dragEvent.preventDefault();
      downloadCard.classList.remove('drag-over');
      const dt = dragEvent.dataTransfer;
      const text = dt ? dt.getData('text/uri-list') || dt.getData('text/plain') : '';
      if (!text.trim()) return;
      // Claim this drop before extracting: a later edit, clear, paste, or drop
      // bumps the generation, so only the latest intent may write the field.
      const generation = urlActionState.inputGeneration + 1;
      urlActionState.inputGeneration = generation;
      const extracted = await extractQueueLinks(text);
      if (generation !== urlActionState.inputGeneration) return;
      const value = fieldValueAfterExtraction(text, extracted, false);
      if (value && urlInput) {
        urlInput.value = value;
        urlInput.dispatchEvent(new Event('input'));
        urlActionState.hasUrlValidationIntent = true;
        syncPrimaryActionState();
      } else {
        showToast('Dropped content did not contain a valid http or https link.', {
          type: 'warning',
        });
      }
    });
  }
  if (previewBtn) {
    previewBtn._originalClick = runManualVideoPreview;
    previewBtn.onclick = runManualVideoPreview;
  }
  if (previewCloseBtn) {
    previewCloseBtn.addEventListener('click', () => {
      if (api.cancelVideoInfo) api.cancelVideoInfo();
      cancelScheduledPreview();
      previewState.previewAbort?.();
      hideVideoPreview();
      previewController.lastPreviewUrl = null;
      // The URL did not change, so a later sync must not treat it as new: that
      // would reset the playlist scope and bring the hidden preview back.
      previewController.previewTargetUrl = urlInput?.value.trim() || null;
    });
  }
}
