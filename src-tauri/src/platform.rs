//! Platform queries, updater target selection, and OS handoffs (external
//! URLs, reveal in file manager, folder picker).

use crate::ipc::{self, FalliblePayload, IpcResult, INTERNAL_ERROR, INVALID_PATH, INVALID_URL};
use crate::types::{AppInfo, DistributionChannel};
use serde::Serialize;
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_opener::OpenerExt;

/// Node-style platform name (`darwin` / `win32` / `linux`) for the frontend.
fn get_app_platform() -> &'static str {
    match std::env::consts::OS {
        "macos" => "darwin",
        "windows" => "win32",
        _ => "linux",
    }
}

#[tauri::command]
pub fn get_app_info(app: tauri::AppHandle) -> AppInfo {
    let version = app.package_info().version.to_string();
    AppInfo {
        is_beta: crate::updater::is_beta_version(&version),
        version,
        channel: match distribution_channel() {
            "msstore" => DistributionChannel::Msstore,
            _ => DistributionChannel::Github,
        },
        platform: get_app_platform(),
        flatpak: flatpak(),
        packaged: is_packaged(),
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

pub(crate) fn is_packaged() -> bool {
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

/// An E2E answer to a native dialog, which WebDriver cannot drive.
#[cfg(feature = "e2e")]
pub(crate) enum E2eDialogAnswer {
    Path(std::path::PathBuf),
    Cancel,
    /// The dialog could not open.
    Fail,
}

/// E2E-only answer to a native dialog, read from `file_name` in the data
/// directory. The spec writes `{"path": "<absolute path>"}`, `{"cancel": true}`
/// or `{"fail": true}`, optionally with `delayMs` to keep the dialog open. The
/// file is removed before it is parsed and before the delay, so one answer
/// serves one dialog and a spec can see that the dialog is open. `None` when no
/// answer is queued, so the real dialog opens.
#[cfg(feature = "e2e")]
pub(crate) fn take_e2e_dialog_answer(file_name: &str) -> Result<Option<E2eDialogAnswer>, String> {
    let file = crate::app_state::data_dir().join(file_name);
    let raw = match std::fs::read_to_string(&file) {
        Ok(raw) => raw,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(format!("Could not read the E2E dialog answer: {error}")),
    };
    std::fs::remove_file(&file)
        .map_err(|error| format!("Could not consume the E2E dialog answer: {error}"))?;
    let invalid = || {
        "Invalid E2E dialog answer: expected {\"cancel\": true}, {\"fail\": true} or {\"path\": \"...\"}."
            .to_string()
    };
    let mut answer: serde_json::Map<String, serde_json::Value> = serde_json::from_str(&raw)
        .map_err(|error| format!("Invalid E2E dialog answer: {error}"))?;
    let delay = answer.remove("delayMs").and_then(|value| value.as_u64());
    if answer.len() != 1 {
        return Err(invalid());
    }
    let parsed = match answer.into_iter().next() {
        Some((key, serde_json::Value::Bool(true))) if key == "cancel" => E2eDialogAnswer::Cancel,
        Some((key, serde_json::Value::Bool(true))) if key == "fail" => E2eDialogAnswer::Fail,
        Some((key, serde_json::Value::String(path))) if key == "path" && !path.is_empty() => {
            E2eDialogAnswer::Path(path.into())
        }
        _ => return Err(invalid()),
    };
    if let Some(delay) = delay {
        std::thread::sleep(std::time::Duration::from_millis(delay));
    }
    Ok(Some(parsed))
}

/// Name of the E2E-only folder dialog answer file. Only E2E builds read it.
#[cfg(feature = "e2e")]
const E2E_FOLDER_DIALOG_FILE: &str = "e2e-folder-dialog.json";

/// How the download folder dialog ended.
pub enum FolderPick {
    Picked(String),
    Dismissed,
    /// The download path rules reject the folder. The user was told.
    Refused,
    /// The dialog could not open, or gave nothing usable.
    Failed(String),
}

/// Ask for a download folder. Blocks, so call it on the blocking pool only.
pub fn pick_download_folder(app: &tauri::AppHandle) -> FolderPick {
    #[cfg(feature = "e2e")]
    match take_e2e_dialog_answer(E2E_FOLDER_DIALOG_FILE) {
        Ok(Some(E2eDialogAnswer::Path(path))) => {
            // A message box would block the spec, so E2E records it instead.
            return check_picked_folder(&path, |message| {
                crate::notices::show(
                    "Folder Not Allowed",
                    &message,
                    crate::notices::NoticeKind::Warning,
                    false,
                );
            });
        }
        Ok(Some(E2eDialogAnswer::Cancel)) => return FolderPick::Dismissed,
        Ok(Some(E2eDialogAnswer::Fail)) => {
            return FolderPick::Failed("E2E forced folder dialog failure.".into())
        }
        Ok(None) => {}
        Err(error) => return FolderPick::Failed(error),
    }
    // Prefer the user's last-chosen folder over the generic Downloads dir.
    let saved = crate::settings::load().download_folder;
    let default = if !saved.trim().is_empty()
        && crate::validation::validate_download_path(&saved).is_ok()
        && std::path::Path::new(&saved).exists()
    {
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
    let Some(folder) = dialog.blocking_pick_folder() else {
        return FolderPick::Dismissed;
    };
    let picked = match folder.into_path() {
        Ok(path) => path,
        Err(error) => return FolderPick::Failed(error.to_string()),
    };
    check_picked_folder(&picked, |text| {
        let mut message = app
            .dialog()
            .message(text)
            .title("Folder Not Allowed")
            .kind(tauri_plugin_dialog::MessageDialogKind::Warning);
        if let Some(window) = crate::app_state::main_window() {
            message = message.parent(&window);
        }
        message.blocking_show();
    })
}

/// Refuse a folder the download path rules reject here, so the renderer never
/// stores a value that every later settings save would refuse.
fn check_picked_folder(picked: &std::path::Path, tell_user: impl FnOnce(String)) -> FolderPick {
    let Some(picked) = picked.to_str() else {
        tell_user(
            "ROSI cannot represent this folder name. Please choose a folder with a Unicode name."
                .into(),
        );
        return FolderPick::Refused;
    };
    match crate::validation::validate_download_path(picked) {
        Ok(valid) if !valid.is_empty() => FolderPick::Picked(valid),
        Ok(_) => FolderPick::Dismissed,
        Err(error) => {
            crate::logging::warn(&format!(
                "Refused download folder {picked}: {}",
                error.message
            ));
            tell_user(format!(
                "ROSI cannot save downloads to this folder:\n{picked}\n\n{}",
                error.message
            ));
            FolderPick::Refused
        }
    }
}

#[tauri::command]
pub async fn select_download_location(app: tauri::AppHandle) -> Option<String> {
    tauri::async_runtime::spawn_blocking(move || match pick_download_folder(&app) {
        FolderPick::Picked(folder) => Some(folder),
        FolderPick::Dismissed | FolderPick::Refused => None,
        FolderPick::Failed(error) => {
            crate::logging::warn(&format!("The folder dialog failed: {error}"));
            None
        }
    })
    .await
    .unwrap_or(None)
}
