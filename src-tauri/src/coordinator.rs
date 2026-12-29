//! Single owner of queue transitions and of session result routing.
//!
//! One thread receives every command in arrival order. It owns the queue
//! state, applies each queue transition (admission, start, stop, cancel,
//! clear, item results, claims) to it, publishes the queue, and answers the
//! caller over a reply channel. It also routes each session's terminal result
//! to the sink registered for that session id, at most once.
//!
//! The thread never waits on child processes, disk, settings, or another
//! thread's reply. Work that needs those stays with the caller:
//! - session cancellation runs on a helper thread (stop) or the caller's
//!   thread (cancel, clear), and reports back as a command;
//! - settings reads, request resolution, and activity records stay in the
//!   Tauri handlers and the runner thread;
//! - durable writes stay with the queue writer, which asks for snapshots here.
//!
//! Only this thread touches `QueueState`. Other threads read it with a
//! `Snapshot` or `IsRunning` request. Code on this thread takes
//! `&mut QueueState` directly and never sends a request to itself.

use crate::constants::MAX_QUEUE_SIZE;
use crate::downloader;
use crate::ipc::{self, IpcResult, INTERNAL_ERROR, NOT_AVAILABLE, VALIDATION_ERROR};
use crate::queue::{self, AddResult, QueueState, Started};
use crate::types::{
    DownloadCompletion, DownloadRequestOptions, Owner, QueueItem, QueueProgress, QueueSnapshot,
    QueueStatus, Settings, SettingsTicket,
};
use serde::Serialize;
use std::collections::{HashMap, HashSet};
use std::sync::mpsc::{channel, Receiver, RecvTimeoutError, Sender};
use std::sync::OnceLock;
use std::time::{Duration, Instant};

/// Longest a start waits for the previous runner to exit after its run drained.
/// The runner exits within a loop turn, so this only bounds a stuck runner.
const RUNNER_EXIT_WAIT: Duration = Duration::from_secs(2);

/// Mutations are refused while a failed startup read has not reconciled; the
/// caller retries the read first and shows the detailed reason.
const QUEUE_UNAVAILABLE: &str =
    "The download queue could not be read at startup. Make the file readable, then try again or restart ROSI.";

pub enum Command {
    Register {
        session_id: u64,
        sink: Sender<DownloadCompletion>,
    },
    /// The session's terminal result. Routing it finalizes the session and
    /// releases every await that was waiting on it.
    Terminal {
        session_id: u64,
        completion: Box<DownloadCompletion>,
    },
    /// Replies once the named session is finalized (`Some`), or once every
    /// session registered at the time of the request is finalized (`None`).
    /// A session that is not registered counts as already finalized.
    AwaitFinalized {
        session_id: Option<u64>,
        reply: Sender<()>,
    },
    /// Replies once the session is finalized, or once the queue is cancelled or
    /// stopped, whichever comes first. A runner waiting for a manual download
    /// uses it so a queue cancel is not held up by that download.
    AwaitSessionOrCancel {
        session_id: u64,
        reply: Sender<()>,
    },
    Queue(QueueCommand),
}

