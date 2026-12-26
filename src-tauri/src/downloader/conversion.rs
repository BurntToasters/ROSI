//! FFmpeg conversion for a download session: per-entry conversion, progress,
//! and the batch result reported at the end of a run.

use super::publication::{
    publish_caption_sidecars, publish_pending_sources, publish_same_extension_for_session,
    publish_staged_source, publish_staged_source_with_captions, retire_staged_source,
    PendingSourcePublication, PublicationFailure,
};
use super::{
    active_not_cancelled, append_bounded, complete_session, emit_phase, output_format_from_path,
    read_lines, sanitize_filename, send_progress, wait_for_readers, with_session, CompletionMeta,
    CANCELLED_PROGRESS, CANCELLED_STATUS,
};
use crate::command_builders::build_ffmpeg_args;
use crate::constants::*;
use crate::gpu;
use crate::progress;
use crate::staging::{
    bounded_file_name, create_private_dir, install_no_replace, remove_dir_retrying,
    remove_file_retrying, sync_staged_file, DownloadStage,
};
use crate::types::{Outcome, Phase, Settings};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

fn emit_convert_progress(id: u64, percent: Option<f64>, status: &str) {
    let value = percent.unwrap_or(f64::NAN);
    emit_phase(
        id,
        Phase::Convert,
        value,
        status,
        Some(percent.is_none() || !value.is_finite()),
    );
}

fn show_ffmpeg_missing_dialog(ffmpeg: &Path) {
    crate::notices::show(
        "FFmpeg Error",
        &format!(
            "Failed to start conversion: FFmpeg not found at {}.\n\nROSI uses bundled FFmpeg by default. If you set a custom FFmpeg path, make sure it points to a valid FFmpeg binary.",
            ffmpeg.display()
        ),
        crate::notices::NoticeKind::Error,
        true,
    );
}

#[derive(Debug)]
pub(super) enum ConversionFailure {
    Cancelled,
    TimedOut,
    Spawn(std::io::Error),
    Exit(Option<i32>, String),
    Setup(String),
    SetupPublished { message: String, path: PathBuf },
}

fn install_conversion_output_for_session(
    id: u64,
    temp: &Path,
    input: &Path,
    target: &str,
    download_dir: &Path,
) -> Result<PathBuf, ConversionFailure> {
    if !active_not_cancelled(id) {
        return Err(ConversionFailure::Cancelled);
    }
    // File installation and fsync run without the session lock, so close
    // requests, cancellation and progress never wait on disk flushes. A cancel
    // that lands meanwhile still sees this output in the batch result.
    install_conversion_output(temp, input, target, download_dir).map_err(ConversionFailure::Setup)
}

/// Preserve publication order and avoid revisiting every prior output when
/// recording a retained source, a conversion, or a cancelled entry.
#[derive(Default)]
pub(super) struct PublishedPaths {
    paths: Vec<PathBuf>,
    seen: std::collections::HashSet<PathBuf>,
}

impl PublishedPaths {
    pub(super) fn push(&mut self, path: PathBuf) {
        if self.seen.insert(path.clone()) {
            self.paths.push(path);
        }
    }
}

/// Keep the paths and counts separately. Only diagnostic text is clipped,
/// and a recovery note always precedes it, including in persisted Activity.
#[derive(Default)]
pub(super) struct FailureDetails {
    text: String,
    clipped: bool,
}

impl FailureDetails {
    pub(super) fn push(&mut self, detail: String) {
        const LIMIT: usize = 16 * 1024;
        if self.clipped {
            return;
        }
        if !self.text.is_empty() {
            self.text.push_str("; ");
        }
        let bounded =
            crate::staging::truncate_to_bytes(&detail, LIMIT.saturating_sub(self.text.len()));
        self.text.push_str(bounded);
        self.clipped = bounded.len() < detail.len();
    }

    fn summary(mut self, recovery: Option<String>) -> Option<String> {
        if self.clipped {
            self.text.push_str(" [truncated]");
        }
        match recovery {
            Some(note) if !self.text.is_empty() => Some(format!("{note}; {}", self.text)),
            Some(note) => Some(note),
            None => (!self.text.is_empty()).then_some(self.text),
        }
    }
}

