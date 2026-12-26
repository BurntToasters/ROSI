//! yt-dlp exit handling: the exit watcher, output discovery and recovery,
//! exit classification, and the hand-off to publication or conversion.

use super::conversion::run_conversion;
use super::events::{emit_published, handle_ytdlp_line, send_progress};
use super::publication::{install_download_output, publish_caption_sidecars};
use super::{
    append_bounded, cancel_state, complete_cancelled, complete_session, error_meta, fail_session,
    read_lines, retain_recoverable_leftovers, wait_for_readers, with_session, CompletionMeta,
};
use crate::constants::*;
use crate::staging::{format_stream_stem, is_ytdlp_intermediate, DownloadStage};
use crate::types::{Outcome, Settings};
use crate::validation::{is_path_within, redact_urls_in_text, resolve_path};
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime};

fn is_active(id: u64) -> bool {
    with_session(id, |_| ()).is_some()
}

/// What the exit watcher thread owns until yt-dlp ends.
pub(super) struct ExitWatch {
    pub(super) id: u64,
    pub(super) compatible_default: bool,
    pub(super) proxy_url: String,
    pub(super) path_output_file: PathBuf,
    pub(super) stage: DownloadStage,
    pub(super) download_dir: PathBuf,
    pub(super) effective: Settings,
    pub(super) ffmpeg_command: PathBuf,
    pub(super) network_guard: crate::network_security::NetworkSecurityGuard,
    pub(super) ffmpeg_guard: crate::ffmpeg_guard::FfmpegToolGuard,
}

/// yt-dlp waits for its own postprocessors and may hide all of their output.
/// Check for growing media as well as console activity, without following
/// links or reading any file contents. Poll storage only during long silences.
fn stage_progress(directory: &Path) -> Option<(u64, SystemTime)> {
    let entries = std::fs::read_dir(directory).ok()?;
    let mut size = 0u64;
    let mut newest = SystemTime::UNIX_EPOCH;
    for entry in entries.flatten() {
        let Ok(info) = entry.metadata() else { continue };
        if info.is_file() {
            size = size.saturating_add(info.len());
            if let Ok(modified) = info.modified() {
                newest = newest.max(modified);
            }
        }
    }
    Some((size, newest))
}

fn inactivity_timeout() -> Duration {
    #[cfg(feature = "e2e")]
    if let Ok(value) =
        std::fs::read_to_string(crate::app_state::data_dir().join("e2e-ytdlp-stall-ms"))
    {
        if let Ok(ms) = value.parse::<u64>() {
            return Duration::from_millis(ms.clamp(1000, 60_000));
        }
    }
    Duration::from_secs(15 * 60)
}

/// A single deadline covers yt-dlp and its private media launcher. Both
/// belong to the managed process tree, including any forwarded media tool.
fn wait_for_ytdlp(
    child: &Arc<crate::process_util::ManagedChild>,
    directory: &Path,
    last_output: &Mutex<Instant>,
) -> std::io::Result<Option<std::process::ExitStatus>> {
    let timeout = inactivity_timeout();
    let mut previous = None;
    loop {
        if let Some(status) = child.wait_timeout(timeout / 3)? {
            return Ok(Some(status));
        }
        if last_output
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .elapsed()
            < timeout / 3
        {
            previous = None;
            continue;
        }
        let progress = stage_progress(directory);
        let mut last = last_output.lock().unwrap_or_else(|p| p.into_inner());
        if previous.is_some() && progress.is_some() && progress != previous {
            *last = Instant::now();
        }
        previous = progress;
        if last.elapsed() >= timeout {
            return Ok(None);
        }
    }
}

