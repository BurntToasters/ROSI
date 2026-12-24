//! yt-dlp format listing (`-F`) and metadata previews (`--dump-single-json`).

use crate::constants::*;
use crate::download_options::browser_choice_for_platform;
use crate::ipc::{
    self, FalliblePayload, IpcError, IpcResult, INTERNAL_ERROR, INVALID_URL, NOT_AVAILABLE,
    VALIDATION_ERROR,
};
use crate::process_util::{TrackedError, TrackedReservation, TrackedSlot};
use crate::types::{FormatEntry, FormatList, StreamKind, VideoInfo};
use crate::validation::{is_safe_http_url, is_syntactically_safe_http_url};
use serde_json::{Map, Value};

static FORMATS: TrackedSlot = TrackedSlot::new();
static VIDEO_INFO: TrackedSlot = TrackedSlot::new();

// Messages sent to the renderer for each lookup. Cancellation and timeouts are
// carried by FetchError variants, never recognized from message text.
const FORMAT_FETCH_CANCELLED: &str = "Format fetch cancelled.";
/// Built from `FORMAT_FETCH_TIMEOUT` so the stated duration cannot drift.
fn format_fetch_timed_out() -> String {
    format!(
        "Format fetch timed out after {}. The server may be slow or unresponsive.",
        duration_phrase(FORMAT_FETCH_TIMEOUT)
    )
}
const VIDEO_INFO_CANCELLED: &str = "Video info request cancelled.";
const VIDEO_INFO_TIMED_OUT: &str =
    "Video info request timed out. The server may be slow or unresponsive.";

/// Why a metadata lookup failed. Only `Cancelled` maps to NOT_AVAILABLE.
#[derive(Debug)]
enum FetchError {
    Cancelled(&'static str),
    TimedOut(String),
    Other(String),
}

impl From<String> for FetchError {
    fn from(message: String) -> Self {
        Self::Other(message)
    }
}

/// Most stderr bytes an error message carries.
const MAX_ERROR_TAIL_BYTES: usize = 4096;

/// The end of yt-dlp's stderr, where the error text is, with the proxy URL
/// hidden. When cut, it starts on a line boundary.
fn stderr_tail(stderr: &str, proxy_url: &str) -> String {
    let text = if proxy_url.is_empty() {
        stderr.trim().to_string()
    } else {
        stderr
            .replace(proxy_url, "<ephemeral proxy credentials>")
            .trim()
            .to_string()
    };
    if text.len() <= MAX_ERROR_TAIL_BYTES {
        return text;
    }
    let mut cut = text.len() - MAX_ERROR_TAIL_BYTES;
    while !text.is_char_boundary(cut) {
        cut += 1;
    }
    let tail = &text[cut..];
    let tail = tail.split_once('\n').map_or(tail, |(_, rest)| rest);
    format!("...{tail}")
}

/// Cookie choice a format listing or preview uses in place of the saved
/// settings. The renderer sends the choice the next download would resolve. An
/// absent field keeps the saved value, and no field means the saved settings.
#[derive(Clone, Debug, Default)]
pub struct CookieChoice {
    pub hook_browser: Option<bool>,
    pub browser_choice: Option<String>,
}

impl CookieChoice {
    fn cookie_args(&self, settings: &crate::types::Settings) -> Vec<String> {
        let hook_browser = self.hook_browser.unwrap_or(settings.hook_browser);
        let browser = self
            .browser_choice
            .as_deref()
            .unwrap_or(&settings.browser_choice);
        crate::command_builders::build_browser_cookie_args(hook_browser, browser)
    }
}

fn cookie_choice_from_args(
    hook_browser: Option<FalliblePayload<bool>>,
    browser_choice: Option<FalliblePayload<String>>,
) -> Result<CookieChoice, IpcError> {
    let hook_browser = match hook_browser {
        None => None,
        Some(value) => {
            Some(value.into_typed(VALIDATION_ERROR, "hookBrowser must be true or false.")?)
        }
    };
    let browser_choice = match browser_choice {
        None => None,
        Some(value) => Some(browser_choice_for_platform(
            &value.into_typed(VALIDATION_ERROR, "browserChoice must be a string.")?,
        )),
    };
    Ok(CookieChoice {
        hook_browser,
        browser_choice,
    })
}

/// E2E builds with `ROSI_E2E_YTDLP_ARGS_LOG` set append each yt-dlp argument
/// list to that file as one JSON line, with the proxy value redacted, and then
/// stop before yt-dlp starts. Specs read the file to check the cookie arguments
/// without a browser profile. Returns the message to report, or None when
/// capture is off.
#[cfg(feature = "e2e")]
fn e2e_capture_ytdlp_args(command: &str, args: &[String]) -> Option<String> {
    use std::io::Write;
    let path = std::env::var_os("ROSI_E2E_YTDLP_ARGS_LOG").filter(|value| !value.is_empty())?;
    let mut redacted: Vec<&str> = Vec::with_capacity(args.len());
    let mut hide_next = false;
    for argument in args {
        if hide_next {
            redacted.push("<redacted>");
            hide_next = false;
            continue;
        }
        hide_next = argument == "--proxy";
        redacted.push(argument.as_str());
    }
    let line = serde_json::json!({ "command": command, "args": redacted }).to_string();
    let written = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&path)
        .and_then(|mut file| writeln!(file, "{line}"));
    Some(match written {
        Ok(()) => format!("E2E capture recorded the {command} yt-dlp arguments."),
        Err(error) => format!(
            "E2E capture could not write {}: {error}",
            path.to_string_lossy()
        ),
    })
}