struct ConversionTemp {
    directory: PathBuf,
    output: PathBuf,
}

impl Drop for ConversionTemp {
    fn drop(&mut self) {
        // Drop cannot report errors. A leftover stays in staging, where the
        // ownership check skips conversion scratch, so the staging directory
        // is still cleaned up.
        let outcomes = [
            (&self.output, remove_file_retrying(&self.output)),
            (&self.directory, remove_dir_retrying(&self.directory)),
        ];
        for (path, outcome) in outcomes {
            if let Err(error) = outcome {
                if error.kind() != std::io::ErrorKind::NotFound {
                    crate::logging::warn(&format!(
                        "Could not remove conversion scratch {}: {error}",
                        path.display()
                    ));
                }
            }
        }
    }
}

fn reserve_conversion_temp(input: &Path, target: &str) -> Result<ConversionTemp, String> {
    let parent = input.parent().unwrap_or_else(|| Path::new("."));
    for _ in 0..32 {
        let directory = parent.join(format!(".rosi-convert-{}", crate::fs_util::uuid_v4()));
        match create_private_dir(&directory) {
            Ok(()) => {
                crate::staging::hide_on_windows(&directory);
                return Ok(ConversionTemp {
                    output: directory.join(format!("output.{target}")),
                    directory,
                });
            }
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(error) => return Err(error.to_string()),
        }
    }
    Err("Could not reserve a unique conversion staging path.".to_string())
}

fn install_conversion_output(
    temp: &Path,
    input: &Path,
    target: &str,
    download_dir: &Path,
) -> Result<PathBuf, String> {
    let raw_stem = input
        .file_stem()
        .map(|stem| stem.to_string_lossy().into_owned())
        .unwrap_or_default();
    let mut stem = sanitize_filename(&raw_stem);
    if stem.trim().is_empty() {
        stem = format!("download_{}", crate::fs_util::uuid_v4());
    }
    sync_staged_file(temp).map_err(|error| {
        format!(
            "Could not sync converted output {}: {error}",
            temp.display()
        )
    })?;
    for suffix in 0..10_000u32 {
        // The stem is cut so the collision label and extension always fit in
        // the 255-byte component cap.
        let label = if suffix == 0 {
            String::new()
        } else {
            format!(" ({suffix})")
        };
        let name = bounded_file_name(&stem, &label, Some(target));
        let candidate = download_dir.join(name);
        match install_no_replace(temp, &candidate) {
            Ok(()) => {
                // The file is already installed under its final name. A failed
                // directory sync is a warning: returning an error here would mark
                // the entry failed while the converted file stays in the folder.
                if let Err(error) = crate::fs_util::sync_directory(download_dir) {
                    crate::logging::warn(&format!(
                        "Could not sync output directory {} after installing {}: {error}",
                        download_dir.display(),
                        candidate.display()
                    ));
                }
                return Ok(candidate);
            }
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(error) => {
                return Err(format!(
                "Could not atomically install converted output {} without replacing it: {error}",
                candidate.display()
            ))
            }
        }
    }
    Err("Could not find an unused filename for the converted output.".to_string())
}

