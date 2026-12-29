//! Persistent download queue (`download-queue.json` + backup) and the runner
//! that feeds queued items to the downloader one at a time.

use crate::constants::{
    MAX_EXTRACT_TEXT_BYTES, MAX_QUEUE_SIZE, MAX_QUEUE_URL_BYTES, MAX_REJECTED_REPORTED,
};
use crate::coordinator::{self, Command, QueueCommand, RunTicket};
use crate::downloader;
use crate::ipc::{
    self, FalliblePayload, IpcError, IpcResult, JsonObject, RawDownloadRequest, VALIDATION_ERROR,
};
use crate::types::{
    DownloadCompletion, DownloadRequestOptions, ExtractedQueueUrls, Outcome, Owner, QueueItem,
    QueueProgress, QueueReorderInput, QueueSnapshot, QueueStatus, QueueTextInput, Settings,
    SettingsTicket,
};
use crate::validation::{
    normalize_queue_url, redact_url_for_diagnostics, redact_urls_in_text, validate_file_location,
    validate_queue_item_id, validate_queue_reorder,
};
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::OnceLock;
use std::time::Duration;

/// Queue state. The coordinator thread owns the only copy; other threads read
/// it through coordinator requests.
#[derive(Default)]
pub(crate) struct QueueState {
    pub(crate) items: Vec<QueueItem>,
    pub(crate) revision: u64,
    pub(crate) running: bool,
    pub(crate) pause_reason: Option<PauseReason>,
    pub(crate) cancelled: bool,
    pub(crate) active_item_id: Option<String>,
    /// The session the runner registered for the active item. Cancels target
    /// it by id, so a cancel never reaches a session from a later run.
    pub(crate) active_session: Option<u64>,
    /// Advances each time a run starts. A cancel is applied only while the
    /// epoch it was taken in is still current.
    pub(crate) run_epoch: u64,
    pub(crate) runner_alive: bool,
    /// When the current run started. Progress weighting counts only items
    /// finished during this run, not results kept from earlier runs.
    pub(crate) run_started_at: u64,
    /// Set while `stop()` waits for the runner to exit, so a start cannot
    /// replace that runner and leave `stop()` waiting on the new one.
    pub(crate) stopping: bool,
    /// A startup read failed with an I/O error, not because the file was
    /// missing or damaged. While this is set, mutations are refused and saves
    /// are paused so the unread file is never replaced; a successful retry
    /// reconciles its items before any change.
    pub(crate) load_unavailable: Option<String>,
    /// How each item of the live run ended, the latest outcome per item.
    pub(crate) run_outcomes: HashMap<String, Outcome>,
    /// Totals for rows removed during this run. Only live IDs can be retried.
    pub(crate) retired: RunSummary,
    /// Set when a run drains by itself, until the coordinator announces it.
    pub(crate) drained: Option<RunSummary>,
}

#[derive(Clone, Copy)]
pub(crate) enum PauseReason {
    Settings,
    Window,
    Folder,
}

impl PauseReason {
    fn message(self) -> &'static str {
        match self {
            Self::Settings => "Queue paused. Review your saved settings and start the queue again.",
            Self::Window => "Queue paused while the window was closed. Start the queue to resume.",
            Self::Folder => "Queue paused. Choose a new folder for the pending item, then start the queue again.",
        }
    }
}

#[derive(Default)]
pub(crate) struct RunSummary {
    pub(crate) completed: usize,
    pub(crate) failed: usize,
}

impl QueueState {
    pub(crate) fn view(&self) -> QueueSnapshot {
        QueueSnapshot {
            revision: self.revision,
            // Display snapshots carry every row so a missed revision can be
            // recovered. The renderer acts by ID and never uses the saved
            // request. Keep it in the full read and persistence snapshots.
            items: self
                .items
                .iter()
                .map(|item| QueueItem {
                    id: item.id.clone(),
                    url: item.url.clone(),
                    status: item.status,
                    added_at: item.added_at,
                    started_at: item.started_at,
                    completed_at: item.completed_at,
                    request: None,
                    needs_folder: item.needs_folder,
                    playlist_refused: downloader::playlist_refused(item.error.as_deref())
                        .then_some(true),
                    filename: item.filename.clone(),
                    output_path: item.output_path.clone(),
                    size_bytes: item.size_bytes,
                    error: item.error.clone(),
                })
                .collect(),
            running: self.running,
            pause_reason: self.pause_reason.map(|reason| reason.message().to_owned()),
            #[cfg(feature = "e2e")]
            live_outcome_count: self.run_outcomes.len(),
        }
    }

    /// Drops the run's outcomes. A run the user stopped is not announced.
    pub(crate) fn forget_run(&mut self) {
        self.run_outcomes.clear();
        self.retired = RunSummary::default();
    }

    pub(crate) fn retire(&mut self, id: &str) {
        match self.run_outcomes.remove(id) {
            Some(Outcome::Success) => self.retired.completed += 1,
            Some(Outcome::Failed) => self.retired.failed += 1,
            _ => {}
        }
    }

    /// Ends the outcome collection of a run that drained by itself.
    fn summarize_run(&mut self) {
        let count = |wanted: Outcome| {
            self.run_outcomes
                .values()
                .filter(|outcome| **outcome == wanted)
                .count()
        };
        let completed = self.retired.completed + count(Outcome::Success);
        let failed = self.retired.failed + count(Outcome::Failed);
        self.forget_run();
        if completed + failed > 0 {
            self.drained = Some(RunSummary { completed, failed });
        }
    }
}

const MAX_QUEUE_FILE_BYTES: usize = 32 * 1024 * 1024;
// Longest error kept on a failed or cancelled row, on save and on load.
const MAX_QUEUE_ERROR_CHARS: usize = 2000;
// Reserve space for completion paths, filenames, and error messages.
pub(crate) const MAX_QUEUE_ADMISSION_BYTES: usize = 24 * 1024 * 1024;
struct RunnerFinished;

impl Drop for RunnerFinished {
    fn drop(&mut self) {
        coordinator::submit(Command::Queue(QueueCommand::RunnerExited));
    }
}

fn queue_path() -> std::path::PathBuf {
    crate::app_state::data_dir().join("download-queue.json")
}

fn backup_path() -> std::path::PathBuf {
    crate::app_state::data_dir().join("download-queue.backup.json")
}

type QueueWriter = dyn Fn(&Path, &Path, &[QueueItem]) -> Result<(), String> + Send + Sync;

/// File locations and the save function. Holds no mutable state.
struct QueuePersistence {
    primary: PathBuf,
    backup: PathBuf,
    writer: Box<QueueWriter>,
}

/// Revision bookkeeping for the writer. The writer thread owns the only copy,
/// so writes and flushes are serialized by that thread, not by a lock.
#[derive(Default)]
struct QueueWriteRevisions {
    highest_attempted: u64,
    last_persisted: u64,
}

impl QueuePersistence {
    fn with_writer<F>(primary: PathBuf, backup: PathBuf, writer: F) -> Self
    where
        F: Fn(&Path, &Path, &[QueueItem]) -> Result<(), String> + Send + Sync + 'static,
    {
        Self {
            primary,
            backup,
            writer: Box::new(writer),
        }
    }

    /// A delayed older snapshot is skipped after a newer revision was attempted,
    /// even if that write failed. A skipped flush is acknowledged only if an
    /// equal or newer revision was durably committed.
    fn persist(
        &self,
        revisions: &mut QueueWriteRevisions,
        revision: u64,
        snapshot: Vec<QueueItem>,
    ) -> Result<(), String> {
        if revision <= revisions.last_persisted {
            return Ok(());
        }
        if revision < revisions.highest_attempted {
            return Err(format!(
                "Queue revision {revision} was superseded by revision {}; retry the latest state before closing.",
                revisions.highest_attempted
            ));
        }
        revisions.highest_attempted = revision;
        (self.writer)(&self.primary, &self.backup, &snapshot)?;
        revisions.last_persisted = revision;
        Ok(())
    }

    fn flush(
        &self,
        revisions: &mut QueueWriteRevisions,
        revision: u64,
        snapshot: Vec<QueueItem>,
    ) -> Result<(), String> {
        self.persist(revisions, revision, snapshot)
    }
}

fn persist_queue_files(
    primary: &Path,
    backup: &Path,
    snapshot: &[QueueItem],
) -> Result<(), String> {
    let encoded = crate::fs_util::encode_list(snapshot)?;
    if encoded.len() > MAX_QUEUE_FILE_BYTES {
        return Err(
            "Queue exceeds its durable storage limit; the previous files were preserved.".into(),
        );
    }
    crate::fs_util::guard_before_replace(
        primary,
        MAX_QUEUE_FILE_BYTES as u64,
        crate::fs_util::is_list_file,
        |value| crate::fs_util::ensure_schema_not_newer(value, "Download queue"),
    )
    .map_err(|error| format!("Queue file {} was not replaced: {error}", primary.display()))?;
    let prior = crate::fs_util::read_bounded_bytes(primary, MAX_QUEUE_FILE_BYTES as u64)?;
    let unchanged = prior.as_deref() == Some(encoded.as_slice());
    if !unchanged {
        crate::fs_util::atomic_write(primary, &encoded).map_err(|error| {
            format!(
                "Could not atomically write queue file {}: {error}",
                primary.display()
            )
        })?;
    }
    // Commit the primary even when the backup is blocked. Refuse to replace a
    // backup whose schema cannot be inspected within the read limit.
    let backup_json = crate::fs_util::read_bounded_bytes(backup, MAX_QUEUE_FILE_BYTES as u64)
        .map_err(|error| format!("Could not read queue backup {}: {error}", backup.display()))?
        .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok());
    let previous_good = prior.as_deref().filter(|bytes| parses_as_list(bytes));
    if let Some(value) = backup_json {
        if crate::fs_util::schema_version_is_newer(&value) {
            notify_newer_backup_kept();
            return Ok(());
        }
        // Keep the last good generation if nothing changed, or if this save
        // recovered a missing or damaged primary.
        if (unchanged || previous_good.is_none()) && crate::fs_util::is_list_file(&value) {
            return Ok(());
        }
    }
    write_backup(backup, previous_good.unwrap_or(&encoded))
}

