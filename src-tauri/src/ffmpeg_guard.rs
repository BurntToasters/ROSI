//! Per-operation launchers that force yt-dlp's FFmpeg tools to read local
//! inputs only. yt-dlp's postprocessor argument hooks do not cover its direct
//! ffprobe calls, so each invocation is routed through this process entry.

use serde::{Deserialize, Serialize};
#[cfg(windows)]
use std::collections::BTreeMap;
use std::ffi::{OsStr, OsString};
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::Stdio;
#[cfg(windows)]
use std::sync::atomic::{AtomicBool, Ordering};
#[cfg(windows)]
use std::sync::Mutex;
use std::time::{Duration, SystemTime};

const CONFIG_FILE: &str = "launcher.json";
const CONFIG_LIMIT: u64 = 16 * 1024;
const PATH_LIMIT: usize = 32 * 1024;
const LOCAL_PROTOCOLS: &str = "file,pipe";
const LAUNCHER_PREFIX: &str = "rosi-media-tools-";
// Longer than any single operation, so a live launcher is never old enough.
const STALE_LAUNCHER_AGE: Duration = Duration::from_secs(24 * 60 * 60);

#[derive(Debug, Serialize, Deserialize)]
struct LauncherConfig {
    version: u8,
    ffmpeg: Option<PathBuf>,
    ffprobe: Option<PathBuf>,
    /// E2E builds only: where each ffprobe call's arguments are appended.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    probe_log: Option<PathBuf>,
}

/// E2E-only study hooks (`ROSI_E2E_FFPROBE`): `absent` hides ffprobe from
/// yt-dlp, `log:<path>` records every ffprobe call. Production ignores both.
#[cfg(feature = "e2e")]
fn e2e_ffprobe_mode() -> Option<String> {
    std::env::var("ROSI_E2E_FFPROBE").ok()
}

#[cfg(not(feature = "e2e"))]
fn e2e_ffprobe_mode() -> Option<String> {
    None
}

/// Where launchers live. Windows uses the local (non-roaming) app data folder:
/// it is on the same volume as a per-user install, so the launcher is a hard
/// link rather than a full copy of ROSI, and a synced profile never copies it.
fn launcher_root() -> Result<PathBuf, String> {
    #[cfg(windows)]
    {
        let root = windows_launcher_root();
        if fs::create_dir_all(&root).is_ok() {
            return Ok(root);
        }
    }
    crate::process_util::executable_temp_dir()
}

#[cfg(windows)]
fn windows_launcher_root() -> PathBuf {
    crate::app_state::local_data_dir().join("media-tools")
}

/// Folders a launcher may have been created in, with the age a directory must
/// reach before the sweep removes it. Nothing is created here.
fn existing_launcher_roots() -> Vec<(PathBuf, Duration)> {
    let mut roots = Vec::new();
    #[cfg(windows)]
    {
        // Every unregistered directory here is from an earlier run. Earlier
        // versions used the roaming folder, so it is still swept by age.
        roots.push((windows_launcher_root(), Duration::ZERO));
        roots.push((
            crate::app_state::data_dir().join("media-tools"),
            STALE_LAUNCHER_AGE,
        ));
    }
    if let Ok(root) = crate::process_util::executable_temp_dir() {
        roots.push((root, STALE_LAUNCHER_AGE));
    }
    roots
}

/// Removes launcher directories left by a crash or force quit. Only a real
/// directory with the exact launcher name, owned by this user, not in use by
/// this run and old enough for its root, is removed. Runs on a startup thread.
pub fn sweep_stale_launchers() {
    let now = SystemTime::now();
    for (root, min_age) in existing_launcher_roots() {
        let entries = match fs::read_dir(&root) {
            Ok(entries) => entries,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => continue,
            Err(error) => {
                crate::logging::warn(&format!(
                    "Could not list media-tool launchers in {}: {error}",
                    root.display()
                ));
                continue;
            }
        };
        for entry in entries.flatten() {
            let Some(name) = entry.file_name().to_str().map(str::to_owned) else {
                continue;
            };
            if !is_launcher_dir_name(&name) {
                continue;
            }
            let path = entry.path();
            // symlink_metadata never follows links, so a link is not removed.
            let Ok(metadata) = fs::symlink_metadata(&path) else {
                continue;
            };
            let stale = metadata
                .modified()
                .ok()
                .and_then(|modified| now.duration_since(modified).ok())
                .is_some_and(|age| age > min_age);
            if !metadata.is_dir() || !stale || !owned_by_current_user(&metadata) {
                continue;
            }
            if is_live_shared_launcher(&name) {
                continue;
            }
            match fs::remove_dir_all(&path) {
                Ok(()) => crate::logging::info(&format!(
                    "Removed stale media-tool launcher {}",
                    path.display()
                )),
                Err(error) => crate::logging::warn(&format!(
                    "Could not remove stale media-tool launcher {}: {error}",
                    path.display()
                )),
            }
        }
    }
}

