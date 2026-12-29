//! The facts the activity panel draws, one row per record. No sentences: the
//! renderer words them.

use crate::types::{ActivityClass, ActivityErrorKind, ActivityRow, DownloadCompletion, Outcome};
use std::collections::HashSet;

pub(super) fn rows(entries: &[DownloadCompletion]) -> Vec<ActivityRow> {
    entries.iter().map(row).collect()
}

fn row(entry: &DownloadCompletion) -> ActivityRow {
    let failed: &[String] = entry.failed_paths.as_deref().unwrap_or_default();
    // A failed entry's retained original is listed as an output and as a
    // failure, so it counts once, as failed.
    let mut seen: HashSet<&str> = failed.iter().map(String::as_str).collect();
    let saved: Vec<&str> = entry
        .output_paths
        .iter()
        .flatten()
        .chain(&entry.output_path)
        .map(String::as_str)
        .filter(|path| seen.insert(path))
        .collect();
    let saved_count = entry.saved_count.unwrap_or(saved.len());
    let failed_count = entry.failed_count;
    let class = match entry.outcome {
        Outcome::Success => ActivityClass::Success,
        Outcome::Cancelled => ActivityClass::Cancelled,
        Outcome::Failed
            if saved_count > 0
                && (entry.partial_playlist == Some(true)
                    || failed_count.is_some_and(|n| n > 0)) =>
        {
            ActivityClass::Partial
        }
        Outcome::Failed => ActivityClass::Failed,
    };
    let offers_reveal = entry.outcome == Outcome::Success
        || entry
            .output_paths
            .as_ref()
            .is_some_and(|paths| !paths.is_empty());
    let reveal_path = offers_reveal
        .then(|| {
            entry
                .output_path
                .as_deref()
                .filter(|path| saved.contains(path))
                .or_else(|| saved.first().copied())
                .map(str::to_string)
        })
        .flatten();
    let parsed = url::Url::parse(&entry.url).ok();
    let host = parsed
        .as_ref()
        .and_then(|url| url.host_str())
        .unwrap_or_default();
    let title = entry
        .filename
        .clone()
        .filter(|name| !name.is_empty())
        .or_else(|| parsed.as_ref().and_then(last_segment))
        .or_else(|| (!host.is_empty()).then(|| host.to_string()))
        .unwrap_or_else(|| entry.url.clone());
    let present = |value: &Option<String>| value.clone().filter(|value| !value.is_empty());
    let error = present(&entry.error);
    ActivityRow {
        id: entry.id.clone(),
        class,
        // The title already shows the host when it is the only identifier.
        host: (!host.is_empty() && host != title).then(|| host.to_string()),
        title,
        profile: entry.profile.clone(),
        preset_name: present(&entry.preset_name),
        size_bytes: entry.size_bytes,
        saved_count,
        failed_count,
        reveal_path,
        url: entry.url.clone(),
        error_kind: error.as_deref().and_then(error_kind),
        playlist_refused: crate::downloader::playlist_refused(error.as_deref()),
        error,
        completed_at: entry.completed_at,
        // Every stored record keeps its complete request.
        can_replay: true,
    }
}

/// Last non-empty path segment, decoded when possible. Query and hash are never used.
fn last_segment(url: &url::Url) -> Option<String> {
    let last = url.path().split('/').rfind(|segment| !segment.is_empty())?;
    Some(percent_decoded(last).unwrap_or_else(|| last.to_string()))
}

/// `None` for a malformed escape or for bytes that are not UTF-8.
fn percent_decoded(text: &str) -> Option<String> {
    let mut parts = text.split('%');
    let mut out = parts.next()?.as_bytes().to_vec();
    for part in parts {
        let hex = part
            .get(..2)
            .filter(|hex| hex.bytes().all(|byte| byte.is_ascii_hexdigit()))?;
        out.push(u8::from_str_radix(hex, 16).ok()?);
        out.extend_from_slice(&part.as_bytes()[2..]);
    }
    String::from_utf8(out).ok()
}

fn is_word(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || byte == b'_'
}

/// The text after each `word` that starts on a word boundary.
fn after_word<'a>(text: &'a str, word: &'a str) -> impl Iterator<Item = &'a str> {
    text.match_indices(word)
        .filter(|(start, _)| *start == 0 || !is_word(text.as_bytes()[start - 1]))
        .map(move |(start, _)| &text[start + word.len()..])
}

fn ends_word(rest: &str) -> bool {
    !rest.bytes().next().is_some_and(is_word)
}

/// An HTTP status counts only in yt-dlp's form ("HTTP Error 403", "HTTPError 403").
fn has_http_status(lower: &str, code: &str) -> bool {
    after_word(lower, "http").any(|rest| {
        let rest = rest.trim_start();
        let rest = rest.strip_prefix("error").unwrap_or(rest).trim_start();
        rest.strip_prefix(code).is_some_and(ends_word)
    })
}

/// The four common failures the panel words for itself.
fn error_kind(error: &str) -> Option<ActivityErrorKind> {
    let lower = error.to_ascii_lowercase();
    if has_http_status(&lower, "403") {
        Some(ActivityErrorKind::Forbidden)
    } else if has_http_status(&lower, "404") {
        Some(ActivityErrorKind::NotFound)
    } else if has_http_status(&lower, "429") {
        Some(ActivityErrorKind::RateLimited)
    } else if after_word(&lower, "unsupported url").any(ends_word) {
        Some(ActivityErrorKind::UnsupportedUrl)
    } else {
        None
    }
}
