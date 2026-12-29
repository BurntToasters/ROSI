//! yt-dlp and FFmpeg argument builders plus the codec probe used to decide
//! stream copy vs re-encode during conversion.

use crate::constants::*;
use crate::types::{DownloadRequestOptions, Settings};
use std::path::Path;

#[derive(Clone, Debug, Default)]
pub struct SourceCodecs {
    pub video: Option<String>,
    pub audio: Option<String>,
    pub subtitles: Vec<String>,
    pub has_attached_pictures: bool,
    pub duration_seconds: Option<f64>,
    pub video_stream_count: usize,
    pub audio_stream_count: usize,
    pub other_stream_count: usize,
}

/// Require a complete ffprobe inventory before trusting the stream counts.
/// A valid JSON prefix or an omitted stream must not authorize source removal.
pub fn parse_codecs(json: &str) -> Result<SourceCodecs, String> {
    #[derive(serde::Deserialize)]
    struct Inventory {
        streams: Vec<Stream>,
        format: Format,
    }
    #[derive(serde::Deserialize)]
    struct Format {
        nb_streams: usize,
        duration: Option<String>,
    }
    #[derive(serde::Deserialize)]
    struct Stream {
        index: usize,
        codec_name: String,
        codec_type: String,
        disposition: Disposition,
    }
    #[derive(serde::Deserialize)]
    struct Disposition {
        attached_pic: u8,
    }

    let inventory: Inventory = serde_json::from_str(json)
        .map_err(|error| format!("Invalid ffprobe stream inventory: {error}"))?;
    if inventory.streams.is_empty() || inventory.format.nb_streams != inventory.streams.len() {
        return Err("Inconsistent ffprobe stream count.".into());
    }
    let mut codecs = SourceCodecs {
        duration_seconds: inventory
            .format
            .duration
            .and_then(|value| value.parse::<f64>().ok())
            .filter(|seconds| seconds.is_finite() && *seconds > 0.0),
        ..SourceCodecs::default()
    };
    for (index, stream) in inventory.streams.into_iter().enumerate() {
        if stream.index != index || stream.codec_name.is_empty() {
            return Err("Missing or incomplete ffprobe stream.".into());
        }
        if stream.disposition.attached_pic != 0 {
            codecs.has_attached_pictures = true;
            continue;
        }
        match stream.codec_type.as_str() {
            "video" => {
                codecs.video.get_or_insert(stream.codec_name);
                codecs.video_stream_count += 1;
            }
            "audio" => {
                codecs.audio.get_or_insert(stream.codec_name);
                codecs.audio_stream_count += 1;
            }
            "subtitle" => codecs.subtitles.push(stream.codec_name),
            _ => codecs.other_stream_count += 1,
        }
    }
    Ok(codecs)
}

const CONTAINER_COMPATIBLE_VIDEO: &[&str] = &["h264", "avc1", "hevc", "h265", "mpeg4"];
const MP4_COMPATIBLE_VIDEO: &[&str] = &["av1", "av01"];
const CONTAINER_COMPATIBLE_AUDIO: &[&str] = &["aac", "mp4a", "mp3", "ac3", "alac"];
const MP4_TEXT_SUBTITLES: &[&str] = &["subrip", "ass", "ssa", "webvtt", "mov_text"];

fn video_stream_copy_compatible(target_format: &str, codec: &str) -> bool {
    match target_format.to_ascii_lowercase().as_str() {
        "mp4" => {
            CONTAINER_COMPATIBLE_VIDEO.contains(&codec) || MP4_COMPATIBLE_VIDEO.contains(&codec)
        }
        "mov" => CONTAINER_COMPATIBLE_VIDEO.contains(&codec),
        _ => false,
    }
}

