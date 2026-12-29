//! The one submit path for the download button, queue adds and activity replay:
//! the settings barrier, the checks, the folder dialog, then a session or rows.
//! `describe_submission` resolves the same fields with the same code.
//!
//! Everything that waits runs on the blocking pool. A cancel by request ID is
//! checked after each wait and again by the install task, so it is never lost.

use crate::constants::MAX_PLAYLIST_ITEM_INDEX;
use crate::download_options::{find_preset, resolve_over, ResolvedDownloadOptions};
use crate::downloader::{self, Refusal};
use crate::ipc::{
    self, FalliblePayload, Field, IpcError, IpcResult, JsonObject, RawDownloadRequest, RawPlaylist,
    INTERNAL_ERROR, VALIDATION_ERROR,
};
use crate::platform::{pick_download_folder, FolderPick};
use crate::types::{
    CancelReason, DownloadPreset, DownloadProfile, DownloadRequestOptions, PlaylistMode,
    PlaylistSelection, Settings, SettingsTicket, SubmissionAction, SubmissionDescription,
    SubmissionFormats, SubmissionPlaylist, SubmissionRefusal, SubmissionReply, SubmissionSource,
};
use crate::validation::{is_safe_http_url, normalize_queue_url};

use std::collections::HashMap;
use std::sync::{LazyLock, Mutex};

/// Retire each window's outstanding submissions before shutdown. This short
/// lock protects cancellation bits only. No disk work, IPC or owner calls.
static IN_FLIGHT: LazyLock<Mutex<HashMap<String, bool>>> = LazyLock::new(Default::default);

pub(crate) fn invalidate_request(id: &str) {
    if let Some(cancelled) = IN_FLIGHT
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .get_mut(id)
    {
        *cancelled = true;
    }
}

pub(crate) fn invalidate_window() {
    for cancelled in IN_FLIGHT
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .values_mut()
    {
        *cancelled = true;
    }
}

pub(crate) fn invalidated(id: &str) -> bool {
    IN_FLIGHT
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .get(id)
        .copied()
        .unwrap_or(true)
}

const MAX_REQUEST_ID_LENGTH: usize = 64;

const EMPTY: &str = "Please enter a video URL.";
const BAD_URL: &str = "Please enter a valid URL starting with http:// or https://";
const NO_FORMAT: &str =
    "Choose a video or audio quality first. Use Check Available Formats, then select one.";
const QUEUE_RUNNING: &str =
    "A queue download is running. Download this link after the queue finishes.";
const DOWNLOAD_RUNNING: &str = "Wait for the current download to finish first.";
const DIALOG_FAILED: &str = "Could not open the save location dialog. Please try again.";
const NOT_FOUND: &str = "Could not start that download again.";

pub(crate) fn is_request_id(value: &str) -> bool {
    (1..=MAX_REQUEST_ID_LENGTH).contains(&value.len())
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
}

/// An early end of a submission carries the reply that ends it.
type Step<T = ()> = Result<T, SubmissionReply>;

fn refused(code: SubmissionRefusal, message: impl Into<String>) -> SubmissionReply {
    SubmissionReply::Refused {
        code,
        message: message.into(),
    }
}

/// A backend error, with its own message.
fn failed(error: IpcError) -> SubmissionReply {
    refused(SubmissionRefusal::Failed, error.message)
}

fn cancelled(reason: CancelReason) -> SubmissionReply {
    SubmissionReply::Cancelled { reason }
}

/// The `fields` source.
struct Fields {
    text: String,
    main_url: Option<String>,
    preset_id: Option<String>,
    preset_applied: bool,
    formats: Option<SubmissionFormats>,
    playlist: Option<SubmissionPlaylist>,
}

enum Source {
    Fields(Fields),
    Activity { id: String, entire: bool },
}

