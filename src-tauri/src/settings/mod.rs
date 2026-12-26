//! Settings: the one owner of their order, derived rules, presets and privacy
//! checks. `migrate` reads any JSON leniently, `presets` and `sections` work out
//! edits, and `transfer` imports and exports. This file holds the state, the
//! file reads and writes, the commands and the barriers.
//! Failure modes: e2e/v5-fixes/persistence/settings-authority.failure-modes.md

mod migrate;
mod presets;
mod sections;
pub mod transfer;

pub use presets::preset_to_request_options;
#[cfg(test)]
pub use transfer::{Exported, Imported};

use crate::constants::*;
use crate::ipc::{
    self, FalliblePayload, IpcError, IpcResult, INTERNAL_ERROR, NEWER_VERSION, NOT_AVAILABLE,
    VALIDATION_ERROR,
};
use crate::types::{
    DockTab, DownloadProfile, GpuType, RejectedSetting, SaveSettingsOutcome, Settings,
    SettingsChange, SettingsChanges, SettingsSaveStatus, SettingsSnapshot, SettingsTicket, Theme,
    UpdateChannel,
};
use crate::updater::ChannelTurn;
#[cfg(feature = "e2e")]
use crate::{ipc::JsonObject, types::SettingsPatchInput};
use migrate::{migrate_profile_settings, migrate_settings, normalized};
use serde_json::Value;
use std::sync::{Condvar, Mutex, MutexGuard, RwLock};
use std::time::Duration;

/// What the running app knows beyond the file, which stays the source of truth.
struct SettingsState {
    /// Advances with every write and every privacy epoch rise.
    revision: u64,
    /// The client whose edits are accepted. Zero until one opens.
    client_id: u64,
    /// Highest `seq` applied for this client, whatever its outcome.
    last_seq: u64,
    /// Why this client's latest save failed. A later successful save clears it.
    failure: Option<String>,
    privacy_epoch: u64,
    /// The cookie and proxy settings as last published.
    privacy: Option<Privacy>,
}

static SETTINGS_LOCK: Mutex<SettingsState> = Mutex::new(SettingsState {
    revision: 0,
    client_id: 0,
    last_seq: 0,
    failure: None,
    privacy_epoch: 0,
    privacy: None,
});
/// Wakes barriers when an edit is applied or the client is replaced.
static EDIT_APPLIED: Condvar = Condvar::new();
/// Save fence. Each save of a settings edit holds it for read from validation
/// through its write. `reset_settings` holds it for write until the
/// restart, so a reset never interleaves with a save that already passed
/// validation, and a save that starts during a reset waits instead of writing
/// over the defaults. Lock order: fence, channel turn, `SETTINGS_LOCK`.
static SAVE_FENCE: RwLock<()> = RwLock::new(());
const MAX_SETTINGS_FILE_BYTES: u64 = 2 * 1024 * 1024;
/// The Windows settings UI offers Firefox alone, so Windows never uses another browser.
const WINDOWS_BROWSER_CHOICE: &str = "firefox";
const BARRIER_TIMEOUT: Duration = Duration::from_secs(10);
/// Settings that decide which private browser context or route media work uses.
const PRIVACY_KEYS: [&str; 3] = ["hookBrowser", "browserChoice", "upstreamProxy"];
pub(crate) const STALE_CLIENT: &str = "These settings come from an earlier window. Try again.";
const PRIVACY_CHANGED: &str =
    "Your saved cookie or proxy settings changed. Review them before retrying.";

fn default_browser_choice() -> &'static str {
    if cfg!(windows) {
        WINDOWS_BROWSER_CHOICE
    } else {
        "chrome"
    }
}

pub fn default_settings() -> Settings {
    Settings {
        settings_version: CURRENT_SETTINGS_VERSION,
        theme: Theme::System,
        show_console_output: false,
        dock_tab: DockTab::Queue,
        dock_collapsed: false,
        download_mode: DownloadProfile::Compatible,
        download_presets: Vec::new(),
        ask_download_location: false,
        advanced_options: false,
        audio_only: false,
        audio_format: "mp3".into(),
        convert_enabled: false,
        convert_format: "mp4".into(),
        keep_original_after_convert: true,
        first_launch: true,
        hook_browser: false,
        browser_choice: default_browser_choice().into(),
        animate_background: true,
        flat_ui: false,
        notifications: true,
        deno_reminder_dismissed: false,
        gpu_acceleration: false,
        gpu_type: GpuType::Auto,
        best_quality: false,
        ffmpeg_path: String::new(),
        upstream_proxy: String::new(),
        download_folder: String::new(),
        hide_support_modal: false,
        check_updates_on_startup: true,
        update_channel: UpdateChannel::Auto,
        write_subtitles: false,
        subtitle_langs: "en".into(),
        embed_thumbnail: false,
        embed_metadata: false,
        sponsorblock_remove: false,
        show_taskbar_progress: true,
    }
}

