//! Settings model, lenient migration from any persisted/imported JSON, and the
//! settings commands (load, save, reset, import, export).

use crate::constants::*;
use crate::ipc::{self, FalliblePayload, IpcResult, JsonObject, INTERNAL_ERROR, NEWER_VERSION};
use crate::types::{
    DockTab, DownloadPreset, DownloadProfile, DownloadRequestOptions, GpuType, PlaylistSelection,
    Settings, SettingsPatchInput, Theme, UpdateChannel,
};
use crate::validation::{set_preset_bool, validate_download_path, validate_ffmpeg_path_value};
use serde_json::{Map, Value};
use std::sync::{Mutex, RwLock};
use tauri_plugin_dialog::DialogExt;

static SETTINGS_LOCK: Mutex<()> = Mutex::new(());
/// Save fence. Each `save_settings` holds it for read from validation through
/// its write. `reset_settings` holds it for write until the restart, so a reset
/// never interleaves with a save that already passed validation, and a save
/// that starts during a reset waits instead of writing over the defaults.
static SAVE_FENCE: RwLock<()> = RwLock::new(());
const MAX_SETTINGS_FILE_BYTES: u64 = 2 * 1024 * 1024;
/// The Windows settings UI offers Firefox alone, so Windows never uses another browser.
const WINDOWS_BROWSER_CHOICE: &str = "firefox";

fn default_browser_choice() -> &'static str {
    if cfg!(windows) {
        WINDOWS_BROWSER_CHOICE
    } else {
        "chrome"
    }
}

pub fn default_settings() -> Settings {
    Settings {
        settings_version: CURRENT_SETTINGS_VERSION,
        theme: Theme::System,
        show_console_output: false,
        dock_tab: DockTab::Queue,
        dock_collapsed: false,
        download_mode: DownloadProfile::Compatible,
        download_presets: Vec::new(),
        ask_download_location: false,
        advanced_options: false,
        audio_only: false,
        audio_format: "mp3".into(),
        convert_enabled: false,
        convert_format: "mp4".into(),
        keep_original_after_convert: true,
        first_launch: true,
        hook_browser: false,
        browser_choice: default_browser_choice().into(),
        animate_background: true,
        flat_ui: false,
        notifications: true,
        deno_reminder_dismissed: false,
        gpu_acceleration: false,
        gpu_type: GpuType::Auto,
        best_quality: false,
        ffmpeg_path: String::new(),
        upstream_proxy: String::new(),
        download_folder: String::new(),
        hide_support_modal: false,
        check_updates_on_startup: true,
        update_channel: UpdateChannel::Auto,
        write_subtitles: false,
        subtitle_langs: "en".into(),
        embed_thumbnail: false,
        embed_metadata: false,
        sponsorblock_remove: false,
        show_taskbar_progress: true,
    }
}

fn settings_path() -> std::path::PathBuf {
    crate::app_state::data_dir().join("settings.json")
}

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