/// True for `rosi-media-tools-<uuid>` in the 8-4-4-4-12 hex form.
fn is_launcher_dir_name(name: &str) -> bool {
    let Some(uuid) = name.strip_prefix(LAUNCHER_PREFIX) else {
        return false;
    };
    uuid.len() == 36
        && uuid.bytes().enumerate().all(|(index, byte)| match index {
            8 | 13 | 18 | 23 => byte == b'-',
            _ => byte.is_ascii_hexdigit(),
        })
}

fn owned_by_current_user(metadata: &fs::Metadata) -> bool {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        metadata.uid() == unsafe { libc::geteuid() }
    }
    #[cfg(not(unix))]
    {
        let _ = metadata;
        true
    }
}

/// Unique local launcher paths that remain present until the owning yt-dlp
/// process and its descendants have finished.
pub struct FfmpegToolGuard {
    directory: PathBuf,
    location: PathBuf,
    /// Shared directories live for the whole run and are never removed here.
    shared: bool,
}

impl FfmpegToolGuard {
    /// Always pass yt-dlp a private tool location. An empty location suppresses
    /// independent PATH discovery; available tools receive protected aliases.
    /// If launcher setup fails, fail the operation closed.
    pub fn create(custom_ffmpeg: Option<&str>) -> Result<Self, String> {
        Self::create_inner(custom_ffmpeg, false)
    }

    #[cfg(feature = "e2e")]
    pub fn create_ffprobe_only(custom_ffmpeg: Option<&str>) -> Result<Self, String> {
        Self::create_inner(custom_ffmpeg, true)
    }

    fn create_inner(custom_ffmpeg: Option<&str>, ffprobe_only: bool) -> Result<Self, String> {
        let configured = crate::sidecars::effective_ffmpeg(custom_ffmpeg);
        let ffmpeg = if ffprobe_only {
            None
        } else {
            resolve_executable(&configured)
        };
        let ffprobe = if ffprobe_only {
            resolve_path_probe()
        } else if ffmpeg.is_some() {
            resolve_probe(&configured)
        } else {
            resolve_path_probe()
        };
        let study = e2e_ffprobe_mode();
        let ffprobe = if study.as_deref() == Some("absent") {
            None
        } else {
            ffprobe
        };
        let probe_log = study
            .as_deref()
            .and_then(|mode| mode.strip_prefix("log:"))
            .map(PathBuf::from);
        let has_tools = ffmpeg.is_some() || ffprobe.is_some();
        let root = if has_tools {
            launcher_root()?
        } else {
            std::env::temp_dir()
        };
        let executable = if has_tools {
            Some(std::env::current_exe().map_err(|error| {
                format!("Could not locate the ROSI media-tool launcher: {error}")
            })?)
        } else {
            None
        };

        let config = LauncherConfig {
            version: 1,
            ffmpeg,
            ffprobe,
            probe_log,
        };

        #[cfg(windows)]
        if let Some(executable) = executable.as_deref() {
            let directory = shared_directory(&root, executable, &config)?;
            return Ok(Self {
                location: directory.clone(),
                directory,
                shared: true,
            });
        }

        for _ in 0..32 {
            let directory = root.join(format!("{LAUNCHER_PREFIX}{}", crate::fs_util::uuid_v4()));
            match create_private_directory(&directory) {
                Ok(()) => {}
                Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => continue,
                Err(error) => {
                    return Err(format!(
                        "Could not reserve a private media-tool directory: {error}"
                    ));
                }
            }

            let result = match executable.as_deref() {
                Some(executable) => encode_config(&config)
                    .and_then(|bytes| build_launcher(&directory, executable, &config, &bytes)),
                None => Ok(()),
            };
            return match result {
                Ok(()) => Ok(Self {
                    location: directory.clone(),
                    directory,
                    shared: false,
                }),
                Err(error) => {
                    let _ = fs::remove_dir_all(&directory);
                    Err(error)
                }
            };
        }
        Err("Could not reserve a unique media-tool launcher path.".to_string())
    }

