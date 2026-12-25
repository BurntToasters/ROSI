//! Single active download session: yt-dlp download, optional FFmpeg
//! conversion, cancellation, structured progress, and completion reporting.
//!
//! The one `Session` lives on the session owner thread
//! (`downloader/session_owner.rs`). Every read or change of it is a task the
//! owner runs in arrival order, so a replaced session's events are dropped.
//!
//! Waits, by caller:
//! - Caller -> owner: a task and its reply. The owner waits on nothing else.
//!   Its tasks emit events and make non-blocking submits to the coordinator.
//! - Caller -> coordinator: `await_finalized`, from caller threads only.
//! - Process waits, termination, and stats writes run on the caller, after the
//!   owner returns a plan or a completion.
//!
//! `install` makes a session current. `cancel_session` returns the session's
//! children to terminate. `finish_locked` takes the session out, so only the
//! first finish gets its completion. `COUNTER` stays an atomic id source, since
//! ids are minted before install. `can_start` and `is_busy` read an atomic hint
//! that install decides on.

use crate::progress::{self, Reporter};
use crate::staging::{
    is_bookkeeping_name, is_rename_probe_name, is_ytdlp_intermediate, DownloadStage,
};
use crate::types::{
    DownloadCompletion, DownloadRequestOptions, Outcome, Owner, QueueProgress, Settings,
};
use crate::validation::resolve_path;
use std::collections::VecDeque;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc::Sender;
use std::sync::{Arc, Mutex};
use tokio::sync::watch;

mod commands;
mod conversion;
mod events;
mod exit;
mod prepare;
mod publication;
mod session_owner;

use events::{apply_taskbar, emit_phase, send_progress};
use exit::{watch_ytdlp, ExitWatch};
use prepare::{
    announce_command, build_command_args, create_ffmpeg_guard, prepare_download_dir, reserve_spawn,
    reserve_staging, spawn_and_register, start_network_guard, validate_request,
};
use session_owner::Installed;

pub use commands::*;
pub use session_owner::{can_start, is_busy};

pub(crate) const CANCELLED_STATUS: &str = "⏹️ Cancelled.";
const CANCELLED_PROGRESS: &str = "⏹️ Download/Conversion cancelled by user.";
const MAX_DIAGNOSTIC_LINE: usize = 32 * 1024;
const PIPE_READER_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(2);

struct Session {
    id: u64,
    completion_id: String,
    started_at: u64,
    request: DownloadRequestOptions,
    owner: Owner,
    /// Set for a `submit_download` session. Reported in events, never stored.
    request_id: Option<String>,
    cancelled: bool,
    /// Signalled by `cancel_session`; the proxy observes it through a receiver.
    network_cancellation: watch::Sender<bool>,
    cancel_notify: bool,
    ytdlp: Option<Arc<crate::process_util::ManagedChild>>,
    ytdlp_exit_pending: bool,
    conversion_pending: bool,
    ffmpeg: Option<Arc<crate::process_util::ManagedChild>>,
    ytdlp_postprocess: bool,
    ytdlp_download_finished: bool,
    /// Playlist entry the progress flags above belong to.
    ytdlp_playlist_index: Option<f64>,
    conversion_format: Option<String>,
    completed_paths: Vec<PathBuf>,
    failed_paths: Vec<PathBuf>,
    conversion_failures: Vec<String>,
    /// Set when a playlist run lost some entries but produced others.
    partial_error: Option<String>,
    reporter: Reporter,
}

/// Session ids. Minted before a session is installed, so a caller needs no
/// round trip for one. Not owner state.
static COUNTER: AtomicU64 = AtomicU64::new(0);

/// Run `f` on the current session if it has id `id`. `None` when that session
/// is gone or was replaced. `f` runs on the session owner, in arrival order.
fn with_session<R: Send + 'static>(
    id: u64,
    f: impl FnOnce(&mut Session) -> R + Send + 'static,
) -> Option<R> {
    session_owner::run(move |slot| match slot.as_mut() {
        Some(session) if session.id == id => Some(f(session)),
        _ => None,
    })
    .flatten()
}

/// The active session's id when another owner holds the slot. Callers wait on
/// it with `coordinator::await_finalized` instead of polling.
pub fn blocking_session(owner: Owner) -> Option<u64> {
    session_owner::run(move |slot| {
        slot.as_ref()
            .filter(|session| session.owner != owner)
            .map(|session| session.id)
    })
    .flatten()
}

