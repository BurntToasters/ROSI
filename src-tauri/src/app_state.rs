//! Process-wide handles: the Tauri app handle, resolved user directories, and
//! the single event sink used by background download/queue threads.

use serde::Serialize;
use std::path::PathBuf;
use std::sync::OnceLock;
use tauri::{AppHandle, Emitter, Manager, WebviewWindow};

static APP: OnceLock<AppHandle> = OnceLock::new();
static DATA_DIR: OnceLock<PathBuf> = OnceLock::new();
static LOCAL_DATA_DIR: OnceLock<PathBuf> = OnceLock::new();
static HOME_DIR: OnceLock<Option<PathBuf>> = OnceLock::new();
static DOWNLOAD_DIR: OnceLock<Option<PathBuf>> = OnceLock::new();
static MEDIA_DIRS: OnceLock<Vec<PathBuf>> = OnceLock::new();

/// D-Bus ownership is per desktop session. Keep the profile descriptor open
/// through the final flush, even when another bus serves the same user.
/// The kernel releases the lock on exit, including a crash. Never unlink it.
#[cfg(target_os = "linux")]
fn lock_profile(data: &std::path::Path) -> Result<(), String> {
    use std::fs::{File, TryLockError};
    use std::os::unix::fs::OpenOptionsExt;

    static PROFILE_LOCK: OnceLock<File> = OnceLock::new();
    let file = File::options()
        .write(true)
        .create(true)
        .truncate(false)
        .mode(0o600)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(data.join(".rosi-profile.lock"))
        .map_err(|error| format!("Could not open the ROSI profile lock: {error}"))?;
    file.try_lock().map_err(|error| match error {
        TryLockError::WouldBlock => "This ROSI profile is already in use. Close ROSI in the other session before starting it here.".to_string(),
        TryLockError::Error(error) => format!("Could not lock the ROSI profile: {error}"),
    })?;
    PROFILE_LOCK
        .set(file)
        .map_err(|_| "This process already has a ROSI profile.".to_string())
}

pub const MAIN_WINDOW: &str = "main";
pub const SPLASH_WINDOW: &str = "splash";

#[cfg(feature = "e2e")]
pub fn test_data_dir() -> Option<PathBuf> {
    std::env::var_os("ROSI_E2E_DATA_DIR")
        .map(PathBuf::from)
        .filter(|dir| dir.is_absolute() && dir.parent().is_some())
}

pub fn init(app: &AppHandle) -> Result<(), String> {
    #[cfg(not(feature = "e2e"))]
    let data = app
        .path()
        .app_data_dir()
        .map_err(|error| format!("Could not resolve the app data directory: {error}"))?;
    // Unpackaged E2E builds isolate all persisted state in a temporary profile.
    #[cfg(feature = "e2e")]
    let data = test_data_dir().ok_or("E2E requires an absolute ROSI_E2E_DATA_DIR")?;
    std::fs::create_dir_all(&data)
        .map_err(|error| format!("Could not create {}: {error}", data.display()))?;
    #[cfg(target_os = "linux")]
    lock_profile(&data)?;
    // Machine-local, never synced. Nothing durable lives here.
    #[cfg(not(feature = "e2e"))]
    let local = app.path().app_local_data_dir().ok();
    #[cfg(feature = "e2e")]
    let local = Some(data.join("local"));
    let _ = LOCAL_DATA_DIR.set(local.unwrap_or_else(|| data.clone()));
    let _ = DATA_DIR.set(data);
    let _ = HOME_DIR.set(app.path().home_dir().ok());
    let _ = DOWNLOAD_DIR.set(app.path().download_dir().ok());
    let media = [
        app.path().download_dir(),
        app.path().video_dir(),
        app.path().audio_dir(),
    ];
    let _ = MEDIA_DIRS.set(media.into_iter().filter_map(Result::ok).collect());
    let _ = APP.set(app.clone());
    Ok(())
}

pub fn app() -> Option<&'static AppHandle> {
    APP.get()
}

pub fn data_dir() -> PathBuf {
    DATA_DIR
        .get()
        .cloned()
        .unwrap_or_else(|| std::env::temp_dir().join("run.rosie.rosi"))
}

/// Per-machine app data (Local app data on Windows). Not created by `init`.
/// Use it for rebuildable files that a synced roaming profile must not copy.
#[cfg_attr(not(windows), allow(dead_code))]
pub fn local_data_dir() -> PathBuf {
    LOCAL_DATA_DIR.get().cloned().unwrap_or_else(data_dir)
}

pub fn home_dir() -> Option<PathBuf> {
    if let Some(Some(home)) = HOME_DIR.get() {
        return Some(home.clone());
    }
    std::env::var_os(if cfg!(windows) { "USERPROFILE" } else { "HOME" })
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
}

/// The OS-configured Downloads, Videos, and Music folders. On Linux these
/// come from user-dirs.dirs and may live outside $HOME (e.g. a data disk).
pub fn media_dirs() -> &'static [PathBuf] {
    MEDIA_DIRS.get().map(Vec::as_slice).unwrap_or(&[])
}

pub fn downloads_dir() -> PathBuf {
    if let Some(Some(downloads)) = DOWNLOAD_DIR.get() {
        return downloads.clone();
    }
    home_dir()
        .map(|home| home.join("Downloads"))
        .unwrap_or_else(std::env::temp_dir)
}

pub fn main_window() -> Option<WebviewWindow> {
    app().and_then(|app| app.get_webview_window(MAIN_WINDOW))
}

#[cfg(feature = "e2e")]
pub fn hold_load(name: &str) {
    let path = data_dir().join(format!("e2e-hold-{name}-load"));
    if !path.exists() {
        return;
    }
    let _ = std::fs::write(path.with_extension("waiting"), "");
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(45);
    while path.exists() {
        if std::time::Instant::now() >= deadline {
            let _ = std::fs::remove_file(path);
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(25));
    }
}

#[cfg(feature = "e2e")]
pub static LOSE_COMPLETION: std::sync::atomic::AtomicBool =
    std::sync::atomic::AtomicBool::new(false);

/// Emit an event to the main window. Background threads use this instead of
/// holding an AppHandle of their own.
pub fn emit<S: Serialize + Clone>(event: &str, payload: S) {
    if let Some(app) = app() {
        #[cfg(feature = "e2e")]
        if event == "download-complete"
            && LOSE_COMPLETION.swap(false, std::sync::atomic::Ordering::SeqCst)
        {
            crate::logging::warn_deferred("Failed to emit download-complete (E2E)");
            return;
        }
        if let Err(error) = app.emit_to(MAIN_WINDOW, event, payload) {
            crate::logging::warn_deferred(&format!("Failed to emit {event}: {error}"));
        }
    }
}

pub fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| duration.as_millis() as u64)
        .unwrap_or(0)
}
