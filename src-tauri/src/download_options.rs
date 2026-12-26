//! Shared precedence, validation, and snapshot logic for manual and queued
//! downloads.

use crate::ipc::{
    self, FalliblePayload, Field, IpcError, IpcResult, JsonObject, RawDownloadRequest, RawPlaylist,
    VALIDATION_ERROR,
};
use crate::settings::preset_to_request_options;
use crate::types::{
    DownloadPreset, DownloadProfile, DownloadRequestOptions, GpuType, PlaylistSelection,
    PresetOptionsInput, Settings,
};
use crate::validation::{validate_download_path, validate_download_request};
use serde_json::Value;

#[derive(Clone, Debug)]
pub struct ResolvedDownloadOptions {
    pub request: DownloadRequestOptions,
    pub effective_settings: Settings,
}

/// The browser a cookie choice uses on this platform. Windows offers Firefox
/// alone, so any other per-request value becomes Firefox, as stored and
/// imported values do in `settings::read_browser_choice`. Keep the two rules in
/// step. Other platforms keep the value; `build_browser_cookie_args` checks it.
pub fn browser_choice_for_platform(browser: &str) -> String {
    if cfg!(windows) {
        "firefox".to_string()
    } else {
        browser.to_string()
    }
}

fn apply_request_to_settings(settings: &Settings, options: &DownloadRequestOptions) -> Settings {
    let mut effective = settings.clone();
    // IPC validation admits only known names, so an unknown value cannot reach here.
    if let Some(profile) = options.profile.as_deref().and_then(DownloadProfile::parse) {
        effective.download_mode = profile;
    }
    effective.advanced_options = effective.download_mode == DownloadProfile::Custom;
    effective.audio_only = effective.download_mode == DownloadProfile::Audio;
    effective.best_quality = effective.download_mode == DownloadProfile::BestVideo;
    if let Some(value) = options.advanced_options {
        effective.advanced_options = value;
    }
    // Old snapshots can pair the Audio profile with a contradictory flag.
    effective.audio_only =
        effective.download_mode == DownloadProfile::Audio || options.audio_only == Some(true);
    if let Some(value) = options.best_quality {
        effective.best_quality = value;
    }
    if let Some(value) = &options.audio_output_format {
        effective.audio_format = value.clone();
    }
    if let Some(value) = options.convert_enabled {
        effective.convert_enabled = value;
    }
    if let Some(format) = &options.convert_format {
        if !format.trim().is_empty() {
            effective.convert_format = format.clone();
            if options.convert_enabled.is_none() {
                effective.convert_enabled = true;
            }
        } else if options.convert_enabled.is_none() {
            effective.convert_enabled = false;
        }
    }
    if let Some(value) = options.keep_original {
        effective.keep_original_after_convert = value;
    }
    if let Some(value) = options.hook_browser {
        effective.hook_browser = value;
    }
    if let Some(value) = options
        .browser_choice
        .as_ref()
        .filter(|value| !value.is_empty())
    {
        effective.browser_choice = browser_choice_for_platform(value);
    }
    if let Some(value) = options.gpu_acceleration {
        effective.gpu_acceleration = value;
    }
    if let Some(value) = options.gpu_type.as_deref().and_then(GpuType::parse) {
        effective.gpu_type = value;
    }
    if let Some(value) = options.write_subtitles {
        effective.write_subtitles = value;
    }
    if let Some(value) = options
        .subtitle_langs
        .as_ref()
        .filter(|value| !value.is_empty())
    {
        effective.subtitle_langs = value.clone();
    }
    if let Some(value) = options.embed_thumbnail {
        effective.embed_thumbnail = value;
    }
    if let Some(value) = options.embed_metadata {
        effective.embed_metadata = value;
    }
    if let Some(value) = options.sponsorblock_remove {
        effective.sponsorblock_remove = value;
    }
    if let Some(value) = &options.ffmpeg_path {
        effective.ffmpeg_path = value.clone();
    }
    effective
}

fn snapshot(options: &DownloadRequestOptions, effective: &Settings) -> DownloadRequestOptions {
    DownloadRequestOptions {
        url: options.url.trim().to_string(),
        output_path: options.output_path.clone(),
        // Keep an empty path in the snapshot too: it means the app default,
        // not "read a possibly changed settings value when replaying".
        ffmpeg_path: Some(effective.ffmpeg_path.clone()),
        convert_enabled: Some(effective.convert_enabled),
        convert_format: Some(effective.convert_format.clone()),
        keep_original: Some(effective.keep_original_after_convert),
        // A video selector would disable extraction, including on replay of
        // a legacy Custom selection saved with an Audio preset.
        video_format: if effective.audio_only {
            None
        } else {
            options.video_format.clone()
        },
        audio_format: options.audio_format.clone(),
        playlist: Some(options.playlist.clone().unwrap_or(PlaylistSelection {
            mode: "current".into(),
            start: None,
            end: None,
        })),
        profile: Some(effective.download_mode.as_str().to_string()),
        preset_id: options.preset_id.clone(),
        preset_name: options.preset_name.clone(),
        best_quality: Some(effective.best_quality),
        advanced_options: Some(effective.advanced_options),
        audio_only: Some(effective.audio_only),
        audio_output_format: Some(effective.audio_format.clone()),
        hook_browser: Some(effective.hook_browser),
        browser_choice: Some(effective.browser_choice.clone()),
        gpu_acceleration: Some(effective.gpu_acceleration),
        gpu_type: Some(effective.gpu_type.as_str().to_string()),
        write_subtitles: Some(effective.write_subtitles),
        subtitle_langs: Some(effective.subtitle_langs.clone()),
        embed_thumbnail: Some(effective.embed_thumbnail),
        embed_metadata: Some(effective.embed_metadata),
        sponsorblock_remove: Some(effective.sponsorblock_remove),
    }
}