#[derive(Default)]
struct CompletionMeta {
    format: Option<String>,
    bytes: Option<u64>,
    file_path: Option<PathBuf>,
    output_paths: Option<Vec<PathBuf>>,
    failed_paths: Option<Vec<PathBuf>>,
    error: Option<String>,
    progress_message: Option<String>,
    suppress_legacy_complete: bool,
}

/// A session's partial results, copied on the owner. Sizes are read later on
/// the caller by `partial_completion_meta`, so no disk work runs on the owner.
struct PartialResults {
    completed: Vec<PathBuf>,
    failed: Vec<PathBuf>,
    conversion_format: Option<String>,
    conversion_failures: Vec<String>,
}

fn partial_results(session: &Session) -> PartialResults {
    PartialResults {
        completed: session.completed_paths.clone(),
        failed: session.failed_paths.clone(),
        conversion_format: session.conversion_format.clone(),
        conversion_failures: session.conversion_failures.clone(),
    }
}

/// Runs on the caller. Stats the completed files outside the owner.
fn partial_completion_meta(partial: PartialResults) -> CompletionMeta {
    let PartialResults {
        completed,
        failed,
        conversion_format,
        conversion_failures,
    } = partial;
    let final_path = completed.last().cloned();
    let bytes = completed
        .iter()
        .filter_map(|path| crate::fs_util::file_size(path))
        .fold(0u64, u64::saturating_add);
    CompletionMeta {
        format: final_path
            .as_deref()
            .and_then(output_format_from_path)
            .or(conversion_format),
        bytes: (!completed.is_empty()).then_some(bytes),
        file_path: final_path,
        output_paths: (!completed.is_empty()).then_some(completed),
        failed_paths: (!failed.is_empty()).then_some(failed),
        error: (!conversion_failures.is_empty()).then(|| conversion_failures.join("; ")),
        ..CompletionMeta::default()
    }
}

fn output_format_from_path(path: &Path) -> Option<String> {
    path.extension()
        .map(|extension| extension.to_string_lossy().to_ascii_lowercase())
        .filter(|extension| !extension.is_empty())
}

/// Take the session out of the slot and publish its completion events. Runs on
/// the owner, so these events precede any later session's events. `None` when
/// the session is no longer current, so its completion was already taken.
fn finish_locked(
    slot: &mut Option<Session>,
    id: u64,
    status_message: &str,
    outcome: Outcome,
    meta: CompletionMeta,
) -> Option<DownloadCompletion> {
    if slot.as_ref().is_none_or(|session| session.id != id) {
        return None;
    }
    let mut session = slot.take()?;
    let mut outcome = outcome;
    let mut meta = meta;
    let partial_status;
    let mut status_message = status_message;
    if let Some(partial) = session.partial_error.take() {
        if outcome == Outcome::Success || outcome == Outcome::Failed {
            outcome = Outcome::Failed;
            partial_status = format!("⚠️ Playlist partially downloaded. {partial}");
            status_message = &partial_status;
            meta.error = Some(match meta.error.take() {
                Some(existing) => format!("{partial}; {existing}"),
                None => partial,
            });
        }
    }
    let final_path = meta.file_path.map(resolve_path);
    // `complete_session` fills in `bytes` on the caller before this runs.
    let size_bytes = meta.bytes;
    let completion = DownloadCompletion {
        id: session.completion_id.clone(),
        session_id: Some(session.id),
        owner: session.owner,
        queue_item_id: session
            .reporter
            .queue
            .as_ref()
            .and_then(|queue| queue.queue_item_id.clone()),
        outcome,
        status_message: status_message.to_string(),
        url: session.request.url.clone(),
        profile: session.request.profile.clone(),
        preset_id: session.request.preset_id.clone(),
        preset_name: session.request.preset_name.clone(),
        request: session.request.clone(),
        filename: final_path
            .as_ref()
            .and_then(|path| path.file_name())
            .map(|name| name.to_string_lossy().into_owned()),
        output_path: final_path
            .as_ref()
            .map(|path| path.to_string_lossy().into_owned()),
        output_paths: meta.output_paths.as_ref().map(|paths| {
            paths
                .iter()
                .map(|path| resolve_path(path).to_string_lossy().into_owned())
                .collect()
        }),
        failed_paths: meta.failed_paths.as_ref().map(|paths| {
            paths
                .iter()
                .map(|path| resolve_path(path).to_string_lossy().into_owned())
                .collect()
        }),
        size_bytes,
        format: meta.format.clone(),
        error: meta
            .error
            .clone()
            .or_else(|| (outcome == Outcome::Failed).then(|| status_message.to_string())),
        started_at: session.started_at,
        completed_at: crate::app_state::now_ms(),
        request_id: None,
    };
    if let Some(message) = meta.progress_message {
        crate::app_state::emit("progress", message);
    }
    if !meta.suppress_legacy_complete {
        crate::app_state::emit("complete", status_message.to_string());
    }
    // Only the event names the request; the stored records do not.
    crate::app_state::emit(
        "download-complete",
        DownloadCompletion {
            request_id: session.request_id.clone(),
            ..completion.clone()
        },
    );
    let mut idle = progress::idle_event(session.reporter.plan, session.reporter.queue.as_ref());
    idle.session_id = Some(session.id);
    idle.request_id = session.request_id.take();
    crate::app_state::emit("job-progress", idle.clone());
    if session.reporter.show_taskbar {
        apply_taskbar(&idle);
    }
    Some(completion)
}

