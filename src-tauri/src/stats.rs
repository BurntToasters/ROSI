//! Lifetime download statistics (`download-stats.json`).
//! The caller records each terminal session once. Keep a bounded aggregate
//! during a storage outage and checkpoint the last included completion UUID
//! with the totals so retrying a failed directory sync cannot count it twice.

use crate::constants::{CURRENT_PERSISTED_SCHEMA_VERSION, MAX_FORMAT_COUNTS};
use crate::fs_util;
use crate::ipc::{self, IpcResult, INTERNAL_ERROR};
use crate::types::{DownloadCompletion, DownloadStats, Outcome};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::sync::Mutex;

const MAX_STATS_FILE_BYTES: u64 = 4 * 1024 * 1024;

#[derive(Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StatsFile {
    #[serde(default)]
    schema_version: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    last_completion_id: Option<String>,
    #[serde(flatten)]
    stats: DownloadStats,
}

#[derive(Default)]
struct Batch {
    through: String,
    totals: DownloadStats,
}

/// Keep new increments separate until an ambiguous previous write has been
/// reconciled. At most two aggregates survive even a prolonged outage.
#[derive(Default)]
struct Pending {
    attempted: Option<Batch>,
    queued: Option<Batch>,
}

static PENDING: Mutex<Pending> = Mutex::new(Pending {
    attempted: None,
    queued: None,
});

fn stats_path() -> std::path::PathBuf {
    crate::app_state::data_dir().join("download-stats.json")
}

fn parse_stats(value: Value) -> Result<StatsFile, String> {
    if !value.is_object() {
        return Err("Download statistics must be a JSON object.".into());
    }
    let file: StatsFile = serde_json::from_value(value).map_err(|error| error.to_string())?;
    if file.stats.format_counts.len() > MAX_FORMAT_COUNTS {
        return Err("Too many download formats in statistics.".into());
    }
    Ok(file)
}

fn load_checked() -> Result<StatsFile, String> {
    let Some(raw) = fs_util::read_bounded(&stats_path(), MAX_STATS_FILE_BYTES)? else {
        return Ok(StatsFile::default());
    };
    let value = serde_json::from_str(&raw).map_err(|error| error.to_string())?;
    fs_util::ensure_schema_not_newer(&value, "Download stats")?;
    parse_stats(value)
}

fn save(file: &StatsFile) -> Result<(), String> {
    let path = stats_path();
    fs_util::guard_before_replace(
        &path,
        MAX_STATS_FILE_BYTES,
        |value| parse_stats(value.clone()).is_ok(),
        |value| fs_util::ensure_schema_not_newer(value, "Download stats"),
    )?;
    let bytes = serde_json::to_vec_pretty(file).map_err(|error| error.to_string())?;
    if bytes.len() as u64 > MAX_STATS_FILE_BYTES {
        return Err("Download statistics exceed the file size limit.".into());
    }
    #[cfg(feature = "e2e")]
    let fault = {
        let fault = crate::app_state::data_dir().join("e2e-stats-write-fault");
        std::fs::read_to_string(&fault).ok().inspect(|_| {
            let _ = std::fs::remove_file(fault);
        })
    };
    #[cfg(feature = "e2e")]
    if fault.as_deref() == Some("before") {
        return Err("Injected statistics write failure".into());
    }
    fs_util::atomic_write(&path, &bytes)?;
    #[cfg(feature = "e2e")]
    if fault.as_deref() == Some("after") {
        return Err("Injected failure after statistics replacement".into());
    }
    Ok(())
}

fn merge(stats: &mut DownloadStats, delta: &DownloadStats) {
    stats.total_downloads = stats.total_downloads.saturating_add(delta.total_downloads);
    stats.successful_downloads = stats
        .successful_downloads
        .saturating_add(delta.successful_downloads);
    stats.failed_downloads = stats
        .failed_downloads
        .saturating_add(delta.failed_downloads);
    stats.cancelled_downloads = stats
        .cancelled_downloads
        .saturating_add(delta.cancelled_downloads);
    stats.total_bytes_downloaded = stats
        .total_bytes_downloaded
        .saturating_add(delta.total_bytes_downloaded);
    stats.first_download_at = stats.first_download_at.or(delta.first_download_at);
    stats.last_download_at = delta.last_download_at.or(stats.last_download_at);
    for (format, count) in &delta.format_counts {
        if stats.format_counts.contains_key(format) || stats.format_counts.len() < MAX_FORMAT_COUNTS
        {
            let total = stats.format_counts.entry(format.clone()).or_default();
            *total = total.saturating_add(*count);
        }
    }
}