    pub fn location(&self) -> &Path {
        &self.location
    }
}

impl Drop for FfmpegToolGuard {
    fn drop(&mut self) {
        if !self.shared {
            let _ = fs::remove_dir_all(&self.directory);
        }
    }
}

/// Writes the config and the aliases into a fresh private directory.
fn build_launcher(
    directory: &Path,
    executable: &Path,
    config: &LauncherConfig,
    bytes: &[u8],
) -> Result<(), String> {
    let config_path = directory.join(CONFIG_FILE);
    write_private_config(&config_path, bytes)?;
    let ffmpeg_alias = alias_path(directory, "ffmpeg");
    install_executable_alias(executable, &config_path, &ffmpeg_alias, "ffmpeg")?;
    if config.ffprobe.is_some() {
        let ffprobe_alias = alias_path(directory, "ffprobe");
        install_executable_alias(executable, &config_path, &ffprobe_alias, "ffprobe")?;
    }
    Ok(())
}

/// One launcher directory per distinct config for the whole run, keyed by the
/// exact config bytes so different tool paths can never share.
#[cfg(windows)]
static SHARED_LAUNCHERS: Mutex<BTreeMap<Vec<u8>, PathBuf>> = Mutex::new(BTreeMap::new());

/// Lookup and creation hold the lock together, and the sweep checks the same
/// registry under it, so a directory in use is never removed.
#[cfg(windows)]
fn shared_directory(
    root: &Path,
    executable: &Path,
    config: &LauncherConfig,
) -> Result<PathBuf, String> {
    let bytes = encode_config(config)?;
    let mut registry = SHARED_LAUNCHERS
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    if let Some(directory) = registry.get(&bytes).cloned() {
        if shared_directory_intact(&directory, &bytes, config) {
            return Ok(directory);
        }
        // The old directory may still be in use by a running operation, so it
        // is not deleted here. Dropping it from the registry leaves it for the
        // startup sweep, and a fresh directory takes its place.
        registry.remove(&bytes);
    }
    for _ in 0..32 {
        let directory = root.join(format!("{LAUNCHER_PREFIX}{}", crate::fs_util::uuid_v4()));
        match create_private_directory(&directory) {
            Ok(()) => {}
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(error) => {
                return Err(format!(
                    "Could not reserve a private media-tool directory: {error}"
                ));
            }
        }
        return match build_launcher(&directory, executable, config, &bytes) {
            Ok(()) => {
                registry.insert(bytes, directory.clone());
                Ok(directory)
            }
            Err(error) => {
                let _ = fs::remove_dir_all(&directory);
                Err(error)
            }
        };
    }
    Err("Could not reserve a unique media-tool launcher path.".to_string())
}

#[cfg(windows)]
fn shared_directory_intact(directory: &Path, bytes: &[u8], config: &LauncherConfig) -> bool {
    fs::read(directory.join(CONFIG_FILE)).is_ok_and(|found| found == bytes)
        && alias_path(directory, "ffmpeg").is_file()
        && (config.ffprobe.is_none() || alias_path(directory, "ffprobe").is_file())
}

/// True when this run owns a shared launcher directory with this name.
fn is_live_shared_launcher(name: &str) -> bool {
    #[cfg(windows)]
    {
        let registry = SHARED_LAUNCHERS
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        registry
            .values()
            .any(|directory| directory.file_name().is_some_and(|found| found == name))
    }
    #[cfg(not(windows))]
    {
        let _ = name;
        false
    }
}

#[derive(Clone, Copy)]
enum ToolKind {
    Ffmpeg,
    Ffprobe,
}