/// Finalize a session and route its terminal result. Only the first call for a
/// session gets its completion, so the coordinator sees each session once.
fn complete_session(id: u64, status_message: &str, outcome: Outcome, mut meta: CompletionMeta) {
    // Disk work stays on the caller: the size of the final file is read here
    // when no partial sizes were already summed.
    if meta.bytes.is_none() {
        meta.bytes = meta
            .file_path
            .as_deref()
            .map(resolve_path)
            .as_deref()
            .and_then(crate::fs_util::file_size);
    }
    let status_message = status_message.to_string();
    let finished =
        session_owner::run(move |slot| finish_locked(slot, id, &status_message, outcome, meta))
            .flatten();
    let Some(completion) = finished else {
        return;
    };
    match completion.outcome {
        Outcome::Success => crate::stats::record(
            Outcome::Success,
            completion.format.as_deref(),
            completion.size_bytes,
        ),
        other => crate::stats::record(other, None, None),
    }
    if completion.owner == Owner::Manual {
        // Written on the caller, after the owner returned the completion, so
        // shutdown's activity flush covers it. Disk work stays off the owner.
        crate::activity::record(&completion);
    }
    let notify = (completion.owner == Owner::Manual).then(|| completion.clone());
    crate::coordinator::terminal(id, completion);
    // Last, so a slow OS call delays neither the record nor the result.
    if let Some(completion) = notify {
        crate::notifications::download_finished(&completion);
    }
}

/// What a cancel leaves to its caller: the children to terminate, and whether
/// to wait for the reader thread or finish the session now.
struct CancelPlan {
    id: u64,
    wait: bool,
    children: Vec<Arc<crate::process_util::ManagedChild>>,
    partial: PartialResults,
    show: bool,
}

/// Cancel the session held by any owner. Only the app stop path uses this:
/// stop must end whatever is running. `notify` controls whether the
/// user-facing cancellation message and legacy `complete` event are sent for
/// queue runs. Manual sessions always announce their cancellation.
pub fn cancel_active_session(notify: bool) {
    cancel_session(None, None, notify, true, false);
}

/// Cancel only the session that `owner` holds. A session held by the other
/// owner is left running. Never waits on the other owner's session.
pub fn cancel_owned_session(owner: Owner, notify: bool) {
    cancel_session(None, Some(owner), notify, true, false);
}

/// Cancel one session by id, but only if `owner` still holds it. A session
/// that already finished, or a newer one that took the slot, is left alone.
/// This is how a queue cancel targets the run it was taken for.
pub fn cancel_owned_session_by_id(id: u64, owner: Owner, notify: bool) {
    cancel_session(Some(id), Some(owner), notify, true, false);
}

/// Shutdown and stop path: never announces the cancellation, and kills yt-dlp
/// before ffmpeg.
pub fn kill_all_processes() {
    cancel_session(None, None, false, false, true);
}

/// Shared cancel body. `target` names one session, or the current one when
/// `None`. `owner`, when set, restricts the cancel to sessions that owner
/// holds. `notify` and `notify_manual` decide whether the cancel is announced.
/// `ytdlp_first` sets the child termination order. Termination and waits run
/// here, on the caller, never on the owner.
fn cancel_session(
    target: Option<u64>,
    owner: Option<Owner>,
    notify: bool,
    notify_manual: bool,
    ytdlp_first: bool,
) {
    let plan = session_owner::run(move |slot| {
        cancel_locked(slot, target, owner, notify, notify_manual, ytdlp_first)
    })
    .flatten();
    let Some(plan) = plan else {
        // An owner-filtered cancel waits for nothing: the session it did not
        // match belongs to the other owner, or already left the slot and is
        // routed by its own finish. Waiting on "every registered session"
        // here would let a manual download block a queue cancel.
        if owner.is_some() {
            return;
        }
        // Nothing current matched. A named session that was already replaced
        // or finished is still awaited, so its terminal result is routed first.
        crate::coordinator::await_finalized(target);
        return;
    };
    finish_cancel(plan);
}

