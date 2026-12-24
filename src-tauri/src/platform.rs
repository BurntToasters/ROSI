//! Platform queries, updater target selection, and OS handoffs (external
//! URLs, reveal in file manager, notifications, folder picker).

use crate::ipc::{
    self, FalliblePayload, IpcResult, JsonObject, INTERNAL_ERROR, INVALID_PATH, INVALID_URL,
};
use crate::types::NotificationInput;
use serde::Serialize;
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_notification::NotificationExt;
use tauri_plugin_opener::OpenerExt;

/// Node-style platform name (`darwin` / `win32` / `linux`) for the frontend.
#[tauri::command]
pub fn get_app_platform() -> &'static str {
    match std::env::consts::OS {
        "macos" => "darwin",
        "windows" => "win32",
        _ => "linux",
    }
}

/// `msstore` builds are produced with `ROSI_DISTRIBUTION_CHANNEL=msstore` and
/// never use the in-app updater.
pub fn distribution_channel() -> &'static str {
    match option_env!("ROSI_DISTRIBUTION_CHANNEL") {
        Some("msstore") => "msstore",
        _ => "github",
    }
}

#[cfg(target_os = "macos")]
fn is_rosetta_translated() -> bool {
    let mut ret: libc::c_int = 0;
    let mut size: libc::size_t = std::mem::size_of_val(&ret);
    let name = c"sysctl.proc_translated";
    let res = unsafe {
        libc::sysctlbyname(
            name.as_ptr(),
            &mut ret as *mut _ as *mut libc::c_void,
            &mut size,
            std::ptr::null_mut(),
            0,
        )
    };
    res == 0 && ret == 1
}

#[cfg(not(target_os = "macos"))]
fn is_rosetta_translated() -> bool {
    false
}

pub fn get_beta_updater_target() -> String {
    use tauri::utils::config::BundleType;

    let os = match std::env::consts::OS {
        "windows" => "windows",
        "macos" => "darwin",
        other => other,
    };
    let arch = if is_rosetta_translated() {
        "aarch64"
    } else {
        match std::env::consts::ARCH {
            "x86" => "i686",
            "arm64" => "aarch64",
            other => other,
        }
    };
    let installer = match tauri::utils::platform::bundle_type() {
        Some(BundleType::Deb) => Some("deb"),
        Some(BundleType::Rpm) => Some("rpm"),
        Some(BundleType::AppImage) => Some("appimage"),
        Some(BundleType::Msi) => Some("msi"),
        Some(BundleType::Nsis) => Some("nsis"),
        Some(BundleType::App | BundleType::Dmg) => Some("app"),
        None => None,
    };
    match installer {
        Some(installer) => format!("{os}-beta-{arch}-{installer}"),
        None => format!("{os}-beta-{arch}"),
    }
}

/// Packaged macOS apps update from per-arch `.app.tar.zst` archives
/// (`scripts/pack-macos-updater-zst.js`). `None` everywhere else, so those
/// builds keep the default or beta target.
pub fn get_compact_updater_target(beta: bool) -> Option<String> {
    use tauri::utils::config::BundleType;

    if !cfg!(target_os = "macos")
        || !matches!(
            tauri::utils::platform::bundle_type(),
            Some(BundleType::App | BundleType::Dmg)
        )
    {
        return None;
    }
    // Target arch: an x86_64 process running under Rosetta translation requests
    // the native aarch64 bundle so the update migrates to native execution.
    let arch = if is_rosetta_translated() {
        "aarch64"
    } else {
        match std::env::consts::ARCH {
            arch @ ("aarch64" | "x86_64") => arch,
            _ => return None,
        }
    };
    let channel = if beta { "-beta" } else { "" };
    Some(format!("darwin{channel}-{arch}-app-zst"))
}

/// The AppImage GTK hook (linuxdeploy-plugin-gtk, Tauri CLI < 2.12) exports
/// `GDK_BACKEND=x11` unconditionally. On a Wayland session without XWayland
/// there is no X display, so GTK init panics before any window appears. Fall
/// back to the native Wayland backend in exactly that case; must run before
/// the Tauri builder initializes GTK. Returns true when the backend changed.
#[cfg(target_os = "linux")]
pub fn repair_appimage_gdk_backend() -> bool {
    let set = |name: &str| std::env::var_os(name).is_some_and(|value| !value.is_empty());
    let forced_x11 = std::env::var("GDK_BACKEND").is_ok_and(|value| value == "x11");
    if set("APPIMAGE") && forced_x11 && !set("DISPLAY") && set("WAYLAND_DISPLAY") {
        std::env::set_var("GDK_BACKEND", "wayland");
        return true;
    }
    false
}