/// Run before Tauri startup. Only the private FFmpeg/FFprobe alias names enter
/// this mode; an invalid/missing config fails closed instead of opening the GUI.
pub fn dispatch_from_argv() -> Option<i32> {
    let mut arguments = std::env::args_os();
    let _argv0 = PathBuf::from(arguments.next()?);
    #[cfg(unix)]
    {
        let marker = arguments.next()?;
        if marker.as_os_str() != OsStr::new("--rosi-private-media-tool") {
            return None;
        }
        let Some(config) = arguments.next() else {
            eprintln!("ROSI private media-tool invocation is incomplete.");
            return Some(1);
        };
        let Some(role) = arguments.next() else {
            eprintln!("ROSI private media-tool invocation is incomplete.");
            return Some(1);
        };
        let Some(role) = role.to_str() else {
            eprintln!("ROSI private media-tool invocation is incomplete.");
            return Some(1);
        };
        let kind = match role {
            "ffmpeg" => ToolKind::Ffmpeg,
            "ffprobe" => ToolKind::Ffprobe,
            _ => return Some(1),
        };
        let config = PathBuf::from(config);
        Some(run_tool(
            &config,
            config.parent().unwrap_or_else(|| Path::new(".")),
            kind,
            arguments.collect(),
        ))
    }
    #[cfg(windows)]
    {
        // argv[0] is caller-supplied (it can be a bare or relative name), so
        // the alias is identified by this process's own image path instead.
        let exe = std::env::current_exe().ok()?;
        let name = exe.file_name()?.to_str()?.to_ascii_lowercase();
        let stem = name.strip_suffix(".exe").unwrap_or(&name);
        let kind = match stem {
            "ffmpeg" => ToolKind::Ffmpeg,
            "ffprobe" => ToolKind::Ffprobe,
            _ => return None,
        };
        let directory = exe.parent()?;
        Some(run_tool(
            &directory.join(CONFIG_FILE),
            directory,
            kind,
            arguments.collect(),
        ))
    }
    #[cfg(not(any(unix, windows)))]
    {
        let _ = (_argv0, arguments);
        None
    }
}

fn run_tool(config_path: &Path, directory: &Path, kind: ToolKind, arguments: Vec<OsString>) -> i32 {
    let config = match read_private_config(config_path, directory) {
        Ok(config) => config,
        Err(error) => {
            eprintln!("ROSI media-tool launcher refused to start: {error}");
            return 1;
        }
    };
    let (executable, arguments) = match kind {
        ToolKind::Ffmpeg => {
            let Some(executable) = config.ffmpeg else {
                eprintln!("ROSI media-tool launcher has no configured ffmpeg.");
                return 1;
            };
            (executable, restrict_ffmpeg_arguments(arguments))
        }
        ToolKind::Ffprobe => {
            let Some(executable) = config.ffprobe else {
                eprintln!("ROSI media-tool launcher has no configured ffprobe.");
                return 1;
            };
            if let Some(log) = config.probe_log.as_deref() {
                record_probe_call(log, &arguments);
            }
            (executable, restrict_ffprobe_arguments(arguments))
        }
    };

    // The forwarded process inherits only ROSI's existing environment
    // allowlist. In particular, yt-dlp's HTTP proxy variables and other
    // environment overrides do not reach FFmpeg or ffprobe.
    let mut command = crate::process_util::command(&executable, &[], &[], false);
    command.args(arguments);
    command
        .stdin(Stdio::inherit())
        .stdout(Stdio::inherit())
        .stderr(Stdio::inherit());
    match crate::process_util::spawn(&mut command) {
        Ok(child) => match child.wait() {
            Ok(status) => status.code().unwrap_or(1),
            Err(error) => {
                eprintln!(
                    "ROSI media-tool launcher could not wait for the configured tool: {error}"
                );
                1
            }
        },
        Err(error) => {
            eprintln!("ROSI media-tool launcher could not start the configured tool: {error}");
            1
        }
    }
}

/// Appends one JSON line with the call's arguments. Best effort: a failed
/// write never changes the call.
fn record_probe_call(log: &Path, arguments: &[OsString]) {
    let line = serde_json::json!({
        "args": arguments.iter().map(|a| a.to_string_lossy()).collect::<Vec<_>>(),
    });
    if let Ok(mut file) = OpenOptions::new().create(true).append(true).open(log) {
        let _ = writeln!(file, "{line}");
    }
}