/// Cancel a submission by its request ID. The manual session that carries it is
/// cancelled; otherwise the ID is remembered, so the submission never installs.
/// One owner task, so the cancel cannot fall between the two.
pub fn cancel_request(request_id: String) {
    let plan = session_owner::run(move |slot| {
        let installed = slot.as_ref().is_some_and(|session| {
            session.owner == Owner::Manual
                && session.request_id.as_deref() == Some(request_id.as_str())
        });
        if installed {
            cancel_locked(slot, None, Some(Owner::Manual), true, true, false)
        } else {
            session_owner::remember_cancelled(request_id);
            None
        }
    })
    .flatten();
    if let Some(plan) = plan {
        finish_cancel(plan);
    }
}

/// Whether `cancel_request` named a submission that has no session.
pub fn request_cancelled(request_id: &str) -> bool {
    let request_id = request_id.to_string();
    session_owner::run(move |_| session_owner::was_cancelled(&request_id)).unwrap_or(false)
}

/// Whether a manual download holds the slot and is not being cancelled. A hint
/// for refusing early; the install task decides.
pub fn manual_session_running() -> bool {
    session_owner::run(|slot| {
        slot.as_ref()
            .is_some_and(|session| session.owner == Owner::Manual && !session.cancelled)
    })
    .unwrap_or(false)
}

/// Terminate what a cancel took from the session, then wait for or finish it.
fn finish_cancel(plan: CancelPlan) {
    for child in plan.children {
        crate::process_util::terminate_tree(&child);
    }
    if plan.wait {
        // The reader thread finalizes the session once yt-dlp has exited.
        crate::coordinator::await_finalized(Some(plan.id));
        return;
    }
    let meta = with_cancel_notice(partial_completion_meta(plan.partial), plan.show);
    complete_session(plan.id, CANCELLED_STATUS, Outcome::Cancelled, meta);
}

/// Owner side of a cancel: mark the session and hand its children to the caller.
fn cancel_locked(
    slot: &mut Option<Session>,
    target: Option<u64>,
    owner: Option<Owner>,
    notify: bool,
    notify_manual: bool,
    ytdlp_first: bool,
) -> Option<CancelPlan> {
    let session = slot.as_mut().filter(|session| {
        target.is_none_or(|id| session.id == id)
            && owner.is_none_or(|wanted| session.owner == wanted)
    })?;
    session.cancelled = true;
    session.network_cancellation.send_replace(true);
    let show = notify || (notify_manual && session.owner == Owner::Manual);
    session.cancel_notify |= show;
    // `ytdlp_exit_pending` also covers a spawn that is reserved but not yet
    // registered: the spawning caller then finalizes the session itself.
    let wait = session.ytdlp_exit_pending || session.conversion_pending || session.ytdlp.is_some();
    if wait {
        session.ytdlp_exit_pending = true;
    }
    let (first, second) = if ytdlp_first {
        (session.ytdlp.take(), session.ffmpeg.take())
    } else {
        (session.ffmpeg.take(), session.ytdlp.take())
    };
    let children = [first, second].into_iter().flatten().collect();
    Some(CancelPlan {
        id: session.id,
        wait,
        children,
        partial: partial_results(session),
        show,
    })
}