fn execute_ffmpeg(
    id: u64,
    ffmpeg: &Path,
    args: &[String],
    duration_seconds: Option<f64>,
    progress_start: f64,
    progress_span: f64,
) -> Result<(), ConversionFailure> {
    if !active_not_cancelled(id) {
        return Err(ConversionFailure::Cancelled);
    }
    let mut command = crate::process_util::command(ffmpeg, args, &[], true);
    let child = crate::process_util::spawn(&mut command).map_err(ConversionFailure::Spawn)?;
    let owned_child = Arc::clone(&child);
    let registered = with_session(id, move |session| {
        if session.cancelled {
            false
        } else {
            session.ffmpeg = Some(owned_child);
            true
        }
    })
    .unwrap_or(false);
    if !registered {
        crate::process_util::terminate_tree(&child);
        return Err(ConversionFailure::Cancelled);
    }

    let progress_state = Arc::new(Mutex::new(progress::FfmpegProgressState::new(
        duration_seconds,
    )));
    let last_output = Arc::new(Mutex::new(std::time::Instant::now()));
    let stdout_reader = {
        let state = Arc::clone(&progress_state);
        let last_output = Arc::clone(&last_output);
        read_lines(child.take_stdout(), move |line| {
            if let Ok(mut at) = last_output.lock() {
                *at = std::time::Instant::now();
            }
            if !active_not_cancelled(id) {
                return;
            }
            let percent = state
                .lock()
                .ok()
                .and_then(|mut state| state.push(&format!("{line}\n")));
            if let Some(percent) = percent {
                let aggregate =
                    progress_start + (percent.clamp(0.0, 100.0) / 100.0) * progress_span;
                emit_convert_progress(id, Some(aggregate), "Converting...");
            }
        })
    };
    let stderr = Arc::new(Mutex::new(String::new()));
    let stderr_reader = {
        let stderr = Arc::clone(&stderr);
        let last_output = Arc::clone(&last_output);
        read_lines(child.take_stderr(), move |line| {
            if let Ok(mut at) = last_output.lock() {
                *at = std::time::Instant::now();
            }
            let text = line.trim();
            if !text.is_empty() {
                append_bounded(&stderr, text, MAX_ERROR_BUFFER);
                send_progress(id, format!("[ffmpeg] {text}"));
            }
        })
    };

    let mut timed_out = false;
    // `-progress` reports about twice a second, so silence means a stall.
    let waited = loop {
        match child.wait_timeout(std::time::Duration::from_secs(1)) {
            Ok(None) => {
                let silent_for = last_output
                    .lock()
                    .map(|at| at.elapsed())
                    .unwrap_or_default();
                if silent_for >= FFMPEG_STALL_TIMEOUT {
                    break Ok(None);
                }
            }
            other => break other,
        }
    };
    let status = match waited {
        Ok(Some(status)) => Some(status),
        Ok(None) => {
            timed_out = true;
            let probe = Arc::clone(&child);
            if with_session(id, move |session| {
                session
                    .ffmpeg
                    .as_ref()
                    .is_some_and(|owned| Arc::ptr_eq(owned, &probe))
            })
            .unwrap_or(false)
            {
                send_progress(
                    id,
                    format!(
                        "❌ Conversion stopped: FFmpeg made no progress for {}.",
                        duration_phrase(FFMPEG_STALL_TIMEOUT)
                    ),
                );
            }
            crate::process_util::terminate_tree(&child);
            child.wait().ok()
        }
        Err(_) => {
            crate::process_util::terminate_tree(&child);
            child.wait().ok()
        }
    };
    let readers_complete = wait_for_readers([stdout_reader, stderr_reader]);
    timed_out |= !readers_complete;
    let owned_child = Arc::clone(&child);
    let was_cancelled = with_session(id, move |session| {
        if session
            .ffmpeg
            .as_ref()
            .is_some_and(|owned| Arc::ptr_eq(owned, &owned_child))
        {
            session.ffmpeg = None;
        }
        session.cancelled
    })
    .unwrap_or(true);
    if was_cancelled {
        return Err(ConversionFailure::Cancelled);
    }
    if timed_out {
        return Err(ConversionFailure::TimedOut);
    }
    let Some(status) = status else {
        return Err(ConversionFailure::Setup(
            "Could not read FFmpeg's exit status.".to_string(),
        ));
    };
    if status.success() {
        Ok(())
    } else {
        Err(ConversionFailure::Exit(
            status.code(),
            stderr.lock().map(|text| text.clone()).unwrap_or_default(),
        ))
    }
}