fn pick_string(value: Option<&Value>) -> Option<String> {
    value
        .and_then(Value::as_str)
        .filter(|text| !text.trim().is_empty())
        .map(str::to_string)
}

fn pick_number(value: Option<&Value>) -> Option<f64> {
    value
        .and_then(Value::as_f64)
        .filter(|number| number.is_finite())
}

fn pick_web_url(value: Option<&Value>) -> Option<String> {
    value
        .and_then(Value::as_str)
        .filter(|url| is_syntactically_safe_http_url(url))
        .map(str::to_string)
}

pub fn parse_video_info(json: &str, entry_limit: usize) -> Option<VideoInfo> {
    let parsed: Value = serde_json::from_str(json).ok()?;
    let data: &Map<String, Value> = parsed.as_object()?;
    let entries = data.get("entries").and_then(Value::as_array);
    let is_playlist =
        data.get("_type").and_then(Value::as_str) == Some("playlist") || entries.is_some();

    let mut thumbnail = pick_web_url(data.get("thumbnail"));
    if thumbnail.is_none() {
        thumbnail = data
            .get("thumbnails")
            .and_then(Value::as_array)
            .and_then(|list| list.last())
            .and_then(|last| pick_web_url(last.get("url")));
    }
    if thumbnail.is_none() {
        thumbnail = entries
            .and_then(|list| list.first())
            .and_then(|first| pick_web_url(first.get("thumbnail")));
    }
    let title = pick_string(data.get("title"))
        .or_else(|| pick_string(data.get("fulltitle")))
        .unwrap_or_else(|| if is_playlist { "Playlist" } else { "Untitled" }.to_string());
    // Prefer the extractor's own total; only count entries when the listing
    // was not truncated by the preview limit.
    let reported_count = pick_number(data.get("playlist_count"));
    let truncated = entries.is_some_and(|list| list.len() >= entry_limit);
    let playlist_count =
        reported_count.or_else(|| entries.filter(|_| !truncated).map(|list| list.len() as f64));
    Some(VideoInfo {
        title,
        uploader: pick_string(data.get("uploader"))
            .or_else(|| pick_string(data.get("channel")))
            .or_else(|| pick_string(data.get("creator"))),
        duration_seconds: pick_number(data.get("duration")),
        thumbnail,
        ext: pick_string(data.get("ext")),
        view_count: pick_number(data.get("view_count")),
        is_playlist,
        playlist_count,
        webpage_url: pick_web_url(data.get("webpage_url")),
    })
}

enum CodecMetadata {
    Missing,
    NoStream,
    Codec(String),
}

fn codec_metadata(value: Option<&Value>) -> CodecMetadata {
    let Some(codec) = value.and_then(Value::as_str).map(str::trim) else {
        return CodecMetadata::Missing;
    };
    if codec.is_empty() {
        CodecMetadata::Missing
    } else if codec.eq_ignore_ascii_case("none") {
        CodecMetadata::NoStream
    } else {
        CodecMetadata::Codec(codec.to_string())
    }
}

fn codec_name(metadata: &CodecMetadata) -> Option<String> {
    match metadata {
        CodecMetadata::Codec(codec) => Some(codec.clone()),
        CodecMetadata::Missing | CodecMetadata::NoStream => None,
    }
}

fn pick_file_size(value: Option<&Value>) -> Option<u64> {
    value.and_then(|value| {
        value.as_u64().or_else(|| {
            value
                .as_f64()
                .filter(|size| size.is_finite() && *size >= 0.0 && *size <= u64::MAX as f64)
                .map(|size| size.round() as u64)
        })
    })
}

