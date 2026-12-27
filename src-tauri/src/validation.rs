//! Security boundary for everything the webview sends: URL safety (no private
//! or loopback targets), download/file path allow-lists, and strict payload
//! validation for download requests, settings patches, and queue operations.

use crate::constants::*;
use crate::ip_policy::{is_public_ipv4, is_public_ipv6};
use crate::ipc::{
    FalliblePayload, Field, IpcError, JsonObject, RawDownloadRequest, RawPlaylist, INVALID_PATH,
    INVALID_URL, VALIDATION_ERROR,
};
use crate::types::{
    DockTab, DownloadPreset, DownloadProfile, DownloadRequestOptions, GpuType, PlaylistSelection,
    QueueReorderInput, RejectedSetting, Settings, SettingsChanges, SettingsPatchInput, Theme,
    UpdateChannel,
};
use serde::Deserialize;
use serde_json::Value;
use std::net::Ipv4Addr;
use std::path::{Component, Path, PathBuf};

// ---------------------------------------------------------------------------
// URLs

/// inet_aton-style IPv4 parsing (hex/octal/shorthand), matching how resolvers
/// may interpret a hostname that the URL parser left as a domain.
fn canonical_ipv4(host: &str) -> Option<Ipv4Addr> {
    if host.is_empty()
        || !host
            .chars()
            .all(|c| c.is_ascii_hexdigit() || c == '.' || c == 'x' || c == 'X')
    {
        return None;
    }
    let parts: Vec<&str> = host.split('.').collect();
    if parts.len() > 4 {
        return None;
    }
    let mut numbers = Vec::with_capacity(parts.len());
    for part in &parts {
        let lower = part.to_ascii_lowercase();
        let value = if let Some(hex) = lower.strip_prefix("0x") {
            u64::from_str_radix(hex, 16).ok()?
        } else if lower.len() > 1 && lower.starts_with('0') {
            u64::from_str_radix(&lower[1..], 8).ok()?
        } else if !lower.is_empty() && lower.bytes().all(|b| b.is_ascii_digit()) {
            lower.parse::<u64>().ok()?
        } else {
            return None;
        };
        numbers.push(value);
    }
    let (last, head) = numbers.split_last()?;
    if head.iter().any(|value| *value > 0xff) {
        return None;
    }
    let max_last = match numbers.len() {
        1 => 0xffff_ffff,
        2 => 0xff_ffff,
        3 => 0xffff,
        _ => 0xff,
    };
    if *last > max_last {
        return None;
    }
    let mut value: u64 = 0;
    for (index, part) in head.iter().enumerate() {
        value |= part << (24 - 8 * index);
    }
    value += last;
    Some(Ipv4Addr::from(value as u32))
}

fn is_rebinding_hostname(host: &str) -> bool {
    [
        ".nip.io",
        ".sslip.io",
        ".localtest.me",
        ".lvh.me",
        ".xip.io",
    ]
    .iter()
    .any(|suffix| host.ends_with(suffix) || host == &suffix[1..])
}

pub fn is_private_or_local_host(host: &url::Host<&str>) -> bool {
    match host {
        url::Host::Ipv4(ip) => !is_public_ipv4(*ip),
        url::Host::Ipv6(ip) => !is_public_ipv6(*ip),
        url::Host::Domain(domain) => {
            let host = domain.trim().trim_end_matches('.').to_ascii_lowercase();
            host.is_empty()
                || host == "localhost"
                || host.ends_with(".localhost")
                || is_rebinding_hostname(&host)
                || canonical_ipv4(&host).is_some_and(|ip| !is_public_ipv4(ip))
        }
    }
}

#[cfg(feature = "e2e")]
fn e2e_allows_loopback(host: &url::Host<&str>) -> bool {
    std::env::var("ROSI_E2E_ALLOW_LOOPBACK").as_deref() == Ok("1")
        && matches!(host, url::Host::Ipv4(ip) if ip.is_loopback())
}

#[cfg(not(feature = "e2e"))]
fn e2e_allows_loopback(_host: &url::Host<&str>) -> bool {
    false
}

fn parse_web_url(value: &str) -> Option<url::Url> {
    let trimmed = value.trim();
    if trimmed.is_empty() {
        return None;
    }
    let url = url::Url::parse(trimmed).ok()?;
    matches!(url.scheme(), "http" | "https").then_some(url)
}

/// Checks stable URL syntax and literal-host policy without consulting DNS.
/// Persistence and metadata parsing use this so temporary resolver failures
/// cannot erase user data or unparse otherwise valid extractor output.
pub fn is_syntactically_safe_http_url(value: &str) -> bool {
    let Some(url) = parse_web_url(value) else {
        return false;
    };
    if !url.username().is_empty() || url.password().is_some() {
        return false;
    }
    let Some(host) = url.host() else {
        return false;
    };
    e2e_allows_loopback(&host) || !is_private_or_local_host(&host)
}

/// Accepts a syntactically safe internal HTTP(S) URL. DNS is deliberately
/// deferred until a cancellable operation is reserved and the pinned proxy is
/// ready to connect to the exact vetted address set.
pub fn is_safe_http_url(value: &str) -> bool {
    is_syntactically_safe_http_url(value)
}

/// Validates DNS answers immediately before handing a URL to the system
/// browser/opener. ROSI cannot control DNS resolution or redirects performed
/// after the external application receives the URL; internal preview, formats,
/// and downloads use the pinned `network_security` proxy instead.
pub fn is_safe_external_url(value: &str) -> bool {
    let trimmed = value.trim();
    if trimmed.is_empty() {
        return false;
    }
    let Ok(url) = url::Url::parse(trimmed) else {
        return false;
    };
    match url.scheme() {
        "mailto" | "ms-windows-store" => true,
        "http" | "https" => {
            url.host()
                .is_some_and(|host| !is_private_or_local_host(&host))
                && crate::network_security::is_public_http_destination(trimmed, false)
        }
        _ => false,
    }
}

/// Canonical queue URL: a safe http(s) URL without its fragment.
pub fn normalize_queue_url(value: &str) -> Option<String> {
    if !is_syntactically_safe_http_url(value) {
        return None;
    }
    let mut url = url::Url::parse(value.trim()).ok()?;
    url.set_fragment(None);
    Some(url.to_string())
}

/// Link form for diagnostics: no credentials, and any query or fragment is
/// replaced by a marker, since it can carry a signed token.
pub(crate) fn redact_url_for_diagnostics(raw: &str) -> String {
    let Ok(mut parsed) = url::Url::parse(raw.trim()) else {
        return redact_unparsed_url(raw);
    };
    let has_query = parsed.query().is_some();
    let has_fragment = parsed.fragment().is_some();
    let _ = parsed.set_username("");
    let _ = parsed.set_password(None);
    parsed.set_query(None);
    parsed.set_fragment(None);
    let mut redacted = parsed.to_string();
    if has_query {
        redacted.push_str("?<redacted>");
    }
    if has_fragment {
        redacted.push_str("#<redacted>");
    }
    redacted
}

/// A string that does not parse is not partially decoded; its whole token is
/// replaced so no credentials or signed fragment can survive.
fn redact_unparsed_url(_raw: &str) -> String {
    "<redacted-url>".to_string()
}

fn starts_with_http_scheme(text: &str) -> bool {
    ["https://", "http://"].iter().any(|scheme| {
        text.get(..scheme.len())
            .is_some_and(|head| head.eq_ignore_ascii_case(scheme))
    })
}