fn finish_resolution(
    options: DownloadRequestOptions,
    effective_settings: Settings,
) -> ResolvedDownloadOptions {
    let request = snapshot(&options, &effective_settings);
    ResolvedDownloadOptions {
        request,
        effective_settings,
    }
}

/// Resolve a request that has already passed `validate_download_request`.
pub fn resolve_validated(
    settings: &Settings,
    options: DownloadRequestOptions,
) -> ResolvedDownloadOptions {
    let effective = apply_request_to_settings(settings, &options);
    finish_resolution(options, effective)
}

/// A saved request preserves media choices but cannot grant browser access.
/// Reuse only a browser that was explicitly selected then and is still
/// authorized now. This also keeps legacy rows without a choice anonymous.
pub(crate) fn resolve_stored(
    settings: &Settings,
    mut request: DownloadRequestOptions,
) -> ResolvedDownloadOptions {
    request.hook_browser = Some(
        settings.hook_browser
            && request.hook_browser == Some(true)
            && request.browser_choice.as_deref() == Some(settings.browser_choice.as_str()),
    );
    request.browser_choice = Some(settings.browser_choice.clone());
    resolve_validated(settings, request)
}

/// Gives every field the request left out the preset's value, if it has one.
fn fill_missing(request: &mut RawDownloadRequest, preset: DownloadRequestOptions) {
    fn fill<T>(field: &mut Field<T>, value: Option<T>) {
        if field.is_none() {
            *field = value.map(FalliblePayload::Typed);
        }
    }
    // Destructured in full so a new field cannot be left out of the preset layer.
    let DownloadRequestOptions {
        url: _,
        output_path: _,
        ffmpeg_path,
        convert_enabled,
        convert_format,
        keep_original,
        video_format,
        audio_format,
        playlist,
        profile,
        preset_id,
        preset_name,
        best_quality,
        advanced_options,
        audio_only,
        audio_output_format,
        hook_browser,
        browser_choice,
        gpu_acceleration,
        gpu_type,
        write_subtitles,
        subtitle_langs,
        embed_thumbnail,
        embed_metadata,
        sponsorblock_remove,
    } = preset;
    let playlist = playlist.map(|playlist| JsonObject(RawPlaylist::from(playlist)));
    fill(&mut request.ffmpeg_path, ffmpeg_path);
    fill(&mut request.convert_enabled, convert_enabled);
    fill(&mut request.convert_format, convert_format);
    fill(&mut request.keep_original, keep_original);
    fill(&mut request.video_format, video_format);
    fill(&mut request.audio_format, audio_format);
    fill(&mut request.playlist, playlist);
    fill(&mut request.profile, profile);
    fill(&mut request.preset_id, preset_id);
    fill(&mut request.preset_name, preset_name);
    fill(&mut request.best_quality, best_quality);
    fill(&mut request.advanced_options, advanced_options);
    fill(&mut request.audio_only, audio_only);
    fill(&mut request.audio_output_format, audio_output_format);
    fill(&mut request.hook_browser, hook_browser);
    fill(&mut request.browser_choice, browser_choice);
    fill(&mut request.gpu_acceleration, gpu_acceleration);
    fill(&mut request.gpu_type, gpu_type);
    fill(&mut request.write_subtitles, write_subtitles);
    fill(&mut request.subtitle_langs, subtitle_langs);
    fill(&mut request.embed_thumbnail, embed_thumbnail);
    fill(&mut request.embed_metadata, embed_metadata);
    fill(&mut request.sponsorblock_remove, sponsorblock_remove);
}

/// The one precedence chain: settings defaults < preset < explicit overrides
/// (absent and null skipped) < forced URL.
fn layer_candidate(
    settings: &Settings,
    preset: Option<&DownloadPreset>,
    mut request: RawDownloadRequest,
    forced_url: Option<&str>,
) -> RawDownloadRequest {
    if let Some(preset) = preset {
        let overrides_profile = request
            .profile
            .as_ref()
            .and_then(FalliblePayload::typed)
            .is_some_and(|profile| *profile != preset.profile);
        let mut values = preset_to_request_options(preset);
        // The preset's mode flags and format IDs belong to its own profile.
        // Under another profile the new one decides the mode, and an audio
        // format cannot leak into a video profile (or the reverse).
        if overrides_profile {
            values.advanced_options = None;
            values.audio_only = None;
            values.best_quality = None;
            values.video_format = None;
            values.audio_format = None;
        }
        fill_missing(&mut request, values);
    }
    if let Some(url) = forced_url {
        request.url = Some(FalliblePayload::Typed(url.to_string()));
    }
    if request.output_path.is_none() {
        request.output_path = Some(FalliblePayload::Typed(resolve_output_path(settings)));
    }
    request
}