fn pick_resolution(data: &Map<String, Value>) -> Option<String> {
    pick_string(data.get("resolution"))
        .filter(|resolution| {
            !resolution.eq_ignore_ascii_case("unknown")
                && !resolution.eq_ignore_ascii_case("audio only")
        })
        .or_else(|| {
            let width = data.get("width").and_then(Value::as_u64)?;
            let height = data.get("height").and_then(Value::as_u64)?;
            (width > 0 && height > 0).then(|| format!("{width}x{height}"))
        })
}

fn is_non_media_format(data: &Map<String, Value>) -> bool {
    let ext = pick_string(data.get("ext"));
    let note = pick_string(data.get("format_note"));
    ext.is_some_and(|ext| ext.eq_ignore_ascii_case("mhtml"))
        || note.is_some_and(|note| {
            let note = note.to_ascii_lowercase();
            note.contains("storyboard")
                || note.contains("images only")
                || note.contains("image only")
        })
}

fn fallback_stream_kind(data: &Map<String, Value>) -> Option<StreamKind> {
    let ext = pick_string(data.get("ext"))?.to_ascii_lowercase();
    match ext.as_str() {
        "aac" | "ac3" | "alac" | "eac3" | "flac" | "m4a" | "m4b" | "mp3" | "opus" | "wav"
        | "wma" => Some(StreamKind::Audio),
        "3gp" | "avi" | "flv" | "m2ts" | "m4v" | "mkv" | "mov" | "mp4" | "mpd" | "m3u8" | "mts"
        | "mxf" | "ts" | "vob" | "webm" | "wmv" => Some(StreamKind::AudioVideo),
        _ => None,
    }
}

fn parse_format_entry(value: &Value) -> Option<FormatEntry> {
    let data = value.as_object()?;
    let format_id = pick_string(data.get("format_id"))?;
    let protocol = pick_string(data.get("protocol"))?;
    if !is_format_id(&format_id)
        || !crate::command_builders::is_safe_format_protocol(&protocol)
        || is_non_media_format(data)
    {
        return None;
    }
    let vcodec_metadata = codec_metadata(data.get("vcodec"));
    let acodec_metadata = codec_metadata(data.get("acodec"));
    let vcodec = codec_name(&vcodec_metadata);
    let acodec = codec_name(&acodec_metadata);
    let stream_kind = match (&vcodec_metadata, &acodec_metadata) {
        (CodecMetadata::Codec(_), CodecMetadata::Codec(_)) => StreamKind::AudioVideo,
        (CodecMetadata::Codec(_), CodecMetadata::NoStream | CodecMetadata::Missing)
        | (CodecMetadata::Missing | CodecMetadata::NoStream, CodecMetadata::Codec(_)) => {
            if vcodec.is_some() {
                StreamKind::Video
            } else {
                StreamKind::Audio
            }
        }
        (CodecMetadata::NoStream, CodecMetadata::NoStream) => return None,
        (CodecMetadata::NoStream, CodecMetadata::Missing) => StreamKind::Audio,
        (CodecMetadata::Missing, CodecMetadata::NoStream) => StreamKind::Video,
        (CodecMetadata::Missing, CodecMetadata::Missing) => fallback_stream_kind(data)?,
    };
    let mut entry = FormatEntry {
        format_id,
        stream_kind,
        vcodec,
        acodec,
        resolution: pick_resolution(data),
        fps: pick_number(data.get("fps")).filter(|fps| *fps > 0.0),
        file_size_bytes: pick_file_size(data.get("filesize")),
        estimated_size_bytes: pick_file_size(data.get("filesize_approx")),
        display_label: String::new(),
    };
    entry.display_label = display_label(&entry);
    Some(entry)
}

const BYTE_UNITS: [&str; 6] = ["B", "KB", "MB", "GB", "TB", "PB"];

