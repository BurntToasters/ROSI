//! One-time import of ROSI 4 (Electron) data into a fresh ROSI 5 profile.
//!
//! ROSI 4 stored `settings.json`, its queue, lifetime stats, and download
//! activity in Electron's `userData` folder, `<config dir>/rosi`. When ROSI 5
//! starts without its own settings file, it copies those files into its data
//! folder; ROSI 5's loaders then validate them like any file of their own.
//! ROSI 4's folder is only read, so going back to ROSI 4 keeps working.

use crate::fs_util::{read_bounded, write_json};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::path::{Path, PathBuf};
use tauri::{AppHandle, Manager};

/// v4's package name was "rosi" with no productName, so that is the folder name.
const LEGACY_FOLDER: &str = "rosi";
const SETTINGS_FILE: &str = "settings.json";
const MARKER_FILE: &str = "legacy-v4-import.json";
const MAX_SETTINGS_BYTES: u64 = 2 * 1024 * 1024;
/// Skip reason for a ROSI 5 regular file that already exists. It is kept.
const PRESERVED_REASON: &str =
    "Existing ROSI 5 data was preserved; the ROSI 4 copy was not imported.";
/// Skip reason for a non-regular entry at the destination. It is a copy failure.
const BLOCKED_REASON: &str =
    "A non-file entry sits at the ROSI 5 path; remove it so the ROSI 4 copy can be imported.";

#[derive(Clone, Copy)]
enum Shape {
    Array,
    Object,
}

/// What the stored marker allows this launch to do.
enum Carry {
    /// No usable marker, or one from another source: a first pass.
    Fresh,
    /// A retry of the components listed in `retry_files`.
    Resume(Marker),
    /// An earlier import finished: only a missing settings.json is restored.
    Finished(Marker),
}

/// Copied before settings.json: settings are written last, so an import that
/// stops early leaves no settings file and the next launch retries it.
const DATA_FILES: &[(&str, u64, Shape)] = &[
    ("download-queue.json", 32 * 1024 * 1024, Shape::Array),
    ("download-queue.backup.json", 32 * 1024 * 1024, Shape::Array),
    ("download-stats.json", 4 * 1024 * 1024, Shape::Object),
    ("download-activity.json", 16 * 1024 * 1024, Shape::Array),
];

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Skipped {
    file: String,
    reason: String,
}

/// Written to the ROSI 5 data folder after every import attempt.
#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Marker {
    version: u32,
    outcome: String,
    source: String,
    imported_at: u64,
    imported: Vec<String>,
    skipped: Vec<Skipped>,
    #[serde(default)]
    retry_files: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    reason: Option<String>,
}

pub fn recovery_message() -> Option<String> {
    let marker = crate::fs_util::read_json(
        &crate::app_state::data_dir().join(MARKER_FILE),
        MAX_SETTINGS_BYTES,
    )
    .and_then(|raw| serde_json::from_value::<Marker>(raw).ok())?;
    if marker.version != 1 || marker.retry_files.is_empty() {
        return None;
    }
    Some(format!("Some ROSI 4 data could not be imported: {}. The original files are preserved. Restore access and restart ROSI to retry. If you edit the queue before restarting, ROSI will keep your new queue.", marker.retry_files.join(", ")))
}

/// Import ROSI 4 data if this is the first ROSI 5 launch. Call after
/// `app_state::init` and before anything loads settings, the queue, or stats.
pub fn import_on_first_launch(app: &AppHandle) {
    let data = crate::app_state::data_dir();
    let mut previous = crate::fs_util::read_json(&data.join(MARKER_FILE), MAX_SETTINGS_BYTES)
        .and_then(|raw| serde_json::from_value::<Marker>(raw).ok());
    let settings_exist = data.join(SETTINGS_FILE).exists();
    if settings_exist && previous.is_none() {
        return;
    }
    let Some(source) = find_source(app, &data) else {
        if let Some(marker) = &previous {
            defer_queue_if_needed(marker);
        }
        return;
    };
    // Early V5 markers called partial imports complete. Recover known skips
    // with valid source data and no existing V5 regular file. A "preserved"
    // skip is recovered only when a non-regular entry now blocks the path, and
    // a "blocked" skip is recovered whenever the destination is not regular.
    if let Some(marker) = previous.as_mut().filter(|marker| {
        marker.version == 1
            && marker.source == source.to_string_lossy()
            && marker.outcome == "imported"
            && marker.retry_files.is_empty()
    }) {
        for &(name, max_bytes, shape) in DATA_FILES {
            let destination = data.join(name);
            if !regular_file(&destination)
                && marker.skipped.iter().any(|skip| {
                    skip.file == name
                        && (skip.reason.contains("os error")
                            || skip.reason == BLOCKED_REASON
                            || (skip.reason == PRESERVED_REASON && occupied(&destination)))
                })
                && read_json(&source.join(name), max_bytes).is_ok_and(|value| match shape {
                    Shape::Array => value.is_array(),
                    Shape::Object => value.is_object(),
                })
            {
                marker.retry_files.push(name.into());
            }
        }
    }
    let carried =
        previous.filter(|marker| marker.version == 1 && marker.source == source.to_string_lossy());
    let carry = match carried {
        Some(marker) if !marker.retry_files.is_empty() => Carry::Resume(marker),
        Some(marker) if marker.outcome == "imported" => Carry::Finished(marker),
        _ => Carry::Fresh,
    };
    // Never use a stored marker to read arbitrary paths or re-import over an
    // existing V5 profile after the original legacy source disappears.
    if settings_exist && !matches!(carry, Carry::Resume(_)) {
        return;
    }
    let marker = import_from(&source, &data, carry, settings_exist);
    defer_queue_if_needed(&marker);
    match marker.outcome.as_str() {
        "imported" => crate::logging::info(&format!(
            "Imported ROSI 4 data from {}: {}",
            source.display(),
            marker.imported.join(", ")
        )),
        _ => crate::logging::warn(&format!(
            "Did not import ROSI 4 settings from {}: {}",
            source.display(),
            marker.reason.as_deref().unwrap_or("unknown reason")
        )),
    }
    for skipped in &marker.skipped {
        crate::logging::warn(&format!(
            "Skipped ROSI 4 {}: {}",
            skipped.file, skipped.reason
        ));
    }
    if let Err(error) = write_json(&data.join(MARKER_FILE), &marker) {
        crate::logging::warn(&format!("Could not record the ROSI 4 import: {error}"));
    }
}