fn parses_as_list(raw: &[u8]) -> bool {
    serde_json::from_slice::<Value>(raw)
        .ok()
        .and_then(crate::fs_util::list_items)
        .is_some()
}

/// One warning per launch. The primary save succeeded, so this says so instead
/// of reusing the refused-write wording that says changes were not kept.
fn notify_newer_backup_kept() {
    use std::sync::atomic::{AtomicBool, Ordering};
    static NOTIFIED: AtomicBool = AtomicBool::new(false);
    if NOTIFIED.swap(true, Ordering::Relaxed) {
        return;
    }
    crate::logging::warn(
        "Kept the download queue backup written by a newer ROSI version; the current queue was saved to download-queue.json.",
    );
    crate::notices::show(
        "Newer Queue Backup Kept",
        "The download queue backup (download-queue.backup.json) was saved by a newer version of ROSI. This version kept that backup unchanged. The current queue is saved to download-queue.json. Reopen the newer ROSI version to work with its backup.",
        crate::notices::NoticeKind::Warning,
        false,
    );
}

/// A flush that changes the queue writes the backup, and a failed backup write
/// fails the flush. An unchanged flush writes it only when it is not good.
/// The backup holds the previous good generation, or the latest snapshot when
/// no good generation exists yet. A newer-schema, unreadable, or oversized
/// backup never reaches here; it is left as it was.
fn write_backup(backup: &Path, contents: &[u8]) -> Result<(), String> {
    crate::fs_util::atomic_write(backup, contents).map_err(|error| {
        format!(
            "Could not atomically write queue backup {}: {error}",
            backup.display()
        )
    })
}

fn persistence() -> &'static QueuePersistence {
    static PERSISTENCE: OnceLock<QueuePersistence> = OnceLock::new();
    PERSISTENCE.get_or_init(|| {
        QueuePersistence::with_writer(queue_path(), backup_path(), persist_queue_files)
    })
}

pub(crate) fn revisioned_snapshot(
    queue: &mut QueueState,
    increment_revision: bool,
) -> (u64, Vec<QueueItem>) {
    if increment_revision {
        queue.revision = queue.revision.saturating_add(1);
    }
    (queue.revision, queue.items.clone())
}

fn generate_id() -> String {
    format!("q_{}", crate::fs_util::uuid_v4())
}

fn positive_ms(value: Option<&Value>) -> Option<u64> {
    value
        .and_then(Value::as_f64)
        .filter(|n| n.is_finite() && *n > 0.0)
        .map(|n| n as u64)
}

fn normalize_item(value: &Value, used_ids: &mut HashSet<String>) -> Option<QueueItem> {
    let object = value.as_object()?;
    let url = normalize_queue_url(object.get("url").and_then(Value::as_str)?)?;
    let raw_id = object
        .get("id")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("");
    let mut id = if raw_id.len() <= 128 && crate::constants::is_safe_identifier(raw_id) {
        raw_id.to_string()
    } else {
        generate_id()
    };
    while used_ids.contains(&id) {
        id = generate_id();
    }
    used_ids.insert(id.clone());
    // Only terminal states survive a reload. An interrupted "downloading" item and
    // any unknown value restart as pending.
    let status = match object.get("status").and_then(Value::as_str) {
        Some("completed") => QueueStatus::Completed,
        Some("failed") => QueueStatus::Failed,
        Some("cancelled") => QueueStatus::Cancelled,
        _ => QueueStatus::Pending,
    };
    // A missing snapshot is a legacy URL-only row. A saved snapshot must
    // never take that fallback. Recheck its remaining fields independently
    // if the only invalid field was a destination that moved out of scope.
    let mut needs_folder = None;
    let request = match object.get("request").filter(|raw| !raw.is_null()) {
        None => None,
        Some(raw) => {
            let normalized = crate::activity::normalize_stored_request(Some(raw), Some(&url));
            Some(if let Some(valid) = normalized {
                valid
            } else {
                // The OS default can itself be ungranted (e.g. a disabled
                // XDG Downloads folder). A retry must provide a fresh path.
                needs_folder = Some(true);
                crate::activity::request_for_folder_retry(raw, &url)?
            })
        }
    };
    let mut item = QueueItem {
        id,
        url: url.clone(),
        status,
        added_at: positive_ms(object.get("addedAt")).unwrap_or_else(crate::app_state::now_ms),
        started_at: None,
        completed_at: None,
        request,
        needs_folder,
        playlist_refused: None,
        filename: None,
        output_path: None,
        size_bytes: None,
        error: None,
    };
    if status != QueueStatus::Pending {
        item.started_at = positive_ms(object.get("startedAt"));
        item.completed_at = positive_ms(object.get("completedAt"));
        item.filename = object
            .get("filename")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|name| !name.is_empty())
            .map(|name| name.chars().take(1024).collect());
        item.output_path = object
            .get("outputPath")
            .filter(|value| value.is_string())
            .and_then(|value| validate_file_location(value).ok());
        item.size_bytes = object
            .get("sizeBytes")
            .and_then(Value::as_f64)
            .filter(|n| n.is_finite() && *n >= 0.0)
            .map(|n| n as u64);
        if matches!(status, QueueStatus::Failed | QueueStatus::Cancelled) {
            item.error = object
                .get("error")
                .and_then(Value::as_str)
                .map(|error| error.chars().take(MAX_QUEUE_ERROR_CHARS).collect());
        }
    }
    Some(item)
}

/// How a queue file read ended. A missing file and damaged bytes are handled
/// by the existing fallback and recovery paths; an I/O error is a distinct
/// unavailable state that must not be treated as an absent file.
enum QueueRead {
    Loaded(Vec<QueueItem>),
    MissingOrDamaged,
    Unavailable(String),
}

fn read_queue_file(path: &Path) -> QueueRead {
    let bytes = match crate::fs_util::read_bounded_bytes(path, MAX_QUEUE_FILE_BYTES as u64) {
        Ok(Some(bytes)) => bytes,
        Ok(None) => return QueueRead::MissingOrDamaged,
        Err(error) => {
            crate::logging::warn(&format!("Could not read {}: {error}", path.display()));
            return QueueRead::Unavailable(error);
        }
    };
    // Invalid UTF-8 is damaged bytes, not an unavailable file: the normal save
    // guard copies it to a recovery file before replacing it.
    let raw = match String::from_utf8(bytes) {
        Ok(raw) => raw,
        Err(error) => {
            crate::logging::warn(&format!(
                "Could not read {}: it is not valid UTF-8: {error}",
                path.display()
            ));
            return QueueRead::MissingOrDamaged;
        }
    };
    let value = match serde_json::from_str::<Value>(&raw) {
        Ok(value) => value,
        Err(error) => {
            crate::logging::warn(&format!("Could not parse {}: {error}", path.display()));
            return QueueRead::MissingOrDamaged;
        }
    };
    let Some(list) = crate::fs_util::list_items(value) else {
        return QueueRead::MissingOrDamaged;
    };
    let mut used_ids = HashSet::new();
    let mut nonterminal = HashSet::new();
    let mut items = Vec::new();
    let mut dropped = 0usize;
    for raw in list.iter().take(MAX_QUEUE_SIZE) {
        let Some(item) = normalize_item(raw, &mut used_ids) else {
            dropped += 1;
            continue;
        };
        if item.status == QueueStatus::Pending && !nonterminal.insert(item.url.clone()) {
            dropped += 1;
            continue;
        }
        items.push(item);
    }
    if dropped > 0 {
        crate::logging::warn(&format!(
            "Dropped {dropped} queue item(s) that failed validation on load."
        ));
        // The next save rewrites this file without the dropped records, so
        // keep the original bytes first.
        match crate::fs_util::copy_to_recovery(path, MAX_QUEUE_FILE_BYTES as u64) {
            Ok(recovery) => crate::logging::warn(&format!(
                "Queue file {} preserved at {} before it was rewritten.",
                path.display(),
                recovery.display()
            )),
            Err(error) => crate::logging::error(&format!(
                "Could not preserve the original queue file {}: {error}",
                path.display()
            )),
        }
    }
    QueueRead::Loaded(items)
}

#[cfg(test)]
fn read_queue(path: &Path) -> Option<Vec<QueueItem>> {
    match read_queue_file(path) {
        QueueRead::Loaded(items) => Some(items),
        QueueRead::MissingOrDamaged | QueueRead::Unavailable(_) => None,
    }
}

/// The queue loaded at startup and, when set, why an I/O error prevented a
/// complete read. A missing or damaged file does not by itself set it.
pub(crate) struct QueueLoad {
    pub(crate) items: Vec<QueueItem>,
    pub(crate) unavailable: Option<String>,
}

