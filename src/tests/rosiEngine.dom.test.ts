// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';

// This suite has never rendered Lucide icons: the icons module was not loaded
// here, so icon-only buttons kept their text labels. The stub keeps that fixture.
vi.mock('../modules/icons', () => ({
  icon: () => null,
  initializeIcons: () => {},
  parseStatus: (text: string) => ({ icon: null, tone: null, text }),
  renderStatus: (target: HTMLElement, text: string) => {
    target.textContent = text;
  },
}));

const REPO = path.resolve(__dirname, '..', '..');
const RENDERER = path.join(REPO, 'src');
const INDEX_HTML = path.join(RENDERER, 'index.html');
// Extract the <body> markup from the real index.html (minus its <script> tags,
// which we run ourselves) so the engine binds against the shipping DOM.
const bodyHtml = (() => {
  const html = fs.readFileSync(INDEX_HTML, 'utf-8');
  const match = html.match(/<body>([\s\S]*?)<\/body>/i);
  const inner = match?.[1] ?? '';
  return inner.replace(/<script[\s\S]*?<\/script>/gi, '');
})();

// The engine reads the API through its module. Each test swaps in its mock.
const apiMock = vi.hoisted(() => ({ current: {} as unknown }));
vi.mock('../api', () => ({
  get api() {
    return apiMock.current;
  },
}));

interface MockApi {
  [key: string]: ReturnType<typeof vi.fn> | (() => unknown);
}

// The one submission a click sends.
function submission(action: 'download' | 'queue', source: object) {
  return {
    requestId: expect.any(String),
    action,
    source: expect.objectContaining({ kind: 'fields', ...source }),
    ticket: expect.objectContaining({ clientId: 1 }),
  };
}

function appInfo(overrides: object = {}) {
  return {
    version: '4.1.0',
    isBeta: false,
    channel: 'github',
    platform: 'darwin',
    flatpak: false,
    packaged: false,
    ...overrides,
  };
}

// One activity row as Rust sends it.
function activityRow(overrides: { id: string; [key: string]: unknown }) {
  return {
    class: 'success',
    title: overrides.id,
    host: 'example.com',
    profile: null,
    presetName: null,
    sizeBytes: null,
    savedCount: 0,
    failedCount: 0,
    revealPath: null,
    url: 'https://example.com/video',
    error: null,
    errorKind: null,
    completedAt: Date.now(),
    canReplay: true,
    ...overrides,
  };
}

function defaultSettings() {
  return {
    settingsVersion: 7,
    theme: 'dark',
    showConsoleOutput: false,
    dockTab: 'queue',
    dockCollapsed: false,
    downloadMode: 'compatible',
    downloadPresets: [],
    askDownloadLocation: false,
    advancedOptions: false,
    audioOnly: false,
    audioFormat: 'mp3',
    convertEnabled: false,
    convertFormat: 'mp4',
    keepOriginalAfterConvert: true,
    firstLaunch: false,
    hookBrowser: false,
    browserChoice: 'Chrome',
    animateBackground: true,
    flatUi: false,
    notifications: true,
    denoReminderDismissed: true,
    gpuAcceleration: false,
    gpuType: 'auto',
    bestQuality: false,
    ffmpegPath: '',
    upstreamProxy: '',
    downloadFolder: '',
    hideSupportModal: true,
    checkUpdatesOnStartup: false,
    updateChannel: 'auto',
    writeSubtitles: false,
    subtitleLangs: 'en',
    embedThumbnail: false,
    embedMetadata: false,
    sponsorblockRemove: false,
    showTaskbarProgress: true,
  };
}