/// Start the output readers and the thread that waits for yt-dlp to exit.
pub(super) fn watch_ytdlp(child: Arc<crate::process_util::ManagedChild>, watch: ExitWatch) {
    let ExitWatch {
        id,
        compatible_default,
        proxy_url,
        path_output_file,
        stage,
        download_dir,
        effective,
        ffmpeg_command,
        network_guard,
        ffmpeg_guard,
    } = watch;
    let stdout_buffer = Arc::new(Mutex::new(String::new()));
    let stderr_buffer = Arc::new(Mutex::new(String::new()));
    let last_output = Arc::new(Mutex::new(Instant::now()));
    let stdout_reader = {
        let last_output = Arc::clone(&last_output);
        let buffer = Arc::clone(&stdout_buffer);
        let proxy_url = proxy_url.clone();
        read_lines(child.take_stdout(), move |line| {
            if line.is_empty() || !is_active(id) {
                return;
            }
            *last_output.lock().unwrap_or_else(|p| p.into_inner()) = Instant::now();
            let sanitized = line.replace(&proxy_url, "<ephemeral proxy credentials>");
            append_bounded(&buffer, &sanitized, MAX_OUTPUT_BUFFER);
            handle_ytdlp_line(id, &sanitized, false);
        })
    };
    let stderr_reader = {
        let last_output = Arc::clone(&last_output);
        let buffer = Arc::clone(&stderr_buffer);
        let proxy_url = proxy_url.clone();
        let stderr = child.take_stderr();
        // Exercise both native diagnostic buffers using the real reader.
        #[cfg(feature = "e2e")]
        let stderr = stderr.map(|pipe| {
            let path = crate::app_state::data_dir().join("e2e-stderr-suffix");
            let extra = crate::fs_util::read_bounded_bytes(&path, 512 * 1024)
                .ok()
                .flatten()
                .unwrap_or_default();
            std::io::Read::chain(pipe, std::io::Cursor::new(extra))
        });
        read_lines(stderr, move |line| {
            if line.is_empty() || !is_active(id) {
                return;
            }
            *last_output.lock().unwrap_or_else(|p| p.into_inner()) = Instant::now();
            let sanitized = line.replace(&proxy_url, "<ephemeral proxy credentials>");
            append_bounded(&buffer, &sanitized, MAX_ERROR_BUFFER);
            handle_ytdlp_line(id, &sanitized, true);
        })
    };
    std::thread::spawn(move || {
        let waited = wait_for_ytdlp(&child, &stage.directory, &last_output);
        let stalled = matches!(waited, Ok(None));
        let code = match waited {
            Ok(Some(status)) => status.code(),
            Ok(None) => {
                crate::process_util::terminate_tree(&child);
                None
            }
            Err(_) => {
                crate::process_util::terminate_tree(&child);
                child.wait().ok().and_then(|status| status.code())
            }
        };
        let diagnostics_complete = wait_for_readers([stdout_reader, stderr_reader]);
        let stdout = stdout_buffer
            .lock()
            .map(|text| text.clone())
            .unwrap_or_default();
        let mut stderr = stderr_buffer
            .lock()
            .map(|text| text.clone())
            .unwrap_or_default();
        if stalled {
            stderr.push_str("\nERROR: Download or postprocessing stalled. Check the source and retry the download.");
        }
        // Read the path list once, including for a partially successful playlist.
        // Retire it before the ownership snapshot so macOS can remove its
        // AppleDouble metadata on exFAT. Keep every remaining media file in
        // the snapshot, including files whose names happen to start with "._".
        let recorded_paths = std::fs::read_to_string(&path_output_file).ok();
        let _ = std::fs::remove_file(&path_output_file);
        on_ytdlp_exit(YtdlpExit {
            id,
            compatible_default,
            code,
            stdout,
            stderr,
            diagnostics_complete,
            path_output_file,
            recorded_paths,
            stage,
            download_dir,
            effective,
            ffmpeg_command,
        });
        drop(network_guard);
        drop(ffmpeg_guard);
    });
}

struct YtdlpExit {
    id: u64,
    compatible_default: bool,
    code: Option<i32>,
    stdout: String,
    stderr: String,
    diagnostics_complete: bool,
    path_output_file: PathBuf,
    recorded_paths: Option<String>,
    stage: DownloadStage,
    download_dir: PathBuf,
    effective: Settings,
    ffmpeg_command: PathBuf,
}

/// Lines of yt-dlp stdout that never name a downloaded file: log tags such as
/// `WARNING:`, progress JSON, and bracketed extractor messages.
fn is_unrelated_stdout_line(line: &str) -> bool {
    const TAGS: &[&str] = &[
        "WARNING:",
        "ERROR:",
        "DEBUG:",
        "INFO:",
        "rosi-split:",
        "[",
        "{",
    ];
    line.is_empty() || TAGS.iter().any(|tag| line.starts_with(tag))
}