fn truncate_chars(value: &str, max: usize) -> &str {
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

fn read_download_folder(raw: &Map<String, Value>) -> String {
    let value = raw
        .get("downloadFolder")
        .and_then(Value::as_str)
        .unwrap_or("");
    let capped = truncate_chars(value, 4096);
    if capped.trim().is_empty() {
        return String::new();
    }
    validate_download_path(capped).unwrap_or_default()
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

fn sanitize_preset_name(
    raw: Option<&Value>,
    index: usize,
    used: &mut std::collections::HashSet<String>,
) -> String {
    let fallback = format!("Preset {}", index + 1);
    let base = raw
        .and_then(Value::as_str)
        .map(|name| name.split_whitespace().collect::<Vec<_>>().join(" "))
        .map(|name| truncate_chars(&name, MAX_PRESET_NAME_LENGTH).to_string())
        .filter(|name| !name.is_empty())
        .unwrap_or(fallback);
    let mut candidate = base.clone();
    let mut suffix = 2;
    while used.contains(&candidate.to_lowercase()) {
        let marker = format!(" ({suffix})");
        let keep = MAX_PRESET_NAME_LENGTH
            .saturating_sub(marker.chars().count())
            .max(1);
        candidate = format!("{}{marker}", truncate_chars(&base, keep));
        suffix += 1;
    }
    used.insert(candidate.to_lowercase());
    candidate
}

fn sanitize_preset_id(
    raw: Option<&Value>,
    name: &str,
    index: usize,
    used: &mut std::collections::HashSet<String>,
) -> String {
    let provided = raw.and_then(Value::as_str).map(str::trim).unwrap_or("");
    let mut slug = String::new();
    for ch in name.to_lowercase().chars() {
        if ch.is_ascii_alphanumeric() || ch == '_' || ch == '-' {
            slug.push(ch);
        } else if !slug.ends_with('-') {
            slug.push('-');
        }
    }
    let slug = slug.trim_matches('-').to_string();
    let fallback = if slug.is_empty() {
        format!("preset-{}", index + 1)
    } else {
        format!("preset-{}-{slug}", index + 1)
    };
    let base = if !provided.is_empty()
        && provided.len() <= MAX_PRESET_ID_LENGTH
        && is_safe_identifier(provided)
    {
        provided.to_string()
    } else {
        truncate_chars(&fallback, MAX_PRESET_ID_LENGTH).to_string()
    };
    let mut candidate = base.clone();
    let mut suffix = 2;
    while used.contains(&candidate) {
        let marker = format!("-{suffix}");
        let keep = MAX_PRESET_ID_LENGTH.saturating_sub(marker.len()).max(1);
        candidate = format!("{}{marker}", truncate_chars(&base, keep));
        suffix += 1;
    }
    used.insert(candidate.clone());
    candidate
}

fn sanitize_preset_playlist(value: Option<&Value>) -> Option<PlaylistSelection> {
    let object = value?.as_object()?;
    match object.get("mode").and_then(Value::as_str)? {
        mode @ ("current" | "all") => Some(PlaylistSelection {
            mode: mode.to_string(),
            start: None,
            end: None,
        }),
        "range" => {
            let integer = |key: &str| {
                object
                    .get(key)
                    .and_then(Value::as_f64)
                    .filter(|value| value.fract() == 0.0)
            };
            let (start, end) = (integer("start")?, integer("end")?);
            (start >= 1.0 && end >= start && end <= f64::from(MAX_PLAYLIST_ITEM_INDEX)).then(|| {
                PlaylistSelection {
                    mode: "range".into(),
                    start: Some(start as u32),
                    end: Some(end as u32),
                }
            })
        }
        _ => None,
    }
}

pub fn sanitize_download_presets(value: Option<&Value>) -> Vec<DownloadPreset> {
    let Some(list) = value.and_then(Value::as_array) else {
        return Vec::new();
    };
    let mut presets = Vec::new();
    let mut used_ids = std::collections::HashSet::new();
    let mut used_names = std::collections::HashSet::new();
    for (index, raw) in list.iter().take(MAX_DOWNLOAD_PRESETS).enumerate() {
        let Some(object) = raw.as_object() else {
            continue;
        };
        let name = sanitize_preset_name(object.get("name"), index, &mut used_names);
        let id = sanitize_preset_id(object.get("id"), &name, index, &mut used_ids);
        let profile = object
            .get("profile")
            .and_then(Value::as_str)
            .filter(|value| allowed(ALLOWED_DOWNLOAD_PROFILES, value))
            .unwrap_or("best-video")
            .to_string();
        let mut preset = DownloadPreset {
            id,
            name,
            profile,
            ..DownloadPreset::default()
        };
        for key in crate::validation::preset_boolean_fields() {
            if let Some(flag) = object.get(*key).and_then(Value::as_bool) {
                set_preset_bool(&mut preset, key, flag);
            }
        }
        let string = |key: &str| object.get(key).and_then(Value::as_str);
        preset.audio_format = string("audioFormat")
            .filter(|value| allowed(ALLOWED_AUDIO_FORMATS, value))
            .map(str::to_string);
        preset.video_format = string("videoFormat")
            .map(str::trim)
            .filter(|value| is_format_id(value))
            .map(str::to_string);
        preset.audio_format_id = string("audioFormatId")
            .map(str::trim)
            .filter(|value| is_format_id(value))
            .map(str::to_string);
        preset.convert_format = string("convertFormat")
            .filter(|value| allowed(ALLOWED_CONVERT_FORMATS, value))
            .map(str::to_string);
        preset.gpu_type = string("gpuType")
            .filter(|value| allowed(ALLOWED_GPU_TYPES, value))
            .map(str::to_string);
        preset.subtitle_langs = string("subtitleLangs")
            .map(str::trim)
            .filter(|value| !value.is_empty() && value.len() <= 256 && is_subtitle_langs(value))
            .map(str::to_string);
        preset.playlist = sanitize_preset_playlist(object.get("playlist"));
        presets.push(preset);
    }
    presets
}

/// Map a saved preset onto request overrides. Unset preset fields stay unset
/// so request/on-screen values keep precedence.
pub fn preset_to_request_options(preset: &DownloadPreset) -> Map<String, Value> {
    let options = DownloadRequestOptions {
        profile: Some(preset.profile.clone()),
        preset_id: Some(preset.id.clone()),
        preset_name: Some(preset.name.clone()),
        best_quality: Some(
            preset
                .best_quality
                .unwrap_or(preset.profile == "best-video"),
        ),
        advanced_options: Some(preset.profile == "custom"),
        audio_only: Some(preset.audio_only.unwrap_or(preset.profile == "audio")),
        audio_output_format: preset.audio_format.clone(),
        video_format: preset.video_format.clone(),
        audio_format: preset.audio_format_id.clone(),
        convert_enabled: preset.convert_enabled,
        convert_format: preset.convert_format.clone(),
        keep_original: preset.keep_original_after_convert,
        gpu_acceleration: preset.gpu_acceleration,
        gpu_type: preset.gpu_type.clone(),
        write_subtitles: preset.write_subtitles,
        subtitle_langs: preset.subtitle_langs.clone(),
        embed_thumbnail: preset.embed_thumbnail,
        embed_metadata: preset.embed_metadata,
        sponsorblock_remove: preset.sponsorblock_remove,
        playlist: preset.playlist.clone(),
        ..DownloadRequestOptions::default()
    };
    let mut map = match serde_json::to_value(options) {
        Ok(Value::Object(map)) => map,
        _ => Map::new(),
    };
    // url/outputPath are request-only and always come from the caller.
    map.remove("url");
    map.remove("outputPath");
    map
}

/// Coerce imported JSON (ROSI 4 or a settings export) into valid,
/// current-schema settings.
pub fn migrate_settings(raw: &Value) -> Settings {
    migrate_settings_from(raw, false)
}

/// Like `migrate_settings`, for ROSI 5's own settings file.
fn migrate_profile_settings(raw: &Value) -> Settings {
    migrate_settings_from(raw, true)
}

fn migrate_settings_from(raw: &Value, own_profile: bool) -> Settings {
    let defaults = default_settings();
    let Some(raw) = raw.as_object() else {
        return defaults;
    };
    let download_mode = read_download_mode(raw);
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
        ask_download_location: read_bool(
            raw,
            "askDownloadLocation",
            defaults.ask_download_location,
        ),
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
        download_folder: read_download_folder(raw),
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

fn normalized(mut settings: Settings) -> Settings {
    settings.settings_version = CURRENT_SETTINGS_VERSION;
    settings
}

/// What the settings file held. Missing and damaged bytes are distinct from a
/// real read error, which is unavailable.
enum SettingsFile {
    Missing,
    Damaged,
    Value(Value),
}

fn read_settings_file() -> Result<SettingsFile, String> {
    let path = settings_path();
    let bytes = match crate::fs_util::read_bounded_bytes(&path, MAX_SETTINGS_FILE_BYTES) {
        Ok(Some(bytes)) => bytes,
        Ok(None) => return Ok(SettingsFile::Missing),
        Err(error) => {
            return Err(format!(
                "ROSI could not read your settings file at {}: {error}. Fix the file's permissions or move it, then restart ROSI.",
                path.display()
            ))
        }
    };
    // Invalid UTF-8 is damaged bytes: a save keeps a recovery copy before
    // replacing it, as it does for unparsable JSON.
    let Ok(raw) = String::from_utf8(bytes) else {
        return Ok(SettingsFile::Damaged);
    };
    match serde_json::from_str::<Value>(&raw) {
        Ok(value @ Value::Object(_)) => Ok(SettingsFile::Value(value)),
        Ok(_) | Err(_) => Ok(SettingsFile::Damaged),
    }
}

fn load_unlocked() -> Settings {
    match read_settings_file() {
        Ok(SettingsFile::Value(value)) => normalized(migrate_profile_settings(&value)),
        Ok(SettingsFile::Missing | SettingsFile::Damaged) => default_settings(),
        // The settings UI keeps its documented defaults and reports the
        // problem separately; network paths use `load_for_network`.
        Err(_) => default_settings(),
    }
}

pub fn load() -> Settings {
    let _guard = SETTINGS_LOCK.lock().unwrap_or_else(|p| p.into_inner());
    load_unlocked()
}

/// Settings for a network operation. A missing file keeps the documented
/// defaults. An unreadable or damaged file fails closed: the saved proxy and
/// browser choices are unknown, so continuing with defaults could connect
/// directly instead of through the user's proxy.
pub fn load_for_network() -> Result<Settings, String> {
    let _guard = SETTINGS_LOCK.lock().unwrap_or_else(|p| p.into_inner());
    snapshot_from(read_settings_file(), true)
}

fn write_unlocked(settings: &Settings) -> Result<(), String> {
    protect_existing_settings()?;
    crate::fs_util::write_json(&settings_path(), settings)
}

fn check_schema(value: &Value) -> Result<(), String> {
    if value
        .get("settingsVersion")
        .and_then(Value::as_f64)
        .is_some_and(|version| version > f64::from(CURRENT_SETTINGS_VERSION))
    {
        return Err("These settings belong to a newer ROSI version. Reopen that version to change settings; this version will preserve the original file.".into());
    }
    Ok(())
}

/// Preserve damaged bytes before a defaults-based save, and never downgrade
/// a newer schema or replace settings that cannot be read safely.
fn protect_existing_settings() -> Result<(), String> {
    crate::fs_util::guard_before_replace(
        &settings_path(),
        MAX_SETTINGS_FILE_BYTES,
        Value::is_object,
        check_schema,
    )
}

/// Settings from an already-read file. A media flush fails closed on damaged
/// or unreadable bytes, so the request cannot read back a defaults file this
/// save just wrote. An ordinary save keeps the documented recovery path:
/// damaged files take the defaults and the write guard keeps their bytes.
fn snapshot_from(file: Result<SettingsFile, String>, for_media: bool) -> Result<Settings, String> {
    match file {
        Ok(SettingsFile::Value(value)) => Ok(normalized(migrate_profile_settings(&value))),
        Ok(SettingsFile::Missing) => Ok(default_settings()),
        Ok(SettingsFile::Damaged) if !for_media => Ok(default_settings()),
        Ok(SettingsFile::Damaged) => Err(format!(
            "ROSI could not read your settings file at {}. The file is damaged, so media requests are paused. Fix or move the file, then restart ROSI.",
            settings_path().display()
        )),
        Err(error) if !for_media => Err(error),
        Err(error) => Err(format!(
            "{error} Media requests are paused until the file is readable."
        )),
    }
}

/// The settings an ordinary save validates and merges against. A transient
/// read failure must propagate: the validator treats a value equal to the
/// snapshot as unchanged, so validating against defaults and then merging over
/// the file would drop an edit back to a default.
fn settings_snapshot() -> Result<Settings, String> {
    snapshot_from(read_settings_file(), false)
}

/// Merge a patch into an already-read snapshot and write the result. The
/// caller holds `SETTINGS_LOCK`.
fn save_patch_locked(existing: &Settings, patch: &Map<String, Value>) -> Result<Settings, String> {
    let mut merged = match serde_json::to_value(existing) {
        Ok(Value::Object(map)) => map,
        _ => Map::new(),
    };
    for (key, value) in patch {
        merged.insert(key.clone(), value.clone());
    }
    let complete = normalized(migrate_profile_settings(&Value::Object(merged)));
    if complete.ffmpeg_path != existing.ffmpeg_path
        || complete.gpu_acceleration != existing.gpu_acceleration
    {
        crate::gpu::clear_cache();
    }
    write_unlocked(&complete)?;
    Ok(complete)
}

/// Merge a validated patch into the persisted settings.
pub fn save_patch(patch: &Map<String, Value>) -> Result<Settings, String> {
    let _guard = SETTINGS_LOCK.lock().unwrap_or_else(|p| p.into_inner());
    let existing = settings_snapshot()?;
    save_patch_locked(&existing, patch)
}

pub fn save_all(settings: &Settings) -> Result<(), String> {
    let _guard = SETTINGS_LOCK.lock().unwrap_or_else(|p| p.into_inner());
    write_unlocked(settings)
}

/// Validate a ROSI 4 settings object and save it as the ROSI 5 settings.
pub fn import_legacy(raw: &Value) -> Result<(), String> {
    check_schema(raw)?;
    save_all(&normalized(migrate_settings(raw)))
}

fn show_save_error(message: &str) {
    crate::notices::show(
        "Settings Save Error",
        &format!("Failed to save settings: {message}"),
        crate::notices::NoticeKind::Error,
        false,
    );
}

#[tauri::command]
pub async fn get_settings() -> Settings {
    tauri::async_runtime::spawn_blocking(get_settings_blocking)
        .await
        .unwrap_or_else(|error| {
            crate::logging::error(&format!("Settings read worker failed: {error}"));
            default_settings()
        })
}

fn get_settings_blocking() -> Settings {
    static REPORTED: std::sync::OnceLock<()> = std::sync::OnceLock::new();
    let path = settings_path();
    let problem = match crate::fs_util::read_bounded(&path, MAX_SETTINGS_FILE_BYTES) {
        Ok(Some(raw)) => match serde_json::from_str::<Value>(&raw) {
            Ok(value @ Value::Object(_)) => check_schema(&value).err(),
            _ => Some("Your settings file is damaged. ROSI is showing defaults and will preserve a recovery copy before saving changes.".to_string()),
        },
        Ok(None) => None,
        Err(error) => Some(format!(
            "ROSI could not read your settings file at {}: {error}. ROSI is showing defaults and will not overwrite it. Check that the file is readable and no larger than 2 MB, fix or move it, then restart ROSI.",
            path.display()
        )),
    }
    .or_else(crate::legacy::recovery_message);
    if let Some(message) = problem {
        REPORTED.get_or_init(|| {
            crate::logging::warn(&message);
            crate::notices::show(
                "ROSI Profile Recovery",
                &message,
                crate::notices::NoticeKind::Warning,
                false,
            );
        });
    }
    load()
}

#[tauri::command(async)]
pub fn get_default_settings() -> IpcResult<Settings> {
    ipc::ok(default_settings())
}

fn settings_file_is_newer() -> bool {
    crate::fs_util::read_bounded(&settings_path(), MAX_SETTINGS_FILE_BYTES)
        .ok()
        .flatten()
        .and_then(|raw| serde_json::from_str::<Value>(&raw).ok())
        .is_some_and(|value| check_schema(&value).is_err())
}

#[tauri::command]
pub async fn save_settings(
    settings: FalliblePayload<JsonObject<SettingsPatchInput>>,
    for_media: Option<bool>,
) -> IpcResult<Settings> {
    crate::queue::run_blocking(move || save_settings_blocking(settings, for_media == Some(true)))
        .await
}

/// What one save attempt produced, so failure notifications run after
/// `SETTINGS_LOCK` is released.
enum SaveOutcome {
    Saved(Settings, Vec<crate::validation::RejectedSetting>),
    Refused(crate::ipc::IpcError),
    Failed(String),
}

fn save_settings_blocking(
    settings: FalliblePayload<JsonObject<SettingsPatchInput>>,
    for_media: bool,
) -> IpcResult<Settings> {
    let _fence = SAVE_FENCE
        .read()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    // One fallible snapshot under the settings lock serves both the
    // unchanged-value check and the merge. A patch can include the whole
    // snapshot: values equal to the stored ones are not changes, so they are
    // not validated again (the validator skips them), and a stored FFmpeg path
    // that is missing right now is not reported on every save. Defaulting the
    // snapshot on a read error would count an edit back to a default as
    // unchanged and then merge into the real file, keeping the old value while
    // reporting success. A media flush refuses damaged bytes instead of
    // replacing them with defaults before the request reads them.
    let outcome = {
        let _guard = SETTINGS_LOCK
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        match snapshot_from(read_settings_file(), for_media) {
            Err(error) => SaveOutcome::Failed(error),
            Ok(existing) => {
                let stored = match serde_json::to_value(&existing) {
                    Ok(Value::Object(stored)) => stored,
                    _ => Map::new(),
                };
                match crate::validation::validate_settings_patch(settings, &stored) {
                    Err(error) => SaveOutcome::Refused(error),
                    Ok(patch) => {
                        for rejected in &patch.rejected {
                            crate::logging::warn(&format!(
                                "Refused setting {}: {}",
                                rejected.key, rejected.message
                            ));
                        }
                        match save_patch_locked(&existing, &patch.values) {
                            Ok(saved) => SaveOutcome::Saved(saved, patch.rejected),
                            Err(error) => SaveOutcome::Failed(error),
                        }
                    }
                }
            }
        }
    };
    match outcome {
        SaveOutcome::Saved(saved, rejected) if rejected.is_empty() => ipc::ok(saved),
        SaveOutcome::Saved(_, rejected) => {
            // The valid fields were saved. Report the refused ones as a
            // validation error; `details` lists their keys (JSON array) so the
            // renderer can restore just those controls.
            let message = rejected
                .iter()
                .map(|rejected| rejected.message.as_str())
                .collect::<Vec<_>>()
                .join("\n");
            let keys: Vec<&str> = rejected
                .iter()
                .map(|rejected| rejected.key.as_str())
                .collect();
            ipc::from_error(crate::ipc::IpcError {
                code: crate::ipc::VALIDATION_ERROR,
                message,
                details: serde_json::to_string(&keys).ok(),
            })
        }
        SaveOutcome::Refused(error) => ipc::from_error(error),
        SaveOutcome::Failed(error) if settings_file_is_newer() => {
            // The newer file is kept as-is. Tell the user once per launch
            // instead of on every change, and report a distinct code so the
            // close flow can treat the preserved file as durable.
            crate::logging::warn(&format!("Settings were not saved: {error}"));
            crate::fs_util::notify_newer_once("Settings");
            ipc::err(NEWER_VERSION, error)
        }
        SaveOutcome::Failed(error) => {
            crate::logging::error(&format!("Failed to save settings: {error}"));
            show_save_error(&error);
            ipc::err(INTERNAL_ERROR, error)
        }
    }
}

#[tauri::command]
pub async fn reset_settings(app: tauri::AppHandle) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        // Held through the restart (the write guard is released only when
        // `restart_with` fails), so no save can land after the defaults.
        let _fence = SAVE_FENCE
            .write()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let defaults = default_settings();
        crate::window::restart_with(&app, || save_all(&defaults))
    })
    .await
    .unwrap_or_else(|error| Err(format!("Reset settings worker failed: {error}")))
}