fn defer_queue_if_needed(marker: &Marker) {
    if marker.version == 1
        && marker.retry_files.iter().any(|name| {
            matches!(
                name.as_str(),
                "download-queue.json" | "download-queue.backup.json"
            )
        })
    {
        crate::queue::defer_idle_save();
    }
}

fn candidate_dirs(app: &AppHandle) -> Vec<PathBuf> {
    // E2E builds on Windows cannot redirect %APPDATA% through the environment.
    #[cfg(feature = "e2e")]
    if let Some(dir) = std::env::var_os("ROSI_E2E_LEGACY_V4_DIR").filter(|dir| !dir.is_empty()) {
        return vec![PathBuf::from(dir)];
    }
    // Electron's appData: %APPDATA%, ~/Library/Application Support, or
    // $XDG_CONFIG_HOME (~/.config). Tauri's config_dir resolves the same.
    let dirs: Vec<PathBuf> = app
        .path()
        .config_dir()
        .map(|dir| dir.join(LEGACY_FOLDER))
        .into_iter()
        .collect();
    #[cfg(windows)]
    let dirs = {
        let mut dirs = dirs;
        if let Ok(local) = app.path().local_data_dir() {
            dirs.extend(store_package_dirs(&local));
        }
        dirs
    };
    dirs
}

/// The Microsoft Store (MSIX) build of ROSI 4 had its %APPDATA% writes
/// redirected into its package folder.
#[cfg(windows)]
fn store_package_dirs(local_app_data: &Path) -> Vec<PathBuf> {
    let Ok(entries) = std::fs::read_dir(local_app_data.join("Packages")) else {
        return Vec::new();
    };
    let mut dirs: Vec<PathBuf> = entries
        .filter_map(Result::ok)
        .filter(|entry| {
            entry
                .file_name()
                .to_string_lossy()
                .to_ascii_lowercase()
                .starts_with("burnttoasters.rosi_")
        })
        .map(|entry| {
            entry
                .path()
                .join("LocalCache")
                .join("Roaming")
                .join(LEGACY_FOLDER)
        })
        .collect();
    dirs.sort();
    dirs
}

fn find_source(app: &AppHandle, data: &Path) -> Option<PathBuf> {
    candidate_dirs(app)
        .into_iter()
        .filter(|dir| dir.as_path() != data)
        .find(|dir| dir.join(SETTINGS_FILE).is_file())
}

fn read_json(path: &Path, max_bytes: u64) -> Result<Value, String> {
    let raw = read_bounded(path, max_bytes)?.ok_or_else(|| "file disappeared".to_string())?;
    serde_json::from_str(&raw).map_err(|error| format!("invalid JSON ({error})"))
}

/// True when any entry sits at `path`, including a directory, a symlink, or a
/// dangling link. Such a path is never written through.
fn occupied(path: &Path) -> bool {
    std::fs::symlink_metadata(path).is_ok()
}

/// True only for an existing regular file, which is the only preserved ROSI 5
/// data. Symlinks are not followed: a symlink to a regular file is not regular,
/// so the import neither reads through it nor writes over it. Any other entry
/// at a destination is a copy failure that stays in `retryFiles` until the
/// user removes it.
fn regular_file(path: &Path) -> bool {
    std::fs::symlink_metadata(path).is_ok_and(|meta| meta.file_type().is_file())
}

