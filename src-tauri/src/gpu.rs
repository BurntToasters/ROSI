//! Hardware encoder detection by probing an FFmpeg binary with a tiny
//! synthetic encode per vendor encoder. Results are cached per FFmpeg path for
//! five minutes. Concurrent callers for one path share a single probe.

use crate::constants::GPU_DETECT_TIMEOUT;
use crate::types::{GpuType, Settings};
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
    result: Capabilities,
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

fn cached(identity: &Path) -> Option<Capabilities> {
    let current = CACHE_GENERATION.load(Ordering::Acquire);
    let cache = lock_recovering(&CACHE);
    let entry = cache.as_ref()?.get(identity)?;
    (entry.generation == current && entry.at.elapsed() < CACHE_TTL).then_some(entry.result)
}

/// A VA-API encoder is usable only with the same render node and upload
/// filter used by its successful probe.
#[derive(Clone, Copy)]
pub struct HardwareEncoder {
    pub name: &'static str,
    render_node: Option<u32>,
}

impl HardwareEncoder {
    fn named(name: &'static str) -> Self {
        Self {
            name,
            render_node: None,
        }
    }

    pub fn configure(self, args: &mut Vec<String>) {
        if let Some(node) = self.render_node {
            args.splice(
                0..0,
                [
                    "-vaapi_device".to_owned(),
                    format!("/dev/dri/renderD{node}"),
                ],
            );
            if let Some(index) = args.iter().position(|arg| arg == "-c:v") {
                args.splice(
                    index..index,
                    ["-vf".to_owned(), "format=nv12,hwupload".to_owned()],
                );
            }
        }
    }
}

#[derive(Clone, Copy, Default)]
struct Capabilities {
    nvidia: Option<HardwareEncoder>,
    amd: Option<HardwareEncoder>,
    intel: Option<HardwareEncoder>,
    other: Option<HardwareEncoder>,
}

fn probe_encoder(ffmpeg: &Path, encoder: HardwareEncoder) -> bool {
    let mut args: Vec<String> = [
        "-hide_banner",
        "-loglevel",
        "error",
        "-f",
        "lavfi",
        "-i",
        // NVENC and AMF reject very small frames; probe a common size.
        "nullsrc=s=256x256:d=0.1",
        "-c:v",
        encoder.name,
        "-f",
        "null",
        "-",
    ]
    .iter()
    .map(|arg| arg.to_string())
    .collect();
    encoder.configure(&mut args);
    let mut command = crate::process_util::command(ffmpeg, &args, &[], true);
    match crate::process_util::run_with_timeout(&mut command, GPU_DETECT_TIMEOUT, 4096, 4096) {
        Ok(output) => !output.timed_out && output.code == Some(0),
        Err(error) => {
            crate::logging::warn(&format!(
                "Failed to spawn GPU probe ({}): {error}",
                encoder.name
            ));
            false
        }
    }
}

/// Match Linux render nodes to the vendor preference. Unknown devices can
/// still be tried in Auto, without silently overriding an explicit choice.
fn render_nodes() -> Vec<(u32, GpuType)> {
    fn vendor(value: &str) -> GpuType {
        match value.trim() {
            "0x1002" => GpuType::Amd,
            "0x8086" => GpuType::Intel,
            _ => GpuType::Auto,
        }
    }
    #[cfg(feature = "e2e")]
    if let Ok(value) = std::env::var("ROSI_E2E_DRM_VENDOR_FIXTURE") {
        return vec![(128, vendor(&value))];
    }
    let Ok(entries) = std::fs::read_dir("/dev/dri") else {
        return Vec::new();
    };
    let mut devices: Vec<_> = entries
        .flatten()
        .filter_map(|entry| {
            let node = entry
                .file_name()
                .to_str()?
                .strip_prefix("renderD")?
                .parse::<u32>()
                .ok()?;
            let id = std::fs::read_to_string(format!("/sys/class/drm/renderD{node}/device/vendor"))
                .unwrap_or_default();
            Some((node, vendor(&id)))
        })
        .collect();
    devices.sort_by_key(|(node, _)| *node);
    devices.truncate(8);
    devices
}