impl From<SubmissionSource> for Source {
    fn from(source: SubmissionSource) -> Self {
        match source {
            SubmissionSource::Fields {
                text,
                main_url,
                preset_id,
                preset_applied,
                formats,
                playlist,
            } => Self::Fields(Fields {
                text,
                main_url,
                preset_id,
                preset_applied: preset_applied == Some(true),
                formats,
                playlist,
            }),
            SubmissionSource::Activity {
                id,
                entire_playlist,
            } => Self::Activity {
                id,
                entire: entire_playlist == Some(true),
            },
        }
    }
}

impl Fields {
    /// Whether the format pickers and playlist controls belong to the link a
    /// download would fetch.
    fn main_url_is_text(&self) -> bool {
        self.main_url
            .as_deref()
            .is_some_and(|main| main.trim() == self.text.trim())
    }
}

/// The links the renderer counts for "Add N to Queue": distinct http(s) words,
/// usable or not. A paste of several stays a queue add when only one survives.
pub(crate) fn has_multiple_links(text: &str) -> bool {
    let mut links = text
        .lines()
        .map(str::trim)
        .filter(|line| !line.starts_with('#'))
        .flat_map(str::split_whitespace)
        .filter(|word| {
            url::Url::parse(word).is_ok_and(|url| matches!(url.scheme(), "http" | "https"))
        });
    links
        .next()
        .is_some_and(|first| links.any(|next| next != first))
}

/// The playlist controls as a selection, or `None` for a range that is not two
/// whole numbers in order.
fn screen_playlist(playlist: &SubmissionPlaylist) -> Option<PlaylistSelection> {
    let selection = |mode: &str, start, end| PlaylistSelection {
        mode: mode.to_string(),
        start,
        end,
    };
    let bound = |value: Option<f64>| {
        value
            .filter(|n| n.fract() == 0.0 && (1.0..=f64::from(MAX_PLAYLIST_ITEM_INDEX)).contains(n))
            .map(|n| n as u32)
    };
    match playlist.mode {
        PlaylistMode::Current => Some(selection("current", None, None)),
        PlaylistMode::All => Some(selection("all", None, None)),
        PlaylistMode::Range => {
            let (start, end) = (bound(playlist.start)?, bound(playlist.end)?);
            (start <= end).then(|| selection("range", Some(start), Some(end)))
        }
    }
}

/// The choice a job refused as a playlist can be repeated with.
pub(crate) fn entire_playlist() -> PlaylistSelection {
    PlaylistSelection {
        mode: "all".to_string(),
        start: None,
        end: None,
    }
}

fn playlist_message() -> String {
    format!(
        "Enter a playlist range using whole numbers from 1 to {MAX_PLAYLIST_ITEM_INDEX}, with the first value no larger than the second."
    )
}

fn typed<T>(value: T) -> FalliblePayload<T> {
    FalliblePayload::Typed(value)
}

/// What the screen and the preset add to the saved settings, ready to resolve
/// for any link.
struct Choice<'a> {
    /// The preset that fills what `overrides` leaves out. None once Apply has
    /// copied it into the settings.
    layer: Option<&'a DownloadPreset>,
    overrides: RawDownloadRequest,
    needs_format: bool,
    /// A video or audio format is chosen on screen.
    format_chosen: bool,
    playlist_invalid: bool,
}

impl Choice<'_> {
    fn has_options(&self) -> bool {
        let overrides = &self.overrides;
        overrides.preset_id.is_some()
            || overrides.video_format.is_some()
            || overrides.audio_format.is_some()
            || overrides.playlist.is_some()
    }

    fn resolve(
        &self,
        settings: &Settings,
        url: &str,
        output_path: Option<&str>,
    ) -> Result<ResolvedDownloadOptions, IpcError> {
        let mut overrides = self.overrides.clone();
        overrides.output_path = output_path.map(|path| typed(path.to_string()));
        resolve_over(settings, self.layer, overrides, Some(url))
    }
}