/// A token ends at whitespace, quotes, or angle brackets. An apostrophe is part
/// of the credential, path, query, or fragment unless it opens the next link.
fn url_token_stop_index(text: &str) -> Option<usize> {
    text.char_indices().find_map(|(index, character)| {
        let stop = character.is_whitespace()
            || matches!(character, '"' | '<' | '>')
            || (character == '\''
                && starts_with_http_scheme(&text[index + character.len_utf8()..]));
        stop.then_some(index)
    })
}

/// End of an http(s) token, including already-redacted marker suffixes so
/// redacting the same text twice cannot add a second marker.
fn url_token_end(tail: &str) -> usize {
    const MARKER: &str = "<redacted>";
    let mut end = url_token_stop_index(tail).unwrap_or(tail.len());
    loop {
        let rest = &tail[end..];
        let last = tail[..end].chars().next_back();
        if rest.starts_with(MARKER) && matches!(last, Some('?' | '#')) {
            end += MARKER.len();
        } else if rest.starts_with("?<redacted>") || rest.starts_with("#<redacted>") {
            end += 1 + MARKER.len();
        } else {
            break;
        }
    }
    url_token_stop_index(&tail[end..]).map_or(tail.len(), |index| end + index)
}

/// Redacts each http(s) link in free text; trailing `)`, `]`, `}`, `,`, `.`,
/// `;`, and a closing `'` stay outside.
pub(crate) fn redact_urls_in_text(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(start) = rest
        .char_indices()
        .find(|(index, _)| starts_with_http_scheme(&rest[*index..]))
        .map(|(index, _)| index)
    {
        out.push_str(&rest[..start]);
        let tail = &rest[start..];
        let token =
            tail[..url_token_end(tail)].trim_end_matches([')', ']', '}', ',', '.', ';', '\'']);
        out.push_str(&redact_url_for_diagnostics(token));
        // The token is at least "http://", so this always advances.
        rest = &tail[token.len()..];
    }
    out.push_str(rest);
    out
}

// ---------------------------------------------------------------------------
// Paths

#[cfg(any(target_os = "linux", all(target_os = "macos", feature = "e2e")))]
mod flatpak;

pub fn is_absolute_path(value: &str) -> bool {
    // Only the host's own path syntax can be absolute. In particular, Unix
    // would otherwise resolve a Windows export relative to the launch folder.
    Path::new(value).is_absolute()
}

pub(crate) fn requires_folder_grant() -> bool {
    #[cfg(any(target_os = "linux", all(target_os = "macos", feature = "e2e")))]
    return flatpak::active();
    #[cfg(not(any(target_os = "linux", all(target_os = "macos", feature = "e2e"))))]
    false
}

/// Lexical `path.resolve`: absolute, with `.` and `..` segments removed.
pub fn resolve_path(value: impl AsRef<Path>) -> PathBuf {
    let value = value.as_ref();
    let absolute = if value.is_absolute() {
        value.to_path_buf()
    } else {
        std::env::current_dir()
            .unwrap_or_else(|_| PathBuf::from("/"))
            .join(value)
    };
    let mut normalized = PathBuf::new();
    for component in absolute.components() {
        match component {
            Component::Prefix(_) | Component::RootDir | Component::Normal(_) => {
                normalized.push(component.as_os_str())
            }
            Component::CurDir => {}
            Component::ParentDir => {
                let at_root = normalized.parent().is_none();
                if !at_root {
                    normalized.pop();
                }
            }
        }
    }
    normalized
}

fn comparable(path: &Path) -> PathBuf {
    if cfg!(any(windows, target_os = "macos")) {
        PathBuf::from(path.to_string_lossy().to_lowercase())
    } else {
        path.to_path_buf()
    }
}

pub fn is_path_within(candidate: &Path, base: &Path) -> bool {
    comparable(&resolve_path(candidate)).starts_with(comparable(&resolve_path(base)))
}

/// Lexical rules plus, on Unix, the same rules for the real (symlink-resolved)
/// location of the deepest existing ancestor. This stops aliases such as
/// `/Volumes/Macintosh HD/...` or a link in the home folder from reaching
/// system folders.
fn is_allowed_download_base(resolved: &Path) -> bool {
    #[cfg(any(target_os = "linux", all(target_os = "macos", feature = "e2e")))]
    if flatpak::active() {
        return flatpak::granted(resolved, true);
    }
    if !is_allowed_download_base_lexical(resolved) {
        return false;
    }
    #[cfg(unix)]
    {
        let mut existing = resolved;
        while !existing.exists() {
            match existing.parent() {
                Some(parent) => existing = parent,
                None => return true,
            }
        }
        if let Ok(real) = existing.canonicalize() {
            return is_allowed_download_base_lexical(&real)
                || canonical_bases()
                    .iter()
                    .any(|base| is_path_within(&real, base));
        }
    }
    // An admin share of this machine (\\localhost\C$\...) is a local path. Its
    // real location is checked too, so 8.3 short names and junctions under the
    // share cannot name a system folder.
    #[cfg(windows)]
    if let Some(local) = local_admin_share_path(resolved) {
        let real_local = real_path_of_existing_ancestor(&local).unwrap_or_else(|| local.clone());
        if [&local, &real_local].into_iter().any(|candidate| {
            is_within_windows_system_dirs(candidate) && !is_within_real_home(candidate)
        }) {
            return false;
        }
    }
    // Resolve short names, junctions and trailing dots through the nearest
    // existing ancestor, then compare with the real system folders.
    #[cfg(windows)]
    if let Some(real) = real_path_of_existing_ancestor(resolved) {
        if is_within_windows_system_dirs(&real) && !is_within_real_home(&real) {
            return false;
        }
    }
    true
}

/// Canonical path of the deepest existing ancestor, without the verbatim prefix.
/// Network locations are not probed: a share cannot hold this machine's system
/// folders, and probing an offline one blocks settings loads for a long time.
#[cfg(windows)]
fn real_path_of_existing_ancestor(path: &Path) -> Option<PathBuf> {
    if is_network_location(path) {
        return None;
    }
    let mut existing = path;
    while !existing.exists() {
        existing = existing.parent()?;
    }
    existing.canonicalize().ok().map(strip_verbatim_prefix)
}