pub enum QueueCommand {
    Admit {
        request_id: Option<String>,
        pending: Vec<QueueItem>,
        skipped: usize,
        reply: Sender<IpcResult<AddResult>>,
    },
    Remove {
        id: String,
        reply: Sender<IpcResult<()>>,
    },
    Retry {
        id: String,
        replacement: Option<Box<DownloadRequestOptions>>,
        entire_playlist: bool,
        reply: Sender<IpcResult<()>>,
    },
    Reorder {
        id: String,
        up: bool,
        reply: Sender<IpcResult<()>>,
    },
    ClearFinished {
        reply: Sender<usize>,
    },
    Start {
        ticket: SettingsTicket,
        first: Box<Settings>,
        reply: Sender<IpcResult<Started>>,
    },
    /// Cancels the active session, then answers once the runner has exited and
    /// the interrupted item is back to pending, unless its session already
    /// published files.
    Stop {
        reply: Sender<()>,
    },
    /// The stop helper finished cancelling and killing processes.
    StopCancelSettled,
    /// Marks the queue cancelled. Replies with the run the cancel is taken for,
    /// so the caller cancels that run's session before recording the pending
    /// items.
    CancelBegin {
        reply: Sender<RunTicket>,
    },
    /// Applies a cancel to the pending items it was taken for. Skipped when a
    /// newer run has started since `CancelBegin`. Replies with only the
    /// completions that this call transitioned, so only those are recorded.
    CancelApply {
        epoch: u64,
        completions: Vec<(String, DownloadCompletion)>,
        /// The item that was active when the cancel began.
        active: Option<String>,
        reply: Sender<Vec<DownloadCompletion>>,
    },
    /// Marks a running queue cancelled. The ticket says whether it was running,
    /// so the caller cancels the session before the items are removed.
    ClearBegin {
        reply: Sender<RunTicket>,
    },
    /// The runner could not hand its claimed item to a window. Returns the
    /// item to pending without an outcome and ends the run.
    PauseRun {
        item_id: String,
        reason: queue::PauseReason,
        reply: Sender<()>,
    },
    ClearItems {
        reply: Sender<()>,
    },
    /// Replies with the revision and a copy of the items. `bump` also advances
    /// the revision, which only the writer's flush asks for.
    Snapshot {
        bump: bool,
        reply: Sender<(u64, Vec<QueueItem>)>,
    },
    View {
        reply: Sender<QueueSnapshot>,
    },
    /// Why the startup queue read is still unavailable, or `None` once a retry
    /// has reconciled it. Reads no disk; the caller retries off this thread.
    LoadStatus {
        reply: Sender<Option<String>>,
    },
    /// Replace the fallback items with the file's items after a successful
    /// retry. Publishes the reconciled queue without scheduling a save: the
    /// file already holds these items.
    Reconcile {
        items: Vec<QueueItem>,
        reply: Sender<bool>,
    },
    /// Whether a queue run is in progress.
    IsRunning {
        reply: Sender<bool>,
    },
    /// The runner's next item, or `None` when the run is over.
    ClaimNext {
        reply: Sender<Option<QueueItem>>,
    },
    Prepare {
        item_id: String,
        request: Box<DownloadRequestOptions>,
        reply: Sender<QueueProgress>,
    },
    /// Whether the runner may still start this item.
    Attempt {
        item_id: String,
        reply: Sender<bool>,
    },
    /// The runner's session is installed under `session_id`. Replies with the
    /// cancellation it must apply before any process starts, if a cancel landed
    /// while the runner was starting it. Records the id for later cancels.
    SessionStarted {
        session_id: u64,
        reply: Sender<Option<bool>>,
    },
    ItemFinished {
        item_id: String,
        completion: Box<DownloadCompletion>,
        reply: Sender<()>,
    },
    /// Replies whether the item was still downloading and got the outcome.
    ItemUnstarted {
        item_id: String,
        completion: Box<DownloadCompletion>,
        reply: Sender<bool>,
    },
    RunnerExited,
}

/// What a cancel or clear reads from the queue when it begins.
pub(crate) struct RunTicket {
    /// Whether a run was in progress when the cancel or clear began.
    pub(crate) running: bool,
    /// The run the cancel was taken for. Changes whenever a run starts.
    pub(crate) epoch: u64,
    /// The item the runner had claimed, if any.
    pub(crate) active_item: Option<String>,
    /// The session the runner registered for its active item, if any.
    pub(crate) session: Option<u64>,
}

#[derive(Default)]
struct StopState {
    waiters: Vec<Sender<()>>,
    interrupted: Option<String>,
    cancels_outstanding: usize,
}

/// A pending await. `wake_on_cancel` awaits also reply when the queue is
/// cancelled or stopped.
struct Await {
    pending: HashSet<u64>,
    reply: Sender<()>,
    wake_on_cancel: bool,
}

struct PendingStart {
    reply: Sender<IpcResult<Started>>,
    ticket: SettingsTicket,
    first: Box<Settings>,
    deadline: Instant,
}

#[derive(Default)]
struct Coordinator {
    sinks: HashMap<u64, Sender<DownloadCompletion>>,
    /// Sessions each pending await still waits on, with the reply to send once
    /// that set is empty.
    awaits: Vec<Await>,
    starts: Vec<PendingStart>,
    stop: StopState,
}

fn commands() -> &'static Sender<Command> {
    static COORDINATOR: OnceLock<Sender<Command>> = OnceLock::new();
    COORDINATOR.get_or_init(|| {
        let (sender, receiver) = channel();
        // The persisted queue is read here, on the first caller, before the
        // thread takes ownership of it.
        let loaded = queue::load_persisted();
        if let Some(reason) = &loaded.unavailable {
            crate::logging::warn(&format!(
                "Download queue is unavailable at startup: {reason}. Changes and saves are paused until it can be read again."
            ));
        }
        std::thread::spawn(move || run(receiver, loaded));
        sender
    })
}

/// Start the coordinator and load the persisted queue. Called at startup.
pub fn init() {
    let _ = commands();
}

