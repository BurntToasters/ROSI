//! Everything between accepting a download request and a running yt-dlp child:
//! checks, staging, media-tool and network guards, arguments, and the spawn.

use super::events::{emit_phase, send_progress};
use super::{
    active_not_cancelled, cancel_state, complete_cancelled, complete_session, error_meta,
    fail_session, with_session, CompletionMeta,
};
use crate::command_builders::{build_ytdlp_args, YtdlpArgsInput};
use crate::staging::{reserve_download_stage, reserve_path_output_file, DownloadStage};
use crate::types::{DownloadRequestOptions, Outcome, Phase, Settings};
use crate::validation::{is_safe_http_url, redact_url_for_diagnostics, resolve_path};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use tokio::sync::watch;

/// URL, folder and yt-dlp checks. `false` once the session has been failed.
pub(super) fn validate_request(id: u64, request: &DownloadRequestOptions, ytdlp: &Path) -> bool {
    if !is_safe_http_url(&request.url) {
        fail_session(
            id,
            "⚠️ Invalid or missing URL.",
            "❌ Failed (Invalid URL).",
            CompletionMeta::default(),
        );
        return false;
    }
    if request.output_path.trim().is_empty() {
        fail_session(
            id,
            "⚠️ Invalid or missing download folder.",
            "❌ Failed (Invalid Folder).",
            CompletionMeta::default(),
        );
        return false;
    }
    if !ytdlp.exists() {
        fail_session(
            id,
            format!("❌ Error: yt-dlp binary not found at {}", ytdlp.display()),
            "❌ Failed (Missing Dependency).",
            CompletionMeta::default(),
        );
        return false;
    }
    true
}

/// Resolve and create the download folder. `None` once the session has been
/// failed.
pub(super) fn prepare_download_dir(id: u64, request: &DownloadRequestOptions) -> Option<PathBuf> {
    if crate::validation::requires_folder_grant()
        && crate::validation::validate_download_path(&request.output_path).is_err()
    {
        fail_session(
            id,
            "Access to the download folder changed. Choose the folder again.",
            "❌ Failed (Invalid Folder).",
            CompletionMeta::default(),
        );
        return None;
    }
    let download_dir = resolve_path(&request.output_path);
    let download_path = download_dir.to_string_lossy().into_owned();
    with_session(id, move |session| {
        session.request.output_path = download_path;
    });
    if !download_dir.exists() {
        send_progress(
            id,
            format!("📂 Creating directory: {}", download_dir.display()),
        );
        if let Err(error) = std::fs::create_dir_all(&download_dir) {
            fail_session(
                id,
                format!("❌ Error before starting download: {error}"),
                "❌ Failed (Initial Setup Error).",
                CompletionMeta::default(),
            );
            return None;
        }
    } else if !download_dir.is_dir() {
        fail_session(
            id,
            format!(
                "❌ Download path is not a directory: {}",
                download_dir.display()
            ),
            "❌ Failed (Invalid Folder).",
            CompletionMeta::default(),
        );
        return None;
    }
    Some(download_dir)
}

/// Reserve the private staging directory and the path-output file. `None`
/// once the session has been failed.
pub(super) fn reserve_staging(id: u64, download_dir: &Path) -> Option<(DownloadStage, PathBuf)> {
    let mut download_stage = match reserve_download_stage(download_dir) {
        Ok(stage) => stage,
        Err(error) => {
            fail_session(
                id,
                format!("❌ Could not reserve private download staging: {error}"),
                "❌ Failed (Initial Setup Error).",
                error_meta(error),
            );
            return None;
        }
    };
    let path_output_file = match reserve_path_output_file(&download_stage.directory, id) {
        Ok(path) => path,
        Err(error) => {
            fail_session(
                id,
                format!("❌ Could not reserve download metadata: {error}"),
                "❌ Failed (Initial Setup Error).",
                error_meta(error),
            );
            return None;
        }
    };
    if let Err(error) = download_stage.snapshot_owned_contents() {
        let _ = std::fs::remove_file(&path_output_file);
        let detail = format!("Could not snapshot initial download staging: {error}");
        fail_session(
            id,
            format!("❌ Could not prepare private download staging: {detail}"),
            "❌ Failed (Initial Setup Error).",
            error_meta(detail),
        );
        return None;
    }
    Some((download_stage, path_output_file))
}

