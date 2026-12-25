//! Video previews already fetched, so a repeat look needs no process.
//! Failure modes: e2e/v5-fixes/network/lookup-context.failure-modes.md

use crate::types::{Settings, VideoInfo};
use std::sync::{Mutex, MutexGuard};
use std::time::{Duration, Instant};

const MAX_ENTRIES: usize = 20;
const LIFETIME: Duration = Duration::from_secs(10 * 60);
/// Bounds the strings held. Thumbnails are data URLs of up to a few MB each.
const MAX_BYTES: usize = 16 * 1024 * 1024;

/// What decides a preview's content. Never log or return one: the proxy may
/// hold credentials, so it has no `Debug`.
#[derive(PartialEq)]
pub struct Key {
    url: String,
    playlist_mode: &'static str,
    /// The yt-dlp cookie arguments, so the browser counts only with the hook on.
    cookies: Vec<String>,
    upstream_proxy: String,
}

impl Key {
    pub fn new(url: &str, playlist_mode: &'static str, settings: &Settings) -> Self {
        Self {
            url: url.to_string(),
            playlist_mode,
            cookies: crate::command_builders::build_browser_cookie_args(
                settings.hook_browser,
                &settings.browser_choice,
            ),
            upstream_proxy: settings.upstream_proxy.clone(),
        }
    }
}

struct Entry {
    key: Key,
    info: VideoInfo,
    stored_at: Instant,
    bytes: usize,
}

struct Cache {
    privacy_epoch: u64,
    /// Oldest first.
    entries: Vec<Entry>,
}

impl Cache {
    /// Drops what expired or predates the caller's privacy epoch. False for a
    /// caller whose epoch is already behind, which may neither read nor store.
    fn prune(&mut self, privacy_epoch: u64, now: Instant) -> bool {
        if privacy_epoch > self.privacy_epoch {
            self.entries.clear();
            self.privacy_epoch = privacy_epoch;
        }
        self.entries
            .retain(|entry| now.saturating_duration_since(entry.stored_at) < LIFETIME);
        privacy_epoch == self.privacy_epoch
    }
}

static CACHE: Mutex<Cache> = Mutex::new(Cache {
    privacy_epoch: 0,
    entries: Vec::new(),
});

fn lock() -> MutexGuard<'static, Cache> {
    CACHE
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// In E2E builds `{"advanceMs": n}` in `e2e-preview-cache-clock.json` in the
/// data directory moves this clock forward, so a spec can age entries.
fn now() -> Instant {
    #[cfg(feature = "e2e")]
    {
        let file = crate::app_state::data_dir().join("e2e-preview-cache-clock.json");
        if let Some(ahead) = std::fs::read(file)
            .ok()
            .and_then(|raw| serde_json::from_slice::<serde_json::Value>(&raw).ok())
            .and_then(|clock| clock["advanceMs"].as_u64())
        {
            return Instant::now() + Duration::from_millis(ahead);
        }
    }
    Instant::now()
}

fn held_bytes(key: &Key, info: &VideoInfo) -> usize {
    let optional = [
        &info.uploader,
        &info.thumbnail,
        &info.ext,
        &info.webpage_url,
    ];
    key.url.len()
        + key.upstream_proxy.len()
        + key.cookies.iter().map(String::len).sum::<usize>()
        + info.title.len()
        + optional
            .into_iter()
            .flatten()
            .map(String::len)
            .sum::<usize>()
}

pub fn get(key: &Key, privacy_epoch: u64) -> Option<VideoInfo> {
    let now = now();
    let mut cache = lock();
    if !cache.prune(privacy_epoch, now) {
        return None;
    }
    cache
        .entries
        .iter()
        .find(|entry| entry.key == *key)
        .map(|entry| entry.info.clone())
}

/// Stores a successful preview, evicting the oldest until both limits hold.
pub fn put(key: Key, privacy_epoch: u64, info: &VideoInfo) {
    let bytes = held_bytes(&key, info);
    let info = info.clone();
    let now = now();
    let mut cache = lock();
    if !cache.prune(privacy_epoch, now) {
        return;
    }
    // Before the size test, so a preview that grew too large leaves no old one.
    cache.entries.retain(|entry| entry.key != key);
    if bytes > MAX_BYTES {
        return;
    }
    cache.entries.push(Entry {
        key,
        info,
        stored_at: now,
        bytes,
    });
    while cache.entries.len() > MAX_ENTRIES
        || cache.entries.iter().map(|entry| entry.bytes).sum::<usize>() > MAX_BYTES
    {
        cache.entries.remove(0);
    }
}
