//! Scratch-entry hygiene for the download folder. A crash, force quit or
//! reboot can leave ROSI staging entries behind. Startup sweeps stale ones
//! without following symlinks, and Windows hides new entries.

use std::collections::{BTreeMap, HashSet};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

#[cfg(windows)]
use crate::fs_util::win32_path;

const STALE_AFTER: Duration = Duration::from_secs(24 * 60 * 60);
const MAX_BOOKKEEPING_BYTES: u64 = 64 * 1024;
const RECOVERY_ATTEMPTS: u32 = 100;
const MAX_SWEEP_FOLDERS: usize = 32;
/// Cap on recovery records. Reaching it only stops new records from being
/// written; `reserve_download_stage` logs and proceeds unregistered so retained
/// stages can never block downloads.
const MAX_REGISTERED_STAGES: usize = 32;
const MAX_RECOVERY_RECORD_BYTES: u64 = 4096;
/// A record whose download folder is absent may belong to a drive that is only
/// unplugged or offline, so it is kept until it has gone unmodified this long.
const RECOVERY_RECORD_RETENTION: Duration = Duration::from_secs(30 * 24 * 60 * 60);
const RECOVERY_RECORD_DIRECTORY: &str = "staging-recovery";
const STAGING_PREFIXES: [&str; 5] = [
    ".rosi-download-",
    ".rosi-convert-",
    ".rosi-retire-",
    ".rosi-source-retire-",
    ".rosi-caption-publish-",
];

/// Sweep stale staging entries from the configured download folder. Runs on a
/// background thread at startup; a session that is already running is skipped.
pub fn sweep_orphans_on_startup() {
    sweep_registered_stages();
    for folder in sweep_folders() {
        if let Err(error) = sweep_download_folder(&folder) {
            crate::logging::warn(&format!(
                "Could not sweep staging entries in {}: {error}",
                folder.display()
            ));
        }
    }
}

struct RegisteredStage {
    directory: PathBuf,
    marker: PathBuf,
    parent_identity: Option<String>,
}

/// A mount point can still exist when the download volume is unplugged.
/// The identity only authorizes early retirement of a missing-stage marker.
/// When the stage itself returns, its registration still works after remount.
fn folder_identity(folder: &Path) -> Option<String> {
    let identity = file_identity(folder)?;
    #[cfg(unix)]
    return Some(format!("{}:{}", identity.device, identity.inode));
    #[cfg(windows)]
    return Some(format!("{}:{}", identity.volume, identity.index));
    #[cfg(not(any(unix, windows)))]
    None
}

fn recovery_record_directory() -> Result<PathBuf, String> {
    let directory = crate::app_state::data_dir().join(RECOVERY_RECORD_DIRECTORY);
    match create_private_dir(&directory) {
        Ok(()) => {}
        Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {}
        Err(error) => return Err(error.to_string()),
    }
    let metadata = std::fs::symlink_metadata(&directory).map_err(|error| error.to_string())?;
    if !metadata.file_type().is_dir() {
        return Err(format!(
            "Recovery records are not a directory: {}",
            directory.display()
        ));
    }
    hide_on_windows(&directory);
    Ok(directory)
}

fn recovery_record_name(name: &str) -> bool {
    name.strip_prefix(".rosi-stage-")
        .and_then(|name| name.strip_suffix(".json"))
        .is_some_and(is_uuid_like)
}

fn register_recovery_stage(directory: &Path) -> Result<PathBuf, String> {
    if !directory
        .file_name()
        .and_then(|name| name.to_str())
        .is_some_and(|name| {
            name.strip_prefix(".rosi-download-")
                .is_some_and(is_uuid_like)
        })
    {
        return Err("Invalid private download staging name.".to_string());
    }
    let stage_path = directory
        .to_str()
        .ok_or_else(|| "Download staging path is not valid Unicode.".to_string())?;
    let record_directory = recovery_record_directory()?;
    let records = std::fs::read_dir(&record_directory).map_err(|error| error.to_string())?;
    let mut observed_records = 0;
    let mut record_count = 0;
    for entry in records.flatten().take(MAX_REGISTERED_STAGES * 2 + 1) {
        observed_records += 1;
        if observed_records > MAX_REGISTERED_STAGES * 2 {
            return Err("Too many staging recovery records need cleanup.".to_string());
        }
        if entry.file_name().to_str().is_some_and(recovery_record_name) {
            record_count += 1;
        }
    }
    if record_count >= MAX_REGISTERED_STAGES {
        return Err("Too many download locations are awaiting recovery.".to_string());
    }
    let marker = record_directory.join(format!(".rosi-stage-{}.json", crate::fs_util::uuid_v4()));
    let record = serde_json::json!({
        "version": 1,
        "stagePath": stage_path,
        "parentIdentity": directory.parent().and_then(folder_identity),
    });
    let bytes = serde_json::to_vec(&record).map_err(|error| error.to_string())?;
    if bytes.len() as u64 > MAX_RECOVERY_RECORD_BYTES {
        return Err("The staging recovery path is too long to record safely.".to_string());
    }
    crate::fs_util::atomic_write(&marker, &bytes)?;
    hide_on_windows(&marker);
    Ok(marker)
}

fn registered_stages() -> Result<Vec<RegisteredStage>, String> {
    let record_directory = recovery_record_directory()?;
    let entries = std::fs::read_dir(&record_directory).map_err(|error| error.to_string())?;
    let mut stages = Vec::new();
    for entry in entries.flatten().take(MAX_REGISTERED_STAGES * 2) {
        if stages.len() >= MAX_REGISTERED_STAGES {
            crate::logging::warn("More staging recovery records exist than the startup limit.");
            break;
        }
        let marker = entry.path();
        let Some(name) = entry.file_name().to_str().map(str::to_owned) else {
            continue;
        };
        if !recovery_record_name(&name) {
            continue;
        }
        let Ok(metadata) = std::fs::symlink_metadata(&marker) else {
            continue;
        };
        if !metadata.file_type().is_file() {
            crate::logging::warn(&format!(
                "Ignoring invalid staging recovery record {}",
                marker.display()
            ));
            continue;
        }
        // Empty and oversized files are ROSI records that can never be parsed.
        if metadata.len() == 0 || metadata.len() > MAX_RECOVERY_RECORD_BYTES {
            discard_unrecoverable_record(&marker, "empty or oversized");
            continue;
        }
        let Ok(file) = std::fs::File::open(&marker) else {
            continue;
        };
        let mut contents = Vec::new();
        // A read error can be transient (for example a sharing violation), so
        // the record is kept for the next launch.
        if file
            .take(MAX_RECOVERY_RECORD_BYTES + 1)
            .read_to_end(&mut contents)
            .is_err()
        {
            continue;
        }
        if contents.len() as u64 > MAX_RECOVERY_RECORD_BYTES {
            discard_unrecoverable_record(&marker, "oversized");
            continue;
        }
        let Ok(record) = serde_json::from_slice::<serde_json::Value>(&contents) else {
            discard_unrecoverable_record(&marker, "unreadable JSON");
            continue;
        };
        match record.get("version").and_then(serde_json::Value::as_u64) {
            Some(1) => {}
            // A newer ROSI wrote this record. Keep it intact so a downgrade
            // never deletes it.
            Some(version) if version > 1 => {
                crate::logging::warn(&format!(
                    "Keeping staging recovery record {} written by a newer version ({version})",
                    marker.display()
                ));
                continue;
            }
            _ => {
                discard_unrecoverable_record(&marker, "unsupported version");
                continue;
            }
        }
        let Some(stage_path) = record.get("stagePath").and_then(serde_json::Value::as_str) else {
            discard_unrecoverable_record(&marker, "no stage path");
            continue;
        };
        let raw_stage = PathBuf::from(stage_path);
        if !raw_stage.is_absolute() {
            discard_unrecoverable_record(&marker, "relative stage path");
            continue;
        }
        let Some(stage_name) = raw_stage.file_name().and_then(|name| name.to_str()) else {
            discard_unrecoverable_record(&marker, "invalid stage name");
            continue;
        };
        if !stage_name
            .strip_prefix(".rosi-download-")
            .is_some_and(is_uuid_like)
        {
            discard_unrecoverable_record(&marker, "invalid stage name");
            continue;
        }
        let Some(raw_parent) = raw_stage.parent().and_then(Path::to_str) else {
            discard_unrecoverable_record(&marker, "no parent folder");
            continue;
        };
        let valid_parent = match crate::validation::validate_download_path(raw_parent) {
            Ok(valid) if !valid.is_empty() => valid,
            _ => {
                // The folder may belong to a drive that is absent right now, so
                // the record is removed only after it has expired.
                if recovery_record_expired(&marker) {
                    discard_unrecoverable_record(&marker, "download folder not allowed");
                }
                continue;
            }
        };
        let directory = PathBuf::from(valid_parent).join(stage_name);
        let parent_identity = record
            .get("parentIdentity")
            .and_then(serde_json::Value::as_str)
            .map(str::to_owned);
        stages.push(RegisteredStage {
            directory,
            marker,
            parent_identity,
        });
    }
    Ok(stages)
}