/// Stream lines (split on `\n` and `\r`) from a child pipe.
fn read_lines<R: Read + Send + 'static>(
    reader: Option<R>,
    mut on_line: impl FnMut(&str) + Send + 'static,
) -> std::sync::mpsc::Receiver<()> {
    let (sender, receiver) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let Some(mut reader) = reader else {
            let _ = sender.send(());
            return;
        };
        let marker = b" [truncated] ";
        let edge = (MAX_DIAGNOSTIC_LINE.saturating_sub(marker.len())) / 2;
        let mut line = Vec::with_capacity(MAX_DIAGNOSTIC_LINE);
        let mut prefix = Vec::with_capacity(edge);
        let mut tail = VecDeque::with_capacity(edge);
        let mut truncated = false;
        let mut chunk = [0u8; 8192];
        let finish = |line: &mut Vec<u8>,
                      prefix: &mut Vec<u8>,
                      tail: &mut VecDeque<u8>,
                      truncated: &mut bool,
                      on_line: &mut dyn FnMut(&str)| {
            if *truncated {
                let mut bounded = Vec::with_capacity(prefix.len() + marker.len() + tail.len());
                bounded.extend_from_slice(prefix);
                bounded.extend_from_slice(marker);
                bounded.extend(tail.iter().copied());
                let text = String::from_utf8_lossy(&bounded);
                on_line(text.as_ref());
            } else {
                let text = String::from_utf8_lossy(line);
                on_line(text.as_ref());
            }
            line.clear();
            prefix.clear();
            tail.clear();
            *truncated = false;
        };
        loop {
            match reader.read(&mut chunk) {
                Ok(0) | Err(_) => break,
                Ok(read) => {
                    for byte in &chunk[..read] {
                        if *byte == b'\n' || *byte == b'\r' {
                            finish(
                                &mut line,
                                &mut prefix,
                                &mut tail,
                                &mut truncated,
                                &mut on_line,
                            );
                            continue;
                        }
                        if !truncated && line.len() < MAX_DIAGNOSTIC_LINE {
                            line.push(*byte);
                            continue;
                        }
                        if !truncated {
                            prefix.extend_from_slice(&line[..edge.min(line.len())]);
                            tail.extend(line[line.len().saturating_sub(edge)..].iter().copied());
                            line.clear();
                            truncated = true;
                        }
                        if edge > 0 {
                            if tail.len() == edge {
                                tail.pop_front();
                            }
                            tail.push_back(*byte);
                        }
                    }
                }
            }
        }
        if truncated || !line.is_empty() {
            finish(
                &mut line,
                &mut prefix,
                &mut tail,
                &mut truncated,
                &mut on_line,
            );
        }
        let _ = sender.send(());
    });
    receiver
}

fn wait_for_readers(readers: [std::sync::mpsc::Receiver<()>; 2]) -> bool {
    let deadline = std::time::Instant::now() + PIPE_READER_TIMEOUT;
    readers.into_iter().all(|reader| {
        matches!(
            reader.recv_timeout(deadline.saturating_duration_since(std::time::Instant::now())),
            Ok(()) | Err(std::sync::mpsc::RecvTimeoutError::Disconnected)
        )
    })
}

/// Append one line within `limit` bytes. Returns whether older text was dropped
/// to make room, which leaves a partial first line in the buffer.
fn append_bounded(buffer: &Mutex<String>, line: &str, limit: usize, keep_tail: bool) -> bool {
    let Ok(mut text) = buffer.lock() else {
        return false;
    };
    let mut cut_text = false;
    let marker = "[truncated]";
    let max_line = limit.saturating_sub(1);
    let bounded_line = if line.len() > max_line {
        let edge = max_line.saturating_sub(marker.len()) / 2;
        let mut start = line.len().saturating_sub(edge);
        while start < line.len() && !line.is_char_boundary(start) {
            start += 1;
        }
        let mut end = edge.min(line.len());
        while end > 0 && !line.is_char_boundary(end) {
            end -= 1;
        }
        format!("{}{}{}", &line[..end], marker, &line[start..])
    } else {
        line.to_string()
    };
    let addition_len = bounded_line.len().saturating_add(1);
    if text.len() + addition_len > limit {
        if !keep_tail {
            return false;
        }
        let mut cut = text
            .len()
            .saturating_add(addition_len)
            .saturating_sub(limit);
        while cut < text.len() && !text.is_char_boundary(cut) {
            cut += 1;
        }
        text.drain(..cut);
        cut_text = true;
    }
    text.push_str(&bounded_line);
    text.push('\n');
    cut_text
}

/// Why no session was installed.
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Refusal {
    /// Another owner holds the slot.
    OtherOwner,
    /// A submission found a manual download running.
    Busy,
    /// The submission was cancelled first.
    Cancelled,
    Unavailable,
}

/// Returned when no session was installed, which for a queue run or a manual
/// start means another owner holds the slot. The caller keeps its
/// completion sender and can retry later.
pub struct OwnerConflict {
    pub message: String,
    /// The session holding the slot, for the caller to await.
    pub session_id: u64,
    pub reason: Refusal,
}