/// UNC paths, and drive letters mapped to a network share. Device paths
/// (`\\?\C:\`, `\\.\C:\`) are local.
#[cfg(windows)]
pub(crate) fn is_network_location(path: &Path) -> bool {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Storage::FileSystem::GetDriveTypeW;
    // DRIVE_REMOTE from Win32_System_WindowsProgramming, which ROSI does not enable.
    const DRIVE_REMOTE: u32 = 4;
    let text = path.to_string_lossy().replace('/', r"\");
    let local = text
        .strip_prefix(r"\\?\")
        .or_else(|| text.strip_prefix(r"\\.\"))
        .unwrap_or(&text);
    if local.starts_with(r"\\")
        || local
            .get(..4)
            .is_some_and(|head| head.eq_ignore_ascii_case(r"UNC\"))
    {
        return true;
    }
    let bytes = local.as_bytes();
    if bytes.len() < 2 || bytes[1] != b':' || !bytes[0].is_ascii_alphabetic() {
        return false;
    }
    let root: Vec<u16> = std::ffi::OsStr::new(&format!(r"{}:\", bytes[0] as char))
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    // SAFETY: `root` is a NUL-terminated UTF-16 string that outlives the call.
    unsafe { GetDriveTypeW(root.as_ptr()) == DRIVE_REMOTE }
}

/// Other platforms have no UNC or remote drive letters to refuse.
#[cfg(not(windows))]
pub(crate) fn is_network_location(_path: &Path) -> bool {
    false
}

/// `\\localhost\C$\rest` (or any 127.x.x.x address, ::1, or this computer's
/// name) as `C:\rest`, and `\\localhost\ADMIN$\rest` as `%SystemRoot%\rest`.
/// The `\\.\UNC\` and `\\?\UNC\` forms are accepted too. Other UNC paths
/// return None.
#[cfg(windows)]
fn local_admin_share_path(path: &Path) -> Option<PathBuf> {
    use windows_sys::Win32::UI::Shell::FOLDERID_Windows;
    let text = path.to_string_lossy().replace('/', r"\");
    let unc = [r"\\?\UNC\", r"\\.\UNC\"]
        .iter()
        .find_map(|prefix| strip_prefix_ignore_ascii_case(&text, prefix))
        .or_else(|| text.strip_prefix(r"\\"))?;
    let mut parts = unc.splitn(3, '\\');
    let host_text = parts.next()?;
    let share = parts.next()?;
    let rest = parts.next().unwrap_or("");
    // `localhost.` and `COMPUTER.` name the same machine as the bare name.
    let host = host_text.trim_end_matches('.');
    let computer = std::env::var("COMPUTERNAME").unwrap_or_default();
    let is_local_host = host_text == "."
        || ["localhost", "127.0.0.1", "::1", "[::1]"]
            .iter()
            .any(|name| host.eq_ignore_ascii_case(name))
        || host
            .parse::<Ipv4Addr>()
            .is_ok_and(|address| address.is_loopback())
        || (!computer.is_empty() && host.eq_ignore_ascii_case(computer.trim_end_matches('.')));
    if !is_local_host {
        return None;
    }
    if share.eq_ignore_ascii_case("ADMIN$") {
        return Some(known_folder_path(&FOLDERID_Windows)?.join(rest));
    }
    let drive = share.strip_suffix('$')?;
    if drive.len() != 1 || !drive.as_bytes()[0].is_ascii_alphabetic() {
        return None;
    }
    Some(PathBuf::from(format!(r"{drive}:\{rest}")))
}

/// `strip_prefix` for an ASCII prefix that Windows spells in either case.
#[cfg(windows)]
fn strip_prefix_ignore_ascii_case<'a>(text: &'a str, prefix: &str) -> Option<&'a str> {
    let head = text.get(..prefix.len())?;
    head.eq_ignore_ascii_case(prefix)
        .then(|| &text[prefix.len()..])
}

#[cfg(windows)]
fn strip_verbatim_prefix(path: PathBuf) -> PathBuf {
    let text = path.to_string_lossy();
    if let Some(rest) = text.strip_prefix("\\\\?\\UNC\\") {
        PathBuf::from(format!("\\\\{rest}"))
    } else if let Some(rest) = text.strip_prefix("\\\\?\\") {
        PathBuf::from(rest)
    } else {
        path
    }
}

#[cfg(windows)]
fn is_within_real_home(real: &Path) -> bool {
    crate::app_state::home_dir()
        .and_then(|home| home.canonicalize().ok())
        .map(strip_verbatim_prefix)
        .is_some_and(|home| is_path_within(real, &home))
}

#[cfg(windows)]
fn is_within_windows_system_dirs(path: &Path) -> bool {
    windows_system_dirs()
        .iter()
        .any(|dir| is_path_within(path, dir))
}

/// The real Windows, Program Files and ProgramData folders: Known Folders
/// first, then the environment values, each in plain and canonical form.
#[cfg(windows)]
fn windows_system_dirs() -> &'static [PathBuf] {
    use std::sync::OnceLock;
    use windows_sys::Win32::UI::Shell::{
        FOLDERID_ProgramData, FOLDERID_ProgramFiles, FOLDERID_ProgramFilesX86, FOLDERID_Windows,
    };
    static DIRS: OnceLock<Vec<PathBuf>> = OnceLock::new();
    DIRS.get_or_init(|| {
        let mut dirs: Vec<PathBuf> = [
            FOLDERID_Windows,
            FOLDERID_ProgramFiles,
            FOLDERID_ProgramFilesX86,
            FOLDERID_ProgramData,
        ]
        .iter()
        .filter_map(known_folder_path)
        .collect();
        for name in [
            "SystemRoot",
            "ProgramFiles",
            "ProgramFiles(x86)",
            "ProgramW6432",
            "ProgramData",
        ] {
            if let Some(value) = std::env::var_os(name) {
                if !value.is_empty() {
                    dirs.push(PathBuf::from(value));
                }
            }
        }
        let mut all: Vec<PathBuf> = Vec::new();
        for dir in dirs {
            let canonical = dir
                .canonicalize()
                .map(strip_verbatim_prefix)
                .unwrap_or_else(|_| dir.clone());
            for candidate in [dir, canonical] {
                // A drive root would block everything.
                if candidate.is_absolute()
                    && candidate.parent().is_some()
                    && !all.contains(&candidate)
                {
                    all.push(candidate);
                }
            }
        }
        all
    })
}

#[cfg(windows)]
fn known_folder_path(id: &windows_sys::core::GUID) -> Option<PathBuf> {
    use std::os::windows::ffi::OsStringExt;
    use windows_sys::Win32::System::Com::CoTaskMemFree;
    use windows_sys::Win32::UI::Shell::SHGetKnownFolderPath;

    let mut raw: windows_sys::core::PWSTR = std::ptr::null_mut();
    // SAFETY: `raw` is a valid out pointer. On success Windows returns a
    // NUL-terminated string that is copied and then freed with CoTaskMemFree,
    // which is also required after a failed call.
    unsafe {
        let hr = SHGetKnownFolderPath(id, 0, std::ptr::null_mut(), &mut raw);
        let path = if hr >= 0 && !raw.is_null() {
            let mut len = 0;
            while *raw.add(len) != 0 {
                len += 1;
            }
            Some(PathBuf::from(std::ffi::OsString::from_wide(
                std::slice::from_raw_parts(raw, len),
            )))
        } else {
            None
        };
        CoTaskMemFree(raw as *const core::ffi::c_void);
        path
    }
}

/// Allowed roots with their own symlinks resolved, for comparing against a
/// resolved candidate (for example a home folder that is itself a link).
#[cfg(unix)]
fn canonical_bases() -> Vec<PathBuf> {
    let mut bases: Vec<PathBuf> = crate::app_state::home_dir().into_iter().collect();
    if cfg!(target_os = "macos") {
        bases.push(PathBuf::from("/Volumes"));
    }
    if cfg!(target_os = "linux") {
        bases.extend(["/mnt", "/media", "/run/media"].map(PathBuf::from));
        bases.extend(
            crate::app_state::media_dirs()
                .iter()
                .filter(|dir| resolve_path(dir).parent().is_some())
                .cloned(),
        );
    }
    bases
        .into_iter()
        .filter_map(|base| base.canonicalize().ok())
        // A base that resolves to the filesystem root would allow everything.
        .filter(|base| base.parent().is_some())
        .collect()
}

fn is_allowed_download_base_lexical(resolved: &Path) -> bool {
    if let Some(home) = crate::app_state::home_dir() {
        if is_path_within(resolved, &home) {
            return true;
        }
    }
    if cfg!(target_os = "macos") && is_path_within(resolved, Path::new("/Volumes")) {
        return true;
    }
    if cfg!(target_os = "linux")
        && ["/mnt", "/media", "/run/media"]
            .iter()
            .any(|root| is_path_within(resolved, Path::new(root)))
    {
        return true;
    }
    // The user's own XDG Downloads/Videos/Music folders, wherever
    // user-dirs.dirs points them. A misconfigured "/" never widens the list.
    if cfg!(target_os = "linux")
        && crate::app_state::media_dirs().iter().any(|dir| {
            let dir = resolve_path(dir);
            dir.parent().is_some() && is_path_within(resolved, &dir)
        })
    {
        return true;
    }
    // In Flatpak, folders picked outside the granted xdg dirs come back from
    // the file-chooser portal as document-portal exports the user approved.
    #[cfg(any(target_os = "linux", all(target_os = "macos", feature = "e2e")))]
    if flatpak::active() && flatpak::document_root(resolved).is_some() {
        return true;
    }
    #[cfg(windows)]
    if resolved.is_absolute() {
        return !is_within_windows_system_dirs(resolved);
    }
    false
}

fn path_error(message: impl Into<String>) -> IpcError {
    IpcError::new(INVALID_PATH, message)
}

fn validation_error(message: impl Into<String>) -> IpcError {
    IpcError::new(VALIDATION_ERROR, message)
}

/// Empty input is allowed and means "use the default download folder".
pub fn validate_download_path(value: &str) -> Result<String, IpcError> {
    check_download_path(value, is_allowed_download_base)
}

/// Decode a saved preference without accessing a potentially offline mount.
/// Revalidate the actual directory before every use.
pub(crate) fn stored_download_path(value: &str) -> Result<String, IpcError> {
    check_download_path(value, is_allowed_download_base_lexical)
}

fn check_download_path(value: &str, allowed: fn(&Path) -> bool) -> Result<String, IpcError> {
    if value.trim().is_empty() {
        return Ok(String::new());
    }
    if !is_absolute_path(value) {
        return Err(path_error("Download path must be an absolute path."));
    }
    // Windows can silently direct a non-verbatim name to the same name
    // without a trailing space or dot. yt-dlp replaces a trailing dot or any
    // trailing whitespace with `#`, which names another folder. Refuse both.
    #[cfg(windows)]
    if Path::new(value).components().any(|component| {
        matches!(component, Component::Normal(name) if name.to_string_lossy().ends_with(|c: char| c == '.' || c.is_whitespace()))
    }) {
        return Err(path_error("Windows folder names cannot end in spaces or dots."));
    }
    let resolved = resolve_path(value);
    if !allowed(&resolved) {
        if requires_folder_grant() {
            return Err(path_error(
                "Choose a writable Downloads, Videos or Music folder, or grant access with the folder picker.",
            ));
        }
        return Err(path_error(
            "Download path must be within your home directory or an allowed external volume.",
        ));
    }
    Ok(resolved.to_string_lossy().into_owned())
}

fn validate_output_path(value: &str) -> Result<String, IpcError> {
    if !is_absolute_path(value) {
        return Err(path_error("Download outputPath must be an absolute path."));
    }
    validate_download_path(value)
}

pub fn validate_ffmpeg_path_value(value: Option<&str>) -> Result<Option<String>, IpcError> {
    let Some(value) = value else {
        return Ok(None);
    };
    let trimmed = value.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    if trimmed == "ffmpeg" {
        return Ok(Some("ffmpeg".to_string()));
    }
    if !is_absolute_path(trimmed) {
        return Err(validation_error(
            "ffmpegPath must be an absolute path, empty string, or \"ffmpeg\".",
        ));
    }
    let resolved = resolve_path(trimmed);
    let base = resolved
        .file_name()
        .map(|name| name.to_string_lossy().to_lowercase())
        .unwrap_or_default();
    if base != "ffmpeg" && base != "ffmpeg.exe" {
        return Err(validation_error(
            "ffmpegPath must point to ffmpeg or ffmpeg.exe.",
        ));
    }
    // Checked before any filesystem call: probing a remote path would make
    // this machine open an SMB connection and could run a remote executable.
    #[cfg(windows)]
    if is_network_location(&resolved) {
        return Err(validation_error(
            "ffmpegPath must not point to a network location.",
        ));
    }
    if !resolved.exists() {
        return Err(validation_error("ffmpegPath does not exist."));
    }
    Ok(Some(resolved.to_string_lossy().into_owned()))
}

/// The checks of `validate_ffmpeg_path_value` except existence, for values
/// loaded from disk.
pub fn validate_ffmpeg_path_shape(value: &str) -> Option<String> {
    let trimmed = value.trim();
    if trimmed == "ffmpeg" {
        return Some(trimmed.to_string());
    }
    if !is_absolute_path(trimmed) {
        return None;
    }
    let resolved = resolve_path(trimmed);
    let base = resolved
        .file_name()
        .map(|name| name.to_string_lossy().to_lowercase())
        .unwrap_or_default();
    // Loaded settings are refused here, before any probe can reach a share.
    if is_network_location(&resolved) {
        return None;
    }
    (base == "ffmpeg" || base == "ffmpeg.exe").then(|| resolved.to_string_lossy().into_owned())
}

/// Stored activity and queue data pass a `Value`; the commands pass a string.
pub fn validate_file_location(value: &Value) -> Result<String, IpcError> {
    validate_file_path(value.as_str().unwrap_or(""))
}

pub fn validate_file_path(raw: &str) -> Result<String, IpcError> {
    #[cfg(any(target_os = "linux", all(target_os = "macos", feature = "e2e")))]
    if flatpak::active() {
        return check_file_path(raw, |resolved| flatpak::granted(resolved, false));
    }
    check_file_path(raw, is_allowed_download_base)
}

/// Decode historical paths without probing potentially disconnected volumes.
/// Reveal, replay and staging still validate real destinations independently.
pub(crate) fn history_file_location(value: &Value) -> Option<String> {
    check_file_path(value.as_str()?, is_allowed_download_base_lexical).ok()
}

fn check_file_path(raw: &str, allowed: fn(&Path) -> bool) -> Result<String, IpcError> {
    if raw.trim().is_empty() {
        return Err(path_error("File path must be a non-empty string."));
    }
    if raw.len() > 4096 {
        return Err(path_error("File path exceeds maximum length."));
    }
    if !is_absolute_path(raw) {
        return Err(path_error("File path must be absolute."));
    }
    let resolved = resolve_path(raw);
    if !allowed(&resolved) {
        return Err(path_error("File path is outside allowed locations."));
    }
    Ok(resolved.to_string_lossy().into_owned())
}

pub fn validate_external_url(url: &str) -> Result<String, IpcError> {
    if is_safe_external_url(url) {
        Ok(url.trim().to_string())
    } else {
        Err(IpcError::new(INVALID_URL, "Invalid external URL payload."))
    }
}

// ---------------------------------------------------------------------------
// Payload helpers

fn optional<'a, T>(field: &'a Field<T>, key: &str, kind: &str) -> Result<Option<&'a T>, IpcError> {
    match field {
        None => Ok(None),
        Some(FalliblePayload::Typed(value)) => Ok(Some(value)),
        Some(FalliblePayload::Invalid(_)) => Err(validation_error(format!(
            "{key} must be a {kind} when provided."
        ))),
    }
}

fn optional_string<'a>(field: &'a Field<String>, key: &str) -> Result<Option<&'a str>, IpcError> {
    Ok(optional(field, key, "string")?.map(String::as_str))
}

fn optional_bool(field: &Field<bool>, key: &str) -> Result<Option<bool>, IpcError> {
    Ok(optional(field, key, "boolean")?.copied())
}

fn as_positive_index(number: f64) -> Option<u32> {
    (number.fract() == 0.0 && number >= 1.0 && number <= f64::from(u32::MAX))
        .then_some(number as u32)
}

fn validate_playlist(
    value: &FalliblePayload<JsonObject<RawPlaylist>>,
) -> Result<PlaylistSelection, IpcError> {
    let Some(JsonObject(playlist)) = value.typed() else {
        return Err(validation_error("playlist must be an object."));
    };
    let mode = playlist
        .mode
        .as_ref()
        .and_then(FalliblePayload::typed)
        .map_or("", String::as_str);
    if !matches!(mode, "current" | "all" | "range") {
        return Err(validation_error(
            "playlist.mode must be current, all, or range.",
        ));
    }
    if mode != "range" {
        if playlist.start.is_some() || playlist.end.is_some() {
            return Err(validation_error(
                "playlist.start and playlist.end are only valid for range mode.",
            ));
        }
        return Ok(PlaylistSelection {
            mode: mode.to_string(),
            start: None,
            end: None,
        });
    }
    let bound = |field: &Field<f64>| {
        field
            .as_ref()
            .and_then(FalliblePayload::typed)
            .and_then(|number| as_positive_index(*number))
    };
    match (bound(&playlist.start), bound(&playlist.end)) {
        (Some(start), Some(end)) if start <= end && end <= MAX_PLAYLIST_ITEM_INDEX => {
            Ok(PlaylistSelection {
                mode: "range".to_string(),
                start: Some(start),
                end: Some(end),
            })
        }
        _ => Err(validation_error(format!(
            "Playlist range must use 1-based integer bounds with start <= end and end <= {MAX_PLAYLIST_ITEM_INDEX}."
        ))),
    }
}

const PRESET_BOOLEAN_FIELDS: &[&str] = &[
    "bestQuality",
    "audioOnly",
    "convertEnabled",
    "keepOriginalAfterConvert",
    "gpuAcceleration",
    "writeSubtitles",
    "embedThumbnail",
    "embedMetadata",
    "sponsorblockRemove",
];

pub fn set_preset_bool(preset: &mut DownloadPreset, key: &str, value: bool) {
    let slot = match key {
        "bestQuality" => &mut preset.best_quality,
        "audioOnly" => &mut preset.audio_only,
        "convertEnabled" => &mut preset.convert_enabled,
        "keepOriginalAfterConvert" => &mut preset.keep_original_after_convert,
        "gpuAcceleration" => &mut preset.gpu_acceleration,
        "writeSubtitles" => &mut preset.write_subtitles,
        "embedThumbnail" => &mut preset.embed_thumbnail,
        "embedMetadata" => &mut preset.embed_metadata,
        "sponsorblockRemove" => &mut preset.sponsorblock_remove,
        _ => return,
    };
    *slot = Some(value);
}

pub fn preset_boolean_fields() -> &'static [&'static str] {
    PRESET_BOOLEAN_FIELDS
}

/// One entry of a saved preset list before validation.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawPreset {
    id: Field<String>,
    name: Field<String>,
    profile: Field<String>,
    best_quality: Field<bool>,
    audio_only: Field<bool>,
    audio_format: Field<String>,
    video_format: Field<String>,
    audio_format_id: Field<String>,
    convert_enabled: Field<bool>,
    convert_format: Field<String>,
    keep_original_after_convert: Field<bool>,
    gpu_acceleration: Field<bool>,
    gpu_type: Field<String>,
    write_subtitles: Field<bool>,
    subtitle_langs: Field<String>,
    embed_thumbnail: Field<bool>,
    embed_metadata: Field<bool>,
    sponsorblock_remove: Field<bool>,
    playlist: Field<JsonObject<RawPlaylist>>,
}

fn preset_flag(field: &Field<bool>, key: &str) -> Result<Option<bool>, IpcError> {
    match field {
        None => Ok(None),
        Some(FalliblePayload::Typed(value)) => Ok(Some(*value)),
        Some(FalliblePayload::Invalid(_)) => {
            Err(validation_error(format!("Preset {key} must be a boolean.")))
        }
    }
}

/// An optional preset string that `accepts` must take, trimmed first if `trim`.
fn preset_text(
    field: &Field<String>,
    key: &str,
    trim: bool,
    accepts: impl Fn(&str) -> bool,
) -> Result<Option<String>, IpcError> {
    let Some(field) = field else {
        return Ok(None);
    };
    field
        .typed()
        .map(|value| if trim { value.trim() } else { value.as_str() })
        .filter(|value| accepts(value))
        .map(|value| Some(value.to_string()))
        .ok_or_else(|| validation_error(format!("Preset {key} is invalid.")))
}

pub fn validate_preset_list(value: Value) -> Result<Vec<DownloadPreset>, IpcError> {
    let list = serde_json::from_value::<Vec<FalliblePayload<JsonObject<RawPreset>>>>(value)
        .ok()
        .filter(|list| list.len() <= MAX_DOWNLOAD_PRESETS)
        .ok_or_else(|| {
            validation_error(format!(
                "downloadPresets must be an array with at most {MAX_DOWNLOAD_PRESETS} entries."
            ))
        })?;
    let mut presets = Vec::with_capacity(list.len());
    let mut ids = std::collections::HashSet::new();
    let mut names = std::collections::HashSet::new();
    let trimmed = |field: &Field<String>| {
        field
            .as_ref()
            .and_then(FalliblePayload::typed)
            .map_or("", |value| value.trim())
            .to_string()
    };
    for entry in list {
        let JsonObject(raw) =
            entry.into_typed(VALIDATION_ERROR, "Each download preset must be an object.")?;
        let id = trimmed(&raw.id);
        let name = trimmed(&raw.name);
        if id.is_empty()
            || id.len() > MAX_PRESET_ID_LENGTH
            || !is_safe_identifier(&id)
            || ids.contains(&id)
        {
            return Err(validation_error(
                "Preset IDs must be unique safe identifiers.",
            ));
        }
        let normalized_name = name.to_lowercase();
        if name.is_empty()
            || name.chars().count() > MAX_PRESET_NAME_LENGTH
            || names.contains(&normalized_name)
        {
            return Err(validation_error(format!(
                "Preset names must be unique and at most {MAX_PRESET_NAME_LENGTH} characters."
            )));
        }
        let profile = raw
            .profile
            .as_ref()
            .and_then(FalliblePayload::typed)
            .filter(|value| allowed(ALLOWED_DOWNLOAD_PROFILES, value))
            .ok_or_else(|| validation_error("Preset profile is invalid."))?;
        // Struct fields are evaluated in the order written, which is the order
        // refusals are reported in.
        let preset = DownloadPreset {
            id: id.clone(),
            name,
            profile: profile.clone(),
            best_quality: preset_flag(&raw.best_quality, "bestQuality")?,
            audio_only: preset_flag(&raw.audio_only, "audioOnly")?,
            convert_enabled: preset_flag(&raw.convert_enabled, "convertEnabled")?,
            keep_original_after_convert: preset_flag(
                &raw.keep_original_after_convert,
                "keepOriginalAfterConvert",
            )?,
            gpu_acceleration: preset_flag(&raw.gpu_acceleration, "gpuAcceleration")?,
            write_subtitles: preset_flag(&raw.write_subtitles, "writeSubtitles")?,
            embed_thumbnail: preset_flag(&raw.embed_thumbnail, "embedThumbnail")?,
            embed_metadata: preset_flag(&raw.embed_metadata, "embedMetadata")?,
            sponsorblock_remove: preset_flag(&raw.sponsorblock_remove, "sponsorblockRemove")?,
            audio_format: preset_text(&raw.audio_format, "audioFormat", false, |value| {
                allowed(ALLOWED_AUDIO_FORMATS, value)
            })?,
            video_format: preset_text(&raw.video_format, "videoFormat", true, is_format_id)?,
            audio_format_id: preset_text(
                &raw.audio_format_id,
                "audioFormatId",
                true,
                is_format_id,
            )?,
            convert_format: preset_text(&raw.convert_format, "convertFormat", false, |value| {
                allowed(ALLOWED_CONVERT_FORMATS, value)
            })?,
            gpu_type: preset_text(&raw.gpu_type, "gpuType", false, |value| {
                allowed(ALLOWED_GPU_TYPES, value)
            })?,
            subtitle_langs: preset_text(&raw.subtitle_langs, "subtitleLangs", true, |value| {
                value.len() <= 256 && is_subtitle_langs(value)
            })?,
            playlist: raw.playlist.as_ref().map(validate_playlist).transpose()?,
        };
        ids.insert(id);
        names.insert(normalized_name);
        presets.push(preset);
    }
    Ok(presets)
}

pub fn validate_queue_item_id(raw: &str) -> Result<String, IpcError> {
    let id = raw.trim();
    if id.len() > 128 || !is_safe_identifier(id) {
        return Err(validation_error("Queue item ID is invalid."));
    }
    Ok(id.to_string())
}

/// Returns the queue item ID and `true` for up, `false` for down.
pub fn validate_queue_reorder(
    payload: FalliblePayload<JsonObject<QueueReorderInput>>,
) -> Result<(String, bool), IpcError> {
    let request = payload
        .into_typed(VALIDATION_ERROR, "Queue reorder payload must be an object.")?
        .0;
    let Some(FalliblePayload::Typed(raw_id)) = request.id else {
        return Err(validation_error("Queue item ID must be a string."));
    };
    let id = validate_queue_item_id(&raw_id)?;
    let direction = match request.direction {
        Some(FalliblePayload::Typed(direction)) => direction,
        _ => String::new(),
    };
    match direction.as_str() {
        "up" => Ok((id, true)),
        "down" => Ok((id, false)),
        _ => Err(validation_error(
            "Queue reorder direction must be up or down.",
        )),
    }
}

pub fn validate_download_request(
    request: &RawDownloadRequest,
) -> Result<DownloadRequestOptions, IpcError> {
    check_request(request, RequestCheck::Run)
}

/// For Activity display only. Requests must pass full validation at replay.
pub(crate) fn history_request(
    request: &RawDownloadRequest,
) -> Result<DownloadRequestOptions, IpcError> {
    check_request(request, RequestCheck::History)
}

/// Validate every other option for a queue row blocked on a new folder.
/// The destination is display-only until the retry command replaces it.
pub(crate) fn request_for_folder_retry(
    request: &RawDownloadRequest,
) -> Result<DownloadRequestOptions, IpcError> {
    check_request(request, RequestCheck::NeedsFolder)
}

enum RequestCheck {
    Run,
    History,
    NeedsFolder,
}

fn check_request(
    request: &RawDownloadRequest,
    check: RequestCheck,
) -> Result<DownloadRequestOptions, IpcError> {
    let url = match request.url.as_ref().and_then(FalliblePayload::typed) {
        Some(url) if is_syntactically_safe_http_url(url) => url.trim().to_string(),
        _ => {
            return Err(IpcError::new(
                INVALID_URL,
                "Download URL must be a valid http/https URL.",
            ));
        }
    };
    let output_path = match request
        .output_path
        .as_ref()
        .and_then(FalliblePayload::typed)
    {
        Some(path) if matches!(check, RequestCheck::NeedsFolder) && path.len() <= 4096 => {
            path.clone()
        }
        Some(path) if matches!(check, RequestCheck::History) && !path.trim().is_empty() => {
            check_download_path(path, is_allowed_download_base_lexical)?
        }
        Some(path) if !path.trim().is_empty() => validate_output_path(path)?,
        _ => {
            return Err(path_error(
                "Download outputPath must be a non-empty string path.",
            ));
        }
    };
    let ffmpeg_path = match optional_string(&request.ffmpeg_path, "ffmpegPath")? {
        Some(value) if value.trim().is_empty() => Some(String::new()),
        Some(value) if matches!(check, RequestCheck::History) => validate_ffmpeg_path_shape(value),
        value => validate_ffmpeg_path_value(value.map(str::trim))?,
    };
    let convert_format = optional_string(&request.convert_format, "convertFormat")?
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string);
    if let Some(format) = &convert_format {
        if !allowed(ALLOWED_CONVERT_FORMATS, format) {
            return Err(validation_error(
                "convertFormat must be one of: mp4, mov, mp3, m4a.",
            ));
        }
    }
    let format_id = |field: &Field<String>, key: &str| {
        let value = optional_string(field, key)?.map(str::trim);
        if value.is_some_and(|value| !is_format_id(value)) {
            return Err(validation_error(format!(
                "{key} must be a valid yt-dlp format ID."
            )));
        }
        Ok(value.map(str::to_string))
    };
    let video_format = format_id(&request.video_format, "videoFormat")?;
    let audio_format = format_id(&request.audio_format, "audioFormat")?;
    let convert_enabled = optional_bool(&request.convert_enabled, "convertEnabled")?;
    let keep_original = optional_bool(&request.keep_original, "keepOriginal")?;
    let profile_enabled = optional_bool(&request.profile_enabled, "profileEnabled")?;
    let best_quality = optional_bool(&request.best_quality, "bestQuality")?;
    let advanced_options = optional_bool(&request.advanced_options, "advancedOptions")?;
    let audio_only = optional_bool(&request.audio_only, "audioOnly")?;
    let hook_browser = optional_bool(&request.hook_browser, "hookBrowser")?;
    let gpu_acceleration = optional_bool(&request.gpu_acceleration, "gpuAcceleration")?;
    let write_subtitles = optional_bool(&request.write_subtitles, "writeSubtitles")?;
    let embed_thumbnail = optional_bool(&request.embed_thumbnail, "embedThumbnail")?;
    let embed_metadata = optional_bool(&request.embed_metadata, "embedMetadata")?;
    let sponsorblock_remove = optional_bool(&request.sponsorblock_remove, "sponsorblockRemove")?;
    let mut profile = optional_string(&request.profile, "profile")?.map(str::to_string);
    if profile
        .as_deref()
        .is_some_and(|value| !allowed(ALLOWED_DOWNLOAD_PROFILES, value))
    {
        return Err(validation_error(
            "profile must be compatible, best-video, audio, or custom.",
        ));
    }
    // Requests stored by earlier builds marked a disabled profile this way.
    if profile_enabled == Some(false) {
        profile = Some("compatible".into());
    }
    let audio_output_format =
        optional_string(&request.audio_output_format, "audioOutputFormat")?.map(str::to_string);
    if audio_output_format
        .as_deref()
        .is_some_and(|value| !allowed(ALLOWED_AUDIO_FORMATS, value))
    {
        return Err(validation_error("audioOutputFormat is invalid."));
    }
    let gpu_type = optional_string(&request.gpu_type, "gpuType")?.map(str::to_string);
    if gpu_type
        .as_deref()
        .is_some_and(|value| !allowed(ALLOWED_GPU_TYPES, value))
    {
        return Err(validation_error(
            "gpuType must be auto, nvidia, amd, or intel.",
        ));
    }
    let browser_choice = optional_string(&request.browser_choice, "browserChoice")?
        .map(|value| value.trim().to_lowercase());
    if browser_choice
        .as_deref()
        .is_some_and(|value| !allowed(ALLOWED_BROWSERS, value))
    {
        return Err(validation_error("browserChoice is not an allowed browser."));
    }
    let subtitle_langs = match &request.subtitle_langs {
        None => None,
        Some(value) => {
            let langs = value.typed().map_or("", |langs| langs.trim());
            if langs.is_empty() || langs.len() > 256 || !is_subtitle_langs(langs) {
                return Err(validation_error("subtitleLangs is invalid."));
            }
            Some(langs.to_string())
        }
    };
    let preset_id = optional_string(&request.preset_id, "presetId")?.map(str::trim);
    if let Some(id) = preset_id {
        if id.is_empty() || id.len() > MAX_PRESET_ID_LENGTH || !is_safe_identifier(id) {
            return Err(validation_error(
                "presetId must be a safe preset identifier.",
            ));
        }
    }
    let preset_name = optional_string(&request.preset_name, "presetName")?.map(str::trim);
    if let Some(name) = preset_name {
        if name.is_empty() || name.chars().count() > MAX_PRESET_NAME_LENGTH {
            return Err(validation_error(format!(
                "presetName must be at most {MAX_PRESET_NAME_LENGTH} characters."
            )));
        }
    }
    let playlist = request
        .playlist
        .as_ref()
        .map(validate_playlist)
        .transpose()?;
    Ok(DownloadRequestOptions {
        url,
        output_path,
        ffmpeg_path,
        convert_enabled,
        convert_format,
        keep_original,
        video_format,
        audio_format,
        playlist,
        profile,
        preset_id: preset_id.map(str::to_string),
        preset_name: preset_name.map(str::to_string),
        best_quality,
        advanced_options,
        audio_only,
        audio_output_format,
        hook_browser,
        browser_choice,
        gpu_acceleration,
        gpu_type,
        write_subtitles,
        subtitle_langs,
        embed_thumbnail,
        embed_metadata,
        sponsorblock_remove,
    })
}