/// Set up the protected media tools. `None` once the session has been failed.
pub(super) fn create_ffmpeg_guard(
    id: u64,
    request: &DownloadRequestOptions,
    requested_ffmpeg: &str,
    path_output_file: &Path,
) -> Option<crate::ffmpeg_guard::FfmpegToolGuard> {
    #[cfg(feature = "e2e")]
    let media_tool_setup = if request.url.contains("repair-ffprobe-only=1") {
        crate::ffmpeg_guard::FfmpegToolGuard::create_ffprobe_only(Some(requested_ffmpeg))
    } else {
        crate::ffmpeg_guard::FfmpegToolGuard::create(Some(requested_ffmpeg))
    };
    #[cfg(not(feature = "e2e"))]
    let media_tool_setup = {
        let _ = request;
        crate::ffmpeg_guard::FfmpegToolGuard::create(Some(requested_ffmpeg))
    };
    match media_tool_setup {
        Ok(guard) => Some(guard),
        Err(error) => {
            let _ = std::fs::remove_file(path_output_file);
            fail_session(
                id,
                format!("❌ Secure media-tool setup failed: {error}"),
                "❌ Download failed (secure media-tool setup error).",
                error_meta(error),
            );
            None
        }
    }
}

/// Start the vetted proxy. `None` when it failed to start, or the session was
/// cancelled meanwhile (which is already routed by its own finish).
pub(super) fn start_network_guard(
    id: u64,
    network_cancel_receiver: watch::Receiver<bool>,
    effective: &Settings,
    path_output_file: &Path,
) -> Option<crate::network_security::NetworkSecurityGuard> {
    match crate::network_security::NetworkSecurityGuard::start_with_cancel_signal(
        network_cancel_receiver,
        &effective.upstream_proxy,
    ) {
        Ok(guard) => Some(guard),
        Err(error) => {
            let _ = std::fs::remove_file(path_output_file);
            if !active_not_cancelled(id) {
                return None;
            }
            fail_session(
                id,
                format!("❌ Secure network setup failed: {error}"),
                "❌ Download failed (secure network setup error).",
                error_meta(error),
            );
            None
        }
    }
}

/// The yt-dlp arguments, with the proxy placed before any `--` separator.
pub(super) fn build_command_args(
    request: &DownloadRequestOptions,
    effective: &Settings,
    stage_dir: &Path,
    ffmpeg_location: &str,
    path_output_file: &Path,
    proxy_url: &str,
) -> (Vec<String>, Vec<String>) {
    let (args, status_messages) = build_ytdlp_args(YtdlpArgsInput {
        download_dir: stage_dir,
        url: &request.url,
        settings: effective,
        options: request,
        ffmpeg_location: Some(ffmpeg_location),
        path_output_file: Some(path_output_file),
    });
    let mut args = args;
    #[cfg(feature = "e2e")]
    {
        // Tests exercise the real selection without reading any browser data.
        let capture = crate::app_state::data_dir().join("e2e-capture-browser-flag");
        if capture.is_file() {
            let flag = args.iter().position(|arg| arg == "--cookies-from-browser");
            if let Some(index) = flag {
                args.drain(index..index + 2);
            }
            let _ = std::fs::write(capture, flag.is_some().to_string());
        }
    }
    let proxy_index = args
        .iter()
        .position(|argument| argument == "--")
        .unwrap_or(args.len());
    args.splice(
        proxy_index..proxy_index,
        ["--proxy".to_string(), proxy_url.to_string()],
    );
    (args, status_messages)
}