fn candidates(ffmpeg: &Path) -> Vec<(GpuType, HardwareEncoder)> {
    let native = [
        (GpuType::Nvidia, HardwareEncoder::named("h264_nvenc")),
        (GpuType::Amd, HardwareEncoder::named("h264_amf")),
        (GpuType::Intel, HardwareEncoder::named("h264_qsv")),
    ];
    if !cfg!(target_os = "linux") {
        return native.to_vec();
    }
    // Ask this request's binary, including custom builds. Never start even a
    // synthetic encode with an encoder omitted from its Linux inventory.
    let args = ["-hide_banner".to_string(), "-encoders".to_string()];
    let mut command = crate::process_util::command(ffmpeg, &args, &[], true);
    let Ok(listing) =
        crate::process_util::run_with_timeout(&mut command, GPU_DETECT_TIMEOUT, 256 * 1024, 4096)
    else {
        return Vec::new();
    };
    if listing.timed_out || listing.code != Some(0) {
        return Vec::new();
    }
    let listed = |name| {
        listing
            .stdout
            .lines()
            .any(|line| line.split_whitespace().nth(1) == Some(name))
    };
    let mut available = Vec::new();
    if listed("h264_vaapi") {
        available.extend(render_nodes().into_iter().map(|(node, vendor)| {
            (
                vendor,
                HardwareEncoder {
                    name: "h264_vaapi",
                    render_node: Some(node),
                },
            )
        }));
    }
    available.extend(
        native
            .into_iter()
            .filter(|(_, encoder)| listed(encoder.name)),
    );
    available
}

fn probe_all(ffmpeg: &Path) -> Capabilities {
    let probes: Vec<_> = candidates(ffmpeg)
        .into_iter()
        .map(|(vendor, encoder)| {
            let ffmpeg = ffmpeg.to_path_buf();
            (
                vendor,
                encoder,
                std::thread::spawn(move || probe_encoder(&ffmpeg, encoder)),
            )
        })
        .collect();
    let mut found = Capabilities::default();
    for (vendor, encoder, probe) in probes {
        if probe.join().unwrap_or(false) {
            let slot = match vendor {
                GpuType::Nvidia => &mut found.nvidia,
                GpuType::Amd => &mut found.amd,
                GpuType::Intel => &mut found.intel,
                GpuType::Auto => &mut found.other,
            };
            slot.get_or_insert(encoder);
        }
    }
    found
}

/// Detection for one FFmpeg path, such as the path a request will run. The
/// result is cached per resolved path, and one probe runs per path at a time.
fn capabilities(ffmpeg: &Path) -> Capabilities {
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

#[cfg(feature = "e2e")]
pub fn detect_for(ffmpeg: &Path) -> crate::types::GpuDetectionResult {
    let found = capabilities(ffmpeg);
    crate::types::GpuDetectionResult {
        nvidia: found.nvidia.is_some(),
        amd: found.amd.is_some(),
        intel: found.intel.is_some(),
    }
}

/// Resolve a portable preference at conversion time. On macOS the hidden
/// vendor choice must never displace VideoToolbox, even on a replay.
pub fn video_encoder_for(settings: &Settings, ffmpeg: &Path) -> Option<HardwareEncoder> {
    if cfg!(target_os = "macos") {
        return Some(HardwareEncoder::named("h264_videotoolbox"));
    }
    let found = capabilities(ffmpeg);
    match settings.gpu_type {
        GpuType::Nvidia => found.nvidia,
        GpuType::Amd => found.amd,
        GpuType::Intel => found.intel,
        GpuType::Auto => found.nvidia.or(found.amd).or(found.intel).or(found.other),
    }
}
