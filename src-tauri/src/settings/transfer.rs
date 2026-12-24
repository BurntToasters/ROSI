//! Settings import and export, and the E2E answer to their native dialogs.

use super::migrate::{migrate_settings, normalized};
use super::{check_schema, load, save_all};
use crate::constants::MAX_SETTINGS_IMPORT_BYTES;
use crate::ipc::{self, IpcResult, INTERNAL_ERROR};
use crate::types::Settings;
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
