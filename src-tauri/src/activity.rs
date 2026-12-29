//! Persisted download activity (`download-activity.json`, newest first).

mod rows;

use crate::constants::{MAX_DOWNLOAD_ACTIVITY, MAX_PLAYLIST_ITEM_INDEX};
use crate::ipc::{self, FalliblePayload, IpcError, IpcResult, RawDownloadRequest, INTERNAL_ERROR};
use crate::types::{
    DownloadActivitySnapshot, DownloadCompletion, DownloadRequestOptions, Outcome, Owner,
};
use crate::validation::{
    history_file_location, history_request, normalize_queue_url, validate_download_request,
};
use serde_json::Value;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};

static ACTIVITY: OnceLock<Mutex<Vec<DownloadCompletion>>> = OnceLock::new();
/// True while the in-memory list is newer than the file because a save failed.
/// Written only under the `ACTIVITY` lock, so `flush_pending` sees it exactly.
static PENDING: AtomicBool = AtomicBool::new(false);

// Count writers before they can wait on initialization. Idle readers (the
// panel and orphan sweep) have no bearing on shutdown durability.
static WRITERS: AtomicU64 = AtomicU64::new(0);
static FLUSHING: AtomicBool = AtomicBool::new(false);

struct Writer;
impl Writer {
    fn enter() -> Self {
        WRITERS.fetch_add(1, Ordering::SeqCst);
        Self
    }
}
impl Drop for Writer {
    fn drop(&mut self) {
        WRITERS.fetch_sub(1, Ordering::SeqCst);
    }
}
/// True while the initial read failed, so the file may hold history that is not
/// in memory. Set once at initialization, then read and written under the
/// `ACTIVITY` lock.
static RELOAD_REQUIRED: AtomicBool = AtomicBool::new(false);
/// A mixed-validity file must have a verified copy before its first rewrite.
/// Keep its exact bytes and one private destination for retries. An idle
/// launch never creates a recovery file.
static RECOVERY: Mutex<Option<(String, std::path::PathBuf)>> = Mutex::new(None);
/// Rises on every history change. It is bumped and read under the `ACTIVITY`
/// lock, so a snapshot always carries the revision of the list it copies.
static REVISION: AtomicU64 = AtomicU64::new(0);
const ACTIVITY_READ_LIMIT_BYTES: usize = 16 * 1024 * 1024;
const MAX_ACTIVITY_DETAIL_PATHS: usize = 16;

fn activity_path() -> std::path::PathBuf {
    crate::app_state::data_dir().join("download-activity.json")
}

fn truncate(value: &str, max: usize) -> String {
    value.chars().take(max).collect()
}

/// Re-validate a stored request snapshot, optionally forcing the URL. A stale
/// custom FFmpeg path is dropped rather than discarding the whole request.
pub fn normalize_stored_request(
    value: Option<&Value>,
    authoritative_url: Option<&str>,
) -> Option<DownloadRequestOptions> {
    normalize_request(value, authoritative_url, validate_download_request)
}

pub(crate) fn request_for_folder_retry(raw: &Value, url: &str) -> Option<DownloadRequestOptions> {
    normalize_request(
        Some(raw),
        Some(url),
        crate::validation::request_for_folder_retry,
    )
}

fn normalize_request(
    value: Option<&Value>,
    authoritative_url: Option<&str>,
    validate: fn(&RawDownloadRequest) -> Result<DownloadRequestOptions, IpcError>,
) -> Option<DownloadRequestOptions> {
    let mut candidate = RawDownloadRequest::from_json(value?.clone()).ok()?;
    if let Some(url) = authoritative_url {
        candidate.url = Some(FalliblePayload::Typed(url.to_string()));
    }
    match validate(&candidate) {
        Ok(request) => Some(request),
        Err(_) if candidate.ffmpeg_path.is_some() => {
            candidate.ffmpeg_path = None;
            validate(&candidate).ok()
        }
        Err(_) => None,
    }
}