fn settings_path() -> std::path::PathBuf {
    crate::app_state::data_dir().join("settings.json")
}

/// What the settings file held. Missing and damaged bytes are distinct from a
/// real read error, which is unavailable.
enum SettingsFile {
    Missing,
    Damaged,
    Value(Value),
}

fn read_settings_file() -> Result<SettingsFile, String> {
    let path = settings_path();
    let bytes = match crate::fs_util::read_bounded_bytes(&path, MAX_SETTINGS_FILE_BYTES) {
        Ok(Some(bytes)) => bytes,
        Ok(None) => return Ok(SettingsFile::Missing),
        Err(error) => {
            return Err(format!(
                "ROSI could not read your settings file at {}: {error}. Fix the file's permissions or move it, then restart ROSI.",
                path.display()
            ))
        }
    };
    // Invalid UTF-8 is damaged bytes: a save keeps a recovery copy before
    // replacing it, as it does for unparsable JSON.
    let Ok(raw) = String::from_utf8(bytes) else {
        return Ok(SettingsFile::Damaged);
    };
    match serde_json::from_str::<Value>(&raw) {
        Ok(value @ Value::Object(_)) => Ok(SettingsFile::Value(value)),
        Ok(_) | Err(_) => Ok(SettingsFile::Damaged),
    }
}

fn load_unlocked() -> Settings {
    match read_settings_file() {
        Ok(SettingsFile::Value(value)) => normalized(migrate_profile_settings(&value)),
        Ok(SettingsFile::Missing | SettingsFile::Damaged) => default_settings(),
        // The settings UI keeps its documented defaults and reports the
        // problem separately; network paths use `load_for_network`.
        Err(_) => default_settings(),
    }
}

#[derive(Clone, PartialEq)]
struct Privacy {
    hook_browser: bool,
    browser_choice: String,
    upstream_proxy: String,
}

impl Privacy {
    fn of(settings: &Settings) -> Self {
        Self {
            hook_browser: settings.hook_browser,
            browser_choice: settings.browser_choice.clone(),
            upstream_proxy: settings.upstream_proxy.clone(),
        }
    }

    /// These values with an edit taken exactly as asked.
    fn accepting(mut self, changes: &SettingsChanges) -> Self {
        if let Some(value) = changes.hook_browser {
            self.hook_browser = value;
        }
        if let Some(value) = &changes.browser_choice {
            self.browser_choice.clone_from(value);
        }
        if let Some(value) = &changes.upstream_proxy {
            self.upstream_proxy.clone_from(value);
        }
        self
    }
}

impl SettingsState {
    fn raise_privacy_epoch(&mut self) {
        self.privacy_epoch += 1;
        self.revision += 1;
        crate::preview_cache::invalidate(self.revision);
    }

    /// Records the stored privacy values. A difference from the last published
    /// ones that no accepted edit explains raises the epoch.
    fn publish(&mut self, settings: &Settings) {
        let now = Privacy::of(settings);
        if self.privacy.as_ref().is_some_and(|last| *last != now) {
            self.raise_privacy_epoch();
        }
        self.privacy = Some(now);
    }

    fn snapshot(&self, settings: Settings) -> SettingsSnapshot {
        SettingsSnapshot {
            settings,
            available: true,
            revision: self.revision,
            privacy_epoch: self.privacy_epoch,
            client_id: self.client_id,
        }
    }
}

fn lock_state() -> MutexGuard<'static, SettingsState> {
    SETTINGS_LOCK.lock().unwrap_or_else(|p| p.into_inner())
}