fn probe_media_codecs_for_session(
    id: u64,
    probe: Option<&Path>,
    input: &Path,
) -> Result<crate::command_builders::SourceCodecs, String> {
    let probe = probe.ok_or("No ffprobe executable was found.")?;
    let args = vec![
        "-v".into(),
        "error".into(),
        "-show_entries".into(),
        "format=duration,nb_streams:stream=index,codec_type,codec_name:stream_disposition=attached_pic".into(),
        "-of".into(),
        "json".into(),
        "-protocol_whitelist".to_string(),
        "file".to_string(),
        "-i".to_string(),
        input.to_string_lossy().into_owned(),
    ];
    let mut command = crate::process_util::command(probe, &args, &[], true);
    let child = crate::process_util::spawn(&mut command)
        .map_err(|error| format!("Could not start ffprobe: {error}"))?;
    let owned_child = Arc::clone(&child);
    let registered = with_session(id, move |session| {
        if session.cancelled {
            false
        } else {
            session.ffmpeg = Some(owned_child);
            true
        }
    })
    .unwrap_or(false);
    if !registered {
        crate::process_util::terminate_tree(&child);
        return Err("The download session ended before its codec probe completed.".into());
    }

    let output =
        crate::process_util::wait_with_output(&child, CODEC_PROBE_TIMEOUT, MAX_OUTPUT_BUFFER, 4096);
    let owned_child = Arc::clone(&child);
    let cancelled = with_session(id, move |session| {
        if session
            .ffmpeg
            .as_ref()
            .is_some_and(|owned| Arc::ptr_eq(owned, &owned_child))
        {
            session.ffmpeg = None;
        }
        session.cancelled
    })
    .unwrap_or(true);
    if cancelled {
        return Err("The download session was cancelled during its codec probe.".into());
    }
    let output = output.map_err(|error| format!("Could not read codec probe output: {error}"))?;
    if output.timed_out
        || output.code != Some(0)
        || output.stdout_truncated
        || !output.stderr.trim().is_empty()
    {
        return Err("ffprobe did not complete a clean input inspection.".into());
    }
    crate::command_builders::parse_codecs(&output.stdout)
}

struct ConversionTools {
    ffmpeg: PathBuf,
    probe: Option<PathBuf>,
}

struct ConversionPosition {
    index: usize,
    count: usize,
}

struct ConvertedOutput {
    path: PathBuf,
    unchanged: bool,
    preserve_original: bool,
}