fn positive_ms(value: Option<&Value>) -> Option<u64> {
    value
        .and_then(Value::as_f64)
        .filter(|n| n.is_finite() && *n > 0.0)
        .map(|n| n as u64)
}

pub fn normalize_record(value: &Value) -> Option<DownloadCompletion> {
    let object = value.as_object()?;
    let id = object.get("id").and_then(Value::as_str)?.trim().to_string();
    if id.is_empty() || id.len() > 128 {
        return None;
    }
    let outcome = Outcome::parse(object.get("outcome").and_then(Value::as_str)?)?;
    let owner = match object.get("owner").and_then(Value::as_str)? {
        "manual" => Owner::Manual,
        "queue" => Owner::Queue,
        _ => return None,
    };
    let url = normalize_queue_url(object.get("url").and_then(Value::as_str)?)?;
    let request = normalize_request(object.get("request"), Some(&url), history_request)?;
    let now = crate::app_state::now_ms();
    let started_at = positive_ms(object.get("startedAt")).unwrap_or(now);
    let completed_at = positive_ms(object.get("completedAt"))
        .filter(|completed| *completed >= started_at)
        .unwrap_or(started_at);
    let status_message = object
        .get("statusMessage")
        .and_then(Value::as_str)
        .map(|message| truncate(message, 2000))
        .unwrap_or_else(|| {
            match outcome {
                Outcome::Success => "Download completed.",
                Outcome::Cancelled => "Download cancelled.",
                Outcome::Failed => "Download failed.",
            }
            .to_string()
        });
    let output_path = object.get("outputPath").and_then(history_file_location);
    // A converted item can produce an original and a converted file. Count
    // unique successes before bounding the path detail, including a final
    // path outside the list and excluding retained failed originals.
    let per_list = MAX_PLAYLIST_ITEM_INDEX as usize;
    let paths = |key: &str, limit: usize| {
        object
            .get(key)
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .take(limit)
            .filter_map(history_file_location)
            .collect::<Vec<_>>()
    };
    let mut output_paths = paths("outputPaths", 2 * per_list);
    let failed_paths = paths("failedPaths", per_list);
    let mut seen: std::collections::HashSet<_> = failed_paths.iter().collect();
    let failed = seen.len();
    seen.extend(output_paths.iter().chain(&output_path));
    let saved = seen.len() - failed;
    let count = |key: &str, observed: usize, limit: usize| {
        object
            .get(key)
            .and_then(Value::as_u64)
            .and_then(|n| usize::try_from(n).ok())
            .filter(|n| *n >= observed && *n <= limit)
            .unwrap_or(observed)
    };
    let saved_count = Some(count("savedCount", saved, 2 * per_list));
    let partial_playlist = (outcome == Outcome::Failed
        && (object.get("partialPlaylist").and_then(Value::as_bool) == Some(true)
            // Older partial results have output paths, but no failed paths.
            || (saved > 0 && failed == 0 && !output_paths.is_empty()
                && object.get("failedCount").and_then(Value::as_u64).unwrap_or(0) == 0)))
        .then_some(true);
    let failed_count = partial_playlist
        .is_none()
        .then(|| count("failedCount", failed, per_list));
    output_paths.truncate(per_list);
    let output_paths = (!output_paths.is_empty()).then_some(output_paths);
    let failed_paths = (!failed_paths.is_empty()).then_some(failed_paths);
    let filename = object
        .get("filename")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|name| !name.is_empty())
        .map(|name| truncate(name, 1024))
        .or_else(|| {
            output_path.as_ref().and_then(|path| {
                std::path::Path::new(path)
                    .file_name()
                    .map(|name| name.to_string_lossy().into_owned())
            })
        });
    let string = |key: &str, max: usize| {
        object
            .get(key)
            .and_then(Value::as_str)
            .map(|value| truncate(value, max))
    };
    // v4 could retain a dormant profile when profiles were disabled. The
    // normalized request is what Download Again will actually use.
    let profile = request.profile.clone().or_else(|| {
        object
            .get("profile")
            .and_then(Value::as_str)
            .filter(|profile| matches!(*profile, "compatible" | "best-video" | "audio" | "custom"))
            .map(str::to_string)
    });
    let error = match outcome {
        Outcome::Failed => Some(string("error", 2000).unwrap_or_else(|| status_message.clone())),
        // A cancelled entry keeps its own error, such as the retained staging location.
        Outcome::Cancelled => string("error", 2000),
        Outcome::Success => None,
    };
    Some(DownloadCompletion {
        id,
        session_id: object.get("sessionId").and_then(Value::as_u64),
        owner,
        queue_item_id: string("queueItemId", 128),
        outcome,
        status_message,
        url,
        profile,
        preset_id: string("presetId", 64).or_else(|| request.preset_id.clone()),
        preset_name: string("presetName", 40).or_else(|| request.preset_name.clone()),
        request,
        filename,
        output_path,
        output_paths,
        failed_paths,
        saved_count,
        failed_count,
        partial_playlist,
        size_bytes: object
            .get("sizeBytes")
            .and_then(Value::as_f64)
            .filter(|n| n.is_finite() && *n >= 0.0)
            .map(|n| n as u64),
        format: object
            .get("format")
            .and_then(Value::as_str)
            .filter(|format| format.len() <= 32)
            .map(str::to_string),
        error,
        started_at,
        completed_at,
        request_id: None,
        playlist_refused: None,
    })
}

