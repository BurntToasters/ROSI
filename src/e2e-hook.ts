// Compile-time gated WebDriver guest plugin for unpackaged E2E builds only.
// Comparing the Vite define directly lets Rollup drop this chunk in
// production builds.
import { invoke } from '@tauri-apps/api/core';
import { api, type RosiRendererApi } from './api';
import * as coreModule from './engine/core';
import * as overlaysModule from './engine/overlays';
import * as settingsModule from './engine/settings-store';
import * as dockModule from './modules/dock';
import * as iconsModule from './modules/icons';
import * as uiModule from './modules/ui';

type Request = Partial<RosiDownloadRequestOptions>;

// Commands the renderer no longer calls, which only specs still use. Rust builds
// them with the e2e feature (src-tauri/src/e2e_adapters.rs).
interface E2eAdapters {
  getSettings: () => Promise<RosiSettings>;
  saveSettings: (
    settings: Partial<RosiSettings>,
    forMedia?: boolean
  ) => Promise<RosiIpcResult<RosiSettings>>;
  downloadVideo: (options: Request) => Promise<
    RosiIpcResult<{
      started: boolean;
      sessionId: number;
      expectMerge: boolean;
      expectConvert: boolean;
    }>
  >;
  addToQueue: (
    urls: string[],
    options?: Request
  ) => Promise<RosiIpcResult<{ added: number; skipped: number }>>;
  resolveDownloadOptions: (options: Request) => Promise<RosiIpcResult<RosiDownloadRequestOptions>>;
  detectGpu: () => Promise<{ nvidia: boolean; amd: boolean; intel: boolean }>;
}

export async function installE2eHookIfEnabled(): Promise<void> {
  if (import.meta.env.VITE_ROSI_E2E !== '1') return;
  await import('@wdio/tauri-plugin');
  // Added to the same object, so a method a spec replaces is seen everywhere.
  const adapters: E2eAdapters = {
    getSettings: () => invoke('e2e_get_settings'),
    saveSettings: (settings, forMedia) =>
      invoke('e2e_save_settings', forMedia === true ? { settings, forMedia: true } : { settings }),
    downloadVideo: (options) => invoke('e2e_download_video', { options }),
    addToQueue: (urls, options) => invoke('e2e_add_to_queue', { urls, options: options ?? null }),
    resolveDownloadOptions: (options) => invoke('e2e_resolve_download_options', { options }),
    detectGpu: () => invoke('e2e_detect_gpu'),
  };
  (
    window as Window & {
      __ROSI_E2E__?: {
        ready: boolean;
        api: RosiRendererApi & E2eAdapters;
        modules: {
          core: typeof coreModule;
          dock: typeof dockModule;
          ui: typeof uiModule;
          icons: typeof iconsModule;
          overlays: typeof overlaysModule;
          settings: typeof settingsModule;
        };
      };
    }
  ).__ROSI_E2E__ = {
    ready: true,
    api: Object.assign(api, adapters),
    modules: {
      core: coreModule,
      dock: dockModule,
      ui: uiModule,
      icons: iconsModule,
      overlays: overlaysModule,
      settings: settingsModule,
    },
  };
}