fn convert_one(
    id: u64,
    input: &Path,
    download_dir: &Path,
    target: &str,
    effective: &Settings,
    tools: &ConversionTools,
    position: ConversionPosition,
) -> Result<ConvertedOutput, ConversionFailure> {
    let ffmpeg = &tools.ffmpeg;
    let input_ext = input
        .extension()
        .map(|ext| ext.to_string_lossy().to_lowercase())
        .unwrap_or_default();
    let progress_start = position.index as f64 * 100.0 / position.count.max(1) as f64;
    let progress_span = 100.0 / position.count.max(1) as f64;
    if input_ext == target {
        send_progress(
            id,
            format!(
                "ℹ️ {} is already {}. Skipping conversion.",
                input.file_name().unwrap_or_default().to_string_lossy(),
                target.to_uppercase()
            ),
        );
        emit_convert_progress(id, Some(progress_start + progress_span), "Entry complete");
        return Ok(ConvertedOutput {
            path: input.to_path_buf(),
            unchanged: true,
            preserve_original: false,
        });
    }
    send_progress(
        id,
        format!(
            "🎬 Converting {} to {}...",
            input.file_name().unwrap_or_default().to_string_lossy(),
            target.to_uppercase()
        ),
    );
    let (codecs, probe_complete) = match probe_media_codecs_for_session(
        id,
        tools.probe.as_deref(),
        input,
    ) {
        Ok(codecs) => (codecs, true),
        Err(error) => {
            crate::logging::warn(&format!(
                "Could not reliably inspect codecs for {}; retaining the original after conversion: {error}",
                input.display()
            ));
            (crate::command_builders::SourceCodecs::default(), false)
        }
    };
    if !active_not_cancelled(id) {
        return Err(ConversionFailure::Cancelled);
    }
    let preserve_original =
        crate::command_builders::must_preserve_original(target, &codecs, probe_complete);
    // The optional 0:V:0? mapping excludes cover art and can match nothing.
    // Only probe hardware for a verified video stream that needs encoding.
    let encode_planned = codecs.video.is_some()
        && build_ffmpeg_args(input, input, target, "libx264", Some(&codecs))
            .windows(2)
            .any(|pair| pair[0] == "-c:v" && pair[1] == "libx264");
    let try_gpu = encode_planned && effective.gpu_acceleration;
    let gpu_encoder = if try_gpu {
        gpu::video_encoder_for(effective, ffmpeg)
    } else {
        None
    };
    let attempts = gpu_encoder
        .into_iter()
        .map(Some)
        .chain(std::iter::once(None));
    for hardware in attempts {
        if !active_not_cancelled(id) {
            return Err(ConversionFailure::Cancelled);
        }
        let staging = reserve_conversion_temp(input, target).map_err(ConversionFailure::Setup)?;
        let temp = &staging.output;
        let encoder = hardware.map_or("libx264", |gpu| gpu.name);
        let mut args = build_ffmpeg_args(input, temp, target, encoder, Some(&codecs));
        if let Some(gpu) = hardware {
            gpu.configure(&mut args);
            send_progress(id, format!("🖥️ Using GPU acceleration ({encoder})"));
        } else if gpu_encoder.is_some() {
            send_progress(
                id,
                "⚠️ GPU encoder failed. Retrying conversion on the CPU (libx264).",
            );
        } else if try_gpu {
            send_progress(
                id,
                "No compatible GPU encoder is available. Using the CPU (libx264).",
            );
        }
        match execute_ffmpeg(
            id,
            ffmpeg,
            &args,
            codecs.duration_seconds,
            progress_start,
            progress_span,
        ) {
            Ok(()) => {
                if !active_not_cancelled(id) {
                    let _ = std::fs::remove_file(temp);
                    return Err(ConversionFailure::Cancelled);
                }
                if !std::fs::symlink_metadata(temp)
                    .is_ok_and(|metadata| metadata.file_type().is_file())
                    || crate::fs_util::file_size(temp).unwrap_or(0) == 0
                {
                    let _ = std::fs::remove_file(temp);
                    return Err(ConversionFailure::Setup(
                        "FFmpeg reported success without creating a non-empty output.".to_string(),
                    ));
                }
                let output = match install_conversion_output_for_session(
                    id,
                    temp,
                    input,
                    target,
                    download_dir,
                ) {
                    Ok(output) => output,
                    Err(error) => {
                        let _ = std::fs::remove_file(temp);
                        return Err(error);
                    }
                };
                emit_convert_progress(id, Some(progress_start + progress_span), "Entry complete");
                return Ok(ConvertedOutput {
                    path: output,
                    unchanged: false,
                    preserve_original,
                });
            }
            Err(ConversionFailure::Exit(code, _stderr)) if hardware.is_some() => {
                let _ = std::fs::remove_file(temp);
                send_progress(
                    id,
                    format!(
                        "⚠️ GPU FFmpeg attempt exited with code {}; trying CPU encoder.",
                        code.map_or("null".to_string(), |value| value.to_string())
                    ),
                );
            }
            Err(error) => {
                let _ = std::fs::remove_file(temp);
                return Err(error);
            }
        }
    }
    Err(ConversionFailure::Setup(
        "No compatible FFmpeg encoder attempt completed.".to_string(),
    ))
}

fn failure_message(failure: &ConversionFailure) -> String {
    match failure {
        ConversionFailure::Cancelled => "Conversion cancelled.".into(),
        ConversionFailure::TimedOut => format!(
            "FFmpeg made no progress for {}.",
            duration_phrase(FFMPEG_STALL_TIMEOUT)
        ),
        ConversionFailure::Spawn(error) if error.kind() == std::io::ErrorKind::NotFound => {
            "FFmpeg was not found at the configured path.".into()
        }
        ConversionFailure::Spawn(error) => format!("Could not start FFmpeg: {error}"),
        ConversionFailure::Exit(code, details) => format!(
            "FFmpeg exited with code {}. {}",
            code.map_or("null".to_string(), |value| value.to_string()),
            details
                .lines()
                .rev()
                .take(8)
                .collect::<Vec<_>>()
                .into_iter()
                .rev()
                .collect::<Vec<_>>()
                .join(" | ")
        ),
        ConversionFailure::Setup(message) => message.clone(),
        ConversionFailure::SetupPublished { message, .. } => message.clone(),
    }
}