fn sweep_registered_stages() {
    let stages = match registered_stages() {
        Ok(stages) => stages,
        Err(error) => {
            crate::logging::warn(&format!("Could not read staging recovery records: {error}"));
            return;
        }
    };
    for stage in stages {
        if crate::downloader::is_busy() {
            return;
        }
        let Some(folder) = stage.directory.parent() else {
            continue;
        };
        if sweep_registered_stage(folder, &stage) && !crate::downloader::is_busy() {
            remove_recovery_record(&stage.marker);
        }
    }
}

/// Recover only the directory named by this registration. A destination may
/// already contain another live download, so registration must not disable
/// the normal age check for every staging directory in that folder.
fn sweep_registered_stage(folder: &Path, stage: &RegisteredStage) -> bool {
    let directory = &stage.directory;
    match std::fs::symlink_metadata(directory) {
        Ok(metadata) if metadata.file_type().is_dir() => {}
        Ok(_) => return false,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            // Legacy registrations and unreadable or replacement parents
            // are uncertain. Give them the same grace as an unplugged drive.
            return recovery_record_expired(&stage.marker)
                || stage
                    .parent_identity
                    .as_ref()
                    .is_some_and(|expected| folder_identity(folder).as_ref() == Some(expected));
        }
        Err(error) => {
            crate::logging::warn(&format!(
                "Could not inspect registered staging directory {}: {error}",
                directory.display()
            ));
            return false;
        }
    }
    if crate::downloader::is_busy() {
        return false;
    }
    sweep_staging_dir(folder, directory);
    matches!(
        std::fs::symlink_metadata(directory),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound
    )
}