/// E2E only: records completions the way a finished session does, for row
/// shapes a real download cannot produce on demand. Returns how many are valid.
#[cfg(feature = "e2e")]
#[tauri::command]
pub async fn e2e_record_activity(
    window: tauri::WebviewWindow,
    records: Vec<Value>,
) -> Result<usize, String> {
    if window.label() != crate::app_state::MAIN_WINDOW {
        return Err("Only the main window may record E2E activity.".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        let completions: Vec<DownloadCompletion> =
            records.iter().filter_map(normalize_record).collect();
        record_batch(&completions);
        completions.len()
    })
    .await
    .map_err(|error| error.to_string())
}

/// Reads the activity list. The bool is true when the file could not be read
/// (not when it is missing), so the caller retries before replacing it.
fn load() -> (Vec<DownloadCompletion>, bool) {
    let path = activity_path();
    let bytes = match crate::fs_util::read_bounded_bytes(&path, ACTIVITY_READ_LIMIT_BYTES as u64) {
        Ok(Some(bytes)) => bytes,
        Ok(None) => return (Vec::new(), false),
        Err(error) => {
            crate::logging::warn(&format!("Could not read {}: {error}", path.display()));
            return (Vec::new(), true);
        }
    };
    let raw = match String::from_utf8(bytes) {
        Ok(raw) => raw,
        Err(error) => {
            crate::logging::warn(&format!(
                "Could not read {}: {} is not valid UTF-8: {error}",
                path.display(),
                path.display()
            ));
            return (Vec::new(), false);
        }
    };
    let value = match serde_json::from_str::<Value>(&raw) {
        Ok(value) => value,
        Err(error) => {
            crate::logging::warn(&format!("Could not parse {}: {error}", path.display()));
            return (Vec::new(), false);
        }
    };
    let Some(list) = crate::fs_util::list_items(value) else {
        return (Vec::new(), false);
    };
    let mut records: Vec<DownloadCompletion> = list.iter().filter_map(normalize_record).collect();
    let mut used = std::collections::HashSet::new();
    for record in &mut records {
        // Keep every valid row. The renderer replays by this normalized ID.
        while !used.insert(record.id.clone()) {
            record.id = crate::fs_util::uuid_v4();
        }
    }
    let dropped = list.len() - records.len();
    if dropped > 0 {
        crate::logging::warn(&format!(
            "Dropped {dropped} download activity record(s) that failed validation on load."
        ));
        let dest = path.with_file_name(format!(
            "download-activity.recovery-{}.json",
            crate::fs_util::uuid_v4()
        ));
        *RECOVERY.lock().unwrap_or_else(|p| p.into_inner()) = Some((raw, dest));
    }
    (
        records.into_iter().take(MAX_DOWNLOAD_ACTIVITY).collect(),
        false,
    )
}