fn run(receiver: Receiver<Command>, loaded: queue::QueueLoad) {
    let mut queue = QueueState {
        items: loaded.items,
        load_unavailable: loaded.unavailable,
        ..QueueState::default()
    };
    let mut coordinator = Coordinator::default();
    loop {
        let next_deadline = coordinator.starts.iter().map(|start| start.deadline).min();
        let received = match next_deadline {
            Some(deadline) => {
                receiver.recv_timeout(deadline.saturating_duration_since(Instant::now()))
            }
            None => receiver.recv().map_err(|_| RecvTimeoutError::Disconnected),
        };
        match received {
            Ok(command) => coordinator.handle(command, &mut queue),
            Err(RecvTimeoutError::Timeout) => {}
            Err(RecvTimeoutError::Disconnected) => return,
        }
        if let Some(run) = queue.drained.take() {
            crate::notifications::queue_complete(run.completed, run.failed);
        }
        coordinator.settle_starts(&mut queue, Instant::now());
    }
}

/// Send a command and wait for its reply. `None` means the coordinator is not
/// running. Never call this from the coordinator thread.
pub fn request<T>(build: impl FnOnce(Sender<T>) -> Command) -> Option<T> {
    let (reply, answer) = channel();
    commands().send(build(reply)).ok()?;
    answer.recv().ok()
}

/// `request` for Tauri handlers: a stopped coordinator is an internal error.
fn request_ipc<T: Serialize>(build: impl FnOnce(Sender<IpcResult<T>>) -> Command) -> IpcResult<T> {
    let _admission = match crate::updater::admit_change() {
        Ok(permit) => permit,
        Err(error) => return ipc::from_error(error),
    };
    request(build).unwrap_or_else(|| ipc::err(INTERNAL_ERROR, "Queue coordinator is not running."))
}

/// Send a command with no reply.
pub fn submit(command: Command) {
    let _ = commands().send(command);
}

/// Register the caller for a session. Called before the session becomes
/// visible to cancellation, so its terminal result always finds the sink.
pub fn register(session_id: u64, sink: Sender<DownloadCompletion>) {
    submit(Command::Register { session_id, sink });
}

/// Deliver a session's terminal result to its caller, at most once.
pub fn terminal(session_id: u64, completion: DownloadCompletion) {
    submit(Command::Terminal {
        session_id,
        completion: Box::new(completion),
    });
}

/// Block until the session is finalized (`Some`) or until every session that
/// is registered now is finalized (`None`). Returns at once when there is
/// nothing to wait for. Never call this from the coordinator thread.
pub fn await_finalized(session_id: Option<u64>) {
    let _ = request(|reply| Command::AwaitFinalized { session_id, reply });
}

/// Block until the session is finalized or the queue is cancelled or stopped.
/// Never call this from the coordinator thread.
pub fn await_session_or_cancel(session_id: u64) {
    let _ = request(|reply| Command::AwaitSessionOrCancel { session_id, reply });
}

/// Copy of the queue items in queue order. Empty when the coordinator is not
/// running.
pub fn items() -> Vec<QueueItem> {
    request(|reply| Command::Queue(QueueCommand::Snapshot { bump: false, reply }))
        .map(|(_, items)| items)
        .unwrap_or_default()
}

/// Whether a queue run is in progress. False when the coordinator is not
/// running.
pub fn is_running() -> bool {
    request(|reply| Command::Queue(QueueCommand::IsRunning { reply })).unwrap_or(false)
}

/// Why the startup queue read is still unavailable, or `None` when the queue
/// files are usable (or have been reconciled). An error means the coordinator
/// is not running; callers that write must treat that as a failed check, not
/// as permission to write.
pub(crate) fn load_status() -> Result<Option<String>, String> {
    request(|reply| Command::Queue(QueueCommand::LoadStatus { reply }))
        .ok_or_else(|| "Queue coordinator is not running.".to_string())
}

/// Replace the fallback items with a successful retry's items. Returns whether
/// this call cleared the unavailable state; `false` means another caller
/// already reconciled it.
pub(crate) fn reconcile_loaded(items: Vec<QueueItem>) -> bool {
    request(|reply| Command::Queue(QueueCommand::Reconcile { items, reply })).unwrap_or(false)
}

/// Publish the queue after a transition. Only this thread commits, and it
/// publishes each commit before the next command, so `queue-update` revisions
/// reach the renderer in increasing order. While the startup read is
/// unavailable no save is scheduled: the existing file must not be replaced by
/// a fallback.
fn commit(queue: &mut QueueState) {
    publish(queue);
    if queue.load_unavailable.is_none() {
        queue::schedule_persist();
    }
}