pub fn flatpak() -> bool {
    std::env::var_os("FLATPAK_ID").is_some_and(|id| !id.is_empty())
        || std::path::Path::new("/.flatpak-info").exists()
}

#[tauri::command]
pub fn is_flatpak() -> bool {
    flatpak()
}

#[tauri::command]
pub fn is_packaged() -> bool {
    let exe = match std::env::current_exe() {
        Ok(path) => path.to_string_lossy().to_string(),
        Err(_) => return false,
    };

    #[cfg(windows)]
    {
        let lower = exe.to_lowercase();
        !(lower.contains("\\target\\debug\\") || lower.contains("\\target\\release\\"))
    }

    #[cfg(target_os = "macos")]
    {
        exe.contains(".app/Contents/MacOS/")
    }

    #[cfg(target_os = "linux")]
    {
        !(exe.contains("/target/debug/") || exe.contains("/target/release/"))
    }
}

#[derive(Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
pub struct Opened {
    opened: bool,
}

#[derive(Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
pub struct Shown {
    shown: bool,
}

#[tauri::command]
pub async fn open_external(
    app: tauri::AppHandle,
    url: FalliblePayload<String>,
) -> IpcResult<Opened> {
    // URL validation resolves DNS, which can block for seconds.
    tauri::async_runtime::spawn_blocking(move || open_external_blocking(&app, url))
        .await
        .unwrap_or_else(|error| ipc::err(INTERNAL_ERROR, error.to_string()))
}

fn open_external_blocking(
    app: &tauri::AppHandle,
    url: FalliblePayload<String>,
) -> IpcResult<Opened> {
    let url = match url
        .into_typed(INVALID_URL, "Invalid external URL payload.")
        .and_then(|url| crate::validation::validate_external_url(&url))
    {
        Ok(url) => url,
        Err(error) => return ipc::from_error(error),
    };
    match app.opener().open_url(url, None::<&str>) {
        Ok(()) => ipc::ok(Opened { opened: true }),
        Err(error) => {
            crate::logging::error(&format!("Error in open-external handler: {error}"));
            ipc::err(INTERNAL_ERROR, "Failed to open external URL.")
        }
    }
}

/// True when any component of `dir` names a macOS bundle (`.app`, `.bundle`,
/// `.framework`, `.plugin`, `.pkg`, `.workflow` or `.scptd`). Opening such a
/// directory launches it.
fn is_inside_app_bundle(dir: &std::path::Path) -> bool {
    const BUNDLE_EXTENSIONS: [&str; 7] = [
        ".app",
        ".bundle",
        ".framework",
        ".plugin",
        ".pkg",
        ".workflow",
        ".scptd",
    ];
    dir.components().any(|component| {
        let name = component.as_os_str().to_string_lossy().to_ascii_lowercase();
        BUNDLE_EXTENSIONS
            .iter()
            .any(|extension| name.ends_with(extension))
    })
}

/// Why a containing folder was not opened. A bundle refusal is not an opener
/// failure, so it keeps its own message.
enum ParentOpenError {
    InsideBundle,
    Failed(String),
}

#[tauri::command]
pub async fn open_file_location(
    app: tauri::AppHandle,
    file_path: FalliblePayload<String>,
) -> IpcResult<Opened> {
    // Path checks and the file-manager handoff block; keep them off the async workers.
    tauri::async_runtime::spawn_blocking(move || open_file_location_blocking(&app, file_path))
        .await
        .unwrap_or_else(|error| ipc::err(INTERNAL_ERROR, error.to_string()))
}

