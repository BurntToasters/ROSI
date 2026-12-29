//! Shared data model. Field names serialize as camelCase so the frontend sees
//! the same shapes the Electron preload bridge exposed in ROSI v4.

use crate::ipc::{present_payload, FalliblePayload, JsonObject};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

/// A closed set of setting values, serialized as fixed strings.
macro_rules! string_enum {
    ($(#[$meta:meta])* $name:ident { $($variant:ident => $text:literal),+ $(,)? }) => {
        $(#[$meta])*
        #[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
        #[cfg_attr(test, derive(ts_rs::TS))]
        pub enum $name {
            $(#[serde(rename = $text)] $variant),+
        }

        impl $name {
            pub const NAMES: &'static [&'static str] = &[$($text),+];

            // Not every enum is converted back to its name outside serde.
            #[allow(dead_code)]
            pub fn as_str(self) -> &'static str {
                match self {
                    $(Self::$variant => $text),+
                }
            }

            pub fn parse(value: &str) -> Option<Self> {
                match value {
                    $($text => Some(Self::$variant),)+
                    _ => None,
                }
            }
        }
    };
}

string_enum!(Theme {
    System => "system",
    Light => "light",
    Dark => "dark",
    Purple => "purple",
});

string_enum!(DockTab {
    Queue => "queue",
    Activity => "activity",
    Console => "console",
});

string_enum!(DownloadProfile {
    Compatible => "compatible",
    BestVideo => "best-video",
    Audio => "audio",
    Custom => "custom",
});

string_enum!(GpuType {
    Auto => "auto",
    Nvidia => "nvidia",
    Amd => "amd",
    Intel => "intel",
});

string_enum!(UpdateChannel {
    Auto => "auto",
    Stable => "stable",
    Beta => "beta",
});

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS))]
#[cfg_attr(test, ts(optional_fields = nullable))]
pub struct PlaylistSelection {
    #[cfg_attr(test, ts(type = "\"current\" | \"all\" | \"range\""))]
    pub mode: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub start: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub end: Option<u32>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS))]
#[cfg_attr(test, ts(optional_fields = nullable))]
pub struct DownloadPreset {
    pub id: String,
    pub name: String,
    #[cfg_attr(test, ts(as = "DownloadProfile"))]
    pub profile: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub best_quality: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub audio_only: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub audio_format: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub video_format: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub audio_format_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub convert_enabled: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub convert_format: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub keep_original_after_convert: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub gpu_acceleration: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(as = "Option<GpuType>"))]
    pub gpu_type: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub write_subtitles: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub subtitle_langs: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub embed_thumbnail: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub embed_metadata: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sponsorblock_remove: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub playlist: Option<PlaylistSelection>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS))]
#[cfg_attr(test, ts(optional_fields = nullable))]
pub struct Settings {
    pub settings_version: u32,
    pub theme: Theme,
    pub show_console_output: bool,
    pub dock_tab: DockTab,
    pub dock_collapsed: bool,
    pub download_mode: DownloadProfile,
    pub download_presets: Vec<DownloadPreset>,
    pub ask_download_location: bool,
    pub advanced_options: bool,
    pub audio_only: bool,
    pub audio_format: String,
    pub convert_enabled: bool,
    pub convert_format: String,
    pub keep_original_after_convert: bool,
    pub first_launch: bool,
    pub hook_browser: bool,
    pub browser_choice: String,
    pub animate_background: bool,
    pub flat_ui: bool,
    pub notifications: bool,
    pub deno_reminder_dismissed: bool,
    pub gpu_acceleration: bool,
    pub gpu_type: GpuType,
    pub best_quality: bool,
    pub ffmpeg_path: String,
    pub upstream_proxy: String,
    pub download_folder: String,
    pub hide_support_modal: bool,
    pub check_updates_on_startup: bool,
    pub update_channel: UpdateChannel,
    pub write_subtitles: bool,
    pub subtitle_langs: String,
    pub embed_thumbnail: bool,
    pub embed_metadata: bool,
    pub sponsorblock_remove: bool,
    pub show_taskbar_progress: bool,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS))]
#[cfg_attr(test, ts(optional_fields = nullable))]
pub struct DownloadRequestOptions {
    pub url: String,
    pub output_path: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ffmpeg_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub convert_enabled: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub convert_format: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub keep_original: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub video_format: Option<String>,
    /// A selected yt-dlp audio format ID.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub audio_format: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub playlist: Option<PlaylistSelection>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(as = "Option<DownloadProfile>"))]
    pub profile: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub preset_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub preset_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub best_quality: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub advanced_options: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub audio_only: Option<bool>,
    /// Audio extraction format, separate from the yt-dlp audio format ID.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub audio_output_format: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub hook_browser: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub browser_choice: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub gpu_acceleration: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(as = "Option<GpuType>"))]
    pub gpu_type: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub write_subtitles: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub subtitle_langs: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub embed_thumbnail: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub embed_metadata: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sponsorblock_remove: Option<bool>,
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
#[cfg_attr(test, derive(ts_rs::TS))]
pub enum Owner {
    Manual,
    Queue,
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
#[cfg_attr(test, derive(ts_rs::TS))]
pub enum Outcome {
    Success,
    Failed,
    Cancelled,
}

impl Outcome {
    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "success" => Some(Self::Success),
            "failed" => Some(Self::Failed),
            "cancelled" => Some(Self::Cancelled),
            _ => None,
        }
    }
}

