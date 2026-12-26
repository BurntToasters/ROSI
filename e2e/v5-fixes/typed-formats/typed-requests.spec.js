import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { browser } from "@wdio/globals";
import { waitForAppReady } from "../../helpers/app-bridge.js";
import { lookUpFormats, lookUpVideo } from "../../helpers/lookup.js";
import { seedStoredActivity } from "./stored-rows.js";

// Behavior pins for the typed request, preset, settings-patch and metadata
// structs. Inventory: typed-requests.failure-modes.md. Every expected value was
// recorded against the Value-based code, so a change here is a behavior change.

const DATA_DIR = process.env.ROSI_E2E_DATA_DIR;
const DOWNLOADS = process.env.ROSI_E2E_DOWNLOADS;
const MEDIA = process.env.ROSI_E2E_MEDIA_URL;

const URL_OK = "https://example.com/watch?v=typed";
const INVALID = "VALIDATION_ERROR";
const BAD_URL = "INVALID_URL";
const BAD_PATH = "INVALID_PATH";
const INTERNAL = "INTERNAL_ERROR";

const URL_MESSAGE = "Download URL must be a valid http/https URL.";
const OUTPUT_MESSAGE = "Download outputPath must be a non-empty string path.";
const MODE_MESSAGE = "playlist.mode must be current, all, or range.";
const RANGE_ONLY_MESSAGE =
  "playlist.start and playlist.end are only valid for range mode.";
const RANGE_MESSAGE =
  "Playlist range must use 1-based integer bounds with start <= end and end <= 10000.";

const REQUEST_BOOLEANS = [
  "convertEnabled",
  "keepOriginal",
  "profileEnabled",
  "bestQuality",
  "advancedOptions",
  "audioOnly",
  "hookBrowser",
  "gpuAcceleration",
  "writeSubtitles",
  "embedThumbnail",
  "embedMetadata",
  "sponsorblockRemove",
];
const PRESET_BOOLEANS = [
  "bestQuality",
  "audioOnly",
  "convertEnabled",
  "keepOriginalAfterConvert",
  "gpuAcceleration",
  "writeSubtitles",
  "embedThumbnail",
  "embedMetadata",
  "sponsorblockRemove",
];
const SETTINGS_FLAGS = [
  "showConsoleOutput",
  "dockCollapsed",
  "askDownloadLocation",
  "advancedOptions",
  "audioOnly",
  "convertEnabled",
  "keepOriginalAfterConvert",
  "firstLaunch",
  "hookBrowser",
  "animateBackground",
  "flatUi",
  "notifications",
  "showTaskbarProgress",
  "denoReminderDismissed",
  "gpuAcceleration",
  "bestQuality",
  "hideSupportModal",
  "checkUpdatesOnStartup",
  "writeSubtitles",
  "embedThumbnail",
  "embedMetadata",
  "sponsorblockRemove",
];

const AUDIO_PRESET = {
  id: "typed-audio",
  name: "Typed Audio",
  profile: "audio",
  audioFormat: "flac",
  videoFormat: "137",
  audioFormatId: "140",
  embedMetadata: true,
  playlist: { mode: "all" },
};
const BEST_PRESET = {
  id: "typed-best",
  name: "Typed Best",
  profile: "best-video",
  bestQuality: false,
  convertEnabled: true,
  convertFormat: "mov",
  keepOriginalAfterConvert: false,
  gpuAcceleration: true,
  gpuType: "intel",
  writeSubtitles: true,
  subtitleLangs: "fr",
  embedThumbnail: true,
  sponsorblockRemove: true,
};
/** What AUDIO_PRESET changes in a request resolved from the base settings. */
const AUDIO_DIFF = {
  presetId: "typed-audio",
  presetName: "Typed Audio",
  profile: "audio",
  audioOnly: true,
  audioOutputFormat: "flac",
  // The legacy preset includes video 137. Audio mode must drop only that ID.
  audioFormat: "140",
  embedMetadata: true,
  playlist: { mode: "all" },
};
const BEST_DIFF = {
  presetId: "typed-best",
  presetName: "Typed Best",
  profile: "best-video",
  convertEnabled: true,
  convertFormat: "mov",
  keepOriginal: false,
  gpuAcceleration: true,
  gpuType: "intel",
  writeSubtitles: true,
  subtitleLangs: "fr",
  embedThumbnail: true,
  sponsorblockRemove: true,
};

