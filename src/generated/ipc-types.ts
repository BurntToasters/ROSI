// Generated from src-tauri/src/types.rs by the ts_bindings test. Do not edit.

export type Theme = "system" | "light" | "dark" | "purple";

export type DockTab = "queue" | "activity" | "console";

export type DownloadProfile = "compatible" | "best-video" | "audio" | "custom";

export type GpuType = "auto" | "nvidia" | "amd" | "intel";

export type UpdateChannel = "auto" | "stable" | "beta";

export type PlaylistSelection = { mode: "current" | "all" | "range", start?: number | null, end?: number | null, };

export type DownloadPreset = { id: string, name: string, profile: DownloadProfile, bestQuality?: boolean | null, audioOnly?: boolean | null, audioFormat?: string | null, videoFormat?: string | null, audioFormatId?: string | null, convertEnabled?: boolean | null, convertFormat?: string | null, keepOriginalAfterConvert?: boolean | null, gpuAcceleration?: boolean | null, gpuType?: GpuType | null, writeSubtitles?: boolean | null, subtitleLangs?: string | null, embedThumbnail?: boolean | null, embedMetadata?: boolean | null, sponsorblockRemove?: boolean | null, playlist?: PlaylistSelection | null, };

export type Settings = { settingsVersion: number, theme: Theme, showConsoleOutput: boolean, dockTab: DockTab, dockCollapsed: boolean, downloadMode: DownloadProfile, downloadPresets: Array<DownloadPreset>, askDownloadLocation: boolean, advancedOptions: boolean, audioOnly: boolean, audioFormat: string, convertEnabled: boolean, convertFormat: string, keepOriginalAfterConvert: boolean, firstLaunch: boolean, hookBrowser: boolean, browserChoice: string, animateBackground: boolean, flatUi: boolean, notifications: boolean, denoReminderDismissed: boolean, gpuAcceleration: boolean, gpuType: GpuType, bestQuality: boolean, ffmpegPath: string, upstreamProxy: string, downloadFolder: string, hideSupportModal: boolean, checkUpdatesOnStartup: boolean, updateChannel: UpdateChannel, writeSubtitles: boolean, subtitleLangs: string, embedThumbnail: boolean, embedMetadata: boolean, sponsorblockRemove: boolean, showTaskbarProgress: boolean, };

export type SettingsSnapshot = { settings: Settings,
/**
 * False when the controls show fallback defaults for an unreadable profile.
 */
available: boolean, revision: number, privacyEpoch: number, clientId: number, };

export type SettingsTicket = { clientId: number, seq: number, privacyEpoch: number, };

export type RejectedSetting = { key: string, message: string, };

export type SettingsSaveStatus = "saved" | "newerVersion";

export type SaveSettingsOutcome = { snapshot: SettingsSnapshot, seq: number, rejected: Array<RejectedSetting>, status: SettingsSaveStatus,
/**
 * The preset a `savePreset` change wrote.
 */
presetId?: string | null, };

export type SettingsSection = "download" | "enhancements" | "browser" | "interface" | "application";

export type SettingsChange = { "type": "patch", patch: Partial<Settings>, } | { "type": "setProfile", mode: DownloadProfile, } | { "type": "resetSection", section: SettingsSection, } | { "type": "savePreset", name: string, videoFormat?: string | null, audioFormatId?: string | null, playlist?: PlaylistSelection | null, } | { "type": "deletePreset", id: string, } | { "type": "completeSetup", patch: Partial<Settings>, mode?: DownloadProfile | null, } | { "type": "skipSetup" };

export type DownloadRequestOptions = { url: string, outputPath: string, ffmpegPath?: string | null, convertEnabled?: boolean | null, convertFormat?: string | null, keepOriginal?: boolean | null, videoFormat?: string | null,
/**
 * A selected yt-dlp audio format ID.
 */
audioFormat?: string | null, playlist?: PlaylistSelection | null, profile?: DownloadProfile | null, presetId?: string | null, presetName?: string | null, bestQuality?: boolean | null, advancedOptions?: boolean | null, audioOnly?: boolean | null,
/**
 * Audio extraction format, separate from the yt-dlp audio format ID.
 */
audioOutputFormat?: string | null, hookBrowser?: boolean | null, browserChoice?: string | null, gpuAcceleration?: boolean | null, gpuType?: GpuType | null, writeSubtitles?: boolean | null, subtitleLangs?: string | null, embedThumbnail?: boolean | null, embedMetadata?: boolean | null, sponsorblockRemove?: boolean | null, };

export type Owner = "manual" | "queue";

export type Outcome = "success" | "failed" | "cancelled";