#[derive(serde::Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
pub struct Exported {
    exported: bool,
}

#[derive(serde::Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
pub struct Imported {
    imported: bool,
}

/// Name of the E2E-only answer file in the data directory. Only E2E builds read it.
#[cfg(feature = "e2e")]
const E2E_DIALOG_ANSWER_FILE: &str = "e2e-settings-dialog.json";

/// E2E-only answer to a native settings dialog, which WebDriver cannot drive.
/// The spec writes `{"cancel": true}` or `{"path": "<absolute path>"}` before the
/// click. The file is removed before it is parsed, so one answer serves one
/// dialog. Returns `None` when no answer is queued, so the real dialog opens.
#[cfg(feature = "e2e")]
fn take_e2e_dialog_answer() -> Result<Option<Option<std::path::PathBuf>>, String> {
    let file = crate::app_state::data_dir().join(E2E_DIALOG_ANSWER_FILE);
    let raw = match std::fs::read_to_string(&file) {
        Ok(raw) => raw,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(format!("Could not read the E2E dialog answer: {error}")),
    };
    std::fs::remove_file(&file)
        .map_err(|error| format!("Could not consume the E2E dialog answer: {error}"))?;
    let answer: Value = serde_json::from_str(&raw)
        .map_err(|error| format!("Invalid E2E dialog answer: {error}"))?;
    match (answer.get("cancel"), answer.get("path")) {
        (Some(Value::Bool(true)), None) => Ok(Some(None)),
        (None, Some(Value::String(path))) if !path.is_empty() => {
            Ok(Some(Some(std::path::PathBuf::from(path))))
        }
        _ => Err(
            "Invalid E2E dialog answer: expected {\"cancel\": true} or {\"path\": \"...\"}.".into(),
        ),
    }
}