fn read_persisted_files() -> QueueLoad {
    let mut unavailable = None;
    match read_queue_file(&queue_path()) {
        QueueRead::Loaded(items) => {
            return QueueLoad {
                items,
                unavailable: None,
            }
        }
        QueueRead::Unavailable(error) => {
            unavailable = Some(format!("download-queue.json: {error}"));
        }
        QueueRead::MissingOrDamaged => {}
    }
    match read_queue_file(&backup_path()) {
        QueueRead::Loaded(items) => {
            crate::logging::warn(
                "Primary queue file could not be read. Restoring queue from backup.",
            );
            QueueLoad { items, unavailable }
        }
        QueueRead::Unavailable(error) => {
            if unavailable.is_none() {
                unavailable = Some(format!("download-queue.backup.json: {error}"));
            }
            QueueLoad {
                items: Vec::new(),
                unavailable,
            }
        }
        QueueRead::MissingOrDamaged => QueueLoad {
            items: Vec::new(),
            unavailable,
        },
    }
}

/// Read the persisted queue. Called once, by the first caller that starts the
/// coordinator, so the coordinator thread itself never reads disk.
pub(crate) fn load_persisted() -> QueueLoad {
    #[cfg(feature = "e2e")]
    crate::app_state::hold_load("queue");
    read_persisted_files()
}

fn notify_load_unavailable_once(reason: &str) {
    static NOTIFIED: AtomicBool = AtomicBool::new(false);
    if NOTIFIED.swap(true, Ordering::Relaxed) {
        return;
    }
    let message = format!(
        "ROSI could not read the download queue ({reason}). Queue changes are paused so the existing file is not replaced. Make the file readable and try again, or restart ROSI."
    );
    crate::logging::warn(&message);
    crate::notices::show(
        "Download Queue Unavailable",
        &message,
        crate::notices::NoticeKind::Warning,
        false,
    );
}

/// What the caller may do after the writability check. A reconciled queue is
/// the file the fallback hid, so only an append is safe without the user
/// seeing it first.
#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum QueueAccess {
    Ready,
    Reconciled,
}

/// Re-read the queue files after a failed startup read, on the caller's thread
/// (the coordinator never reads disk). `Ok` means the coordinator owns the
/// file's items and may apply and save the requested change.
pub(crate) fn ensure_queue_writable() -> Result<QueueAccess, IpcError> {
    let startup_reason = match coordinator::load_status() {
        Ok(None) => return Ok(QueueAccess::Ready),
        Ok(Some(reason)) => reason,
        Err(error) => return Err(IpcError::new(crate::ipc::NOT_AVAILABLE, error)),
    };
    let load = read_persisted_files();
    if let Some(current) = load.unavailable {
        notify_load_unavailable_once(&current);
        return Err(IpcError::new(
            crate::ipc::NOT_AVAILABLE,
            format!(
                "The download queue could not be read ({current}). Queue changes are paused and the existing file is unchanged. Make the file readable and try again, or restart ROSI."
            ),
        ));
    }
    if coordinator::reconcile_loaded(load.items) {
        crate::logging::warn(&format!(
            "The download queue became readable after the startup read failed ({startup_reason}); reconciled it before applying changes."
        ));
    }
    // Even when another caller won the reconcile, this caller's view was the
    // fallback, so destructive commands must not act on the replacement yet.
    Ok(QueueAccess::Reconciled)
}

/// Addition only appends to the reconciled items, so it may be transparent.
/// Clear, remove, retry, reorder, start and cancel would act on a queue the
/// user has not seen; refuse once so the published update can be reviewed.
fn require_seen_queue(access: QueueAccess) -> Result<(), IpcError> {
    match access {
        QueueAccess::Ready => Ok(()),
        QueueAccess::Reconciled => Err(IpcError::new(
            crate::ipc::NOT_AVAILABLE,
            "The download queue changed because its save file became readable again. Review the updated queue and try again.",
        )),
    }
}

/// Commands for the single queue writer. `Debounced` asks for a write after
/// the settle window; `Flush` writes now and acknowledges the durable revision.
enum WriteRequest {
    Debounced,
    Flush(std::sync::mpsc::SyncSender<Result<u64, String>>),
}

const PERSIST_DEBOUNCE: Duration = Duration::from_millis(300);

/// The one thread that writes queue files. Writes never overlap: debounced
/// requests are coalesced, and a flush is served from the latest state.
fn writer() -> &'static std::sync::mpsc::Sender<WriteRequest> {
    static WRITER: OnceLock<std::sync::mpsc::Sender<WriteRequest>> = OnceLock::new();
    WRITER.get_or_init(|| {
        let (sender, receiver) = std::sync::mpsc::channel::<WriteRequest>();
        std::thread::spawn(move || writer_loop(receiver));
        sender
    })
}

fn writer_loop(receiver: std::sync::mpsc::Receiver<WriteRequest>) {
    let mut revisions = QueueWriteRevisions::default();
    while let Ok(first) = receiver.recv() {
        let mut flushes = Vec::new();
        match first {
            WriteRequest::Flush(ack) => flushes.push(ack),
            WriteRequest::Debounced => {
                // A flush arriving inside the window ends it early.
                let deadline = std::time::Instant::now() + PERSIST_DEBOUNCE;
                loop {
                    let remaining = deadline.saturating_duration_since(std::time::Instant::now());
                    match receiver.recv_timeout(remaining) {
                        Ok(WriteRequest::Flush(ack)) => {
                            flushes.push(ack);
                            break;
                        }
                        Ok(WriteRequest::Debounced) => {}
                        Err(_) => break,
                    }
                }
            }
        }
        while let Ok(next) = receiver.try_recv() {
            if let WriteRequest::Flush(ack) = next {
                flushes.push(ack);
            }
        }
        // Check after gathering this batch. A request that arrives after a
        // reconcile must get its own check, so this batch's fallback decision
        // can never acknowledge a newer accepted change as Ok(0). A missing
        // coordinator is a failed check, never permission to write.
        match coordinator::load_status() {
            Err(error) => {
                for ack in flushes {
                    let _ = ack.send(Err(error.clone()));
                }
                continue;
            }
            Ok(Some(_)) => {
                crate::logging::warn(
                    "Skipped the queue save: the startup queue file is still unreadable and unchanged.",
                );
                for ack in flushes {
                    let _ = ack.send(Ok(0));
                }
                continue;
            }
            Ok(None) => {}
        }
        if flushes.is_empty() {
            let Some((revision, snapshot)) = coordinator::request(|reply| {
                Command::Queue(QueueCommand::Snapshot { bump: false, reply })
            }) else {
                continue;
            };
            if let Err(error) = persistence().persist(&mut revisions, revision, snapshot) {
                crate::logging::error(&format!(
                    "Failed to persist queue revision {revision}: {error}"
                ));
            }
            continue;
        }
        let Some((revision, snapshot)) = coordinator::request(|reply| {
            Command::Queue(QueueCommand::Snapshot { bump: true, reply })
        }) else {
            for ack in flushes {
                let _ = ack.send(Err("Queue coordinator is not running.".into()));
            }
            continue;
        };
        if DEFER_IDLE_SAVE.load(Ordering::SeqCst) {
            for ack in flushes {
                let _ = ack.send(Ok(0));
            }
            continue;
        }
        let result = persistence()
            .flush(&mut revisions, revision, snapshot)
            .map(|()| revision);
        for ack in flushes {
            let _ = ack.send(result.clone());
        }
    }
}

/// A v4 component still needs importing. A close-only flush must not
/// create a v5 primary from the empty or fallback queue. The first real
/// change takes precedence, including a deliberate clear.
static DEFER_IDLE_SAVE: AtomicBool = AtomicBool::new(false);

pub(crate) fn defer_idle_save() {
    DEFER_IDLE_SAVE.store(true, Ordering::SeqCst);
}

/// Debounced (300 ms) background persistence.
pub(crate) fn schedule_persist() {
    DEFER_IDLE_SAVE.store(false, Ordering::SeqCst);
    let _ = writer().send(WriteRequest::Debounced);
}

/// Durably write the latest queue. A queue file owned by a newer ROSI version
/// is never rewritten; it is already the preserved state, so its refusal does
/// not block closing, restarting, or installing an update. A newer backup is
/// kept byte-for-byte while the current primary is still saved; an unreadable
/// or oversized backup fails the flush without being replaced. While the
/// startup read is unavailable and unreconciled the writer acknowledges
/// without touching a file, so an untouched close is not trapped.
pub fn flush() -> Result<(), String> {
    let (ack, acknowledged) = std::sync::mpsc::sync_channel(1);
    let result = match writer().send(WriteRequest::Flush(ack)) {
        Ok(()) => acknowledged
            .recv()
            .unwrap_or_else(|_| Err("Queue writer stopped before saving.".into())),
        Err(_) => Err("Queue writer is not running.".into()),
    };
    crate::logging::flush();
    match result {
        Err(_)
            if crate::fs_util::is_newer_schema_file(&queue_path(), MAX_QUEUE_FILE_BYTES as u64) =>
        {
            crate::logging::warn(
                "Kept the download queue written by a newer ROSI version; this session's queue changes were not saved.",
            );
            Ok(())
        }
        result => result.map(|_| ()),
    }
}

/// Folders queued requests target, for the startup staging sweep.
pub fn queued_output_folders() -> Vec<PathBuf> {
    coordinator::items()
        .iter()
        .filter(|item| item.needs_folder != Some(true))
        .filter_map(|item| item.request.as_ref())
        .map(|request| PathBuf::from(&request.output_path))
        .collect()
}

/// Load the persisted queue eagerly at startup.
pub fn init() {
    coordinator::init();
}

pub(crate) fn build_request(
    url: &str,
    settings: &Settings,
    overrides: Option<&RawDownloadRequest>,
) -> Result<DownloadRequestOptions, crate::ipc::IpcError> {
    crate::download_options::resolve_queue_request(settings, url, overrides)
}