/// Removes a record file. Callers have already classified the entry as a ROSI
/// record, so the size is not checked here; only non-files are refused.
fn remove_recovery_record(marker: &Path) {
    let Ok(metadata) = std::fs::symlink_metadata(marker) else {
        return;
    };
    if !metadata.file_type().is_file() {
        return;
    }
    match std::fs::remove_file(marker) {
        Ok(()) => {
            if let Some(parent) = marker.parent() {
                if let Err(error) = crate::fs_util::sync_directory(parent) {
                    crate::logging::warn(&format!(
                        "Could not sync cleared staging recovery record {}: {error}",
                        marker.display()
                    ));
                }
            }
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => crate::logging::warn(&format!(
            "Could not clear staging recovery record {}: {error}",
            marker.display()
        )),
    }
}

/// Removes a record that can never be recovered, so it cannot fill the
/// registration limit.
fn discard_unrecoverable_record(marker: &Path, reason: &str) {
    crate::logging::warn(&format!(
        "Removing unrecoverable staging recovery record {} ({reason})",
        marker.display()
    ));
    remove_recovery_record(marker);
}

/// Whether a record's marker has gone unmodified for longer than the retention
/// window. An unknown or future modification time keeps the record.
fn recovery_record_expired(marker: &Path) -> bool {
    let modified = std::fs::symlink_metadata(marker).and_then(|metadata| metadata.modified());
    let Ok(modified) = modified else {
        return false;
    };
    SystemTime::now()
        .duration_since(modified)
        .is_ok_and(|age| age > RECOVERY_RECORD_RETENTION)
}

/// The default folder plus folders that recorded activity and queued requests
/// point at. Each must still pass download-path validation; duplicates are
/// dropped and the list is capped so startup work stays bounded.
fn sweep_folders() -> Vec<PathBuf> {
    let recorded = crate::activity::recorded_output_folders()
        .into_iter()
        .chain(crate::queue::queued_output_folders());
    let mut folders: Vec<_> = configured_download_folder().into_iter().collect();
    let mut seen: HashSet<PathBuf> = folders.iter().cloned().collect();
    // Raw duplicates are skipped before validation; `seen` still drops entries
    // that differ as text but validate to the same folder.
    let mut seen_raw: HashSet<PathBuf> = HashSet::new();
    for folder in recorded {
        if folders.len() >= MAX_SWEEP_FOLDERS {
            break;
        }
        if !seen_raw.insert(folder.clone()) {
            continue;
        }
        let Some(text) = folder.to_str() else {
            continue;
        };
        let Ok(valid) = crate::validation::validate_download_path(text) else {
            continue;
        };
        if valid.is_empty() {
            continue;
        }
        let valid = PathBuf::from(valid);
        if seen.insert(valid.clone()) {
            folders.push(valid);
        }
    }
    folders
}

fn configured_download_folder() -> Option<PathBuf> {
    let configured = crate::settings::load().download_folder;
    let validated = |path: &str| {
        crate::validation::validate_download_path(path)
            .ok()
            .filter(|value| !value.is_empty())
            .map(PathBuf::from)
    };
    validated(&configured).or_else(|| validated(crate::app_state::downloads_dir().to_str()?))
}

fn sweep_download_folder(folder: &Path) -> std::io::Result<()> {
    let now = SystemTime::now();
    for entry in std::fs::read_dir(folder)?.flatten() {
        if crate::downloader::is_busy() {
            return Ok(());
        }
        let path = entry.path();
        let Some(name) = entry.file_name().to_str().map(str::to_owned) else {
            continue;
        };
        // symlink_metadata never follows links, so a link is neither swept
        // nor traversed.
        let Ok(metadata) = std::fs::symlink_metadata(&path) else {
            continue;
        };
        if !is_stale(&metadata, now) {
            continue;
        }
        if metadata.is_dir() && is_staging_dir_name(&name) {
            sweep_staging_dir(folder, &path);
        } else if metadata.is_file() && is_bookkeeping_name(&name) {
            remove_bookkeeping_file(&path, &metadata);
        } else if metadata.is_file()
            && metadata.len() == 0
            && name.strip_prefix(".rosi-probe-").is_some_and(is_uuid_like)
        {
            // An empty rename-flag probe left by an interrupted install.
            remove_bookkeeping_file(&path, &metadata);
        } else if metadata.is_file()
            && name.starts_with(".rosi-caption-publish-")
            && is_staging_dir_name(&name)
        {
            // A caption sidecar moved aside before publication; keep it.
            if let Err(error) = recover_file(folder, &path) {
                crate::logging::warn(&format!(
                    "Retaining staged caption {}: {error}",
                    path.display()
                ));
            }
        }
    }
    Ok(())
}

fn is_stale(metadata: &std::fs::Metadata, now: SystemTime) -> bool {
    metadata
        .modified()
        .ok()
        .and_then(|modified| now.duration_since(modified).ok())
        .is_some_and(|age| age >= STALE_AFTER)
}

/// True for `<prefix><uuid>` names, so user folders that merely look similar
/// are not matched.
fn is_staging_dir_name(name: &str) -> bool {
    STAGING_PREFIXES
        .iter()
        .any(|prefix| name.strip_prefix(prefix).is_some_and(is_uuid_like))
}

/// True for `.rosi-path-<session>-<uuid>.txt` metadata files.
pub(crate) fn is_bookkeeping_name(name: &str) -> bool {
    name.strip_prefix(".rosi-path-")
        .and_then(|rest| rest.strip_suffix(".txt"))
        .is_some_and(|middle| {
            middle.split_once('-').is_some_and(|(session, uuid)| {
                !session.is_empty()
                    && session.bytes().all(|byte| byte.is_ascii_digit())
                    && is_uuid_like(uuid)
            })
        })
}

pub(crate) fn is_rename_probe_name(name: &str) -> bool {
    name.strip_prefix(".rosi-probe-").is_some_and(is_uuid_like)
}

/// True for yt-dlp files that are never the user's output: `.part`, `.ytdl`
/// control files, `.part-Frag<N>` fragments and `.temp.<ext>` postprocessor
/// output. Format streams are kept during recovery; cancellation cleanup uses
/// `format_stream_stem` when it explicitly discards incomplete output.
pub(crate) fn is_ytdlp_intermediate(name: &str) -> bool {
    if name.ends_with(".part") || name.ends_with(".ytdl") {
        return true;
    }
    if let Some((_, fragment)) = name.rsplit_once(".part-Frag") {
        return !fragment.is_empty() && fragment.bytes().all(|byte| byte.is_ascii_digit());
    }
    let Some((stem, _extension)) = name.rsplit_once('.') else {
        return false;
    };
    stem.len() > ".temp".len() && stem.ends_with(".temp")
}

/// The merged-output stem of a `<stem>.f<digits>.<ext>` format stream.
pub(crate) fn format_stream_stem(name: &str) -> Option<&str> {
    let (stem, _extension) = name.rsplit_once('.')?;
    let (base, last) = stem.rsplit_once('.')?;
    (!base.is_empty()
        && last.len() > 1
        && last.starts_with('f')
        && last[1..].bytes().all(|byte| byte.is_ascii_digit()))
    .then_some(base)
}

fn is_uuid_like(text: &str) -> bool {
    text.len() == 36
        && text
            .bytes()
            .all(|byte| byte.is_ascii_hexdigit() || byte == b'-')
}

/// Removes yt-dlp intermediates and empty files, and moves other regular
/// files into the download folder under a fresh name. Subdirectories and
/// symlinks are never traversed; a staging directory is removed only when
/// empty.
fn sweep_staging_dir(folder: &Path, directory: &Path) {
    let children = match std::fs::read_dir(directory) {
        Ok(children) => children,
        Err(error) => {
            crate::logging::warn(&format!(
                "Could not read staging leftover {}: {error}",
                directory.display()
            ));
            return;
        }
    };
    let mut retained = false;
    for child in children.flatten() {
        let path = child.path();
        let Ok(metadata) = std::fs::symlink_metadata(&path) else {
            retained = true;
            continue;
        };
        let name = child.file_name().to_string_lossy().into_owned();
        if metadata.is_dir() && is_staging_dir_name(&name) {
            // Nested scratch from an interrupted conversion, source retirement
            // or caption publication. One level only; links are never followed.
            if !sweep_nested_scratch_dir(folder, &path, &name) {
                retained = true;
            }
            continue;
        }
        if !metadata.is_file() {
            crate::logging::warn(&format!(
                "Retaining nested entry in staging leftover: {}",
                path.display()
            ));
            retained = true;
            continue;
        }
        if is_bookkeeping_name(&name)
            || is_ytdlp_intermediate(&name)
            || (is_rename_probe_name(&name) && metadata.len() <= 1)
            || metadata.len() == 0
        {
            if let Err(error) = std::fs::remove_file(&path) {
                crate::logging::warn(&format!(
                    "Could not remove staging leftover {}: {error}",
                    path.display()
                ));
                retained = true;
            }
            continue;
        }
        match recover_file(folder, &path) {
            Ok(destination) => crate::logging::info(&format!(
                "Recovered staged file from an interrupted session to {}",
                destination.display()
            )),
            Err(error) => {
                crate::logging::warn(&format!(
                    "Retaining staged file {}: {error}",
                    path.display()
                ));
                retained = true;
            }
        }
    }
    if retained {
        return;
    }
    match std::fs::remove_dir(directory) {
        Ok(()) => crate::logging::info(&format!(
            "Removed stale staging directory {}",
            directory.display()
        )),
        Err(error) => crate::logging::warn(&format!(
            "Retaining staging directory {}: {error}",
            directory.display()
        )),
    }
}

/// Clears one nested ROSI scratch directory. A partial conversion output is
/// incomplete by definition (its source is recovered separately), so it is
/// removed. Any other regular file is recovered. Returns true when the
/// directory was removed.
fn sweep_nested_scratch_dir(folder: &Path, directory: &Path, name: &str) -> bool {
    let partial_conversion = name.starts_with(".rosi-convert-");
    let Ok(children) = std::fs::read_dir(directory) else {
        return false;
    };
    let mut retained = false;
    for child in children.flatten() {
        let path = child.path();
        let is_file = std::fs::symlink_metadata(&path).is_ok_and(|metadata| metadata.is_file());
        if !is_file {
            crate::logging::warn(&format!(
                "Retaining nested entry in staging leftover: {}",
                path.display()
            ));
            retained = true;
            continue;
        }
        let outcome = if partial_conversion {
            std::fs::remove_file(&path).map_err(|error| error.to_string())
        } else {
            recover_file(folder, &path).map(|destination| {
                crate::logging::info(&format!(
                    "Recovered staged file from an interrupted session to {}",
                    destination.display()
                ));
            })
        };
        if let Err(error) = outcome {
            crate::logging::warn(&format!(
                "Retaining staged file {}: {error}",
                path.display()
            ));
            retained = true;
        }
    }
    !retained && std::fs::remove_dir(directory).is_ok()
}

/// Moves a recovered file beside the download folder's other files. The
/// no-replace install never overwrites an existing user file.
fn recover_file(folder: &Path, path: &Path) -> Result<PathBuf, String> {
    let caption_quarantine = |path: &Path| {
        path.file_name()
            .and_then(|name| name.to_str())
            .and_then(|name| name.strip_prefix(".rosi-caption-publish-"))
            .is_some_and(is_uuid_like)
    };
    // A caption quarantined after installing its media can still use the
    // exact language-tagged name. Never replace an existing caption.
    if path.parent().is_some_and(caption_quarantine) {
        if let Some(name) = path.file_name() {
            let destination = folder.join(name);
            match install_no_replace(path, &destination) {
                Ok(()) => return Ok(destination),
                Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {}
                Err(error) => return Err(error.to_string()),
            }
        }
    }
    let stem = if caption_quarantine(path) {
        // Older versions quarantined a bare file without its original name.
        "Caption".to_string()
    } else {
        path.file_stem()
            .map(|stem| stem.to_string_lossy().into_owned())
            .unwrap_or_else(|| "download".to_string())
    };
    let extension = path
        .extension()
        .map(|ext| ext.to_string_lossy().into_owned());
    for attempt in 0..RECOVERY_ATTEMPTS {
        let label = if attempt == 0 {
            " (recovered)".to_string()
        } else {
            format!(" (recovered {})", attempt + 1)
        };
        let destination = folder.join(bounded_file_name(&stem, &label, extension.as_deref()));
        match install_no_replace(path, &destination) {
            Ok(()) => return Ok(destination),
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(error) => return Err(error.to_string()),
        }
    }
    Err("no free recovery name".to_string())
}

fn remove_bookkeeping_file(path: &Path, metadata: &std::fs::Metadata) {
    if metadata.len() > MAX_BOOKKEEPING_BYTES {
        crate::logging::warn(&format!(
            "Retaining oversized staging metadata {}",
            path.display()
        ));
        return;
    }
    match std::fs::remove_file(path) {
        Ok(()) => crate::logging::info(&format!(
            "Removed stale staging metadata {}",
            path.display()
        )),
        Err(error) => crate::logging::warn(&format!(
            "Could not remove staging metadata {}: {error}",
            path.display()
        )),
    }
}

pub(crate) struct DownloadStage {
    pub(crate) directory: PathBuf,
    /// None when the recovery record could not be written. The stage still
    /// works; only crash recovery loses its durable pointer.
    recovery_marker: Option<PathBuf>,
    pub(crate) preserve_on_drop: bool,
    pub(crate) root_identity: FileIdentity,
    /// Ordered by relative path for bounded caption prefix lookups.
    pub(crate) owned_entries: Option<BTreeMap<PathBuf, OwnedEntry>>,
    /// False when a rename on the staging filesystem changes an entry's
    /// identity (FAT32, exFAT, non-persistent FUSE). Checks then compare entry
    /// type and length, for paths ROSI itself chose.
    pub(crate) persistent_identity: bool,
}

impl Drop for DownloadStage {
    fn drop(&mut self) {
        if self.retire_owned_stage() {
            if let Some(marker) = self.recovery_marker.as_deref() {
                remove_recovery_record(marker);
            }
        }
    }
}

impl DownloadStage {
    fn retire_owned_stage(&mut self) -> bool {
        if self.preserve_on_drop {
            crate::logging::warn(&format!(
                "Retaining staged original files for recovery in {}",
                self.directory.display()
            ));
            return false;
        }

        let Some(expected_entries) = self.owned_entries.as_ref() else {
            crate::logging::warn(&format!(
                "Retaining download staging without a complete ownership snapshot: {}",
                self.directory.display()
            ));
            return false;
        };
        let Some(parent) = self.directory.parent() else {
            crate::logging::warn("Retaining download staging because its parent is unavailable.");
            return false;
        };
        for _ in 0..32 {
            let quarantine = parent.join(format!(".rosi-retire-{}", crate::fs_util::uuid_v4()));
            match install_no_replace(&self.directory, &quarantine) {
                Ok(()) => {
                    let root_matches = if self.persistent_identity {
                        file_identity(&quarantine) == Some(self.root_identity)
                    } else {
                        std::fs::symlink_metadata(&quarantine)
                            .is_ok_and(|metadata| metadata.is_dir())
                    };
                    let verified = root_matches
                        && stage_entries_match(
                            &quarantine,
                            expected_entries,
                            self.persistent_identity,
                        );
                    if verified {
                        if let Err(error) = std::fs::remove_dir_all(&quarantine) {
                            crate::logging::warn(&format!(
                                "Could not remove verified download staging {}: {error}",
                                quarantine.display()
                            ));
                            return false;
                        } else {
                            remove_quarantine_sidecar(&quarantine);
                            // A sidecar for the original stage name can be re-created
                            // by a failed restore's placeholder; clear it as well.
                            remove_quarantine_sidecar(&self.directory);
                            return true;
                        }
                    } else if install_no_replace(&quarantine, &self.directory).is_err() {
                        crate::logging::warn(&format!(
                            "Retaining changed download staging at {} because its original path was claimed.",
                            quarantine.display()
                        ));
                    } else {
                        crate::logging::warn(&format!(
                            "Retaining changed download staging at {} after ownership verification failed.",
                            self.directory.display()
                        ));
                    }
                    return false;
                }
                Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => continue,
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => return true,
                Err(error) => {
                    crate::logging::warn(&format!(
                        "Could not quarantine owned download staging {}: {error}",
                        self.directory.display()
                    ));
                    return false;
                }
            }
        }
        crate::logging::warn(&format!(
            "Could not reserve a retirement name for download staging {}; retaining it.",
            self.directory.display()
        ));
        false
    }
}

impl DownloadStage {
    pub(crate) fn snapshot_owned_contents(&mut self) -> Result<(), String> {
        match snapshot_stage_entries(&self.directory) {
            Ok(entries) => {
                self.owned_entries = Some(entries);
                Ok(())
            }
            Err(error) => {
                // No complete snapshot: callers must see "unknown", not "empty".
                self.owned_entries = None;
                self.preserve_on_drop = true;
                Err(error)
            }
        }
    }

    pub(crate) fn identity_for(&self, path: &Path) -> Option<OwnedEntry> {
        let relative = path.strip_prefix(&self.directory).ok()?;
        self.owned_entries.as_ref()?.get(relative).copied()
    }

    /// True when `path` is still the entry recorded as `expected`. See
    /// `entry_matches` for the fallback without persistent identity.
    pub(crate) fn same_entry(&self, path: &Path, expected: &OwnedEntry) -> bool {
        entry_matches(path, expected, self.persistent_identity)
    }

    /// Forgets an owned entry that has left staging, such as a published
    /// caption. Later publication passes then skip it instead of failing on
    /// its missing source.
    pub(crate) fn release_owned(&mut self, path: &Path) {
        if let Ok(relative) = path.strip_prefix(&self.directory) {
            if let Some(entries) = self.owned_entries.as_mut() {
                entries.remove(relative);
            }
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) struct FileIdentity {
    #[cfg(unix)]
    pub(crate) device: u64,
    #[cfg(unix)]
    pub(crate) inode: u64,
    #[cfg(windows)]
    pub(crate) volume: u32,
    #[cfg(windows)]
    pub(crate) index: u64,
}

pub(crate) fn file_identity(path: &Path) -> Option<FileIdentity> {
    let metadata = std::fs::symlink_metadata(path).ok()?;
    if !metadata.is_file() && !metadata.is_dir() {
        return None;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        Some(FileIdentity {
            device: metadata.dev(),
            inode: metadata.ino(),
        })
    }
    #[cfg(windows)]
    {
        use std::ptr::{null, null_mut};
        use windows_sys::Win32::Foundation::{CloseHandle, INVALID_HANDLE_VALUE};
        use windows_sys::Win32::Storage::FileSystem::{
            CreateFileW, GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION,
            FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT, FILE_READ_ATTRIBUTES,
            FILE_SHARE_DELETE, FILE_SHARE_READ, FILE_SHARE_WRITE, OPEN_EXISTING,
        };

        let wide = win32_path(path);
        let handle = unsafe {
            CreateFileW(
                wide.as_ptr(),
                FILE_READ_ATTRIBUTES,
                FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                null(),
                OPEN_EXISTING,
                FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT,
                null_mut(),
            )
        };
        if handle == INVALID_HANDLE_VALUE {
            return None;
        }
        let mut information = BY_HANDLE_FILE_INFORMATION::default();
        let read = unsafe { GetFileInformationByHandle(handle, &mut information) } != 0;
        unsafe {
            CloseHandle(handle);
        }
        read.then_some(FileIdentity {
            volume: information.dwVolumeSerialNumber,
            index: (u64::from(information.nFileIndexHigh) << 32)
                | u64::from(information.nFileIndexLow),
        })
    }
    #[cfg(not(any(unix, windows)))]
    {
        let _ = metadata;
        None
    }
}

/// What an ownership snapshot records for one staged entry. `len` is zero for
/// directories.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) struct OwnedEntry {
    pub(crate) identity: FileIdentity,
    pub(crate) len: u64,
    pub(crate) is_dir: bool,
}

/// Reads one entry without following links.
fn describe_entry(path: &Path) -> Option<OwnedEntry> {
    let metadata = std::fs::symlink_metadata(path).ok()?;
    let identity = file_identity(path)?;
    let is_dir = metadata.is_dir();
    Some(OwnedEntry {
        identity,
        len: if is_dir { 0 } else { metadata.len() },
        is_dir,
    })
}

/// Whether `current` still matches `expected`. Persistent identity compares
/// the recorded identity. Otherwise identity changes on rename, so the fallback
/// compares entry type and, for files, length.
fn entry_agrees(current: &OwnedEntry, expected: &OwnedEntry, persistent: bool) -> bool {
    if persistent {
        current.identity == expected.identity
    } else {
        current.is_dir == expected.is_dir && current.len == expected.len
    }
}

/// True when the entry at `path` is still the one recorded as `expected`. The
/// fallback cannot tell apart two entries of equal length, so it is used only
/// for a path ROSI just created or chose.
pub(crate) fn entry_matches(path: &Path, expected: &OwnedEntry, persistent: bool) -> bool {
    describe_entry(path).is_some_and(|current| entry_agrees(&current, expected, persistent))
}

/// Conversion scratch (`.rosi-convert-*`) is removed by its own destructor and
/// is never part of an ownership snapshot. A leftover from a failed removal
/// must not make the whole staging directory look changed.
fn is_conversion_scratch(path: &Path) -> bool {
    path.file_name()
        .is_some_and(|name| name.to_string_lossy().starts_with(".rosi-convert-"))
}

pub(crate) fn snapshot_stage_entries(root: &Path) -> Result<BTreeMap<PathBuf, OwnedEntry>, String> {
    let mut entries = BTreeMap::new();
    let mut pending = vec![root.to_path_buf()];
    while let Some(directory) = pending.pop() {
        for entry in std::fs::read_dir(&directory).map_err(|error| error.to_string())? {
            let path = entry.map_err(|error| error.to_string())?.path();
            let described = describe_entry(&path)
                .ok_or_else(|| format!("Could not verify staged entry {}", path.display()))?;
            if described.is_dir && is_conversion_scratch(&path) {
                continue;
            }
            let relative = path
                .strip_prefix(root)
                .map_err(|error| error.to_string())?
                .to_path_buf();
            entries.insert(relative, described);
            if described.is_dir {
                pending.push(path);
            }
        }
    }
    Ok(entries)
}

pub(crate) fn stage_entries_match(
    root: &Path,
    expected: &BTreeMap<PathBuf, OwnedEntry>,
    persistent: bool,
) -> bool {
    snapshot_stage_entries(root).is_ok_and(|current| {
        current
            .iter()
            .all(|(path, entry)| match expected.get(path) {
                Some(recorded) => entry_agrees(entry, recorded, persistent),
                None => is_appledouble_sidecar(root, path, entry, expected),
            })
    })
}

/// macOS writes an AppleDouble sidecar `._<name>` beside entries on non-native
/// volumes (exFAT, FAT, SMB). The sidecar is a regular file that was not in the
/// ownership snapshot. It is accepted only when `<name>` is a recorded owned
/// entry, or a ROSI-created `.rosi-*` name present in the same directory.
#[cfg(target_os = "macos")]
fn is_appledouble_sidecar(
    root: &Path,
    relative: &Path,
    entry: &OwnedEntry,
    expected: &BTreeMap<PathBuf, OwnedEntry>,
) -> bool {
    if entry.is_dir {
        return false;
    }
    let Some(target) = relative
        .file_name()
        .and_then(|name| name.to_str())
        .and_then(|name| name.strip_prefix("._"))
        .filter(|target| !target.is_empty())
    else {
        return false;
    };
    let target_relative = relative.with_file_name(target);
    expected.contains_key(&target_relative)
        || (target.starts_with(".rosi-") && root.join(&target_relative).symlink_metadata().is_ok())
}

#[cfg(not(target_os = "macos"))]
fn is_appledouble_sidecar(
    _root: &Path,
    _relative: &Path,
    _entry: &OwnedEntry,
    _expected: &BTreeMap<PathBuf, OwnedEntry>,
) -> bool {
    false
}

/// Removes the AppleDouble sidecar that macOS keeps beside a removed staging
/// directory in the download folder. Only a regular `._<name>` file is removed.
#[cfg(target_os = "macos")]
fn remove_quarantine_sidecar(quarantine: &Path) {
    let (Some(parent), Some(name)) = (quarantine.parent(), quarantine.file_name()) else {
        return;
    };
    let sidecar = parent.join(format!("._{}", name.to_string_lossy()));
    if !std::fs::symlink_metadata(&sidecar).is_ok_and(|metadata| metadata.is_file()) {
        return;
    }
    if let Err(error) = std::fs::remove_file(&sidecar) {
        crate::logging::warn(&format!(
            "Could not remove staging sidecar {}: {error}",
            sidecar.display()
        ));
    }
}

#[cfg(not(target_os = "macos"))]
fn remove_quarantine_sidecar(_quarantine: &Path) {}

/// Probes whether a rename keeps an entry's identity on the filesystem that
/// holds `directory`. The probe names use the `.rosi-probe-<uuid>` shape, which
/// the startup sweep removes if a crash leaves one behind. An unknown answer
/// keeps the strict checks.
fn identity_persists_across_rename(directory: &Path) -> bool {
    let first = directory.join(format!(".rosi-probe-{}", crate::fs_util::uuid_v4()));
    let second = directory.join(format!(".rosi-probe-{}", crate::fs_util::uuid_v4()));
    let outcome = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&first)
        .and_then(|mut file| {
            // One byte: a zero-length probe reports an unstable identity on
            // exFAT, which would wrongly select the weaker fallback checks.
            std::io::Write::write_all(&mut file, b"x")
        })
        .and_then(|()| {
            let before = file_identity(&first);
            std::fs::rename(&first, &second)?;
            let after = file_identity(&second);
            Ok(match (before, after) {
                (Some(before), Some(after)) => before == after,
                _ => true,
            })
        });
    for leftover in [&first, &second] {
        if let Err(error) = std::fs::remove_file(leftover) {
            if error.kind() != std::io::ErrorKind::NotFound {
                crate::logging::warn(&format!(
                    "Could not remove rename probe {}: {error}",
                    leftover.display()
                ));
            }
        }
    }
    outcome.unwrap_or(true)
}

pub(crate) fn reserve_download_stage(download_dir: &Path) -> Result<DownloadStage, String> {
    for _ in 0..32 {
        let directory = download_dir.join(format!(".rosi-download-{}", crate::fs_util::uuid_v4()));
        match crate::fs_util::private_dir_builder().create(&directory) {
            Ok(()) => {
                crate::staging::hide_on_windows(&directory);
                let Some(root_identity) = file_identity(&directory) else {
                    if let Err(error) = std::fs::remove_dir(&directory) {
                        crate::logging::warn(&format!(
                            "Could not remove unverified empty staging directory {}: {error}",
                            directory.display()
                        ));
                    }
                    return Err(format!(
                        "Could not verify the reserved staging directory {}.",
                        directory.display()
                    ));
                };
                let recovery_marker = match register_recovery_stage(&directory) {
                    Ok(marker) => Some(marker),
                    // A recovery record is an aid, not a prerequisite: failing
                    // the download here would let 32 retained stages block every
                    // later download. The stage is retired normally on drop; it
                    // is only missing from the next launch's recovery list.
                    Err(error) => {
                        crate::logging::warn(&format!(
                            "Proceeding without a staging recovery record for {}: {error}",
                            directory.display()
                        ));
                        None
                    }
                };
                let persistent_identity = identity_persists_across_rename(&directory);
                return Ok(DownloadStage {
                    directory,
                    recovery_marker,
                    preserve_on_drop: false,
                    root_identity,
                    owned_entries: Some(BTreeMap::new()),
                    persistent_identity,
                });
            }
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(error) => return Err(error.to_string()),
        }
    }
    Err("Could not reserve a private download staging directory.".to_string())
}

pub(crate) fn reserve_path_output_file(
    download_dir: &Path,
    session_id: u64,
) -> Result<PathBuf, String> {
    for _ in 0..32 {
        let path = download_dir.join(format!(
            ".rosi-path-{session_id}-{}.txt",
            crate::fs_util::uuid_v4()
        ));
        let mut options = std::fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        match options.open(&path) {
            Ok(file) => {
                drop(file);
                crate::staging::hide_on_windows(&path);
                return Ok(path);
            }
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(error) => return Err(error.to_string()),
        }
    }
    Err("Could not reserve a unique yt-dlp path metadata file.".to_string())
}

/// Longest filename component the download and conversion paths produce.
pub(crate) const MAX_FILE_NAME_BYTES: usize = 255;

/// The longest prefix of `value` that is at most `max` bytes and ends on a
/// character boundary.
pub(crate) fn truncate_to_bytes(value: &str, max: usize) -> &str {
    let mut end = value.len().min(max);
    while end > 0 && !value.is_char_boundary(end) {
        end -= 1;
    }
    &value[..end]
}

/// `<stem><label>.<extension>` within MAX_FILE_NAME_BYTES. The label is empty
/// or a collision suffix such as ` (2)`. Only the stem is cut, so the label and
/// extension survive.
pub(crate) fn bounded_file_name(stem: &str, label: &str, extension: Option<&str>) -> String {
    let extension = extension
        .filter(|extension| !extension.is_empty())
        .map(|extension| format!(".{extension}"))
        .unwrap_or_default();
    let budget = MAX_FILE_NAME_BYTES.saturating_sub(label.len() + extension.len());
    format!("{}{label}{extension}", truncate_to_bytes(stem, budget))
}

/// Opens a staged file read-only and flushes it. Read-only staged files still
/// sync. A permission error from the flush is logged and tolerated, since the
/// caller's rename and identity checks decide whether the file is usable.
#[cfg(not(windows))]
pub(crate) fn sync_staged_file(path: &Path) -> std::io::Result<()> {
    match std::fs::File::open(path).and_then(|file| crate::fs_util::sync_file(&file)) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::PermissionDenied => {
            crate::logging::warn(&format!(
                "Could not flush staged file {}: {error}",
                path.display()
            ));
            Ok(())
        }
        Err(error) => Err(error),
    }
}