fn publish(queue: &mut QueueState) {
    queue.revision = queue.revision.saturating_add(1);
    crate::app_state::emit("queue-update", queue.view());
}

/// Whether `start_queue` should wait for a runner that is still exiting after
/// its run drained. A stop in progress is never waited on.
pub(crate) fn start_waits_for_exit(queue: &QueueState) -> bool {
    queue.runner_alive && !queue.running && !queue.stopping
}

/// Decide a start. `None` keeps the caller waiting for the runner to exit.
fn evaluate_start(
    queue: &mut QueueState,
    timed_out: bool,
    start: &PendingStart,
) -> Option<IpcResult<Started>> {
    if !timed_out && start_waits_for_exit(queue) {
        return None;
    }
    if queue.load_unavailable.is_some() {
        return Some(ipc::err(NOT_AVAILABLE, QUEUE_UNAVAILABLE));
    }
    if !queue
        .items
        .iter()
        .any(|item| item.status == QueueStatus::Pending)
    {
        return Some(ipc::err(NOT_AVAILABLE, "No pending items in queue."));
    }
    if queue.stopping {
        return Some(ipc::err(NOT_AVAILABLE, "Queue is stopping."));
    }
    if queue.running {
        return Some(ipc::err(VALIDATION_ERROR, "Queue is already running."));
    }
    if queue.runner_alive {
        return Some(ipc::err(
            NOT_AVAILABLE,
            "Queue is still finishing. Try again shortly.",
        ));
    }
    if !downloader::can_start(Owner::Queue) {
        return Some(ipc::err(
            NOT_AVAILABLE,
            "A manual download is already in progress.",
        ));
    }
    queue.running = true;
    queue.pause_reason = None;
    queue.cancelled = false;
    queue.runner_alive = true;
    queue.run_started_at = crate::app_state::now_ms();
    queue.run_epoch += 1;
    queue.active_session = None;
    queue.forget_run();
    publish(queue);
    let ticket = start.ticket;
    let first = (*start.first).clone();
    std::thread::spawn(move || queue::run_queue(ticket, first));
    Some(ipc::ok(Started { started: true }))
}

/// URLs held by a pending or downloading row. Add and retry both refuse these.
fn nonterminal_url_set(items: &[QueueItem]) -> HashSet<String> {
    items
        .iter()
        .filter(|item| matches!(item.status, QueueStatus::Pending | QueueStatus::Downloading))
        .map(|item| item.url.clone())
        .collect()
}

fn admit(
    queue: &mut QueueState,
    request_id: Option<String>,
    pending: Vec<QueueItem>,
    mut skipped: usize,
) -> IpcResult<AddResult> {
    if queue.load_unavailable.is_some() {
        return ipc::err(NOT_AVAILABLE, QUEUE_UNAVAILABLE);
    }
    let nonterminal = nonterminal_url_set(&queue.items);
    let mut batch = HashSet::new();
    let mut accepted = Vec::with_capacity(pending.len());
    for item in pending {
        if nonterminal.contains(&item.url) || batch.contains(&item.url) {
            skipped += 1;
            continue;
        }
        batch.insert(item.url.clone());
        accepted.push(item);
    }
    let added = accepted.len();
    if queue.items.len() + added > MAX_QUEUE_SIZE {
        return ipc::err(
            VALIDATION_ERROR,
            format!("Queue limit reached (max {MAX_QUEUE_SIZE} items)."),
        );
    }
    if added > 0 {
        let candidate: Vec<&QueueItem> = queue.items.iter().chain(accepted.iter()).collect();
        match crate::fs_util::encode_list(&candidate) {
            Ok(encoded) if encoded.len() <= queue::MAX_QUEUE_ADMISSION_BYTES => {}
            Ok(_) => {
                return ipc::err(
                    VALIDATION_ERROR,
                    "Queue storage limit reached. Remove items or shorten URLs before adding this batch.",
                )
            }
            Err(_) => {
                return ipc::err(
                    VALIDATION_ERROR,
                    "Could not encode the queue; no items were added.",
                )
            }
        }
        // Admission follows all validation. Do not ask the session owner here.
        if request_id
            .as_deref()
            .is_some_and(crate::submit::invalidated)
        {
            return ipc::err(NOT_AVAILABLE, "The submission was cancelled.");
        }
        queue.items.extend(accepted);
        commit(queue);
    }
    ipc::ok(AddResult { added, skipped })
}