/// Start a download. Validation failures are reported through the normal
/// completion path; `Err` means no session was installed. `request_id` is set
/// by `submit_download` alone.
///
/// `after_install` runs on the caller once the session is current, with its
/// id. It returns `Some(notify)` when a cancel that landed before the session
/// was visible must apply to it. The session is then cancelled before any
/// validation, directory work, or process spawn.
pub fn start_download(
    options: crate::download_options::ResolvedDownloadOptions,
    owner: Owner,
    request_id: Option<String>,
    queue_progress: Option<QueueProgress>,
    completion: Sender<DownloadCompletion>,
    after_install: impl FnOnce(u64) -> Option<bool>,
) -> Result<u64, OwnerConflict> {
    let request = options.request;
    let effective = options.effective_settings;
    let compatible_default = request
        .profile
        .as_deref()
        .unwrap_or(effective.download_mode.as_str())
        == "compatible"
        && request.video_format.is_none()
        && request.audio_format.is_none()
        && !request.audio_only.unwrap_or(effective.audio_only);
    let snapshot = request.clone();
    let plan = progress::resolve_plan(&effective);
    let id = COUNTER.fetch_add(1, Ordering::SeqCst) + 1;
    let (mut session, network_cancel_receiver) =
        new_session(id, snapshot, owner, plan, queue_progress, &effective);
    session.request_id = request_id;
    install_session(id, session, completion)?;
    if let Some(notify) = after_install(id) {
        cancel_session(Some(id), Some(owner), notify, true, false);
        return Ok(id);
    }

    let requested_ffmpeg = request
        .ffmpeg_path
        .clone()
        .filter(|path| !path.is_empty())
        .unwrap_or_else(|| effective.ffmpeg_path.clone());
    let ffmpeg_command = crate::sidecars::effective_ffmpeg(Some(&requested_ffmpeg));
    let ytdlp = crate::sidecars::ytdlp_path();
    let url = request.url.clone();

    if !validate_request(id, &request, &ytdlp) {
        return Ok(id);
    }
    let Some(download_dir) = prepare_download_dir(id, &request) else {
        return Ok(id);
    };
    let Some((download_stage, path_output_file)) = reserve_staging(id, &download_dir) else {
        return Ok(id);
    };
    let Some(ffmpeg_guard) =
        create_ffmpeg_guard(id, &request, &requested_ffmpeg, &path_output_file)
    else {
        return Ok(id);
    };
    let ffmpeg_location = ffmpeg_guard.location().to_string_lossy().into_owned();
    let Some(network_guard) =
        start_network_guard(id, network_cancel_receiver, &effective, &path_output_file)
    else {
        return Ok(id);
    };
    let proxy_url = network_guard.proxy_url().to_string();
    let (args, status_messages) = build_command_args(
        &request,
        &effective,
        &download_stage.directory,
        &ffmpeg_location,
        &path_output_file,
        &proxy_url,
    );
    announce_command(id, &url, status_messages, &args);

    // Reserve the spawn in the owner's task. A cancel that lands before this
    // stops the start here. One that lands after waits for the spawn, and
    // `spawn_and_register` finalizes the session if it was cancelled meanwhile.
    if !reserve_spawn(id) {
        let _ = std::fs::remove_file(&path_output_file);
        return Ok(id);
    }

    let Some(child) = spawn_and_register(id, &ytdlp, &args, &path_output_file) else {
        return Ok(id);
    };
    watch_ytdlp(
        child,
        ExitWatch {
            id,
            compatible_default,
            proxy_url,
            path_output_file,
            stage: download_stage,
            download_dir,
            effective,
            ffmpeg_command,
            network_guard,
            ffmpeg_guard,
        },
    );
    Ok(id)
}

fn new_session(
    id: u64,
    request: DownloadRequestOptions,
    owner: Owner,
    plan: progress::Plan,
    queue_progress: Option<QueueProgress>,
    effective: &Settings,
) -> (Box<Session>, watch::Receiver<bool>) {
    let (network_cancellation, network_cancel_receiver) = watch::channel(false);
    let session = Box::new(Session {
        id,
        completion_id: crate::fs_util::uuid_v4(),
        started_at: crate::app_state::now_ms(),
        request,
        owner,
        request_id: None,
        cancelled: false,
        network_cancellation,
        cancel_notify: false,
        ytdlp: None,
        ytdlp_exit_pending: false,
        conversion_pending: false,
        ffmpeg: None,
        ytdlp_postprocess: false,
        ytdlp_download_finished: false,
        ytdlp_playlist_index: None,
        conversion_format: None,
        completed_paths: Vec::new(),
        failed_paths: Vec::new(),
        conversion_failures: Vec::new(),
        partial_error: None,
        reporter: Reporter::new(plan, queue_progress, effective.show_taskbar_progress),
    });
    (session, network_cancel_receiver)
}

