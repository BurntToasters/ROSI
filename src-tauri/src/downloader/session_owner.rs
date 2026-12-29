//! Single owner of the download session slot.
//!
//! One thread holds the current `Session`. Every operation on it is a task
//! that the thread runs in arrival order: install, cancel, finish, process
//! registration, progress, and event emission. Callers send a task and wait
//! for its reply. Only this thread touches the session.
//!
//! The thread never waits on child processes, on the coordinator, or on
//! another thread's reply. Work that does (terminating process trees,
//! awaiting finalization, recording stats) stays with the caller, which asks
//! for a plan first and acts after the reply. Tasks never send a request to
//! the owner. `run` refuses that case with a logged error, so it cannot hang.
//!
//! `SLOT_OWNER` mirrors which owner holds the slot, so the coordinator and
//! the main thread can ask without a reply. It is a read-only hint. The
//! install task is the authoritative check.

use super::Session;
use crate::types::{
    DownloadCompletion, JobProgressEvent, ManualDownloadSnapshot, ManualTerminal, Owner,
};
use std::cell::{Cell, RefCell};
use std::collections::VecDeque;
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::sync::atomic::{AtomicU8, Ordering};
use std::sync::mpsc::{channel, Receiver, Sender};
use std::sync::OnceLock;

const NO_OWNER: u8 = 0;

/// Cancelled request IDs kept for a submission that has not installed yet.
const MAX_CANCELLED_REQUESTS: usize = 64;

/// Owner of the slot, as read by `can_start` and `is_busy`. Written only by
/// the owner thread after each task.
static SLOT_OWNER: AtomicU8 = AtomicU8::new(NO_OWNER);

type Task = Box<dyn FnOnce(&mut Option<Session>) + Send>;

thread_local! {
    static MANUAL: RefCell<ManualDownloadSnapshot> = RefCell::default();
    static ON_OWNER: Cell<bool> = const { Cell::new(false) };
    /// Owner state, oldest first. Only the owner thread's copy is ever used.
    static CANCELLED_REQUESTS: RefCell<VecDeque<String>> =
        const { RefCell::new(VecDeque::new()) };
}

/// Updated in the same owner tasks that install, emit and finish. A replacement
/// page subscribes before reading, so a terminal transition cannot be missed.
fn manual_started(session: &Session) {
    if session.owner != Owner::Manual || session.request_id.is_none() {
        return;
    }
    MANUAL.with_borrow_mut(|state| {
        *state = ManualDownloadSnapshot {
            revision: state.revision + 1,
            session_id: Some(session.id),
            request_id: session.request_id.clone(),
            expect_merge: session.reporter.plan.expect_merge,
            expect_convert: session.reporter.plan.expect_convert,
            ..Default::default()
        };
    });
}

pub(super) fn manual_progress(event: &JobProgressEvent) {
    MANUAL.with_borrow_mut(|state| {
        if state.request_id.is_some() && state.session_id == event.session_id {
            state.progress = Some(event.clone());
            state.revision += 1;
        }
    });
}

pub(super) fn manual_finished(completion: &DownloadCompletion) {
    MANUAL.with_borrow_mut(|state| {
        if state.session_id == completion.session_id {
            if let Some(request_id) = state.request_id.take() {
                state.revision += 1;
                state.progress = None;
                state.completion = Some(ManualTerminal {
                    request_id,
                    outcome: completion.outcome,
                    output_path: completion
                        .output_path
                        .clone()
                        .or_else(|| completion.output_paths.as_ref()?.last().cloned()),
                    refused_playlist: super::playlist_refused(completion.error.as_deref())
                        .then(|| completion.url.clone()),
                });
            }
        }
    });
}

pub(super) fn manual_snapshot() -> Result<ManualDownloadSnapshot, String> {
    run(|_| MANUAL.with_borrow(Clone::clone))
        .ok_or_else(|| "Could not read the current download.".to_string())
}

/// Remember a cancel that found no session. Call it from an owner task.
pub(super) fn remember_cancelled(request_id: String) {
    CANCELLED_REQUESTS.with_borrow_mut(|requests| {
        if requests.contains(&request_id) {
            return;
        }
        if requests.len() == MAX_CANCELLED_REQUESTS {
            requests.pop_front();
        }
        requests.push_back(request_id);
    });
}