fn remove(queue: &mut QueueState, id: &str) -> IpcResult<()> {
    if queue.load_unavailable.is_some() {
        return ipc::err(NOT_AVAILABLE, QUEUE_UNAVAILABLE);
    }
    let Some(index) = queue.items.iter().position(|item| item.id == id) else {
        return ipc::err(NOT_AVAILABLE, "Queue item not found.");
    };
    if queue.items[index].status == QueueStatus::Downloading {
        return ipc::err(
            VALIDATION_ERROR,
            "Cannot remove an actively downloading item.",
        );
    }
    queue.items.remove(index);
    queue.retire(id);
    commit(queue);
    ipc::ok(())
}

fn retry(
    queue: &mut QueueState,
    id: &str,
    replacement: Option<Box<DownloadRequestOptions>>,
    entire_playlist: bool,
) -> IpcResult<()> {
    if queue.load_unavailable.is_some() {
        return ipc::err(NOT_AVAILABLE, QUEUE_UNAVAILABLE);
    }
    let Some(index) = queue.items.iter().position(|item| item.id == id) else {
        return ipc::err(NOT_AVAILABLE, "Queue item not found.");
    };
    let row = &queue.items[index];
    if (row.needs_folder == Some(true)) != replacement.is_some() {
        return ipc::err(
            VALIDATION_ERROR,
            "Check this item's download folder before retrying.",
        );
    }
    if entire_playlist && !crate::downloader::playlist_refused(row.error.as_deref()) {
        return ipc::err(
            VALIDATION_ERROR,
            "This item was not refused as a playlist. Retry it instead.",
        );
    }
    let pending_repair = row.status == QueueStatus::Pending && replacement.is_some();
    if !pending_repair && row.status != QueueStatus::Failed && row.status != QueueStatus::Cancelled
    {
        return ipc::err(
            VALIDATION_ERROR,
            "Only failed or cancelled queue items can be retried.",
        );
    }
    // A retry makes the row pending, so it is held to the same URL rule as Add.
    if !pending_repair && nonterminal_url_set(&queue.items).contains(&row.url) {
        return ipc::err(
            VALIDATION_ERROR,
            "This link is already queued. Remove the other entry to retry this one.",
        );
    }
    let item = &mut queue.items[index];
    if let Some(request) = replacement {
        item.request = Some(*request);
        item.needs_folder = None;
        if matches!(queue.pause_reason, Some(queue::PauseReason::Folder)) {
            queue.pause_reason = None;
        }
    }
    if let Some(request) = item.request.as_mut().filter(|_| entire_playlist) {
        request.playlist = Some(crate::submit::entire_playlist());
    }
    queue::clear_attempt(item);
    item.status = QueueStatus::Pending;
    commit(queue);
    ipc::ok(())
}

fn reorder(queue: &mut QueueState, id: &str, up: bool) -> IpcResult<()> {
    if queue.load_unavailable.is_some() {
        return ipc::err(NOT_AVAILABLE, QUEUE_UNAVAILABLE);
    }
    let Some(index) = queue.items.iter().position(|item| item.id == id) else {
        return ipc::err(NOT_AVAILABLE, "Queue item not found.");
    };
    if queue.items[index].status != QueueStatus::Pending {
        return ipc::err(
            VALIDATION_ERROR,
            "Only pending queue items can be reordered.",
        );
    }
    let pending: Vec<usize> = queue
        .items
        .iter()
        .enumerate()
        .filter(|(_, item)| item.status == QueueStatus::Pending)
        .map(|(position, _)| position)
        .collect();
    let position = pending
        .iter()
        .position(|candidate| *candidate == index)
        .unwrap_or(0);
    let destination = if up {
        position.checked_sub(1)
    } else {
        Some(position + 1)
    }
    .and_then(|slot| pending.get(slot).copied());
    let Some(destination) = destination else {
        return ipc::err(
            NOT_AVAILABLE,
            format!("Queue item cannot move {}.", if up { "up" } else { "down" }),
        );
    };
    queue.items.swap(index, destination);
    commit(queue);
    ipc::ok(())
}

fn clear_finished(queue: &mut QueueState) -> usize {
    if queue.load_unavailable.is_some() {
        return 0;
    }
    let before = queue.items.len();
    let mut items = std::mem::take(&mut queue.items);
    items.retain(|item| {
        if matches!(item.status, QueueStatus::Pending | QueueStatus::Downloading) {
            return true;
        }
        queue.retire(&item.id);
        false
    });
    queue.items = items;
    let removed = before - queue.items.len();
    if removed > 0 {
        commit(queue);
    }
    removed
}

