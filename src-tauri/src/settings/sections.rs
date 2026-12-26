//! What each `update_settings` change asks for, worked out against the stored
//! settings: derived rules, profiles, section resets and first-run setup.

use super::{default_settings, presets};
use crate::ipc::{FalliblePayload, IpcError, JsonObject};
use crate::types::{
    DownloadProfile, RejectedSetting, Settings, SettingsChange, SettingsChanges,
    SettingsPatchInput, SettingsSection, UpdateChannel,
};
use crate::validation::{validate_settings_patch, SettingsPatch};

type PatchPayload = FalliblePayload<JsonObject<SettingsPatchInput>>;

pub(super) struct Plan {
    /// `None` writes nothing.
    pub changes: Option<SettingsChanges>,
    pub rejected: Vec<RejectedSetting>,
    pub preset_id: Option<String>,
}

impl Plan {
    fn write(changes: SettingsChanges) -> Self {
        Self {
            changes: Some(changes),
            rejected: Vec::new(),
            preset_id: None,
        }
    }
}

/// Whether a patch mentions a cookie or proxy setting, readable or not.
pub(super) fn names_privacy_key(patch: &PatchPayload) -> bool {
    patch.typed().is_some_and(|JsonObject(input)| {
        input.hook_browser.is_some()
            || input.browser_choice.is_some()
            || input.upstream_proxy.is_some()
    })
}

/// Whether a failed save of this change leaves the cookie or proxy settings in doubt.
pub(super) fn names_privacy(change: &SettingsChange) -> bool {
    match change {
        SettingsChange::Patch { patch } | SettingsChange::CompleteSetup { patch, .. } => {
            names_privacy_key(patch)
        }
        SettingsChange::ResetSection { section } => matches!(
            section,
            SettingsSection::Browser | SettingsSection::Application
        ),
        _ => false,
    }
}

/// Only an optimistic channel selection needs a failed-save fence. An
/// unsuccessful section reset leaves the previous channel on screen.
pub(super) fn selected_channel(change: &SettingsChange) -> Option<UpdateChannel> {
    let SettingsChange::Patch { patch } = change else {
        return None;
    };
    let JsonObject(input) = patch.typed()?;
    UpdateChannel::parse(input.update_channel.as_ref()?.typed()?)
}

pub(super) fn names_channel(change: &SettingsChange) -> bool {
    match change {
        SettingsChange::Patch { patch } | SettingsChange::CompleteSetup { patch, .. } => patch
            .typed()
            .is_some_and(|JsonObject(input)| input.update_channel.is_some()),
        SettingsChange::ResetSection {
            section: SettingsSection::Application,
        } => true,
        _ => false,
    }
}

/// `writes_channel` is false when a newer channel choice already landed.
pub(super) fn plan(
    change: SettingsChange,
    existing: &Settings,
    writes_channel: bool,
) -> Result<Plan, IpcError> {
    // Validation omits unchanged values. An explicit false still counts as
    // a deliberate choice even when the original setting was already false.
    let gave_keep_original = match &change {
        SettingsChange::Patch { patch } | SettingsChange::CompleteSetup { patch, .. } => patch
            .typed()
            .and_then(|JsonObject(input)| input.keep_original_after_convert.as_ref())
            .is_some_and(|value| value.typed().is_some()),
        _ => false,
    };
    let mut plan = match change {
        SettingsChange::Patch { patch } => {
            let SettingsPatch { changes, rejected } = validate_settings_patch(patch, existing)?;
            Plan {
                rejected,
                ..Plan::write(changes)
            }
        }
        SettingsChange::SetProfile { mode } => {
            let mut changes = SettingsChanges::default();
            set_profile(&mut changes, mode);
            Plan::write(changes)
        }
        SettingsChange::ResetSection { section } => Plan::write(section_reset(section)),
        SettingsChange::SavePreset {
            name,
            video_format,
            audio_format_id,
            playlist,
        } => match presets::save(existing, &name, video_format, audio_format_id, playlist) {
            Ok((list, id)) => Plan {
                preset_id: Some(id),
                ..Plan::write(preset_list(list))
            },
            Err(message) => Plan {
                changes: None,
                rejected: vec![RejectedSetting {
                    key: "downloadPresets".into(),
                    message,
                }],
                preset_id: None,
            },
        },
        SettingsChange::DeletePreset { id } => {
            let mut list = existing.download_presets.clone();
            list.retain(|preset| preset.id != id);
            Plan::write(preset_list(list))
        }
        SettingsChange::CompleteSetup { patch, mode } => {
            let SettingsPatch {
                mut changes,
                rejected,
            } = validate_settings_patch(patch, existing)?;
            if let Some(mode) = mode {
                set_profile(&mut changes, mode);
            }
            changes.first_launch = Some(false);
            Plan {
                rejected,
                ..Plan::write(changes)
            }
        }
        SettingsChange::SkipSetup => Plan::write(skip_setup()),
        #[cfg(feature = "e2e")]
        SettingsChange::E2eBarrier { .. } => {
            return Err(IpcError::new(
                crate::ipc::VALIDATION_ERROR,
                "A barrier probe is not an edit.",
            ))
        }
    };
    if let Some(changes) = &mut plan.changes {
        if !writes_channel {
            changes.update_channel = None;
        }
        // Derive retention last so disabling conversion through Audio has
        // exactly the same effect as turning off Convert directly.
        if !gave_keep_original && existing.convert_enabled && changes.convert_enabled == Some(false)
        {
            changes.keep_original_after_convert = Some(true);
        }
    }
    Ok(plan)
}