export type DownloadCompletion = { id: string, sessionId?: number | null, owner: Owner, queueItemId?: string | null, outcome: Outcome, statusMessage: string, url: string, profile?: DownloadProfile | null, presetId?: string | null, presetName?: string | null, request: DownloadRequestOptions, filename?: string | null, outputPath?: string | null, outputPaths?: Array<string> | null, failedPaths?: Array<string> | null,
/**
 * Activity retains these totals when compacting the lists of paths.
 */
savedCount?: number | null, failedCount?: number | null,
/**
 * yt-dlp reported a partial playlist without an exact failed total.
 */
partialPlaylist?: boolean | null, sizeBytes?: number | null, format?: string | null, error?: string | null, startedAt: number, completedAt: number,
/**
 * The submission this ended. Set on the event only, never stored.
 */
requestId?: string | null,
/**
 * The link opened a playlist, but one video was asked for. Set on the
 * event only, never stored.
 */
playlistRefused?: boolean | null, };

export type DownloadActivitySnapshot = { revision: number,
/**
 * One row per record, newest first.
 */
rows: Array<ActivityRow>, };

export type ActivityClass = "success" | "partial" | "failed" | "cancelled";

export type ActivityErrorKind = "forbidden" | "notFound" | "rateLimited" | "unsupportedUrl";

export type ActivityRow = { id: string, class: ActivityClass, title: string,
/**
 * Null when the title already is the host, or there is none.
 */
host: string | null, profile: DownloadProfile | null, presetName: string | null, sizeBytes: number | null, savedCount: number,
/**
 * Null for a partial playlist whose failed entries have no paths.
 */
failedCount: number | null,
/**
 * Null when there is no file to offer.
 */
revealPath: string | null, url: string, error: string | null, errorKind: ActivityErrorKind | null,
/**
 * The link opened a playlist, so only a replay of the playlist can work.
 */
playlistRefused: boolean, completedAt: number, canReplay: boolean, };

export type DistributionChannel = "github" | "msstore";

export type AppInfo = { version: string, isBeta: boolean, channel: DistributionChannel, platform: "darwin" | "win32" | "linux", flatpak: boolean, packaged: boolean, };

export type Phase = "download" | "merge" | "convert" | "idle";

export type JobProgressEvent = { phase: Phase, sessionId?: number | null,
/**
 * The submission that started the session, if one did.
 */
requestId?: string | null,
/**
 * `null` when the phase has no determinate percentage.
 */
phasePercent?: number | null,
/**
 * Progress for only the active item, before queue weighting.
 */
itemOverallPercent: number,
/**
 * Queue-weighted progress for queue downloads, otherwise itemOverallPercent.
 */
overallPercent: number, queueItemId?: string | null, status: string, details?: string | null, indeterminate: boolean, downloadedBytes?: number | null, totalBytes?: number | null, speedBytesPerSecond?: number | null, etaSeconds?: number | null,
/**
 * Whether this session's effective settings add a merge phase. The
 * renderer plans its phase display from these, not from global settings.
 */
expectMerge: boolean,
/**
 * Whether this session's effective settings add a convert phase.
 */
expectConvert: boolean, };

export type ManualTerminal = { requestId: string, outcome: Outcome, outputPath: string | null,
/**
 * The link, when it was refused because it opens a playlist.
 */
refusedPlaylist: string | null, };

export type ManualDownloadSnapshot = { revision: number, sessionId: number | null, requestId: string | null, expectMerge: boolean, expectConvert: boolean, progress: JobProgressEvent | null, completion: ManualTerminal | null, };

export type QueueStatus = "pending" | "downloading" | "completed" | "failed" | "cancelled";

export type QueueItem = { id: string, url: string, status: QueueStatus, addedAt: number, startedAt?: number | null, completedAt?: number | null, request?: DownloadRequestOptions | null,
/**
 * The saved destination no longer passes validation. Never execute this
 * request or sweep the old folder until the user chooses a valid one.
 */
needsFolder?: boolean | null,
/**
 * The link opened a playlist, so a plain retry would fail again. Set in
 * display snapshots only; the saved error decides it.
 */
playlistRefused?: boolean | null, filename?: string | null, outputPath?: string | null, sizeBytes?: number | null, error?: string | null, };

export type QueueSnapshot = { revision: number, items: Array<QueueItem>, running: boolean, pauseReason: string | null, };

export type VideoInfo = { title: string, uploader?: string | null, durationSeconds?: number | null, thumbnail?: string | null, ext?: string | null, viewCount?: number | null, isPlaylist: boolean, playlistCount?: number | null, webpageUrl?: string | null, };