/// Runs one locked step, then, without the lock, emits `settings-changed` if the
/// step advanced the revision. Two emits may arrive out of order; the revision
/// shows it.
fn finish<T>(
    mut state: MutexGuard<'static, SettingsState>,
    step: impl FnOnce(&mut SettingsState) -> T,
) -> T {
    let before = state.revision;
    let value = step(&mut state);
    let event = (state.revision != before)
        .then(|| snapshot_from(read_settings_file(), true).ok())
        .flatten()
        .map(|settings| state.snapshot(settings));
    drop(state);
    if let Some(event) = event {
        // The renderer must also handle a successful import reply arriving first.
        #[cfg(feature = "e2e")]
        if std::fs::remove_file(crate::app_state::data_dir().join("e2e-delay-settings-event"))
            .is_ok()
        {
            std::thread::spawn(move || {
                std::thread::sleep(Duration::from_millis(800));
                crate::app_state::emit("settings-changed", event);
            });
            return value;
        }
        crate::app_state::emit("settings-changed", event);
    }
    value
}

fn locked<T>(step: impl FnOnce(&mut SettingsState) -> T) -> T {
    finish(lock_state(), step)
}

pub fn load() -> Settings {
    let _guard = lock_state();
    load_unlocked()
}

/// Notification contents leave ROSI. Only an explicit choice from a readable,
/// supported file authorizes a send. UI defaults are not consent.
pub fn notifications_enabled() -> bool {
    let _guard = lock_state();
    let Ok(SettingsFile::Value(value)) = read_settings_file() else {
        return false;
    };
    value.get("settingsVersion").is_none_or(|version| {
        version
            .as_u64()
            .is_some_and(|v| (1..=u64::from(CURRENT_SETTINGS_VERSION)).contains(&v))
    }) && value.get("notifications").and_then(Value::as_bool) == Some(true)
}

/// Settings for a network operation. A missing file keeps the documented
/// defaults. An unreadable or damaged file fails closed: the saved proxy and
/// browser choices are unknown, so continuing with defaults could connect
/// directly instead of through the user's proxy.
pub fn load_for_network() -> Result<Settings, String> {
    let _guard = lock_state();
    snapshot_from(read_settings_file(), true)
}

fn write_locked(state: &mut SettingsState, settings: &Settings) -> Result<(), String> {
    let _admission = crate::updater::admit_change().map_err(|error| error.message)?;
    protect_existing_settings()?;
    crate::fs_util::write_json(&settings_path(), settings)?;
    state.revision += 1;
    if !settings.first_launch {
        crate::updater::setup_finished();
    }
    Ok(())
}

fn check_schema(value: &Value) -> Result<(), String> {
    if value
        .get("settingsVersion")
        .and_then(Value::as_f64)
        .is_some_and(|version| version > f64::from(CURRENT_SETTINGS_VERSION))
    {
        return Err("These settings belong to a newer ROSI version. Reopen that version to change settings; this version will preserve the original file.".into());
    }
    Ok(())
}

/// Preserve damaged bytes before a defaults-based save, and never downgrade
/// a newer schema or replace settings that cannot be read safely.
fn protect_existing_settings() -> Result<(), String> {
    crate::fs_util::guard_before_replace(
        &settings_path(),
        MAX_SETTINGS_FILE_BYTES,
        Value::is_object,
        check_schema,
    )
}

/// Settings from an already-read file. A media flush fails closed on damaged
/// or unreadable bytes, so the request cannot read back a defaults file this
/// save just wrote. An ordinary save keeps the documented recovery path:
/// damaged files take the defaults and the write guard keeps their bytes.
fn snapshot_from(file: Result<SettingsFile, String>, for_media: bool) -> Result<Settings, String> {
    match file {
        Ok(SettingsFile::Value(value)) => Ok(normalized(migrate_profile_settings(&value))),
        Ok(SettingsFile::Missing) => Ok(default_settings()),
        Ok(SettingsFile::Damaged) if !for_media => Ok(default_settings()),
        Ok(SettingsFile::Damaged) => Err(format!(
            "ROSI could not read your settings file at {}. The file is damaged, so media requests are paused. Fix or move the file, then restart ROSI.",
            settings_path().display()
        )),
        Err(error) if !for_media => Err(error),
        Err(error) => Err(format!(
            "{error} Media requests are paused until the file is readable."
        )),
    }
}