/// JavaScript `Number(value.toFixed(2))` followed by `String()`, for a finite
/// value. `toFixed` rounds the exact binary value half up, away from zero;
/// Rust's `{:.2}` rounds exact ties to even, so the rounding is done here on
/// the exact decimal expansion.
fn js_fixed_two(value: f64) -> String {
    let exact = format!("{:.80}", value.abs());
    let (whole, fraction) = exact.split_once('.').unwrap_or((exact.as_str(), ""));
    let mut digits: Vec<u8> = whole
        .bytes()
        .chain(fraction.bytes().take(2))
        .map(|byte| byte - b'0')
        .collect();
    if fraction
        .as_bytes()
        .get(2)
        .is_some_and(|digit| *digit >= b'5')
    {
        let mut carry = 1u8;
        for digit in digits.iter_mut().rev() {
            let sum = *digit + carry;
            *digit = sum % 10;
            carry = sum / 10;
            if carry == 0 {
                break;
            }
        }
        if carry > 0 {
            digits.insert(0, carry);
        }
    }
    let cents = digits.split_off(digits.len() - 2);
    let whole: String = digits
        .iter()
        .map(|digit| char::from(b'0' + digit))
        .collect();
    let whole = whole.trim_start_matches('0');
    let whole = if whole.is_empty() { "0" } else { whole };
    let is_zero = whole == "0" && cents == [0, 0];
    let mut out = String::new();
    if value < 0.0 && !is_zero {
        out.push('-');
    }
    out.push_str(whole);
    match cents[..] {
        [0, 0] => {}
        [tens, 0] => out.push_str(&format!(".{tens}")),
        [tens, ones] => out.push_str(&format!(".{tens}{ones}")),
        _ => {}
    }
    out
}

/// Byte count as `formatBytes` shows it: largest 1024-based unit, capped at PB.
fn byte_size_label(bytes: u64) -> String {
    if bytes == 0 {
        return "0 B".into();
    }
    let value = bytes as f64;
    let index = (value.ln() / 1024f64.ln())
        .floor()
        .min((BYTE_UNITS.len() - 1) as f64) as usize;
    let scaled = value / ((1u64 << (10 * index)) as f64);
    format!("{} {}", js_fixed_two(scaled), BYTE_UNITS[index])
}

/// Frame rate as the old renderer printed it: integers plain, others to two decimals.
fn fps_label(fps: f64) -> String {
    if fps.fract() == 0.0 {
        format!("{fps:.0}")
    } else {
        js_fixed_two(fps)
    }
}

/// Option text for a format picker. Reads only structured fields, in the order
/// `ID`, resolution, fps, codecs, stream kind, size, matching the renderer rules
/// this replaced.
fn display_label(entry: &FormatEntry) -> String {
    let mut label = format!("ID: {}", entry.format_id);
    if let Some(resolution) = entry
        .resolution
        .as_deref()
        .filter(|resolution| !resolution.is_empty())
    {
        label.push(' ');
        label.push_str(resolution);
    }
    if let Some(fps) = entry.fps.filter(|fps| fps.is_finite()) {
        label.push(' ');
        label.push_str(&fps_label(fps));
        label.push_str("fps");
    }
    let codecs: Vec<&str> = [entry.vcodec.as_deref(), entry.acodec.as_deref()]
        .into_iter()
        .flatten()
        .filter(|codec| !codec.is_empty())
        .collect();
    if !codecs.is_empty() {
        label.push_str(" (");
        label.push_str(&codecs.join(" + "));
        label.push(')');
    }
    if entry.stream_kind == StreamKind::AudioVideo {
        label.push_str(" (video + audio)");
    }
    if let Some(bytes) = entry.file_size_bytes {
        label.push(' ');
        label.push_str(&byte_size_label(bytes));
    } else if let Some(bytes) = entry.estimated_size_bytes {
        label.push_str(" ~");
        label.push_str(&byte_size_label(bytes));
    }
    label
}

pub fn parse_format_list(json: &str) -> Result<FormatList, String> {
    let parsed: Value =
        serde_json::from_str(json).map_err(|_| "Could not parse format metadata.".to_string())?;
    let data = parsed
        .as_object()
        .ok_or_else(|| "Could not parse format metadata.".to_string())?;
    if data.get("_type").and_then(Value::as_str) == Some("playlist")
        || data.get("entries").and_then(Value::as_array).is_some()
    {
        return Err(
            "Format lookup needs a single video URL. Open a specific playlist item and try again."
                .into(),
        );
    }
    let formats = data
        .get("formats")
        .and_then(Value::as_array)
        .ok_or_else(|| "Could not parse format metadata.".to_string())?;
    Ok(FormatList {
        formats: formats.iter().filter_map(parse_format_entry).collect(),
    })
}