/// Build a settings-default < preset < explicit-override request and validate
/// it. The returned snapshot is what the download runner and queue store.
fn resolve_layers(
    settings: &Settings,
    overrides: RawDownloadRequest,
    forced_url: Option<&str>,
) -> Result<ResolvedDownloadOptions, IpcError> {
    let preset = overrides
        .preset_id
        .as_ref()
        .and_then(FalliblePayload::typed)
        .and_then(|id| find_preset(settings, id.trim()));
    resolve_over(settings, preset, overrides, forced_url)
}

/// `resolve_layers` with the preset layer chosen by the caller. With none, a
/// `presetId` in `overrides` is only a label and the preset sets nothing.
pub(crate) fn resolve_over(
    settings: &Settings,
    preset: Option<&DownloadPreset>,
    overrides: RawDownloadRequest,
    forced_url: Option<&str>,
) -> Result<ResolvedDownloadOptions, IpcError> {
    let candidate = layer_candidate(settings, preset, overrides, forced_url);
    let request = validate_download_request(&candidate)?;
    Ok(resolve_validated(settings, request))
}

/// `resolve_layers` for a command payload.
pub fn resolve_value(
    settings: &Settings,
    value: Value,
) -> Result<ResolvedDownloadOptions, IpcError> {
    resolve_layers(settings, RawDownloadRequest::from_json(value)?, None)
}

pub(crate) fn find_preset<'a>(settings: &'a Settings, id: &str) -> Option<&'a DownloadPreset> {
    settings.download_presets.iter().find(|p| p.id == id)
}

/// Resolve the values a preset sets over the saved settings, with no URL. Only
/// this path skips URL validation. Stored presets and settings were already
/// sanitized on load, so the preset's values go straight into the request.
pub fn resolve_preset_preview(
    settings: &Settings,
    preset_id: &str,
) -> Result<ResolvedDownloadOptions, IpcError> {
    let preset = find_preset(settings, preset_id.trim()).ok_or_else(|| {
        IpcError::new(VALIDATION_ERROR, "presetId does not match a saved preset.")
    })?;
    let request = DownloadRequestOptions {
        output_path: resolve_output_path(settings),
        ..preset_to_request_options(preset)
    };
    Ok(resolve_validated(settings, request))
}

fn resolve_output_path(settings: &Settings) -> String {
    let configured = &settings.download_folder;
    if !configured.is_empty() {
        if crate::validation::requires_folder_grant() {
            // A revoked grant must pause a queued job at validation instead
            // of silently changing its destination to the default.
            return configured.clone();
        }
        if let Ok(path) = validate_download_path(configured) {
            if !path.is_empty() {
                return path;
            }
        }
    }
    crate::app_state::downloads_dir()
        .to_string_lossy()
        .into_owned()
}

/// Settings-derived defaults shared by manual and queued requests. Both paths
/// start here, so the output path and playlist fallbacks cannot diverge.
pub fn request_from_settings(url: &str, settings: &Settings) -> DownloadRequestOptions {
    DownloadRequestOptions {
        url: url.to_string(),
        output_path: resolve_output_path(settings),
        ..DownloadRequestOptions::default()
    }
}

pub fn resolve_queue_request(
    settings: &Settings,
    url: &str,
    overrides: Option<&RawDownloadRequest>,
) -> Result<DownloadRequestOptions, IpcError> {
    resolve_layers(settings, overrides.cloned().unwrap_or_default(), Some(url))
        .map(|resolved| resolved.request)
}

#[tauri::command]
pub async fn resolve_preset_options(
    options: FalliblePayload<PresetOptionsInput>,
) -> IpcResult<DownloadRequestOptions> {
    crate::queue::run_blocking(move || resolve_preset_options_blocking(options)).await
}

fn resolve_preset_options_blocking(
    options: FalliblePayload<PresetOptionsInput>,
) -> IpcResult<DownloadRequestOptions> {
    let input = match options.into_typed(
        VALIDATION_ERROR,
        "Preset options must be an object with a presetId string.",
    ) {
        Ok(input) => input,
        Err(error) => return ipc::from_error(error),
    };
    let settings = match crate::settings::load_for_network() {
        Ok(settings) => settings,
        Err(error) => return ipc::err(crate::ipc::INTERNAL_ERROR, error),
    };
    match resolve_preset_preview(&settings, &input.preset_id) {
        Ok(resolved) => ipc::ok(resolved.request),
        Err(error) => ipc::from_error(error),
    }
}