/// The settings an ordinary save validates and merges against. A transient
/// read failure must propagate: the validator treats a value equal to the
/// snapshot as unchanged, so validating against defaults and then merging over
/// the file would drop an edit back to a default.
fn settings_snapshot() -> Result<Settings, String> {
    snapshot_from(read_settings_file(), false)
}

/// Apply changes to an already-read snapshot and write the result, inside the
/// caller's locked step. `by_client` marks an edit the current client asked for,
/// whose cookie and proxy values it therefore already knows.
fn commit_locked(
    state: &mut SettingsState,
    existing: &Settings,
    changes: SettingsChanges,
    by_client: bool,
) -> Result<Settings, String> {
    state.publish(existing);
    let expected = by_client.then(|| Privacy::of(existing).accepting(&changes));
    let mut merged = existing.clone();
    changes.apply_to(&mut merged);
    // The normalization a loaded file gets, so derived and cleaned values match.
    let merged = serde_json::to_value(&merged).map_err(|error| error.to_string())?;
    let complete = normalized(migrate_profile_settings(&merged));
    if complete.ffmpeg_path != existing.ffmpeg_path
        || complete.gpu_acceleration != existing.gpu_acceleration
    {
        crate::gpu::clear_cache();
    }
    write_locked(state, &complete)?;
    // A successful edit by this client keeps its queued tickets valid. It
    // still retires previews, including lookups finishing after a switch back.
    if complete.upstream_proxy != existing.upstream_proxy
        || complete.hook_browser != existing.hook_browser
        || (complete.hook_browser && complete.browser_choice != existing.browser_choice)
    {
        crate::preview_cache::invalidate(state.revision);
    }
    // Any other writer's change raises the epoch, and so does a client edit that
    // stored something else than asked, such as Firefox on Windows.
    if expected.is_some() {
        state.privacy = expected;
    }
    state.publish(&complete);
    Ok(complete)
}

/// Merge validated changes into the persisted settings.
pub fn save_patch(changes: SettingsChanges) -> Result<Settings, String> {
    locked(|state| {
        let existing = settings_snapshot()?;
        commit_locked(state, &existing, changes, false)
    })
}

pub fn save_all(settings: &Settings) -> Result<(), String> {
    locked(|state| {
        write_locked(state, settings)?;
        state.publish(settings);
        Ok(())
    })
}

/// Validate a ROSI 4 settings object and save it as the ROSI 5 settings.
pub fn import_legacy(raw: &Value) -> Result<(), String> {
    check_schema(raw)?;
    save_all(&normalized(migrate_settings(raw)))
}

fn show_save_error(message: &str) {
    crate::notices::show(
        "Settings Save Error",
        &format!("Failed to save settings: {message}"),
        crate::notices::NoticeKind::Error,
        false,
    );
}

fn report_save_failure(error: &str) {
    crate::logging::error(&format!("Failed to save settings: {error}"));
    show_save_error(error);
}

/// The newer file is kept as-is. Tell the user once per launch instead of on
/// every change.
fn report_newer_file(error: &str) {
    crate::logging::warn(&format!("Settings were not saved: {error}"));
    crate::fs_util::notify_newer_once("Settings");
}

fn log_rejected(rejected: &[RejectedSetting]) {
    for rejected in rejected {
        crate::logging::warn(&format!(
            "Refused setting {}: {}",
            rejected.key, rejected.message
        ));
    }
}

fn refuses_privacy(rejected: &[RejectedSetting]) -> bool {
    rejected
        .iter()
        .any(|rejected| PRIVACY_KEYS.contains(&rejected.key.as_str()))
}

pub(crate) fn report_profile_problem() {
    static REPORTED: std::sync::OnceLock<()> = std::sync::OnceLock::new();
    let path = settings_path();
    let problem = match crate::fs_util::read_bounded(&path, MAX_SETTINGS_FILE_BYTES) {
        Ok(Some(raw)) => match serde_json::from_str::<Value>(&raw) {
            Ok(value @ Value::Object(_)) => check_schema(&value).err(),
            _ => Some("Your settings file is damaged. ROSI is showing defaults and will preserve a recovery copy before saving changes.".to_string()),
        },
        Ok(None) => None,
        Err(error) => Some(format!(
            "ROSI could not read your settings file at {}: {error}. ROSI is showing defaults and will not overwrite it. Check that the file is readable and no larger than 2 MB, fix or move it, then restart ROSI.",
            path.display()
        )),
    }
    .or_else(crate::legacy::recovery_message);
    if let Some(message) = problem {
        REPORTED.get_or_init(|| {
            crate::logging::warn(&message);
            crate::notices::show(
                "ROSI Profile Recovery",
                &message,
                crate::notices::NoticeKind::Warning,
                false,
            );
        });
    }
}

