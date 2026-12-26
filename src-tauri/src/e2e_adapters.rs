//! E2E builds only: commands the renderer no longer calls, for specs that drive
//! option combinations the screen cannot express. Each one runs the steps the
//! live commands run, and keeps the arguments and replies it had.
//! Failure modes: e2e/v5-fixes/submit/removed-commands.failure-modes.md

use crate::download_options::resolve_value;
use crate::ipc::{
    self, FalliblePayload, IpcError, IpcResult, JsonObject, RawDownloadRequest, INTERNAL_ERROR,
    NOT_AVAILABLE, VALIDATION_ERROR,
};
use crate::queue::AddResult;
use crate::types::{
    DownloadRequestOptions, GpuDetectionResult, PlaylistSelection, Settings, SettingsPatchInput,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadRequestOverrides {
    #[serde(skip_serializing_if = "Option::is_none")]
    output_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    ffmpeg_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    convert_enabled: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    convert_format: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    keep_original: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    video_format: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    audio_format: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    playlist: Option<PlaylistSelection>,
    #[serde(skip_serializing_if = "Option::is_none")]
    profile: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    preset_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    preset_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    best_quality: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    advanced_options: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    audio_only: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    audio_output_format: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    hook_browser: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    browser_choice: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    gpu_acceleration: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    gpu_type: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    write_subtitles: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    subtitle_langs: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    embed_thumbnail: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    embed_metadata: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    sponsorblock_remove: Option<bool>,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadRequestInput {
    #[serde(skip_serializing_if = "Option::is_none")]
    url: Option<String>,
    #[serde(flatten)]
    options: DownloadRequestOverrides,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Started {
    started: bool,
    session_id: u64,
    expect_merge: bool,
    expect_convert: bool,
}

fn main_window(window: &tauri::WebviewWindow) -> Result<(), String> {
    if window.label() != crate::app_state::MAIN_WINDOW {
        return Err("Only the main window may use the E2E adapters.".into());
    }
    Ok(())
}

/// A payload whose known fields are all well typed reaches validation with only
/// those fields; any other reaches it as sent.
fn into_value<T: Serialize>(payload: FalliblePayload<T>) -> Value {
    match payload.into_result() {
        Ok(value) => serde_json::to_value(value).unwrap_or(Value::Null),
        Err(raw) => raw,
    }
}

#[tauri::command]
pub async fn e2e_get_settings(window: tauri::WebviewWindow) -> Result<Settings, String> {
    main_window(&window)?;
    Ok(tauri::async_runtime::spawn_blocking(|| {
        crate::settings::report_profile_problem();
        crate::settings::load()
    })
    .await
    .unwrap_or_else(|error| {
        crate::logging::error(&format!("Settings read worker failed: {error}"));
        crate::settings::default_settings()
    }))
}

#[tauri::command]
pub async fn e2e_save_settings(
    window: tauri::WebviewWindow,
    settings: FalliblePayload<JsonObject<SettingsPatchInput>>,
    for_media: Option<bool>,
) -> Result<IpcResult<Settings>, String> {
    main_window(&window)?;
    Ok(crate::queue::run_blocking(move || {
        crate::settings::save_settings_blocking(settings, for_media == Some(true))
    })
    .await)
}

#[tauri::command]
pub async fn e2e_download_video(
    window: tauri::WebviewWindow,
    options: FalliblePayload<DownloadRequestInput>,
) -> Result<IpcResult<Started>, String> {
    main_window(&window)?;
    Ok(crate::queue::run_blocking(move || download_video(options)).await)
}

fn download_video(options: FalliblePayload<DownloadRequestInput>) -> IpcResult<Started> {
    let settings = match crate::settings::load_for_network() {
        Ok(settings) => settings,
        Err(error) => {
            crate::logging::warn(&format!(
                "Refused a manual download because settings could not be loaded: {error}"
            ));
            return ipc::err(
                INTERNAL_ERROR,
                format!("Could not load settings for this download: {error}"),
            );
        }
    };
    let resolved = match resolve_value(&settings, into_value(options)) {
        Ok(resolved) => resolved,
        Err(error) => return ipc::from_error(error),
    };
    if crate::downloader::queue_owns_downloader() {
        return ipc::err(NOT_AVAILABLE, "A queue download is already in progress.");
    }
    match crate::downloader::start_manual(resolved, None) {
        Ok((session_id, plan)) => ipc::ok(Started {
            started: true,
            session_id,
            expect_merge: plan.expect_merge,
            expect_convert: plan.expect_convert,
        }),
        Err(conflict) => {
            crate::logging::warn(&format!("Refused a manual download: {}", conflict.message));
            // The slot holder is another manual download, or a queue item that
            // won a race; the queue case is refused with its own text above.
            ipc::err(NOT_AVAILABLE, "A download is already in progress.")
        }
    }
}

#[tauri::command]
pub async fn e2e_add_to_queue(
    window: tauri::WebviewWindow,
    urls: FalliblePayload<Vec<Value>>,
    options: Option<FalliblePayload<DownloadRequestOverrides>>,
) -> Result<IpcResult<AddResult>, String> {
    main_window(&window)?;
    Ok(crate::queue::run_blocking(move || add_to_queue(urls, options)).await)
}

fn add_to_queue(
    urls: FalliblePayload<Vec<Value>>,
    options: Option<FalliblePayload<DownloadRequestOverrides>>,
) -> IpcResult<AddResult> {
    let urls = match urls.into_typed(VALIDATION_ERROR, "URLs must be an array.") {
        Ok(urls) => urls,
        Err(error) => return ipc::from_error(error),
    };
    if let Err(error) = crate::queue::check_batch_size(urls.len()) {
        return ipc::from_error(error);
    }
    let overrides = match options.map(into_value) {
        None | Some(Value::Null) => None,
        Some(value) => match RawDownloadRequest::from_json(value) {
            Ok(overrides) => Some(overrides),
            Err(_) => {
                return ipc::err(VALIDATION_ERROR, "Queue request options must be an object.")
            }
        },
    };
    if let Err(error) = crate::queue::ensure_queue_writable() {
        return ipc::from_error(error);
    }
    // The row's request snapshot comes from these settings. Defaults here
    // would make a later run use a proxy or destination the user never saved.
    let settings = match crate::settings::load_for_network() {
        Ok(settings) => settings,
        Err(error) => {
            crate::logging::error(&format!(
                "Refused to queue a download because settings could not be read: {error}"
            ));
            return ipc::err(INTERNAL_ERROR, error);
        }
    };
    // A value that is not text is no link: it counts as skipped, as "" does.
    let urls = urls
        .into_iter()
        .map(|url| match url {
            Value::String(url) => url,
            _ => String::new(),
        })
        .collect();
    crate::queue::add_rows(urls, overrides.is_some(), None, |url| {
        crate::queue::build_request(url, &settings, overrides.as_ref())
    })
}

#[tauri::command]
pub async fn e2e_resolve_download_options(
    window: tauri::WebviewWindow,
    options: FalliblePayload<DownloadRequestInput>,
) -> Result<IpcResult<DownloadRequestOptions>, String> {
    main_window(&window)?;
    Ok(crate::queue::run_blocking(move || {
        // A failed read must not resolve a request from defaults the user
        // never saved.
        crate::settings::load_for_network()
            .map_err(|error| IpcError::new(INTERNAL_ERROR, error))
            .and_then(|settings| resolve_value(&settings, into_value(options)))
            .map(|resolved| resolved.request)
            .into()
    })
    .await)
}

#[tauri::command]
pub async fn e2e_detect_gpu(window: tauri::WebviewWindow) -> Result<GpuDetectionResult, String> {
    main_window(&window)?;
    Ok(tauri::async_runtime::spawn_blocking(|| {
        let settings = crate::settings::load();
        let ffmpeg = crate::sidecars::effective_ffmpeg(Some(&settings.ffmpeg_path));
        crate::gpu::detect_for(&ffmpeg)
    })
    .await
    .unwrap_or_default())
}