fn enum_choice(
    field: Result<String, Value>,
    list: &[&str],
    message: &str,
) -> Result<String, IpcError> {
    match field {
        Ok(choice) if allowed(list, &choice) => Ok(choice),
        _ => Err(validation_error(message)),
    }
}

/// A string setting checked against a closed list: key, typed field, stored
/// value, allowed values, refusal message.
type ChoiceSetting<'a> = (
    &'static str,
    Field<String>,
    &'a str,
    &'static [&'static str],
    &'static str,
);

fn boolean_setting(field: Result<bool, Value>, key: &str) -> Result<bool, IpcError> {
    field.map_err(|_| validation_error(format!("{key} must be a boolean.")))
}

/// A validated settings patch plus the fields that were refused.
pub struct SettingsPatch {
    pub changes: SettingsChanges,
    pub rejected: Vec<RejectedSetting>,
}

/// Collects the refusals of one settings patch, so each settings group below
/// can record its outcomes without sharing a closure.
struct PatchBuilder {
    rejected: Vec<RejectedSetting>,
}

impl PatchBuilder {
    /// Runs the policy for one known key and returns the value to save. Returns
    /// `None` when the key is absent, refused, or already stored: an unchanged
    /// value is not validated again, so a stored path that is missing right now
    /// is not reported on every save. A wrong JSON type reaches the policy as
    /// `Err(raw)`.
    fn check<T: PartialEq, V>(
        &mut self,
        key: &str,
        field: Field<T>,
        stored: &T,
        policy: impl FnOnce(Result<T, Value>) -> Result<V, IpcError>,
    ) -> Option<V> {
        let field = field?;
        if field.typed() == Some(stored) {
            return None;
        }
        policy(field.into_result())
            .map_err(|error| {
                self.rejected.push(RejectedSetting {
                    key: key.to_string(),
                    message: error.message,
                });
            })
            .ok()
    }
}