/// Starts a new client: its `seq` restarts and every older client's edits and
/// tickets are refused.
#[tauri::command]
pub async fn open_settings() -> SettingsSnapshot {
    tauri::async_runtime::spawn_blocking(|| {
        report_profile_problem();
        locked(open_client)
    })
    .await
    .unwrap_or_else(|error| {
        crate::logging::error(&format!("Settings read worker failed: {error}"));
        // No client was opened, so every edit from this answer is refused.
        SettingsSnapshot {
            settings: default_settings(),
            available: false,
            revision: 0,
            privacy_epoch: 0,
            client_id: 0,
        }
    })
}

fn open_client(state: &mut SettingsState) -> SettingsSnapshot {
    state.client_id += 1;
    crate::media_info::open_client(state.client_id);
    state.last_seq = 0;
    state.failure = None;
    EDIT_APPLIED.notify_all();
    match snapshot_from(read_settings_file(), true) {
        Ok(settings) => {
            state.publish(&settings);
            state.snapshot(settings)
        }
        // A missing file is first launch. A damaged or inaccessible one is
        // only a temporary view, never authorization to run setup.
        Err(_) => SettingsSnapshot {
            available: false,
            ..state.snapshot(default_settings())
        },
    }
}

#[tauri::command(async)]
pub fn get_default_settings() -> IpcResult<Settings> {
    ipc::ok(default_settings())
}

fn settings_file_is_newer() -> bool {
    crate::fs_util::read_bounded(&settings_path(), MAX_SETTINGS_FILE_BYTES)
        .ok()
        .flatten()
        .and_then(|raw| serde_json::from_str::<Value>(&raw).ok())
        .is_some_and(|value| check_schema(&value).is_err())
}

/// What one save attempt produced, so failure notifications run after
/// `SETTINGS_LOCK` is released.
#[cfg(feature = "e2e")]
enum SaveOutcome {
    Saved(Settings, Vec<RejectedSetting>),
    Refused(IpcError),
    Failed(String),
}

/// The body of `e2e_save_settings`: a whole-patch save outside the edit order.
#[cfg(feature = "e2e")]
pub(crate) fn save_settings_blocking(
    settings: FalliblePayload<JsonObject<SettingsPatchInput>>,
    for_media: bool,
) -> IpcResult<Settings> {
    let _fence = SAVE_FENCE
        .read()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let names_privacy = sections::names_privacy_key(&settings);
    // One fallible snapshot under the settings lock serves both the
    // unchanged-value check and the merge. A patch can include the whole
    // snapshot: values equal to the stored ones are not changes, so they are
    // not validated again (the validator skips them), and a stored FFmpeg path
    // that is missing right now is not reported on every save. Defaulting the
    // snapshot on a read error would count an edit back to a default as
    // unchanged and then merge into the real file, keeping the old value while
    // reporting success. A media flush refuses damaged bytes instead of
    // replacing them with defaults before the request reads them.
    let outcome = locked(|state| {
        let outcome = match snapshot_from(read_settings_file(), for_media) {
            Err(error) => SaveOutcome::Failed(error),
            Ok(existing) => match crate::validation::validate_settings_patch(settings, &existing) {
                Err(error) => SaveOutcome::Refused(error),
                Ok(patch) => {
                    log_rejected(&patch.rejected);
                    if refuses_privacy(&patch.rejected) {
                        state.raise_privacy_epoch();
                    }
                    match commit_locked(state, &existing, patch.changes, false) {
                        Ok(saved) => SaveOutcome::Saved(saved, patch.rejected),
                        Err(error) => SaveOutcome::Failed(error),
                    }
                }
            },
        };
        if names_privacy && matches!(outcome, SaveOutcome::Failed(_)) {
            state.raise_privacy_epoch();
        }
        outcome
    });
    match outcome {
        SaveOutcome::Saved(saved, rejected) if rejected.is_empty() => ipc::ok(saved),
        SaveOutcome::Saved(_, rejected) => {
            // The valid fields were saved. Report the refused ones as a
            // validation error; `details` lists their keys (JSON array) so the
            // renderer can restore just those controls.
            let message = rejected
                .iter()
                .map(|rejected| rejected.message.as_str())
                .collect::<Vec<_>>()
                .join("\n");
            let keys: Vec<&str> = rejected
                .iter()
                .map(|rejected| rejected.key.as_str())
                .collect();
            ipc::from_error(IpcError {
                code: VALIDATION_ERROR,
                message,
                details: serde_json::to_string(&keys).ok(),
            })
        }
        SaveOutcome::Refused(error) => ipc::from_error(error),
        SaveOutcome::Failed(error) if settings_file_is_newer() => {
            // A distinct code, so the close flow can treat the preserved file
            // as durable.
            report_newer_file(&error);
            ipc::err(NEWER_VERSION, error)
        }
        SaveOutcome::Failed(error) => {
            report_save_failure(&error);
            ipc::err(INTERNAL_ERROR, error)
        }
    }
}