/// Make the session current. A session of the same owner that holds the slot
/// is cancelled and awaited first.
fn install_session(
    id: u64,
    mut session: Box<Session>,
    completion: Sender<DownloadCompletion>,
) -> Result<(), OwnerConflict> {
    let mut completion = completion;
    loop {
        match session_owner::install(session, completion) {
            None => {
                return Err(OwnerConflict {
                    message: "Download session is unavailable.".to_string(),
                    session_id: id,
                    reason: Refusal::Unavailable,
                })
            }
            Some(Installed::Accepted) => return Ok(()),
            Some(Installed::Conflict { session_id }) => {
                return Err(OwnerConflict {
                    message: "Download session already active with a different owner.".to_string(),
                    session_id,
                    reason: Refusal::OtherOwner,
                })
            }
            Some(Installed::Busy { session_id }) => {
                return Err(OwnerConflict {
                    message: "A manual download is already running.".to_string(),
                    session_id,
                    reason: Refusal::Busy,
                })
            }
            Some(Installed::RequestCancelled) => {
                return Err(OwnerConflict {
                    message: "The download request was cancelled.".to_string(),
                    session_id: id,
                    reason: Refusal::Cancelled,
                })
            }
            Some(Installed::Occupied {
                session_id,
                session: waiting,
                completion: returned,
            }) => {
                // Same owner: cancel the session that holds the slot, wait for
                // its finalization, then install this one.
                cancel_session(Some(session_id), None, false, true, false);
                crate::coordinator::await_finalized(Some(session_id));
                session = waiting;
                session.started_at = crate::app_state::now_ms();
                completion = returned;
            }
        }
    }
}

/// Fail the session after one progress line. The caller returns afterwards.
fn fail_session(id: u64, progress: impl Into<String>, status: &str, meta: CompletionMeta) {
    send_progress(id, progress);
    complete_session(id, status, Outcome::Failed, meta);
}

fn error_meta(error: String) -> CompletionMeta {
    CompletionMeta {
        error: Some(error),
        ..CompletionMeta::default()
    }
}

/// Staged entries that the startup recovery sweep would return to the user: a
/// non-empty regular file that is not a yt-dlp intermediate or a ROSI
/// bookkeeping/probe name. An entry that cannot be inspected is kept: a
/// transient stat failure must not let `DownloadStage::drop` delete it.
fn recoverable_stage_entries(
    stage: &DownloadStage,
    path_output_file: Option<&Path>,
) -> Vec<PathBuf> {
    let Some(entries) = stage.owned_entries.as_ref() else {
        return Vec::new();
    };
    let mut recoverable = entries
        .keys()
        .map(|relative| stage.directory.join(relative))
        .filter(|path| {
            if path_output_file.is_some_and(|output| output == path) {
                return false;
            }
            let Some(name) = path.file_name().map(|name| name.to_string_lossy()) else {
                return false;
            };
            if is_bookkeeping_name(&name) {
                return false;
            }
            match std::fs::symlink_metadata(path) {
                Ok(metadata) => {
                    metadata.file_type().is_file()
                        && metadata.len() > 0
                        && !is_ytdlp_intermediate(&name)
                        && !(is_rename_probe_name(&name) && metadata.len() <= 1)
                }
                // The observed entry is gone, not awaiting recovery.
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => false,
                Err(_) => true,
            }
        })
        .collect::<Vec<_>>();
    recoverable.sort();
    recoverable
}

/// Keep a stage that still holds completed media or sidecars after the files
/// yt-dlp reported were published. `DownloadStage::drop` otherwise verifies and
/// removes the whole stage, which would discard a failed entry's completed
/// format streams (audit H1). Returns the recovery note for the completion.
fn retain_recoverable_leftovers(
    id: u64,
    stage: &mut DownloadStage,
    path_output_file: Option<&Path>,
) -> Option<String> {
    let leftovers = recoverable_stage_entries(stage, path_output_file);
    if leftovers.is_empty() {
        return None;
    }
    stage.preserve_on_drop = true;
    let note = format!(
        "Kept {} unpublished completed file{} in recovery staging at {}.",
        leftovers.len(),
        if leftovers.len() == 1 { "" } else { "s" },
        stage.directory.display()
    );
    crate::logging::warn(&note);
    send_progress(id, format!("⚠️ {note}"));
    Some(note)
}