fn validate_settings_version_field(
    builder: &mut PatchBuilder,
    field: Field<f64>,
    stored: u32,
) -> Option<u32> {
    builder.check(
        "settingsVersion",
        field,
        &f64::from(stored),
        |field| match field {
            Ok(version)
                if version.fract() == 0.0
                    && version >= 1.0
                    && version <= f64::from(CURRENT_SETTINGS_VERSION) =>
            {
                Ok(version as u32)
            }
            _ => Err(validation_error(format!(
                "settingsVersion must be an integer between 1 and {CURRENT_SETTINGS_VERSION}."
            ))),
        },
    )
}

fn validate_download_presets_field(
    builder: &mut PatchBuilder,
    field: Field<Vec<DownloadPreset>>,
    stored: &Vec<DownloadPreset>,
) -> Option<Vec<DownloadPreset>> {
    builder.check("downloadPresets", field, stored, |field| {
        validate_preset_list(match field {
            Ok(list) => serde_json::to_value(list).unwrap_or(Value::Array(vec![])),
            Err(raw) => raw,
        })
    })
}

fn validate_flag_settings(
    builder: &mut PatchBuilder,
    input: &mut SettingsPatchInput,
    stored: &Settings,
    changes: &mut SettingsChanges,
) {
    let flags: [(&str, Field<bool>, bool, &mut Option<bool>); 22] = [
        (
            "showConsoleOutput",
            input.show_console_output.take(),
            stored.show_console_output,
            &mut changes.show_console_output,
        ),
        (
            "dockCollapsed",
            input.dock_collapsed.take(),
            stored.dock_collapsed,
            &mut changes.dock_collapsed,
        ),
        (
            "askDownloadLocation",
            input.ask_download_location.take(),
            stored.ask_download_location,
            &mut changes.ask_download_location,
        ),
        (
            "advancedOptions",
            input.advanced_options.take(),
            stored.advanced_options,
            &mut changes.advanced_options,
        ),
        (
            "audioOnly",
            input.audio_only.take(),
            stored.audio_only,
            &mut changes.audio_only,
        ),
        (
            "convertEnabled",
            input.convert_enabled.take(),
            stored.convert_enabled,
            &mut changes.convert_enabled,
        ),
        (
            "keepOriginalAfterConvert",
            input.keep_original_after_convert.take(),
            stored.keep_original_after_convert,
            &mut changes.keep_original_after_convert,
        ),
        (
            "firstLaunch",
            input.first_launch.take(),
            stored.first_launch,
            &mut changes.first_launch,
        ),
        (
            "hookBrowser",
            input.hook_browser.take(),
            stored.hook_browser,
            &mut changes.hook_browser,
        ),
        (
            "animateBackground",
            input.animate_background.take(),
            stored.animate_background,
            &mut changes.animate_background,
        ),
        (
            "flatUi",
            input.flat_ui.take(),
            stored.flat_ui,
            &mut changes.flat_ui,
        ),
        (
            "notifications",
            input.notifications.take(),
            stored.notifications,
            &mut changes.notifications,
        ),
        (
            "showTaskbarProgress",
            input.show_taskbar_progress.take(),
            stored.show_taskbar_progress,
            &mut changes.show_taskbar_progress,
        ),
        (
            "denoReminderDismissed",
            input.deno_reminder_dismissed.take(),
            stored.deno_reminder_dismissed,
            &mut changes.deno_reminder_dismissed,
        ),
        (
            "gpuAcceleration",
            input.gpu_acceleration.take(),
            stored.gpu_acceleration,
            &mut changes.gpu_acceleration,
        ),
        (
            "bestQuality",
            input.best_quality.take(),
            stored.best_quality,
            &mut changes.best_quality,
        ),
        (
            "hideSupportModal",
            input.hide_support_modal.take(),
            stored.hide_support_modal,
            &mut changes.hide_support_modal,
        ),
        (
            "checkUpdatesOnStartup",
            input.check_updates_on_startup.take(),
            stored.check_updates_on_startup,
            &mut changes.check_updates_on_startup,
        ),
        (
            "writeSubtitles",
            input.write_subtitles.take(),
            stored.write_subtitles,
            &mut changes.write_subtitles,
        ),
        (
            "embedThumbnail",
            input.embed_thumbnail.take(),
            stored.embed_thumbnail,
            &mut changes.embed_thumbnail,
        ),
        (
            "embedMetadata",
            input.embed_metadata.take(),
            stored.embed_metadata,
            &mut changes.embed_metadata,
        ),
        (
            "sponsorblockRemove",
            input.sponsorblock_remove.take(),
            stored.sponsorblock_remove,
            &mut changes.sponsorblock_remove,
        ),
    ];
    for (key, field, stored, change) in flags {
        *change = builder.check(key, field, &stored, |field| boolean_setting(field, key));
    }
}

