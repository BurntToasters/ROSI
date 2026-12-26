//! Settings import and export, and the E2E answer to their native dialogs.

use super::migrate::{migrate_profile_settings, migrate_settings, normalized};
use super::{
    check_schema, lock_state, locked, read_settings_file, settings_snapshot, write_locked,
    SettingsFile, SAVE_FENCE,
};
use crate::constants::MAX_SETTINGS_IMPORT_BYTES;
use crate::ipc::{self, IpcResult, INTERNAL_ERROR};
use crate::types::{DownloadProfile, Settings, SettingsSnapshot};
use crate::updater::{next_channel_ticket, ChannelTurn};
use serde_json::Value;
use tauri_plugin_dialog::DialogExt;

#[derive(serde::Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
pub struct Exported {
    exported: bool,
}

#[derive(serde::Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
pub struct Imported {
    imported: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    snapshot: Option<SettingsSnapshot>,
}

/// Migration is intentionally forgiving once we know we have a ROSI backup.
/// Older exports may predate profiles or the version field. Common keys like
/// "theme" or "notifications" alone cannot identify an export.
fn check_backup(raw: &Value) -> Result<(), String> {
    check_schema(raw)?;
    let version = raw.get("settingsVersion");
    let supported_version = version.is_none_or(|v| v.as_u64().is_some_and(|n| n > 0));
    let download_settings = raw
        .get("downloadMode")
        .and_then(Value::as_str)
        .and_then(DownloadProfile::parse)
        .is_some()
        || raw.get("downloadPresets").is_some_and(Value::is_array)
        || raw
            .get("askDownloadLocation")
            .is_some_and(Value::is_boolean)
        || raw.get("downloadFolder").is_some_and(Value::is_string)
        || raw.get("audioOnly").is_some_and(Value::is_boolean);
    let other_settings = raw.get("hookBrowser").is_some_and(Value::is_boolean)
        || raw.get("convertEnabled").is_some_and(Value::is_boolean)
        || raw.get("firstLaunch").is_some_and(Value::is_boolean)
        || raw.get("advancedOptions").is_some_and(Value::is_boolean);
    if supported_version && download_settings && (version.is_some() || other_settings) {
        Ok(())
    } else {
        Err("This file is not a supported ROSI settings backup.".into())
    }
}

fn export_snapshot() -> Result<Settings, String> {
    let _guard = lock_state();
    let SettingsFile::Value(raw) = read_settings_file()? else {
        return Err("The settings file is missing or damaged.".into());
    };
    check_backup(&raw)?;
    Ok(normalized(migrate_profile_settings(&raw)))
}

/// The channel and the rest of the import are one write. If a later channel
/// selection won while the file was being read, keep that choice.
fn save_import(mut settings: Settings, ticket: u64) -> Result<SettingsSnapshot, String> {
    let _fence = SAVE_FENCE.read().unwrap_or_else(|p| p.into_inner());
    let turn = ChannelTurn::claim(ticket);
    let (previous, snapshot) = locked(|state| -> Result<_, String> {
        let previous = settings_snapshot()?.update_channel;
        if turn.is_none() {
            settings.update_channel = previous;
        }
        write_locked(state, &settings)?;
        state.publish(&settings);
        Ok((previous, state.snapshot(settings)))
    })?;
    if let Some(turn) = turn {
        turn.saved(snapshot.settings.update_channel, previous);
    }
    Ok(snapshot)
}

/// Name of the E2E-only answer file in the data directory. Only E2E builds read it.
#[cfg(feature = "e2e")]
const E2E_DIALOG_ANSWER_FILE: &str = "e2e-settings-dialog.json";

/// E2E-only answer to a settings dialog, or `None` to open the real one.
#[cfg(feature = "e2e")]
fn take_e2e_dialog_answer() -> Result<Option<Option<std::path::PathBuf>>, String> {
    use crate::platform::E2eDialogAnswer;
    match crate::platform::take_e2e_dialog_answer(E2E_DIALOG_ANSWER_FILE)? {
        None => Ok(None),
        Some(E2eDialogAnswer::Cancel) => Ok(Some(None)),
        Some(E2eDialogAnswer::Path(path)) => Ok(Some(Some(path))),
        Some(E2eDialogAnswer::Fail) => Err("E2E forced settings dialog failure.".into()),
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
        let settings = export_snapshot()?;
        crate::fs_util::write_json(&path, &settings)?;
        Ok(true)
    })
    .await;
    match outcome {
        Ok(Ok(exported)) => ipc::ok(Exported { exported }),
        Ok(Err(message)) => {
            crate::logging::error(&format!("Failed to export settings: {message}"));
            ipc::err(INTERNAL_ERROR, "Could not export settings. Check that your profile is readable and the chosen backup location is writable.")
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
    let outcome = tauri::async_runtime::spawn_blocking(
        move || -> Result<Option<SettingsSnapshot>, String> {
            let Some(path) = import_source(&app)? else {
                return Ok(None);
            };
            let ticket = next_channel_ticket();
            let raw = crate::fs_util::read_bounded(&path, MAX_SETTINGS_IMPORT_BYTES)?
                .ok_or_else(|| "Import file disappeared.".to_string())?;
            let parsed: Value = serde_json::from_str(&raw).map_err(|error| error.to_string())?;
            check_backup(&parsed)?;
            let migrated = save_import(normalized(migrate_settings(&parsed)), ticket)?;
            crate::gpu::clear_cache();
            Ok(Some(migrated))
        },
    )
    .await;
    match outcome {
        Ok(Ok(Some(snapshot))) => {
            crate::app_state::emit("settings-imported", snapshot.settings.clone());
            ipc::ok(Imported {
                imported: true,
                snapshot: Some(snapshot),
            })
        }
        Ok(Ok(None)) => ipc::ok(Imported {
            imported: false,
            snapshot: None,
        }),
        Ok(Err(message)) => {
            crate::logging::warn(&format!("Failed to import settings: {message}"));
            ipc::err(INTERNAL_ERROR, "Could not import settings. Choose a readable ROSI settings backup from a supported version.")
        }
        Err(error) => {
            crate::logging::error(&format!("Import settings worker failed: {error}"));
            ipc::err(INTERNAL_ERROR, "Failed to import settings.")
        }
    }
}