fn restrict_ffmpeg_arguments(arguments: Vec<OsString>) -> Vec<OsString> {
    let arguments = without_protocol_whitelist(arguments);
    let mut guarded = Vec::with_capacity(arguments.len() + 4);
    for argument in arguments {
        if argument == OsStr::new("-i") {
            guarded.push(OsString::from("-protocol_whitelist"));
            guarded.push(OsString::from(LOCAL_PROTOCOLS));
        }
        guarded.push(argument);
    }
    guarded
}

fn restrict_ffprobe_arguments(arguments: Vec<OsString>) -> Vec<OsString> {
    let arguments = without_protocol_whitelist(arguments);
    let mut guarded = Vec::with_capacity(arguments.len() + 2);
    guarded.push(OsString::from("-protocol_whitelist"));
    guarded.push(OsString::from(LOCAL_PROTOCOLS));
    guarded.extend(arguments);
    guarded
}

/// Remove every caller-supplied whitelist before inserting ROSI's restriction,
/// so a later argument cannot widen the protocols for an input.
fn without_protocol_whitelist(arguments: Vec<OsString>) -> Vec<OsString> {
    let mut guarded = Vec::with_capacity(arguments.len());
    let mut index = 0;
    while index < arguments.len() {
        let argument = arguments[index].to_string_lossy();
        if argument == "-protocol_whitelist" {
            index = (index + 2).min(arguments.len());
            continue;
        }
        if argument.starts_with("-protocol_whitelist=")
            || argument.starts_with("-protocol_whitelist:")
        {
            index += 1;
            continue;
        }
        guarded.push(arguments[index].clone());
        index += 1;
    }
    guarded
}

fn alias_name(tool: &str) -> String {
    format!("{tool}{}", std::env::consts::EXE_SUFFIX)
}

fn alias_path(directory: &Path, tool: &str) -> PathBuf {
    directory.join(alias_name(tool))
}

/// Created owner-only in one step, so no other user sees it at 0755 first.
fn create_private_directory(path: &Path) -> std::io::Result<()> {
    crate::fs_util::private_dir_builder().create(path)
}

fn encode_config(config: &LauncherConfig) -> Result<Vec<u8>, String> {
    serde_json::to_vec(config)
        .map_err(|error| format!("Could not encode media-tool config: {error}"))
}

fn write_private_config(path: &Path, bytes: &[u8]) -> Result<(), String> {
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options
        .open(path)
        .map_err(|error| format!("Could not create private media-tool config: {error}"))?;
    file.write_all(bytes)
        .and_then(|()| file.sync_all())
        .map_err(|error| format!("Could not write private media-tool config: {error}"))
}

fn install_executable_alias(
    source: &Path,
    config: &Path,
    destination: &Path,
    tool: &str,
) -> Result<(), String> {
    #[cfg(unix)]
    {
        let source = source
            .to_str()
            .ok_or_else(|| "ROSI executable path is not UTF-8.".to_string())?;
        let config = config
            .to_str()
            .ok_or_else(|| "Media-tool config path is not UTF-8.".to_string())?;
        let mut script = String::from("#!/bin/sh\n");
        for (name, value) in loader_environment() {
            // A loader path ROSI does not have must not be inherited from the
            // caller (a PyInstaller parent sets these for its own children). A
            // value that is not UTF-8 cannot be written here, so it is unset too.
            match value.as_ref().and_then(|value| value.to_str()) {
                Some(value) => {
                    script.push_str(name);
                    script.push('=');
                    script.push_str(&shell_quote(value));
                    script.push_str("; export ");
                    script.push_str(name);
                    script.push('\n');
                }
                None => {
                    script.push_str("unset ");
                    script.push_str(name);
                    script.push('\n');
                }
            }
        }
        script.push_str("exec ");
        script.push_str(&shell_quote(source));
        script.push_str(" --rosi-private-media-tool ");
        script.push_str(&shell_quote(config));
        script.push(' ');
        script.push_str(tool);
        script.push_str(" \"$@\"\n");

        let mut options = OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o700);
        }
        let mut file = options
            .open(destination)
            .map_err(|error| format!("Could not create protected media-tool launcher: {error}"))?;
        file.write_all(script.as_bytes())
            .and_then(|()| file.sync_all())
            .map_err(|error| format!("Could not write protected media-tool launcher: {error}"))?;
        Ok(())
    }
    #[cfg(windows)]
    {
        let _ = (config, tool);
        match fs::hard_link(source, destination) {
            Ok(()) => return Ok(()),
            Err(error) => {
                // Once per run: the copy below is tens of MB, so say why.
                static LOGGED: AtomicBool = AtomicBool::new(false);
                if !LOGGED.swap(true, Ordering::Relaxed) {
                    crate::logging::warn(&format!(
                        "Could not hard-link the media-tool launcher ({error}); copying ROSI instead."
                    ));
                }
            }
        }
        fs::copy(source, destination)
            .map(|_| ())
            .map_err(|error| format!("Could not install a protected media-tool launcher: {error}"))
    }
    #[cfg(not(any(unix, windows)))]
    {
        let _ = (source, config, destination, tool);
        Err("Protected media-tool launchers are unavailable on this platform.".into())
    }
}