/// Recheck every stored request at execution time. Only legacy rows without
/// any request may take the current media defaults, and they have no saved
/// permission to use a browser.
fn resolve_request(item: &QueueItem, settings: &Settings) -> Option<DownloadRequestOptions> {
    if item.needs_folder == Some(true) {
        return None;
    }
    if let Some(request) = &item.request {
        let stored = serde_json::to_value(request).ok()?;
        return crate::activity::normalize_stored_request(Some(&stored), Some(&item.url));
    }
    let mut request = build_request(&item.url, settings, None).ok()?;
    request.hook_browser = Some(false);
    Some(request)
}

pub(crate) fn clear_attempt(item: &mut QueueItem) {
    item.started_at = None;
    item.completed_at = None;
    item.filename = None;
    item.output_path = None;
    item.size_bytes = None;
    item.error = None;
}

fn synthetic_completion(
    item: &QueueItem,
    request: &DownloadRequestOptions,
    outcome: Outcome,
    message: &str,
) -> DownloadCompletion {
    let now = crate::app_state::now_ms();
    DownloadCompletion {
        id: crate::fs_util::uuid_v4(),
        session_id: None,
        owner: Owner::Queue,
        queue_item_id: Some(item.id.clone()),
        outcome,
        status_message: message.to_string(),
        url: item.url.clone(),
        profile: request.profile.clone(),
        preset_id: request.preset_id.clone(),
        preset_name: request.preset_name.clone(),
        request: request.clone(),
        filename: None,
        output_path: None,
        output_paths: None,
        failed_paths: None,
        saved_count: None,
        failed_count: None,
        partial_playlist: None,
        size_bytes: None,
        format: None,
        error: (outcome == Outcome::Failed).then(|| message.to_string()),
        started_at: item.started_at.unwrap_or(now),
        completed_at: now,
        request_id: None,
        playlist_refused: None,
    }
}

pub(crate) fn apply_completion(item: &mut QueueItem, completion: &DownloadCompletion) {
    item.status = match completion.outcome {
        Outcome::Success => QueueStatus::Completed,
        Outcome::Failed => QueueStatus::Failed,
        Outcome::Cancelled => QueueStatus::Cancelled,
    };
    item.request = Some(completion.request.clone());
    item.completed_at = Some(completion.completed_at);
    item.filename = completion.filename.clone();
    item.output_path = completion.output_path.clone();
    item.size_bytes = completion.size_bytes;
    // Capped here as well as on load, so a saved row reads back the same as the live one.
    item.error = completion
        .error
        .clone()
        .or_else(|| {
            (completion.outcome == Outcome::Failed).then(|| completion.status_message.clone())
        })
        .map(|error| error.chars().take(MAX_QUEUE_ERROR_CHARS).collect());
}

/// Apply a completion to the matching item (if still present). Returns true
/// when this completion ended the run.
pub(crate) fn apply_completion_in_state(
    queue: &mut QueueState,
    item_id: &str,
    completion: &DownloadCompletion,
) -> bool {
    if let Some(item) = queue.items.iter_mut().find(|item| item.id == item_id) {
        apply_completion(item, completion);
    }
    if queue.running {
        queue
            .run_outcomes
            .insert(item_id.to_string(), completion.outcome);
    }
    if queue.active_item_id.as_deref() == Some(item_id) {
        queue.active_item_id = None;
    }
    end_run_if_drained(queue)
}

/// Ends a live run once no item is left pending or downloading. Called in the
/// same coordinator turn as the completion, so a retry after this point sees the run
/// as over and leaves its item pending. The runner thread exits on its own.
/// Returns true when this call ended the run.
pub(crate) fn end_run_if_drained(queue: &mut QueueState) -> bool {
    let has_work = queue
        .items
        .iter()
        .any(|item| matches!(item.status, QueueStatus::Pending | QueueStatus::Downloading));
    if !queue.running || has_work {
        return false;
    }
    queue.running = false;
    queue.active_item_id = None;
    queue.summarize_run();
    true
}

/// Claim the next pending item for the runner. When nothing can be claimed,
/// the runner's run is over, so the state is reset and `None` is returned.
pub(crate) fn claim_next_in_state(queue: &mut QueueState) -> Option<QueueItem> {
    let next_index = queue
        .items
        .iter()
        .position(|item| item.status == QueueStatus::Pending);
    match next_index {
        Some(index) if queue.running && !queue.cancelled => {
            let item = &mut queue.items[index];
            clear_attempt(item);
            item.status = QueueStatus::Downloading;
            item.started_at = Some(crate::app_state::now_ms());
            let item = item.clone();
            queue.active_item_id = Some(item.id.clone());
            Some(item)
        }
        _ => {
            // Still running here means the last pending rows were removed.
            if queue.running && !queue.cancelled {
                queue.summarize_run();
            } else {
                queue.forget_run();
            }
            queue.running = false;
            queue.cancelled = false;
            queue.active_item_id = None;
            None
        }
    }
}

/// Record a session's terminal result for its item. The coordinator applies it
/// and publishes the queue; the activity record follows.
fn finish_item(item_id: &str, completion: DownloadCompletion) {
    let _ = coordinator::request(|reply| {
        Command::Queue(QueueCommand::ItemFinished {
            item_id: item_id.to_string(),
            completion: Box::new(completion.clone()),
            reply,
        })
    });
    #[cfg(feature = "e2e")]
    {
        let hold = crate::app_state::data_dir().join("e2e-hold-after-queue-item");
        let deadline = std::time::Instant::now() + Duration::from_secs(20);
        while hold.is_file() && std::time::Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(25));
        }
    }
    crate::activity::record(&completion);
}

/// Progress for an item the runner is about to start: items finished during
/// this run plus everything still pending or downloading.
pub(crate) fn progress_for(queue: &QueueState, item_id: &str) -> QueueProgress {
    let run_started_at = queue.run_started_at;
    let finished_this_run = |entry: &&QueueItem| {
        matches!(
            entry.status,
            QueueStatus::Completed | QueueStatus::Failed | QueueStatus::Cancelled
        ) && entry
            .completed_at
            .is_some_and(|completed| completed >= run_started_at)
    };
    let completed_items = queue.items.iter().filter(finished_this_run).count();
    let remaining = queue
        .items
        .iter()
        .filter(|entry| {
            matches!(
                entry.status,
                QueueStatus::Pending | QueueStatus::Downloading
            )
        })
        .count();
    QueueProgress {
        completed_items,
        queue_total: completed_items + remaining,
        queue_item_id: Some(item_id.to_string()),
    }
}

/// Non-terminal URLs, checked before building requests so duplicates are
/// skipped without reading settings. The coordinator checks again at admission.
fn nonterminal_urls() -> HashSet<String> {
    coordinator::items()
        .iter()
        .filter(|item| matches!(item.status, QueueStatus::Pending | QueueStatus::Downloading))
        .map(|item| item.url.clone())
        .collect()
}

/// Runner thread for one queue run. It does the settings, request, and
/// download waits; every queue transition is a coordinator request.
pub(crate) fn run_queue(ticket: SettingsTicket, first: Settings) {
    let _finished = RunnerFinished;
    let mut approved = Some(first);
    loop {
        let Some(Some(item)) =
            coordinator::request(|reply| Command::Queue(QueueCommand::ClaimNext { reply }))
        else {
            return;
        };
        let pause = |reason: PauseReason| {
            crate::logging::warn(reason.message());
            let _ = coordinator::request(|reply| {
                Command::Queue(QueueCommand::PauseRun {
                    item_id: item.id.clone(),
                    reason,
                    reply,
                })
            });
        };
        if crate::app_state::main_window().is_none() {
            pause(PauseReason::Window);
            return;
        }
        // The first claim uses the exact Start approval. Later claims read
        // accepted in-app edits but must still pass the original privacy epoch,
        // schema and failed-save checks. This runner is a blocking thread.
        let settings = match approved.take() {
            Some(settings) => settings,
            None => match crate::settings::barrier_for_media(&ticket) {
                Ok(settings) => settings,
                Err(_) => {
                    pause(PauseReason::Settings);
                    return;
                }
            },
        };
        let Some(request) = resolve_request(&item, &settings) else {
            pause(PauseReason::Folder);
            return;
        };
        let resolved = crate::download_options::resolve_stored(&settings, request);
        let request = resolved.request.clone();
        let Some(progress) = coordinator::request(|reply| {
            Command::Queue(QueueCommand::Prepare {
                item_id: item.id.clone(),
                request: Box::new(request.clone()),
                reply,
            })
        }) else {
            return;
        };
        let (completion_sink, completions) = std::sync::mpsc::channel::<DownloadCompletion>();
        let started = loop {
            let wanted = coordinator::request(|reply| {
                Command::Queue(QueueCommand::Attempt {
                    item_id: item.id.clone(),
                    reply,
                })
            })
            .unwrap_or(false);
            if !wanted {
                break false;
            }
            if let Some(blocking) = downloader::blocking_session(Owner::Queue) {
                // A manual download that was accepted just before the queue
                // started still holds the slot. Wait for its finalization ack
                // instead of failing this and every later item.
                // A queue cancel or stop ends this wait without the download.
                coordinator::await_session_or_cancel(blocking);
                continue;
            }
            // Runs once the session is installed and before any process
            // starts. A cancel that landed while the runner was starting
            // applies to the session here.
            let after_install = |session_id: u64| -> Option<bool> {
                coordinator::request(|reply| {
                    Command::Queue(QueueCommand::SessionStarted { session_id, reply })
                })
                .flatten()
            };
            match downloader::start_download(
                resolved.clone(),
                Owner::Queue,
                None,
                Some(progress.clone()),
                completion_sink.clone(),
                after_install,
            ) {
                Ok(_session_id) => break true,
                // The conflict names the session holding the slot. This runner
                // has no session of its own yet, so the wait cannot be on itself.
                Err(conflict) => coordinator::await_session_or_cancel(conflict.session_id),
            }
        };
        // Once started, the coordinator holds the only remaining sender, so
        // this receive ends when the session's terminal result is delivered.
        drop(completion_sink);
        if !started {
            // Cancelled or cleared before the download started: the runner owns
            // this item, so it records exactly one outcome for it.
            let completion = synthetic_completion(
                &item,
                &request,
                Outcome::Cancelled,
                downloader::CANCELLED_STATUS,
            );
            let recorded = coordinator::request(|reply| {
                Command::Queue(QueueCommand::ItemUnstarted {
                    item_id: item.id.clone(),
                    completion: Box::new(completion.clone()),
                    reply,
                })
            })
            .unwrap_or(false);
            if recorded {
                crate::activity::record(&completion);
            }
            continue;
        }
        match completions.recv() {
            Ok(completion) => finish_item(&item.id, completion),
            Err(_) => finish_item(
                &item.id,
                synthetic_completion(
                    &item,
                    &request,
                    Outcome::Failed,
                    "Download ended without a result.",
                ),
            ),
        }
    }
}