impl Pending {
    fn push(&mut self, completion: &DownloadCompletion) {
        let mut delta = DownloadStats {
            total_downloads: 1,
            first_download_at: Some(completion.completed_at),
            last_download_at: Some(completion.completed_at),
            ..DownloadStats::default()
        };
        match completion.outcome {
            Outcome::Success => {
                delta.successful_downloads = 1;
                delta.total_bytes_downloaded = completion.size_bytes.unwrap_or(0);
                if let Some(format) = completion
                    .format
                    .as_ref()
                    .filter(|format| !format.is_empty())
                {
                    delta.format_counts.insert(format.clone(), 1);
                }
            }
            Outcome::Cancelled => delta.cancelled_downloads = 1,
            Outcome::Failed => delta.failed_downloads = 1,
        }
        let queued = self.queued.get_or_insert_with(Batch::default);
        queued.through.clone_from(&completion.id);
        merge(&mut queued.totals, &delta);
    }

    fn settle(&mut self) -> Result<DownloadStats, String> {
        let mut file = load_checked()?;
        if self
            .attempted
            .as_ref()
            .is_some_and(|batch| file.last_completion_id.as_ref() == Some(&batch.through))
        {
            fs_util::sync_directory(&crate::app_state::data_dir())?;
            self.attempted = None;
        }
        if let Some(next) = self.queued.take() {
            let batch = self.attempted.get_or_insert_with(Batch::default);
            merge(&mut batch.totals, &next.totals);
            batch.through = next.through;
        }
        if let Some(batch) = &self.attempted {
            merge(&mut file.stats, &batch.totals);
            file.schema_version = CURRENT_PERSISTED_SCHEMA_VERSION;
            file.last_completion_id = Some(batch.through.clone());
            save(&file)?;
            self.attempted = None;
        }
        Ok(file.stats)
    }
}

pub fn record(completion: &DownloadCompletion) {
    let mut pending = PENDING.lock().unwrap_or_else(|p| p.into_inner());
    let first = pending.attempted.is_none() && pending.queued.is_none();
    pending.push(completion);
    if let Err(error) = pending.settle() {
        if first {
            crate::logging::warn(&format!("Statistics update pending: {error}"));
        }
    }
}

/// One last try before ROSI closes, restarts or installs an update. The totals
/// never stop any of these: a damaged file would fail the same way every time.
pub fn flush_pending() {
    let mut pending = PENDING.lock().unwrap_or_else(|p| p.into_inner());
    if pending.attempted.is_none() && pending.queued.is_none() {
        return;
    }
    if let Err(error) = pending.settle() {
        crate::logging::warn(&format!("Download statistics were not saved: {error}"));
    }
}

#[tauri::command]
pub async fn get_stats() -> Result<DownloadStats, String> {
    tauri::async_runtime::spawn_blocking(|| {
        PENDING.lock().unwrap_or_else(|p| p.into_inner()).settle()
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn reset_stats() -> IpcResult<()> {
    tauri::async_runtime::spawn_blocking(|| {
        let mut pending = PENDING.lock().unwrap_or_else(|p| p.into_inner());
        let reset = StatsFile {
            schema_version: CURRENT_PERSISTED_SCHEMA_VERSION,
            last_completion_id: Some(fs_util::uuid_v4()),
            ..StatsFile::default()
        };
        match save(&reset) {
            Ok(()) => {
                *pending = Pending::default();
                ipc::ok(())
            }
            Err(error) => {
                // A directory sync failure after replacement still applied
                // the reset. Do not restore older increments on the next job.
                if load_checked()
                    .is_ok_and(|file| file.last_completion_id == reset.last_completion_id)
                {
                    *pending = Pending::default();
                }
                crate::logging::error(&format!("Failed to reset stats: {error}"));
                ipc::err(INTERNAL_ERROR, "Failed to reset stats.")
            }
        }
    })
    .await
    .unwrap_or_else(|error| {
        crate::logging::error(&format!("Reset stats worker failed: {error}"));
        ipc::err(INTERNAL_ERROR, "Failed to reset stats.")
    })
}