/// `on_screen` says whether the pickers and playlist controls belong to the
/// links being resolved. `None` when the selected preset is not saved.
fn choose<'a>(settings: &'a Settings, fields: &Fields, on_screen: bool) -> Option<Choice<'a>> {
    let preset = match fields.preset_id.as_deref().map(str::trim) {
        Some(id) if !id.is_empty() => Some(find_preset(settings, id)?),
        _ => None,
    };
    // An unapplied preset can select another profile while Custom is still
    // visible. Its job must not inherit a Custom format from the screen.
    let custom = settings.download_mode == DownloadProfile::Custom
        && preset.is_none_or(|preset| fields.preset_applied || preset.profile == "custom");
    let formats = fields
        .formats
        .as_ref()
        .filter(|formats| on_screen && custom && formats.listed);
    let chosen = |value: &Option<String>| {
        value
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(str::to_string)
    };
    let video = formats.and_then(|formats| chosen(&formats.video));
    let audio = formats.and_then(|formats| chosen(&formats.audio));
    let applied = preset.filter(|_| fields.preset_applied);
    // Apply filled the pickers, so an empty one now was cleared by the user.
    let cleared = formats.is_some()
        && applied.is_some_and(|preset| {
            preset.profile == "custom"
                && ((preset.video_format.is_some() && video.is_none())
                    || (preset.audio_format_id.is_some() && audio.is_none()))
        });
    let needs_format = custom
        && preset.is_none_or(|preset| {
            // An unapplied preset of another profile does not wait for the
            // Custom pickers.
            (fields.preset_applied || preset.profile == "custom")
                && (cleared || (preset.video_format.is_none() && preset.audio_format_id.is_none()))
        });
    let format_chosen = video.is_some() || audio.is_some();

    let shown = fields.playlist.as_ref().filter(|_| on_screen);
    let mut playlist = shown.and_then(screen_playlist);
    let playlist_invalid = shown.is_some() && playlist.is_none();

    let mut video: Field<String> = video.map(typed);
    let mut audio: Field<String> = audio.map(typed);
    let mut overrides = RawDownloadRequest::default();
    let mut layer = None;
    match preset {
        // Dropped whole, so it cannot bring the cleared format back.
        Some(_) if cleared => {}
        Some(preset) => {
            overrides.preset_id = Some(typed(preset.id.clone()));
            if applied.is_some() {
                // The settings decide what they hold. The preset is the label,
                // and supplies the formats and playlist the screen does not.
                overrides.preset_name = Some(typed(preset.name.clone()));
                if preset.profile == settings.download_mode.as_str() {
                    video = video.or_else(|| preset.video_format.clone().map(typed));
                    audio = audio.or_else(|| preset.audio_format_id.clone().map(typed));
                }
                playlist = playlist.or_else(|| preset.playlist.clone());
            } else {
                layer = Some(preset);
            }
        }
        None => {}
    }
    overrides.video_format = video;
    overrides.audio_format = audio;
    overrides.playlist = playlist.map(|playlist| typed(JsonObject(RawPlaylist::from(playlist))));
    Some(Choice {
        layer,
        overrides,
        needs_format,
        format_chosen,
        playlist_invalid,
    })
}

fn non_empty(value: &str) -> Option<String> {
    (!value.trim().is_empty()).then(|| value.to_string())
}

/// The folder a download names when the dialog is not asked. A queue add names
/// none, and falls back to the default for a saved folder that is not allowed.
fn saved_folder(settings: &Settings) -> Option<String> {
    non_empty(&settings.download_folder)
}

/// Refuses while a queue run, or a queue session, owns the downloader.
fn queue_free() -> Step {
    if downloader::queue_owns_downloader() {
        return Err(refused(SubmissionRefusal::QueueRunning, QUEUE_RUNNING));
    }
    Ok(())
}

/// Refuse before a folder dialog opens. The install task decides for real.
fn no_manual_download() -> Step {
    if downloader::manual_session_running() {
        return Err(refused(
            SubmissionRefusal::DownloadRunning,
            DOWNLOAD_RUNNING,
        ));
    }
    Ok(())
}

struct Submission {
    app: tauri::AppHandle,
    id: String,
    ticket: SettingsTicket,
}