#[cfg(test)]
mod persistence_tests {
    use super::*;
    use serde_json::json;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::{mpsc, Mutex};

    struct TestDirectory(std::path::PathBuf);

    impl TestDirectory {
        fn new() -> Self {
            let path = std::env::temp_dir().join(format!(
                "rosi-queue-persistence-{}",
                crate::fs_util::uuid_v4()
            ));
            std::fs::create_dir(&path).expect("create isolated queue directory");
            Self(path)
        }
    }

    impl Drop for TestDirectory {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn item(id: &str, url: &str) -> QueueItem {
        QueueItem {
            id: id.into(),
            url: url.into(),
            status: QueueStatus::Pending,
            added_at: 1,
            started_at: None,
            completed_at: None,
            request: None,
            needs_folder: None,
            playlist_refused: None,
            filename: None,
            output_path: None,
            size_bytes: None,
            error: None,
        }
    }

    #[test]
    fn flush_waits_for_the_serial_writer_and_leaves_primary_and_backup_at_latest_revision() {
        let directory = TestDirectory::new();
        let primary = directory.0.join("download-queue.json");
        let backup = directory.0.join("download-queue.backup.json");
        let calls = AtomicUsize::new(0);
        let (started_tx, started_rx) = mpsc::channel();
        let (release_tx, release_rx) = mpsc::channel();
        // The writer closure must be Sync, and a Receiver is not, so it is wrapped.
        let release_rx = Mutex::new(release_rx);
        let persistence = QueuePersistence::with_writer(
            primary.clone(),
            backup.clone(),
            move |primary, backup, snapshot| {
                if calls.fetch_add(1, Ordering::SeqCst) == 0 {
                    started_tx.send(()).expect("notify first write start");
                    release_rx
                        .lock()
                        .unwrap_or_else(|poisoned| poisoned.into_inner())
                        .recv()
                        .expect("release first write");
                }
                persist_queue_files(primary, backup, snapshot)
            },
        );

        // One owner thread runs every write and flush in order, as the writer does.
        type Job = (u64, Vec<QueueItem>, mpsc::Sender<Result<(), String>>);
        let (jobs_tx, jobs_rx) = mpsc::channel::<Job>();
        let owner = std::thread::spawn(move || {
            let mut revisions = QueueWriteRevisions::default();
            let _ = persistence.persist(
                &mut revisions,
                1,
                vec![item("old", "https://queue.invalid/old")],
            );
            while let Ok((revision, snapshot, ack)) = jobs_rx.recv() {
                let _ = ack.send(persistence.flush(&mut revisions, revision, snapshot));
            }
        });
        started_rx
            .recv_timeout(Duration::from_secs(2))
            .expect("first write reached the controlled delay");

        let (ack_tx, ack_rx) = mpsc::channel();
        let latest = item("latest", "https://queue.invalid/latest");
        jobs_tx
            .send((2, vec![latest], ack_tx))
            .expect("queue the latest flush behind the first write");
        assert!(ack_rx.recv_timeout(Duration::from_millis(50)).is_err());

        release_tx.send(()).expect("release older serialized write");
        ack_rx
            .recv_timeout(Duration::from_secs(5))
            .expect("flush acknowledges the latest write")
            .expect("latest primary and backup writes succeed");
        drop(jobs_tx);
        owner.join().expect("owner thread exits after its jobs end");

        let ids = |path: &Path| -> Vec<String> {
            let saved: Value = serde_json::from_slice(
                &std::fs::read(path).expect("persisted queue file is readable"),
            )
            .expect("persisted queue JSON is complete");
            crate::fs_util::list_items(saved)
                .expect("persisted queue has an item list")
                .iter()
                .filter_map(|entry| entry.get("id").and_then(Value::as_str))
                .map(str::to_string)
                .collect()
        };
        assert_eq!(ids(&primary), ["latest"]);
        // The backup keeps the previous generation instead of copying the primary.
        assert_eq!(ids(&backup), ["old"]);
    }

    #[test]
    fn flush_returns_the_persistence_error_instead_of_acknowledging_durability() {
        let directory = TestDirectory::new();
        let primary = directory.0.join("download-queue.json");
        let backup = directory.0.join("download-queue.backup.json");
        let calls = AtomicUsize::new(0);
        let persistence =
            QueuePersistence::with_writer(primary, backup, move |primary, backup, snapshot| {
                if calls.fetch_add(1, Ordering::SeqCst) == 0 {
                    return Err("controlled disk-full failure".into());
                }
                persist_queue_files(primary, backup, snapshot)
            });
        let mut revisions = QueueWriteRevisions::default();

        assert!(persistence
            .flush(
                &mut revisions,
                1,
                vec![item("failed", "https://queue.invalid/failed")],
            )
            .is_err());
        persistence
            .flush(
                &mut revisions,
                2,
                vec![item("saved", "https://queue.invalid/saved")],
            )
            .expect("a later successful flush can be acknowledged");
    }

    fn raw_item(id: &str, status: Value) -> Value {
        json!({
            "id": id,
            "url": format!("https://example.com/{id}"),
            "status": status,
            "addedAt": 1,
            "startedAt": 10,
            "completedAt": 20,
            "filename": "video.mp4",
            "sizeBytes": 5,
            "error": "boom"
        })
    }

    fn with_url(mut value: Value, url: &str) -> Value {
        value["url"] = json!(url);
        value
    }

    fn write_json(path: &Path, value: &Value) {
        std::fs::write(path, serde_json::to_vec(value).expect("encode fixture"))
            .expect("write queue fixture");
    }

    fn statuses_of(items: &[QueueItem]) -> Vec<Value> {
        serde_json::to_value(items)
            .expect("items serialize")
            .as_array()
            .expect("items are an array")
            .iter()
            .map(|entry| entry["status"].clone())
            .collect()
    }

    #[test]
    fn each_status_round_trips_through_the_item_json_unchanged() {
        for status in ["pending", "downloading", "completed", "failed", "cancelled"] {
            let raw = raw_item("q_round", json!(status));
            let item: QueueItem = serde_json::from_value(raw.clone()).expect("item deserializes");
            assert_eq!(serde_json::to_value(&item).expect("item serializes"), raw);
        }
        let minimal = json!({
            "id": "q_min",
            "url": "https://example.com/min",
            "status": "pending",
            "addedAt": 1
        });
        let item: QueueItem =
            serde_json::from_value(minimal.clone()).expect("minimal item deserializes");
        assert_eq!(
            serde_json::to_value(&item).expect("item serializes"),
            minimal
        );
    }

    #[test]
    fn persisted_file_keeps_envelope_and_lowercase_statuses_including_downloading() {
        let directory = TestDirectory::new();
        let primary = directory.0.join("download-queue.json");
        let backup = directory.0.join("download-queue.backup.json");
        let statuses = ["pending", "downloading", "completed", "failed", "cancelled"];
        let items: Vec<QueueItem> = statuses
            .iter()
            .enumerate()
            .map(|(index, status)| {
                serde_json::from_value(raw_item(&format!("q_disk_{index}"), json!(status)))
                    .expect("fixture item deserializes")
            })
            .collect();
        persist_queue_files(&primary, &backup, &items).expect("write queue files");

        let expected: Vec<Value> = statuses.iter().map(|status| json!(status)).collect();
        for path in [&primary, &backup] {
            let saved: Value =
                serde_json::from_slice(&std::fs::read(path).expect("queue file is readable"))
                    .expect("queue file is JSON");
            assert_eq!(saved["schemaVersion"], json!(1));
            let on_disk: Vec<Value> = saved["items"]
                .as_array()
                .expect("items array")
                .iter()
                .map(|entry| entry["status"].clone())
                .collect();
            assert_eq!(on_disk, expected);
        }

        // Reloading turns the interrupted "downloading" item back into pending.
        let reloaded = read_queue(&primary).expect("persisted queue reloads");
        let reloaded_statuses = statuses_of(&reloaded);
        assert_eq!(
            reloaded_statuses,
            ["pending", "pending", "completed", "failed", "cancelled"]
                .iter()
                .map(|status| json!(status))
                .collect::<Vec<_>>()
        );
    }