fn downloaded_file_paths(exit: &YtdlpExit) -> Result<Vec<PathBuf>, String> {
    let recorded = exit
        .recorded_paths
        .as_deref()
        .map(|text| {
            text.lines()
                .map(str::trim)
                .filter(|line| !line.is_empty())
                .map(str::to_string)
                .collect::<Vec<_>>()
        })
        .filter(|paths| !paths.is_empty());
    // The path-output file is authoritative: a path outside the stage aborts.
    // The stdout fallback is best effort. Its unrelated lines (warnings, JSON,
    // bracketed tags) are skipped, and so is any line that does not name a file
    // inside the stage, so one stray line cannot fail the whole scan.
    let from_stdout = recorded.is_none();
    let raw_paths = recorded.unwrap_or_else(|| {
        exit.stdout
            .lines()
            .map(str::trim)
            .filter(|line| !is_unrelated_stdout_line(line))
            .map(str::to_string)
            .collect()
    });
    #[cfg(feature = "e2e")]
    let fault = {
        let file = crate::app_state::data_dir().join("e2e-path-list-fault");
        std::fs::read_to_string(&file).ok().inspect(|_| {
            let _ = std::fs::remove_file(file);
        })
    };
    let mut paths = Vec::new();
    let mut unique = HashSet::new();
    for raw in raw_paths {
        let resolved = resolve_path(&raw);
        if !is_path_within(&resolved, &exit.stage.directory) {
            if from_stdout {
                continue;
            }
            return Err(format!(
                "Downloaded file path \"{}\" is outside the expected directory \"{}\".",
                resolved.display(),
                exit.stage.directory.display()
            ));
        }
        #[cfg(feature = "e2e")]
        if paths.len() == 1 && fault.as_deref() == Some("omit") {
            break;
        }
        let inspected = std::fs::symlink_metadata(&resolved);
        #[cfg(feature = "e2e")]
        let inspected = if paths.len() == 1 && fault.as_deref() == Some("stat") {
            Err(std::io::Error::other("Injected output inspection failure"))
        } else {
            inspected
        };
        match inspected {
            Ok(metadata) if metadata.file_type().is_file() => {}
            _ if from_stdout => continue,
            Ok(_) => {
                return Err(format!(
                    "Reported output is not a regular file: {}",
                    resolved.display()
                ))
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                return Err(format!(
                    "Reported output is missing: {}",
                    resolved.display()
                ));
            }
            Err(error) => {
                return Err(format!(
                    "Could not inspect reported output {}: {error}",
                    resolved.display()
                ));
            }
        }
        if resolved.file_name().is_some_and(|name| {
            name.to_string_lossy()
                .to_ascii_lowercase()
                .ends_with(".part")
        }) {
            continue;
        }
        if unique.insert(resolved.clone()) {
            paths.push(resolved);
        }
    }
    if paths.is_empty() {
        return Err("Could not find a valid filepath in yt-dlp's output.".to_string());
    }
    Ok(paths)
}

fn install_downloaded_file_paths(
    stage_paths: Vec<PathBuf>,
    exit: &mut YtdlpExit,
) -> (Vec<PathBuf>, Vec<PathBuf>, Vec<String>) {
    let stage = &mut exit.stage;
    let download_dir = &exit.download_dir;
    let mut paths = Vec::with_capacity(stage_paths.len());
    let mut failed_paths = Vec::new();
    let mut errors = Vec::new();
    for staged in stage_paths {
        let installed = match install_download_output(&staged, download_dir) {
            Ok(path) => path,
            Err(error) => {
                if staged.exists() {
                    stage.preserve_on_drop = true;
                }
                failed_paths.push(staged.clone());
                errors.push(format!("{}: {error}", staged.display()));
                continue;
            }
        };
        paths.push(installed.clone());
        if exit.effective.write_subtitles {
            if let Err(error) = publish_caption_sidecars(&staged, &installed, download_dir, stage) {
                errors.push(error);
            }
        }
    }
    let discard_parts = exit.diagnostics_complete && cancel_state(exit.id).0;
    if let Some(note) = retain_recoverable_leftovers(exit.id, stage, discard_parts) {
        errors.insert(0, note);
    }
    (paths, failed_paths, errors)
}