fn complete_conversion_batch(
    id: u64,
    target: String,
    total_entries: usize,
    completed: Vec<PathBuf>,
    failed: Vec<PathBuf>,
    error: Option<String>,
    cancelled: bool,
) {
    let final_path = completed.last().cloned();
    let format = final_path
        .as_deref()
        .and_then(output_format_from_path)
        .or_else(|| Some(target.clone()));
    let bytes = completed
        .iter()
        .filter_map(|path| crate::fs_util::file_size(path))
        .fold(0u64, u64::saturating_add);
    // Silent cancellations (queue shutdown, replaced sessions) stay silent,
    // matching the download-phase cancellation path.
    let notify = cancelled && with_session(id, |session| session.cancel_notify).unwrap_or(false);
    let failed_count = failed.len();
    let meta = CompletionMeta {
        format,
        bytes: (!completed.is_empty()).then_some(bytes),
        file_path: final_path,
        output_paths: (!completed.is_empty()).then_some(completed),
        failed_paths: (!failed.is_empty()).then_some(failed),
        error,
        progress_message: notify.then(|| CANCELLED_PROGRESS.into()),
        suppress_legacy_complete: cancelled && !notify,
    };
    if cancelled {
        complete_session(id, CANCELLED_STATUS, Outcome::Cancelled, meta);
    } else if failed_count == 0 && meta.error.is_some() {
        complete_session(
            id,
            "⚠️ Some downloaded files need recovery.",
            Outcome::Failed,
            meta,
        );
    } else if failed_count == 0 {
        complete_session(id, "🎬 Conversion complete.", Outcome::Success, meta);
    } else {
        let status = format!(
            "❌ Conversion partially failed ({} of {} entries).",
            failed_count, total_entries
        );
        complete_session(id, &status, Outcome::Failed, meta);
    }
}

pub(super) fn run_conversion(
    id: u64,
    downloaded: Vec<PathBuf>,
    stage: DownloadStage,
    download_dir: PathBuf,
    effective: Settings,
    ffmpeg: PathBuf,
) {
    std::thread::spawn(move || {
        send_progress(id, "⏳ Checking if conversion is needed...");
        let target = if effective.convert_format.trim().is_empty() {
            "mp4".to_string()
        } else {
            effective.convert_format.trim().to_lowercase()
        };
        ConversionBatch {
            id,
            downloaded,
            stage,
            download_dir,
            effective,
            tools: ConversionTools {
                probe: crate::ffmpeg_guard::resolve_probe(&ffmpeg),
                ffmpeg,
            },
            target,
            completed: PublishedPaths::default(),
            failed: Vec::new(),
            failures: FailureDetails::default(),
            missing_ffmpeg: false,
        }
        .run();
    });
}

/// Whether the batch goes on to the next entry.
enum EntryFlow {
    Continue,
    Cancelled,
}

/// One conversion run over the downloaded files, and its running result.
struct ConversionBatch {
    id: u64,
    downloaded: Vec<PathBuf>,
    stage: DownloadStage,
    download_dir: PathBuf,
    effective: Settings,
    tools: ConversionTools,
    target: String,
    completed: PublishedPaths,
    failed: Vec<PathBuf>,
    failures: FailureDetails,
    missing_ffmpeg: bool,
}

impl ConversionBatch {
    fn run(mut self) {
        let count = self.downloaded.len();
        for index in 0..count {
            let input = self.downloaded[index].clone();
            if !active_not_cancelled(self.id) {
                self.publish_remaining(index);
                return self.finish(true);
            }
            let converted = convert_one(
                self.id,
                &input,
                &self.download_dir,
                &self.target,
                &self.effective,
                &self.tools,
                ConversionPosition { index, count },
            );
            let flow = match converted {
                Ok(result) if result.unchanged => self.finish_unchanged(index, &input),
                Ok(result) => self.finish_converted(index, &input, result),
                Err(ConversionFailure::Cancelled) => {
                    self.publish_remaining(index);
                    EntryFlow::Cancelled
                }
                Err(error) => {
                    self.keep_failed_entry(&input, error);
                    EntryFlow::Continue
                }
            };
            if matches!(flow, EntryFlow::Cancelled) {
                return self.finish(true);
            }
        }
        if self.missing_ffmpeg {
            send_progress(
                self.id,
                format!(
                    "❌ FFmpeg was not found at {}.",
                    self.tools.ffmpeg.display()
                ),
            );
            show_ffmpeg_missing_dialog(&self.tools.ffmpeg);
        }
        self.finish(false);
    }