    #[test]
    fn legacy_bare_array_and_items_wrapper_load_with_per_status_fields() {
        let directory = TestDirectory::new();
        let bare = directory.0.join("legacy-array.json");
        write_json(
            &bare,
            &json!([
                raw_item("q_done", json!("completed")),
                raw_item("q_failed", json!("failed")),
                raw_item("q_cancelled", json!("cancelled")),
                raw_item("q_waiting", json!("pending")),
            ]),
        );
        let loaded = read_queue(&bare).expect("ROSI 4 bare array loads");
        assert_eq!(
            serde_json::to_value(&loaded).expect("items serialize"),
            json!([
                {
                    "id": "q_done",
                    "url": "https://example.com/q_done",
                    "status": "completed",
                    "addedAt": 1,
                    "startedAt": 10,
                    "completedAt": 20,
                    "filename": "video.mp4",
                    "sizeBytes": 5
                },
                {
                    "id": "q_failed",
                    "url": "https://example.com/q_failed",
                    "status": "failed",
                    "addedAt": 1,
                    "startedAt": 10,
                    "completedAt": 20,
                    "filename": "video.mp4",
                    "sizeBytes": 5,
                    "error": "boom"
                },
                {
                    "id": "q_cancelled",
                    "url": "https://example.com/q_cancelled",
                    "status": "cancelled",
                    "addedAt": 1,
                    "startedAt": 10,
                    "completedAt": 20,
                    "filename": "video.mp4",
                    "sizeBytes": 5,
                    "error": "boom"
                },
                {
                    "id": "q_waiting",
                    "url": "https://example.com/q_waiting",
                    "status": "pending",
                    "addedAt": 1
                }
            ])
        );

        let wrapped = directory.0.join("wrapped.json");
        write_json(
            &wrapped,
            &json!({"schemaVersion": 1, "items": [raw_item("q_wrapped", json!("failed"))]}),
        );
        assert_eq!(
            statuses_of(&read_queue(&wrapped).expect("items wrapper loads")),
            [json!("failed")]
        );
    }

    #[test]
    fn interrupted_downloading_item_reloads_as_pending_without_attempt_fields() {
        let directory = TestDirectory::new();
        let path = directory.0.join("download-queue.json");
        write_json(
            &path,
            &json!({"schemaVersion": 1, "items": [raw_item("q_live", json!("downloading"))]}),
        );
        let loaded = read_queue(&path).expect("interrupted queue loads");
        assert_eq!(
            serde_json::to_value(&loaded).expect("items serialize"),
            json!([{
                "id": "q_live",
                "url": "https://example.com/q_live",
                "status": "pending",
                "addedAt": 1
            }])
        );
    }

    #[test]
    fn unknown_and_odd_statuses_normalize_to_pending_and_keep_the_item() {
        let odd = [
            json!("running"),
            json!(""),
            json!("Completed"),
            json!("FAILED"),
            json!(5),
            json!(null),
            json!(["failed"]),
        ];
        for (index, status) in odd.into_iter().enumerate() {
            let id = format!("q_odd_{index}");
            let raw = raw_item(&id, status);
            let item = normalize_item(&raw, &mut HashSet::new()).expect("odd status keeps item");
            assert_eq!(
                serde_json::to_value(&item).expect("item serializes"),
                json!({
                    "id": id,
                    "url": format!("https://example.com/{id}"),
                    "status": "pending",
                    "addedAt": 1
                })
            );
        }

        let mut missing = raw_item("q_missing", json!("pending"));
        missing
            .as_object_mut()
            .expect("fixture is an object")
            .remove("status");
        let item = normalize_item(&missing, &mut HashSet::new()).expect("missing status is kept");
        assert_eq!(statuses_of(&[item]), [json!("pending")]);
    }

    #[test]
    fn duplicate_urls_dedupe_only_among_normalized_pending_items() {
        let directory = TestDirectory::new();
        let path = directory.0.join("download-queue.json");
        let shared = "https://example.com/shared";
        write_json(
            &path,
            &json!([
                with_url(raw_item("a1", json!("downloading")), shared),
                with_url(raw_item("a2", json!("downloading")), shared),
                with_url(raw_item("a3", json!("pending")), shared),
                with_url(raw_item("a4", json!("completed")), shared),
                with_url(raw_item("a5", json!("completed")), shared),
            ]),
        );
        let loaded = read_queue(&path).expect("duplicate queue loads");
        let ids: Vec<&str> = loaded.iter().map(|item| item.id.as_str()).collect();
        assert_eq!(ids, ["a1", "a4", "a5"]);
        assert_eq!(
            statuses_of(&loaded),
            [json!("pending"), json!("completed"), json!("completed")]
        );
    }