impl Drop for Submission {
    fn drop(&mut self) {
        IN_FLIGHT
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .remove(&self.id);
    }
}

impl Submission {
    fn not_cancelled(&self) -> Step {
        if invalidated(&self.id) || downloader::request_cancelled(&self.id) {
            return Err(cancelled(CancelReason::Request));
        }
        Ok(())
    }

    /// The settings this submission may use. A wait, so a cancel is checked.
    fn barrier(&self) -> Step<Settings> {
        let settings = crate::settings::barrier_for_media(&self.ticket);
        self.not_cancelled()?;
        settings.map_err(|error| {
            crate::logging::warn(&format!(
                "Refused a submission because its settings could not be used: {}",
                error.message
            ));
            refused(SubmissionRefusal::Settings, error.message)
        })
    }

    /// With "Ask every time" on, one folder for the whole submission. Returns
    /// the settings to use from here on, which a second barrier reads after the
    /// dialog: a cookie or proxy edit refused or changed meanwhile stops here.
    fn ask_folder(
        &self,
        settings: Settings,
        replay: Option<&str>,
    ) -> Step<(Settings, Option<String>)> {
        let needs_grant = || {
            if !crate::validation::requires_folder_grant() {
                return false;
            }
            let configured = replay.unwrap_or(&settings.download_folder);
            let default;
            let path = if configured.is_empty() {
                default = crate::app_state::downloads_dir()
                    .to_string_lossy()
                    .into_owned();
                default.as_str()
            } else {
                configured
            };
            crate::validation::validate_download_path(path).is_err()
        };
        if !settings.ask_download_location && !needs_grant() {
            return Ok((settings, None));
        }
        let pick = pick_download_folder(&self.app);
        self.not_cancelled()?;
        match pick {
            FolderPick::Picked(folder) => Ok((self.barrier()?, Some(folder))),
            FolderPick::Dismissed | FolderPick::Refused => Err(cancelled(CancelReason::Folder)),
            FolderPick::Failed(error) => {
                crate::logging::warn(&format!("The folder dialog failed: {error}"));
                Err(refused(SubmissionRefusal::FolderDialog, DIALOG_FAILED))
            }
        }
    }

    fn run(&self, source: Source, action: SubmissionAction) -> Step<SubmissionReply> {
        match source {
            Source::Activity { id, entire } => self.replay(&id, entire),
            Source::Fields(fields) => {
                let settings = self.barrier()?;
                let links = crate::queue::split_links(&fields.text)
                    .map_err(|error| refused(SubmissionRefusal::Links, error.message))?;
                if action == SubmissionAction::Queue
                    || links.urls.len() > 1
                    || has_multiple_links(&fields.text)
                {
                    self.queue(&fields, links.urls, links.rejected_count, settings)
                } else {
                    self.download(&fields, settings)
                }
            }
        }
    }

    fn queue(
        &self,
        fields: &Fields,
        urls: Vec<String>,
        rejected: usize,
        settings: Settings,
    ) -> Step<SubmissionReply> {
        if urls.is_empty() {
            let ignored = if rejected > 0 {
                format!(" {rejected} ignored as invalid.")
            } else {
                String::new()
            };
            return Err(refused(
                SubmissionRefusal::Links,
                format!("No valid http or https links were found.{ignored}"),
            ));
        }
        // The pickers and playlist belong to the main link, so they apply only
        // to a queue add of exactly that link.
        let main_url = fields.main_url.as_deref().and_then(normalize_queue_url);
        let on_screen = urls.len() == 1 && main_url.as_ref() == urls.first();
        let check = |settings: &Settings| -> Step {
            let choice = choose(settings, fields, on_screen).ok_or_else(|| {
                refused(
                    SubmissionRefusal::Preset,
                    crate::media_info::PRESET_UNRESOLVED,
                )
            })?;
            if choice.playlist_invalid {
                return Err(refused(SubmissionRefusal::Playlist, playlist_message()));
            }
            Ok(())
        };
        check(&settings)?;
        let (settings, picked) = self.ask_folder(settings, None)?;
        check(&settings)?;
        let Some(choice) = choose(&settings, fields, on_screen) else {
            return Err(refused(
                SubmissionRefusal::Preset,
                crate::media_info::PRESET_UNRESOLVED,
            ));
        };
        self.not_cancelled()?;
        let strict = choice.has_options() || picked.is_some();
        let added = crate::queue::add_links(urls, strict, self.id.clone(), |url| {
            choice
                .resolve(&settings, url, picked.as_deref())
                .map(|resolved| resolved.request)
        })
        .into_result()
        .map_err(|error| {
            if invalidated(&self.id) {
                cancelled(CancelReason::Request)
            } else {
                failed(error)
            }
        })?;
        Ok(SubmissionReply::Queued {
            added: added.added,
            skipped: added.skipped,
            rejected,
        })
    }