impl Coordinator {
    fn handle(&mut self, command: Command, queue: &mut QueueState) {
        match command {
            Command::Register { session_id, sink } => {
                self.sinks.insert(session_id, sink);
            }
            Command::Terminal {
                session_id,
                completion,
            } => {
                match self.sinks.remove(&session_id) {
                    Some(sink) => {
                        let _ = sink.send(*completion);
                    }
                    None => crate::logging::warn_deferred(&format!(
                        "Ignored a terminal result for session {session_id} with no registered caller."
                    )),
                }
                self.release_awaits(session_id);
            }
            Command::AwaitFinalized { session_id, reply } => {
                let pending: HashSet<u64> = match session_id {
                    Some(id) if self.sinks.contains_key(&id) => HashSet::from([id]),
                    Some(_) => HashSet::new(),
                    None => self.sinks.keys().copied().collect(),
                };
                self.push_await(pending, reply, false);
            }
            Command::AwaitSessionOrCancel { session_id, reply } => {
                let pending: HashSet<u64> = if self.sinks.contains_key(&session_id) {
                    HashSet::from([session_id])
                } else {
                    HashSet::new()
                };
                if queue.cancelled {
                    let _ = reply.send(());
                } else {
                    self.push_await(pending, reply, true);
                }
            }
            Command::Queue(command) => self.handle_queue(command, queue),
        }
    }

    /// Drop a finalized session from every pending await and acknowledge the
    /// awaits that now have nothing left to wait for.
    fn release_awaits(&mut self, session_id: u64) {
        let mut waiting = Vec::new();
        for mut entry in std::mem::take(&mut self.awaits) {
            entry.pending.remove(&session_id);
            if entry.pending.is_empty() {
                let _ = entry.reply.send(());
            } else {
                waiting.push(entry);
            }
        }
        self.awaits = waiting;
    }

    fn push_await(&mut self, pending: HashSet<u64>, reply: Sender<()>, wake_on_cancel: bool) {
        if pending.is_empty() {
            let _ = reply.send(());
        } else {
            self.awaits.push(Await {
                pending,
                reply,
                wake_on_cancel,
            });
        }
    }

    /// Release the awaits that stop waiting on a queue cancel or stop.
    fn wake_cancel_waiters(&mut self) {
        let mut waiting = Vec::new();
        for entry in std::mem::take(&mut self.awaits) {
            if entry.wake_on_cancel {
                let _ = entry.reply.send(());
            } else {
                waiting.push(entry);
            }
        }
        self.awaits = waiting;
    }