    #[test]
    fn corrupt_primary_reads_as_unreadable_so_backup_fallback_can_run() {
        let directory = TestDirectory::new();
        let path = directory.0.join("download-queue.json");
        std::fs::write(&path, "{\"schemaVersion\":1,\"items\":[").expect("write corrupt file");
        assert!(read_queue(&path).is_none());
    }
}

pub fn is_running() -> bool {
    coordinator::is_running()
}

/// Stop the runner and any active download (window close / quit / restart).
/// The interrupted item goes back to pending, so it runs again on the next
/// start instead of looking like the user cancelled it.
pub fn stop() {
    coordinator::stop();
}

#[derive(serde::Serialize)]
pub struct AddResult {
    pub(crate) added: usize,
    pub(crate) skipped: usize,
}

/// True for a token that names a scheme or `www.` host, so refusing it is worth
/// reporting. Plain words are skipped.
fn looks_like_link(token: &str) -> bool {
    token.contains("://") || token.to_ascii_lowercase().starts_with("www.")
}

/// Splits pasted text into queue links with the same rules a queue add
/// applies. Blank and `#` comment lines are skipped.
#[tauri::command]
pub fn extract_queue_urls(input: FalliblePayload<QueueTextInput>) -> IpcResult<ExtractedQueueUrls> {
    input
        .into_typed(VALIDATION_ERROR, "Text must be a string.")
        .and_then(|input| split_links(&input.text))
        .into()
}

pub(crate) fn split_links(text: &str) -> Result<ExtractedQueueUrls, IpcError> {
    if text.len() > MAX_EXTRACT_TEXT_BYTES {
        return Err(IpcError::new(
            VALIDATION_ERROR,
            "Pasted links must not exceed 256 KiB.",
        ));
    }
    let mut urls = Vec::new();
    let mut seen = HashSet::new();
    let mut rejected = Vec::new();
    let mut rejected_count = 0;
    for line in text.lines() {
        let line = line.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        for token in line.split_whitespace() {
            let accepted = if token.len() > MAX_QUEUE_URL_BYTES {
                None
            } else {
                normalize_queue_url(token)
            };
            match accepted {
                Some(url) => {
                    if seen.insert(url.clone()) {
                        urls.push(url);
                    }
                }
                None if looks_like_link(token) => {
                    rejected_count += 1;
                    if rejected.len() < MAX_REJECTED_REPORTED {
                        rejected.push(token.to_string());
                    }
                }
                None => {}
            }
        }
    }
    Ok(ExtractedQueueUrls {
        urls,
        rejected,
        rejected_count,
    })
}

/// Runs a command body that reads settings, takes locks, or waits on the
/// coordinator on the blocking pool, so the async runtime (which also drives
/// the download proxy) never stalls on it.
pub(crate) async fn run_blocking<T, F>(work: F) -> IpcResult<T>
where
    T: serde::Serialize + Send + 'static,
    F: FnOnce() -> IpcResult<T> + Send + 'static,
{
    tauri::async_runtime::spawn_blocking(work)
        .await
        .unwrap_or_else(|error| ipc::err(crate::ipc::INTERNAL_ERROR, error.to_string()))
}

pub(crate) fn check_batch_size(count: usize) -> Result<(), IpcError> {
    if count > MAX_QUEUE_SIZE {
        return Err(IpcError::new(
            VALIDATION_ERROR,
            format!("Queue limit reached (max {MAX_QUEUE_SIZE} items)."),
        ));
    }
    Ok(())
}

/// Queue links a submission resolved itself. `strict` as in `add_rows`.
pub(crate) fn add_links(
    urls: Vec<String>,
    strict: bool,
    request_id: String,
    resolve: impl Fn(&str) -> Result<DownloadRequestOptions, IpcError>,
) -> IpcResult<AddResult> {
    if let Err(error) = check_batch_size(urls.len()).and_then(|()| ensure_queue_writable()) {
        return ipc::from_error(error);
    }
    add_rows(urls, strict, Some(request_id), resolve)
}

/// Build a row per new link and admit them. `strict` means the caller chose
/// options of its own, so one that cannot be resolved refuses the whole add.
/// Otherwise the row is stored without a snapshot. Call it only once the queue
/// is known to be writable.
pub(crate) fn add_rows(
    urls: Vec<String>,
    strict: bool,
    request_id: Option<String>,
    resolve: impl Fn(&str) -> Result<DownloadRequestOptions, IpcError>,
) -> IpcResult<AddResult> {
    let nonterminal = nonterminal_urls();
    let mut batch = HashSet::new();
    let mut pending = Vec::new();
    let input_count = urls.len();
    let mut valid = 0;
    let mut skipped = 0;
    for raw in urls {
        if raw.len() > MAX_QUEUE_URL_BYTES {
            return ipc::err(VALIDATION_ERROR, "Queue URLs must not exceed 64 KiB.");
        }
        let Some(url) = normalize_queue_url(&raw) else {
            skipped += 1;
            continue;
        };
        valid += 1;
        if nonterminal.contains(&url) || batch.contains(&url) {
            skipped += 1;
            continue;
        }
        let request = match resolve(&url) {
            Ok(request) => Some(request),
            Err(error) if strict => return ipc::from_error(error),
            Err(error) => {
                crate::logging::warn(&format!(
                    "Queued {} without a request snapshot: {}",
                    redact_url_for_diagnostics(&url),
                    redact_urls_in_text(&error.message)
                ));
                None
            }
        };
        batch.insert(url.clone());
        pending.push(QueueItem {
            id: generate_id(),
            url,
            status: QueueStatus::Pending,
            added_at: crate::app_state::now_ms(),
            started_at: None,
            completed_at: None,
            request,
            needs_folder: None,
            playlist_refused: None,
            filename: None,
            output_path: None,
            size_bytes: None,
            error: None,
        });
    }
    if valid == 0 {
        if input_count > 0 {
            return ipc::ok(AddResult { added: 0, skipped });
        }
        return ipc::err(VALIDATION_ERROR, "No valid URLs provided.");
    }
    #[cfg(feature = "e2e")]
    if std::fs::remove_file(crate::app_state::data_dir().join("e2e-delay-admission")).is_ok() {
        std::thread::sleep(std::time::Duration::from_secs(2));
    }
    coordinator::admit_items(pending, skipped, request_id)
}

/// The renderer sends the bare ID string. A non-string is refused with the
/// ID message before the identifier policy runs.
fn typed_queue_item_id(id: FalliblePayload<String>) -> Result<String, IpcError> {
    let raw = id.into_typed(VALIDATION_ERROR, "Queue item ID must be a string.")?;
    validate_queue_item_id(&raw)
}

#[tauri::command]
pub async fn remove_from_queue(id: FalliblePayload<String>) -> IpcResult<()> {
    run_blocking(move || match typed_queue_item_id(id) {
        Ok(id) => {
            if let Err(error) = ensure_queue_writable().and_then(require_seen_queue) {
                return ipc::from_error(error);
            }
            coordinator::remove_item(id)
        }
        Err(error) => ipc::from_error(error),
    })
    .await
}

#[tauri::command]
pub async fn retry_queue_item(
    id: FalliblePayload<String>,
    output_path: Option<String>,
    entire_playlist: Option<bool>,
) -> IpcResult<()> {
    run_blocking(move || match typed_queue_item_id(id) {
        Ok(id) => {
            if let Err(error) = ensure_queue_writable().and_then(require_seen_queue) {
                return ipc::from_error(error);
            }
            let replacement = if let Some(folder) = output_path {
                // The caller may replace only the destination. Recover the
                // choices from the coordinator and validate off its thread.
                let Some(row) = coordinator::items()
                    .into_iter()
                    .find(|row| row.id == id && row.needs_folder == Some(true))
                else {
                    return ipc::err(VALIDATION_ERROR, "This row does not need a new folder.");
                };
                let mut request = row.request.unwrap_or_default();
                request.output_path = folder;
                let stored = serde_json::to_value(request).ok();
                let Some(validated) =
                    crate::activity::normalize_stored_request(stored.as_ref(), Some(&row.url))
                else {
                    return ipc::err(crate::ipc::INVALID_PATH, "Choose a valid download folder.");
                };
                Some(Box::new(validated))
            } else {
                None
            };
            coordinator::retry_item(id, replacement, entire_playlist == Some(true))
        }
        Err(error) => ipc::from_error(error),
    })
    .await
}

#[tauri::command]
pub async fn reorder_queue_item(
    request: FalliblePayload<JsonObject<QueueReorderInput>>,
) -> IpcResult<()> {
    run_blocking(move || match validate_queue_reorder(request) {
        Ok((id, up)) => {
            if let Err(error) = ensure_queue_writable().and_then(require_seen_queue) {
                return ipc::from_error(error);
            }
            coordinator::reorder_item(id, up)
        }
        Err(error) => ipc::from_error(error),
    })
    .await
}

#[tauri::command]
pub async fn clear_queue() -> IpcResult<()> {
    tauri::async_runtime::spawn_blocking(clear_queue_blocking)
        .await
        .unwrap_or_else(|error| ipc::err(crate::ipc::INTERNAL_ERROR, error.to_string()))
}

fn clear_queue_blocking() -> IpcResult<()> {
    let _admission = match crate::updater::admit_change() {
        Ok(permit) => permit,
        Err(error) => return ipc::from_error(error),
    };
    if let Err(error) = ensure_queue_writable().and_then(require_seen_queue) {
        return ipc::from_error(error);
    }
    let Some(ticket) =
        coordinator::request(|reply| Command::Queue(QueueCommand::ClearBegin { reply }))
    else {
        return ipc::err(
            crate::ipc::INTERNAL_ERROR,
            "Queue coordinator is not running.",
        );
    };
    if let Some(session) = ticket.session.filter(|_| ticket.running) {
        // Completes the running session synchronously; its result reaches the
        // runner, which records the cancelled outcome.
        downloader::cancel_owned_session_by_id(session, Owner::Queue, true);
    }
    match coordinator::request(|reply| Command::Queue(QueueCommand::ClearItems { reply })) {
        Some(()) => ipc::ok(()),
        None => ipc::err(
            crate::ipc::INTERNAL_ERROR,
            "Queue coordinator is not running.",
        ),
    }
}

/// Remove every completed, failed or cancelled item. Pending and active items
/// stay, so this never interrupts a run.
#[tauri::command]
pub async fn clear_finished_queue() -> IpcResult<RemovedCount> {
    run_blocking(|| {
        let _admission = match crate::updater::admit_change() {
            Ok(permit) => permit,
            Err(error) => return ipc::from_error(error),
        };
        if let Err(error) = ensure_queue_writable().and_then(require_seen_queue) {
            return ipc::from_error(error);
        }
        match coordinator::clear_finished_items() {
            Some(removed) => ipc::ok(RemovedCount { removed }),
            None => ipc::err(
                crate::ipc::INTERNAL_ERROR,
                "Queue coordinator is not running.",
            ),
        }
    })
    .await
}

#[derive(serde::Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
pub struct RemovedCount {
    pub(crate) removed: usize,
}

#[tauri::command]
pub async fn get_queue() -> Vec<QueueItem> {
    match tauri::async_runtime::spawn_blocking(coordinator::items).await {
        Ok(items) => items,
        Err(error) => {
            crate::logging::error(&format!("Failed to read the download queue: {error}"));
            Vec::new()
        }
    }
}

/// The complete view for startup, with the same revision and run state as
/// queue-update. The array-only read remains available for older callers.
#[tauri::command]
pub async fn get_queue_snapshot() -> Result<QueueSnapshot, String> {
    tauri::async_runtime::spawn_blocking(|| {
        coordinator::request(|reply| Command::Queue(QueueCommand::View { reply }))
            .ok_or_else(|| "Queue coordinator is not running.".to_string())
    })
    .await
    .map_err(|error| error.to_string())?
}

/// Start only after the renderer's edits have reached disk. A refusal's
/// `details` is `settings`.
#[tauri::command]
pub async fn start_queue(ticket: Option<SettingsTicket>) -> IpcResult<Started> {
    run_blocking(move || start_queue_blocking(ticket)).await
}

fn start_queue_blocking(ticket: Option<SettingsTicket>) -> IpcResult<Started> {
    #[cfg(feature = "e2e")]
    let ticket = ticket.unwrap_or_else(crate::settings::current_ticket);
    #[cfg(not(feature = "e2e"))]
    let Some(ticket) = ticket
    else {
        return ipc::err(VALIDATION_ERROR, "A settings ticket is required.");
    };
    let settings = match crate::settings::barrier_for_media(&ticket) {
        Ok(settings) => settings,
        Err(mut error) => {
            error.details = Some("settings".into());
            return ipc::from_error(error);
        }
    };
    if let Err(error) = ensure_queue_writable().and_then(require_seen_queue) {
        return ipc::from_error(error);
    }
    coordinator::start(ticket, settings)
}

#[derive(serde::Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[cfg_attr(test, ts(rename = "QueueStarted"))]
pub struct Started {
    pub(crate) started: bool,
}

/// The diagnostics text the queue row's copy action uses, with links redacted.
#[tauri::command]
pub async fn queue_item_report(id: FalliblePayload<String>) -> IpcResult<String> {
    run_blocking(move || {
        let id = match typed_queue_item_id(id) {
            Ok(id) => id,
            Err(error) => return ipc::from_error(error),
        };
        match coordinator::items().into_iter().find(|item| item.id == id) {
            Some(item) => ipc::ok(item_report(&item)),
            None => ipc::err(crate::ipc::NOT_AVAILABLE, "Queue item not found."),
        }
    })
    .await
}

fn item_report(item: &QueueItem) -> String {
    let status = match item.status {
        QueueStatus::Pending => "pending",
        QueueStatus::Downloading => "downloading",
        QueueStatus::Completed => "completed",
        QueueStatus::Failed => "failed",
        QueueStatus::Cancelled => "cancelled",
    };
    let line = |label: &str, value: &Option<String>| {
        value
            .as_deref()
            .filter(|value| !value.is_empty())
            .map(|value| format!("\n{label}: {value}"))
            .unwrap_or_default()
    };
    format!(
        "URL: {}\nStatus: {status}{}{}",
        redact_url_for_diagnostics(&item.url),
        line("File", &item.filename),
        line("Error", &item.error.as_deref().map(redact_urls_in_text)),
    )
}

#[tauri::command]
pub async fn cancel_queue() -> IpcResult<()> {
    tauri::async_runtime::spawn_blocking(cancel_queue_blocking)
        .await
        .unwrap_or_else(|error| ipc::err(crate::ipc::INTERNAL_ERROR, error.to_string()))
}

fn cancel_queue_blocking() -> IpcResult<()> {
    // E2E only: this file refuses one cancel, as an unreadable queue file would.
    #[cfg(feature = "e2e")]
    if std::fs::remove_file(crate::app_state::data_dir().join("e2e-refuse-queue-cancel")).is_ok() {
        return ipc::err(crate::ipc::NOT_AVAILABLE, "E2E refused this queue cancel.");
    }
    let _admission = match crate::updater::admit_change() {
        Ok(permit) => permit,
        Err(error) => return ipc::from_error(error),
    };
    if let Err(error) = ensure_queue_writable().and_then(require_seen_queue) {
        return ipc::from_error(error);
    }
    let Some(RunTicket {
        epoch,
        active_item,
        session,
        ..
    }) = coordinator::request(|reply| Command::Queue(QueueCommand::CancelBegin { reply }))
    else {
        return ipc::err(
            crate::ipc::INTERNAL_ERROR,
            "Queue coordinator is not running.",
        );
    };
    if let Some(session) = session {
        // Completes the session synchronously; its result reaches the runner,
        // which records the item's single cancelled outcome. Targets the
        // session by id, so a newer run's session is never cancelled here.
        downloader::cancel_owned_session_by_id(session, Owner::Queue, true);
    }
    // A pending item belongs to no runner, so the handler records it here.
    let Some((_, items)) =
        coordinator::request(|reply| Command::Queue(QueueCommand::Snapshot { bump: false, reply }))
    else {
        return ipc::err(
            crate::ipc::INTERNAL_ERROR,
            "Queue coordinator is not running.",
        );
    };
    // Only an old URL-only row needs settings to describe its cancelled
    // attempt. The active child has already been signalled, even if settings
    // or the default download mount are unavailable.
    let defaults = std::cell::OnceCell::new();
    let completions: Vec<(String, DownloadCompletion)> = items
        .iter()
        .filter(|item| item.status == QueueStatus::Pending)
        .map(|item| {
            let request = item.request.clone().unwrap_or_else(|| {
                crate::download_options::request_from_settings(
                    &item.url,
                    defaults.get_or_init(crate::settings::load),
                )
            });
            (
                item.id.clone(),
                synthetic_completion(
                    item,
                    &request,
                    Outcome::Cancelled,
                    downloader::CANCELLED_STATUS,
                ),
            )
        })
        .collect();
    let Some(applied) = coordinator::request(|reply| {
        Command::Queue(QueueCommand::CancelApply {
            epoch,
            completions,
            active: active_item,
            reply,
        })
    }) else {
        return ipc::err(
            crate::ipc::INTERNAL_ERROR,
            "Queue coordinator is not running.",
        );
    };
    // Only the items this cancel transitioned. A concurrent cancel, clear or
    // remove that got to an item first has recorded it, or removed it.
    crate::activity::record_batch(&applied);
    ipc::ok(())
}

#[cfg(test)]
mod run_drain_tests {
    use super::*;
    use crate::coordinator::start_waits_for_exit;

