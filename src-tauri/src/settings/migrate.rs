//! Lenient reading and sanitizing of persisted or imported settings JSON.

use super::presets::sanitize_download_presets;
use super::{default_settings, WINDOWS_BROWSER_CHOICE};
use crate::constants::*;
use crate::types::{DockTab, DownloadProfile, GpuType, Settings, Theme, UpdateChannel};
use crate::validation::{validate_download_path, validate_ffmpeg_path_value};
use serde_json::{Map, Value};

fn read_bool(raw: &Map<String, Value>, key: &str, fallback: bool) -> bool {
    raw.get(key).and_then(Value::as_bool).unwrap_or(fallback)
}

fn read_choice(raw: &Map<String, Value>, key: &str, list: &[&str], fallback: &str) -> String {
    raw.get(key)
        .and_then(Value::as_str)
        .filter(|value| allowed(list, value))
        .unwrap_or(fallback)
        .to_string()
}

/// An unknown or mistyped value falls back for this key only.
fn read_enum<T>(
    raw: &Map<String, Value>,
    key: &str,
    parse: fn(&str) -> Option<T>,
    fallback: T,
) -> T {
    raw.get(key)
        .and_then(Value::as_str)
        .and_then(parse)
        .unwrap_or(fallback)
}

fn read_subtitle_langs(raw: &Map<String, Value>, fallback: &str) -> String {
    let Some(value) = raw.get("subtitleLangs").and_then(Value::as_str) else {
        return fallback.to_string();
    };
    let trimmed = value.trim();
    if trimmed.is_empty() || trimmed.len() > 256 || !is_subtitle_langs(trimmed) {
        return fallback.to_string();
    }
    trimmed.to_string()
}

pub(super) fn truncate_chars(value: &str, max: usize) -> &str {
    match value.char_indices().nth(max) {
        Some((index, _)) => &value[..index],
        None => value,
    }
}

/// On Windows every stored or imported value becomes Firefox, the only browser
/// the settings UI can show. Other platforms keep the allowed-list check.
fn read_browser_choice(raw: &Map<String, Value>, fallback: &str) -> String {
    if cfg!(windows) {
        return WINDOWS_BROWSER_CHOICE.to_string();
    }
    let value = raw
        .get("browserChoice")
        .and_then(Value::as_str)
        .unwrap_or(fallback);
    let normalized = truncate_chars(value, 64).trim().to_lowercase();
    if allowed(ALLOWED_BROWSERS, &normalized) {
        normalized
    } else {
        fallback.to_string()
    }
}

fn read_ffmpeg_path(raw: &Map<String, Value>, own_profile: bool) -> String {
    let value = raw.get("ffmpegPath").and_then(Value::as_str).unwrap_or("");
    let capped = truncate_chars(value, 1024).trim();
    if capped.is_empty() {
        return String::new();
    }
    if own_profile {
        // ROSI 5's own setting survives an FFmpeg that is missing right now
        // (an unmounted volume or a package upgrade in progress); downloads
        // fall back to the bundled FFmpeg until it returns.
        return crate::validation::validate_ffmpeg_path_shape(capped).unwrap_or_default();
    }
    // Imported values (ROSI 4 or a settings file) must point at a real binary.
    validate_ffmpeg_path_value(Some(capped))
        .ok()
        .flatten()
        .unwrap_or_default()
}

/// An invalid stored value (a hand-edited file, for example) falls back to
/// direct connections for this key only; other settings still load.
fn read_upstream_proxy(raw: &Map<String, Value>) -> String {
    let value = raw
        .get("upstreamProxy")
        .and_then(Value::as_str)
        .unwrap_or("");
    match crate::network_security::parse_upstream_proxy(value) {
        Ok(_) => value.to_string(),
        Err(_) => String::new(),
    }
}

fn read_download_folder(raw: &Map<String, Value>, own_profile: bool) -> String {
    let value = raw
        .get("downloadFolder")
        .and_then(Value::as_str)
        .unwrap_or("");
    let capped = truncate_chars(value, 4096);
    if capped.trim().is_empty() {
        return String::new();
    }
    if own_profile || crate::validation::requires_folder_grant() {
        // Keep a portable preference visible even when this sandbox needs
        // the user to grant access again. Submission checks the live grant.
        crate::validation::stored_download_path(capped).unwrap_or_default()
    } else {
        validate_download_path(capped).unwrap_or_default()
    }
}

fn read_settings_version(raw: &Map<String, Value>) -> u32 {
    raw.get("settingsVersion")
        .and_then(Value::as_f64)
        .filter(|version| {
            version.fract() == 0.0
                && *version >= 1.0
                && *version <= f64::from(CURRENT_SETTINGS_VERSION)
        })
        .map(|version| version as u32)
        .unwrap_or(CURRENT_SETTINGS_VERSION)
}