fn open_file_location_blocking(
    app: &tauri::AppHandle,
    file_path: FalliblePayload<String>,
) -> IpcResult<Opened> {
    let path = match file_path
        .into_typed(INVALID_PATH, "File path must be a non-empty string.")
        .and_then(|path| crate::validation::validate_file_path(&path))
    {
        Ok(path) => std::path::PathBuf::from(path),
        Err(error) => return ipc::from_error(error),
    };
    // Every folder opened here passes the bundle check, including the fallback
    // after a failed reveal. The check uses the canonical folder, so a link
    // cannot hide a bundle behind a name without one.
    let open_parent = |dir: &std::path::Path| -> Result<(), ParentOpenError> {
        let real = dir
            .canonicalize()
            .map_err(|error| ParentOpenError::Failed(error.to_string()))?;
        if cfg!(target_os = "macos") && is_inside_app_bundle(&real) {
            return Err(ParentOpenError::InsideBundle);
        }
        app.opener()
            .open_path(dir.to_string_lossy().into_owned(), None::<&str>)
            .map_err(|error| ParentOpenError::Failed(error.to_string()))
    };
    let result = if path.exists() {
        // Linux reveal needs org.freedesktop.FileManager1; the plugin's portal
        // fallback does not work, so open the containing folder instead.
        match app.opener().reveal_item_in_dir(&path) {
            Ok(()) => Ok(()),
            Err(error) => match path.parent().filter(|dir| dir.is_dir()) {
                Some(dir) => {
                    crate::logging::warn(&format!(
                        "Reveal in file manager failed ({error}); opening the folder instead."
                    ));
                    open_parent(dir)
                }
                None => Err(ParentOpenError::Failed(error.to_string())),
            },
        }
    } else if let Some(dir) = path.parent().filter(|dir| dir.is_dir()) {
        open_parent(dir)
    } else {
        return ipc::err(INVALID_PATH, "Path and containing directory do not exist.");
    };
    match result {
        Ok(()) => ipc::ok(Opened { opened: true }),
        Err(ParentOpenError::InsideBundle) => {
            ipc::err(INVALID_PATH, "Path is inside an application bundle.")
        }
        Err(ParentOpenError::Failed(error)) => {
            crate::logging::error(&format!("Error in open-file-location handler: {error}"));
            ipc::err(INTERNAL_ERROR, "Failed to open file location.")
        }
    }
}

#[tauri::command]
pub async fn show_notification(
    app: tauri::AppHandle,
    options: FalliblePayload<JsonObject<NotificationInput>>,
) -> IpcResult<Shown> {
    // The OS notification IPC is a blocking call.
    tauri::async_runtime::spawn_blocking(move || show_notification_blocking(&app, options))
        .await
        .unwrap_or_else(|error| ipc::err(INTERNAL_ERROR, error.to_string()))
}

fn show_notification_blocking(
    app: &tauri::AppHandle,
    options: FalliblePayload<JsonObject<NotificationInput>>,
) -> IpcResult<Shown> {
    let request = match crate::validation::validate_notification(options) {
        Ok(request) => request,
        Err(error) => return ipc::from_error(error),
    };
    let title = request
        .title
        .filter(|title| !title.is_empty())
        .unwrap_or_else(|| "ROSI".to_string());
    let body = request.body.unwrap_or_default();
    match app.notification().builder().title(title).body(body).show() {
        Ok(()) => ipc::ok(Shown { shown: true }),
        Err(error) => {
            crate::logging::error(&format!("Error showing notification: {error}"));
            ipc::err(INTERNAL_ERROR, "Failed to show notification.")
        }
    }
}

#[tauri::command]
pub async fn select_download_location(app: tauri::AppHandle) -> Option<String> {
    tauri::async_runtime::spawn_blocking(move || {
        // Prefer the user's last-chosen folder over the generic Downloads dir.
        let saved = crate::settings::load().download_folder;
        let default = if !saved.trim().is_empty() && std::path::Path::new(&saved).exists() {
            std::path::PathBuf::from(saved)
        } else {
            crate::app_state::downloads_dir()
        };
        let mut dialog = app
            .dialog()
            .file()
            .set_title("Select Download Folder")
            .set_directory(default)
            .set_can_create_directories(true);
        if let Some(window) = crate::app_state::main_window() {
            dialog = dialog.set_parent(&window);
        }
        let picked = dialog
            .blocking_pick_folder()
            .and_then(|folder| folder.into_path().ok())
            .map(|path| path.to_string_lossy().into_owned())?;
        // Refuse a folder the download path rules reject here, so the renderer
        // never stores a value that every later settings save would refuse.
        match crate::validation::validate_download_path(&picked) {
            Ok(valid) if !valid.is_empty() => Some(valid),
            Ok(_) => None,
            Err(error) => {
                crate::logging::warn(&format!(
                    "Refused download folder {picked}: {}",
                    error.message
                ));
                let mut message = app
                    .dialog()
                    .message(format!(
                        "ROSI cannot save downloads to this folder:\n{picked}\n\n{}",
                        error.message
                    ))
                    .title("Folder Not Allowed")
                    .kind(tauri_plugin_dialog::MessageDialogKind::Warning);
                if let Some(window) = crate::app_state::main_window() {
                    message = message.parent(&window);
                }
                message.blocking_show();
                None
            }
        }
    })
    .await
    .unwrap_or(None)
}