fn state() -> &'static Mutex<Vec<DownloadCompletion>> {
    ACTIVITY.get_or_init(|| {
        #[cfg(feature = "e2e")]
        crate::app_state::hold_load("activity");
        let (entries, unavailable) = load();
        RELOAD_REQUIRED.store(unavailable, Ordering::SeqCst);
        if unavailable {
            crate::logging::warn(
                "Download activity could not be read at startup; accepted records stay in memory until it can be merged.",
            );
        }
        // Loading is the first history change, so the first read is newer than the default.
        bump_revision();
        Mutex::new(entries)
    })
}

/// Re-reads activity after a failed initial load and merges the file's older
/// records behind the in-memory ones. Ids in memory win, so a retry after a
/// partially written save does not duplicate an accepted record. Callers hold
/// the `ACTIVITY` lock. Returns true when the list changed.
fn merge_unread_activity(entries: &mut Vec<DownloadCompletion>) -> bool {
    if !RELOAD_REQUIRED.load(Ordering::SeqCst) {
        return false;
    }
    let (loaded, unavailable) = load();
    if unavailable {
        return false;
    }
    RELOAD_REQUIRED.store(false, Ordering::SeqCst);
    let before = entries.len();
    for entry in loaded {
        if entries.iter().any(|existing| existing.id == entry.id) {
            continue;
        }
        entries.push(entry);
    }
    let changed = entries.len() != before;
    entries.truncate(MAX_DOWNLOAD_ACTIVITY);
    changed
}

/// Advances the revision. Callers hold the `ACTIVITY` lock.
fn bump_revision() -> u64 {
    REVISION.fetch_add(1, Ordering::SeqCst) + 1
}

/// Copies the list with its revision. Callers hold the `ACTIVITY` lock.
fn activity_snapshot(entries: &[DownloadCompletion]) -> DownloadActivitySnapshot {
    DownloadActivitySnapshot {
        revision: REVISION.load(Ordering::SeqCst),
        #[cfg(feature = "e2e")]
        entries: entries.to_vec(),
        rows: rows::rows(entries),
    }
}

fn encode(entries: &[DownloadCompletion]) -> Result<Vec<u8>, String> {
    crate::fs_util::encode_list(entries)
}

fn compact_paths(paths: &mut Option<Vec<String>>, keep: usize) -> usize {
    let Some(values) = paths else {
        return 0;
    };
    if values.len() <= keep {
        return 0;
    }
    let original_count = values.len();
    let head_count = keep.div_ceil(2);
    let tail_count = keep.saturating_sub(head_count);
    let mut compacted = values[..head_count].to_vec();
    if tail_count > 0 {
        compacted.extend_from_slice(&values[original_count - tail_count..]);
    }
    *values = compacted;
    original_count - keep
}

fn append_activity_detail(entry: &mut DownloadCompletion, summary: &str) {
    fn append_bounded(value: &str, summary: &str, limit: usize) -> String {
        let suffix = format!(" {summary}");
        let suffix_chars = suffix.chars().count().min(limit);
        let prefix: String = value
            .chars()
            .take(limit.saturating_sub(suffix_chars))
            .collect();
        format!("{prefix}{suffix}")
    }

    entry.status_message = append_bounded(&entry.status_message, summary, 2000);
    if let Some(error) = entry.error.as_mut() {
        *error = append_bounded(error, summary, 2000);
    }
}