pub fn target_subtitle_codec(target_format: &str, source: &SourceCodecs) -> Option<&'static str> {
    let target = target_format.to_ascii_lowercase();
    if source.subtitles.is_empty() {
        return None;
    }
    if ["mp4", "m4v", "mov"].contains(&target.as_str())
        && source.subtitles.iter().all(|codec| {
            MP4_TEXT_SUBTITLES
                .iter()
                .any(|known| known.eq_ignore_ascii_case(codec))
        })
    {
        return Some("mov_text");
    }
    if target == "mkv" {
        return Some("copy");
    }
    None
}

/// Conversion currently maps primary media and supported captions, not artwork.
/// Keep a recoverable original whenever any source content would be omitted.
pub fn must_preserve_original(target: &str, source: &SourceCodecs, probe_complete: bool) -> bool {
    let audio_only = matches!(target.to_ascii_lowercase().as_str(), "mp3" | "m4a");
    !probe_complete
        || source.has_attached_pictures
        || source.audio_stream_count > 1
        || (!audio_only && source.video_stream_count > 1)
        || source.other_stream_count > 0
        || (!source.subtitles.is_empty() && target_subtitle_codec(target, source).is_none())
}

/// Validated browser-cookie arguments shared by downloads and read-only
/// discovery commands. Invalid persisted values fail closed to no cookies.
pub fn build_browser_cookie_args(hook_browser: bool, browser: &str) -> Vec<String> {
    let browser = browser.trim().to_lowercase();
    // The Flatpak sandbox cannot read browser profiles; the option would only
    // make every request fail.
    if hook_browser && allowed(ALLOWED_BROWSERS, &browser) && !crate::platform::flatpak() {
        vec!["--cookies-from-browser".into(), browser]
    } else {
        Vec::new()
    }
}

/// Where run.rosie.rosi.yml installs the Node.js runtime inside the Flatpak.
const FLATPAK_JS_RUNTIME_PATH: &str = "/app/lib/rosi/js-runtime/node";

/// Adds the bundled JavaScript runtime without disabling yt-dlp's defaults
/// (deno stays enabled). Only the Flatpak ships it, so other builds get
/// nothing; a missing or unrunnable file also gets nothing.
fn js_runtime_args_for(flatpak: bool, runtime: &Path) -> Vec<String> {
    if !flatpak || !is_runnable_file(runtime) {
        return Vec::new();
    }
    vec![
        "--js-runtimes".into(),
        format!("node:{}", runtime.display()),
    ]
}

fn is_runnable_file(path: &Path) -> bool {
    let Ok(metadata) = std::fs::metadata(path) else {
        return false;
    };
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        metadata.is_file() && metadata.permissions().mode() & 0o111 != 0
    }
    #[cfg(not(unix))]
    {
        metadata.is_file()
    }
}

/// Adds the exact Deno executable that detection accepted. yt-dlp otherwise
/// resolves a bare `deno` from PATH, which can pick an older installation that
/// precedes the supported one. Flatpak cannot run a host Deno, so its bundled
/// Node entry remains the only runtime added there.
fn deno_runtime_args_for(flatpak: bool) -> Vec<String> {
    if flatpak {
        return Vec::new();
    }
    crate::deno::runtime_path_for_command()
        .map(|path| vec!["--js-runtimes".into(), format!("deno:{}", path.display())])
        .unwrap_or_default()
}