/// Deterministic transport metadata for the existing format-picker E2E suite.
/// The special query is reachable only in E2E builds and avoids contacting a
/// format URL whose protocol is intentionally unsupported.
#[cfg(feature = "e2e")]
fn e2e_protocol_fixture(url: &str) -> Option<&'static str> {
    let parsed = url::Url::parse(url).ok()?;
    let requested = parsed
        .query_pairs()
        .any(|(key, value)| key == "rosi-e2e-protocol-fixture" && value == "1");
    requested.then_some(
        r#"{"formats":[
          {"format_id":"137","protocol":"https","ext":"mp4","vcodec":"h264","acodec":"none","height":720},
          {"format_id":"140","protocol":"http_dash_segments","ext":"m4a","vcodec":"none","acodec":"aac"},
          {"format_id":"18","protocol":"m3u8_native","ext":"mp4","vcodec":"h264","acodec":"aac","height":360},
          {"format_id":"999","protocol":"rtmp","ext":"flv","vcodec":"h264","acodec":"none","height":720},
          {"format_id":"1000","protocol":"file","ext":"mp4","vcodec":"h264","acodec":"none","height":720},
          {"format_id":"1001","protocol":" HTTPS ","ext":"mp4","vcodec":"h264","acodec":"none","height":720}
        ]}"#,
    )
}

fn resolve_playlist_mode(url: &str, requested: Option<&str>) -> &'static str {
    match requested {
        Some("all") => return "all",
        Some("current") => return "current",
        _ => {}
    }
    let Ok(parsed) = url::Url::parse(url) else {
        return "current";
    };
    let has_list = parsed.query_pairs().any(|(key, _)| key == "list");
    let path = parsed.path().to_lowercase();
    let is_playlist_path = path.ends_with("/playlist") || path.contains("/playlist/");
    if has_list || is_playlist_path {
        "all"
    } else {
        "current"
    }
}

fn insert_common_args(
    args: &mut Vec<String>,
    settings: &crate::types::Settings,
    cookies: &CookieChoice,
    guard: &crate::network_security::NetworkSecurityGuard,
    ffmpeg_guard: &crate::ffmpeg_guard::FfmpegToolGuard,
) {
    let index = args
        .iter()
        .position(|argument| argument == "--")
        .unwrap_or(args.len());
    let mut common = crate::command_builders::build_ytdlp_runtime_args();
    common.extend(cookies.cookie_args(settings));
    common.extend(["--proxy".into(), guard.proxy_url().to_string()]);
    common.extend([
        "--ffmpeg-location".into(),
        ffmpeg_guard.location().to_string_lossy().into_owned(),
    ]);
    args.splice(index..index, common);
}

fn ytdlp_command(args: Vec<String>) -> std::process::Command {
    let certificate = crate::command_builders::ytdlp_e2e_ca_path();
    let extra_env = certificate
        .as_deref()
        .map(|certificate| vec![("SSL_CERT_FILE", certificate)])
        .unwrap_or_default();
    crate::process_util::command(crate::sidecars::ytdlp_path(), &args, &extra_env, true)
}

/// Settings for a request that will reach the network. A missing file keeps
/// the documented defaults; an unreadable or damaged file fails closed so the
/// request never runs with a direct connection the user did not choose.
fn network_settings(
    reservation: &TrackedReservation<'_>,
    cancelled: &'static str,
) -> Result<crate::types::Settings, FetchError> {
    match crate::settings::load_for_network() {
        Ok(settings) => Ok(settings),
        Err(_) if reservation.is_cancelled() => Err(FetchError::Cancelled(cancelled)),
        Err(error) => Err(FetchError::Other(error)),
    }
}

fn tracked_error(
    error: TrackedError,
    cancelled: &'static str,
    timed_out: impl Into<String>,
) -> FetchError {
    match error {
        TrackedError::Cancelled => FetchError::Cancelled(cancelled),
        TrackedError::TimedOut => FetchError::TimedOut(timed_out.into()),
        TrackedError::Spawn(error) => FetchError::Other(format!("Failed to start yt-dlp: {error}")),
    }
}

/// The only place a lookup failure becomes an IPC error.
fn ipc_error<T: serde::Serialize>(error: FetchError) -> IpcResult<T> {
    let (code, message) = match error {
        FetchError::Cancelled(message) => (NOT_AVAILABLE, message.to_string()),
        FetchError::TimedOut(message) => (INTERNAL_ERROR, message),
        FetchError::Other(message) => (INTERNAL_ERROR, message),
    };
    ipc::err(code, message)
}