fn bound_activity(mut entries: Vec<DownloadCompletion>) -> Result<Vec<DownloadCompletion>, String> {
    let encoded = encode(&entries)?;
    if encoded.len() <= ACTIVITY_READ_LIMIT_BYTES {
        return Ok(entries);
    }

    // A single playlist completion can carry thousands of path strings. Only
    // compact records whose own detail cannot fit in the entire file budget;
    // ordinary records retain every path until old records have been trimmed.
    for entry in &mut entries {
        if encode(std::slice::from_ref(entry))?.len() <= ACTIVITY_READ_LIMIT_BYTES {
            continue;
        }
        let omitted_outputs = compact_paths(&mut entry.output_paths, MAX_ACTIVITY_DETAIL_PATHS);
        let omitted_failures = compact_paths(&mut entry.failed_paths, MAX_ACTIVITY_DETAIL_PATHS);
        if omitted_outputs > 0 || omitted_failures > 0 {
            let mut counts = Vec::new();
            if let Some(paths) = &entry.output_paths {
                if omitted_outputs > 0 {
                    counts.push(format!(
                        "output paths: retained {} of {}",
                        paths.len(),
                        paths.len() + omitted_outputs
                    ));
                }
            }
            if let Some(paths) = &entry.failed_paths {
                if omitted_failures > 0 {
                    counts.push(format!(
                        "failed paths: retained {} of {}",
                        paths.len(),
                        paths.len() + omitted_failures
                    ));
                }
            }
            append_activity_detail(
                entry,
                &format!("[Activity detail bounded: {}.]", counts.join("; ")),
            );
        }
    }

    if encode(&entries)?.len() <= ACTIVITY_READ_LIMIT_BYTES {
        return Ok(entries);
    }

    // Activity is newest first. Keep the largest newest prefix whose exact
    // pretty-printed bytes fit the same limit used by the reader.
    let mut low = 0usize;
    let mut high = entries.len();
    while low < high {
        let middle = low + (high - low).div_ceil(2);
        if encode(&entries[..middle])?.len() <= ACTIVITY_READ_LIMIT_BYTES {
            low = middle;
        } else {
            high = middle - 1;
        }
    }
    if low == 0 {
        return Err("The newest activity entry exceeds the activity file size limit.".into());
    }
    entries.truncate(low);
    Ok(entries)
}

fn persist(entries: &[DownloadCompletion]) -> Result<Vec<DownloadCompletion>, String> {
    let bounded = bound_activity(entries.to_vec())?;
    let serialized = encode(&bounded)?;
    if serialized.len() > ACTIVITY_READ_LIMIT_BYTES {
        return Err("Download activity exceeds the activity file size limit.".into());
    }
    let path = activity_path();
    crate::fs_util::guard_before_replace(
        &path,
        ACTIVITY_READ_LIMIT_BYTES as u64,
        crate::fs_util::is_list_file,
        |value| crate::fs_util::ensure_schema_not_newer(value, "Download activity"),
    )?;
    let mut recovery = RECOVERY.lock().unwrap_or_else(|p| p.into_inner());
    if let Some((original, dest)) = recovery.as_ref() {
        #[cfg(feature = "e2e")]
        if crate::app_state::data_dir()
            .join("e2e-fail-activity-recovery")
            .exists()
        {
            return Err("Injected activity recovery failure".into());
        }
        let limit = ACTIVITY_READ_LIMIT_BYTES as u64;
        if !dest.try_exists().map_err(|error| error.to_string())? {
            crate::fs_util::atomic_write(dest, original.as_bytes())?;
        }
        if !std::fs::symlink_metadata(dest).is_ok_and(|meta| meta.file_type().is_file())
            || crate::fs_util::read_bounded_bytes(dest, limit)?.as_deref()
                != Some(original.as_bytes())
        {
            return Err("Could not verify the download activity recovery copy.".into());
        }
        crate::fs_util::sync_directory(&crate::app_state::data_dir())?;
    }
    crate::fs_util::atomic_write(&path, &serialized)?;
    *recovery = None;
    Ok(bounded)
}

pub fn record(completion: &DownloadCompletion) {
    record_batch(std::slice::from_ref(completion));
}