fn validate_choice_settings(
    builder: &mut PatchBuilder,
    input: &mut SettingsPatchInput,
    stored: &Settings,
    changes: &mut SettingsChanges,
) {
    let choices: [ChoiceSetting; 7] = [
        (
            "downloadMode",
            input.download_mode.take(),
            stored.download_mode.as_str(),
            ALLOWED_DOWNLOAD_PROFILES,
            "downloadMode must be compatible, best-video, audio, or custom.",
        ),
        (
            "dockTab",
            input.dock_tab.take(),
            stored.dock_tab.as_str(),
            ALLOWED_DOCK_TABS,
            "dockTab must be queue, activity, or console.",
        ),
        (
            "theme",
            input.theme.take(),
            stored.theme.as_str(),
            ALLOWED_THEMES,
            "theme must be one of: system, light, dark, purple.",
        ),
        (
            "gpuType",
            input.gpu_type.take(),
            stored.gpu_type.as_str(),
            ALLOWED_GPU_TYPES,
            "gpuType must be one of: auto, nvidia, amd, intel.",
        ),
        (
            "audioFormat",
            input.audio_format.take(),
            &stored.audio_format,
            ALLOWED_AUDIO_FORMATS,
            "audioFormat must be one of: mp3, flac, ogg, wav, m4a, opus.",
        ),
        (
            "convertFormat",
            input.convert_format.take(),
            &stored.convert_format,
            ALLOWED_CONVERT_FORMATS,
            "convertFormat must be one of: mp4, mov, mp3, m4a.",
        ),
        (
            "updateChannel",
            input.update_channel.take(),
            stored.update_channel.as_str(),
            ALLOWED_UPDATE_CHANNELS,
            "updateChannel must be auto, stable, or beta.",
        ),
    ];
    let [download_mode, dock_tab, theme, gpu_type, audio_format, convert_format, update_channel] =
        choices.map(|(key, field, stored, list, message)| {
            builder.check(key, field, &stored.to_string(), |field| {
                enum_choice(field, list, message)
            })
        });
    // Each list is its enum's names, so an accepted choice always parses.
    changes.download_mode = download_mode.as_deref().and_then(DownloadProfile::parse);
    changes.dock_tab = dock_tab.as_deref().and_then(DockTab::parse);
    changes.theme = theme.as_deref().and_then(Theme::parse);
    changes.gpu_type = gpu_type.as_deref().and_then(GpuType::parse);
    changes.audio_format = audio_format;
    changes.convert_format = convert_format;
    changes.update_channel = update_channel.as_deref().and_then(UpdateChannel::parse);
}