#[cfg(unix)]
fn shell_quote(value: &str) -> String {
    format!("'{}'", value.replace('\'', "'\\''"))
}

/// Every loader variable the wrapper controls, with ROSI's value or None when
/// ROSI does not have it.
#[cfg(unix)]
fn loader_environment() -> Vec<(&'static str, Option<OsString>)> {
    #[cfg(target_os = "linux")]
    const NAMES: &[&str] = &["LD_LIBRARY_PATH"];
    #[cfg(target_os = "macos")]
    const NAMES: &[&str] = &[
        "DYLD_FRAMEWORK_PATH",
        "DYLD_LIBRARY_PATH",
        "DYLD_FALLBACK_FRAMEWORK_PATH",
        "DYLD_FALLBACK_LIBRARY_PATH",
    ];
    NAMES
        .iter()
        .map(|name| (*name, std::env::var_os(name)))
        .collect()
}

fn read_private_config(path: &Path, directory: &Path) -> Result<LauncherConfig, String> {
    let directory_metadata = fs::symlink_metadata(directory)
        .map_err(|error| format!("private launcher directory is unavailable: {error}"))?;
    if !directory_metadata.is_dir() || directory_metadata.file_type().is_symlink() {
        return Err("private launcher directory is not a real directory".into());
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if directory_metadata.mode() & 0o077 != 0
            || directory_metadata.uid() != unsafe { libc::geteuid() }
        {
            return Err("private launcher directory permissions are unsafe".into());
        }
    }

    // Checked through the handle that is read, so a link swapped in after a
    // path check cannot redirect the read (O_NOFOLLOW refuses a final link).
    #[cfg(not(unix))]
    {
        let link = fs::symlink_metadata(path)
            .map_err(|error| format!("private launcher config is unavailable: {error}"))?;
        if link.file_type().is_symlink() {
            return Err("private launcher config is not a bounded regular file".into());
        }
    }
    let file = open_private_config(path)
        .map_err(|error| format!("private launcher config is unavailable: {error}"))?;
    let metadata = file
        .metadata()
        .map_err(|error| format!("private launcher config is unavailable: {error}"))?;
    if !metadata.is_file() || metadata.len() > CONFIG_LIMIT {
        return Err("private launcher config is not a bounded regular file".into());
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if metadata.mode() & 0o077 != 0 || metadata.uid() != unsafe { libc::geteuid() } {
            return Err("private launcher config permissions are unsafe".into());
        }
    }

    let mut bytes = Vec::with_capacity(metadata.len() as usize);
    file.take(CONFIG_LIMIT + 1)
        .read_to_end(&mut bytes)
        .map_err(|error| format!("Could not read private launcher config: {error}"))?;
    if bytes.len() as u64 > CONFIG_LIMIT {
        return Err("private launcher config exceeds its size limit".into());
    }
    let config: LauncherConfig = serde_json::from_slice(&bytes)
        .map_err(|error| format!("Private launcher config is invalid: {error}"))?;
    if config.version != 1 {
        return Err("private launcher config version is unsupported".into());
    }
    if let Some(path) = config.ffmpeg.as_ref() {
        validate_tool_path(path)?;
    }
    if let Some(path) = config.ffprobe.as_ref() {
        validate_tool_path(path)?;
    }
    Ok(config)
}