fn completion_meta_for_paths(
    paths: Vec<PathBuf>,
    failed_paths: Vec<PathBuf>,
    error: Option<String>,
) -> CompletionMeta {
    let final_path = paths.last().cloned();
    let bytes = paths
        .iter()
        .filter_map(|path| crate::fs_util::file_size(path))
        .fold(0u64, u64::saturating_add);
    let format = final_path
        .as_ref()
        .and_then(|path| path.extension())
        .map(|extension| extension.to_string_lossy().to_ascii_lowercase());
    CompletionMeta {
        format,
        bytes: (!paths.is_empty()).then_some(bytes),
        file_path: final_path,
        output_paths: (!paths.is_empty()).then_some(paths),
        failed_paths: (!failed_paths.is_empty()).then_some(failed_paths),
        error,
        ..CompletionMeta::default()
    }
}

/// Thumbnail and subtitle files yt-dlp writes beside the media so it can embed
/// them (`--embed-thumbnail`, `--embed-subs`). A cancelled session that left no
/// media leaves these with nothing to embed into.
pub(super) fn is_embed_sidecar(name: &str) -> bool {
    const EXTENSIONS: &[&str] = &[
        "jpg", "jpeg", "png", "webp", "vtt", "srt", "ass", "ssa", "ttml", "srv1", "srv2", "srv3",
        "json3", "lrc",
    ];
    name.rsplit_once('.').is_some_and(|(stem, extension)| {
        !stem.is_empty()
            && EXTENSIONS
                .iter()
                .any(|known| extension.eq_ignore_ascii_case(known))
    })
}

fn recover_staged_downloads(exit: &mut YtdlpExit) -> (Vec<PathBuf>, Vec<PathBuf>, Vec<String>) {
    let staged = match downloaded_file_paths(exit) {
        Ok(paths) => paths,
        Err(error) => {
            // Early failures have no media. Explicit cancellation may discard
            // unfinished owned parts after helper diagnostics drain. A failed
            // exit discards only yt-dlp intermediates: completed format streams
            // and embed sidecars are user data (audit M1), and any other
            // non-intermediate file also keeps the whole stage for recovery.
            // The destructor still verifies identity and contents on removal.
            let cancelled = with_session(exit.id, |session| session.cancelled).unwrap_or(false);
            let discard_cancelled_parts = exit.diagnostics_complete && cancelled;
            let discard_failed_intermediates =
                exit.diagnostics_complete && !cancelled && exit.code != Some(0);
            if exit.stage.owned_entries.as_ref().is_some_and(|entries| {
                entries.keys().all(|relative| {
                    let path = exit.stage.directory.join(relative);
                    if path == exit.path_output_file {
                        return true;
                    }
                    let Some(name) = path.file_name().map(|name| name.to_string_lossy()) else {
                        return false;
                    };
                    let is_file = std::fs::symlink_metadata(&path)
                        .is_ok_and(|metadata| metadata.file_type().is_file());
                    is_file
                        && ((discard_cancelled_parts
                            && (is_ytdlp_intermediate(&name)
                                || format_stream_stem(&name).is_some()
                                || is_embed_sidecar(&name)))
                            || (discard_failed_intermediates && is_ytdlp_intermediate(&name)))
                })
            }) {
                return (Vec::new(), Vec::new(), Vec::new());
            }
            exit.stage.preserve_on_drop = true;
            return (
                Vec::new(),
                Vec::new(),
                vec![format!(
                    "{error} Staging retained for recovery at {}.",
                    exit.stage.directory.display()
                )],
            );
        }
    };
    install_downloaded_file_paths(staged, exit)
}

const YTDLP_FAILURE_REASON_MAX_CHARS: usize = 300;

/// The last yt-dlp `ERROR:` line in stderr, without the prefix, capped for
/// display. Returns `None` when no such line has text after the prefix.
fn ytdlp_failure_reason(stderr: &str) -> Option<String> {
    let line = stderr
        .lines()
        .rev()
        .map(str::trim_start)
        .find(|line| line.starts_with("ERROR:"))?;
    let reason = line.strip_prefix("ERROR:")?.trim();
    if reason.is_empty() {
        return None;
    }
    if reason.chars().count() <= YTDLP_FAILURE_REASON_MAX_CHARS {
        return Some(reason.to_string());
    }
    let mut capped: String = reason
        .chars()
        .take(YTDLP_FAILURE_REASON_MAX_CHARS - 1)
        .collect();
    capped.push('…');
    Some(capped)
}

/// How a yt-dlp run ended, decided before any outcome handler runs.
enum ExitOutcome {
    /// The session was cancelled while yt-dlp ran.
    Cancelled,
    /// The helper output pipes stayed open after the process ended.
    PipesOpen,
    /// A non-zero or missing exit code.
    Failed,
    /// Exit code zero, or a playlist run that still produced files.
    Downloaded,
}