/// Records several completions with one persist and one update event. A
/// history file that failed to load is merged first, so its older records
/// follow the accepted entries and duplicate ids are skipped. The result
/// matches calling `record` for each entry in order: a completion whose id is
/// already stored or appeared earlier in the batch is skipped, invalid entries
/// are logged and skipped, and accepted entries end up newest first.
pub fn record_batch(completions: &[DownloadCompletion]) {
    let _writer = Writer::enter();
    let snapshot = {
        let mut entries = state().lock().unwrap_or_else(|p| p.into_inner());
        let reloaded = merge_unread_activity(&mut entries);
        let mut accepted: Vec<DownloadCompletion> = Vec::new();
        let mut accepted_ids: std::collections::HashSet<&str> = std::collections::HashSet::new();
        for completion in completions {
            if entries.iter().any(|entry| entry.id == completion.id)
                || accepted_ids.contains(completion.id.as_str())
            {
                continue;
            }
            let Some(normalized) = serde_json::to_value(completion)
                .ok()
                .as_ref()
                .and_then(normalize_record)
            else {
                crate::logging::warn("Ignoring invalid structured download completion metadata.");
                continue;
            };
            accepted_ids.insert(completion.id.as_str());
            accepted.push(normalized);
        }
        if accepted.is_empty() {
            // A successful reload can still add the file's records after the
            // batch was deduplicated against them.
            if !reloaded {
                return;
            }
        } else {
            // Sequential inserts at the front leave the last accepted entry first.
            let mut next: Vec<DownloadCompletion> = accepted.into_iter().rev().collect();
            next.extend(entries.drain(..));
            next.truncate(MAX_DOWNLOAD_ACTIVITY);
            if RELOAD_REQUIRED.load(Ordering::SeqCst) {
                // Never replace a file that was never read. Keep the accepted
                // records pending and try the read again on the next record or
                // the shutdown flush.
                *entries = next;
                PENDING.store(true, Ordering::SeqCst);
            } else {
                match persist(&next) {
                    Ok(persisted) => {
                        *entries = persisted;
                        PENDING.store(false, Ordering::SeqCst);
                    }
                    Err(error) => {
                        crate::logging::error(&format!(
                            "Failed to persist download activity: {error}"
                        ));
                        *entries = next;
                        PENDING.store(true, Ordering::SeqCst);
                    }
                }
            }
        }
        bump_revision();
        activity_snapshot(&entries)
    };
    crate::app_state::emit("download-activity-update", snapshot);
}

/// Saves activity that a failed write left only in memory. A failed startup
/// read is retried first so existing records are merged, not replaced. Shutdown
/// calls this once more so a transient failure does not lose the newest
/// records. The lock is held for one write, as the queue flush holds its own.
/// Does nothing when nothing is pending. A file written by a newer ROSI is
/// kept, and close goes ahead, as the queue flush does: this session's records
/// are not saved.
pub fn flush_pending() -> Result<(), String> {
    use std::time::{Duration, Instant};
    let timeout = Duration::from_secs(10);
    let deadline = Instant::now() + timeout;
    let waiting =
        "Download activity is still being saved. Check the profile drive and try closing again.";
    while WRITERS.load(Ordering::SeqCst) > 0 || FLUSHING.load(Ordering::SeqCst) {
        if Instant::now() >= deadline {
            return Err(waiting.into());
        }
        std::thread::sleep(Duration::from_millis(20));
    }
    if !PENDING.load(Ordering::SeqCst) {
        return Ok(());
    }
    if FLUSHING.swap(true, Ordering::SeqCst) {
        return Err(waiting.into());
    }
    let (done, result) = std::sync::mpsc::channel();
    // The OS may never finish a write. Leave just one retry in flight, and
    // allow the user to stay open or explicitly abandon that write.
    std::thread::Builder::new()
        .name("rosi-activity-flush".into())
        .spawn(move || {
            let outcome = retry_pending();
            FLUSHING.store(false, Ordering::SeqCst);
            let _ = done.send(outcome);
        })
        .map_err(|error| {
            FLUSHING.store(false, Ordering::SeqCst);
            format!("Could not start the Activity save: {error}")
        })?;
    result
        .recv_timeout(deadline.saturating_duration_since(Instant::now()))
        .map_err(|_| waiting.to_string())?
}