/// Opens the config for reading without following a link at its final
/// component. Unix only: Windows has no O_NOFOLLOW, and its path check runs first.
fn open_private_config(path: &Path) -> std::io::Result<File> {
    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW);
    }
    options.open(path)
}

fn validate_tool_path(path: &Path) -> Result<(), String> {
    if path.as_os_str().len() > PATH_LIMIT || !path.is_absolute() {
        return Err("configured media-tool path is outside the allowed bounds".into());
    }
    let metadata = fs::metadata(path)
        .map_err(|error| format!("configured media tool is unavailable: {error}"))?;
    if !metadata.is_file() {
        return Err("configured media tool is not a regular file".into());
    }
    Ok(())
}

fn resolve_executable(path: &Path) -> Option<PathBuf> {
    if is_bare_name(path) {
        return crate::sidecars::resolve_from_path(path.as_os_str());
    }
    path.canonicalize()
        .ok()
        .filter(|candidate| candidate.is_file())
}

pub(crate) fn resolve_probe(ffmpeg: &Path) -> Option<PathBuf> {
    let executable = resolve_executable(ffmpeg)?;
    let selected = if is_bare_name(ffmpeg) {
        &executable
    } else {
        ffmpeg
    };
    let name = selected.file_name()?.to_string_lossy().to_ascii_lowercase();
    let probe_name = match name.as_str() {
        "ffmpeg" => Some("ffprobe".to_string()),
        "ffmpeg.exe" => Some("ffprobe.exe".to_string()),
        _ => name
            .strip_prefix("rosi-ffmpeg")
            .map(|suffix| format!("rosi-ffprobe{suffix}")),
    };
    let sibling = probe_name.and_then(|name| selected.parent().map(|parent| parent.join(name)));
    sibling
        .as_deref()
        .and_then(resolve_executable)
        .filter(|probe| probe != &executable)
        .or_else(|| {
            crate::sidecars::bundled_path(crate::sidecars::FFPROBE_SIDECAR)
                .as_deref()
                .and_then(resolve_executable)
                .filter(|probe| probe != &executable)
        })
        .or_else(|| resolve_path_probe().filter(|probe| probe != &executable))
}

fn resolve_path_probe() -> Option<PathBuf> {
    crate::sidecars::resolve_from_path(OsStr::new(&format!(
        "ffprobe{}",
        std::env::consts::EXE_SUFFIX
    )))
}

fn is_bare_name(path: &Path) -> bool {
    path.components().count() == 1 && path.file_name().is_some()
}

#[cfg(test)]
mod audit4_tests {
    use super::*;

    #[test]
    fn probe_uses_the_selected_sibling_and_never_ffmpeg() {
        let root = std::env::temp_dir().join(crate::fs_util::uuid_v4());
        fs::create_dir(&root).unwrap();
        let ffmpeg = root.join(format!("FFMPEG{}", std::env::consts::EXE_SUFFIX));
        let ffprobe = root.join(format!("ffprobe{}", std::env::consts::EXE_SUFFIX));
        fs::write(&ffmpeg, "ffmpeg fixture").unwrap();
        fs::write(&ffprobe, "ffprobe fixture").unwrap();
        assert_eq!(
            resolve_probe(&ffmpeg),
            Some(ffprobe.canonicalize().unwrap())
        );
        #[cfg(unix)]
        {
            let lexical = root.join("ffmpeg");
            // A separate directory avoids case-insensitive filesystem aliases.
            let selected = root.join("selected");
            fs::create_dir(&selected).unwrap();
            std::os::unix::fs::symlink(&ffmpeg, selected.join("ffmpeg")).unwrap();
            std::os::unix::fs::symlink(&ffmpeg, selected.join("ffprobe")).unwrap();
            assert_ne!(
                resolve_probe(&selected.join("ffmpeg")),
                Some(ffmpeg.canonicalize().unwrap())
            );
            let _ = lexical;
        }
        fs::remove_dir_all(root).unwrap();
    }
}