/** Invoke a command with a raw payload, past the typed renderer API. */
async function invoke(command, args) {
  const encoded = await browser.executeAsync(
    (name, payload, done) => {
      const ascii = (value) =>
        JSON.stringify(value).replace(
          /[\u0080-\uffff]/g,
          (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`,
        );
      window.__TAURI__.core.invoke(name, payload ?? undefined).then(
        (value) => done(ascii({ ok: true, value: value ?? null })),
        (error) => done(ascii({ ok: false, error: String(error) })),
      );
    },
    command,
    args ?? null,
  );
  const outcome = JSON.parse(encoded);
  if (!outcome.ok) throw new Error(`${command} rejected: ${outcome.error}`);
  return outcome.value;
}

const resolve = (options) =>
  invoke("e2e_resolve_download_options", { options });
const preview = (options) => invoke("resolve_preset_options", { options });
const save = (settings) => invoke("e2e_save_settings", { settings });
const settingsNow = () => invoke("e2e_get_settings");

function data(response, label) {
  assert.equal(
    response.ok,
    true,
    `${label}: ${JSON.stringify(response.error ?? response)}`,
  );
  return response.data;
}

function refused(response, code, message, label) {
  assert.equal(response.ok, false, `${label}: ${JSON.stringify(response)}`);
  assert.deepEqual(
    [response.error.code, response.error.message],
    [code, message],
    label,
  );
}

/** A settings refusal also lists the refused keys in `details`. */
function refusedSetting(response, keys, messages, label) {
  refused(response, INVALID, messages.join("\n"), label);
  assert.equal(response.error.details, JSON.stringify(keys), label);
}

/**
 * Send every bad field at once, then drop them one by one from the front, so
 * each step shows which of the remaining refusals is reported first.
 */
async function assertOrder(bad, send) {
  for (let index = 0; index < bad.length; index += 1) {
    const [key, , code, message] = bad[index];
    const fields = Object.fromEntries(
      bad.slice(index).map(([name, value]) => [name, value]),
    );
    refused(await send(fields), code, message, `first bad field ${key}`);
  }
}

describe("typed requests, presets, settings patches and metadata", () => {
  let originalSettings;
  let base;
  let baseSettings;

  before(async () => {
    assert.ok(DATA_DIR, "ROSI_E2E_DATA_DIR is not set");
    assert.ok(DOWNLOADS, "ROSI_E2E_DOWNLOADS is not set");
    assert.ok(MEDIA, "ROSI_E2E_MEDIA_URL is not set");
    await waitForAppReady();
    originalSettings = await settingsNow();
    baseSettings = data(
      await save({
        downloadMode: "compatible",
        convertEnabled: false,
        convertFormat: "mp4",
        keepOriginalAfterConvert: true,
        audioFormat: "mp3",
        gpuAcceleration: false,
        gpuType: "auto",
        writeSubtitles: false,
        subtitleLangs: "en",
        embedThumbnail: false,
        embedMetadata: false,
        sponsorblockRemove: false,
        hookBrowser: false,
        ffmpegPath: "",
        downloadFolder: "",
        upstreamProxy: "",
        downloadPresets: [AUDIO_PRESET, BEST_PRESET],
      }),
      "base settings",
    );
    base = data(await resolve({ url: URL_OK }), "base request");
    assert.deepEqual(base, {
      url: URL_OK,
      outputPath: base.outputPath,
      ffmpegPath: "",
      convertEnabled: false,
      convertFormat: "mp4",
      keepOriginal: true,
      playlist: { mode: "current" },
      profile: "compatible",
      bestQuality: false,
      advancedOptions: false,
      audioOnly: false,
      audioOutputFormat: "mp3",
      hookBrowser: false,
      browserChoice: baseSettings.browserChoice,
      gpuAcceleration: false,
      gpuType: "auto",
      writeSubtitles: false,
      subtitleLangs: "en",
      embedThumbnail: false,
      embedMetadata: false,
      sponsorblockRemove: false,
    });
  });

  after(async () => {
    await invoke("clear_queue");
    if (originalSettings) data(await save(originalSettings), "restore");
    // Last, so no later write from this app replaces the seeded file.
    seedStoredActivity(DATA_DIR, DOWNLOADS);
  });

  const resolves = async (options, diff, label) =>
    assert.deepEqual(
      data(await resolve(options), label),
      { ...base, ...diff },
      label,
    );

  it("refuses non-object payloads", async () => {
    for (const options of [[], [URL_OK], "text", 7, true, null]) {
      const label = `payload ${JSON.stringify(options)}`;
      refused(
        await resolve(options),
        INVALID,
        "Download payload must be an object.",
        label,
      );
      refused(
        await invoke("e2e_download_video", { options }),
        INVALID,
        "Download payload must be an object.",
        label,
      );
    }
    refused(
      await invoke("e2e_download_video", { options: { url: 5 } }),
      BAD_URL,
      URL_MESSAGE,
      "manual download URL",
    );
    refused(
      await invoke("e2e_download_video", {
        options: { url: URL_OK, convertFormat: "avi" },
      }),
      INVALID,
      "convertFormat must be one of: mp4, mov, mp3, m4a.",
      "manual download format",
    );
  });

  it("words each request field refusal", async () => {
    refused(await resolve({}), BAD_URL, URL_MESSAGE, "no URL");
    const absolute = path.join(DATA_DIR, "nope");
    const cases = [
      ...[5, "", "   ", "ftp://example.com/a", null, "http://localhost/a"].map(
        (url) => [{ url }, BAD_URL, URL_MESSAGE],
      ),
      [{ outputPath: 5 }, BAD_PATH, OUTPUT_MESSAGE],
      [{ outputPath: "" }, BAD_PATH, OUTPUT_MESSAGE],
      [
        { outputPath: "relative/dir" },
        BAD_PATH,
        "Download outputPath must be an absolute path.",
      ],
      [
        { ffmpegPath: 5 },
        INVALID,
        "ffmpegPath must be a string when provided.",
      ],
      [
        { ffmpegPath: "bin/ffmpeg" },
        INVALID,
        'ffmpegPath must be an absolute path, empty string, or "ffmpeg".',
      ],
      [
        { ffmpegPath: absolute },
        INVALID,
        "ffmpegPath must point to ffmpeg or ffmpeg.exe.",
      ],
      [
        { ffmpegPath: path.join(absolute, "ffmpeg") },
        INVALID,
        "ffmpegPath does not exist.",
      ],
      [
        { convertFormat: 5 },
        INVALID,
        "convertFormat must be a string when provided.",
      ],
      [
        { convertFormat: "avi" },
        INVALID,
        "convertFormat must be one of: mp4, mov, mp3, m4a.",
      ],
      ...["videoFormat", "audioFormat"].flatMap((key) => [
        [{ [key]: 5 }, INVALID, `${key} must be a string when provided.`],
        ...["", "bad id", "-x", "a".repeat(65)].map((value) => [
          { [key]: value },
          INVALID,
          `${key} must be a valid yt-dlp format ID.`,
        ]),
      ]),
      // profileEnabled is checked only beside another wrong type; see the
      // legacy flag case.
      ...REQUEST_BOOLEANS.filter((key) => key !== "profileEnabled")
        .flatMap((key) => ["true", 0, [], {}].map((value) => [key, value]))
        .map(([key, value]) => [
          { [key]: value },
          INVALID,
          `${key} must be a boolean when provided.`,
        ]),
      [{ profile: 5 }, INVALID, "profile must be a string when provided."],
      ...["bogus", "Audio", ""].map((profile) => [
        { profile },
        INVALID,
        "profile must be compatible, best-video, audio, or custom.",
      ]),
      [
        { audioOutputFormat: 5 },
        INVALID,
        "audioOutputFormat must be a string when provided.",
      ],
      [{ audioOutputFormat: "aac" }, INVALID, "audioOutputFormat is invalid."],
      [{ gpuType: 5 }, INVALID, "gpuType must be a string when provided."],
      [
        { gpuType: "cuda" },
        INVALID,
        "gpuType must be auto, nvidia, amd, or intel.",
      ],
      [
        { browserChoice: 5 },
        INVALID,
        "browserChoice must be a string when provided.",
      ],
      [
        { browserChoice: "netscape" },
        INVALID,
        "browserChoice is not an allowed browser.",
      ],
      ...[5, "", "  ", "en, es", "x".repeat(257)].map((subtitleLangs) => [
        { subtitleLangs },
        INVALID,
        "subtitleLangs is invalid.",
      ]),
      [{ presetId: 5 }, INVALID, "presetId must be a string when provided."],
      ...["", "a b", "-a", "a".repeat(65)].map((presetId) => [
        { presetId },
        INVALID,
        "presetId must be a safe preset identifier.",
      ]),
      [
        { presetName: 5 },
        INVALID,
        "presetName must be a string when provided.",
      ],
      ...["", "  ", "n".repeat(41)].map((presetName) => [
        { presetName },
        INVALID,
        "presetName must be at most 40 characters.",
      ]),
    ];
    for (const [fields, code, message] of cases) {
      refused(
        await resolve({ url: URL_OK, ...fields }),
        code,
        message,
        JSON.stringify(fields),
      );
    }
  });

  it("reports request errors in one order", async () => {
    await assertOrder(
      [
        ["url", 5, BAD_URL, URL_MESSAGE],
        ["outputPath", 5, BAD_PATH, OUTPUT_MESSAGE],
        [
          "ffmpegPath",
          5,
          INVALID,
          "ffmpegPath must be a string when provided.",
        ],
        [
          "convertFormat",
          5,
          INVALID,
          "convertFormat must be a string when provided.",
        ],
        [
          "videoFormat",
          5,
          INVALID,
          "videoFormat must be a string when provided.",
        ],
        [
          "audioFormat",
          "bad id",
          INVALID,
          "audioFormat must be a valid yt-dlp format ID.",
        ],
        ...REQUEST_BOOLEANS.map((key) => [
          key,
          "x",
          INVALID,
          `${key} must be a boolean when provided.`,
        ]),
        [
          "profile",
          "bogus",
          INVALID,
          "profile must be compatible, best-video, audio, or custom.",
        ],
        ["audioOutputFormat", "aac", INVALID, "audioOutputFormat is invalid."],
        [
          "gpuType",
          "cuda",
          INVALID,
          "gpuType must be auto, nvidia, amd, or intel.",
        ],
        [
          "browserChoice",
          "netscape",
          INVALID,
          "browserChoice is not an allowed browser.",
        ],
        ["subtitleLangs", 5, INVALID, "subtitleLangs is invalid."],
        [
          "presetId",
          "a b",
          INVALID,
          "presetId must be a safe preset identifier.",
        ],
        [
          "presetName",
          "",
          INVALID,
          "presetName must be at most 40 characters.",
        ],
        ["playlist", "x", INVALID, "playlist must be an object."],
      ],
      (fields) => resolve({ url: URL_OK, ...fields }),
    );
  });

  it("treats null as absent", async () => {
    const nulls = Object.fromEntries(
      [
        "outputPath",
        "ffmpegPath",
        "convertFormat",
        "videoFormat",
        "audioFormat",
        "profile",
        "audioOutputFormat",
        "gpuType",
        "browserChoice",
        "subtitleLangs",
        "presetId",
        "presetName",
        "playlist",
        ...REQUEST_BOOLEANS,
      ].map((key) => [key, null]),
    );
    await resolves({ url: URL_OK, ...nulls }, {}, "every field null");
    refused(
      await resolve({ ...nulls, url: null }),
      BAD_URL,
      URL_MESSAGE,
      "null URL",
    );
    refused(
      await resolve({ url: URL_OK, ...nulls, embedMetadata: "x" }),
      INVALID,
      "embedMetadata must be a boolean when provided.",
      "nulls beside a wrong type",
    );
  });

  it("normalizes request strings", async () => {
    await resolves(
      {
        url: `  ${URL_OK}  `,
        videoFormat: " 137 ",
        audioFormat: " 140 ",
        convertFormat: " mov ",
        ffmpegPath: " ffmpeg ",
        browserChoice: " Firefox ",
        subtitleLangs: " en,es ",
        presetId: " nope ",
        presetName: " Some Name ",
      },
      {
        videoFormat: "137",
        audioFormat: "140",
        convertFormat: "mov",
        convertEnabled: true,
        ffmpegPath: "ffmpeg",
        browserChoice: "firefox",
        subtitleLangs: "en,es",
        presetId: "nope",
        presetName: "Some Name",
      },
      "trimmed strings",
    );
    await resolves({ url: URL_OK, convertFormat: "   " }, {}, "blank format");
    await resolves({ url: URL_OK, ffmpegPath: "   " }, {}, "blank FFmpeg");
  });

  it("ignores unknown keys", async () => {
    const extra = { bogus: [1], settings: {}, Url: "x", preset_id: 5 };
    await resolves({ url: URL_OK, ...extra }, {}, "unknown keys");
    refused(
      await resolve({ url: URL_OK, ...extra, profile: 5 }),
      INVALID,
      "profile must be a string when provided.",
      "unknown keys beside a wrong type",
    );
  });

  it("reads playlist shapes and numbers", async () => {
    const refusals = [
      ...[5, "all", true, []].map((playlist) => [
        playlist,
        "playlist must be an object.",
      ]),
      ...[{}, { mode: null }, { mode: 5 }, { mode: "ALL" }].map((playlist) => [
        playlist,
        MODE_MESSAGE,
      ]),
      [{ mode: "all", start: 1 }, RANGE_ONLY_MESSAGE],
      [{ mode: "current", end: "x" }, RANGE_ONLY_MESSAGE],
      ...[
        {},
        { start: 1 },
        { start: 1.5, end: 2 },
        { start: "1", end: 2 },
        { start: 2, end: 1 },
        { start: 1, end: 10_001 },
        { start: 0, end: 1 },
        { start: -1, end: 1 },
        { start: 1e20, end: 1e20 },
        { start: null, end: 2 },
      ].map((bounds) => [{ mode: "range", ...bounds }, RANGE_MESSAGE]),
    ];
    for (const [playlist, message] of refusals) {
      refused(
        await resolve({ url: URL_OK, playlist }),
        INVALID,
        message,
        JSON.stringify(playlist),
      );
    }
    for (const [sent, kept] of [
      [{ mode: "all", start: null, end: null }, { mode: "all" }],
      [{ mode: "current", extra: 1 }, { mode: "current" }],
      [{ mode: "range", start: 1, end: 10_000 }],
      // A fully typed payload also reads a list in field order.
      [["all", null, null], { mode: "all" }],
      [["range", 2, 3], { mode: "range", start: 2, end: 3 }],
    ]) {
      await resolves(
        { url: URL_OK, playlist: sent },
        { playlist: kept ?? sent },
        JSON.stringify(sent),
      );
    }
  });

  it("layers settings, preset, overrides", async () => {
    const audio = { url: URL_OK, presetId: AUDIO_PRESET.id };
    await resolves(audio, AUDIO_DIFF, "preset");
    await resolves(
      { url: URL_OK, presetId: BEST_PRESET.id },
      BEST_DIFF,
      "second preset",
    );
    await resolves(
      { ...audio, presetId: "  typed-audio  " },
      AUDIO_DIFF,
      "padded preset ID",
    );
    await resolves({ ...audio, profile: "audio" }, AUDIO_DIFF, "same profile");
    await resolves(
      {
        ...audio,
        profile: null,
        videoFormat: null,
        audioFormat: null,
        audioOnly: null,
        embedMetadata: null,
        playlist: null,
      },
      AUDIO_DIFF,
      "null overrides",
    );
    const unbound = { ...AUDIO_DIFF };
    delete unbound.audioFormat;
    await resolves(
      { ...audio, profile: "best-video" },
      {
        ...unbound,
        profile: "best-video",
        audioOnly: false,
        bestQuality: true,
      },
      "another profile",
    );
    await resolves(
      { ...audio, profile: "compatible", videoFormat: "22" },
      {
        ...unbound,
        profile: "compatible",
        audioOnly: false,
        videoFormat: "22",
      },
      "another profile with its own format",
    );
    await resolves(
      {
        ...audio,
        embedMetadata: false,
        audioOutputFormat: "ogg",
        playlist: { mode: "current" },
        presetName: "Other",
      },
      {
        ...AUDIO_DIFF,
        embedMetadata: false,
        audioOutputFormat: "ogg",
        playlist: { mode: "current" },
        presetName: "Other",
      },
      "explicit values over the preset",
    );
    await resolves(
      {
        url: URL_OK,
        presetId: BEST_PRESET.id,
        convertEnabled: false,
        writeSubtitles: false,
        bestQuality: true,
      },
      {
        ...BEST_DIFF,
        convertEnabled: false,
        writeSubtitles: false,
        bestQuality: true,
      },
      "explicit false over the preset",
    );
    refused(
      await resolve({ ...audio, profile: 5 }),
      INVALID,
      "profile must be a string when provided.",
      "wrongly typed profile",
    );
  });

  it("keeps the legacy profile flag", async () => {
    // A command payload whose known fields are all well typed does not carry
    // profileEnabled at all; stored rows do (typed-stored.spec.js).
    for (const profileEnabled of [false, "true", 0]) {
      await resolves(
        { url: URL_OK, profile: "custom", profileEnabled },
        { profile: "custom", advancedOptions: true },
        `dropped ${profileEnabled}`,
      );
    }
    // Beside a wrong type the whole raw payload is validated.
    refused(
      await resolve({
        url: URL_OK,
        profileEnabled: "true",
        subtitleLangs: 5,
      }),
      INVALID,
      "profileEnabled must be a boolean when provided.",
      "raw payload",
    );
    refused(
      await resolve({
        url: URL_OK,
        profile: "bogus",
        profileEnabled: false,
        subtitleLangs: 5,
      }),
      INVALID,
      "profile must be compatible, best-video, audio, or custom.",
      "bad profile with a disabled flag",
    );
  });

  it("previews a preset without a URL", async () => {
    for (const [presetId, diff] of [
      [AUDIO_PRESET.id, AUDIO_DIFF],
      [BEST_PRESET.id, BEST_DIFF],
      ["  typed-audio ", AUDIO_DIFF],
    ]) {
      assert.deepEqual(
        data(await preview({ presetId }), presetId),
        { ...base, url: "", ...diff },
        presetId,
      );
    }
    refused(
      await preview({ presetId: "nope" }),
      INVALID,
      "presetId does not match a saved preset.",
      "unknown preset",
    );
    for (const options of [{}, { presetId: 5 }, "x", null]) {
      refused(
        await preview(options),
        INVALID,
        "Preset options must be an object with a presetId string.",
        JSON.stringify(options),
      );
    }
  });

  it("queues with the same rules", async () => {
    const url = "https://example.com/typed-queue";
    const add = (options) =>
      invoke("e2e_add_to_queue", { urls: [url], options: options ?? null });
    await invoke("clear_queue");
    for (const options of [5, "x", [], true]) {
      refused(
        await add(options),
        INVALID,
        "Queue request options must be an object.",
        JSON.stringify(options),
      );
    }
    refused(
      await invoke("e2e_add_to_queue", { urls: "x", options: null }),
      INVALID,
      "URLs must be an array.",
      "urls",
    );
    for (const [options, code, message] of [
      [
        { profile: "bogus" },
        INVALID,
        "profile must be compatible, best-video, audio, or custom.",
      ],
      [{ profile: 5 }, INVALID, "profile must be a string when provided."],
      [
        { outputPath: "relative" },
        BAD_PATH,
        "Download outputPath must be an absolute path.",
      ],
      [{ playlist: [] }, INVALID, "playlist must be an object."],
    ]) {
      refused(await add(options), code, message, JSON.stringify(options));
    }
    assert.deepEqual(await invoke("get_queue"), [], "nothing was queued");

    for (const [options, diff] of [
      [null, {}],
      [{}, {}],
      [{ url: "ftp://ignored", bestQuality: null }, {}],
      [{ url: 5, unknown: true }, {}],
      [
        { presetId: AUDIO_PRESET.id, profile: "audio", embedMetadata: false },
        { ...AUDIO_DIFF, embedMetadata: false },
      ],
    ]) {
      const label = `queue options ${JSON.stringify(options)}`;
      await invoke("clear_queue");
      assert.deepEqual(
        data(await add(options), label),
        { added: 1, skipped: 0 },
        label,
      );
      const [item] = await invoke("get_queue");
      assert.equal(item.url, url, label);
      assert.deepEqual(item.request, { ...base, url, ...diff }, label);
    }
    await invoke("clear_queue");
  });

  it("drops a stale stored ffmpegPath", async () => {
    const folder = path.join(DATA_DIR, "typed-requests-ffmpeg");
    const ffmpeg = path.join(folder, "ffmpeg");
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(ffmpeg, "not run");
    const url = `${MEDIA}/clip-one.mp4?typed-stale=${Date.now()}`;
    await invoke("clear_queue");
    data(
      await invoke("e2e_add_to_queue", {
        urls: [url],
        options: { outputPath: DOWNLOADS, ffmpegPath: ffmpeg },
      }),
      "queue with a custom FFmpeg",
    );
    let [item] = await invoke("get_queue");
    assert.equal(item.request.ffmpegPath, ffmpeg);
    fs.rmSync(folder, { recursive: true, force: true });

    data(await invoke("start_queue"), "start queue");
    await browser.waitUntil(
      async () => {
        [item] = await invoke("get_queue");
        return ["completed", "failed", "cancelled"].includes(item?.status);
      },
      { timeout: 60_000, timeoutMsg: "queued item never finished" },
    );
    assert.equal(item.status, "completed", item.error);
    assert.equal(item.request.ffmpegPath, "");
    assert.equal(item.request.outputPath, DOWNLOADS);
    await invoke("clear_queue");
  });

  it("refuses settings one field at a time", async () => {
    for (const settings of [[], "x", 5, null]) {
      refused(
        await save(settings),
        INVALID,
        "Settings payload must be an object.",
        JSON.stringify(settings),
      );
    }
    const before = await settingsNow();
    const version = "settingsVersion must be an integer between 1 and 7.";
    const langs =
      "subtitleLangs must be a comma-separated list of language codes (e.g. en,es).";
    const proxy =
      "upstreamProxy must be empty or http://HOST:PORT, with no credentials, path, query, or fragment.";
    const choices = {
      downloadMode:
        "downloadMode must be compatible, best-video, audio, or custom.",
      dockTab: "dockTab must be queue, activity, or console.",
      theme: "theme must be one of: system, light, dark, purple.",
      gpuType: "gpuType must be one of: auto, nvidia, amd, intel.",
      audioFormat:
        "audioFormat must be one of: mp3, flac, ogg, wav, m4a, opus.",
      convertFormat: "convertFormat must be one of: mp4, mov, mp3, m4a.",
      updateChannel: "updateChannel must be auto, stable, or beta.",
    };
    const nope = path.join(DATA_DIR, "nope");
    const cases = [
      ...[0, 8, 1.5, "7", null].map((value) => [
        "settingsVersion",
        value,
        version,
      ]),
      ...SETTINGS_FLAGS.flatMap((key) =>
        ["yes", null].map((value) => [key, value, `${key} must be a boolean.`]),
      ),
      ...Object.entries(choices).flatMap(([key, message]) =>
        ["x", 5, null].map((value) => [key, value, message]),
      ),
      ...[5, "", "en, es", "x".repeat(257)].map((value) => [
        "subtitleLangs",
        value,
        langs,
      ]),
      ["browserChoice", 5, "browserChoice must be a string."],
      ["browserChoice", "netscape", "browserChoice is not an allowed browser."],
      ["ffmpegPath", 5, "ffmpegPath must be a string."],
      [
        "ffmpegPath",
        "x".repeat(1025),
        "ffmpegPath exceeds maximum length of 1024.",
      ],
      [
        "ffmpegPath",
        "bin/ffmpeg",
        'ffmpegPath must be an absolute path, empty string, or "ffmpeg".',
      ],
      ["ffmpegPath", nope, "ffmpegPath must point to ffmpeg or ffmpeg.exe."],
      ["ffmpegPath", path.join(nope, "ffmpeg"), "ffmpegPath does not exist."],
      ["upstreamProxy", 5, "upstreamProxy must be a string."],
      ["upstreamProxy", " http://127.0.0.1:1", proxy],
      ["downloadFolder", 5, "downloadFolder must be a string."],
      [
        "downloadFolder",
        "x".repeat(4097),
        "downloadFolder exceeds maximum length of 4096.",
      ],
      ["downloadFolder", "relative", "Download path must be an absolute path."],
    ];
    for (const [key, value, message] of cases) {
      refusedSetting(
        await save({ [key]: value }),
        [key],
        [message],
        `${key}=${JSON.stringify(value)}`,
      );
    }
    assert.deepEqual(await settingsNow(), before, "refusals changed settings");

    refusedSetting(
      await save({
        theme: "neon",
        upstreamProxy: 5,
        dockCollapsed: !before.dockCollapsed,
        browserChoice: 5,
        audioOnly: "x",
        settingsVersion: 99,
        unknownKey: 1,
      }),
      [
        "audioOnly",
        "browserChoice",
        "settingsVersion",
        "theme",
        "upstreamProxy",
      ],
      [
        "audioOnly must be a boolean.",
        "browserChoice must be a string.",
        version,
        choices.theme,
        "upstreamProxy must be a string.",
      ],
      "several bad fields",
    );
    assert.deepEqual(
      await settingsNow(),
      { ...before, dockCollapsed: !before.dockCollapsed },
      "only the good field was saved",
    );
    data(await save({ dockCollapsed: before.dockCollapsed }), "restore dock");
  });

  it("does not revalidate stored values", async () => {
    const folder = path.join(DATA_DIR, "typed-requests-stored");
    const ffmpeg = path.join(folder, "ffmpeg");
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(ffmpeg, "not run");
    const before = await settingsNow();
    data(await save({ ffmpegPath: ffmpeg }), "store a custom FFmpeg");
    fs.rmSync(folder, { recursive: true, force: true });

    const saved = data(
      await save({ ...(await settingsNow()), theme: "dark" }),
      "whole snapshot with a missing FFmpeg",
    );
    assert.equal(saved.ffmpegPath, ffmpeg);
    assert.equal(saved.theme, "dark");
    refusedSetting(
      await save({ ffmpegPath: path.join(folder, "other", "ffmpeg") }),
      ["ffmpegPath"],
      ["ffmpegPath does not exist."],
      "a changed missing path",
    );
    data(await save({ ffmpegPath: "", theme: before.theme }), "restore");
  });

  it("saves every accepted setting", async () => {
    const before = await settingsNow();
    const patch = {
      settingsVersion: 1,
      theme: "purple",
      showConsoleOutput: true,
      dockTab: "console",
      dockCollapsed: true,
      downloadMode: "custom",
      advancedOptions: false,
      audioOnly: true,
      bestQuality: true,
      askDownloadLocation: true,
      audioFormat: "opus",
      convertEnabled: true,
      convertFormat: "m4a",
      keepOriginalAfterConvert: false,
      firstLaunch: false,
      hookBrowser: true,
      browserChoice: " Firefox ",
      animateBackground: false,
      flatUi: true,
      notifications: false,
      denoReminderDismissed: true,
      gpuAcceleration: true,
      gpuType: "amd",
      ffmpegPath: " ffmpeg ",
      upstreamProxy: "http://127.0.0.1:9",
      downloadFolder: DOWNLOADS,
      hideSupportModal: true,
      checkUpdatesOnStartup: false,
      updateChannel: "stable",
      writeSubtitles: true,
      subtitleLangs: "de,ja",
      embedThumbnail: true,
      embedMetadata: true,
      sponsorblockRemove: true,
      showTaskbarProgress: false,
    };
    const expected = {
      ...before,
      ...patch,
      settingsVersion: 7,
      // Derived from downloadMode, whatever the patch said.
      advancedOptions: true,
      audioOnly: false,
      bestQuality: false,
      browserChoice: "firefox",
      ffmpegPath: "ffmpeg",
    };
    assert.deepEqual(data(await save(patch), "every setting"), expected);
    assert.deepEqual(await settingsNow(), expected, "persisted settings");

    const cleared = data(
      await save({
        ...before,
        downloadPresets: before.downloadPresets,
      }),
      "back to the base settings",
    );
    assert.deepEqual(cleared, before);
  });

  it("validates the preset list", async () => {
    const good = { id: "p1", name: "One", profile: "audio" };
    const list = `downloadPresets must be an array with at most 20 entries.`;
    const object = "Each download preset must be an object.";
    const id = "Preset IDs must be unique safe identifiers.";
    const name = "Preset names must be unique and at most 40 characters.";
    const profile = "Preset profile is invalid.";
    const before = await settingsNow();
    const many = Array.from({ length: 21 }, (_, index) => ({
      ...good,
      id: `p${index}`,
      name: `N${index}`,
    }));
    const cases = [
      ...["x", {}, 5, null, many].map((value) => [value, list]),
      ...[5, null, "x", []].map((entry) => [[entry], object]),
      [[{ name: "One", profile: "audio" }], id],
      ...[5, "", "bad id", "-a", "a".repeat(65)].map((value) => [
        [{ ...good, id: value }],
        id,
      ]),
      [[good, { ...good, id: " p1 ", name: "Two" }], id],
      ...[5, "", "  ", "n".repeat(41)].map((value) => [
        [{ ...good, name: value }],
        name,
      ]),
      [[good, { ...good, id: "p2", name: " one " }], name],
      ...[undefined, 5, "x"].map((value) => [
        [{ ...good, profile: value }],
        profile,
      ]),
      ...PRESET_BOOLEANS.map((key) => [
        [{ ...good, [key]: "x" }],
        `Preset ${key} must be a boolean.`,
      ]),
      ...[
        ["audioFormat", ["aac", 5]],
        ["videoFormat", ["a b", "", 5]],
        ["audioFormatId", ["a b", 5]],
        ["convertFormat", ["avi", 5]],
        ["gpuType", ["cuda", 5]],
        ["subtitleLangs", ["", "en, es", 5]],
      ].flatMap(([key, values]) =>
        values.map((value) => [
          [{ ...good, [key]: value }],
          `Preset ${key} is invalid.`,
        ]),
      ),
      [[{ ...good, playlist: 5 }], "playlist must be an object."],
      [[{ ...good, playlist: [] }], "playlist must be an object."],
      [[{ ...good, playlist: { mode: "range" } }], RANGE_MESSAGE],
      [
        [{ ...good, playlist: { mode: "range", start: 1.5, end: 2 } }],
        RANGE_MESSAGE,
      ],
      // The first bad entry wins.
      [[{ ...good, playlist: {} }, 5], MODE_MESSAGE],
    ];
    for (const [downloadPresets, message] of cases) {
      refusedSetting(
        await save({ downloadPresets }),
        ["downloadPresets"],
        [message],
        JSON.stringify(downloadPresets).slice(0, 200),
      );
    }

    const bad = [
      ["id", "bad id", INVALID, id],
      ["name", "", INVALID, name],
      ["profile", "x", INVALID, profile],
      ...PRESET_BOOLEANS.map((key) => [
        key,
        "x",
        INVALID,
        `Preset ${key} must be a boolean.`,
      ]),
      ...[
        "audioFormat",
        "videoFormat",
        "audioFormatId",
        "convertFormat",
        "gpuType",
        "subtitleLangs",
      ].map((key) => [key, 5, INVALID, `Preset ${key} is invalid.`]),
      ["playlist", 5, INVALID, "playlist must be an object."],
    ];
    await assertOrder(bad, (fields) =>
      save({ downloadPresets: [{ ...good, ...fields }] }),
    );
    assert.deepEqual(await settingsNow(), before, "a refused list was saved");

    const cleaned = data(
      await save({
        downloadPresets: [
          {
            id: " a1 ",
            name: "  My   Preset ",
            profile: "audio",
            videoFormat: " 22 ",
            subtitleLangs: " en ",
            bestQuality: null,
            playlist: { mode: "all", start: null },
            extra: 1,
          },
          // A fully typed list also reads an entry in field order.
          ["a2", "Listed", "custom", ...Array(16).fill(null)],
        ],
      }),
      "cleaned presets",
    );
    assert.deepEqual(cleaned.downloadPresets, [
      {
        id: "a1",
        name: "My Preset",
        profile: "audio",
        videoFormat: "22",
        subtitleLangs: "en",
        playlist: { mode: "all" },
      },
      { id: "a2", name: "Listed", profile: "custom" },
    ]);
    data(
      await save({ downloadPresets: before.downloadPresets }),
      "restore presets",
    );
  });

  it("persists the update channel", async () => {
    const before = (await settingsNow()).updateChannel;
    for (const [sent, stored] of [
      ["beta", "beta"],
      ["nightly", "beta"],
      ["stable", "stable"],
      [before, before],
    ]) {
      await invoke("set_update_channel", { channel: sent });
      assert.equal((await settingsNow()).updateChannel, stored, sent);
    }
  });

  /** Hand `document` to a lookup in place of yt-dlp's `-J` output. */
  function lookup(send, document) {
    fs.writeFileSync(
      path.join(DATA_DIR, "e2e-metadata-fixture.json"),
      document,
    );
    return send("https://example.com/typed?rosi-e2e-metadata-fixture=1");
  }

  it("parses odd format metadata", async () => {
    const formats = (document) => lookup(lookUpFormats, document);
    const unreadable = "Could not parse format metadata.";
    for (const document of [
      "nope",
      "[]",
      "5",
      '"x"',
      '{"formats":[]} x',
      '{"formats":[],"unread":"\\ud800"}',
      "{}",
      '{"formats":{}}',
      '{"formats":null}',
    ]) {
      refused(await formats(document), INTERNAL, unreadable, document);
    }
    for (const document of [
      '{"_type":"playlist","formats":[]}',
      '{"entries":[]}',
    ]) {
      refused(
        await formats(document),
        INTERNAL,
        "Format lookup needs a single video URL. Open a specific playlist item and try again.",
        document,
      );
    }
    assert.deepEqual(
      data(
        await formats('{"_type":5,"entries":{},"formats":[]}'),
        "not a playlist",
      ),
      { formats: [] },
    );

    const entry = (format_id, fields) => ({
      format_id,
      protocol: "https",
      ...fields,
    });
    const video = (format_id, fields) =>
      entry(format_id, { vcodec: "v", ...fields });
    const list = [
      5,
      null,
      "x",
      [],
      {},
      entry(5, { ext: "mp4" }),
      { format_id: "a", ext: "mp4" },
      { format_id: "b", ext: "mp4", protocol: 5 },
      entry("bad id", { ext: "mp4" }),
      { format_id: "c", ext: "mp4", protocol: "rtmp" },
      entry("d", { ext: "MHTML" }),
      entry("e", { ext: "mp4", format_note: "Storyboard" }),
      entry("c1", { vcodec: "h264", acodec: "aac" }),
      entry("c2", { vcodec: "h264", acodec: "none" }),
      entry("c3", { vcodec: null, acodec: " aac " }),
      entry("c4", { vcodec: "NONE", acodec: "None", ext: "mp4" }),
      entry("c5", { vcodec: "none", ext: "mp4" }),
      entry("c6", { acodec: "none", ext: "m4a" }),
      entry("c7", { ext: "mp3" }),
      entry("c8", { vcodec: null, acodec: null, ext: "mp4" }),
      entry("c9", { vcodec: 5, acodec: "", ext: "zip" }),
      entry("c10", { vcodec: 5, ext: 5 }),
      entry("c11", { format_note: 5, ext: 5, vcodec: "vp9" }),
      video("n1", {
        fps: 23.976,
        filesize: 1024,
        filesize_approx: 1536.5,
        width: 1920,
        height: 1080,
      }),
      video("n2", { fps: "30", filesize: "5", filesize_approx: -5 }),
      video("n3", {
        fps: 0,
        filesize: 1e30,
        filesize_approx: 0.4,
        width: "1920",
        height: 1080,
        resolution: "unknown",
      }),
      video("n4", {
        fps: -1,
        resolution: "Audio Only",
        width: 0,
        height: 1080,
      }),
      video("n5", { fps: null, resolution: "  ", width: -1, height: 2 }),
      video("n6", { resolution: 5, width: 2, height: 4 }),
      video("n7", { resolution: "720p", width: 2, height: 4 }),
    ].map((value) => JSON.stringify(value));
    // Shapes JSON.stringify cannot write: a float dimension and repeated keys.
    list.push(
      '{"format_id":"n8","protocol":"https","vcodec":"v","width":1920.0,"height":1080,"fps":30.0,"filesize":2048.0}',
      '{"format_id":"first","format_id":"last","protocol":"https","vcodec":"v","vcodec":"none","acodec":"a"}',
    );
    const parsed = data(
      await formats(`{"formats":[${list.join(",")}]}`),
      "odd formats",
    ).formats.map((format) => {
      const fields = { ...format };
      delete fields.displayLabel;
      return fields;
    });
    const videoOnly = (formatId, fields) => ({
      formatId,
      streamKind: "video",
      vcodec: "v",
      ...fields,
    });
    assert.deepEqual(parsed, [
      {
        formatId: "c1",
        streamKind: "audioVideo",
        vcodec: "h264",
        acodec: "aac",
      },
      { formatId: "c2", streamKind: "video", vcodec: "h264" },
      { formatId: "c3", streamKind: "audio", acodec: "aac" },
      { formatId: "c5", streamKind: "audio" },
      { formatId: "c6", streamKind: "video" },
      { formatId: "c7", streamKind: "audio" },
      { formatId: "c8", streamKind: "audioVideo" },
      { formatId: "c11", streamKind: "video", vcodec: "vp9" },
      videoOnly("n1", {
        resolution: "1920x1080",
        fps: 23.976,
        fileSizeBytes: 1024,
        estimatedSizeBytes: 1537,
      }),
      videoOnly("n2"),
      videoOnly("n3", { estimatedSizeBytes: 0 }),
      videoOnly("n4"),
      videoOnly("n5"),
      videoOnly("n6", { resolution: "2x4" }),
      videoOnly("n7", { resolution: "720p" }),
      videoOnly("n8", { fps: 30, fileSizeBytes: 2048 }),
      { formatId: "last", streamKind: "audio", acodec: "a" },
    ]);
  });

  it("parses odd preview metadata", async () => {
    // The URL names no playlist, so Rust picks the single-video mode.
    const info = (document) => lookup(lookUpVideo, document);
    for (const document of [
      "nope",
      "[]",
      "5",
      '{"title":"t","unread":"\\ud800"}',
    ]) {
      refused(
        await info(document),
        INTERNAL,
        "Could not parse video information.",
        document,
      );
    }
    const empty = {
      title: "Untitled",
      uploader: null,
      durationSeconds: null,
      thumbnail: null,
      ext: null,
      viewCount: null,
      isPlaylist: false,
      playlistCount: null,
      webpageUrl: null,
    };
    const playlist = { ...empty, title: "Playlist", isPlaylist: true };
    const image = (name) => `https://example.com/${name}.jpg`;
    const entries = (count) => Array.from({ length: count }, () => ({}));
    const cases = [
      [{}, empty],
      [
        {
          _type: 5,
          title: 5,
          fulltitle: "Full",
          uploader: 5,
          channel: "  ",
          creator: "C",
          duration: "10",
          view_count: true,
          ext: ["mp4"],
          webpage_url: "ftp://example.com/x",
          thumbnail: 5,
          thumbnails: [{ url: image("a") }, { url: image("b") }],
          playlist_count: "3",
          entries: {},
        },
        { ...empty, title: "Full", uploader: "C", thumbnail: image("b") },
      ],
      [
        {
          title: "T",
          channel: "Ch",
          duration: 10.5,
          view_count: 3,
          ext: "mp4",
          webpage_url: "https://example.com/w",
          thumbnail: image("t"),
          thumbnails: "x",
        },
        {
          ...empty,
          title: "T",
          uploader: "Ch",
          durationSeconds: 10.5,
          viewCount: 3,
          ext: "mp4",
          webpageUrl: "https://example.com/w",
          thumbnail: image("t"),
        },
      ],
      [
        {
          thumbnail: "http://localhost/x.jpg",
          thumbnails: [{ url: image("a") }, 5],
          entries: [{ thumbnail: image("e") }],
        },
        { ...playlist, thumbnail: image("e"), playlistCount: 1 },
      ],
      [
        { entries: [5, { thumbnail: image("e") }] },
        { ...playlist, playlistCount: 2 },
      ],
      [{ entries: [] }, { ...playlist, playlistCount: 0 }],
      [{ _type: "playlist" }, playlist],
      [
        { entries: [1, null, "x"], playlist_count: 42 },
        { ...playlist, playlistCount: 42 },
      ],
      [{ entries: entries(499) }, { ...playlist, playlistCount: 499 }],
      [{ entries: entries(500) }, playlist],
    ];
    for (const [document, expected] of cases) {
      const text = JSON.stringify(document);
      assert.deepEqual(
        data(await info(text), text.slice(0, 200)),
        expected,
        text.slice(0, 200),
      );
    }
    for (const [text, title] of [
      ['{"title":"a","title":"b"}', "b"],
      ['{"title":"a","title":5}', "Untitled"],
    ]) {
      assert.equal(data(await info(text), text).title, title, text);
    }
  });
});