/// One edit from the current client. Edits apply in `seq` order; an older or
/// repeated one is refused without changing anything.
#[tauri::command]
pub async fn update_settings(
    client_id: u64,
    seq: u64,
    change: FalliblePayload<SettingsChange>,
    for_media: Option<bool>,
) -> IpcResult<SaveSettingsOutcome> {
    let change = match change.into_typed(VALIDATION_ERROR, "The settings change is invalid.") {
        Ok(change) => change,
        Err(error) => return ipc::from_error(error),
    };
    // Taken on arrival, as `set_update_channel` does, so the newest choice wins.
    let channel_ticket = sections::names_channel(&change).then(crate::updater::next_channel_ticket);
    crate::queue::run_blocking(move || {
        update_settings_blocking(
            client_id,
            seq,
            change,
            channel_ticket,
            for_media.unwrap_or(false),
        )
    })
    .await
}

fn update_settings_blocking(
    client_id: u64,
    seq: u64,
    change: SettingsChange,
    channel_ticket: Option<u64>,
    for_media: bool,
) -> IpcResult<SaveSettingsOutcome> {
    #[cfg(feature = "e2e")]
    if let SettingsChange::E2eBarrier { ticket, lifecycle } = change {
        return e2e_barrier(ticket, lifecycle, seq);
    }
    #[cfg(feature = "e2e")]
    let forced_failure = take_e2e_save_answer();
    #[cfg(not(feature = "e2e"))]
    let forced_failure = None;
    let _fence = SAVE_FENCE
        .read()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let turn = channel_ticket.and_then(ChannelTurn::claim);
    let writes_channel = turn.is_some();
    let selected_channel = sections::selected_channel(&change);
    let applied = locked(|state| {
        apply_edit(
            state,
            client_id,
            seq,
            change,
            writes_channel,
            forced_failure,
            for_media,
        )
    });
    match applied {
        Ok(applied) => {
            log_rejected(&applied.outcome.rejected);
            if let Some(error) = applied.newer_file {
                if let (Some(turn), Some(channel)) = (turn, selected_channel) {
                    turn.commit(channel, Err(error.clone()));
                }
                report_newer_file(&error);
            } else if let Some(turn) = turn {
                turn.saved(
                    applied.outcome.snapshot.settings.update_channel,
                    applied.previous_channel,
                );
            }
            ipc::ok(applied.outcome)
        }
        Err(error) => {
            if error.code == INTERNAL_ERROR {
                if let (Some(turn), Some(channel)) = (turn, selected_channel) {
                    turn.commit(channel, Err(error.message.clone()));
                }
                report_save_failure(&error.message);
            }
            ipc::from_error(error)
        }
    }
}

struct Applied {
    outcome: SaveSettingsOutcome,
    /// Why nothing was written, when a newer ROSI owns the file.
    newer_file: Option<String>,
    previous_channel: UpdateChannel,
}