    /// Report the batch only after checking for files missing from the
    /// path list. The staging directory is released after completion.
    fn finish(mut self, cancelled: bool) {
        let total_entries = self.downloaded.len();
        let recovery = super::retain_recoverable_leftovers(self.id, &mut self.stage, cancelled);
        let error = self.failures.summary(recovery);
        let cancelled = cancelled || !active_not_cancelled(self.id);
        if !cancelled && error.is_none() {
            emit_convert_progress(self.id, Some(100.0), "Conversion complete");
        }
        complete_conversion_batch(
            self.id,
            self.target,
            total_entries,
            self.completed.paths,
            self.failed,
            error,
            cancelled,
        );
    }

    /// Publish the sources from `index` on that were not converted.
    fn publish_remaining(&mut self, index: usize) {
        publish_pending_sources(PendingSourcePublication {
            id: self.id,
            inputs: &self.downloaded[index..],
            download_dir: &self.download_dir,
            stage: &mut self.stage,
            write_subtitles: self.effective.write_subtitles,
            completed: &mut self.completed,
            failed: &mut self.failed,
            failures: &mut self.failures,
        });
    }

    /// Record a failed entry in the batch result.
    fn note_failure(&mut self, failed_path: PathBuf, detail: &str) {
        self.failures
            .push(format!("{}: {detail}", failed_path.display()));
        self.failed.push(failed_path);
    }

    /// A source publication failed. The media may have been published anyway.
    fn note_publication_failure(&mut self, input: &Path, error: PublicationFailure) {
        let failed_path = error
            .media_path
            .clone()
            .unwrap_or_else(|| input.to_path_buf());
        if error.media_path.is_some() {
            self.completed.push(failed_path.clone());
        }
        self.note_failure(failed_path, &error.detail);
    }

    /// The input already has the target extension, so it is only published.
    fn finish_unchanged(&mut self, index: usize, input: &Path) -> EntryFlow {
        match publish_same_extension_for_session(
            self.id,
            input,
            &self.download_dir,
            &mut self.stage,
            self.effective.write_subtitles,
        ) {
            Ok(output) => {
                self.completed.push(output);
            }
            Err(ConversionFailure::Cancelled) => {
                self.publish_remaining(index);
                return EntryFlow::Cancelled;
            }
            Err(error) => {
                let detail = failure_message(&error);
                let failed_path = match &error {
                    ConversionFailure::SetupPublished { path, .. } => {
                        self.completed.push(path.clone());
                        path.clone()
                    }
                    _ => input.to_path_buf(),
                };
                self.note_failure(failed_path, &detail);
                if input.exists() {
                    self.stage.preserve_on_drop = true;
                }
            }
        }
        EntryFlow::Continue
    }

    /// The input was converted: publish captions or the original as needed,
    /// then record the converted output.
    fn finish_converted(
        &mut self,
        index: usize,
        input: &Path,
        result: ConvertedOutput,
    ) -> EntryFlow {
        let output = result.path;
        if !active_not_cancelled(self.id) {
            self.publish_remaining(index);
            if output.exists() {
                self.completed.push(output);
            }
            return EntryFlow::Cancelled;
        }
        let should_preserve_original = result.preserve_original;
        let preserve_publication_failed =
            self.publish_preserved_or_captions(input, &output, should_preserve_original);
        self.settle_original(input, should_preserve_original, preserve_publication_failed);
        send_progress(
            self.id,
            format!("🎉 Successfully converted to {}", output.display()),
        );
        self.completed.push(output);
        EntryFlow::Continue
    }