/// Whether the request was cancelled. Call it from an owner task.
pub(super) fn was_cancelled(request_id: &str) -> bool {
    CANCELLED_REQUESTS.with_borrow(|requests| requests.iter().any(|id| id == request_id))
}

fn owner_code(owner: Owner) -> u8 {
    match owner {
        Owner::Manual => 1,
        Owner::Queue => 2,
    }
}

fn sender() -> &'static Sender<Task> {
    static OWNER: OnceLock<Sender<Task>> = OnceLock::new();
    OWNER.get_or_init(|| {
        let (sender, receiver) = channel();
        std::thread::spawn(move || run_owner(receiver));
        sender
    })
}

fn run_owner(receiver: Receiver<Task>) {
    ON_OWNER.with(|flag| flag.set(true));
    let mut slot: Option<Session> = None;
    for task in receiver {
        // Dev and test builds unwind: a panicking task drops its reply, so its
        // caller sees `None`, and the owner keeps serving. Release builds set
        // `panic = "abort"` (Cargo.toml), so this catch never runs there; the
        // panic hook logs first and the process aborts.
        if catch_unwind(AssertUnwindSafe(|| task(&mut slot))).is_err() {
            crate::logging::error("Download session task panicked.");
        }
        let owner = slot
            .as_ref()
            .map_or(NO_OWNER, |session| owner_code(session.owner));
        SLOT_OWNER.store(owner, Ordering::SeqCst);
    }
}

/// Run a task on the owner and wait for its result. `None` means the owner
/// did not answer: it was asked from its own thread, or the task panicked.
pub(super) fn run<R: Send + 'static>(
    task: impl FnOnce(&mut Option<Session>) -> R + Send + 'static,
) -> Option<R> {
    if ON_OWNER.with(Cell::get) {
        crate::logging::error("Download session owner asked itself for a result.");
        return None;
    }
    let (reply, answer) = channel();
    sender()
        .send(Box::new(move |slot| {
            let _ = reply.send(task(slot));
        }))
        .ok()?;
    answer.recv().ok()
}

/// Result of asking the owner to install a session.
pub(super) enum Installed {
    Accepted,
    /// The session's request was cancelled before this install.
    RequestCancelled,
    /// A submission never replaces a running manual download.
    Busy {
        session_id: u64,
    },
    /// Another owner holds the slot.
    Conflict {
        session_id: u64,
    },
    /// The same owner holds the slot. The caller cancels and awaits that
    /// session, then installs this one with the returned values.
    Occupied {
        session_id: u64,
        session: Box<Session>,
        completion: Sender<DownloadCompletion>,
    },
}

/// Make `session` current. Registration with the coordinator happens in the
/// same task, so a cancel or finish that sees the session always finds its
/// sink. `None` when the owner did not answer.
pub(super) fn install(
    session: Box<Session>,
    completion: Sender<DownloadCompletion>,
) -> Option<Installed> {
    run(move |slot| {
        let Ok(_admission) = crate::updater::admit_change() else {
            return Installed::RequestCancelled;
        };
        // A session with a request ID is a submission: a cancel that beat it
        // here stops it, and it never replaces a running session.
        let submitted = session.request_id.is_some();
        if session
            .request_id
            .as_deref()
            .is_some_and(|id| was_cancelled(id) || crate::submit::invalidated(id))
        {
            return Installed::RequestCancelled;
        }
        let existing = slot
            .as_ref()
            .map(|current| (current.id, current.owner, current.cancelled));
        match existing {
            Some((session_id, owner, _)) if owner != session.owner => {
                Installed::Conflict { session_id }
            }
            Some((session_id, _, false)) if submitted => Installed::Busy { session_id },
            Some((session_id, _, _)) => Installed::Occupied {
                session_id,
                session,
                completion,
            },
            None => {
                crate::coordinator::register(session.id, completion);
                manual_started(&session);
                *slot = Some(*session);
                Installed::Accepted
            }
        }
    })
}

/// Read-only hint: whether `owner` may take the slot. `install` decides for
/// real, so a stale answer only costs a retry.
pub fn can_start(owner: Owner) -> bool {
    let hint = SLOT_OWNER.load(Ordering::SeqCst);
    hint == NO_OWNER || hint == owner_code(owner)
}

/// Read-only hint: whether any session holds the slot.
pub fn is_busy() -> bool {
    SLOT_OWNER.load(Ordering::SeqCst) != NO_OWNER
}