fn import_from(source: &Path, data: &Path, carry: Carry, settings_exist: bool) -> Marker {
    let (mut marker, retry, finished) = match carry {
        Carry::Fresh => (
            Marker {
                version: 1,
                outcome: "skipped".into(),
                source: source.to_string_lossy().into_owned(),
                imported_at: crate::app_state::now_ms(),
                imported: Vec::new(),
                skipped: Vec::new(),
                retry_files: Vec::new(),
                reason: None,
            },
            None,
            false,
        ),
        Carry::Resume(mut marker) => {
            let files = marker.retry_files.clone();
            marker
                .skipped
                .retain(|skipped| !files.contains(&skipped.file));
            (marker, Some(files), false)
        }
        Carry::Finished(mut marker) => {
            // Until the settings restore succeeds, this pass is not an import.
            marker.outcome = "skipped".into();
            (marker, None, true)
        }
    };
    // settings.json is required: without it this is not a usable ROSI 4
    // profile, and importing only stats or a queue would be confusing.
    let raw_settings = if settings_exist {
        // A component retry must not depend on rereading legacy settings after
        // the V5 settings have already been committed and possibly changed.
        Value::Null
    } else {
        match read_json(&source.join(SETTINGS_FILE), MAX_SETTINGS_BYTES) {
            Ok(value @ Value::Object(_)) => value,
            Ok(_) => {
                marker.reason = Some("settings.json is not a JSON object".into());
                return marker;
            }
            Err(error) => {
                marker.reason = Some(format!("settings.json: {error}"));
                return marker;
            }
        }
    };
    // A finished import is never repeated for its data files: a later launch
    // only restores settings.json, so ROSI 5 files cannot be replaced.
    if !finished {
        // Persist intent before settings or components. If the final journal
        // update fails or the process exits, this record still permits a safe
        // restart that preserves already-created V5 files.
        marker.retry_files = DATA_FILES
            .iter()
            .filter(|(name, _, _)| {
                retry
                    .as_ref()
                    .is_none_or(|files| files.iter().any(|file| file == name))
                    && (retry.is_some() || source.join(name).try_exists().unwrap_or(true))
                    && !regular_file(&data.join(name))
            })
            .map(|(name, _, _)| (*name).to_string())
            .collect();
        marker.outcome = "partial".into();
        if let Err(error) = write_json(&data.join(MARKER_FILE), &marker) {
            marker.outcome = "failed".into();
            marker.reason = Some(format!("Could not preserve migration intent: {error}"));
            return marker;
        }
        let expected = std::mem::take(&mut marker.retry_files);
        for (name, max_bytes, shape) in DATA_FILES {
            if retry
                .as_ref()
                .is_some_and(|files| !files.iter().any(|file| file == name))
            {
                continue;
            }
            let path = source.join(name);
            if !expected.iter().any(|file| file == name) && matches!(path.try_exists(), Ok(false)) {
                continue;
            }
            let destination = data.join(name);
            // Checked on every pass, not only on a retry: a fresh pass after
            // settings.json went missing must not replace ROSI 5 data. Only a
            // regular file is preserved; any other entry is a copy failure.
            if regular_file(&destination) {
                marker.skipped.push(Skipped {
                    file: (*name).to_string(),
                    reason: PRESERVED_REASON.into(),
                });
                continue;
            }
            let outcome = if occupied(&destination) {
                marker.retry_files.push((*name).to_string());
                Err(BLOCKED_REASON.into())
            } else {
                // A source I/O fault needs another launch. Malformed bytes
                // are a final skip, like a file with the wrong JSON shape.
                crate::fs_util::read_bounded_bytes(&path, *max_bytes)
                    .and_then(|bytes| bytes.ok_or_else(|| "file disappeared".to_string()))
                    .inspect_err(|_| marker.retry_files.push((*name).to_string()))
                    .and_then(|bytes| {
                        let value: Value = serde_json::from_slice(&bytes)
                            .map_err(|error| format!("invalid JSON ({error})"))?;
                        let matches = match shape {
                            Shape::Array => value.is_array(),
                            Shape::Object => value.is_object(),
                        };
                        if !matches {
                            return Err("unexpected JSON structure".into());
                        }
                        write_json(&destination, &value).inspect_err(|_| {
                            marker.retry_files.push((*name).to_string());
                        })
                    })
            };
            match outcome {
                Ok(()) => marker.imported.push((*name).to_string()),
                Err(reason) => marker.skipped.push(Skipped {
                    file: (*name).to_string(),
                    reason,
                }),
            }
        }
    }
    let settings_result = if settings_exist {
        Ok(())
    } else {
        crate::settings::import_legacy(&raw_settings)
    };
    match settings_result {
        Ok(()) => {
            if !marker.imported.iter().any(|file| file == SETTINGS_FILE) {
                marker.imported.push(SETTINGS_FILE.to_string());
            }
            marker.outcome = if marker.retry_files.is_empty() {
                "imported"
            } else {
                "partial"
            }
            .into();
            marker.reason = (!marker.retry_files.is_empty()).then(||
                "Some ROSI 4 files could not be imported. Restore access and restart ROSI to retry. Existing ROSI 5 files will be preserved.".into());
        }
        Err(error) => {
            marker.outcome = "failed".into();
            marker.reason = Some(format!("could not write settings.json: {error}"));
        }
    }
    marker
}