/// Runtime flags shared by every yt-dlp operation. Configuration files and
/// plugin discovery are disabled so user-controlled downloader settings
/// cannot replace the attempt-owned proxy or add a network path around it.
pub fn build_ytdlp_runtime_args() -> Vec<String> {
    let mut args = vec![
        "--ignore-config".into(),
        "--no-plugin-dirs".into(),
        // HlsFD may bypass its selected native downloader and instantiate
        // FFmpegFD directly for unsupported manifests. Keep that external
        // downloader local-only; ordinary HLS stays on HlsFD and uses the
        // attempt proxy for its HTTP segment requests.
        "--downloader-args".into(),
        "ffmpeg:-protocol_whitelist file,pipe".into(),
        // Restrict configured yt-dlp postprocessor inputs, including both
        // sides of multi-format merges. The per-operation launcher also
        // covers yt-dlp's direct ffprobe subprocesses that bypass these args.
        "--postprocessor-args".into(),
        "ffmpeg_i:-protocol_whitelist file,pipe".into(),
        "--postprocessor-args".into(),
        "ffprobe_i:-protocol_whitelist file,pipe".into(),
        "--downloader".into(),
        "m3u8:native".into(),
        "--downloader".into(),
        "dash:native".into(),
    ];
    let flatpak = crate::platform::flatpak();
    args.extend(js_runtime_args_for(
        flatpak,
        Path::new(FLATPAK_JS_RUNTIME_PATH),
    ));
    args.extend(deno_runtime_args_for(flatpak));
    #[cfg(feature = "e2e")]
    {
        if ytdlp_e2e_ca_path().is_some() {
            args.extend(["--compat-options".into(), "no-certifi".into()]);
        }
        args
    }
    #[cfg(not(feature = "e2e"))]
    args
}

/// Test-only CA path for yt-dlp's Python SSLContext. The caller passes it as
/// `SSL_CERT_FILE` only to yt-dlp; app-owned FFmpeg/ffprobe keep a scrubbed env.
pub fn ytdlp_e2e_ca_path() -> Option<String> {
    #[cfg(feature = "e2e")]
    {
        std::env::var("ROSI_E2E_TLS_CA")
            .ok()
            .filter(|value| !value.trim().is_empty())
    }
    #[cfg(not(feature = "e2e"))]
    {
        None
    }
}

const OUTPUT_TEMPLATE: &str = "%(title).150B [%(id)s].%(ext)s";

const SAFE_FORMAT_PROTOCOLS: &str = "^(https?|m3u8|m3u8_native|http_dash_segments)$";

pub(crate) fn is_safe_format_protocol(protocol: &str) -> bool {
    matches!(
        protocol,
        "http" | "https" | "m3u8" | "m3u8_native" | "http_dash_segments"
    )
}

fn protocol_guarded_format(format: &str) -> String {
    format!("{format}[protocol~='{SAFE_FORMAT_PROTOCOLS}']")
}

fn protocol_guarded_video_only_format(format: &str) -> String {
    format!("{format}[acodec=?none][protocol~='{SAFE_FORMAT_PROTOCOLS}']")
}

fn protocol_guarded_muxed_format(format: &str) -> String {
    format!("{format}[vcodec!=none][acodec!=none][protocol~='{SAFE_FORMAT_PROTOCOLS}']")
}

fn default_video_format(best_quality: bool) -> String {
    if best_quality {
        format!(
            "bestvideo[protocol~='{SAFE_FORMAT_PROTOCOLS}']+bestaudio[protocol~='{SAFE_FORMAT_PROTOCOLS}']/best[protocol~='{SAFE_FORMAT_PROTOCOLS}']"
        )
    } else {
        // Keep the existing combined MP4/WebM/general order, then merge a
        // separate supported pair for sources without a combined rendition.
        format!(
            "best[ext=mp4][protocol~='{SAFE_FORMAT_PROTOCOLS}']/best[ext=webm][protocol~='{SAFE_FORMAT_PROTOCOLS}']/best[protocol~='{SAFE_FORMAT_PROTOCOLS}']/bestvideo[protocol~='{SAFE_FORMAT_PROTOCOLS}']+bestaudio[protocol~='{SAFE_FORMAT_PROTOCOLS}']"
        )
    }
}

