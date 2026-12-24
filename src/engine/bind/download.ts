// Startup bindings for format fetching and the download button.
import { fetchFormats } from '../formats';
import { manualDownload, submitManualDownload } from '../manual-download';
import { readSubmissionSource } from '../presets';
import { submitQueueAdd } from '../queue-controller';
import { refs } from '../refs';
import { checkForUpdates } from '../updater-ui';
import { clearSubmittedUrl, syncPrimaryActionState, urlActionState } from '../url-actions';

/** "Add N to Queue": several links in the URL field. */
async function addPastedBatch() {
  const submitted = refs.urlInput?.value ?? '';
  const generation = urlActionState.inputGeneration;
  if (await submitQueueAdd(submitted)) clearSubmittedUrl(submitted, generation);
  syncPrimaryActionState();
}

/** Format fetching, the download button, and manual update checks. */
export function bindDownloadControls() {
  const { checkUpdateBtn, downloadBtn, fetchFormatsBtn } = refs;
  if (fetchFormatsBtn) {
    fetchFormatsBtn.onclick = fetchFormats;
  }

  // download button
  if (downloadBtn) {
    downloadBtn._originalClick = function () {
      // One submission at a time.
      if (manualDownload.requestId !== null) return;
      urlActionState.hasUrlValidationIntent = true;
      syncPrimaryActionState();
      if (urlActionState.pendingBatchUrls.length > 1) void addPastedBatch();
      else void submitManualDownload(readSubmissionSource(refs.urlInput?.value ?? ''));
    };
    downloadBtn.onclick = downloadBtn._originalClick;
  }

  if (checkUpdateBtn) {
    checkUpdateBtn.onclick = checkForUpdates;
  }
}