/// Flushes a staged file through a long-path-safe handle with lock retries.
/// Windows flushing needs write access, which a read-only attribute denies, so
/// read-only entries are left unflushed.
#[cfg(windows)]
pub(crate) fn sync_staged_file(path: &Path) -> std::io::Result<()> {
    use std::ptr::{null, null_mut};
    use windows_sys::Win32::Foundation::{CloseHandle, GENERIC_WRITE, INVALID_HANDLE_VALUE};
    use windows_sys::Win32::Storage::FileSystem::{
        CreateFileW, FlushFileBuffers, GetFileAttributesW, FILE_ATTRIBUTE_NORMAL,
        FILE_ATTRIBUTE_READONLY, FILE_SHARE_DELETE, FILE_SHARE_READ, FILE_SHARE_WRITE,
        INVALID_FILE_ATTRIBUTES, OPEN_EXISTING,
    };

    let wide = win32_path(path);
    // SAFETY: `wide` is NUL-terminated and lives across both calls.
    let attributes = unsafe { GetFileAttributesW(wide.as_ptr()) };
    if attributes == INVALID_FILE_ATTRIBUTES {
        return Err(std::io::Error::last_os_error());
    }
    if attributes & FILE_ATTRIBUTE_READONLY != 0 {
        return Ok(());
    }
    let handle = crate::fs_util::retry_transient_lock(|| {
        // SAFETY: as above; null security attributes select the default.
        let handle = unsafe {
            CreateFileW(
                wide.as_ptr(),
                GENERIC_WRITE,
                FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                null(),
                OPEN_EXISTING,
                FILE_ATTRIBUTE_NORMAL,
                null_mut(),
            )
        };
        if handle == INVALID_HANDLE_VALUE {
            Err(std::io::Error::last_os_error())
        } else {
            Ok(handle)
        }
    })?;
    // SAFETY: `handle` is a valid open file handle owned here until CloseHandle.
    let flushed = unsafe { FlushFileBuffers(handle) } != 0;
    let flush_error = std::io::Error::last_os_error();
    // SAFETY: closes the handle opened above exactly once.
    unsafe {
        CloseHandle(handle);
    }
    if flushed {
        Ok(())
    } else {
        Err(flush_error)
    }
}