/// Structured result of one download session. Activity entries share this shape.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS))]
#[cfg_attr(test, ts(optional_fields = nullable))]
pub struct DownloadCompletion {
    pub id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub session_id: Option<u64>,
    pub owner: Owner,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub queue_item_id: Option<String>,
    pub outcome: Outcome,
    pub status_message: String,
    pub url: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(as = "Option<DownloadProfile>"))]
    pub profile: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub preset_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub preset_name: Option<String>,
    pub request: DownloadRequestOptions,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub filename: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub output_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub output_paths: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub failed_paths: Option<Vec<String>>,
    /// Activity retains these totals when compacting the lists of paths.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub saved_count: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub failed_count: Option<usize>,
    /// yt-dlp reported a partial playlist without an exact failed total.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub partial_playlist: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub size_bytes: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub format: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    pub started_at: u64,
    pub completed_at: u64,
    /// The submission this ended. Set on the event only, never stored.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub request_id: Option<String>,
    /// The link opened a playlist, but one video was asked for. Set on the
    /// event only, never stored.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub playlist_refused: Option<bool>,
}

/// Download activity with the revision of the change that produced it. The
/// revision rises on every history change (load, append, clear), so the renderer
/// can drop a snapshot that arrives after a newer one.
#[derive(Clone, Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS))]
pub struct DownloadActivitySnapshot {
    pub revision: u64,
    /// E2E builds only: the complete records, which specs read.
    #[cfg(feature = "e2e")]
    #[cfg_attr(test, ts(skip))]
    pub entries: Vec<DownloadCompletion>,
    /// One row per record, newest first.
    pub rows: Vec<ActivityRow>,
}

#[derive(Clone, Copy, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
#[cfg_attr(test, derive(ts_rs::TS))]
pub enum ActivityClass {
    Success,
    /// A failed download that still saved some of its files.
    Partial,
    Failed,
    Cancelled,
}

#[derive(Clone, Copy, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS))]
pub enum ActivityErrorKind {
    Forbidden,
    NotFound,
    RateLimited,
    UnsupportedUrl,
}

/// What the activity panel shows for one record, without any wording.
#[derive(Clone, Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS))]
pub struct ActivityRow {
    pub id: String,
    pub class: ActivityClass,
    pub title: String,
    /// Null when the title already is the host, or there is none.
    pub host: Option<String>,
    #[cfg_attr(test, ts(as = "Option<DownloadProfile>"))]
    pub profile: Option<String>,
    pub preset_name: Option<String>,
    pub size_bytes: Option<u64>,
    pub saved_count: usize,
    /// Null for a partial playlist whose failed entries have no paths.
    pub failed_count: Option<usize>,
    /// Null when there is no file to offer.
    pub reveal_path: Option<String>,
    pub url: String,
    pub error: Option<String>,
    pub error_kind: Option<ActivityErrorKind>,
    /// The link opened a playlist, so only a replay of the playlist can work.
    pub playlist_refused: bool,
    pub completed_at: u64,
    pub can_replay: bool,
}

#[derive(Clone, Copy, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
#[cfg_attr(test, derive(ts_rs::TS))]
pub enum DistributionChannel {
    Github,
    Msstore,
}

/// What this build is and where it runs.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS))]
pub struct AppInfo {
    pub version: String,
    pub is_beta: bool,
    pub channel: DistributionChannel,
    #[cfg_attr(test, ts(type = "\"darwin\" | \"win32\" | \"linux\""))]
    pub platform: &'static str,
    pub flatpak: bool,
    pub packaged: bool,
}

#[derive(Clone, Copy, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
#[cfg_attr(test, derive(ts_rs::TS))]
pub enum Phase {
    Download,
    Merge,
    Convert,
    Idle,
}