pub fn build_ffmpeg_args(
    input: &Path,
    output: &Path,
    target_format: &str,
    video_encoder: &str,
    source: Option<&SourceCodecs>,
) -> Vec<String> {
    let input = input.to_string_lossy().into_owned();
    let output = output.to_string_lossy().into_owned();
    let lower = |value: &Option<String>| value.as_deref().map(str::to_lowercase);
    if target_format == "mp3" || target_format == "m4a" {
        let target_codec = if target_format == "mp3" {
            "libmp3lame"
        } else {
            "aac"
        };
        let source_audio = source.and_then(|codecs| lower(&codecs.audio));
        let can_copy = matches!(
            (target_format, source_audio.as_deref()),
            ("m4a", Some("aac" | "mp4a")) | ("mp3", Some("mp3"))
        );
        return [
            "-progress",
            "pipe:1",
            "-nostats",
            "-protocol_whitelist",
            "file,pipe",
            "-i",
            &input,
            "-map",
            "0:a:0?",
            "-vn",
            "-c:a",
            if can_copy { "copy" } else { target_codec },
            "-n",
            &output,
        ]
        .iter()
        .map(|arg| arg.to_string())
        .collect();
    }
    let source_video = source.and_then(|codecs| lower(&codecs.video));
    let source_audio = source.and_then(|codecs| lower(&codecs.audio));
    let video = match (source, source_video.as_deref()) {
        (Some(_), Some(codec)) if video_stream_copy_compatible(target_format, codec) => "copy",
        _ => video_encoder,
    };
    let audio = match (source, source_audio.as_deref()) {
        (Some(_), Some(codec)) if CONTAINER_COMPATIBLE_AUDIO.contains(&codec) => "copy",
        _ => "aac",
    };
    let mut args = vec![
        "-progress",
        "pipe:1",
        "-nostats",
        "-protocol_whitelist",
        "file,pipe",
        "-i",
        &input,
        "-map",
        "0:V:0?",
        "-map",
        "0:a:0?",
        "-c:v",
        video,
        "-c:a",
        audio,
    ]
    .into_iter()
    .map(str::to_string)
    .collect::<Vec<_>>();
    let apple_container =
        ["mp4", "m4v", "mov"].contains(&target_format.to_ascii_lowercase().as_str());
    if video == "copy"
        && apple_container
        && matches!(source_video.as_deref(), Some("hevc" | "h265"))
    {
        // Apple players open HEVC in MP4/MOV only with the hvc1 tag.
        args.extend(["-tag:v".to_string(), "hvc1".to_string()]);
    }
    if video == "libx264" {
        // 10-bit or 4:4:4 sources would otherwise yield High 10/4:4:4 H.264,
        // which most phones, TVs and QuickTime cannot play.
        args.extend(["-pix_fmt".to_string(), "yuv420p".to_string()]);
    }
    if let Some(codec) = source.and_then(|source| target_subtitle_codec(target_format, source)) {
        if let Some(source) = source {
            for index in 0..source.subtitles.len() {
                args.extend(["-map".to_string(), format!("0:s:{index}?")]);
            }
        }
        args.extend(["-c:s".to_string(), codec.to_string()]);
    }
    if ["mp4", "m4v", "mov"].contains(&target_format.to_ascii_lowercase().as_str()) {
        args.extend(["-movflags".to_string(), "+faststart".to_string()]);
    }
    args.extend(["-n".to_string(), output]);
    args
}

pub struct YtdlpArgsInput<'a> {
    pub download_dir: &'a Path,
    pub url: &'a str,
    pub settings: &'a Settings,
    pub options: &'a DownloadRequestOptions,
    pub ffmpeg_location: Option<&'a str>,
    pub path_output_file: Option<&'a Path>,
}

fn insert_before_url(args: &mut Vec<String>, items: &[&str]) {
    let index = args
        .iter()
        .position(|arg| arg == "--")
        .unwrap_or(args.len().saturating_sub(1));
    for (offset, item) in items.iter().enumerate() {
        args.insert(index + offset, item.to_string());
    }
}

// --no-playlist chooses a video when the URL also names a list. A pure
// collection can still expand, so reject its first entry before downloading.
fn current_video_args() -> Vec<String> {
    [
        "--no-playlist",
        "--playlist-items",
        "1",
        "--break-match-filters",
        "!playlist_index",
    ]
    .into_iter()
    .map(String::from)
    .collect()
}