/// Removes a file. Windows deletes through `win32_path` with lock retries.
#[cfg(windows)]
pub(crate) fn remove_file_retrying(path: &Path) -> std::io::Result<()> {
    use windows_sys::Win32::Storage::FileSystem::DeleteFileW;

    let wide = win32_path(path);
    crate::fs_util::retry_transient_lock(|| {
        // SAFETY: `wide` is NUL-terminated and lives across the call.
        if unsafe { DeleteFileW(wide.as_ptr()) } != 0 {
            Ok(())
        } else {
            Err(std::io::Error::last_os_error())
        }
    })
}

#[cfg(not(windows))]
pub(crate) fn remove_file_retrying(path: &Path) -> std::io::Result<()> {
    std::fs::remove_file(path)
}

/// Removes an empty directory. Windows uses `win32_path` with lock retries.
#[cfg(windows)]
pub(crate) fn remove_dir_retrying(path: &Path) -> std::io::Result<()> {
    use windows_sys::Win32::Storage::FileSystem::RemoveDirectoryW;

    let wide = win32_path(path);
    crate::fs_util::retry_transient_lock(|| {
        // SAFETY: `wide` is NUL-terminated and lives across the call.
        if unsafe { RemoveDirectoryW(wide.as_ptr()) } != 0 {
            Ok(())
        } else {
            Err(std::io::Error::last_os_error())
        }
    })
}