#[derive(Clone, Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS))]
#[cfg_attr(test, ts(optional_fields = nullable))]
pub struct JobProgressEvent {
    pub phase: Phase,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub session_id: Option<u64>,
    /// The submission that started the session, if one did.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub request_id: Option<String>,
    /// `null` when the phase has no determinate percentage.
    pub phase_percent: Option<f64>,
    /// Progress for only the active item, before queue weighting.
    pub item_overall_percent: f64,
    /// Queue-weighted progress for queue downloads, otherwise itemOverallPercent.
    pub overall_percent: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub queue_item_id: Option<String>,
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub details: Option<String>,
    pub indeterminate: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub downloaded_bytes: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub total_bytes: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub speed_bytes_per_second: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub eta_seconds: Option<f64>,
    /// Whether this session's effective settings add a merge phase. The
    /// renderer plans its phase display from these, not from global settings.
    pub expect_merge: bool,
    /// Whether this session's effective settings add a convert phase.
    pub expect_convert: bool,
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
#[cfg_attr(test, derive(ts_rs::TS))]
pub enum QueueStatus {
    Pending,
    Downloading,
    Completed,
    Failed,
    Cancelled,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS))]
#[cfg_attr(test, ts(optional_fields = nullable))]
pub struct QueueItem {
    pub id: String,
    pub url: String,
    pub status: QueueStatus,
    pub added_at: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub started_at: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub completed_at: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub request: Option<DownloadRequestOptions>,
    /// The saved destination no longer passes validation. Never execute this
    /// request or sweep the old folder until the user chooses a valid one.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub needs_folder: Option<bool>,
    /// The link opened a playlist, so a plain retry would fail again. Set in
    /// display snapshots only; the saved error decides it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub playlist_refused: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub filename: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub output_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub size_bytes: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

/// Enough to reconcile a missed terminal event, without retaining the request
/// or a playlist's output list after the session has ended.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS))]
pub struct ManualTerminal {
    pub request_id: String,
    pub outcome: Outcome,
    pub output_path: Option<String>,
    /// The link, when it was refused because it opens a playlist.
    pub refused_playlist: Option<String>,
}

#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS))]
pub struct ManualDownloadSnapshot {
    pub revision: u64,
    pub session_id: Option<u64>,
    pub request_id: Option<String>,
    pub expect_merge: bool,
    pub expect_convert: bool,
    pub progress: Option<JobProgressEvent>,
    pub completion: Option<ManualTerminal>,
}

/// Payload of `queue-update`. `revision` increases with every queue change the
/// coordinator publishes, so the renderer can drop an older snapshot.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS))]
pub struct QueueSnapshot {
    pub revision: u64,
    pub items: Vec<QueueItem>,
    pub running: bool,
    pub pause_reason: Option<String>,
    #[cfg(feature = "e2e")]
    #[cfg_attr(test, ts(skip))]
    pub live_outcome_count: usize,
}

#[derive(Clone, Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS))]
#[cfg_attr(test, ts(optional_fields = nullable))]
pub struct VideoInfo {
    pub title: String,
    pub uploader: Option<String>,
    pub duration_seconds: Option<f64>,
    pub thumbnail: Option<String>,
    pub ext: Option<String>,
    pub view_count: Option<f64>,
    pub is_playlist: bool,
    pub playlist_count: Option<f64>,
    pub webpage_url: Option<String>,
}

/// A preview from `look_up_video`.
#[derive(Clone, Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS))]
pub struct VideoLookup {
    pub info: VideoInfo,
    #[cfg_attr(test, ts(type = "\"current\" | \"all\""))]
    pub playlist_mode: &'static str,
    /// Whether the preview came from the cache.
    pub cached: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS))]
pub enum StreamKind {
    Audio,
    Video,
    AudioVideo,
}

#[derive(Clone, Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS))]
#[cfg_attr(test, ts(optional_fields = nullable))]
pub struct FormatEntry {
    pub format_id: String,
    pub stream_kind: StreamKind,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub vcodec: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub acodec: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub resolution: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fps: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub file_size_bytes: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub estimated_size_bytes: Option<u64>,
    /// Option text for format pickers, built by the backend. The renderer shows it verbatim.
    pub display_label: String,
}