fn infer_download_mode(raw: &Map<String, Value>) -> DownloadProfile {
    if raw.get("audioOnly").and_then(Value::as_bool) == Some(true) {
        DownloadProfile::Audio
    } else if raw.get("advancedOptions").and_then(Value::as_bool) == Some(true) {
        DownloadProfile::Custom
    } else {
        DownloadProfile::Compatible
    }
}

/// Earlier builds hid profiles behind `downloadProfilesEnabled`; with it off,
/// downloads used the compatible format whatever `downloadMode` said.
fn read_download_mode(raw: &Map<String, Value>) -> DownloadProfile {
    if raw.get("downloadProfilesEnabled").and_then(Value::as_bool) == Some(false) {
        return DownloadProfile::Compatible;
    }
    read_enum(
        raw,
        "downloadMode",
        DownloadProfile::parse,
        infer_download_mode(raw),
    )
}

/// Coerce imported JSON (ROSI 4 or a settings export) into valid,
/// current-schema settings.
pub fn migrate_settings(raw: &Value) -> Settings {
    migrate_settings_from(raw, false)
}

/// Like `migrate_settings`, for ROSI 5's own settings file.
pub(super) fn migrate_profile_settings(raw: &Value) -> Settings {
    migrate_settings_from(raw, true)
}

fn migrate_settings_from(raw: &Value, own_profile: bool) -> Settings {
    let defaults = default_settings();
    let Some(raw) = raw.as_object() else {
        return defaults;
    };
    let download_mode = read_download_mode(raw);
    let download_folder = read_download_folder(raw, own_profile);
    let lost_destination = download_folder.is_empty()
        && raw
            .get("downloadFolder")
            .and_then(Value::as_str)
            .is_some_and(|path| !path.trim().is_empty());
    let (advanced_options, audio_only, best_quality) = (
        download_mode == DownloadProfile::Custom,
        download_mode == DownloadProfile::Audio,
        download_mode == DownloadProfile::BestVideo,
    );
    Settings {
        settings_version: read_settings_version(raw),
        theme: read_enum(raw, "theme", Theme::parse, defaults.theme),
        show_console_output: read_bool(raw, "showConsoleOutput", defaults.show_console_output),
        dock_tab: read_enum(raw, "dockTab", DockTab::parse, defaults.dock_tab),
        dock_collapsed: read_bool(raw, "dockCollapsed", defaults.dock_collapsed),
        download_mode,
        download_presets: sanitize_download_presets(raw.get("downloadPresets")),
        ask_download_location: lost_destination
            || read_bool(raw, "askDownloadLocation", defaults.ask_download_location),
        advanced_options,
        audio_only,
        audio_format: read_choice(
            raw,
            "audioFormat",
            ALLOWED_AUDIO_FORMATS,
            &defaults.audio_format,
        ),
        convert_enabled: read_bool(raw, "convertEnabled", defaults.convert_enabled),
        convert_format: read_choice(
            raw,
            "convertFormat",
            ALLOWED_CONVERT_FORMATS,
            &defaults.convert_format,
        ),
        keep_original_after_convert: read_bool(
            raw,
            "keepOriginalAfterConvert",
            defaults.keep_original_after_convert,
        ),
        first_launch: read_bool(raw, "firstLaunch", defaults.first_launch),
        hook_browser: read_bool(raw, "hookBrowser", defaults.hook_browser),
        browser_choice: read_browser_choice(raw, &defaults.browser_choice),
        animate_background: read_bool(raw, "animateBackground", defaults.animate_background),
        flat_ui: read_bool(raw, "flatUi", defaults.flat_ui),
        notifications: read_bool(raw, "notifications", defaults.notifications),
        deno_reminder_dismissed: read_bool(
            raw,
            "denoReminderDismissed",
            defaults.deno_reminder_dismissed,
        ),
        gpu_acceleration: read_bool(raw, "gpuAcceleration", defaults.gpu_acceleration),
        gpu_type: read_enum(raw, "gpuType", GpuType::parse, defaults.gpu_type),
        best_quality,
        ffmpeg_path: read_ffmpeg_path(raw, own_profile),
        upstream_proxy: read_upstream_proxy(raw),
        download_folder,
        hide_support_modal: read_bool(raw, "hideSupportModal", defaults.hide_support_modal),
        check_updates_on_startup: read_bool(
            raw,
            "checkUpdatesOnStartup",
            defaults.check_updates_on_startup,
        ),
        update_channel: read_enum(
            raw,
            "updateChannel",
            UpdateChannel::parse,
            defaults.update_channel,
        ),
        write_subtitles: read_bool(raw, "writeSubtitles", defaults.write_subtitles),
        subtitle_langs: read_subtitle_langs(raw, &defaults.subtitle_langs),
        embed_thumbnail: read_bool(raw, "embedThumbnail", defaults.embed_thumbnail),
        embed_metadata: read_bool(raw, "embedMetadata", defaults.embed_metadata),
        sponsorblock_remove: read_bool(raw, "sponsorblockRemove", defaults.sponsorblock_remove),
        show_taskbar_progress: read_bool(
            raw,
            "showTaskbarProgress",
            defaults.show_taskbar_progress,
        ),
    }
}

