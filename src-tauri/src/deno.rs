//! Deno runtime detection and optional install (yt-dlp uses Deno for some
//! JavaScript-based extractors).

use crate::constants::{
    DENO_CHECK_TIMEOUT, DENO_INSTALL_TIMEOUT, MAX_ERROR_BUFFER, MAX_OUTPUT_BUFFER,
};
use serde::Serialize;
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};

/// Oldest Deno that yt-dlp accepts for its JavaScript challenges. An older
/// Deno is treated as not installed, so the install path is offered.
const MIN_DENO_VERSION: (u64, u64, u64) = (2, 3, 0);

fn search_paths() -> Vec<PathBuf> {
    #[cfg(feature = "e2e")]
    if let Some(directory) = std::env::var_os("ROSI_E2E_DENO_PROBE_DIR") {
        return vec![PathBuf::from(directory).join(if cfg!(windows) {
            "deno.exe"
        } else {
            "deno"
        })];
    }
    if cfg!(windows) {
        let profile = std::env::var_os("USERPROFILE")
            .map(PathBuf::from)
            .unwrap_or_default();
        let local = std::env::var_os("LOCALAPPDATA")
            .map(PathBuf::from)
            .unwrap_or_default();
        return vec![
            profile.join(".deno").join("bin").join("deno.exe"),
            local.join("deno").join("bin").join("deno.exe"),
            // winget installs Deno as a portable package and links it here.
            local
                .join("Microsoft")
                .join("WinGet")
                .join("Links")
                .join("deno.exe"),
            PathBuf::from("C:\\Program Files\\deno\\deno.exe"),
        ];
    }
    let home = crate::app_state::home_dir().unwrap_or_default();
    vec![
        home.join(".deno").join("bin").join("deno"),
        PathBuf::from("/usr/local/bin/deno"),
        PathBuf::from("/opt/homebrew/bin/deno"),
        PathBuf::from("/usr/bin/deno"),
        PathBuf::from("/home/linuxbrew/.linuxbrew/bin/deno"),
        home.join(".local").join("bin").join("deno"),
    ]
}

fn isolated_probe() -> bool {
    #[cfg(feature = "e2e")]
    {
        std::env::var_os("ROSI_E2E_DENO_PROBE_DIR").is_some()
    }
    #[cfg(not(feature = "e2e"))]
    {
        false
    }
}

/// Probes candidates in yt-dlp's lookup order and returns the first supported
/// executable. `resolve_runtime` runs this only when no settled result exists
/// or the retained executable changed.
fn probe_supported() -> Option<PathBuf> {
    let executable_name = if cfg!(windows) { "deno.exe" } else { "deno" };
    let mut seen = HashSet::new();
    let mut candidates = search_paths();
    if !isolated_probe() {
        candidates.extend(
            std::env::split_paths(&crate::process_util::enhanced_path())
                .map(|directory| directory.join(executable_name)),
        );
    }
    candidates.retain(|path| seen.insert(crate::validation::resolve_path(path)));
    candidates.truncate(64);

    let deadline = Instant::now() + DENO_CHECK_TIMEOUT;
    for candidate in candidates {
        if !std::fs::metadata(&candidate).is_ok_and(|metadata| metadata.file_type().is_file()) {
            continue;
        }
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return None;
        }
        let timeout = remaining.min(Duration::from_secs(2));
        let mut command =
            crate::process_util::command(&candidate, &["--version".to_string()], &[], true);
        let Ok(output) = crate::process_util::run_with_timeout(&mut command, timeout, 4096, 4096)
        else {
            continue;
        };
        if !output.timed_out && output.code == Some(0) && has_supported_version(&output.stdout) {
            return Some(candidate);
        }
    }
    None
}

/// Identity used to detect a removed or replaced executable without running it
/// again. `modified` may be unavailable on some filesystems; length still
/// distinguishes most rewrites.
#[derive(PartialEq, Eq)]
struct ExecutableIdentity {
    modified: Option<std::time::SystemTime>,
    len: u64,
}

#[derive(PartialEq, Eq)]
struct RuntimeResolution {
    path: Option<PathBuf>,
    identity: Option<ExecutableIdentity>,
}

impl RuntimeResolution {
    fn new(path: Option<PathBuf>) -> Self {
        let identity = path.as_deref().and_then(executable_identity);
        Self { path, identity }
    }