fn validate_subtitle_langs_field(
    builder: &mut PatchBuilder,
    field: Field<String>,
    stored: &String,
) -> Option<String> {
    builder.check("subtitleLangs", field, stored, |field| match field {
        Ok(langs) if langs.len() <= 256 && is_subtitle_langs(&langs) => Ok(langs),
        _ => Err(validation_error(
            "subtitleLangs must be a comma-separated list of language codes (e.g. en,es).",
        )),
    })
}

fn validate_browser_choice_field(
    builder: &mut PatchBuilder,
    field: Field<String>,
    stored: &String,
) -> Option<String> {
    builder.check("browserChoice", field, stored, |field| {
        let choice = field.map_err(|_| validation_error("browserChoice must be a string."))?;
        let normalized = choice.trim().to_lowercase();
        if !allowed(ALLOWED_BROWSERS, &normalized) {
            return Err(validation_error("browserChoice is not an allowed browser."));
        }
        Ok(normalized)
    })
}

fn validate_ffmpeg_path_field(
    builder: &mut PatchBuilder,
    field: Field<String>,
    stored: &String,
) -> Option<String> {
    builder.check("ffmpegPath", field, stored, |field| {
        let path = field.map_err(|_| validation_error("ffmpegPath must be a string."))?;
        if path.len() > 1024 {
            return Err(validation_error(
                "ffmpegPath exceeds maximum length of 1024.",
            ));
        }
        let trimmed = path.trim();
        Ok(
            validate_ffmpeg_path_value((!trimmed.is_empty()).then_some(trimmed))?
                .unwrap_or_default(),
        )
    })
}