fn apply_edit(
    state: &mut SettingsState,
    client_id: u64,
    seq: u64,
    change: SettingsChange,
    writes_channel: bool,
    forced_failure: Option<String>,
    for_media: bool,
) -> Result<Applied, IpcError> {
    if client_id == 0 || client_id != state.client_id {
        return Err(IpcError::new(NOT_AVAILABLE, STALE_CLIENT));
    }
    if seq <= state.last_seq {
        return Err(IpcError::new(
            VALIDATION_ERROR,
            "This settings change arrived out of order and was not applied.",
        ));
    }
    // Consumed whatever happens next, so a barrier for it never waits in vain.
    // Waiters run only after this locked step ends.
    state.last_seq = seq;
    EDIT_APPLIED.notify_all();

    #[cfg(feature = "e2e")]
    {
        let hold = crate::app_state::data_dir().join("e2e-hold-settings-lock");
        if hold.is_file() {
            let _ = std::fs::write(&hold, "held");
            let deadline = std::time::Instant::now() + Duration::from_secs(20);
            while hold.is_file() && std::time::Instant::now() < deadline {
                std::thread::sleep(Duration::from_millis(25));
            }
        }
    }

    let names_privacy = sections::names_privacy(&change);
    let failed = |state: &mut SettingsState, error: &str| {
        state.failure = Some(error.to_string());
        if names_privacy {
            state.raise_privacy_epoch();
        }
    };
    // A lookup can retry a visible edit, but must never replace damaged settings
    // with defaults before the media barrier has a chance to reject them.
    let setup = matches!(
        change,
        SettingsChange::SkipSetup | SettingsChange::CompleteSetup { .. }
    );
    let existing = match snapshot_from(read_settings_file(), for_media || setup) {
        Ok(existing) => existing,
        Err(error) => {
            failed(state, &error);
            return Err(IpcError::new(INTERNAL_ERROR, error));
        }
    };
    // Storage can recover, or another writer can finish setup, while the
    // wizard is open. Publish the recovered profile and dismiss the wizard
    // without replacing even one of its preferences.
    if setup && !existing.first_launch {
        state.publish(&existing);
        state.revision += 1;
        return Ok(Applied {
            previous_channel: existing.update_channel,
            outcome: SaveSettingsOutcome {
                snapshot: state.snapshot(existing),
                seq,
                rejected: Vec::new(),
                status: SettingsSaveStatus::Saved,
                preset_id: None,
            },
            newer_file: None,
        });
    }
    let plan = sections::plan(change, &existing, writes_channel)?;
    if refuses_privacy(&plan.rejected) {
        state.raise_privacy_epoch();
    }
    let previous_channel = existing.update_channel;
    let written = match (plan.changes, forced_failure) {
        (None, _) => Ok(None),
        (Some(_), Some(error)) => Err(error),
        (Some(changes), None) => commit_locked(state, &existing, changes, true).map(Some),
    };
    let (settings, status, newer_file) = match written {
        Ok(Some(saved)) => {
            state.failure = None;
            (saved, SettingsSaveStatus::Saved, None)
        }
        Ok(None) => (existing, SettingsSaveStatus::Saved, None),
        Err(error) => {
            failed(state, &error);
            if !settings_file_is_newer() {
                return Err(IpcError::new(INTERNAL_ERROR, error));
            }
            (existing, SettingsSaveStatus::NewerVersion, Some(error))
        }
    };
    Ok(Applied {
        outcome: SaveSettingsOutcome {
            snapshot: state.snapshot(settings),
            seq,
            rejected: plan.rejected,
            status,
            preset_id: plan.preset_id,
        },
        newer_file,
        previous_channel,
    })
}

/// Waits until the ticket's edit has been applied. The returned guard keeps the
/// caller's checks in the same locked step.
fn wait_for_edit(ticket: &SettingsTicket) -> Result<MutexGuard<'static, SettingsState>, IpcError> {
    let stale = || IpcError::new(NOT_AVAILABLE, STALE_CLIENT);
    if ticket.client_id == 0 {
        return Err(stale());
    }
    let (state, _) = EDIT_APPLIED
        .wait_timeout_while(lock_state(), BARRIER_TIMEOUT, |state| {
            state.client_id == ticket.client_id && state.last_seq < ticket.seq
        })
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    if state.client_id != ticket.client_id {
        return Err(stale());
    }
    if state.last_seq < ticket.seq {
        return Err(IpcError::new(
            NOT_AVAILABLE,
            "ROSI is still saving your settings. Try again in a moment.",
        ));
    }
    Ok(state)
}