#[derive(Clone, Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS))]
pub struct FormatList {
    pub formats: Vec<FormatEntry>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
#[serde(default, rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS))]
#[cfg_attr(test, ts(optional_fields = nullable))]
pub struct DownloadStats {
    pub total_downloads: u64,
    pub successful_downloads: u64,
    pub failed_downloads: u64,
    pub cancelled_downloads: u64,
    pub total_bytes_downloaded: u64,
    pub format_counts: BTreeMap<String, u64>,
    pub first_download_at: Option<u64>,
    pub last_download_at: Option<u64>,
}

#[cfg(feature = "e2e")]
#[derive(Clone, Copy, Debug, Default, Serialize, PartialEq, Eq)]
pub struct GpuDetectionResult {
    pub nvidia: bool,
    pub amd: bool,
    pub intel: bool,
}

/// `reorder_queue_item` request as sent. A missing or wrong-typed field is
/// refused by `validate_queue_reorder` with that field's message.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS))]
pub struct QueueReorderInput {
    #[cfg_attr(test, ts(type = "string"))]
    pub id: Option<FalliblePayload<String>>,
    #[cfg_attr(test, ts(type = "\"up\" | \"down\""))]
    pub direction: Option<FalliblePayload<String>>,
}

/// A partial settings update as the renderer sends it. Each known key is
/// typed on its own (`None` when absent, `Invalid` for a wrong type, `null`
/// included), so `validate_settings_patch` can refuse fields one at a time.
/// Unknown keys are ignored.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SettingsPatchInput {
    #[serde(default, deserialize_with = "present_payload")]
    pub settings_version: Option<FalliblePayload<f64>>,
    #[serde(default, deserialize_with = "present_payload")]
    pub download_presets: Option<FalliblePayload<Vec<DownloadPreset>>>,
    #[serde(default, deserialize_with = "present_payload")]
    pub show_console_output: Option<FalliblePayload<bool>>,
    #[serde(default, deserialize_with = "present_payload")]
    pub dock_collapsed: Option<FalliblePayload<bool>>,
    #[serde(default, deserialize_with = "present_payload")]
    pub ask_download_location: Option<FalliblePayload<bool>>,
    #[serde(default, deserialize_with = "present_payload")]
    pub advanced_options: Option<FalliblePayload<bool>>,
    #[serde(default, deserialize_with = "present_payload")]
    pub audio_only: Option<FalliblePayload<bool>>,
    #[serde(default, deserialize_with = "present_payload")]
    pub convert_enabled: Option<FalliblePayload<bool>>,
    #[serde(default, deserialize_with = "present_payload")]
    pub keep_original_after_convert: Option<FalliblePayload<bool>>,
    #[serde(default, deserialize_with = "present_payload")]
    pub first_launch: Option<FalliblePayload<bool>>,
    #[serde(default, deserialize_with = "present_payload")]
    pub hook_browser: Option<FalliblePayload<bool>>,
    #[serde(default, deserialize_with = "present_payload")]
    pub animate_background: Option<FalliblePayload<bool>>,
    #[serde(default, deserialize_with = "present_payload")]
    pub flat_ui: Option<FalliblePayload<bool>>,
    #[serde(default, deserialize_with = "present_payload")]
    pub notifications: Option<FalliblePayload<bool>>,
    #[serde(default, deserialize_with = "present_payload")]
    pub show_taskbar_progress: Option<FalliblePayload<bool>>,
    #[serde(default, deserialize_with = "present_payload")]
    pub deno_reminder_dismissed: Option<FalliblePayload<bool>>,
    #[serde(default, deserialize_with = "present_payload")]
    pub gpu_acceleration: Option<FalliblePayload<bool>>,
    #[serde(default, deserialize_with = "present_payload")]
    pub best_quality: Option<FalliblePayload<bool>>,
    #[serde(default, deserialize_with = "present_payload")]
    pub hide_support_modal: Option<FalliblePayload<bool>>,
    #[serde(default, deserialize_with = "present_payload")]
    pub check_updates_on_startup: Option<FalliblePayload<bool>>,
    #[serde(default, deserialize_with = "present_payload")]
    pub write_subtitles: Option<FalliblePayload<bool>>,
    #[serde(default, deserialize_with = "present_payload")]
    pub embed_thumbnail: Option<FalliblePayload<bool>>,
    #[serde(default, deserialize_with = "present_payload")]
    pub embed_metadata: Option<FalliblePayload<bool>>,
    #[serde(default, deserialize_with = "present_payload")]
    pub sponsorblock_remove: Option<FalliblePayload<bool>>,
    #[serde(default, deserialize_with = "present_payload")]
    pub download_mode: Option<FalliblePayload<String>>,
    #[serde(default, deserialize_with = "present_payload")]
    pub dock_tab: Option<FalliblePayload<String>>,
    #[serde(default, deserialize_with = "present_payload")]
    pub theme: Option<FalliblePayload<String>>,
    #[serde(default, deserialize_with = "present_payload")]
    pub gpu_type: Option<FalliblePayload<String>>,
    #[serde(default, deserialize_with = "present_payload")]
    pub audio_format: Option<FalliblePayload<String>>,
    #[serde(default, deserialize_with = "present_payload")]
    pub convert_format: Option<FalliblePayload<String>>,
    #[serde(default, deserialize_with = "present_payload")]
    pub update_channel: Option<FalliblePayload<String>>,
    #[serde(default, deserialize_with = "present_payload")]
    pub subtitle_langs: Option<FalliblePayload<String>>,
    #[serde(default, deserialize_with = "present_payload")]
    pub browser_choice: Option<FalliblePayload<String>>,
    #[serde(default, deserialize_with = "present_payload")]
    pub ffmpeg_path: Option<FalliblePayload<String>>,
    #[serde(default, deserialize_with = "present_payload")]
    pub upstream_proxy: Option<FalliblePayload<String>>,
    #[serde(default, deserialize_with = "present_payload")]
    pub download_folder: Option<FalliblePayload<String>>,
}