/// The file an export writes, or `None` when the user cancels.
fn export_target(app: &tauri::AppHandle) -> Result<Option<std::path::PathBuf>, String> {
    #[cfg(feature = "e2e")]
    if let Some(answer) = take_e2e_dialog_answer()? {
        return Ok(answer);
    }
    let mut dialog = app
        .dialog()
        .file()
        .set_title("Export Settings")
        .set_file_name("rosi-settings.json")
        .add_filter("JSON", &["json"]);
    if let Some(window) = crate::app_state::main_window() {
        dialog = dialog.set_parent(&window);
    }
    let Some(path) = dialog.blocking_save_file() else {
        return Ok(None);
    };
    path.into_path()
        .map(Some)
        .map_err(|error| error.to_string())
}

/// The file an import reads, or `None` when the user cancels.
fn import_source(app: &tauri::AppHandle) -> Result<Option<std::path::PathBuf>, String> {
    #[cfg(feature = "e2e")]
    if let Some(answer) = take_e2e_dialog_answer()? {
        return Ok(answer);
    }
    let mut dialog = app
        .dialog()
        .file()
        .set_title("Import Settings")
        .add_filter("JSON", &["json"]);
    if let Some(window) = crate::app_state::main_window() {
        dialog = dialog.set_parent(&window);
    }
    let Some(file) = dialog.blocking_pick_file() else {
        return Ok(None);
    };
    file.into_path()
        .map(Some)
        .map_err(|error| error.to_string())
}