fn playlist_args(options: &DownloadRequestOptions) -> Vec<String> {
    let Some(selection) = &options.playlist else {
        return current_video_args();
    };
    match selection.mode.as_str() {
        "all" => vec!["--yes-playlist".into()],
        "range" => match (selection.start, selection.end) {
            (Some(start), Some(end))
                if start >= 1 && end >= start && end <= MAX_PLAYLIST_ITEM_INDEX =>
            {
                vec![
                    "--yes-playlist".into(),
                    "--playlist-items".into(),
                    format!("{start}-{end}"),
                ]
            }
            _ => current_video_args(),
        },
        _ => current_video_args(),
    }
}

pub fn build_ytdlp_args(input: YtdlpArgsInput<'_>) -> (Vec<String>, Vec<String>) {
    let YtdlpArgsInput {
        download_dir,
        url,
        settings,
        options,
        ffmpeg_location,
        path_output_file,
    } = input;
    let profile = options
        .profile
        .clone()
        .or_else(|| Some(settings.download_mode.as_str().to_string()));
    let mut best_quality = settings.best_quality;
    let mut audio_only = settings.audio_only;
    match profile.as_deref() {
        Some("best-video") => {
            best_quality = true;
            audio_only = false;
        }
        Some("audio") => {
            best_quality = false;
            audio_only = true;
        }
        Some("compatible" | "custom") => {
            best_quality = false;
            audio_only = false;
        }
        _ => {}
    }
    if let Some(value) = options.best_quality {
        best_quality = value;
    }
    if let Some(value) = options.audio_only {
        audio_only = value;
    }

    let mut args = build_ytdlp_runtime_args();
    args.extend([
        "--no-overwrites".into(),
        "-P".into(),
        download_dir.to_string_lossy().into_owned(),
        // yt-dlp's default template, with the title capped in bytes. Long
        // (especially CJK) titles otherwise exceed the 255-byte name limit on
        // Linux and macOS, and push paths past MAX_PATH on Windows once the
        // private staging folder is added.
        "-o".into(),
        OUTPUT_TEMPLATE.into(),
    ]);
    args.extend(playlist_args(options));
    args.extend(
        [
            "--print",
            "after_move:filepath",
            // Resolve the actual selection before progress. Compatible can
            // fall back to a pair and Best Video can fall back to one file.
            "--print",
            "before_dl:rosi-split:%(requested_formats.1.format_id&1|0)s",
            "--newline",
            "--progress",
            "--progress-delta",
            "1",
            "--progress-template",
            // Without `|null` a missing `info.playlist_index` prints a bare `NA`,
            // which is not JSON; `null` keeps the line parseable outside a playlist.
            r#"download:{"progress": %(progress)j, "playlist_index": %(info.playlist_index|null)j}"#,
            "--progress-template",
            r#"postprocess:{"progress": %(progress)j, "playlist_index": %(info.playlist_index|null)j}"#,
            "-f",
            "",
            "--",
            url,
        ]
        .iter()
        .map(|arg| arg.to_string()),
    );
    let default_format = default_video_format(best_quality);
    let format_index = args.iter().position(|arg| arg == "-f").unwrap_or(0);
    args[format_index + 1] = default_format;
    let mut status = Vec::new();

    if let Some(path) = path_output_file {
        // yt-dlp treats this file argument as an output template, so a literal
        // `%` (for example in a folder named `100%`) must be escaped.
        let path = path.to_string_lossy().replace('%', "%%");
        insert_before_url(
            &mut args,
            &["--print-to-file", "after_move:filepath", &path],
        );
    }
    if let Some(location) = ffmpeg_location {
        insert_before_url(&mut args, &["--ffmpeg-location", location]);
    }

    let format_index = args.iter().position(|arg| arg == "-f").unwrap_or(0);
    let video = options
        .video_format
        .as_deref()
        .filter(|id| is_format_id(id));
    let audio = options
        .audio_format
        .as_deref()
        .filter(|id| is_format_id(id));
    match (video, audio) {
        (Some(video), Some(audio)) => {
            // A beta.3 preset or queued request can pair a muxed (audio+video)
            // format with a separate audio ID. The video-only guard makes that
            // pair unavailable, so the last alternative accepts only a video
            // format known to carry both streams and uses it on its own. A
            // video-only ID never falls back to a silent audio-less download,
            // and every branch keeps the transport guard.
            args[format_index + 1] = format!(
                "{}+{}/{}",
                protocol_guarded_video_only_format(video),
                protocol_guarded_format(audio),
                protocol_guarded_muxed_format(video)
            );
            status.push(format!("📹 Using formats: video={video}, audio={audio}"));
            status.push(format!(
                "📹 If video format {video} already includes audio, it is used on its own."
            ));
        }
        (Some(video), None) => {
            args[format_index + 1] = protocol_guarded_format(video);
            status.push(format!("📹 Using video format: {video}"));
        }
        (None, Some(audio)) => {
            args[format_index + 1] = protocol_guarded_format(audio);
            status.push(format!("🎵 Using audio format: {audio}"));
        }
        (None, None) => {}
    }

    if audio_only && video.is_none() {
        // An explicit audio format ID already set the selector above. Otherwise
        // some direct media URLs expose a single combined format instead of a
        // separate `bestaudio` entry: prefer the audio-only stream when it
        // exists, then fall back to the guarded combined stream so FFmpeg can
        // extract audio from either shape. Extraction runs in both cases.
        if audio.is_none() {
            args[format_index + 1] = format!(
                "{}/{}",
                protocol_guarded_format("bestaudio"),
                protocol_guarded_format("best")
            );
        }
        let requested = options
            .audio_output_format
            .as_deref()
            .unwrap_or(&settings.audio_format);
        let output_format = if allowed(ALLOWED_AUDIO_FORMATS, requested) {
            requested
        } else {
            "mp3"
        };
        insert_before_url(
            &mut args,
            &[
                "-x",
                "--audio-format",
                output_format,
                "--audio-quality",
                "0",
            ],
        );
        status.push(format!(
            "🎵 Audio-only mode enabled ({})",
            output_format.to_uppercase()
        ));
    }

    let hook_browser = options.hook_browser.unwrap_or(settings.hook_browser);
    let browser = options
        .browser_choice
        .as_deref()
        .unwrap_or(&settings.browser_choice)
        .to_string();
    let cookie_args = build_browser_cookie_args(hook_browser, &browser);
    if !cookie_args.is_empty() {
        insert_before_url(
            &mut args,
            &cookie_args.iter().map(String::as_str).collect::<Vec<_>>(),
        );
    }

    if options.write_subtitles.unwrap_or(settings.write_subtitles) {
        let requested = options
            .subtitle_langs
            .as_deref()
            .unwrap_or(&settings.subtitle_langs);
        let langs = if is_subtitle_langs(requested) {
            requested
        } else {
            "en"
        };
        // `all` and patterns also match YouTube chat replay, which is not a
        // caption and can be far larger than the video.
        let without_chat = format!("{langs},-live_chat");
        let selected = if langs
            .split(',')
            .any(|part| part == "all" || part.contains(['.', '*']))
        {
            &without_chat
        } else {
            langs
        };
        insert_before_url(
            &mut args,
            &["--write-subs", "--embed-subs", "--sub-langs", selected],
        );
        status.push(format!("💬 Subtitles enabled ({langs})"));
    }
    if options.embed_thumbnail.unwrap_or(settings.embed_thumbnail) {
        insert_before_url(&mut args, &["--embed-thumbnail"]);
        status.push("🖼️ Embedding thumbnail".into());
    }
    if options.embed_metadata.unwrap_or(settings.embed_metadata) {
        insert_before_url(&mut args, &["--embed-metadata"]);
        status.push("🏷️ Embedding metadata".into());
    }
    if options
        .sponsorblock_remove
        .unwrap_or(settings.sponsorblock_remove)
    {
        insert_before_url(&mut args, &["--sponsorblock-remove", "default"]);
        status.push("⏭️ SponsorBlock: removing segments".into());
    }
    (args, status)
}