/// The accepted fields of a settings patch. `None` keeps the stored value.
#[derive(Clone, Debug, Default)]
pub struct SettingsChanges {
    pub settings_version: Option<u32>,
    pub theme: Option<Theme>,
    pub show_console_output: Option<bool>,
    pub dock_tab: Option<DockTab>,
    pub dock_collapsed: Option<bool>,
    pub download_mode: Option<DownloadProfile>,
    pub download_presets: Option<Vec<DownloadPreset>>,
    pub ask_download_location: Option<bool>,
    pub advanced_options: Option<bool>,
    pub audio_only: Option<bool>,
    pub audio_format: Option<String>,
    pub convert_enabled: Option<bool>,
    pub convert_format: Option<String>,
    pub keep_original_after_convert: Option<bool>,
    pub first_launch: Option<bool>,
    pub hook_browser: Option<bool>,
    pub browser_choice: Option<String>,
    pub animate_background: Option<bool>,
    pub flat_ui: Option<bool>,
    pub notifications: Option<bool>,
    pub deno_reminder_dismissed: Option<bool>,
    pub gpu_acceleration: Option<bool>,
    pub gpu_type: Option<GpuType>,
    pub best_quality: Option<bool>,
    pub ffmpeg_path: Option<String>,
    pub upstream_proxy: Option<String>,
    pub download_folder: Option<String>,
    pub hide_support_modal: Option<bool>,
    pub check_updates_on_startup: Option<bool>,
    pub update_channel: Option<UpdateChannel>,
    pub write_subtitles: Option<bool>,
    pub subtitle_langs: Option<String>,
    pub embed_thumbnail: Option<bool>,
    pub embed_metadata: Option<bool>,
    pub sponsorblock_remove: Option<bool>,
    pub show_taskbar_progress: Option<bool>,
}

impl SettingsChanges {
    pub fn apply_to(self, settings: &mut Settings) {
        fn set<T>(stored: &mut T, change: Option<T>) {
            if let Some(value) = change {
                *stored = value;
            }
        }
        // Destructured in full so a new field cannot be accepted and then lost.
        let Self {
            settings_version,
            theme,
            show_console_output,
            dock_tab,
            dock_collapsed,
            download_mode,
            download_presets,
            ask_download_location,
            advanced_options,
            audio_only,
            audio_format,
            convert_enabled,
            convert_format,
            keep_original_after_convert,
            first_launch,
            hook_browser,
            browser_choice,
            animate_background,
            flat_ui,
            notifications,
            deno_reminder_dismissed,
            gpu_acceleration,
            gpu_type,
            best_quality,
            ffmpeg_path,
            upstream_proxy,
            download_folder,
            hide_support_modal,
            check_updates_on_startup,
            update_channel,
            write_subtitles,
            subtitle_langs,
            embed_thumbnail,
            embed_metadata,
            sponsorblock_remove,
            show_taskbar_progress,
        } = self;
        set(&mut settings.settings_version, settings_version);
        set(&mut settings.theme, theme);
        set(&mut settings.show_console_output, show_console_output);
        set(&mut settings.dock_tab, dock_tab);
        set(&mut settings.dock_collapsed, dock_collapsed);
        set(&mut settings.download_mode, download_mode);
        set(&mut settings.download_presets, download_presets);
        set(&mut settings.ask_download_location, ask_download_location);
        set(&mut settings.advanced_options, advanced_options);
        set(&mut settings.audio_only, audio_only);
        set(&mut settings.audio_format, audio_format);
        set(&mut settings.convert_enabled, convert_enabled);
        set(&mut settings.convert_format, convert_format);
        set(
            &mut settings.keep_original_after_convert,
            keep_original_after_convert,
        );
        set(&mut settings.first_launch, first_launch);
        set(&mut settings.hook_browser, hook_browser);
        set(&mut settings.browser_choice, browser_choice);
        set(&mut settings.animate_background, animate_background);
        set(&mut settings.flat_ui, flat_ui);
        set(&mut settings.notifications, notifications);
        set(
            &mut settings.deno_reminder_dismissed,
            deno_reminder_dismissed,
        );
        set(&mut settings.gpu_acceleration, gpu_acceleration);
        set(&mut settings.gpu_type, gpu_type);
        set(&mut settings.best_quality, best_quality);
        set(&mut settings.ffmpeg_path, ffmpeg_path);
        set(&mut settings.upstream_proxy, upstream_proxy);
        set(&mut settings.download_folder, download_folder);
        set(&mut settings.hide_support_modal, hide_support_modal);
        set(
            &mut settings.check_updates_on_startup,
            check_updates_on_startup,
        );
        set(&mut settings.update_channel, update_channel);
        set(&mut settings.write_subtitles, write_subtitles);
        set(&mut settings.subtitle_langs, subtitle_langs);
        set(&mut settings.embed_thumbnail, embed_thumbnail);
        set(&mut settings.embed_metadata, embed_metadata);
        set(&mut settings.sponsorblock_remove, sponsorblock_remove);
        set(&mut settings.show_taskbar_progress, show_taskbar_progress);
    }
}