/// A cancelled dialog is `exported: false`, not an error. Real failures stay errors.
#[tauri::command]
pub async fn export_settings(app: tauri::AppHandle) -> IpcResult<Exported> {
    let outcome = tauri::async_runtime::spawn_blocking(move || -> Result<bool, String> {
        let Some(path) = export_target(&app)? else {
            return Ok(false);
        };
        crate::fs_util::write_json(&path, &load())?;
        Ok(true)
    })
    .await;
    match outcome {
        Ok(Ok(exported)) => ipc::ok(Exported { exported }),
        Ok(Err(message)) => {
            crate::logging::error(&format!("Failed to export settings: {message}"));
            ipc::err(INTERNAL_ERROR, "Failed to export settings.")
        }
        Err(error) => {
            crate::logging::error(&format!("Export settings worker failed: {error}"));
            ipc::err(INTERNAL_ERROR, "Failed to export settings.")
        }
    }
}

/// A cancelled dialog is `imported: false` and changes nothing. Real failures stay errors.
#[tauri::command]
pub async fn import_settings(app: tauri::AppHandle) -> IpcResult<Imported> {
    let outcome =
        tauri::async_runtime::spawn_blocking(move || -> Result<Option<Settings>, String> {
            let Some(path) = import_source(&app)? else {
                return Ok(None);
            };
            let raw = crate::fs_util::read_bounded(&path, MAX_SETTINGS_IMPORT_BYTES)?
                .ok_or_else(|| "Import file disappeared.".to_string())?;
            let parsed: Value = serde_json::from_str(&raw).map_err(|error| error.to_string())?;
            if !parsed.is_object() {
                return Err("Imported settings file has invalid structure.".to_string());
            }
            check_schema(&parsed)?;
            let migrated = normalized(migrate_settings(&parsed));
            save_all(&migrated)?;
            crate::gpu::clear_cache();
            Ok(Some(migrated))
        })
        .await;
    match outcome {
        Ok(Ok(Some(settings))) => {
            crate::app_state::emit("settings-imported", settings);
            ipc::ok(Imported { imported: true })
        }
        Ok(Ok(None)) => ipc::ok(Imported { imported: false }),
        Ok(Err(message)) => {
            crate::logging::warn(&format!("Failed to import settings: {message}"));
            ipc::err(INTERNAL_ERROR, "Failed to import settings.")
        }
        Err(error) => {
            crate::logging::error(&format!("Import settings worker failed: {error}"));
            ipc::err(INTERNAL_ERROR, "Failed to import settings.")
        }
    }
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