fn fetch_formats(
    url: String,
    cookies: CookieChoice,
    reservation: TrackedReservation<'static>,
) -> Result<FormatList, FetchError> {
    if reservation.is_cancelled() {
        return Err(FetchError::Cancelled(FORMAT_FETCH_CANCELLED));
    }
    #[cfg(feature = "e2e")]
    if let Some(json) = e2e_protocol_fixture(&url) {
        return parse_format_list(json).map_err(FetchError::Other);
    }
    let ytdlp = crate::sidecars::ytdlp_path();
    if reservation.is_cancelled() {
        return Err(FetchError::Cancelled(FORMAT_FETCH_CANCELLED));
    }
    if !ytdlp.exists() {
        return Err(format!("yt-dlp binary not found at {}", ytdlp.display()).into());
    }
    let settings = network_settings(&reservation, FORMAT_FETCH_CANCELLED)?;
    let guard = crate::network_security::NetworkSecurityGuard::start_with_cancel_signal(
        reservation.cancellation_flag(),
        &settings.upstream_proxy,
    )
    .map_err(|error| {
        if reservation.is_cancelled() {
            FetchError::Cancelled(FORMAT_FETCH_CANCELLED)
        } else {
            FetchError::Other(error)
        }
    })?;
    if reservation.is_cancelled() {
        return Err(FetchError::Cancelled(FORMAT_FETCH_CANCELLED));
    }
    let ffmpeg_guard = crate::ffmpeg_guard::FfmpegToolGuard::create(Some(&settings.ffmpeg_path))
        .map_err(|error| {
            if reservation.is_cancelled() {
                FetchError::Cancelled(FORMAT_FETCH_CANCELLED)
            } else {
                FetchError::Other(error)
            }
        })?;
    if reservation.is_cancelled() {
        return Err(FetchError::Cancelled(FORMAT_FETCH_CANCELLED));
    }
    let mut args = vec![
        "--dump-single-json".into(),
        "--no-playlist".into(),
        "--no-warnings".into(),
        "--skip-download".into(),
        "--".into(),
        url,
    ];
    insert_common_args(&mut args, &settings, &cookies, &guard, &ffmpeg_guard);
    #[cfg(feature = "e2e")]
    {
        if let Some(message) = e2e_capture_ytdlp_args("get_formats", &args) {
            return Err(message.into());
        }
    }
    let command = ytdlp_command(args);
    match FORMATS.run_reserved_with(
        reservation,
        command,
        FORMAT_FETCH_TIMEOUT,
        // Same cap as video info, so both lookups accept the same metadata.
        MAX_OUTPUT_BUFFER * 20,
        MAX_ERROR_BUFFER,
        |output| {
            if output.code == Some(0) {
                if output.stdout_truncated {
                    return Err(
                        "Format metadata is larger than 10 MB and could not be read.".into(),
                    );
                }
                parse_format_list(&output.stdout)
            } else {
                Err(format!(
                    "yt-dlp exited with code {}.\n{}",
                    output
                        .code
                        .map_or("null".to_string(), |code| code.to_string()),
                    stderr_tail(&output.stderr, guard.proxy_url())
                ))
            }
        },
    ) {
        Ok(result) => result.map_err(FetchError::Other),
        Err(error) => Err(tracked_error(
            error,
            FORMAT_FETCH_CANCELLED,
            format_fetch_timed_out(),
        )),
    }
}