fn joined_errors(errors: &[String]) -> Option<String> {
    (!errors.is_empty()).then(|| errors.join("; "))
}

fn on_ytdlp_exit(mut exit: YtdlpExit) {
    if let Err(error) = exit.stage.snapshot_owned_contents() {
        crate::logging::error(&format!(
            "Could not snapshot download staging ownership for {}: {error}",
            exit.stage.directory.display()
        ));
    }
    let id = exit.id;
    let Some((cancelled, cancel_notify)) = with_session(id, |session| {
        session.ytdlp = None;
        (session.cancelled, session.cancel_notify)
    }) else {
        // The session was replaced or finished. Keep the staged downloads for
        // recovery rather than deleting them with the stage.
        exit.stage.preserve_on_drop = true;
        return;
    };
    match classify_exit(&mut exit, cancelled) {
        ExitOutcome::Cancelled => finish_cancelled_exit(exit, cancel_notify),
        ExitOutcome::PipesOpen => finish_pipes_open_exit(exit),
        ExitOutcome::Failed => finish_failed_exit(exit),
        ExitOutcome::Downloaded => finish_downloaded_exit(exit),
    }
}

fn classify_exit(exit: &mut YtdlpExit, cancelled: bool) -> ExitOutcome {
    if cancelled {
        return ExitOutcome::Cancelled;
    }
    if !exit.diagnostics_complete {
        return ExitOutcome::PipesOpen;
    }
    accept_partial_playlist(exit);
    if exit.code != Some(0) {
        ExitOutcome::Failed
    } else {
        ExitOutcome::Downloaded
    }
}

/// A playlist run exits non-zero when any entry fails, even after the other
/// entries downloaded. Keep going for the files it produced (including
/// conversion) and report the run as partially failed at the end.
fn accept_partial_playlist(exit: &mut YtdlpExit) {
    let id = exit.id;
    if exit.code != Some(0) && exit.code.is_some() {
        let playlist_run = with_session(id, |session| {
            session
                .request
                .playlist
                .as_ref()
                .is_some_and(|playlist| playlist.mode != "current")
        })
        .unwrap_or(false);
        if playlist_run && downloaded_file_paths(exit).is_ok() {
            let code = exit.code.unwrap_or_default();
            // A single failed entry may emit many errors and the bounded
            // stderr tail may not include every entry.
            let message = format!("Some playlist entries failed (yt-dlp exited with code {code}).");
            send_progress(
                id,
                format!("⚠️ {message} Continuing with the downloaded entries."),
            );
            with_session(id, move |session| session.partial_error = Some(message));
            exit.code = Some(0);
        }
    }
}

fn finish_cancelled_exit(mut exit: YtdlpExit, cancel_notify: bool) {
    let (paths, failed, errors) = recover_staged_downloads(&mut exit);
    complete_cancelled(
        exit.id,
        completion_meta_for_paths(paths, failed, joined_errors(&errors)),
        cancel_notify,
    );
}

fn finish_pipes_open_exit(mut exit: YtdlpExit) {
    let id = exit.id;
    let (paths, mut failed, mut errors) = recover_staged_downloads(&mut exit);
    let (cancelled, cancel_notify) = cancel_state(id);
    if cancelled {
        complete_cancelled(
            id,
            completion_meta_for_paths(paths, failed, joined_errors(&errors)),
            cancel_notify,
        );
        return;
    }
    let message = "yt-dlp output pipes remained open after the process ended.";
    errors.push(message.to_string());
    failed.extend(paths.iter().filter(|path| !path.exists()).cloned());
    fail_session(
        id,
        format!("❌ Download failed: {message}"),
        "❌ Download failed (helper output did not close).",
        completion_meta_for_paths(paths, failed, Some(errors.join("; "))),
    );
}