    fn still_valid(&self) -> bool {
        match (&self.path, &self.identity) {
            (Some(path), Some(identity)) => executable_identity(path).as_ref() == Some(identity),
            (None, None) => true,
            _ => false,
        }
    }
}

fn executable_identity(path: &Path) -> Option<ExecutableIdentity> {
    let metadata = std::fs::metadata(path).ok()?;
    if !metadata.is_file() {
        return None;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if metadata.permissions().mode() & 0o111 == 0 {
            return None;
        }
    }
    Some(ExecutableIdentity {
        modified: metadata.modified().ok(),
        len: metadata.len(),
    })
}

/// Last settled detection. The lock is held across an on-demand probe so
/// concurrent request workers share one bounded scan.
static RUNTIME: Mutex<Option<RuntimeResolution>> = Mutex::new(None);

fn resolve_runtime(cache: &mut Option<RuntimeResolution>, force: bool) -> Option<PathBuf> {
    if let Some(resolution) = cache
        .as_ref()
        .filter(|resolution| !force && resolution.still_valid())
    {
        return resolution.path.clone();
    }
    let resolution = RuntimeResolution::new(probe_supported());
    let path = resolution.path.clone();
    *cache = Some(resolution);
    path
}

fn refresh_runtime() -> Option<PathBuf> {
    let Ok(mut cache) = RUNTIME.lock() else {
        return None;
    };
    resolve_runtime(&mut cache, true)
}

/// The exact executable yt-dlp must use for `deno`. The first request, and a
/// request after the retained file was removed or replaced, runs the bounded
/// probe here; every caller is a blocking download or discovery worker, never
/// the coordinator or session owner. A settled result is reused without a
/// process.
pub fn runtime_path_for_command() -> Option<PathBuf> {
    // The Flatpak sandbox cannot run a host Deno; its bundled Node stays the
    // only added runtime.
    if crate::platform::flatpak() {
        return None;
    }
    let Ok(mut cache) = RUNTIME.lock() else {
        return None;
    };
    resolve_runtime(&mut cache, false)
}

fn numeric_part(part: Option<&str>) -> Option<u64> {
    let part = part?;
    if part.is_empty() || !part.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    part.parse().ok()
}

/// Reads `deno X.Y.Z[-pre][+build]` from the first line of `deno --version`.
/// Returns the numeric core and whether a prerelease tag follows it. Build
/// metadata does not affect precedence, so it is dropped, as in semver.
fn parse_version_line(stdout: &str) -> Option<((u64, u64, u64), bool)> {
    let line = stdout.lines().next()?;
    let mut words = line.split_whitespace();
    if !words.next()?.eq_ignore_ascii_case("deno") {
        return None;
    }
    let version = words.next()?.split('+').next()?;
    let (core, prerelease) = match version.split_once('-') {
        Some((core, tag)) if !tag.is_empty() => (core, true),
        Some(_) => return None,
        None => (version, false),
    };
    let mut parts = core.split('.');
    let numbers = (
        numeric_part(parts.next())?,
        numeric_part(parts.next())?,
        numeric_part(parts.next())?,
    );
    parts.next().is_none().then_some((numbers, prerelease))
}

/// True when the first line is a Deno at or above `MIN_DENO_VERSION`. A
/// prerelease of the minimum itself sorts before it, as in semver.
fn has_supported_version(stdout: &str) -> bool {
    match parse_version_line(stdout) {
        Some((version, prerelease)) => {
            version > MIN_DENO_VERSION || (version == MIN_DENO_VERSION && !prerelease)
        }
        None => false,
    }
}

#[tauri::command]
pub async fn check_deno_installed() -> bool {
    tauri::async_runtime::spawn_blocking(|| refresh_runtime().is_some())
        .await
        .unwrap_or(false)
}

#[derive(Default, Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[cfg_attr(test, ts(optional_fields = nullable))]
pub struct InstallResult {
    #[serde(skip_serializing_if = "Option::is_none")]
    success: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    cancelled: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    output: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
}

// winget.exe in WindowsApps is an app execution alias (a zero-byte reparse
// point) that can fail to resolve, so existence is checked without following it.
fn accepts_installer(path: &Path) -> bool {
    if cfg!(windows) {
        std::fs::symlink_metadata(path).is_ok()
    } else {
        // Homebrew's `brew` is a symlink into the Homebrew checkout.
        std::fs::metadata(path).is_ok_and(|metadata| metadata.file_type().is_file())
    }
}