#[cfg(not(windows))]
pub(crate) fn remove_dir_retrying(path: &Path) -> std::io::Result<()> {
    std::fs::remove_dir(path)
}

/// Creates a ROSI-owned scratch directory, owner-only on Unix. Windows creates
/// it through `win32_path`, so nested scratch works past MAX_PATH without
/// shortening the name.
#[cfg(windows)]
pub(crate) fn create_private_dir(path: &Path) -> std::io::Result<()> {
    use windows_sys::Win32::Storage::FileSystem::CreateDirectoryW;

    let wide = win32_path(path);
    crate::fs_util::retry_transient_lock(|| {
        // SAFETY: `wide` is NUL-terminated and lives across the call; a null
        // security descriptor selects the default.
        if unsafe { CreateDirectoryW(wide.as_ptr(), std::ptr::null()) } != 0 {
            Ok(())
        } else {
            Err(std::io::Error::last_os_error())
        }
    })
}

#[cfg(not(windows))]
pub(crate) fn create_private_dir(path: &Path) -> std::io::Result<()> {
    crate::fs_util::private_dir_builder().create(path)
}

#[cfg(unix)]
pub(crate) fn path_cstring(path: &Path) -> std::io::Result<std::ffi::CString> {
    use std::os::unix::ffi::OsStrExt;
    std::ffi::CString::new(path.as_os_str().as_bytes())
        .map_err(|error| std::io::Error::new(std::io::ErrorKind::InvalidInput, error.to_string()))
}