/// The settings as of one revision. `client_id` names the client whose edits are
/// currently accepted; `privacy_epoch` rises when the cookie or proxy settings
/// differ from what that client was last shown.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS))]
pub struct SettingsSnapshot {
    pub settings: Settings,
    /// False when the controls show fallback defaults for an unreadable profile.
    pub available: bool,
    pub revision: u64,
    pub privacy_epoch: u64,
    pub client_id: u64,
}

/// Names the edit an action depends on and the privacy settings it was shown.
#[derive(Clone, Copy, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS))]
pub struct SettingsTicket {
    pub client_id: u64,
    pub seq: u64,
    pub privacy_epoch: u64,
}

/// One settings key that was refused, with the message to show.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
pub struct RejectedSetting {
    pub key: String,
    pub message: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS))]
pub enum SettingsSaveStatus {
    Saved,
    /// A newer ROSI owns the file, so it was left as it is.
    NewerVersion,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS))]
#[cfg_attr(test, ts(optional_fields = nullable))]
pub struct SaveSettingsOutcome {
    pub snapshot: SettingsSnapshot,
    pub seq: u64,
    pub rejected: Vec<RejectedSetting>,
    pub status: SettingsSaveStatus,
    /// The preset a `savePreset` change wrote.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub preset_id: Option<String>,
}

/// A group of settings that resets together.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS))]
pub enum SettingsSection {
    Download,
    Enhancements,
    Browser,
    Interface,
    Application,
}

/// One `update_settings` edit. Rust applies each as a single read-modify-write.
#[derive(Debug, Deserialize)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[cfg_attr(test, ts(optional_fields = nullable))]
pub enum SettingsChange {
    Patch {
        #[cfg_attr(test, ts(type = "Partial<Settings>"))]
        patch: FalliblePayload<JsonObject<SettingsPatchInput>>,
    },
    SetProfile {
        mode: DownloadProfile,
    },
    ResetSection {
        section: SettingsSection,
    },
    /// Saves the stored download options under `name`. The format ids and the
    /// playlist scope describe the URL on screen, so the caller supplies them.
    SavePreset {
        name: String,
        video_format: Option<String>,
        audio_format_id: Option<String>,
        playlist: Option<PlaylistSelection>,
    },
    DeletePreset {
        id: String,
    },
    CompleteSetup {
        #[cfg_attr(test, ts(type = "Partial<Settings>"))]
        patch: FalliblePayload<JsonObject<SettingsPatchInput>>,
        mode: Option<DownloadProfile>,
    },
    SkipSetup,
    /// E2E only: runs a barrier for a ticket. Kept out of the renderer's types.
    #[cfg(feature = "e2e")]
    #[cfg_attr(test, ts(skip))]
    E2eBarrier {
        ticket: SettingsTicket,
        lifecycle: bool,
    },
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct QueueProgress {
    pub completed_items: usize,
    pub queue_total: usize,
    pub queue_item_id: Option<String>,
}

/// Who started an update check. A manual check comes from the user's Check
/// button; a background check is the startup check or one the updater started
/// itself (a channel change, or a recheck after a download or install).
#[derive(Clone, Copy, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
#[cfg_attr(test, derive(ts_rs::TS))]
pub enum CheckOrigin {
    Manual,
    Background,
}

/// Pushed on `updater-status`. Every variant is produced by `updater.rs`.
/// `origin` tags the events of a feed check; `Error` carries it only when the
/// error came from a check, and is `null` for download and install errors.
#[derive(Clone, Debug, Serialize, PartialEq)]
#[serde(tag = "status", rename_all = "kebab-case")]
#[cfg_attr(test, derive(ts_rs::TS))]
pub enum UpdaterStatusEvent {
    #[serde(rename_all = "camelCase")]
    Checking {
        origin: CheckOrigin,
    },
    #[serde(rename_all = "camelCase")]
    Available {
        candidate_id: u64,
        version: String,
        release_notes: Option<String>,
        is_beta: bool,
        /// Flatpak builds read the feed; the update is taken from the release page.
        manual_install: bool,
        origin: CheckOrigin,
    },
    #[serde(rename_all = "camelCase")]
    NotAvailable {
        version: String,
        is_beta: bool,
        origin: CheckOrigin,
    },
    #[serde(rename_all = "camelCase")]
    Error {
        message: String,
        kind: UpdaterErrorKind,
        origin: Option<CheckOrigin>,
    },
    Cancelled,
    #[serde(rename_all = "camelCase")]
    Downloaded {
        candidate_id: u64,
        version: String,
    },
}

#[derive(Clone, Copy, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
#[cfg_attr(test, derive(ts_rs::TS))]
pub enum UpdaterErrorKind {
    Feed,
    Download,
    Install,
}

/// Pushed on `updater-progress` while a download runs.
#[derive(Clone, Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS))]
pub struct UpdaterProgressEvent {
    pub percent: f64,
    pub bytes_per_second: f64,
    pub transferred: u64,
    pub total: u64,
}

/// Native transfer state read after a replacement renderer has subscribed.
#[derive(Clone, Debug, Serialize, PartialEq)]
#[serde(
    tag = "phase",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
#[cfg_attr(test, derive(ts_rs::TS))]
pub enum UpdateTransfer {
    Downloading {
        generation: u64,
        candidate_id: u64,
        version: String,
        progress: Option<UpdaterProgressEvent>,
    },
    Downloaded {
        generation: u64,
        candidate_id: u64,
        version: String,
    },
}

#[derive(Clone, Copy, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
#[cfg_attr(test, derive(ts_rs::TS))]
pub enum CheckRefusalReason {
    DevMode,
    /// Another update action (a download, an install) holds the updater.
    Busy,
    Message,
}

/// Why `check_for_updates` did not start a check. `null` means it started.
#[derive(Clone, Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS))]
pub struct CheckRefusal {
    pub reason: CheckRefusalReason,
    pub message: String,
}

/// Result of `download_update`. Failures are reported here and as events.
#[derive(Clone, Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS))]
pub struct DownloadOutcome {
    pub success: bool,
    pub cancelled: bool,
    pub error: Option<String>,
}

impl DownloadOutcome {
    pub fn success() -> Self {
        Self {
            success: true,
            cancelled: false,
            error: None,
        }
    }