    fn handle_queue(&mut self, command: QueueCommand, queue: &mut QueueState) {
        match command {
            QueueCommand::Admit {
                request_id,
                pending,
                skipped,
                reply,
            } => {
                let _ = reply.send(admit(queue, request_id, pending, skipped));
            }
            QueueCommand::Remove { id, reply } => {
                let _ = reply.send(remove(queue, &id));
            }
            QueueCommand::Retry {
                id,
                replacement,
                entire_playlist,
                reply,
            } => {
                let _ = reply.send(retry(queue, &id, replacement, entire_playlist));
            }
            QueueCommand::Reorder { id, up, reply } => {
                let _ = reply.send(reorder(queue, &id, up));
            }
            QueueCommand::ClearFinished { reply } => {
                let _ = reply.send(clear_finished(queue));
            }
            QueueCommand::Start {
                ticket,
                first,
                reply,
            } => {
                self.starts.push(PendingStart {
                    ticket,
                    first,
                    reply,
                    deadline: Instant::now() + RUNNER_EXIT_WAIT,
                });
            }
            QueueCommand::Stop { reply } => self.stop(queue, reply),
            QueueCommand::StopCancelSettled => {
                self.stop.cancels_outstanding = self.stop.cancels_outstanding.saturating_sub(1);
                self.finish_stop_if_ready(queue);
            }
            QueueCommand::CancelBegin { reply } => {
                let ticket = run_ticket(queue);
                queue.cancelled = true;
                queue.running = false;
                queue.pause_reason = None;
                queue.forget_run();
                self.wake_cancel_waiters();
                let _ = reply.send(ticket);
            }
            QueueCommand::CancelApply {
                epoch,
                completions,
                active,
                reply,
            } => {
                let mut applied = Vec::new();
                // A cancel taken for an earlier run must not touch a newer
                // run's items, so it does nothing once the epoch has moved on.
                // A queue whose fallback came from an unreadable file stays
                // untouched: those transitions cannot be saved.
                if queue.run_epoch == epoch && queue.load_unavailable.is_none() {
                    for (id, completion) in completions {
                        if let Some(item) = queue
                            .items
                            .iter_mut()
                            .find(|item| item.id == id && item.status == QueueStatus::Pending)
                        {
                            queue::apply_completion(item, &completion);
                            applied.push(completion);
                        }
                    }
                    // Only the item this cancel was taken for. A Start that
                    // interleaved may have made another item active.
                    if queue.active_item_id == active {
                        queue.active_item_id = None;
                    }
                    commit(queue);
                }
                let _ = reply.send(applied);
            }
            QueueCommand::ClearBegin { reply } => {
                let ticket = run_ticket(queue);
                if queue.running {
                    queue.cancelled = true;
                    queue.running = false;
                    queue.active_item_id = None;
                    queue.forget_run();
                    self.wake_cancel_waiters();
                }
                let _ = reply.send(ticket);
            }
            QueueCommand::PauseRun {
                item_id,
                reason,
                reply,
            } => {
                pause_run(queue, &item_id, reason);
                let _ = reply.send(());
            }
            QueueCommand::ClearItems { reply } => {
                if queue.load_unavailable.is_none() {
                    queue.items.clear();
                    queue.pause_reason = None;
                    commit(queue);
                }
                let _ = reply.send(());
            }
            QueueCommand::Snapshot { bump, reply } => {
                let snapshot = queue::revisioned_snapshot(queue, bump);
                let _ = reply.send(snapshot);
            }
            QueueCommand::View { reply } => {
                let _ = reply.send(queue.view());
            }
            QueueCommand::LoadStatus { reply } => {
                let _ = reply.send(queue.load_unavailable.clone());
            }
            QueueCommand::Reconcile { items, reply } => {
                let reconciled = queue.load_unavailable.is_some();
                if reconciled {
                    queue.items = items;
                    queue.load_unavailable = None;
                    // The file already holds these items, so publish the new
                    // revision without scheduling another save.
                    publish(queue);
                }
                let _ = reply.send(reconciled);
            }
            QueueCommand::IsRunning { reply } => {
                let _ = reply.send(queue.running);
            }
            QueueCommand::ClaimNext { reply } => {
                let next = queue::claim_next_in_state(queue);
                commit(queue);
                let _ = reply.send(next);
            }
            QueueCommand::Prepare {
                item_id,
                request,
                reply,
            } => {
                if let Some(current) = queue.items.iter_mut().find(|entry| entry.id == item_id) {
                    current.request = Some(*request);
                }
                let progress = queue::progress_for(queue, &item_id);
                let _ = reply.send(progress);
            }
            QueueCommand::Attempt { item_id, reply } => {
                let wanted = queue.running
                    && !queue.cancelled
                    && queue.items.iter().any(|entry| {
                        entry.id == item_id && entry.status == QueueStatus::Downloading
                    });
                let _ = reply.send(wanted);
            }
            QueueCommand::SessionStarted { session_id, reply } => {
                queue.active_session = Some(session_id);
                let cancel = queue.cancelled.then_some(!queue.stopping);
                let _ = reply.send(cancel);
            }
            QueueCommand::ItemFinished {
                item_id,
                completion,
                reply,
            } => {
                queue::apply_completion_in_state(queue, &item_id, &completion);
                commit(queue);
                let _ = reply.send(());
            }
            QueueCommand::ItemUnstarted {
                item_id,
                completion,
                reply,
            } => {
                let recorded = item_unstarted(queue, &item_id, &completion);
                let _ = reply.send(recorded);
            }
            QueueCommand::RunnerExited => {
                queue.runner_alive = false;
                self.finish_stop_if_ready(queue);
            }
        }
    }

    fn stop(&mut self, queue: &mut QueueState, reply: Sender<()>) {
        queue.cancelled = true;
        queue.running = false;
        queue.stopping = true;
        queue.forget_run();
        self.wake_cancel_waiters();
        let interrupted = queue.active_item_id.take();
        if interrupted.is_some() {
            self.stop.interrupted = interrupted;
        }
        self.stop.waiters.push(reply);
        self.stop.cancels_outstanding += 1;
        // Process waits happen off this thread. The helper reports back once
        // the cancel and the kill are done.
        std::thread::spawn(|| {
            downloader::cancel_active_session(false);
            downloader::kill_all_processes();
            submit(Command::Queue(QueueCommand::StopCancelSettled));
        });
        self.finish_stop_if_ready(queue);
    }