fn retry_pending() -> Result<(), String> {
    let mut entries = state().lock().unwrap_or_else(|p| p.into_inner());
    let reloaded = merge_unread_activity(&mut entries);
    if reloaded {
        bump_revision();
    }
    if !PENDING.load(Ordering::SeqCst) {
        return Ok(());
    }
    if RELOAD_REQUIRED.load(Ordering::SeqCst) {
        return Err(
            "The existing download activity file could not be read; this session's activity was not saved."
                .into(),
        );
    }
    match persist(&entries) {
        Ok(persisted) => {
            *entries = persisted;
            PENDING.store(false, Ordering::SeqCst);
            Ok(())
        }
        Err(_)
            if crate::fs_util::is_newer_schema_file(
                &activity_path(),
                ACTIVITY_READ_LIMIT_BYTES as u64,
            ) =>
        {
            crate::logging::warn(
                "Kept the download activity written by a newer ROSI version; this session's activity was not saved.",
            );
            Ok(())
        }
        Err(error) => Err(error),
    }
}

/// Folders that recorded downloads wrote to or targeted, for the startup
/// staging sweep. Callers validate each folder before reading it.
pub fn recorded_output_folders() -> Vec<std::path::PathBuf> {
    let entries = state().lock().unwrap_or_else(|p| p.into_inner());
    let mut folders = Vec::new();
    for entry in entries.iter() {
        folders.push(std::path::PathBuf::from(&entry.request.output_path));
        let files = entry
            .output_path
            .iter()
            .chain(entry.output_paths.iter().flatten())
            .chain(entry.failed_paths.iter().flatten());
        for file in files {
            if let Some(parent) = std::path::Path::new(file).parent() {
                folders.push(parent.to_path_buf());
            }
        }
    }
    folders
}

/// The stored record with this completion ID.
pub fn find(id: &str) -> Option<DownloadCompletion> {
    let mut entries = state().lock().unwrap_or_else(|p| p.into_inner());
    if merge_unread_activity(&mut entries) {
        bump_revision();
    }
    entries.iter().find(|entry| entry.id == id).cloned()
}

#[tauri::command]
pub async fn get_download_activity() -> IpcResult<DownloadActivitySnapshot> {
    // The lock is held across disk writes elsewhere.
    crate::queue::run_blocking(|| {
        let mut entries = state().lock().unwrap_or_else(|p| p.into_inner());
        // A later read can recover history that the startup read could not see.
        if merge_unread_activity(&mut entries) {
            bump_revision();
        }
        ipc::ok(activity_snapshot(&entries))
    })
    .await
}

#[tauri::command]
pub async fn clear_download_activity() -> IpcResult<DownloadActivitySnapshot> {
    crate::queue::run_blocking(clear_download_activity_blocking).await
}

fn clear_download_activity_blocking() -> IpcResult<DownloadActivitySnapshot> {
    let _writer = Writer::enter();
    let mut entries = state().lock().unwrap_or_else(|p| p.into_inner());
    if merge_unread_activity(&mut entries) {
        bump_revision();
    }
    if RELOAD_REQUIRED.load(Ordering::SeqCst) {
        return ipc::err(INTERNAL_ERROR, "Failed to load download activity.");
    }
    if let Err(error) = persist(&[]) {
        crate::logging::error(&format!("Failed to clear download activity: {error}"));
        return ipc::err(INTERNAL_ERROR, "Failed to clear download activity.");
    }
    entries.clear();
    PENDING.store(false, Ordering::SeqCst);
    RELOAD_REQUIRED.store(false, Ordering::SeqCst);
    bump_revision();
    let snapshot = activity_snapshot(&entries);
    drop(entries);
    crate::app_state::emit("download-activity-update", snapshot.clone());
    ipc::ok(snapshot)
}