fn failed_save(error: &str) -> IpcError {
    IpcError::new(
        INTERNAL_ERROR,
        format!("Your last settings change could not be saved. {error}"),
    )
}

/// Older test drivers start a run without a renderer ticket. Bind that run to
/// the current client and epoch too, with all the normal media checks.
#[cfg(feature = "e2e")]
pub(crate) fn current_ticket() -> SettingsTicket {
    let state = lock_state();
    SettingsTicket {
        client_id: state.client_id,
        seq: state.last_seq,
        privacy_epoch: state.privacy_epoch,
    }
}

/// The settings media work may use: every edit up to the ticket is on disk, and
/// the cookie and proxy settings are still the ones the ticket was issued under.
/// Run it on the blocking pool only, and never while holding `SAVE_FENCE`.
pub fn barrier_for_media(ticket: &SettingsTicket) -> Result<Settings, IpcError> {
    barrier_for_lookup(ticket).map(|(settings, _)| settings)
}

/// A lookup must capture its revision in the same locked read as its settings.
pub(crate) fn barrier_for_lookup(ticket: &SettingsTicket) -> Result<(Settings, u64), IpcError> {
    finish(wait_for_edit(ticket)?, |state| {
        let file = read_settings_file();
        if let Ok(SettingsFile::Value(value)) = &file {
            check_schema(value).map_err(|error| IpcError::new(NEWER_VERSION, error))?;
        }
        if let Some(error) = &state.failure {
            return Err(failed_save(error));
        }
        let settings =
            snapshot_from(file, true).map_err(|error| IpcError::new(INTERNAL_ERROR, error))?;
        state.publish(&settings);
        if state.privacy_epoch != ticket.privacy_epoch {
            return Err(IpcError::new(VALIDATION_ERROR, PRIVACY_CHANGED));
        }
        Ok((settings, state.revision))
    })
}

/// Whether ROSI may close, restart or install: every edit up to the ticket is on
/// disk. A newer ROSI's file is preserved on purpose, so it counts as durable.
/// Run it on the blocking pool only, and never while holding `SAVE_FENCE`.
pub fn barrier_for_lifecycle(ticket: &SettingsTicket) -> Result<(), IpcError> {
    let state = wait_for_edit(ticket)?;
    match &state.failure {
        Some(error) if !settings_file_is_newer() => Err(failed_save(error)),
        _ => Ok(()),
    }
}

#[tauri::command]
pub async fn reset_settings(app: tauri::AppHandle) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        // Held through the restart (the write guard is released only when
        // `restart_with` fails), so no save can land after the defaults.
        let _fence = SAVE_FENCE
            .write()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let defaults = default_settings();
        crate::window::restart_with(&app, || save_all(&defaults))
    })
    .await
    .unwrap_or_else(|error| Err(format!("Reset settings worker failed: {error}")))
}

/// E2E only: slows, fails, or both, the next `update_settings`. The spec writes
/// `{"delayMs": n, "fail": bool}`; the file is removed, so it serves one edit.
/// The delay runs before any lock, so a barrier can be waiting on that edit.
#[cfg(feature = "e2e")]
fn take_e2e_save_answer() -> Option<String> {
    let file = crate::app_state::data_dir().join("e2e-settings-save.json");
    let raw = std::fs::read_to_string(&file).ok()?;
    std::fs::remove_file(&file).ok()?;
    let answer: Value = serde_json::from_str(&raw).ok()?;
    if let Some(delay) = answer["delayMs"].as_u64() {
        std::thread::sleep(Duration::from_millis(delay.min(30_000)));
    }
    (answer["fail"] == true).then(|| "E2E forced settings save failure.".to_string())
}

#[cfg(feature = "e2e")]
fn e2e_barrier(
    ticket: SettingsTicket,
    lifecycle: bool,
    seq: u64,
) -> IpcResult<SaveSettingsOutcome> {
    let settings = if lifecycle {
        barrier_for_lifecycle(&ticket).map(|()| load())
    } else {
        barrier_for_media(&ticket)
    };
    settings
        .map(|settings| SaveSettingsOutcome {
            snapshot: lock_state().snapshot(settings),
            seq,
            rejected: Vec::new(),
            status: SettingsSaveStatus::Saved,
            preset_id: None,
        })
        .into()
}