#[cfg(test)]
mod audit4_tests {
    use super::*;
    #[test]
    fn retain_artwork_and_captions_without_retaining_ordinary_audio() {
        let artwork = parse_codecs(
            r#"{"format":{"nb_streams":2},"streams":[
            {"index":0,"codec_type":"audio","codec_name":"aac","disposition":{"attached_pic":0}},
            {"index":1,"codec_type":"video","codec_name":"mjpeg","disposition":{"attached_pic":1}}
        ]}"#,
        )
        .unwrap();
        assert_eq!(artwork.video, None);
        assert!(must_preserve_original("mp3", &artwork, true));
        let ordinary = parse_codecs(
            r#"{"format":{"nb_streams":1},"streams":[
            {"index":0,"codec_type":"audio","codec_name":"aac","disposition":{"attached_pic":0}}
        ]}"#,
        )
        .unwrap();
        assert!(!must_preserve_original("mp3", &ordinary, true));
        assert!(must_preserve_original("mp3", &ordinary, false));
        let captions = parse_codecs(r#"{"format":{"nb_streams":2},"streams":[
            {"index":0,"codec_type":"video","codec_name":"h264","disposition":{"attached_pic":0}},
            {"index":1,"codec_type":"subtitle","codec_name":"subrip","disposition":{"attached_pic":0}}
        ]}"#).unwrap();
        assert!(must_preserve_original("mp3", &captions, true));
        assert!(!must_preserve_original("mp4", &captions, true));
    }

    fn runtime_scratch(name: &str) -> std::path::PathBuf {
        let dir =
            std::env::temp_dir().join(format!("rosi-js-runtime-{}-{name}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("create scratch dir");
        dir
    }

    fn write_runtime(path: &std::path::Path, mode: u32) {
        std::fs::write(path, b"#!/bin/sh\n").expect("write runtime");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(path, std::fs::Permissions::from_mode(mode))
                .expect("chmod runtime");
        }
        #[cfg(not(unix))]
        let _ = mode;
    }

    #[test]
    fn js_runtime_flag_only_for_flatpak_with_executable_regular_file() {
        let dir = runtime_scratch("present");
        let runtime = dir.join("node");
        write_runtime(&runtime, 0o755);
        let args = js_runtime_args_for(true, &runtime);
        assert_eq!(
            args,
            vec![
                "--js-runtimes".to_string(),
                format!("node:{}", runtime.display()),
            ]
        );
        // Deno and the other default runtimes stay enabled, so nothing may
        // disable them or name another runtime.
        assert!(args
            .iter()
            .all(|arg| !arg.contains("deno") && !arg.contains("no-js-runtimes")));
        assert!(js_runtime_args_for(false, &runtime).is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn js_runtime_flag_is_absent_when_runtime_is_missing_or_not_a_file() {
        let dir = runtime_scratch("missing");
        assert!(js_runtime_args_for(true, &dir.join("node")).is_empty());
        assert!(js_runtime_args_for(true, &dir).is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn js_runtime_flag_is_absent_when_runtime_is_not_executable() {
        let dir = runtime_scratch("not-exec");
        let runtime = dir.join("node");
        write_runtime(&runtime, 0o644);
        assert!(js_runtime_args_for(true, &runtime).is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn js_runtime_path_with_spaces_is_one_unquoted_argument() {
        let dir = runtime_scratch("with space");
        let runtime = dir.join("node bin");
        write_runtime(&runtime, 0o755);
        let args = js_runtime_args_for(true, &runtime);
        assert_eq!(args.len(), 2);
        assert_eq!(args[1], format!("node:{}", runtime.display()));
        assert!(!args[1].contains('"') && !args[1].contains('\''));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn flatpak_runtime_constant_matches_manifest_install_target() {
        assert_eq!(FLATPAK_JS_RUNTIME_PATH, "/app/lib/rosi/js-runtime/node");
    }
}