fn validate_upstream_proxy_field(
    builder: &mut PatchBuilder,
    field: Field<String>,
    stored: &String,
) -> Option<String> {
    builder.check("upstreamProxy", field, stored, |field| {
        let proxy = field.map_err(|_| validation_error("upstreamProxy must be a string."))?;
        // Not trimmed: a value with surrounding whitespace is refused.
        crate::network_security::parse_upstream_proxy(&proxy).map_err(validation_error)?;
        Ok(proxy)
    })
}

fn validate_download_folder_field(
    builder: &mut PatchBuilder,
    field: Field<String>,
    stored: &String,
) -> Option<String> {
    builder.check("downloadFolder", field, stored, |field| {
        let folder = field.map_err(|_| validation_error("downloadFolder must be a string."))?;
        if folder.len() > 4096 {
            return Err(validation_error(
                "downloadFolder exceeds maximum length of 4096.",
            ));
        }
        validate_download_path(&folder)
    })
}

/// Validate a partial settings update. Unknown keys are ignored. A known key
/// with an invalid value is refused on its own, so one bad field never blocks
/// saving the others (or the close flush). `stored` is the current settings,
/// used for the unchanged-value check.
pub fn validate_settings_patch(
    payload: FalliblePayload<JsonObject<SettingsPatchInput>>,
    stored: &Settings,
) -> Result<SettingsPatch, IpcError> {
    let mut input = payload
        .into_typed(VALIDATION_ERROR, "Settings payload must be an object.")?
        .0;
    let mut builder = PatchBuilder {
        rejected: Vec::new(),
    };
    // Fields are evaluated in the order written; refusals are sorted below.
    let mut changes = SettingsChanges {
        settings_version: validate_settings_version_field(
            &mut builder,
            input.settings_version.take(),
            stored.settings_version,
        ),
        download_presets: validate_download_presets_field(
            &mut builder,
            input.download_presets.take(),
            &stored.download_presets,
        ),
        subtitle_langs: validate_subtitle_langs_field(
            &mut builder,
            input.subtitle_langs.take(),
            &stored.subtitle_langs,
        ),
        browser_choice: validate_browser_choice_field(
            &mut builder,
            input.browser_choice.take(),
            &stored.browser_choice,
        ),
        ffmpeg_path: validate_ffmpeg_path_field(
            &mut builder,
            input.ffmpeg_path.take(),
            &stored.ffmpeg_path,
        ),
        upstream_proxy: validate_upstream_proxy_field(
            &mut builder,
            input.upstream_proxy.take(),
            &stored.upstream_proxy,
        ),
        download_folder: validate_download_folder_field(
            &mut builder,
            input.download_folder.take(),
            &stored.download_folder,
        ),
        ..SettingsChanges::default()
    };
    validate_flag_settings(&mut builder, &mut input, stored, &mut changes);
    validate_choice_settings(&mut builder, &mut input, stored, &mut changes);

    let mut rejected = builder.rejected;
    // Matches the key order of the old map-based walk.
    rejected.sort_by(|a, b| a.key.cmp(&b.key));
    Ok(SettingsPatch { changes, rejected })
}