    pub fn cancelled() -> Self {
        Self {
            success: false,
            cancelled: true,
            error: None,
        }
    }

    pub fn error(message: impl Into<String>) -> Self {
        Self {
            success: false,
            cancelled: false,
            error: Some(message.into()),
        }
    }
}

/// Payload for `extract_queue_urls`: raw pasted or dropped text.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
pub struct QueueTextInput {
    pub text: String,
}

/// Result of `extract_queue_urls`. `rejected` lists at most a few refused
/// link tokens; `rejected_count` is the full number.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS))]
pub struct ExtractedQueueUrls {
    pub urls: Vec<String>,
    pub rejected: Vec<String>,
    pub rejected_count: usize,
}

/// Payload for `resolve_preset_options`: a saved preset id and no URL.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS))]
pub struct PresetOptionsInput {
    pub preset_id: String,
}

/// What the user submitted to `submit_download`.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[cfg_attr(test, ts(optional_fields = nullable))]
pub enum SubmissionSource {
    /// The URL field and the controls around it.
    Fields {
        text: String,
        /// The link the format pickers and playlist controls belong to.
        #[serde(skip_serializing_if = "Option::is_none")]
        main_url: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        preset_id: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        preset_applied: Option<bool>,
        #[serde(skip_serializing_if = "Option::is_none")]
        formats: Option<SubmissionFormats>,
        /// Present only while the playlist controls are visible.
        #[serde(skip_serializing_if = "Option::is_none")]
        playlist: Option<SubmissionPlaylist>,
    },
    /// A stored record, to download again. `id` is its `DownloadCompletion.id`.
    Activity {
        id: String,
        /// Download every entry of a link that was refused as a playlist.
        #[serde(skip_serializing_if = "Option::is_none")]
        entire_playlist: Option<bool>,
    },
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[cfg_attr(test, ts(optional_fields = nullable))]
pub struct SubmissionFormats {
    /// Whether the pickers list formats for the main link.
    pub listed: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub video: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub audio: Option<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
#[cfg_attr(test, derive(ts_rs::TS))]
pub enum PlaylistMode {
    Current,
    All,
    Range,
}

/// The playlist controls as typed. The range is checked by Rust.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[cfg_attr(test, ts(optional_fields = nullable))]
pub struct SubmissionPlaylist {
    pub mode: PlaylistMode,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub start: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub end: Option<f64>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
#[cfg_attr(test, derive(ts_rs::TS))]
pub enum SubmissionAction {
    Download,
    Queue,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS))]
pub enum SubmissionRefusal {
    Settings,
    Preset,
    Empty,
    Url,
    Links,
    Format,
    Playlist,
    QueueRunning,
    DownloadRunning,
    FolderDialog,
    NotFound,
    Failed,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
#[cfg_attr(test, derive(ts_rs::TS))]
pub enum CancelReason {
    /// `cancel_download` named the request before anything started.
    Request,
    /// The folder dialog was dismissed.
    Folder,
}

#[derive(Clone, Debug, Serialize)]
#[serde(
    tag = "status",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
#[cfg_attr(test, derive(ts_rs::TS))]
pub enum SubmissionReply {
    Started {
        session_id: u64,
        expect_merge: bool,
        expect_convert: bool,
    },
    Queued {
        added: usize,
        skipped: usize,
        /// Pasted links that were not usable.
        rejected: usize,
    },
    Cancelled {
        reason: CancelReason,
    },
    Refused {
        code: SubmissionRefusal,
        message: String,
    },
}

/// What a submit of the same source would run.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(test, derive(ts_rs::TS))]
pub struct SubmissionDescription {
    pub request: DownloadRequestOptions,
    /// Whether this request waits for a chosen video or audio format.
    pub needs_format: bool,
}

#[cfg(test)]
mod ts_bindings {
    //! `src/generated/ipc-types.ts` is generated from these types. Run
    //! `ROSI_UPDATE_IPC_TYPES=1 cargo test ts_bindings` after changing them.
    //! `ts(as)`/`ts(type)` field attributes narrow `String` fields that IPC
    //! validation already restricts to a closed set.
    use super::*;
    use ts_rs::{Config, TS};