/// Move a complete staging file into place atomically without replacing an
/// existing destination. The staging directory is beside the source, keeping
/// this operation on the same volume even for removable filesystems.
#[cfg(any(target_os = "linux", target_os = "macos"))]
pub(crate) fn install_no_replace(temp: &Path, destination: &Path) -> std::io::Result<()> {
    match flagged_rename(temp, destination) {
        Ok(()) => Ok(()),
        Err(error) if flag_unsupported(&error, destination) => {
            install_without_flags(temp, destination)
        }
        Err(error) => Err(error),
    }
}

/// One rename that fails instead of replacing an existing destination.
#[cfg(any(target_os = "linux", target_os = "macos"))]
fn flagged_rename(from: &Path, to: &Path) -> std::io::Result<()> {
    let from_path = path_cstring(from)?;
    let to_path = path_cstring(to)?;
    #[cfg(target_os = "linux")]
    let result = unsafe {
        libc::renameat2(
            libc::AT_FDCWD,
            from_path.as_ptr(),
            libc::AT_FDCWD,
            to_path.as_ptr(),
            libc::RENAME_NOREPLACE,
        )
    };
    #[cfg(target_os = "macos")]
    let result =
        unsafe { libc::renamex_np(from_path.as_ptr(), to_path.as_ptr(), libc::RENAME_EXCL) };
    if result == 0 {
        Ok(())
    } else {
        Err(std::io::Error::last_os_error())
    }
}

/// True when the no-replace flag itself is unsupported. ENOTSUP, EOPNOTSUPP
/// and ENOSYS mean that on their own. EINVAL is also returned for unrelated
/// rename errors, so it counts only when a probe rename shows the flag fails.
#[cfg(any(target_os = "linux", target_os = "macos"))]
fn flag_unsupported(error: &std::io::Error, destination: &Path) -> bool {
    match error.raw_os_error() {
        Some(code) if is_unsupported_errno(code) => true,
        Some(libc::EINVAL) => destination.parent().is_some_and(flag_rejected_by_probe),
        _ => false,
    }
}

/// ENOTSUP and EOPNOTSUPP share a value on Linux but differ on macOS, so they
/// are compared rather than matched as patterns.
#[cfg(any(target_os = "linux", target_os = "macos"))]
fn is_unsupported_errno(code: i32) -> bool {
    code == libc::ENOTSUP || code == libc::EOPNOTSUPP || code == libc::ENOSYS
}

/// Renames an empty probe file within the destination folder using the same
/// flag. Returns true only when that flagged rename fails with a
/// flag-unsupported error. The probe is removed on every path.
#[cfg(any(target_os = "linux", target_os = "macos"))]
fn flag_rejected_by_probe(folder: &Path) -> bool {
    let Some(source) = create_probe_file(folder) else {
        return false;
    };
    let target = folder.join(format!(".rosi-probe-{}", crate::fs_util::uuid_v4()));
    let result = flagged_rename(&source, &target);
    // The source is gone after a successful rename, so NotFound is expected.
    if let Err(error) = std::fs::remove_file(&source) {
        if error.kind() != std::io::ErrorKind::NotFound {
            crate::logging::warn(&format!(
                "Could not remove rename probe {}: {error}",
                source.display()
            ));
        }
    }
    match result {
        Ok(()) => {
            if let Err(error) = std::fs::remove_file(&target) {
                crate::logging::warn(&format!(
                    "Could not remove rename probe {}: {error}",
                    target.display()
                ));
            }
            false
        }
        Err(error) => error
            .raw_os_error()
            .is_some_and(|code| code == libc::EINVAL || is_unsupported_errno(code)),
    }
}

/// Creates an empty, exclusively named probe file. Returns None when no name
/// is free after a few tries, or when the folder cannot be written.
#[cfg(any(target_os = "linux", target_os = "macos"))]
fn create_probe_file(folder: &Path) -> Option<PathBuf> {
    for _ in 0..8 {
        let path = folder.join(format!(".rosi-probe-{}", crate::fs_util::uuid_v4()));
        match std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&path)
        {
            Ok(_) => return Some(path),
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(_) => return None,
        }
    }
    None
}

/// Flag-free no-replace install. The destination name is reserved exclusively
/// first (`create_dir` for directories, `create_new` for files), then the
/// source renames over that placeholder. An existing user file is never
/// replaced because the reservation fails first. Only a process that writes
/// into ROSI's own fresh placeholder in the instant before the rename could
/// lose that write (a file rename replaces it; a non-empty directory makes the
/// rename fail). A crash in that instant leaves an empty file at the final name.
#[cfg(any(target_os = "linux", target_os = "macos"))]
pub(crate) fn install_without_flags(temp: &Path, destination: &Path) -> std::io::Result<()> {
    let is_dir = std::fs::symlink_metadata(temp)?.is_dir();
    if is_dir {
        std::fs::create_dir(destination)?;
    } else {
        std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(destination)?;
    }
    let result = std::fs::rename(temp, destination);
    if result.is_err() {
        // Remove the reservation only while it is still empty, so a
        // placeholder that gained content is never deleted.
        let still_empty = if is_dir {
            std::fs::read_dir(destination).is_ok_and(|mut entries| entries.next().is_none())
        } else {
            std::fs::metadata(destination).is_ok_and(|metadata| metadata.len() == 0)
        };
        if still_empty {
            let _ = if is_dir {
                std::fs::remove_dir(destination)
            } else {
                std::fs::remove_file(destination)
            };
        }
    }
    result
}

#[cfg(windows)]
pub(crate) fn install_no_replace(temp: &Path, destination: &Path) -> std::io::Result<()> {
    // `std::fs::rename` replaces an existing destination on Windows. Use the
    // Win32 move primitive without MOVEFILE_REPLACE_EXISTING so an output
    // collision fails atomically instead of overwriting a user's file.
    // Retry only brief scanner locks; "exists" errors still fail at once.
    use windows_sys::Win32::Storage::FileSystem::MOVEFILE_WRITE_THROUGH;

    crate::fs_util::retry_transient_lock(|| {
        crate::fs_util::windows_move_file(temp, destination, MOVEFILE_WRITE_THROUGH)
    })
}

#[cfg(not(any(target_os = "linux", target_os = "macos", windows)))]
pub(crate) fn install_no_replace(temp: &Path, destination: &Path) -> std::io::Result<()> {
    // Hard-link installation is also an atomic no-replace operation. Some
    // filesystems do not support it; in that case conversion fails safely.
    std::fs::hard_link(temp, destination)
}

/// Marks a new ROSI scratch entry hidden on Windows, where dot-prefixed names
/// are not hidden. Failure is ignored because the entry works either way.
pub fn hide_on_windows(path: &Path) {
    #[cfg(windows)]
    {
        use windows_sys::Win32::Storage::FileSystem::{
            GetFileAttributesW, SetFileAttributesW, FILE_ATTRIBUTE_HIDDEN, INVALID_FILE_ATTRIBUTES,
        };
        let wide = win32_path(path);
        // SAFETY: `wide` is a NUL-terminated buffer that lives for both calls.
        unsafe {
            let current = GetFileAttributesW(wide.as_ptr());
            if current != INVALID_FILE_ATTRIBUTES {
                SetFileAttributesW(wide.as_ptr(), current | FILE_ATTRIBUTE_HIDDEN);
            }
        }
    }
    #[cfg(not(windows))]
    let _ = path;
}