    /// Keep the original, or publish the captions next to the converted
    /// output. Returns whether that publication failed.
    fn publish_preserved_or_captions(
        &mut self,
        input: &Path,
        output: &Path,
        should_preserve_original: bool,
    ) -> bool {
        let mut preserve_publication_failed = false;
        if should_preserve_original {
            match publish_staged_source_with_captions(
                input,
                &self.download_dir,
                &mut self.stage,
                self.effective.write_subtitles,
            ) {
                Ok(path) => {
                    send_progress(
                        self.id,
                        format!(
                            "ℹ️ Retained original because the conversion could not preserve every source stream or verified caption: {}",
                            path.display()
                        ),
                    );
                    self.completed.push(path);
                }
                Err(error) => {
                    preserve_publication_failed = true;
                    self.note_publication_failure(input, error);
                }
            }
        } else if self.effective.write_subtitles {
            if let Err(error) =
                publish_caption_sidecars(input, output, &self.download_dir, &mut self.stage)
            {
                let detail = format!("Could not publish requested captions: {error}");
                let preserved = publish_staged_source_with_captions(
                    input,
                    &self.download_dir,
                    &mut self.stage,
                    true,
                );
                preserve_publication_failed = true;
                let (failed_path, detail) = match preserved {
                    Ok(path) => {
                        self.completed.push(path.clone());
                        (path, detail)
                    }
                    Err(preserve_error) => {
                        let failed_path = preserve_error
                            .media_path
                            .clone()
                            .unwrap_or_else(|| input.to_path_buf());
                        if preserve_error.media_path.is_some() {
                            self.completed.push(failed_path.clone());
                        }
                        (failed_path, format!("{detail}; {}", preserve_error.detail))
                    }
                };
                self.note_failure(failed_path, &detail);
            }
        }
        preserve_publication_failed
    }

    /// Delete or keep the original after a successful conversion.
    fn settle_original(
        &mut self,
        input: &Path,
        should_preserve_original: bool,
        preserve_publication_failed: bool,
    ) {
        if !should_preserve_original
            && !self.effective.keep_original_after_convert
            && !preserve_publication_failed
        {
            match retire_staged_source(input, &self.download_dir, &mut self.stage) {
                Ok(None) => send_progress(
                    self.id,
                    format!("🗑️ Deleted owned original: {}", input.display()),
                ),
                Ok(Some(path)) => {
                    send_progress(
                        self.id,
                        format!("ℹ️ Preserved replaced original file: {}", path.display()),
                    );
                    self.completed.push(path);
                }
                Err(error) => {
                    // The converted output is already installed, so a failed
                    // cleanup does not fail the conversion. Retire keeps the
                    // original in staging or at the reported path.
                    crate::logging::warn(&format!(
                        "Could not retire original {}: {}",
                        input.display(),
                        error.detail
                    ));
                    send_progress(
                        self.id,
                        format!("⚠️ Could not retire original safely: {}", error.detail),
                    );
                    if let Some(path) = error.media_path {
                        self.completed.push(path);
                    }
                }
            }
        } else if !should_preserve_original
            && self.effective.keep_original_after_convert
            && !preserve_publication_failed
        {
            match publish_staged_source(input, &self.download_dir, &mut self.stage) {
                Ok(path) => {
                    send_progress(
                        self.id,
                        format!("ℹ️ Keeping original file: {}", path.display()),
                    );
                    self.completed.push(path);
                }
                Err(error) => self.note_publication_failure(input, error),
            }
        }
    }

    /// The conversion failed: publish the original with its captions and
    /// record the entry as failed.
    fn keep_failed_entry(&mut self, input: &Path, error: ConversionFailure) {
        if matches!(&error, ConversionFailure::Spawn(spawn) if spawn.kind() == std::io::ErrorKind::NotFound)
        {
            self.missing_ffmpeg = true;
        }
        let detail = failure_message(&error);
        let preserved = publish_staged_source_with_captions(
            input,
            &self.download_dir,
            &mut self.stage,
            self.effective.write_subtitles,
        );
        let failed_path = match preserved {
            Ok(path) => {
                send_progress(
                    self.id,
                    format!("❌ Conversion failed for {}: {detail}", path.display()),
                );
                self.completed.push(path.clone());
                path
            }
            Err(preserve_error) => {
                let failed_path = preserve_error
                    .media_path
                    .clone()
                    .unwrap_or_else(|| input.to_path_buf());
                if preserve_error.media_path.is_some() {
                    self.completed.push(failed_path.clone());
                }
                let detail = format!("{detail}; {}", preserve_error.detail);
                send_progress(
                    self.id,
                    format!(
                        "❌ Conversion failed for {}: {detail}",
                        failed_path.display()
                    ),
                );
                self.note_failure(failed_path, &detail);
                return;
            }
        };
        self.note_failure(failed_path, &detail);
    }
}