    const GENERATED: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/../src/generated/ipc-types.ts");

    fn render() -> String {
        // Timestamps and byte counts stay below 2^53, so plain numbers are exact.
        let cfg = Config::new().with_large_int("number");
        let decls = [
            Theme::decl(&cfg),
            DockTab::decl(&cfg),
            DownloadProfile::decl(&cfg),
            GpuType::decl(&cfg),
            UpdateChannel::decl(&cfg),
            PlaylistSelection::decl(&cfg),
            DownloadPreset::decl(&cfg),
            Settings::decl(&cfg),
            SettingsSnapshot::decl(&cfg),
            SettingsTicket::decl(&cfg),
            RejectedSetting::decl(&cfg),
            SettingsSaveStatus::decl(&cfg),
            SaveSettingsOutcome::decl(&cfg),
            SettingsSection::decl(&cfg),
            SettingsChange::decl(&cfg),
            DownloadRequestOptions::decl(&cfg),
            Owner::decl(&cfg),
            Outcome::decl(&cfg),
            DownloadCompletion::decl(&cfg),
            DownloadActivitySnapshot::decl(&cfg),
            ActivityClass::decl(&cfg),
            ActivityErrorKind::decl(&cfg),
            ActivityRow::decl(&cfg),
            DistributionChannel::decl(&cfg),
            AppInfo::decl(&cfg),
            Phase::decl(&cfg),
            JobProgressEvent::decl(&cfg),
            ManualTerminal::decl(&cfg),
            ManualDownloadSnapshot::decl(&cfg),
            QueueStatus::decl(&cfg),
            QueueItem::decl(&cfg),
            QueueSnapshot::decl(&cfg),
            VideoInfo::decl(&cfg),
            VideoLookup::decl(&cfg),
            StreamKind::decl(&cfg),
            FormatEntry::decl(&cfg),
            FormatList::decl(&cfg),
            DownloadStats::decl(&cfg),
            crate::ipc::IpcError::decl(&cfg),
            PresetOptionsInput::decl(&cfg),
            QueueTextInput::decl(&cfg),
            ExtractedQueueUrls::decl(&cfg),
            SubmissionSource::decl(&cfg),
            SubmissionFormats::decl(&cfg),
            PlaylistMode::decl(&cfg),
            SubmissionPlaylist::decl(&cfg),
            SubmissionAction::decl(&cfg),
            SubmissionRefusal::decl(&cfg),
            CancelReason::decl(&cfg),
            SubmissionReply::decl(&cfg),
            SubmissionDescription::decl(&cfg),
            crate::queue::Started::decl(&cfg),
            crate::queue::RemovedCount::decl(&cfg),
            crate::platform::Opened::decl(&cfg),
            crate::settings::Exported::decl(&cfg),
            crate::settings::Imported::decl(&cfg),
            crate::deno::InstallResult::decl(&cfg),
            QueueReorderInput::decl(&cfg),
            UpdaterStatusEvent::decl(&cfg),
            CheckOrigin::decl(&cfg),
            UpdaterErrorKind::decl(&cfg),
            UpdaterProgressEvent::decl(&cfg),
            UpdateTransfer::decl(&cfg),
            CheckRefusalReason::decl(&cfg),
            CheckRefusal::decl(&cfg),
            DownloadOutcome::decl(&cfg),
        ];
        let mut out = String::from(
            "// Generated from src-tauri/src/types.rs by the ts_bindings test. Do not edit.\n",
        );
        for decl in decls {
            out.push_str("\nexport ");
            // ts-rs inserts a space before field comments on a new line.
            for line in decl.lines() {
                out.push_str(line.trim_end());
                out.push('\n');
            }
        }
        out
    }

    #[test]
    fn generated_ipc_types_are_current() {
        let rendered = render();
        if std::env::var("ROSI_UPDATE_IPC_TYPES").as_deref() == Ok("1") {
            std::fs::write(GENERATED, &rendered).expect("write generated IPC types");
            return;
        }
        let committed = std::fs::read_to_string(GENERATED).unwrap_or_default();
        assert!(
            committed == rendered,
            "src/generated/ipc-types.ts is stale; run ROSI_UPDATE_IPC_TYPES=1 cargo test ts_bindings"
        );
    }
}
