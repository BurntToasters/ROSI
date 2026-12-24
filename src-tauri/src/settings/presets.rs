//! Saved presets: sanitizing, request overrides, and save or delete.

use super::migrate::truncate_chars;
use crate::constants::*;
use crate::types::{DownloadPreset, DownloadRequestOptions, PlaylistSelection, Settings};
use crate::validation::set_preset_bool;
use serde_json::Value;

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
pub fn preset_to_request_options(preset: &DownloadPreset) -> DownloadRequestOptions {
    // url/outputPath are request-only and always come from the caller.
    DownloadRequestOptions {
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
    }
}

fn create_preset_id(name: &str, presets: &[DownloadPreset]) -> String {
    let mut slug = String::new();
    let mut replaced = false;
    for ch in name.to_lowercase().chars() {
        let kept = ch.is_ascii_lowercase() || ch.is_ascii_digit() || ch == '_' || ch == '-';
        if kept {
            slug.push(ch);
        } else if !replaced {
            slug.push('-');
        }
        replaced = !kept;
    }
    // An id must start with a letter or digit.
    let slug: String = slug
        .trim_start_matches(['-', '_'])
        .trim_end_matches('-')
        .chars()
        .take(40)
        .collect();
    let base = if slug.is_empty() { "preset" } else { &slug };
    let taken = |candidate: &str| presets.iter().any(|preset| preset.id == candidate);
    let mut candidate = base.to_string();
    let mut suffix = 2;
    while taken(&candidate) {
        candidate = format!("{base}-{suffix}");
        suffix += 1;
    }
    candidate
}

/// Saves the stored download options under `name`, replacing the preset whose
/// name matches without regard to case. Returns the new list and the preset's
/// id, or why it was refused.
pub(super) fn save(
    settings: &Settings,
    name: &str,
    video_format: Option<String>,
    audio_format_id: Option<String>,
    playlist: Option<PlaylistSelection>,
) -> Result<(Vec<DownloadPreset>, String), String> {
    // The spacing a stored name is given, so the match below sees what is saved.
    let name = name.split_whitespace().collect::<Vec<_>>().join(" ");
    if name.is_empty() {
        return Err("Enter a name before saving a preset.".into());
    }
    let mut presets = settings.download_presets.clone();
    let lower = name.to_lowercase();
    let index = presets
        .iter()
        .position(|preset| preset.name.to_lowercase() == lower);
    if index.is_none() && presets.len() >= MAX_DOWNLOAD_PRESETS {
        return Err(format!(
            "Preset limit reached ({MAX_DOWNLOAD_PRESETS}). Delete one first."
        ));
    }
    let id = match index {
        Some(index) => presets[index].id.clone(),
        None => create_preset_id(&name, &presets),
    };
    // Format ids are choices of the Custom controls, which are off otherwise.
    let format =
        |value: Option<String>| value.filter(|id| settings.advanced_options && !id.is_empty());
    let preset = DownloadPreset {
        id: id.clone(),
        name,
        profile: settings.download_mode.as_str().into(),
        best_quality: Some(settings.best_quality),
        audio_only: Some(settings.audio_only),
        audio_format: Some(settings.audio_format.clone()),
        video_format: format(video_format),
        audio_format_id: format(audio_format_id),
        convert_enabled: Some(settings.convert_enabled),
        convert_format: Some(settings.convert_format.clone()),
        keep_original_after_convert: Some(settings.keep_original_after_convert),
        gpu_acceleration: Some(settings.gpu_acceleration),
        gpu_type: Some(settings.gpu_type.as_str().into()),
        write_subtitles: Some(settings.write_subtitles),
        subtitle_langs: Some(settings.subtitle_langs.clone()),
        embed_thumbnail: Some(settings.embed_thumbnail),
        embed_metadata: Some(settings.embed_metadata),
        sponsorblock_remove: Some(settings.sponsorblock_remove),
        playlist: playlist.filter(|playlist| playlist.mode != "current"),
    };
    // The rules a patch applies to a saved list also check the new entry.
    let value = serde_json::to_value([preset]).map_err(|error| error.to_string())?;
    let preset = crate::validation::validate_preset_list(value)
        .map_err(|error| error.message)?
        .pop()
        .ok_or("The preset could not be saved.")?;
    match index {
        Some(index) => presets[index] = preset,
        None => presets.push(preset),
    }
    Ok((presets, id))
}
