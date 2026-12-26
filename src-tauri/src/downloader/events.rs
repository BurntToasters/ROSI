//! Progress and event emission for the download session: console lines,
//! job-progress events, the taskbar, and yt-dlp progress parsing.

use super::{with_session, Session};
use crate::progress::{self, Metrics};
use crate::types::{JobProgressEvent, Phase};

pub(super) fn send_progress(id: u64, message: impl Into<String>) {
    let message = message.into();
    with_session(id, move |_| crate::app_state::emit("progress", message));
}

pub(super) fn apply_taskbar(event: &JobProgressEvent) {
    if cfg!(target_os = "linux") {
        return;
    }
    let Some(window) = crate::app_state::main_window() else {
        return;
    };
    use tauri::window::{ProgressBarState, ProgressBarStatus};
    let state = if event.phase == Phase::Idle {
        ProgressBarState {
            status: Some(ProgressBarStatus::None),
            progress: None,
        }
    } else if event.indeterminate {
        ProgressBarState {
            status: Some(ProgressBarStatus::Indeterminate),
            progress: None,
        }
    } else {
        ProgressBarState {
            status: Some(ProgressBarStatus::Normal),
            progress: Some(event.overall_percent.clamp(0.0, 100.0).round() as u64),
        }
    };
    let _ = window.set_progress_bar(state);
}

/// Emit one job-progress event for the session. Runs on the owner.
fn emit_job_progress_locked(session: &mut Session, mut event: JobProgressEvent) {
    session.reporter.hold_indeterminate(&mut event);
    if session.reporter.should_emit(&event) {
        super::session_owner::manual_progress(&event);
        crate::app_state::emit("job-progress", event.clone());
        if session.reporter.show_taskbar {
            apply_taskbar(&event);
        }
    }
}

fn emit_job_progress(id: u64, event: JobProgressEvent) {
    with_session(id, move |session| emit_job_progress_locked(session, event));
}

/// A split download has already used the merge span when publication ends.
/// Complete the item without reporting another first-stream tick.
pub(super) fn emit_published(id: u64) {
    with_session(id, |session| {
        let phase = if session.reporter.plan.expect_merge {
            Phase::Merge
        } else {
            Phase::Download
        };
        let mut event = build_for(
            session,
            phase,
            100.0,
            "Download complete",
            None,
            Some(false),
            Metrics::default(),
        );
        event.item_overall_percent = 100.0;
        event.overall_percent =
            progress::apply_queue_weighting(100.0, session.reporter.queue.as_ref());
        emit_job_progress_locked(session, event);
    });
}

fn build_for(
    session: &Session,
    phase: Phase,
    percent: f64,
    status: &str,
    details: Option<String>,
    indeterminate: Option<bool>,
    metrics: Metrics,
) -> JobProgressEvent {
    let mut event = progress::build_event(
        phase,
        percent,
        session.reporter.plan,
        session.reporter.queue.as_ref(),
        status,
        details,
        indeterminate,
        metrics,
    );
    event.session_id = Some(session.id);
    event.request_id = session.request_id.clone();
    event
}

pub(super) fn emit_phase(
    id: u64,
    phase: Phase,
    percent: f64,
    status: &str,
    indeterminate: Option<bool>,
) {
    let status = status.to_string();
    let event = with_session(id, move |session| {
        build_for(
            session,
            phase,
            percent,
            &status,
            None,
            indeterminate,
            Metrics::default(),
        )
    });
    if let Some(event) = event {
        emit_job_progress(id, event);
    }
}

/// Update phase state from one yt-dlp line. Returns whether the line was
/// progress output that should not also be echoed to the console.
fn handle_progress_line(id: u64, line: &str) -> bool {
    let owned = line.to_string();
    // One owner task updates the phase state and emits the event, so a
    // progress line costs a single round trip.
    let result = with_session(id, move |session| {
        let (event, handled) = progress_event_locked(session, &owned);
        if let Some(event) = event {
            emit_job_progress_locked(session, event);
        }
        handled
    });
    result.unwrap_or(true)
}