    fn download(&self, fields: &Fields, settings: Settings) -> Step<SubmissionReply> {
        // The trimmed text itself, not the normalized queue link.
        let url = fields.text.trim();
        let on_screen = fields.main_url_is_text();
        let check = |settings: &Settings| -> Step {
            queue_free()?;
            if url.is_empty() {
                return Err(refused(SubmissionRefusal::Empty, EMPTY));
            }
            if !is_safe_http_url(url) {
                return Err(refused(SubmissionRefusal::Url, BAD_URL));
            }
            let choice = choose(settings, fields, on_screen).ok_or_else(|| {
                refused(
                    SubmissionRefusal::Preset,
                    crate::media_info::PRESET_UNRESOLVED,
                )
            })?;
            if choice.needs_format && !choice.format_chosen {
                return Err(refused(SubmissionRefusal::Format, NO_FORMAT));
            }
            if choice.playlist_invalid {
                return Err(refused(SubmissionRefusal::Playlist, playlist_message()));
            }
            Ok(())
        };
        check(&settings)?;
        no_manual_download()?;
        let (settings, picked) = self.ask_folder(settings, None)?;
        check(&settings)?;
        let Some(choice) = choose(&settings, fields, on_screen) else {
            return Err(refused(
                SubmissionRefusal::Preset,
                crate::media_info::PRESET_UNRESOLVED,
            ));
        };
        let output = picked.or_else(|| saved_folder(&settings));
        let resolved = choice
            .resolve(&settings, url, output.as_deref())
            .map_err(failed)?;
        Ok(self.start(resolved))
    }

    /// Download a stored record again. Its snapshot is complete, so no preset
    /// is consulted and it replays after its preset was deleted.
    fn replay(&self, record_id: &str, entire: bool) -> Step<SubmissionReply> {
        let settings = self.barrier()?;
        queue_free()?;
        let record = crate::activity::find(record_id)
            .ok_or_else(|| refused(SubmissionRefusal::NotFound, NOT_FOUND))?;
        no_manual_download()?;
        let (settings, picked) = self.ask_folder(settings, Some(&record.request.output_path))?;
        queue_free()?;
        let mut request = record.request;
        if entire && downloader::playlist_refused(record.error.as_deref()) {
            request.playlist = Some(entire_playlist());
        }
        if let Some(folder) = picked {
            request.output_path = folder;
        }
        // Loading history checks path syntax only. Revalidate here and fall
        // back to the current tool if the recorded FFmpeg disappeared.
        let stored = serde_json::to_value(request).ok();
        let request = crate::activity::normalize_stored_request(stored.as_ref(), Some(&record.url))
            .ok_or_else(|| {
                refused(SubmissionRefusal::Failed,
                "The saved download options are unavailable. Check the destination and try again.")
            })?;
        self.not_cancelled()?;
        Ok(self.start(crate::download_options::resolve_stored(&settings, request)))
    }