fn fetch_video_info(
    url: String,
    playlist_mode: Option<String>,
    cookies: CookieChoice,
    reservation: TrackedReservation<'static>,
) -> Result<VideoInfo, FetchError> {
    if reservation.is_cancelled() {
        return Err(FetchError::Cancelled(VIDEO_INFO_CANCELLED));
    }
    let ytdlp = crate::sidecars::ytdlp_path();
    if reservation.is_cancelled() {
        return Err(FetchError::Cancelled(VIDEO_INFO_CANCELLED));
    }
    if !ytdlp.exists() {
        return Err(format!("yt-dlp binary not found at {}", ytdlp.display()).into());
    }
    let mode = resolve_playlist_mode(&url, playlist_mode.as_deref());
    let cancellation = reservation.cancellation_flag();
    let settings = network_settings(&reservation, VIDEO_INFO_CANCELLED)?;
    let guard = crate::network_security::NetworkSecurityGuard::start_with_cancel_signal(
        cancellation.clone(),
        &settings.upstream_proxy,
    )
    .map_err(|error| {
        if reservation.is_cancelled() {
            FetchError::Cancelled(VIDEO_INFO_CANCELLED)
        } else {
            FetchError::Other(error)
        }
    })?;
    if reservation.is_cancelled() {
        return Err(FetchError::Cancelled(VIDEO_INFO_CANCELLED));
    }
    let ffmpeg_guard = crate::ffmpeg_guard::FfmpegToolGuard::create(Some(&settings.ffmpeg_path))
        .map_err(|error| {
            if reservation.is_cancelled() {
                FetchError::Cancelled(VIDEO_INFO_CANCELLED)
            } else {
                FetchError::Other(error)
            }
        })?;
    if reservation.is_cancelled() {
        return Err(FetchError::Cancelled(VIDEO_INFO_CANCELLED));
    }
    let mut args = vec!["--dump-single-json".to_string()];
    if mode == "all" {
        args.extend([
            "--yes-playlist".to_string(),
            "--flat-playlist".to_string(),
            "--playlist-end".to_string(),
            PLAYLIST_PREVIEW_ENTRY_LIMIT.to_string(),
        ]);
    } else {
        args.push("--no-playlist".to_string());
    }
    args.extend([
        "--no-warnings".to_string(),
        "--skip-download".to_string(),
        "--".to_string(),
        url,
    ]);
    insert_common_args(&mut args, &settings, &cookies, &guard, &ffmpeg_guard);
    #[cfg(feature = "e2e")]
    {
        if let Some(message) = e2e_capture_ytdlp_args("get_video_info", &args) {
            return Err(message.into());
        }
    }
    match VIDEO_INFO.run_reserved_with(
        reservation,
        ytdlp_command(args),
        FORMAT_FETCH_TIMEOUT,
        MAX_OUTPUT_BUFFER * 20,
        MAX_ERROR_BUFFER,
        |output| {
            if *cancellation.borrow() {
                return Err(FetchError::Cancelled(VIDEO_INFO_CANCELLED));
            }
            if output.code == Some(0) && output.stdout_truncated {
                return Err(FetchError::Other(
                    "Video information is larger than 10 MB and could not be read.".into(),
                ));
            }
            if output.code != Some(0) {
                return Err(FetchError::Other(format!(
                    "yt-dlp exited with code {}.\n{}",
                    output
                        .code
                        .map_or("null".to_string(), |code| code.to_string()),
                    stderr_tail(&output.stderr, guard.proxy_url())
                )));
            }
            let mut info = parse_video_info(&output.stdout, PLAYLIST_PREVIEW_ENTRY_LIMIT)
                .ok_or_else(|| FetchError::Other("Could not parse video information.".into()))?;
            if let Some(thumbnail_url) = info.thumbnail.as_deref() {
                // This metadata worker is itself a Tokio blocking task. Drive
                // the async thumbnail client from a plain scoped thread so it
                // does not nest another runtime on the worker. The shared
                // guard still closes its proxy sockets when cancelled.
                info.thumbnail = std::thread::scope(|scope| {
                    scope
                        .spawn(|| {
                            crate::network_security::fetch_thumbnail_data_url(&guard, thumbnail_url)
                        })
                        .join()
                        .unwrap_or_default()
                });
            }
            Ok(info)
        },
    ) {
        Ok(result) => result,
        Err(error) => Err(tracked_error(
            error,
            VIDEO_INFO_CANCELLED,
            VIDEO_INFO_TIMED_OUT,
        )),
    }
}

/// `playlistMode` as the renderer sends it: `current`, `all`, or absent/`null`.
#[derive(Clone, Copy, Debug, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum PlaylistPreviewMode {
    Current,
    All,
}

impl PlaylistPreviewMode {
    fn as_str(self) -> &'static str {
        match self {
            Self::Current => "current",
            Self::All => "all",
        }
    }
}

#[tauri::command]
pub async fn get_formats(
    url: FalliblePayload<String>,
    hook_browser: Option<FalliblePayload<bool>>,
    browser_choice: Option<FalliblePayload<String>>,
) -> IpcResult<FormatList> {
    // Reserving can end the previous lookup's process tree, which waits.
    let Ok(reservation) = tauri::async_runtime::spawn_blocking(|| FORMATS.reserve()).await else {
        return ipc::err(INTERNAL_ERROR, "Format lookup could not start.");
    };
    let Some(url) = url
        .into_typed(INVALID_URL, "Invalid URL provided.")
        .ok()
        .filter(|url| is_safe_http_url(url))
    else {
        return ipc::err(INVALID_URL, "Invalid URL provided.");
    };
    let cookies = match cookie_choice_from_args(hook_browser, browser_choice) {
        Ok(cookies) => cookies,
        Err(error) => return ipc::from_error(error),
    };
    match tauri::async_runtime::spawn_blocking(move || fetch_formats(url, cookies, reservation))
        .await
    {
        Ok(Ok(formats)) => ipc::ok(formats),
        Ok(Err(error)) => ipc_error(error),
        Err(error) => ipc::err(INTERNAL_ERROR, error.to_string()),
    }
}

#[tauri::command]
pub async fn cancel_formats() {
    // Cancelling terminates the lookup's process tree.
    let _ = tauri::async_runtime::spawn_blocking(|| FORMATS.cancel()).await;
}