function buildMockApi(overrides: Partial<MockApi> = {}): MockApi {
  const noop = () => () => {};
  const ok = (data: unknown) => Promise.resolve({ ok: true, data });
  // Stands in for the Rust settings authority: one client that applies what it is sent.
  let stored: Record<string, unknown> = defaultSettings();
  let revision = 0;
  const snapshot = () => ({
    settings: stored,
    available: true,
    revision: ++revision,
    privacyEpoch: 0,
    clientId: 1,
  });
  const api: MockApi = {
    getSettings: vi.fn(() => Promise.resolve(defaultSettings())),
    openSettings: vi.fn(async () => {
      stored = await (api.getSettings as () => Promise<typeof stored>)();
      return snapshot();
    }),
    updateSettings: vi.fn(
      (_clientId: number, seq: number, change: { patch?: object; mode?: string }) => {
        stored = { ...stored, ...change.patch };
        if (change.mode) stored = { ...stored, downloadMode: change.mode };
        return ok({ snapshot: snapshot(), seq, rejected: [], status: 'saved' });
      }
    ),
    resetSettings: vi.fn(),
    getAppInfo: vi.fn(() => Promise.resolve(appInfo())),
    checkDenoInstalled: vi.fn(() => Promise.resolve(true)),
    getQueue: vi.fn(() => Promise.resolve([])),
    getQueueSnapshot: vi.fn(() =>
      Promise.resolve({ revision: 0, items: [], running: false, pauseReason: null })
    ),
    lookUpFormats: vi.fn(() => ok({ formats: [] })),
    lookUpVideo: vi.fn(() => ok(null)),
    cancelVideoInfo: vi.fn(),
    selectDownloadLocation: vi.fn(() => Promise.resolve(null)),
    // Answers like submit_download for a request Rust accepts.
    submitDownload: vi.fn(({ action }: { action: string }) =>
      ok(
        action === 'queue'
          ? { status: 'queued', added: 1, skipped: 0, rejected: 0 }
          : { status: 'started', sessionId: 1, expectMerge: false, expectConvert: false }
      )
    ),
    describeSubmission: vi.fn(() => ok({ request: {}, needsFormat: false })),
    cancelDownload: vi.fn(),
    cancelFormats: vi.fn(),
    // Answers like extract_queue_urls for plain http(s) tokens.
    extractQueueUrls: vi.fn((text: string) => {
      const urls: string[] = [];
      for (const token of text.split(/\s+/)) {
        if (/^https?:\/\//.test(token) && !urls.includes(token)) urls.push(token);
      }
      return ok({ urls, rejected: [], rejectedCount: 0 });
    }),
    removeFromQueue: vi.fn(() => ok(undefined)),
    retryQueueItem: vi.fn(() => ok(undefined)),
    reorderQueueItem: vi.fn(() => ok(undefined)),
    clearQueue: vi.fn(() => ok(undefined)),
    startQueue: vi.fn(() => ok({ started: true })),
    cancelQueue: vi.fn(() => ok(undefined)),
    getStats: vi.fn(() => Promise.resolve({})),
    resetStats: vi.fn(() => ok(undefined)),
    getDefaultSettings: vi.fn(() => ok(defaultSettings())),
    getDownloadActivity: vi.fn(() => ok({ revision: 1, rows: [] })),
    clearDownloadActivity: vi.fn(() => ok({ revision: 1, rows: [] })),
    openExternal: vi.fn(() => ok({ opened: true })),
    openFileLocation: vi.fn(() => ok({ opened: true })),
    exportSettings: vi.fn(() => ok({ exported: true })),
    importSettings: vi.fn(() => ok({ imported: true })),
    checkForUpdates: vi.fn(() => Promise.resolve(null)),
    cancelUpdateDownload: vi.fn(),
    restartApp: vi.fn(),
    logError: vi.fn(),
    notifySettingsFlushed: vi.fn(),
    installDeno: vi.fn(() => Promise.resolve({ success: true })),
    onProgress: noop,
    onJobProgress: noop,
    onMenuAction: noop,
    onComplete: noop,
    onDownloadComplete: noop,
    onDownloadActivityUpdate: noop,
    onQueueUpdate: noop,
    onPrepareForClose: noop,
    onUpdaterProgress: noop,
    onSettingsImported: noop,
    onSettingsChanged: noop,
    ...overrides,
  };
  return api;
}

const flush = async (ms = 0) => {
  await new Promise((r) => setTimeout(r, ms));
};

// The engine registers document-level listeners (focusin, keydown) that would
// otherwise accumulate across tests in this shared jsdom document. Track and
// remove them between tests for isolation.
const trackedDocListeners: Array<[string, EventListenerOrEventListenerObject, unknown]> = [];
const realDocAdd = document.addEventListener.bind(document);
document.addEventListener = ((
  type: string,
  listener: EventListenerOrEventListenerObject,
  opts?: unknown
) => {
  trackedDocListeners.push([type, listener, opts]);
  return realDocAdd(type, listener, opts as boolean);
}) as typeof document.addEventListener;

function clearTrackedDocListeners() {
  for (const [type, listener, opts] of trackedDocListeners) {
    document.removeEventListener(type, listener, opts as boolean);
  }
  trackedDocListeners.length = 0;
}

// Load the engine into the current jsdom window with a mock api, then fire the
// DOMContentLoaded the engine waits on.
async function loadEngine(api: MockApi) {
  document.body.innerHTML = bodyHtml;
  apiMock.current = api;
  // matchMedia is not implemented in jsdom; stub it for theme resolution.
  (window as unknown as { matchMedia: unknown }).matchMedia = (query: string) => ({
    matches: false,
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
  });
  // Fresh module instances per test, so engine and module state never leak
  // between tests. The engine imports the renderer modules directly.
  vi.resetModules();
  await import('../rosiEngine');
  document.dispatchEvent(new Event('DOMContentLoaded'));
  await flush(50);
}

describe('rosiEngine DOM wiring', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    clearTrackedDocListeners();
    document.body.innerHTML = '';
    localStorage.clear();
  });

  it('initializes and loads settings on DOMContentLoaded', async () => {
    const api = buildMockApi();
    await loadEngine(api);
    expect(api.openSettings).toHaveBeenCalled();
    expect(document.documentElement.dataset.theme).toBe('dark');
  });

  it('renders the app version into the version link', async () => {
    const api = buildMockApi();
    await loadEngine(api);
    expect(document.getElementById('versionLink')?.textContent).toBe('v4.1.0');
  });

  it('enables the download + preview buttons only for a valid URL', async () => {
    const api = buildMockApi();
    await loadEngine(api);
    const url = document.getElementById('url') as HTMLInputElement;
    const downloadBtn = document.getElementById('downloadBtn') as HTMLButtonElement;
    const previewBtn = document.getElementById('previewBtn') as HTMLButtonElement;

    url.value = 'not a url';
    url.dispatchEvent(new Event('input', { bubbles: true }));
    await flush();
    expect(downloadBtn.disabled).toBe(true);
    expect(previewBtn.disabled).toBe(true);

    url.value = 'https://youtube.com/watch?v=abc';
    url.dispatchEvent(new Event('input', { bubbles: true }));
    await flush();
    expect(downloadBtn.disabled).toBe(false);
    expect(previewBtn.disabled).toBe(false);
  });

  it('opens and closes the settings sidebar', async () => {
    const api = buildMockApi();
    await loadEngine(api);
    const sidebar = document.getElementById('sidebar') as HTMLElement;
    const click = (el: HTMLElement | null) =>
      el?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    expect(sidebar.classList.contains('open')).toBe(false);

    click(document.getElementById('settingsBtn'));
    await flush();
    expect(sidebar.classList.contains('open')).toBe(true);

    click(document.getElementById('closeSidebar'));
    await flush();
    expect(sidebar.classList.contains('open')).toBe(false);
  });

  it('persists a settings change when a toggle is flipped', async () => {
    const api = buildMockApi();
    await loadEngine(api);
    const notifications = document.getElementById('notificationsToggle') as HTMLInputElement;
    notifications.checked = false;
    notifications.dispatchEvent(new Event('change', { bubbles: true }));
    await flush();
    expect(api.updateSettings).toHaveBeenCalledWith(
      1,
      expect.any(Number),
      {
        type: 'patch',
        patch: { notifications: false },
      },
      false
    );
  });

  it('switches profiles and exposes Audio format choice', async () => {
    const api = buildMockApi({
      getSettings: vi.fn(() =>
        Promise.resolve({
          ...defaultSettings(),
          downloadMode: 'best-video',
          bestQuality: true,
        })
      ),
    });
    await loadEngine(api);

    (document.getElementById('profileAudioBtn') as HTMLButtonElement).click();
    await flush();

    expect(
      document.getElementById('profileAudioFormatContainer')?.classList.contains('hidden')
    ).toBe(false);
    // Rust derives the profile flags, so the renderer sends the chosen profile only.
    expect(api.updateSettings).toHaveBeenLastCalledWith(
      1,
      expect.any(Number),
      {
        type: 'setProfile',
        mode: 'audio',
      },
      false
    );
  });

  it('sends a pasted batch as one submission and leaves the folder to Rust', async () => {
    const api = buildMockApi({
      getSettings: vi.fn(() =>
        Promise.resolve({ ...defaultSettings(), askDownloadLocation: true })
      ) as unknown as ReturnType<typeof vi.fn>,
    });
    await loadEngine(api);

    const queueInput = document.getElementById('queueUrlInput') as HTMLTextAreaElement;
    queueInput.value = 'https://example.com/a\nhttps://example.com/b';
    (document.getElementById('addToQueueBtn') as HTMLButtonElement).click();
    await flush(30);

    expect(api.selectDownloadLocation).not.toHaveBeenCalled();
    expect(api.submitDownload).toHaveBeenCalledOnce();
    expect(api.submitDownload).toHaveBeenCalledWith(
      submission('queue', { text: 'https://example.com/a\nhttps://example.com/b' })
    );
  });

  it('keeps the queue text when the destination prompt is dismissed', async () => {
    const api = buildMockApi({
      submitDownload: vi.fn(() =>
        Promise.resolve({ ok: true, data: { status: 'cancelled', reason: 'folder' } })
      ),
    });
    await loadEngine(api);

    const queueInput = document.getElementById('queueUrlInput') as HTMLTextAreaElement;
    queueInput.value = 'https://example.com/a';
    (document.getElementById('addToQueueBtn') as HTMLButtonElement).click();
    await flush(30);

    expect(queueInput.value).toBe('https://example.com/a');
    expect(document.getElementById('queueStatusMessage')?.textContent).toBe(
      'Nothing was queued because no folder was chosen.'
    );
  });

  it('adds URLs to the queue via the queue input', async () => {
    const api = buildMockApi();
    await loadEngine(api);
    const queueInput = document.getElementById('queueUrlInput') as HTMLTextAreaElement;
    queueInput.value = 'https://example.com/a\nhttps://example.com/b';
    (document.getElementById('addToQueueBtn') as HTMLButtonElement).click();
    await flush();
    expect(api.submitDownload).toHaveBeenCalledWith(
      submission('queue', { text: 'https://example.com/a\nhttps://example.com/b' })
    );
  });

  it('sends playlist current with a selected preset so All/Range presets cannot override the radios', async () => {
    const api = buildMockApi({
      getSettings: vi.fn(() =>
        Promise.resolve({
          ...defaultSettings(),
          downloadPresets: [
            {
              id: 'p-all',
              name: 'Whole playlist',
              profile: 'best-video',
              playlist: { mode: 'all' },
            },
          ],
        })
      ) as unknown as ReturnType<typeof vi.fn>,
    });
    await loadEngine(api);

    const presetSelect = document.getElementById('downloadPresetSelect') as HTMLSelectElement;
    presetSelect.value = 'p-all';
    presetSelect.dispatchEvent(new Event('change', { bubbles: true }));

    // Radios only count once the playlist scope UI is visible (after a playlist preview).
    document.getElementById('playlistScope')?.classList.remove('hidden');
    const currentRadio = document.querySelector(
      'input[name="playlist-scope"][value="current"]'
    ) as HTMLInputElement;
    currentRadio.checked = true;

    // The visible scope applies only to the main URL, so the link is also the main URL.
    (document.getElementById('url') as HTMLInputElement).value = 'https://example.com/watch';
    const queueInput = document.getElementById('queueUrlInput') as HTMLTextAreaElement;
    queueInput.value = 'https://example.com/watch';
    (document.getElementById('addToQueueBtn') as HTMLButtonElement).click();
    await flush();

    expect(api.submitDownload).toHaveBeenCalledWith(
      submission('queue', {
        text: 'https://example.com/watch',
        mainUrl: 'https://example.com/watch',
        presetId: 'p-all',
        playlist: { mode: 'current' },
      })
    );
  });

  it('sends custom format IDs when queueing in advanced mode', async () => {
    const api = buildMockApi({
      getSettings: vi.fn(() =>
        Promise.resolve({
          ...defaultSettings(),
          downloadMode: 'custom',
          advancedOptions: true,
        })
      ) as unknown as ReturnType<typeof vi.fn>,
      lookUpFormats: vi.fn(() =>
        Promise.resolve({
          ok: true,
          data: {
            formats: [
              {
                formatId: '137',
                streamKind: 'video',
                vcodec: 'avc1.640028',
                resolution: '1920x1080',
                fps: 30,
              },
              { formatId: '140', streamKind: 'audio', acodec: 'mp4a.40.2' },
            ],
          },
        })
      ) as unknown as ReturnType<typeof vi.fn>,
    });
    await loadEngine(api);

    const urlInput = document.getElementById('url') as HTMLInputElement;
    urlInput.value = 'https://example.com/watch';
    urlInput.dispatchEvent(new Event('input', { bubbles: true }));
    (document.getElementById('fetchFormatsBtn') as HTMLButtonElement).click();
    await flush();

    const videoSelect = document.getElementById('videoFormat') as HTMLSelectElement;
    const audioSelect = document.getElementById('audioFormat') as HTMLSelectElement;
    videoSelect.value = '137';
    audioSelect.value = '140';

    const queueInput = document.getElementById('queueUrlInput') as HTMLTextAreaElement;
    queueInput.value = 'https://example.com/watch';
    (document.getElementById('addToQueueBtn') as HTMLButtonElement).click();
    await flush();

    expect(api.submitDownload).toHaveBeenCalledWith(
      submission('queue', { formats: { listed: true, video: '137', audio: '140' } })
    );
  });

  it('keeps the queue text when Rust refuses the settings', async () => {
    const api = buildMockApi({
      submitDownload: vi.fn(() =>
        Promise.resolve({
          ok: true,
          data: { status: 'refused', code: 'settings', message: 'disk full' },
        })
      ),
    });
    await loadEngine(api);
    const queueInput = document.getElementById('queueUrlInput') as HTMLTextAreaElement;
    queueInput.value = 'https://example.com/watch';
    (document.getElementById('addToQueueBtn') as HTMLButtonElement).click();
    await flush(30);
    expect(queueInput.value).toBe('https://example.com/watch');
    expect(document.getElementById('queueStatusMessage')?.textContent).toBe(
      'Could not save download settings. Please try again.'
    );
  });

  it('saves custom format IDs on a preset', async () => {
    const api = buildMockApi({
      getSettings: vi.fn(() =>
        Promise.resolve({
          ...defaultSettings(),
          downloadMode: 'custom',
          advancedOptions: true,
        })
      ) as unknown as ReturnType<typeof vi.fn>,
      lookUpFormats: vi.fn(() =>
        Promise.resolve({
          ok: true,
          data: {
            formats: [
              {
                formatId: '137',
                streamKind: 'video',
                vcodec: 'avc1.640028',
                resolution: '1920x1080',
                fps: 30,
              },
              { formatId: '140', streamKind: 'audio', acodec: 'mp4a.40.2' },
            ],
          },
        })
      ) as unknown as ReturnType<typeof vi.fn>,
    });
    await loadEngine(api);

    const urlInput = document.getElementById('url') as HTMLInputElement;
    urlInput.value = 'https://example.com/watch';
    urlInput.dispatchEvent(new Event('input', { bubbles: true }));
    (document.getElementById('fetchFormatsBtn') as HTMLButtonElement).click();
    await flush();

    const videoSelect = document.getElementById('videoFormat') as HTMLSelectElement;
    const audioSelect = document.getElementById('audioFormat') as HTMLSelectElement;
    videoSelect.value = '137';
    audioSelect.value = '140';

    (document.getElementById('presetNameInput') as HTMLInputElement).value = 'Custom 1080';
    (document.getElementById('savePresetBtn') as HTMLButtonElement).click();
    await flush();

    expect(api.updateSettings).toHaveBeenCalledWith(
      1,
      expect.any(Number),
      expect.objectContaining({
        type: 'savePreset',
        name: 'Custom 1080',
        videoFormat: '137',
        audioFormatId: '140',
      }),
      false
    );
  });

  it('applies a playlist preset onto the radios', async () => {
    const api = buildMockApi({
      getSettings: vi.fn(() =>
        Promise.resolve({
          ...defaultSettings(),
          downloadPresets: [
            {
              id: 'p-range',
              name: 'Range 2-5',
              profile: 'best-video',
              playlist: { mode: 'range', start: 2, end: 5 },
            },
          ],
        })
      ) as unknown as ReturnType<typeof vi.fn>,
      // Apply takes the preset's values from Rust's resolution (B2), so the mock answers
      // the preset resolution the way resolve_preset_options would.
      resolvePresetOptions: vi.fn(() =>
        Promise.resolve({
          ok: true,
          data: {
            url: '',
            outputPath: '/tmp/rosi',
            presetId: 'p-range',
            playlist: { mode: 'range', start: 2, end: 5 },
          },
        })
      ),
    });
    await loadEngine(api);

    const presetSelect = document.getElementById('downloadPresetSelect') as HTMLSelectElement;
    presetSelect.value = 'p-range';
    presetSelect.dispatchEvent(new Event('change', { bubbles: true }));
    (document.getElementById('applyPresetBtn') as HTMLButtonElement).click();
    await flush();

    expect(
      (
        document.querySelector(
          'input[name="playlist-scope"][value="range"]'
        ) as HTMLInputElement | null
      )?.checked
    ).toBe(true);
    expect((document.getElementById('playlistRangeStart') as HTMLInputElement).value).toBe('2');
    expect((document.getElementById('playlistRangeEnd') as HTMLInputElement).value).toBe('5');
    expect(document.getElementById('playlistScope')?.classList.contains('hidden')).toBe(false);
  });

  it('keeps a selected All playlist preset when radios are still hidden', async () => {
    const api = buildMockApi({
      getSettings: vi.fn(() =>
        Promise.resolve({
          ...defaultSettings(),
          downloadPresets: [
            {
              id: 'p-all',
              name: 'Whole playlist',
              profile: 'best-video',
              playlist: { mode: 'all' },
            },
          ],
        })
      ) as unknown as ReturnType<typeof vi.fn>,
    });
    await loadEngine(api);

    const presetSelect = document.getElementById('downloadPresetSelect') as HTMLSelectElement;
    presetSelect.value = 'p-all';
    presetSelect.dispatchEvent(new Event('change', { bubbles: true }));

    expect(document.getElementById('playlistScope')?.classList.contains('hidden')).toBe(true);

    const queueInput = document.getElementById('queueUrlInput') as HTMLTextAreaElement;
    queueInput.value = 'https://example.com/watch';
    (document.getElementById('addToQueueBtn') as HTMLButtonElement).click();
    await flush();

    // A selected preset that was not applied is authoritative: hidden controls send nothing.
    expect(api.submitDownload).toHaveBeenCalledWith(
      submission('queue', { presetId: 'p-all', presetApplied: false, playlist: undefined })
    );
  });

  it('detects multi-link paste into the download field using spaces', async () => {
    const api = buildMockApi();
    await loadEngine(api);
    const urlInput = document.getElementById('url') as HTMLInputElement;
    urlInput.value = 'https://example.com/a https://example.com/b';
    urlInput.dispatchEvent(new Event('input', { bubbles: true }));
    await flush();
    expect(document.querySelector('.download-card')?.classList.contains('is-batch')).toBe(true);
    expect(document.getElementById('downloadBtn')?.textContent).toContain('Add 2 to Queue');
  });

  it('filters settings sections by search text', async () => {
    const api = buildMockApi();
    await loadEngine(api);
    const search = document.getElementById('settingsSearch') as HTMLInputElement;
    search.value = 'gpu acceleration';
    search.dispatchEvent(new Event('input', { bubbles: true }));
    expect(
      document.getElementById('gpuAccelerationLabel')?.classList.contains('search-hidden')
    ).toBe(false);
    expect(
      document
        .getElementById('gpuAccelerationLabel')
        ?.closest('.settings-section')
        ?.classList.contains('search-hidden')
    ).toBe(false);
    expect(document.querySelectorAll('.settings-section.search-hidden').length).toBeGreaterThan(0);
  });

  it('replays an activity row by its id', async () => {
    let activityCb: ((snapshot: { revision: number; rows: unknown[] }) => void) | null = null;
    const api = buildMockApi({
      onDownloadActivityUpdate: ((
        cb: (snapshot: { revision: number; rows: unknown[] }) => void
      ) => {
        activityCb = cb;
        return () => {};
      }) as unknown as ReturnType<typeof vi.fn>,
    });
    await loadEngine(api);
    activityCb!({
      revision: 2,
      rows: [activityRow({ id: 'a-replay', title: 'again.mp4' })],
    });
    await flush();

    const replayBtn = Array.from(document.querySelectorAll('button')).find(
      (button) => button.textContent === 'Download Again'
    );
    expect(replayBtn).toBeTruthy();
    replayBtn!.click();
    await flush();

    expect(api.submitDownload).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'download',
        source: { kind: 'activity', id: 'a-replay' },
      })
    );
  });

  it('adds queue URLs with Ctrl+Enter from the queue textarea', async () => {
    const api = buildMockApi();
    await loadEngine(api);
    const queueInput = document.getElementById('queueUrlInput') as HTMLTextAreaElement;
    queueInput.value = 'https://example.com/shortcut';

    queueInput.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true })
    );
    await flush();

    expect(api.submitDownload).toHaveBeenCalledWith(
      submission('queue', { text: 'https://example.com/shortcut' })
    );
  });

  it('accepts dropped URLs in the queue textarea', async () => {
    const api = buildMockApi();
    await loadEngine(api);
    const queueInput = document.getElementById('queueUrlInput') as HTMLTextAreaElement;
    queueInput.value = 'https://example.com/existing';
    const dropEvent = new Event('drop', { bubbles: true, cancelable: true });
    Object.defineProperty(dropEvent, 'dataTransfer', {
      value: {
        getData: (type: string) => (type === 'text/uri-list' ? 'https://example.com/dropped' : ''),
      },
    });

    queueInput.dispatchEvent(dropEvent);
    await flush(10);

    expect(queueInput.value).toBe('https://example.com/existing\nhttps://example.com/dropped');
  });

  it('renders queue updates pushed from the main process', async () => {
    let queueUpdateCb = null as
      | ((snapshot: {
          revision: number;
          items: Array<{ id: string; status: string; url: string; addedAt: number }>;
        }) => void)
      | null;
    const api = buildMockApi({
      onQueueUpdate: ((cb: typeof queueUpdateCb) => {
        queueUpdateCb = cb;
        return () => {};
      }) as unknown as ReturnType<typeof vi.fn>,
    });
    await loadEngine(api);

    queueUpdateCb?.({
      revision: 1,
      items: [
        {
          id: 'q_1',
          status: 'pending',
          url: 'https://example.com/queued',
          addedAt: Date.now(),
        },
      ],
    });
    await flush();

    expect(document.getElementById('queueCount')?.textContent).toBe('1');
    expect(document.getElementById('queueList')?.textContent).toContain('example.com');
  });

  it('persists settings and notifies the main process before close', async () => {
    let prepareForCloseCb = null as ((generation: number) => Promise<void>) | null;
    const api = buildMockApi({
      onPrepareForClose: ((cb: (generation: number) => Promise<void>) => {
        prepareForCloseCb = cb;
        return () => {};
      }) as unknown as ReturnType<typeof vi.fn>,
    });
    await loadEngine(api);

    expect(typeof prepareForCloseCb).toBe('function');
    const toggle = document.getElementById('notificationsToggle') as HTMLInputElement;
    toggle.checked = false;
    toggle.dispatchEvent(new Event('change'));
    await prepareForCloseCb?.(7);

    expect(api.updateSettings).toHaveBeenCalled();
    expect(api.notifySettingsFlushed).toHaveBeenCalledWith(7, {
      clientId: 1,
      seq: expect.any(Number),
      privacyEpoch: 0,
    });
  });

  it('refreshes the visible theme when settings are imported', async () => {
    let settingsChangedCb = null as ((snapshot: object) => void) | null;
    const api = buildMockApi({
      onSettingsChanged: ((cb: typeof settingsChangedCb) => {
        settingsChangedCb = cb;
        return () => {};
      }) as unknown as ReturnType<typeof vi.fn>,
    });
    await loadEngine(api);

    // An import reaches the view as the snapshot every writer emits.
    settingsChangedCb?.({
      settings: { ...defaultSettings(), theme: 'light', dockTab: 'activity' },
      revision: 100,
      privacyEpoch: 0,
      clientId: 1,
    });
    await flush();

    expect(document.documentElement.dataset.theme).toBe('light');
    expect(document.getElementById('download-history')?.hidden).toBe(false);
    expect(document.getElementById('queueSection')?.hidden).toBe(true);
  });

  it('persists flat UI through settings when the toggle changes', async () => {
    const api = buildMockApi();
    await loadEngine(api);

    const toggle = document.getElementById('flatUiToggle') as HTMLInputElement;
    toggle.checked = true;
    toggle.dispatchEvent(new Event('change', { bubbles: true }));
    await flush(350);

    expect(document.documentElement.dataset.flatUi).toBe('true');
    expect(localStorage.getItem('rosi-flat-ui')).toBe('true');
    expect(api.updateSettings).toHaveBeenLastCalledWith(
      1,
      expect.any(Number),
      {
        type: 'patch',
        patch: { flatUi: true },
      },
      false
    );
  });

  it('sends a direct download as one submission and leaves the folder to Rust', async () => {
    const api = buildMockApi({
      getSettings: vi.fn(() =>
        Promise.resolve({ ...defaultSettings(), askDownloadLocation: true })
      ),
    });
    await loadEngine(api);
    const url = document.getElementById('url') as HTMLInputElement;
    url.value = 'https://example.com/video';
    url.dispatchEvent(new Event('input', { bubbles: true }));
    await flush();

    (document.getElementById('downloadBtn') as HTMLButtonElement).click();
    await flush(50);

    expect(api.selectDownloadLocation).not.toHaveBeenCalled();
    expect(api.submitDownload).toHaveBeenCalledOnce();
    expect(api.submitDownload).toHaveBeenCalledWith(
      submission('download', { text: 'https://example.com/video' })
    );
  });

  it('renders a video preview from lookUpVideo', async () => {
    const info = {
      title: 'Test Clip',
      uploader: 'Test Channel',
      durationSeconds: 65,
      thumbnail:
        'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+cRbkAAAAASUVORK5CYII=',
      ext: 'mp4',
      viewCount: 2000,
      isPlaylist: false,
      playlistCount: null,
      webpageUrl: null,
    };
    const api = buildMockApi({
      // Nothing is stored, so a cache-only read answers without data.
      lookUpVideo: vi.fn((request: { cache: string }) =>
        Promise.resolve({
          ok: true,
          data: request.cache === 'only' ? null : { info, playlistMode: 'current', cached: false },
        })
      ),
    });
    await loadEngine(api);
    const url = document.getElementById('url') as HTMLInputElement;
    url.value = 'https://youtube.com/watch?v=abc';
    url.dispatchEvent(new Event('input', { bubbles: true }));
    await flush();

    (document.getElementById('previewBtn') as HTMLButtonElement).click();
    await flush(50);

    expect(api.lookUpVideo).toHaveBeenCalledWith(
      expect.objectContaining({
        url: 'https://youtube.com/watch?v=abc',
        cache: 'refresh',
        ticket: expect.objectContaining({ clientId: 1 }),
      })
    );
    const card = document.getElementById('preview-card') as HTMLElement;
    expect(card.classList.contains('visible')).toBe(true);
    expect(document.getElementById('preview-title')?.textContent).toBe('Test Clip');
    expect(document.getElementById('preview-duration')?.textContent).toBe('1:05');
    const thumb = document.getElementById('preview-thumb') as HTMLImageElement;
    expect(thumb.getAttribute('src')).toBe(
      'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+cRbkAAAAASUVORK5CYII='
    );
  });

  it('shows the enhancements subtitle-language field only when subtitles are enabled', async () => {
    const api = buildMockApi();
    await loadEngine(api);
    const container = document.getElementById('subtitleLangsContainer') as HTMLElement;
    expect(container.classList.contains('visible')).toBe(false);

    const toggle = document.getElementById('writeSubtitlesToggle') as HTMLInputElement;
    toggle.checked = true;
    toggle.dispatchEvent(new Event('change', { bubbles: true }));
    await flush();
    expect(container.classList.contains('visible')).toBe(true);
  });

  it('hides the setup wizard back button on the first step', async () => {
    const api = buildMockApi({
      getSettings: vi.fn(() =>
        Promise.resolve({
          ...defaultSettings(),
          firstLaunch: true,
        })
      ),
    });
    await loadEngine(api);
    const backBtn = document.getElementById('wizard-back') as HTMLButtonElement;
    expect(backBtn.hasAttribute('hidden')).toBe(true);
  });

  it('renders activity from the main process instead of localStorage', async () => {
    let activityCb: ((snapshot: { revision: number; rows: unknown[] }) => void) | null = null;
    const api = buildMockApi({
      onDownloadActivityUpdate: ((
        cb: (snapshot: { revision: number; rows: unknown[] }) => void
      ) => {
        activityCb = cb;
        return () => {};
      }) as unknown as ReturnType<typeof vi.fn>,
    });
    await loadEngine(api);
    expect(api.getDownloadActivity).toHaveBeenCalled();
    expect(document.querySelector('.history-empty')?.textContent).toContain('No downloads yet');

    expect(typeof activityCb).toBe('function');
    activityCb!({
      revision: 2,
      rows: [activityRow({ id: 'a1', title: 'video.mp4', sizeBytes: 2048 })],
    });
    await flush();

    expect(document.getElementById('history-count')?.textContent).toBe('1');
    expect(document.querySelector('.history-filename')?.textContent).toBe('video.mp4');
    expect(localStorage.getItem('rosi-download-history')).toBeNull();
  });

  it('filters activity rows by outcome', async () => {
    const api = buildMockApi({
      getDownloadActivity: vi.fn(() =>
        Promise.resolve({
          ok: true,
          data: {
            revision: 1,
            rows: [
              activityRow({ id: 'ok1', title: 'a.mp4' }),
              activityRow({ id: 'bad1', class: 'failed', error: 'network unreachable' }),
            ],
          },
        })
      ) as unknown as ReturnType<typeof vi.fn>,
    });
    await loadEngine(api);
    await flush(20);
    expect(document.querySelectorAll('.history-item')).toHaveLength(2);

    document.querySelector<HTMLButtonElement>('[data-activity-filter="failed"]')!.click();
    await flush();
    const rows = document.querySelectorAll('.history-item');
    expect(rows).toHaveLength(1);
    expect(document.querySelector('.history-error')?.textContent).toBe('network unreachable');
  });
  it('waits for the latest save before exporting settings', async () => {
    let release!: () => void;
    const api = buildMockApi({
      updateSettings: vi.fn(
        (_clientId: number, seq: number) =>
          new Promise((resolve) => {
            const snapshot = {
              settings: { ...defaultSettings(), notifications: false },
              revision: 100,
              privacyEpoch: 0,
              clientId: 1,
            };
            release = () =>
              resolve({ ok: true, data: { snapshot, seq, rejected: [], status: 'saved' } });
          })
      ),
    });
    await loadEngine(api);
    const toggle = document.getElementById('notificationsToggle') as HTMLInputElement;
    toggle.checked = false;
    toggle.dispatchEvent(new Event('change'));
    document.getElementById('exportSettingsBtn')!.click();
    await flush(30);
    expect(api.exportSettings).not.toHaveBeenCalled();
    release();
    await flush(30);
    expect(api.exportSettings).toHaveBeenCalledOnce();
  });

  it('does not export after settings persistence fails', async () => {
    const api = buildMockApi({
      updateSettings: vi.fn(() =>
        Promise.resolve({ ok: false, error: { code: 'INTERNAL_ERROR', message: 'disk full' } })
      ),
    });
    await loadEngine(api);
    const toggle = document.getElementById('notificationsToggle') as HTMLInputElement;
    toggle.checked = false;
    toggle.dispatchEvent(new Event('change'));
    document.getElementById('exportSettingsBtn')!.click();
    await flush(30);
    expect(api.exportSettings).not.toHaveBeenCalled();
  });

  for (const action of ['downloadBtn', 'addToQueueBtn']) {
    it(`keeps the playlist range ${action} was clicked with`, async () => {
      const api = buildMockApi({
        submitDownload: vi.fn(() => new Promise(() => {})),
      });
      await loadEngine(api);
      const input = document.getElementById('url') as HTMLInputElement;
      input.value = 'https://example.com/playlist/old';
      input.dispatchEvent(new Event('input'));
      document.getElementById('playlistScope')!.classList.remove('hidden');
      (
        document.querySelector('input[name="playlist-scope"][value="range"]') as HTMLInputElement
      ).checked = true;
      (document.getElementById('playlistRangeStart') as HTMLInputElement).value = '2';
      (document.getElementById('playlistRangeEnd') as HTMLInputElement).value = '5';
      (document.getElementById('queueUrlInput') as HTMLTextAreaElement).value = input.value;
      document.getElementById(action)!.click();
      input.value = 'https://example.com/new';
      input.dispatchEvent(new Event('input'));
      await flush(30);
      expect(api.submitDownload).toHaveBeenCalledWith(
        submission(action === 'downloadBtn' ? 'download' : 'queue', {
          text: 'https://example.com/playlist/old',
          playlist: { mode: 'range', start: 2, end: 5 },
        })
      );
    });
  }

  it('shows cancelled recovery diagnostics in activity', async () => {
    const api = buildMockApi({
      getDownloadActivity: vi.fn(() =>
        Promise.resolve({
          ok: true,
          data: {
            revision: 1,
            rows: [
              activityRow({
                id: 'cancel-recovery',
                class: 'cancelled',
                error: 'Staging retained for recovery at /tmp/recovery',
              }),
            ],
          },
        })
      ),
    });
    await loadEngine(api);
    expect(document.querySelector('.history-error')?.textContent).toContain('/tmp/recovery');
  });

  // The in-app Deno installer is only offered on Windows/macOS; Linux gets
  // install instructions instead.
  const notLinux = () => vi.fn(() => Promise.resolve(appInfo({ platform: 'win32' })));

  for (const result of [{ success: false, error: 'package manager failed' }, {}]) {
    it(`shows Deno reminder failure for ${JSON.stringify(result)}`, async () => {
      const api = buildMockApi({
        getAppInfo: notLinux(),
        getSettings: vi.fn(() =>
          Promise.resolve({ ...defaultSettings(), denoReminderDismissed: false })
        ),
        checkDenoInstalled: vi.fn(() => Promise.resolve(false)),
        installDeno: vi.fn(() => Promise.resolve(result)),
      });
      await loadEngine(api);
      await flush(50);
      const install = [
        ...document.querySelectorAll<HTMLButtonElement>('#modal-buttons button'),
      ].find((b) => b.textContent === 'Install');
      expect(install).toBeDefined();
      install!.click();
      await flush(350);
      expect(document.getElementById('modal-title')!.textContent).toBe('Installation Failed');
    });
  }

  it('shows Deno setup failure instead of an installed state', async () => {
    const api = buildMockApi({
      getAppInfo: notLinux(),
      getSettings: vi.fn(() =>
        Promise.resolve({
          ...defaultSettings(),
          firstLaunch: true,
          downloadFolder: '/tmp/downloads',
        })
      ),
      checkDenoInstalled: vi.fn(() => Promise.resolve(false)),
      installDeno: vi.fn(() =>
        Promise.resolve({ success: false, error: 'package manager failed' })
      ),
    });
    await loadEngine(api);
    for (
      let i = 0;
      i < 6 && (document.getElementById('wizard-deno-action') as HTMLButtonElement).hidden;
      i++
    ) {
      document.getElementById('wizard-next')!.click();
      await flush(20);
    }
    const action = document.getElementById('wizard-deno-action') as HTMLButtonElement;
    expect(action.hidden).toBe(false);
    action.click();
    await flush(20);
    expect(document.getElementById('wizard-deno-status')!.dataset.state).toBe('error');
    expect(document.getElementById('wizard-deno-status')!.textContent).toContain(
      'package manager failed'
    );
  });
});