fn finish_failed_exit(mut exit: YtdlpExit) {
    let id = exit.id;
    let code = exit
        .code
        .map_or("null".to_string(), |code| code.to_string());
    let tail: Vec<&str> = exit
        .stderr
        .lines()
        .filter(|line| !line.trim().is_empty())
        .collect();
    let tail = tail[tail.len().saturating_sub(12)..].join(" | ");
    crate::logging::warn(&format!(
        "yt-dlp exited with code {code}: {}",
        redact_urls_in_text(&tail)
    ));
    // The current-video filter is the only yt-dlp break condition we set.
    let scope_rejected = exit.code == Some(101)
        && with_session(id, |session| {
            session
                .request
                .playlist
                .as_ref()
                .is_none_or(|p| p.mode == "current")
        })
        .unwrap_or(false);
    let mut failure = match ytdlp_failure_reason(&exit.stderr) {
        _ if scope_rejected => "This link opens a playlist. Choose Entire playlist or Selected range, or paste a single video link.".to_string(),
        Some(reason) => format!("{reason} (yt-dlp exited with code {code})"),
        None => format!("yt-dlp process exited with code {code}"),
    };
    let lower_stderr = exit.stderr.to_ascii_lowercase();
    if exit.compatible_default
        && lower_stderr.contains("requested format")
        && lower_stderr.contains("not available")
    {
        failure.push_str(
            ". Compatible could not find a combined or split format ROSI can download. Best Video uses the same transport restrictions, so it cannot bypass an unsupported source transport such as RTMP. Use a source that offers HTTP(S) media.",
        );
    }
    let (paths, failed, mut errors) = recover_staged_downloads(&mut exit);
    let (cancelled, cancel_notify) = cancel_state(id);
    if cancelled {
        complete_cancelled(
            id,
            completion_meta_for_paths(paths, failed, joined_errors(&errors)),
            cancel_notify,
        );
        return;
    }
    errors.insert(0, failure.clone());
    send_progress(id, format!("❌ Download failed: {failure}"));
    if exit.stderr.contains("different Team IDs")
        || exit.stderr.contains("[PYI-")
        || exit.stderr.contains("Failed to load Python shared library")
    {
        send_progress(
            id,
            "   macOS blocked the bundled yt-dlp runtime (code signing). Install yt-dlp via Homebrew as a workaround, or use a rebuilt ROSI release with signed helpers.",
        );
    }
    fail_session(
        id,
        "   Check console and stderr output above for details.",
        if scope_rejected {
            "Choose Entire playlist or Selected range."
        } else {
            "❌ Download failed."
        },
        completion_meta_for_paths(paths, failed, Some(errors.join("; "))),
    );
}

fn finish_downloaded_exit(mut exit: YtdlpExit) {
    let id = exit.id;
    let staged_downloads = match downloaded_file_paths(&exit) {
        Ok(paths) => paths,
        Err(error) => {
            exit.stage.preserve_on_drop = true;
            let error = format!(
                "{error} Staging retained for recovery at {}.",
                exit.stage.directory.display()
            );
            let (cancelled, cancel_notify) = cancel_state(id);
            if cancelled {
                complete_cancelled(id, error_meta(error), cancel_notify);
                return;
            }
            send_progress(
                id,
                "❌ Error determining downloaded file path after download.",
            );
            send_progress(id, format!("   Error: {error}"));
            complete_session(
                id,
                "❌ Failed (File Path Error).",
                Outcome::Failed,
                error_meta(error),
            );
            return;
        }
    };
    if exit.effective.convert_enabled {
        hand_off_to_conversion(exit, staged_downloads);
    } else {
        publish_without_conversion(exit, staged_downloads);
    }
}

fn hand_off_to_conversion(mut exit: YtdlpExit, staged_downloads: Vec<PathBuf>) {
    let id = exit.id;
    send_progress(
        id,
        format!(
            "✅ Download finished. Identified {} file{}.",
            staged_downloads.len(),
            if staged_downloads.len() == 1 { "" } else { "s" }
        ),
    );
    // Read the cancel notice in the same owner task as the hand-off decision,
    // so a cancel that landed after the exit was seen is honored.
    let (handed_off, cancel_notify) = with_session(id, |session| {
        let cancel_notify = session.cancel_notify;
        if session.cancelled {
            (false, cancel_notify)
        } else {
            session.ytdlp_exit_pending = false;
            session.conversion_pending = true;
            (true, cancel_notify)
        }
    })
    .unwrap_or((false, false));
    if !handed_off {
        // The path file was deleted above, so install the paths already read.
        let (paths, failed, errors) = install_downloaded_file_paths(staged_downloads, &mut exit);
        complete_cancelled(
            id,
            completion_meta_for_paths(paths, failed, joined_errors(&errors)),
            cancel_notify,
        );
        return;
    }
    run_conversion(
        id,
        staged_downloads,
        exit.stage,
        exit.download_dir,
        exit.effective,
        exit.ffmpeg_command,
    );
}