#[tauri::command]
pub async fn get_video_info(
    url: FalliblePayload<String>,
    playlist_mode: Option<FalliblePayload<PlaylistPreviewMode>>,
    hook_browser: Option<FalliblePayload<bool>>,
    browser_choice: Option<FalliblePayload<String>>,
) -> IpcResult<VideoInfo> {
    let Ok(reservation) = tauri::async_runtime::spawn_blocking(|| VIDEO_INFO.reserve()).await
    else {
        return ipc::err(INTERNAL_ERROR, "Video info lookup could not start.");
    };
    let Some(url) = url
        .into_typed(INVALID_URL, "Invalid URL provided.")
        .ok()
        .filter(|url| is_safe_http_url(url))
        .map(|url| url.trim().to_string())
    else {
        return ipc::err(INVALID_URL, "Invalid URL provided.");
    };
    let playlist_mode = match playlist_mode {
        None => None,
        Some(mode) => match mode.into_typed(
            VALIDATION_ERROR,
            "Playlist preview mode must be current or all.",
        ) {
            Ok(mode) => Some(mode.as_str().to_string()),
            Err(error) => return ipc::from_error(error),
        },
    };
    let cookies = match cookie_choice_from_args(hook_browser, browser_choice) {
        Ok(cookies) => cookies,
        Err(error) => return ipc::from_error(error),
    };
    match tauri::async_runtime::spawn_blocking(move || {
        fetch_video_info(url, playlist_mode, cookies, reservation)
    })
    .await
    {
        Ok(Ok(info)) => ipc::ok(info),
        Ok(Err(error)) => ipc_error(error),
        Err(error) => ipc::err(INTERNAL_ERROR, error.to_string()),
    }
}

#[tauri::command]
pub async fn cancel_video_info() {
    let _ = tauri::async_runtime::spawn_blocking(|| VIDEO_INFO.cancel()).await;
}

pub fn cancel_all() {
    FORMATS.cancel();
    VIDEO_INFO.cancel();
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ipc_json(error: FetchError) -> Value {
        serde_json::to_value(ipc_error::<()>(error)).expect("serialize IPC result")
    }

    #[test]
    fn cancelled_requests_map_to_not_available_with_operation_message() {
        let formats = ipc_json(FetchError::Cancelled(FORMAT_FETCH_CANCELLED));
        assert_eq!(formats["error"]["code"], "NOT_AVAILABLE");
        assert_eq!(formats["error"]["message"], "Format fetch cancelled.");

        let info = ipc_json(FetchError::Cancelled(VIDEO_INFO_CANCELLED));
        assert_eq!(info["error"]["code"], "NOT_AVAILABLE");
        assert_eq!(info["error"]["message"], "Video info request cancelled.");
    }

    #[test]
    fn timeouts_map_to_internal_error_with_their_message() {
        let value = ipc_json(FetchError::TimedOut(VIDEO_INFO_TIMED_OUT.to_string()));
        assert_eq!(value["error"]["code"], "INTERNAL_ERROR");
        assert_eq!(
            value["error"]["message"],
            "Video info request timed out. The server may be slow or unresponsive."
        );
    }

    #[test]
    fn other_errors_stay_internal_even_when_text_mentions_cancel() {
        let value = ipc_json(FetchError::Other("Format fetch cancelled.".into()));
        assert_eq!(value["error"]["code"], "INTERNAL_ERROR");
        assert_eq!(value["error"]["message"], "Format fetch cancelled.");
    }

    #[test]
    fn tracked_cancel_and_timeout_map_to_operation_messages() {
        let cancelled = tracked_error(
            TrackedError::Cancelled,
            VIDEO_INFO_CANCELLED,
            VIDEO_INFO_TIMED_OUT,
        );
        match cancelled {
            FetchError::Cancelled(message) => assert_eq!(message, VIDEO_INFO_CANCELLED),
            _ => panic!("cancel must map to Cancelled"),
        }

        let timed_out = tracked_error(
            TrackedError::TimedOut,
            FORMAT_FETCH_CANCELLED,
            format_fetch_timed_out(),
        );
        match timed_out {
            FetchError::TimedOut(message) => assert_eq!(message, format_fetch_timed_out()),
            _ => panic!("timeout must map to TimedOut"),
        }
    }

    #[test]
    fn tracked_spawn_failure_is_other_with_start_message() {
        let spawn = tracked_error(
            TrackedError::Spawn("permission denied".into()),
            FORMAT_FETCH_CANCELLED,
            format_fetch_timed_out(),
        );
        let FetchError::Other(message) = spawn else {
            panic!("spawn failure must be an Other error");
        };
        assert_eq!(message, "Failed to start yt-dlp: permission denied");
    }
}