    fn item(id: &str, status: QueueStatus) -> QueueItem {
        QueueItem {
            id: id.into(),
            url: format!("https://example.com/{id}"),
            status,
            added_at: 1,
            started_at: None,
            completed_at: None,
            request: None,
            needs_folder: None,
            playlist_refused: None,
            filename: None,
            output_path: None,
            size_bytes: None,
            error: None,
        }
    }

    fn live_run(items: Vec<QueueItem>, active: Option<&str>) -> QueueState {
        QueueState {
            items,
            running: true,
            runner_alive: true,
            active_item_id: active.map(str::to_string),
            ..QueueState::default()
        }
    }

    fn completion(item_id: &str, outcome: Outcome) -> DownloadCompletion {
        DownloadCompletion {
            id: format!("completion-{item_id}"),
            session_id: None,
            owner: Owner::Queue,
            queue_item_id: Some(item_id.into()),
            outcome,
            status_message: String::new(),
            url: format!("https://example.com/{item_id}"),
            profile: None,
            preset_id: None,
            preset_name: None,
            request: DownloadRequestOptions::default(),
            filename: None,
            output_path: None,
            output_paths: None,
            failed_paths: None,
            saved_count: None,
            failed_count: None,
            partial_playlist: None,
            size_bytes: None,
            format: None,
            error: None,
            started_at: 1,
            completed_at: 2,
            request_id: None,
            playlist_refused: None,
        }
    }

    /// Mirrors the state change in `retry_queue_item`.
    fn retry_in_state(queue: &mut QueueState, id: &str) {
        let item = queue
            .items
            .iter_mut()
            .find(|item| item.id == id)
            .expect("retry target exists");
        clear_attempt(item);
        item.status = QueueStatus::Pending;
    }

    #[test]
    fn last_completed_item_ends_the_run_in_the_same_state_update() {
        let mut queue = live_run(vec![item("a", QueueStatus::Downloading)], Some("a"));
        let ended = apply_completion_in_state(&mut queue, "a", &completion("a", Outcome::Success));
        assert!(ended);
        assert!(!queue.running);
        assert_eq!(queue.active_item_id, None);
        assert_eq!(queue.items[0].status, QueueStatus::Completed);
    }

    #[test]
    fn last_failed_and_cancelled_items_end_the_run() {
        for (outcome, status) in [
            (Outcome::Failed, QueueStatus::Failed),
            (Outcome::Cancelled, QueueStatus::Cancelled),
        ] {
            let mut queue = live_run(vec![item("a", QueueStatus::Downloading)], Some("a"));
            assert!(apply_completion_in_state(
                &mut queue,
                "a",
                &completion("a", outcome)
            ));
            assert!(!queue.running);
            assert_eq!(queue.items[0].status, status);
        }
    }

    #[test]
    fn completion_with_pending_items_keeps_the_run_going() {
        let mut queue = live_run(
            vec![
                item("a", QueueStatus::Downloading),
                item("b", QueueStatus::Pending),
            ],
            Some("a"),
        );
        let ended = apply_completion_in_state(&mut queue, "a", &completion("a", Outcome::Success));
        assert!(!ended);
        assert!(queue.running);
        assert_eq!(queue.items[1].status, QueueStatus::Pending);
    }

    #[test]
    fn completion_with_another_downloading_item_keeps_the_run_going() {
        let mut queue = live_run(
            vec![
                item("a", QueueStatus::Downloading),
                item("b", QueueStatus::Downloading),
            ],
            Some("a"),
        );
        let ended = apply_completion_in_state(&mut queue, "a", &completion("a", Outcome::Success));
        assert!(!ended);
        assert!(queue.running);
    }

    #[test]
    fn retry_after_drain_stays_pending_and_is_not_claimed() {
        let mut queue = live_run(vec![item("a", QueueStatus::Downloading)], Some("a"));
        assert!(apply_completion_in_state(
            &mut queue,
            "a",
            &completion("a", Outcome::Failed)
        ));
        retry_in_state(&mut queue, "a");
        assert!(claim_next_in_state(&mut queue).is_none());
        assert_eq!(queue.items[0].status, QueueStatus::Pending);
        assert!(!queue.running);
    }

    #[test]
    fn retry_while_others_pending_joins_the_active_run() {
        let mut queue = live_run(
            vec![
                item("a", QueueStatus::Failed),
                item("b", QueueStatus::Downloading),
                item("c", QueueStatus::Pending),
            ],
            Some("b"),
        );
        assert!(!apply_completion_in_state(
            &mut queue,
            "b",
            &completion("b", Outcome::Success)
        ));
        retry_in_state(&mut queue, "a");
        let claimed = claim_next_in_state(&mut queue).expect("retried item joins the run");
        assert_eq!(claimed.id, "a");
        assert_eq!(queue.items[0].status, QueueStatus::Downloading);
        assert_eq!(queue.active_item_id.as_deref(), Some("a"));
        assert!(queue.running);
    }

    #[test]
    fn claim_with_nothing_pending_ends_the_run() {
        let mut queue = live_run(vec![item("a", QueueStatus::Completed)], None);
        assert!(claim_next_in_state(&mut queue).is_none());
        assert!(!queue.running);
    }

    #[test]
    fn completion_for_removed_item_ends_only_a_drained_run() {
        // Clear during a drain: nothing is left, so the completion ends the run.
        let mut drained = live_run(vec![], Some("gone"));
        assert!(apply_completion_in_state(
            &mut drained,
            "gone",
            &completion("gone", Outcome::Cancelled)
        ));
        assert!(!drained.running);
        assert_eq!(drained.active_item_id, None);

        // The removed item's completion while another item is still pending.
        let mut pending = live_run(vec![item("b", QueueStatus::Pending)], Some("gone"));
        assert!(!apply_completion_in_state(
            &mut pending,
            "gone",
            &completion("gone", Outcome::Success)
        ));
        assert!(pending.running);
        assert_eq!(pending.items[0].status, QueueStatus::Pending);
    }

    #[test]
    fn completion_after_the_run_ended_changes_nothing() {
        // stop() and cancel_queue() clear `running` and set `cancelled` before the
        // interrupted session's completion arrives.
        let mut queue = QueueState {
            items: vec![item("a", QueueStatus::Downloading)],
            cancelled: true,
            runner_alive: true,
            active_item_id: Some("a".into()),
            ..QueueState::default()
        };
        assert!(!apply_completion_in_state(
            &mut queue,
            "a",
            &completion("a", Outcome::Cancelled)
        ));
        assert!(queue.cancelled);
        assert!(!queue.running);
        assert_eq!(queue.items[0].status, QueueStatus::Cancelled);
    }

    #[test]
    fn start_waits_only_while_an_exiting_runner_is_alive() {
        assert!(!start_waits_for_exit(&QueueState::default()));
        let running = live_run(vec![item("a", QueueStatus::Downloading)], Some("a"));
        assert!(!start_waits_for_exit(&running));
        let drained = QueueState {
            runner_alive: true,
            ..QueueState::default()
        };
        assert!(start_waits_for_exit(&drained));
        let stopping = QueueState {
            runner_alive: true,
            stopping: true,
            ..QueueState::default()
        };
        assert!(!start_waits_for_exit(&stopping));
    }
}