export type VideoLookup = { info: VideoInfo, playlistMode: "current" | "all",
/**
 * Whether the preview came from the cache.
 */
cached: boolean, };

export type StreamKind = "audio" | "video" | "audioVideo";

export type FormatEntry = { formatId: string, streamKind: StreamKind, vcodec?: string | null, acodec?: string | null, resolution?: string | null, fps?: number | null, fileSizeBytes?: number | null, estimatedSizeBytes?: number | null,
/**
 * Option text for format pickers, built by the backend. The renderer shows it verbatim.
 */
displayLabel: string, };

export type FormatList = { formats: Array<FormatEntry>, };

export type DownloadStats = { totalDownloads: number, successfulDownloads: number, failedDownloads: number, cancelledDownloads: number, totalBytesDownloaded: number, formatCounts: { [key in string]: number }, firstDownloadAt?: number | null, lastDownloadAt?: number | null, };

export type IpcError = { code: "VALIDATION_ERROR" | "INVALID_URL" | "INVALID_PATH" | "NOT_AVAILABLE" | "INTERNAL_ERROR" | "NEWER_VERSION", message: string, details?: string | null, };

export type PresetOptionsInput = { presetId: string, };

export type QueueTextInput = { text: string, };

export type ExtractedQueueUrls = { urls: Array<string>, rejected: Array<string>, rejectedCount: number, };

export type SubmissionSource = { "kind": "fields", text: string,
/**
 * The link the format pickers and playlist controls belong to.
 */
mainUrl?: string | null, presetId?: string | null, presetApplied?: boolean | null, formats?: SubmissionFormats | null,
/**
 * Present only while the playlist controls are visible.
 */
playlist?: SubmissionPlaylist | null, } | { "kind": "activity", id: string,
/**
 * Download every entry of a link that was refused as a playlist.
 */
entirePlaylist?: boolean | null, };

export type SubmissionFormats = {
/**
 * Whether the pickers list formats for the main link.
 */
listed: boolean, video?: string | null, audio?: string | null, };

export type PlaylistMode = "current" | "all" | "range";

export type SubmissionPlaylist = { mode: PlaylistMode, start?: number | null, end?: number | null, };

export type SubmissionAction = "download" | "queue";

export type SubmissionRefusal = "settings" | "preset" | "empty" | "url" | "links" | "format" | "playlist" | "queueRunning" | "downloadRunning" | "folderDialog" | "notFound" | "failed";

export type CancelReason = "request" | "folder";

export type SubmissionReply = { "status": "started", sessionId: number, expectMerge: boolean, expectConvert: boolean, } | { "status": "queued", added: number, skipped: number,
/**
 * Pasted links that were not usable.
 */
rejected: number, } | { "status": "cancelled", reason: CancelReason, } | { "status": "refused", code: SubmissionRefusal, message: string, };

export type SubmissionDescription = { request: DownloadRequestOptions,
/**
 * Whether this request waits for a chosen video or audio format.
 */
needsFormat: boolean, };

export type QueueStarted = { started: boolean, };

export type RemovedCount = { removed: number, };

export type Opened = { opened: boolean, };

export type Exported = { exported: boolean, };

export type Imported = { imported: boolean, snapshot: SettingsSnapshot | null, };

export type InstallResult = { success?: boolean | null, cancelled?: boolean | null, output?: string | null, error?: string | null, };

export type QueueReorderInput = { id: string, direction: "up" | "down", };

export type UpdaterStatusEvent = { "status": "checking", origin: CheckOrigin, } | { "status": "available", candidateId: number, version: string, releaseNotes: string | null, isBeta: boolean,
/**
 * Flatpak builds read the feed; the update is taken from the release page.
 */
manualInstall: boolean, origin: CheckOrigin, } | { "status": "not-available", version: string, isBeta: boolean, origin: CheckOrigin, } | { "status": "error", message: string, kind: UpdaterErrorKind, origin: CheckOrigin | null, } | { "status": "cancelled" } | { "status": "downloaded", candidateId: number, version: string, };

export type CheckOrigin = "manual" | "background";

export type UpdaterErrorKind = "feed" | "download" | "install";

export type UpdaterProgressEvent = { percent: number, bytesPerSecond: number, transferred: number, total: number, };

export type UpdateTransfer = { "phase": "downloading", generation: number, candidateId: number, version: string, progress: UpdaterProgressEvent | null, } | { "phase": "downloaded", generation: number, candidateId: number, version: string, };

export type CheckRefusalReason = "dev-mode" | "busy" | "message";

export type CheckRefusal = { reason: CheckRefusalReason, message: string, };

export type DownloadOutcome = { success: boolean, cancelled: boolean, error: string | null, };