    /// A stop is acknowledged once its cancel has settled and the runner has
    /// exited. The interrupted item then goes back to pending, unless its
    /// cancelled session already published files (a partly finished playlist):
    /// running it again would download those entries a second time.
    fn finish_stop_if_ready(&mut self, queue: &mut QueueState) {
        if self.stop.waiters.is_empty() || self.stop.cancels_outstanding > 0 {
            return;
        }
        if queue.runner_alive {
            return;
        }
        let interrupted = self.stop.interrupted.take();
        let requeued = interrupted.is_some_and(|id| {
            queue
                .items
                .iter_mut()
                .find(|item| {
                    item.id == id
                        && item.status == QueueStatus::Cancelled
                        && item.output_path.is_none()
                })
                .map(|item| {
                    queue::clear_attempt(item);
                    item.status = QueueStatus::Pending;
                })
                .is_some()
        });
        queue.stopping = false;
        if requeued {
            commit(queue);
        }
        for waiter in self.stop.waiters.drain(..) {
            let _ = waiter.send(());
        }
    }

    /// Answer deferred starts whose runner has exited, or whose wait timed out.
    fn settle_starts(&mut self, queue: &mut QueueState, now: Instant) {
        if self.starts.is_empty() {
            return;
        }
        let mut still_waiting = Vec::new();
        for start in std::mem::take(&mut self.starts) {
            let answer = evaluate_start(queue, now >= start.deadline, &start);
            match answer {
                Some(result) => {
                    let _ = start.reply.send(result);
                }
                None => still_waiting.push(start),
            }
        }
        self.starts = still_waiting;
    }
}

/// The run state a cancel or clear is taken for.
fn run_ticket(queue: &QueueState) -> RunTicket {
    RunTicket {
        running: queue.running,
        epoch: queue.run_epoch,
        active_item: queue.active_item_id.clone(),
        session: queue.active_session,
    }
}

/// Return the runner's claimed item to pending and end the run. No outcome is
/// recorded: the item was never attempted, so it stays queued for a later run.
fn pause_run(queue: &mut QueueState, item_id: &str, reason: queue::PauseReason) {
    if queue.active_item_id.as_deref() == Some(item_id) {
        queue.active_item_id = None;
    }
    if let Some(entry) = queue
        .items
        .iter_mut()
        .find(|entry| entry.id == item_id && entry.status == QueueStatus::Downloading)
    {
        queue::clear_attempt(entry);
        entry.status = QueueStatus::Pending;
        if matches!(reason, queue::PauseReason::Folder) {
            entry.needs_folder = Some(true);
        }
    }
    if queue.running {
        queue.pause_reason = Some(reason);
    }
    queue.running = false;
    queue.forget_run();
    commit(queue);
}

/// Record a cancelled outcome for an item the runner claimed but never
/// started. Only an item still downloading takes it; a cleared queue records
/// nothing. Returns whether it was applied.
fn item_unstarted(queue: &mut QueueState, item_id: &str, completion: &DownloadCompletion) -> bool {
    if queue.active_item_id.as_deref() == Some(item_id) {
        queue.active_item_id = None;
    }
    let Some(entry) = queue
        .items
        .iter_mut()
        .find(|entry| entry.id == item_id && entry.status == QueueStatus::Downloading)
    else {
        return false;
    };
    queue::apply_completion(entry, completion);
    queue::end_run_if_drained(queue);
    commit(queue);
    true
}

/// Admit already-built queue items. Duplicates of non-terminal URLs are
/// skipped here too, against the state as it is now.
pub fn admit_items(
    pending: Vec<QueueItem>,
    skipped: usize,
    request_id: Option<String>,
) -> IpcResult<AddResult> {
    request_ipc(|reply| {
        Command::Queue(QueueCommand::Admit {
            request_id,
            pending,
            skipped,
            reply,
        })
    })
}

/// Remove finished items. `None` means the coordinator is not running.
pub fn clear_finished_items() -> Option<usize> {
    request(|reply| Command::Queue(QueueCommand::ClearFinished { reply }))
}

pub fn remove_item(id: String) -> IpcResult<()> {
    request_ipc(|reply| Command::Queue(QueueCommand::Remove { id, reply }))
}

pub fn retry_item(
    id: String,
    replacement: Option<Box<DownloadRequestOptions>>,
    entire_playlist: bool,
) -> IpcResult<()> {
    request_ipc(|reply| {
        Command::Queue(QueueCommand::Retry {
            id,
            replacement,
            entire_playlist,
            reply,
        })
    })
}

pub fn reorder_item(id: String, up: bool) -> IpcResult<()> {
    request_ipc(|reply| Command::Queue(QueueCommand::Reorder { id, up, reply }))
}

pub fn start(ticket: SettingsTicket, first: Settings) -> IpcResult<Started> {
    request_ipc(|reply| {
        Command::Queue(QueueCommand::Start {
            ticket,
            first: Box::new(first),
            reply,
        })
    })
}

pub fn stop() {
    let _ = request(|reply| Command::Queue(QueueCommand::Stop { reply }));
}