/// Report the start and the command line, hiding proxy and tool locations.
pub(super) fn announce_command(id: u64, url: &str, status_messages: Vec<String>, args: &[String]) {
    for message in status_messages {
        send_progress(id, message);
    }
    emit_phase(
        id,
        Phase::Download,
        f64::NAN,
        "Starting download...",
        Some(true),
    );
    send_progress(
        id,
        format!("🚀 Starting download: {}", redact_url_for_diagnostics(url)),
    );
    let display_args = args
        .iter()
        .enumerate()
        .map(|(index, argument)| {
            if index > 0 && args[index - 1] == "--proxy" {
                "<ephemeral proxy credentials>".to_string()
            } else if index > 0 && args[index - 1] == "--ffmpeg-location" {
                "<protected local media tools>".to_string()
            } else if argument.starts_with("http://") || argument.starts_with("https://") {
                redact_url_for_diagnostics(argument)
            } else {
                argument.clone()
            }
        })
        .collect::<Vec<_>>()
        .join(" ");
    send_progress(id, format!("   Command: yt-dlp {display_args}"));
}

/// Reserve the right to spawn yt-dlp for this session, in one owner task.
/// `false` when the session was already cancelled or is gone; the caller must
/// then start nothing. A reservation makes a later cancel wait for the spawn
/// (see `cancel_locked`), so `spawn_and_register` is the one that finalizes a
/// session cancelled during the spawn.
pub(super) fn reserve_spawn(id: u64) -> bool {
    with_session(id, |session| {
        if session.cancelled {
            false
        } else {
            session.ytdlp_exit_pending = true;
            true
        }
    })
    .unwrap_or(false)
}

/// Finalize a session whose spawn did not produce a registered child. A cancel
/// that landed during the spawn is reported as cancelled, and so is a session
/// that is already gone (the completion is then a no-op).
fn finish_unstarted_spawn(id: u64, progress: String, status: &str) {
    let (cancelled, notify) = cancel_state(id);
    if cancelled {
        complete_cancelled(id, CompletionMeta::default(), notify);
        return;
    }
    send_progress(id, progress);
    complete_session(id, status, Outcome::Failed, CompletionMeta::default());
}

/// Spawn yt-dlp and register the child with the session. `None` when the spawn
/// failed or the session was cancelled meanwhile. In both cases the session is
/// finalized here, so no cancel waits on a session that nobody completes.
pub(super) fn spawn_and_register(
    id: u64,
    ytdlp: &Path,
    args: &[String],
    path_output_file: &Path,
) -> Option<Arc<crate::process_util::ManagedChild>> {
    let certificate = crate::command_builders::ytdlp_e2e_ca_path();
    let mut extra_env = vec![("PYTHONUNBUFFERED", "1")];
    if let Some(certificate) = certificate.as_deref() {
        extra_env.push(("SSL_CERT_FILE", certificate));
    }
    let mut command = crate::process_util::command(ytdlp, args, &extra_env, true);
    let child = match crate::process_util::spawn(&mut command) {
        Ok(child) => child,
        Err(error) => {
            let _ = std::fs::remove_file(path_output_file);
            finish_unstarted_spawn(
                id,
                format!("❌ Failed to start download process: {error}"),
                "❌ Download failed (process spawn error).",
            );
            return None;
        }
    };
    let owned_child = Arc::clone(&child);
    let registered = with_session(id, move |session| {
        if session.cancelled {
            false
        } else {
            session.ytdlp = Some(owned_child);
            session.ytdlp_exit_pending = true;
            true
        }
    })
    .unwrap_or(false);
    if !registered {
        crate::process_util::terminate_tree(&child);
        let _ = std::fs::remove_file(path_output_file);
        finish_unstarted_spawn(
            id,
            "⏹️ Download cancelled before yt-dlp started.".to_string(),
            "❌ Download failed (not started).",
        );
        return None;
    }
    Some(child)
}