pub(super) fn normalized(mut settings: Settings) -> Settings {
    settings.settings_version = CURRENT_SETTINGS_VERSION;
    settings
}

#[cfg(test)]
mod enum_tests {
    //! Pins settings JSON for the enum-typed fields.
    //! Failure modes: e2e/v5-fixes/persistence/settings-enums.failure-modes.md
    use super::*;
    use serde_json::json;

    fn field(settings: &Settings, key: &str) -> Value {
        serde_json::to_value(settings).expect("settings serialize")[key].clone()
    }

    #[test]
    fn defaults_keep_their_json_names() {
        let defaults = default_settings();
        assert_eq!(field(&defaults, "theme"), json!("system"));
        assert_eq!(field(&defaults, "dockTab"), json!("queue"));
        assert_eq!(field(&defaults, "downloadMode"), json!("compatible"));
        assert_eq!(field(&defaults, "gpuType"), json!("auto"));
        assert_eq!(field(&defaults, "updateChannel"), json!("auto"));
    }

    #[test]
    fn every_allowed_value_round_trips() {
        let cases: [(&str, &[&str]); 5] = [
            ("theme", ALLOWED_THEMES),
            ("dockTab", ALLOWED_DOCK_TABS),
            ("downloadMode", ALLOWED_DOWNLOAD_PROFILES),
            ("gpuType", ALLOWED_GPU_TYPES),
            ("updateChannel", ALLOWED_UPDATE_CHANNELS),
        ];
        for (key, values) in cases {
            for value in values {
                let migrated = migrate_settings(&json!({ key: value }));
                assert_eq!(field(&migrated, key), json!(value), "{key}={value}");
            }
        }
        assert_eq!(ALLOWED_THEMES, ["system", "light", "dark", "purple"]);
        assert_eq!(ALLOWED_DOCK_TABS, ["queue", "activity", "console"]);
        assert_eq!(
            ALLOWED_DOWNLOAD_PROFILES,
            ["compatible", "best-video", "audio", "custom"]
        );
        assert_eq!(ALLOWED_GPU_TYPES, ["auto", "nvidia", "amd", "intel"]);
        assert_eq!(ALLOWED_UPDATE_CHANNELS, ["auto", "stable", "beta"]);
    }

    #[test]
    fn unknown_or_mistyped_values_fall_back_per_key() {
        let migrated = migrate_settings(&json!({
            "theme": "neon",
            "dockTab": 3,
            "downloadMode": "BestVideo",
            "gpuType": null,
            "updateChannel": "nightly",
            "notifications": false
        }));
        assert_eq!(field(&migrated, "theme"), json!("system"));
        assert_eq!(field(&migrated, "dockTab"), json!("queue"));
        assert_eq!(field(&migrated, "downloadMode"), json!("compatible"));
        assert_eq!(field(&migrated, "gpuType"), json!("auto"));
        assert_eq!(field(&migrated, "updateChannel"), json!("auto"));
        assert!(!migrated.notifications);
    }

    #[test]
    fn download_mode_inference_and_flags_are_unchanged() {
        let audio = migrate_settings(&json!({ "audioOnly": true }));
        assert_eq!(field(&audio, "downloadMode"), json!("audio"));
        assert!(audio.audio_only && !audio.advanced_options && !audio.best_quality);
        let custom = migrate_settings(&json!({ "advancedOptions": true }));
        assert_eq!(field(&custom, "downloadMode"), json!("custom"));
        assert!(custom.advanced_options);
        let gated = migrate_settings(&json!({
            "downloadProfilesEnabled": false,
            "downloadMode": "best-video"
        }));
        assert_eq!(field(&gated, "downloadMode"), json!("compatible"));
        let best = migrate_settings(&json!({ "downloadMode": "best-video" }));
        assert!(best.best_quality && !best.audio_only);
    }
}