fn installer_program(name: &str, fixed: Vec<PathBuf>) -> Option<PathBuf> {
    #[cfg(feature = "e2e")]
    if let Some(directory) = std::env::var_os("ROSI_E2E_DENO_INSTALLER_DIR") {
        let path = PathBuf::from(directory).join(name);
        return accepts_installer(&path).then_some(path);
    }
    let search_path = crate::process_util::enhanced_path();
    let from_path = std::env::split_paths(&search_path).map(|directory| directory.join(name));
    fixed
        .into_iter()
        .chain(from_path)
        .find(|path| accepts_installer(path))
}

fn installer() -> Option<(PathBuf, Vec<String>, &'static str)> {
    if cfg!(windows) {
        let fixed = std::env::var_os("LOCALAPPDATA")
            .map(|local| {
                PathBuf::from(local)
                    .join("Microsoft")
                    .join("WindowsApps")
                    .join("winget.exe")
            })
            .into_iter()
            .collect();
        let program = installer_program("winget.exe", fixed)?;
        let args = [
            "install",
            "--exact",
            "--id",
            "DenoLand.Deno",
            "--source",
            "winget",
            "--accept-package-agreements",
            "--accept-source-agreements",
            "--silent",
        ]
        .iter()
        .map(|arg| arg.to_string())
        .collect();
        return Some((program, args, "winget"));
    }
    if cfg!(target_os = "macos") {
        let fixed = vec![
            PathBuf::from("/opt/homebrew/bin/brew"),
            PathBuf::from("/usr/local/bin/brew"),
        ];
        let program = installer_program("brew", fixed)?;
        return Some((
            program,
            vec!["install".to_string(), "deno".to_string()],
            "Homebrew",
        ));
    }
    None
}

fn install(app: tauri::AppHandle) -> InstallResult {
    if !cfg!(any(windows, target_os = "macos")) {
        return InstallResult {
            success: Some(false),
            error: Some("Automatic Deno installation is unavailable on this platform. Use the official installation instructions at https://docs.deno.com/runtime/getting_started/installation/.".to_string()),
            ..InstallResult::default()
        };
    }
    // Resolved before the confirm dialog so a missing package manager fails
    // without prompting the user for something that cannot run.
    let Some((program, args, manager)) = installer() else {
        let message = if cfg!(windows) {
            "winget was not found, so Deno cannot be installed automatically. Install Deno with the official instructions, then restart ROSI."
        } else {
            "Homebrew was not found, so Deno cannot be installed automatically. Install Deno with the official instructions, then restart ROSI."
        };
        crate::logging::warn(message);
        return InstallResult {
            success: Some(false),
            error: Some(message.to_string()),
            ..InstallResult::default()
        };
    };
    let mut dialog = app
        .dialog()
        .message(format!(
            "This will install Deno with {manager}. Do you want to continue?"
        ))
        .kind(MessageDialogKind::Warning)
        .buttons(MessageDialogButtons::OkCancelCustom(
            "Install".to_string(),
            "Cancel".to_string(),
        ));
    if let Some(window) = crate::app_state::main_window() {
        dialog = dialog.parent(&window);
    }
    // The E2E suite runs its own dummy package manager inside the temporary
    // profile. Never grant an unattended install to a system package manager.
    #[cfg(all(feature = "e2e", target_os = "macos"))]
    let fixture = crate::app_state::data_dir()
        .parent()
        .is_some_and(|profile| {
            program == profile.join("deno-installer-empty/brew")
                && program.symlink_metadata().is_ok_and(|meta| meta.is_file())
        });
    #[cfg(not(all(feature = "e2e", target_os = "macos")))]
    let fixture = false;
    if !fixture && !dialog.blocking_show() {
        return InstallResult {
            cancelled: Some(true),
            ..InstallResult::default()
        };
    }
    // From here until the package manager exits, shutdown waits. The flag is
    // set before the shutdown check: either shutdown sees the flag and waits,
    // or this sees the shutdown and never starts the package manager.
    let _installer = InstallerProcess::begin();
    if crate::window::shutdown_started() {
        return InstallResult {
            cancelled: Some(true),
            ..InstallResult::default()
        };
    }
    // Homebrew's automatic `brew update` can take minutes on its own; skip it
    // so the install is not killed part way through.
    let mut command =
        crate::process_util::command(program, &args, &[("HOMEBREW_NO_AUTO_UPDATE", "1")], true);
    match crate::process_util::run_with_timeout(
        &mut command,
        DENO_INSTALL_TIMEOUT,
        MAX_OUTPUT_BUFFER,
        MAX_ERROR_BUFFER,
    ) {
        Ok(output) if output.timed_out => InstallResult {
            success: Some(false),
            error: Some("Installation timed out after 10 minutes".to_string()),
            ..InstallResult::default()
        },
        Ok(output) if output.code == Some(0) => {
            // winget links a portable package under WinGet\Links and Homebrew
            // can replace a symlink target, so discard the pre-install result
            // and retain the executable the new installation provides.
            if refresh_runtime().is_none() {
                // A new package-manager link can take time to appear. Do not
                // let this failed probe suppress the next on-demand check.
                if let Ok(mut cache) = RUNTIME.lock() {
                    if cache.as_ref().is_some_and(|runtime| runtime.path.is_none()) {
                        *cache = None;
                    }
                }
                return InstallResult {
                    success: Some(false),
                    error: Some(format!(
                        "{manager} finished, but ROSI could not verify Deno 2.3.0 or later. Check the installation and restart ROSI."
                    )),
                    ..InstallResult::default()
                };
            }
            InstallResult {
                success: Some(true),
                output: Some(output.stdout),
                ..InstallResult::default()
            }
        }
        Ok(output) => InstallResult {
            success: Some(false),
            error: Some(if output.stderr.is_empty() {
                output.stdout
            } else {
                output.stderr
            }),
            ..InstallResult::default()
        },
        Err(error) => {
            crate::logging::error(&format!("Deno install error: {error}"));
            InstallResult {
                success: Some(false),
                error: Some(error.to_string()),
                ..InstallResult::default()
            }
        }
    }
}

