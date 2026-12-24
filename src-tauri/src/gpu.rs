//! Hardware encoder detection by probing an FFmpeg binary with a tiny
//! synthetic encode per vendor encoder. Results are cached per FFmpeg path for
//! five minutes. Concurrent callers for one path share a single probe.

use crate::constants::GPU_DETECT_TIMEOUT;
use crate::types::{GpuDetectionResult, GpuType, Settings};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, MutexGuard, PoisonError};
use std::time::{Duration, Instant};

const CACHE_TTL: Duration = Duration::from_secs(300);
/// Most FFmpeg paths kept at once. The oldest entry is dropped first.
const MAX_CACHED_PATHS: usize = 8;
static CACHE_GENERATION: AtomicU64 = AtomicU64::new(0);

#[derive(Clone, Copy)]
struct CacheEntry {
    at: Instant,
    generation: u64,
    result: GpuDetectionResult,
}

static CACHE: Mutex<Option<HashMap<PathBuf, CacheEntry>>> = Mutex::new(None);
/// Held for the duration of one probe, so callers for the same path wait for
/// the first probe instead of starting their own.
static PROBE_GATE: Mutex<()> = Mutex::new(());

/// A panic while a guard is held leaves plain cache data behind, so the data
/// stays usable and a poisoned lock never disables caching.
fn lock_recovering<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

pub fn clear_cache() {
    CACHE_GENERATION.fetch_add(1, Ordering::AcqRel);
    *lock_recovering(&CACHE) = None;
}

fn ffmpeg_identity(path: &Path) -> PathBuf {
    std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf())
}

fn cached(identity: &Path) -> Option<GpuDetectionResult> {
    let current = CACHE_GENERATION.load(Ordering::Acquire);
    let cache = lock_recovering(&CACHE);
    let entry = cache.as_ref()?.get(identity)?;
    (entry.generation == current && entry.at.elapsed() < CACHE_TTL).then_some(entry.result)
}

fn probe_encoder(ffmpeg: &Path, encoder: &str) -> bool {
    let args: Vec<String> = [
        "-hide_banner",
        "-loglevel",
        "error",
        "-f",
        "lavfi",
        "-i",
        // NVENC and AMF reject very small frames; probe a common size.
        "nullsrc=s=256x256:d=0.1",
        "-c:v",
        encoder,
        "-f",
        "null",
        "-",
    ]
    .iter()
    .map(|arg| arg.to_string())
    .collect();
    let mut command = crate::process_util::command(ffmpeg, &args, &[], true);
    match crate::process_util::run_with_timeout(&mut command, GPU_DETECT_TIMEOUT, 4096, 4096) {
        Ok(output) => !output.timed_out && output.code == Some(0),
        Err(error) => {
            crate::logging::warn(&format!("Failed to spawn GPU probe ({encoder}): {error}"));
            false
        }
    }
}

fn probe_all(ffmpeg: &Path) -> GpuDetectionResult {
    let probes: Vec<_> = ["h264_nvenc", "h264_amf", "h264_qsv"]
        .into_iter()
        .map(|encoder| {
            let ffmpeg = ffmpeg.to_path_buf();
            std::thread::spawn(move || probe_encoder(&ffmpeg, encoder))
        })
        .collect();
    let mut results = probes
        .into_iter()
        .map(|probe| probe.join().unwrap_or(false));
    GpuDetectionResult {
        nvidia: results.next().unwrap_or(false),
        amd: results.next().unwrap_or(false),
        intel: results.next().unwrap_or(false),
    }
}

/// Detection for the effective FFmpeg from the saved settings.
pub fn detect() -> GpuDetectionResult {
    let settings = crate::settings::load();
    let ffmpeg = crate::sidecars::effective_ffmpeg(Some(&settings.ffmpeg_path));
    detect_for(&ffmpeg)
}

/// Detection for one FFmpeg path, such as the path a request will run. The
/// result is cached per resolved path, and one probe runs per path at a time.
pub fn detect_for(ffmpeg: &Path) -> GpuDetectionResult {
    let identity = ffmpeg_identity(ffmpeg);
    if let Some(result) = cached(&identity) {
        return result;
    }
    let _gate = lock_recovering(&PROBE_GATE);
    // Another caller may have probed this path while this one waited.
    if let Some(result) = cached(&identity) {
        return result;
    }
    let generation = CACHE_GENERATION.load(Ordering::Acquire);
    let result = probe_all(ffmpeg);
    // A cache clear during the probe means the result may be stale, so it is
    // returned to this caller but not stored.
    if CACHE_GENERATION.load(Ordering::Acquire) == generation {
        let mut cache = lock_recovering(&CACHE);
        let entries = cache.get_or_insert_with(HashMap::new);
        if entries.len() >= MAX_CACHED_PATHS && !entries.contains_key(&identity) {
            let oldest = entries
                .iter()
                .min_by_key(|(_, entry)| entry.at)
                .map(|(path, _)| path.clone());
            if let Some(oldest) = oldest {
                entries.remove(&oldest);
            }
        }
        entries.insert(
            identity,
            CacheEntry {
                at: Instant::now(),
                generation,
                result,
            },
        );
    }
    result
}

/// The H.264 encoder for a video encode with `settings`, probing `ffmpeg`
/// (this request's FFmpeg) only when the type is Auto. Callers use it only for
/// a planned video encode.
pub fn video_encoder_for(settings: &Settings, ffmpeg: &Path) -> &'static str {
    if cfg!(target_os = "macos") && settings.gpu_type == GpuType::Auto {
        // Every supported Mac has a VideoToolbox H.264 encoder. A failed
        // attempt still falls back to libx264.
        return "h264_videotoolbox";
    }
    match settings.gpu_type {
        GpuType::Nvidia => "h264_nvenc",
        GpuType::Amd => "h264_amf",
        GpuType::Intel => "h264_qsv",
        GpuType::Auto => {
            let detected = detect_for(ffmpeg);
            if detected.nvidia {
                "h264_nvenc"
            } else if detected.amd {
                "h264_amf"
            } else if detected.intel {
                "h264_qsv"
            } else {
                "libx264"
            }
        }
    }
}

#[tauri::command]
pub async fn detect_gpu() -> GpuDetectionResult {
    tauri::async_runtime::spawn_blocking(detect)
        .await
        .unwrap_or_default()
}