fn preset_list(list: Vec<crate::types::DownloadPreset>) -> SettingsChanges {
    SettingsChanges {
        download_presets: Some(list),
        ..SettingsChanges::default()
    }
}

/// The save derives the best-quality, audio-only and advanced flags from the mode.
fn set_profile(changes: &mut SettingsChanges, mode: DownloadProfile) {
    changes.download_mode = Some(mode);
    // Audio extraction has nothing to convert.
    if mode == DownloadProfile::Audio {
        changes.convert_enabled = Some(false);
    }
}

fn section_reset(section: SettingsSection) -> SettingsChanges {
    let defaults = default_settings();
    let unchanged = SettingsChanges::default();
    match section {
        SettingsSection::Download => SettingsChanges {
            convert_enabled: Some(defaults.convert_enabled),
            convert_format: Some(defaults.convert_format),
            keep_original_after_convert: Some(defaults.keep_original_after_convert),
            gpu_acceleration: Some(defaults.gpu_acceleration),
            gpu_type: Some(defaults.gpu_type),
            ffmpeg_path: Some(defaults.ffmpeg_path),
            ..unchanged
        },
        SettingsSection::Enhancements => SettingsChanges {
            embed_metadata: Some(defaults.embed_metadata),
            embed_thumbnail: Some(defaults.embed_thumbnail),
            sponsorblock_remove: Some(defaults.sponsorblock_remove),
            write_subtitles: Some(defaults.write_subtitles),
            subtitle_langs: Some(defaults.subtitle_langs),
            ..unchanged
        },
        SettingsSection::Browser => SettingsChanges {
            hook_browser: Some(defaults.hook_browser),
            browser_choice: Some(defaults.browser_choice),
            ..unchanged
        },
        SettingsSection::Interface => SettingsChanges {
            show_console_output: Some(defaults.show_console_output),
            animate_background: Some(defaults.animate_background),
            theme: Some(defaults.theme),
            notifications: Some(defaults.notifications),
            show_taskbar_progress: Some(defaults.show_taskbar_progress),
            ..unchanged
        },
        SettingsSection::Application => SettingsChanges {
            check_updates_on_startup: Some(defaults.check_updates_on_startup),
            update_channel: Some(defaults.update_channel),
            upstream_proxy: Some(defaults.upstream_proxy),
            ..unchanged
        },
    }
}

/// Puts back exactly the settings the setup wizard asks about.
fn skip_setup() -> SettingsChanges {
    let defaults = default_settings();
    SettingsChanges {
        theme: Some(defaults.theme),
        flat_ui: Some(defaults.flat_ui),
        animate_background: Some(defaults.animate_background),
        ask_download_location: Some(defaults.ask_download_location),
        download_mode: Some(defaults.download_mode),
        best_quality: Some(defaults.best_quality),
        audio_only: Some(defaults.audio_only),
        advanced_options: Some(defaults.advanced_options),
        embed_metadata: Some(defaults.embed_metadata),
        embed_thumbnail: Some(defaults.embed_thumbnail),
        sponsorblock_remove: Some(defaults.sponsorblock_remove),
        write_subtitles: Some(defaults.write_subtitles),
        subtitle_langs: Some(defaults.subtitle_langs),
        notifications: Some(defaults.notifications),
        check_updates_on_startup: Some(defaults.check_updates_on_startup),
        first_launch: Some(false),
        ..SettingsChanges::default()
    }
}