/// Removes stale AppImage update directories from the vendored updater. Each
/// successful update leaves its previous image behind, so only the newest one
/// is kept as the recovery copy. Links are never followed, and a directory
/// with any other content is left alone. Stale stage files beside the AppImage
/// are removed as well.
#[cfg(unix)]
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub fn sweep_appimage_update_backups() {
    use std::os::unix::fs::MetadataExt;

    let Some(live) = std::env::var_os("APPIMAGE")
        .map(PathBuf::from)
        .filter(|p| p.is_absolute())
    else {
        return;
    };
    let own_pid = std::process::id();
    let mut seen: HashSet<(u64, u64)> = HashSet::new();
    let mut candidates: Vec<(SystemTime, PathBuf)> = Vec::new();
    for root in appimage_update_roots() {
        let Ok(entries) = std::fs::read_dir(&root) else {
            continue;
        };
        for entry in entries.flatten() {
            let Some(name) = entry.file_name().to_str().map(str::to_owned) else {
                continue;
            };
            match appimage_name_pid(APPIMAGE_UPDATE_PREFIX, &name) {
                Some(pid) if pid != own_pid => {}
                _ => continue,
            }
            let path = entry.path();
            let Ok(metadata) = std::fs::symlink_metadata(&path) else {
                continue;
            };
            if !metadata.is_dir() || metadata.uid() != unsafe { libc::geteuid() } {
                continue;
            }
            // The same directory can be reached through two roots.
            if !seen.insert((metadata.dev(), metadata.ino())) {
                continue;
            }
            if recovery_files(&path).is_none() {
                continue;
            }
            if let Ok(modified) = metadata.modified() {
                candidates.push((modified, path));
            }
        }
    }
    // No need to read the payload of a lone backup. Empty, unfinished or
    // unmarked captures cannot displace a good one, even with a newer mtime.
    if candidates.len() > 1 {
        candidates.sort_by_key(|candidate| std::cmp::Reverse(candidate.0));
        let mut retained = false;
        for (_, path) in candidates {
            if !tauri_plugin_updater::appimage_recovery_matches(&live, &path) {
                continue;
            }
            if retained {
                remove_appimage_update_dir(&path);
            }
            retained = true;
        }
    }
    sweep_appimage_stage_files();
}

/// Removes stale `.tauri-appimage-stage-<pid>-<sequence>` files that an
/// interrupted update left beside the AppImage. Only that folder is scanned.
/// Links and directories are never touched, and neither are files owned by
/// another user or by this process.
#[cfg(unix)]
fn sweep_appimage_stage_files() {
    use std::os::unix::fs::MetadataExt;

    let Some(parent) = std::env::var_os("APPIMAGE")
        .and_then(|appimage| Path::new(&appimage).parent().map(Path::to_path_buf))
    else {
        return;
    };
    let Ok(entries) = std::fs::read_dir(&parent) else {
        return;
    };
    let own_pid = std::process::id();
    for entry in entries.flatten() {
        let Some(name) = entry.file_name().to_str().map(str::to_owned) else {
            continue;
        };
        match appimage_name_pid(APPIMAGE_STAGE_PREFIX, &name) {
            Some(pid) if pid != own_pid => {}
            _ => continue,
        }
        let path = entry.path();
        let Ok(metadata) = std::fs::symlink_metadata(&path) else {
            continue;
        };
        if !metadata.is_file() || metadata.uid() != unsafe { libc::geteuid() } {
            continue;
        }
        match std::fs::remove_file(&path) {
            Ok(()) => crate::logging::info(&format!(
                "Removed stale AppImage stage file {}",
                path.display()
            )),
            Err(error) => crate::logging::warn(&format!(
                "Could not remove AppImage stage file {}: {error}",
                path.display()
            )),
        }
    }
}

/// Roots the vendored updater may use: the AppImage's parent, the cache dir,
/// then the temp dir. A relative cache path is ignored.
#[cfg(unix)]
fn appimage_update_roots() -> Vec<PathBuf> {
    let mut roots = Vec::new();
    if let Some(appimage) = std::env::var_os("APPIMAGE") {
        if let Some(parent) = Path::new(&appimage).parent() {
            roots.push(parent.to_path_buf());
        }
    }
    let cache = std::env::var_os("XDG_CACHE_HOME")
        .map(PathBuf::from)
        .filter(|path| path.is_absolute())
        .or_else(|| {
            std::env::var_os("HOME")
                .map(PathBuf::from)
                .filter(|home| home.is_absolute())
                .map(|home| home.join(".cache"))
        });
    roots.extend(cache);
    roots.push(std::env::temp_dir());
    roots
}

#[cfg(unix)]
const APPIMAGE_UPDATE_PREFIX: &str = ".tauri-appimage-update-";
#[cfg(unix)]
const APPIMAGE_STAGE_PREFIX: &str = ".tauri-appimage-stage-";

/// The pid from a `<prefix><pid>-<sequence>` name, or None for any other
/// shape.
#[cfg(unix)]
fn appimage_name_pid(prefix: &str, name: &str) -> Option<u32> {
    let rest = name.strip_prefix(prefix)?;
    let (pid, sequence) = rest.split_once('-')?;
    let digits = |text: &str| !text.is_empty() && text.bytes().all(|byte| byte.is_ascii_digit());
    if digits(pid) && digits(sequence) {
        pid.parse().ok()
    } else {
        None
    }
}

/// Only completed, marked captures are eligible. Legacy directories have
/// no installation identity, so preserve them even when a newer copy exists.
#[cfg(unix)]
fn recovery_files(directory: &Path) -> Option<Vec<PathBuf>> {
    use std::os::unix::fs::MetadataExt;

    let metadata = std::fs::symlink_metadata(directory).ok()?;
    if !metadata.is_dir() || metadata.uid() != unsafe { libc::geteuid() } {
        return None;
    }
    let mut files = Vec::new();
    for child in std::fs::read_dir(directory).ok()? {
        let child = child.ok()?;
        let known = matches!(
            child.file_name().to_str(),
            Some("current_app.AppImage" | "recovery.complete")
        );
        let path = child.path();
        if !known || !std::fs::symlink_metadata(&path).is_ok_and(|m| m.is_file()) {
            return None;
        }
        files.push(path);
    }
    (files.len() == 2).then_some(files)
}

/// Re-checks the contents right before removal, then removes the files and the
/// directory. Nothing is removed if the directory has changed to hold other
/// content.
#[cfg(unix)]
fn remove_appimage_update_dir(directory: &Path) {
    let Some(files) = recovery_files(directory) else {
        crate::logging::warn(&format!(
            "Retaining AppImage update directory {}: unexpected contents",
            directory.display()
        ));
        return;
    };
    for file in files {
        if let Err(error) = std::fs::remove_file(&file) {
            crate::logging::warn(&format!(
                "Could not remove AppImage update file {}: {error}",
                file.display()
            ));
            return;
        }
    }
    match std::fs::remove_dir(directory) {
        Ok(()) => crate::logging::info(&format!(
            "Removed stale AppImage update directory {}",
            directory.display()
        )),
        Err(error) => crate::logging::warn(&format!(
            "Could not remove AppImage update directory {}: {error}",
            directory.display()
        )),
    }
}