/// Update the session's phase flags from one yt-dlp line and build the event
/// it should emit. Returns whether the line was progress output. Runs on the
/// owner.
fn progress_event_locked(session: &mut Session, line: &str) -> (Option<JobProgressEvent>, bool) {
    if matches!(line, "rosi-split:1" | "rosi-split:0") {
        session.reporter.plan.expect_merge = line == "rosi-split:1";
        session.ytdlp_download_finished = false;
        session.ytdlp_postprocess = false;
        return (None, true);
    }
    if let Some(json) = progress::try_parse_json(line) {
        // A new playlist entry starts its own download; clear the flags the
        // previous entry left set, so it is not reported as merging.
        if let Some(index) = json.playlist_index {
            if session
                .ytdlp_playlist_index
                .is_some_and(|previous| previous != index)
            {
                session.ytdlp_download_finished = false;
                session.ytdlp_postprocess = false;
            }
            session.ytdlp_playlist_index = Some(index);
        }
        if let Some(postprocessor) = json.postprocessor.as_deref() {
            // Post-processing reports no byte counts; it occupies the
            // merge span of the progress plan.
            session.ytdlp_download_finished = true;
            session.ytdlp_postprocess = true;
            let label = progress::postprocess_label(postprocessor);
            return (
                Some(build_for(
                    session,
                    Phase::Merge,
                    f64::NAN,
                    label,
                    None,
                    Some(true),
                    Metrics::default(),
                )),
                true,
            );
        }
        // A short second stream may emit only its own finished event.
        let phase = if session.ytdlp_postprocess || session.ytdlp_download_finished {
            Phase::Merge
        } else {
            Phase::Download
        };
        if json.status.as_deref() == Some("finished") {
            session.ytdlp_download_finished = true;
        }
        let percent = progress::json_to_phase_percent(&json);
        let (status, details) = progress::format_summary(&json);
        // A second format (bestvideo+bestaudio) downloads inside the merge
        // span so overall progress keeps moving forward.
        let label = if phase == Phase::Merge {
            "Downloading...".to_string()
        } else {
            status
        };
        let metrics = Metrics {
            downloaded_bytes: json.downloaded_bytes,
            total_bytes: json.total_bytes.or(json.total_bytes_estimate),
            speed_bytes_per_second: json.speed,
            eta_seconds: json.eta,
        };
        return (
            Some(build_for(
                session,
                phase,
                percent,
                &label,
                Some(details),
                Some(!percent.is_finite()),
                metrics,
            )),
            true,
        );
    }
    if let Some(legacy) = progress::parse_legacy(line) {
        let details = match (&legacy.speed, &legacy.eta) {
            (Some(speed), Some(eta)) => format!("{} • {speed} • ETA: {eta}", legacy.total_size),
            _ if !legacy.total_size.is_empty() => format!("Size: {}", legacy.total_size),
            _ => String::new(),
        };
        return (
            Some(build_for(
                session,
                Phase::Download,
                legacy.percent,
                "Downloading...",
                Some(details),
                None,
                Metrics::default(),
            )),
            true,
        );
    }
    if line.contains("Merging formats") || line.contains("[Merger]") {
        session.ytdlp_postprocess = true;
        return (
            Some(build_for(
                session,
                Phase::Merge,
                f64::NAN,
                "Merging video and audio...",
                None,
                Some(true),
                Metrics::default(),
            )),
            false,
        );
    }
    (None, false)
}

/// The caller (`watch_ytdlp`'s reader) has already checked that the session is
/// still current, so this only trims and routes the line.
pub(super) fn handle_ytdlp_line(id: u64, line: &str, is_stderr: bool) {
    let trimmed = line.trim();
    if trimmed.is_empty() {
        return;
    }
    if trimmed.starts_with('{') {
        handle_progress_line(id, trimmed);
        if let Some(summary) = progress::try_parse_json(trimmed)
            .and_then(|json| progress::summarize_for_console(&json))
        {
            send_progress(id, summary);
        }
        return;
    }
    if handle_progress_line(id, trimmed) {
        return;
    }
    if is_stderr {
        send_progress(id, format!("[yt-dlp stderr] {trimmed}"));
    } else {
        send_progress(id, trimmed.to_string());
    }
}