/// Set while an install runs. A second request is refused, so two package
/// manager processes never install Deno at the same time.
static INSTALL_RUNNING: AtomicBool = AtomicBool::new(false);

/// Holds the install slot until the install ends, however it ends.
struct InstallSlot;

impl InstallSlot {
    fn acquire() -> Option<Self> {
        INSTALL_RUNNING
            .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
            .ok()
            .map(|_| Self)
    }
}

impl Drop for InstallSlot {
    fn drop(&mut self) {
        INSTALL_RUNNING.store(false, Ordering::SeqCst);
    }
}

/// True while an install holds the slot, from the request until it ends. That
/// includes the confirm dialog, so the window close flow sees it too.
pub fn install_running() -> bool {
    INSTALL_RUNNING.load(Ordering::SeqCst)
}

/// Set from the confirmed dialog until the package manager process exits.
static INSTALLER_PROCESS: AtomicBool = AtomicBool::new(false);

struct InstallerProcess;

impl InstallerProcess {
    fn begin() -> Self {
        INSTALLER_PROCESS.store(true, Ordering::SeqCst);
        Self
    }
}

impl Drop for InstallerProcess {
    fn drop(&mut self) {
        INSTALLER_PROCESS.store(false, Ordering::SeqCst);
    }
}

/// True only while the package manager may be running. Unlike
/// `install_running`, this excludes the confirm dialog, which has no timeout,
/// so a wait on it is bounded by the install timeout.
pub fn installer_process_running() -> bool {
    INSTALLER_PROCESS.load(Ordering::SeqCst)
}

#[tauri::command]
pub async fn install_deno(app: tauri::AppHandle) -> InstallResult {
    // Taken before the confirm dialog, so a second request cannot open a second
    // dialog or start a second installer.
    let Some(slot) = InstallSlot::acquire() else {
        return InstallResult {
            success: Some(false),
            error: Some("A Deno install is already running.".to_string()),
            ..InstallResult::default()
        };
    };
    tauri::async_runtime::spawn_blocking(move || {
        let _slot = slot;
        install(app)
    })
    .await
    .unwrap_or_else(|error| InstallResult {
        success: Some(false),
        error: Some(error.to_string()),
        ..InstallResult::default()
    })
}
