// Main window entry. Order matters: the API module evaluates before the engine,
// and the engine uses it at call time. Icons swap the markup placeholders when
// they load, so they are imported before the engine.
import { waitForPrepareForCloseListener } from './api';
import './modules/icons';
import './rosiEngine';
import { call } from './commands';
import { restoreManualDownload } from './engine/manual-download';
import { installE2eHookIfEnabled } from './e2e-hook';

window.addEventListener('load', () => {
  void (async () => {
    await window.__ROSI_RENDERER_STARTUP_READY__;
    await waitForPrepareForCloseListener();
    await restoreManualDownload();
    try {
      await installE2eHookIfEnabled();
    } catch (error) {
      console.error('[rosi] E2E hook failed', error);
    }
    await call('mark_main_window_ready');
  })().catch((error: unknown) => {
    console.error('[rosi] main renderer readiness failed', error);
  });
});