    fn start(&self, resolved: ResolvedDownloadOptions) -> SubmissionReply {
        match downloader::start_manual(resolved, Some(self.id.clone())) {
            Ok((session_id, plan)) => SubmissionReply::Started {
                session_id,
                expect_merge: plan.expect_merge,
                expect_convert: plan.expect_convert,
            },
            Err(conflict) => match conflict.reason {
                Refusal::Cancelled => cancelled(CancelReason::Request),
                Refusal::Busy => refused(SubmissionRefusal::DownloadRunning, DOWNLOAD_RUNNING),
                Refusal::OtherOwner => refused(SubmissionRefusal::QueueRunning, QUEUE_RUNNING),
                Refusal::Unavailable => refused(SubmissionRefusal::Failed, conflict.message),
            },
        }
    }
}

#[tauri::command]
pub async fn submit_download(
    app: tauri::AppHandle,
    request_id: FalliblePayload<String>,
    source: FalliblePayload<SubmissionSource>,
    action: FalliblePayload<SubmissionAction>,
    ticket: FalliblePayload<SettingsTicket>,
) -> IpcResult<SubmissionReply> {
    let payload = || -> Result<_, IpcError> {
        let invalid = "The submission is invalid.";
        let id = request_id.into_typed(VALIDATION_ERROR, "requestId must be a string.")?;
        if !is_request_id(&id) {
            return Err(IpcError::new(
                VALIDATION_ERROR,
                "requestId must be 1 to 64 letters, digits or hyphens.",
            ));
        }
        let source = Source::from(source.into_typed(VALIDATION_ERROR, invalid)?);
        let action = action.into_typed(VALIDATION_ERROR, invalid)?;
        if matches!(source, Source::Activity { .. }) && action == SubmissionAction::Queue {
            return Err(IpcError::new(VALIDATION_ERROR, invalid));
        }
        let ticket = ticket.into_typed(VALIDATION_ERROR, "The settings ticket is invalid.")?;
        let mut requests = IN_FLIGHT.lock().unwrap_or_else(|p| p.into_inner());
        if requests.contains_key(&id) {
            return Err(IpcError::new(
                VALIDATION_ERROR,
                "This request is already pending.",
            ));
        }
        requests.insert(id.clone(), crate::window::closing());
        Ok((Submission { app, id, ticket }, source, action))
    };
    let (submission, source, action) = match payload() {
        Ok(payload) => payload,
        Err(error) => return ipc::from_error(error),
    };
    crate::queue::run_blocking(move || {
        ipc::ok(
            submission
                .run(source, action)
                .unwrap_or_else(|stopped| stopped),
        )
    })
    .await
}

/// What `submit_download` would run for these fields, for the options summary.
/// Reads the saved settings; no ticket, dialog or side effect.
#[tauri::command]
pub async fn describe_submission(
    source: FalliblePayload<SubmissionSource>,
) -> IpcResult<SubmissionDescription> {
    let fields = match source
        .into_typed(VALIDATION_ERROR, "The submission is invalid.")
        .map(Source::from)
    {
        Ok(Source::Fields(fields)) => fields,
        Ok(Source::Activity { .. }) => {
            return ipc::err(VALIDATION_ERROR, "Only the URL fields can be described.")
        }
        Err(error) => return ipc::from_error(error),
    };
    crate::queue::run_blocking(move || describe(&fields).into()).await
}

fn describe(fields: &Fields) -> Result<SubmissionDescription, IpcError> {
    let settings = crate::settings::load_for_network()
        .map_err(|error| IpcError::new(INTERNAL_ERROR, error))?;
    let choice = choose(&settings, fields, fields.main_url_is_text())
        .ok_or_else(|| IpcError::new(VALIDATION_ERROR, crate::media_info::PRESET_UNRESOLVED))?;
    if choice.playlist_invalid {
        return Err(IpcError::new(VALIDATION_ERROR, playlist_message()));
    }
    let output = saved_folder(&settings);
    let request: DownloadRequestOptions = choice
        .resolve(&settings, fields.text.trim(), output.as_deref())?
        .request;
    Ok(SubmissionDescription {
        request,
        needs_format: choice.needs_format,
    })
}