/// Add the cancellation notice, or silence it, to a completion's meta.
fn with_cancel_notice(mut meta: CompletionMeta, cancel_notify: bool) -> CompletionMeta {
    meta.progress_message = cancel_notify.then(|| CANCELLED_PROGRESS.to_string());
    meta.suppress_legacy_complete = !cancel_notify;
    meta
}

fn complete_cancelled(id: u64, meta: CompletionMeta, cancel_notify: bool) {
    complete_session(
        id,
        CANCELLED_STATUS,
        Outcome::Cancelled,
        with_cancel_notice(meta, cancel_notify),
    );
}

/// `(cancelled, cancel_notify)` read in one owner task. Read before a failure
/// is reported, so a cancel that landed after the exit was classified still
/// reports as cancelled. A missing session reads as cancelled, which makes the
/// completion a no-op.
fn cancel_state(id: u64) -> (bool, bool) {
    with_session(id, |session| (session.cancelled, session.cancel_notify)).unwrap_or((true, false))
}

/// Port of npm `sanitize-filename`: strip reserved/control characters,
/// Windows reserved names, and trailing dots/spaces; cap at 255 bytes.
pub fn sanitize_filename(input: &str) -> String {
    let mut cleaned: String = input
        .chars()
        .filter(|c| {
            !matches!(c, '/' | '?' | '<' | '>' | '\\' | ':' | '*' | '|' | '"')
                && !(('\u{0}'..='\u{1f}').contains(c) || ('\u{80}'..='\u{9f}').contains(c))
        })
        .collect();
    if cleaned.chars().all(|c| c == '.') {
        cleaned.clear();
    }
    // Trim before the reserved-name test: Windows ignores trailing spaces and
    // dots, so `con ` and `CON .txt` name the console device too.
    let trimmed = cleaned.trim_end_matches(['.', ' ']);
    let stem = trimmed
        .split('.')
        .next()
        .unwrap_or("")
        .trim_end_matches(' ')
        .to_ascii_lowercase();
    let reserved = matches!(stem.as_str(), "con" | "prn" | "aux" | "nul")
        || ((stem.starts_with("com") || stem.starts_with("lpt"))
            && stem.len() == 4
            && stem.as_bytes()[3].is_ascii_digit());
    let trimmed = if reserved {
        String::new()
    } else {
        trimmed.to_string()
    };
    let mut end = trimmed.len().min(255);
    while end > 0 && !trimmed.is_char_boundary(end) {
        end -= 1;
    }
    trimmed[..end].to_string()
}

fn active_not_cancelled(id: u64) -> bool {
    with_session(id, |session| !session.cancelled).unwrap_or(false)
}

#[cfg(test)]
mod audit4_tests {
    use super::*;
    use std::sync::mpsc;
    use std::time::Duration;
    static SERIAL: Mutex<()> = Mutex::new(());

    fn session() -> Session {
        Session {
            id: u64::MAX,
            completion_id: "audit4".into(),
            started_at: 1,
            request: DownloadRequestOptions::default(),
            owner: Owner::Queue,
            request_id: None,
            cancelled: false,
            network_cancellation: watch::channel(false).0,
            cancel_notify: false,
            ytdlp: None,
            ytdlp_exit_pending: false,
            conversion_pending: false,
            ffmpeg: None,
            ytdlp_postprocess: false,
            ytdlp_download_finished: false,
            ytdlp_playlist_index: None,
            conversion_format: None,
            completed_paths: vec![],
            failed_paths: vec![],
            conversion_failures: vec![],
            partial_error: None,
            reporter: Reporter::new(progress::Plan::default(), None, false),
        }
    }

    #[test]
    fn cancellation_retains_explicit_recovery_error() {
        let _serial = SERIAL.lock().unwrap();
        let (tx, rx) = mpsc::channel();
        assert!(matches!(
            session_owner::install(Box::new(session()), tx),
            Some(Installed::Accepted)
        ));
        complete_session(
            u64::MAX,
            "Cancelled",
            Outcome::Cancelled,
            CompletionMeta {
                error: Some("Recovery at /tmp/staging".into()),
                ..CompletionMeta::default()
            },
        );
        assert_eq!(
            rx.recv_timeout(Duration::from_secs(5))
                .unwrap()
                .error
                .as_deref(),
            Some("Recovery at /tmp/staging")
        );
    }
}