fn publish_without_conversion(mut exit: YtdlpExit, staged_downloads: Vec<PathBuf>) {
    let id = exit.id;
    let (downloaded, failed_paths, errors) =
        install_downloaded_file_paths(staged_downloads, &mut exit);
    if !errors.is_empty() || downloaded.is_empty() {
        let errors = if errors.is_empty() {
            vec!["No completed downloaded files could be published.".to_string()]
        } else {
            errors
        };
        let error = errors.join("; ");
        let meta = completion_meta_for_paths(downloaded, failed_paths, Some(error.clone()));
        // Read the cancel state after any retention work, so a cancel that
        // lands while leftover files are inspected still wins.
        let (cancelled, cancel_notify) = cancel_state(id);
        if cancelled {
            complete_cancelled(id, meta, cancel_notify);
            return;
        }
        fail_session(
            id,
            format!("❌ Could not safely install downloaded files: {error}"),
            "❌ Failed (File Installation Error).",
            meta,
        );
        return;
    }
    send_progress(
        id,
        format!(
            "✅ Download finished. Identified {} file{}.",
            downloaded.len(),
            if downloaded.len() == 1 { "" } else { "s" }
        ),
    );
    send_progress(id, "ℹ️ Conversion not enabled for this download.");
    emit_published(id);
    let (cancelled, cancel_notify) = cancel_state(id);
    let meta = completion_meta_for_paths(downloaded, Vec::new(), None);
    if cancelled {
        complete_cancelled(id, meta, cancel_notify);
    } else {
        complete_session(
            id,
            "✅ Download complete (no conversion).",
            Outcome::Success,
            meta,
        );
    }
}

#[cfg(test)]
mod audit4_tests {
    use super::*;

    #[test]
    fn ytdlp_failure_reason_is_none_without_error_line() {
        assert_eq!(ytdlp_failure_reason(""), None);
        assert_eq!(
            ytdlp_failure_reason("WARNING: slow network\n[download] 10.0%\n"),
            None
        );
        // Only the exact "ERROR:" prefix counts.
        assert_eq!(ytdlp_failure_reason("ERRORS: not yt-dlp\n"), None);
    }

    #[test]
    fn ytdlp_failure_reason_uses_last_error_line() {
        let stderr = "ERROR: first failure\n[info] retrying\nERROR: HTTP Error 404: Not Found\n";
        assert_eq!(
            ytdlp_failure_reason(stderr).as_deref(),
            Some("HTTP Error 404: Not Found")
        );
    }

    #[test]
    fn ytdlp_failure_reason_accepts_leading_whitespace() {
        assert_eq!(
            ytdlp_failure_reason("   \tERROR: Unsupported URL: x\n").as_deref(),
            Some("Unsupported URL: x")
        );
    }

    #[test]
    fn ytdlp_failure_reason_strips_prefix_and_surrounding_whitespace() {
        assert_eq!(
            ytdlp_failure_reason("ERROR:    [youtube] abc: Video unavailable   \n").as_deref(),
            Some("[youtube] abc: Video unavailable")
        );
    }

    #[test]
    fn ytdlp_failure_reason_is_none_when_error_prefix_has_no_text() {
        assert_eq!(ytdlp_failure_reason("ERROR:"), None);
        assert_eq!(ytdlp_failure_reason("ERROR:    \n"), None);
        // The last ERROR line decides, even when an earlier one has text.
        assert_eq!(ytdlp_failure_reason("ERROR: earlier\nERROR:\n"), None);
    }

    #[test]
    fn ytdlp_failure_reason_caps_long_multibyte_text_on_char_boundary() {
        let long = format!("ERROR: {}", "é".repeat(400));
        let reason = ytdlp_failure_reason(&long).expect("reason");
        assert_eq!(reason.chars().count(), 300);
        assert!(reason.ends_with('…'));
        assert!(reason.starts_with("ééé"));

        // Exactly at the cap is kept whole, without an ellipsis.
        let exact = format!("ERROR: {}", "é".repeat(300));
        let reason = ytdlp_failure_reason(&exact).expect("reason");
        assert_eq!(reason.chars().count(), 300);
        assert!(!reason.ends_with('…'));
    }
}
