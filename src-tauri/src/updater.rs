//! In-app updater orchestration. Failure modes: `e2e/v5-fixes/updater-engine/failure-modes.md`.
//!
//! One state thread owns the update identity, the generation fences, and the
//! single-flight locks, the same way `coordinator.rs` owns the queue. It only
//! decides and emits; it never waits on the network, the settings file, or a
//! download. Feed checks, settings reads, downloads and installs run on worker
//! threads, which ask the state thread for each decision through `request` or
//! report results through `submit`.
//!
//! The renderer draws `updater-status` and `updater-progress` and calls the
//! commands at the bottom of this file. It never talks to the updater plugin.

use crate::app_state;
use crate::ipc::FalliblePayload;
use crate::logging;
use crate::platform;
use crate::settings;
use crate::types::{
    CheckOrigin, CheckRefusal, CheckRefusalReason, DownloadOutcome, SettingsChanges,
    SettingsTicket, UpdateChannel, UpdateTransfer, UpdaterErrorKind, UpdaterProgressEvent,
    UpdaterStatusEvent,
};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc::{channel, Sender};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock, RwLock, RwLockReadGuard};
use std::time::{Duration, Instant};
use tauri::AppHandle;
use tauri_plugin_updater::{Update, Updater, UpdaterExt};
use tokio::sync::oneshot;

const CHECK_TIMEOUT: Duration = Duration::from_secs(30);
/// One whole check stops here, including the explicit-target retry, the
/// no-update second lookup and the compact-feed fallback. The renderer's
/// failsafe timer is above this bound, so a manual check gets one outcome
/// instead of a premature timeout followed by a late result.
const CHECK_DEADLINE: Duration = Duration::from_secs(90);
const CHECK_DEADLINE_MESSAGE: &str = "The update check timed out. Please try again later.";
// Bundles carry yt-dlp and FFmpeg, so allow slow connections to finish.
const DOWNLOAD_TIMEOUT: Duration = Duration::from_secs(30 * 60);
const PROGRESS_EMIT_INTERVAL: Duration = Duration::from_millis(100);
const COMPACT_TARGET_SUFFIX: &str = "-app-zst";
const FLATPAK_MANUAL_INSTALL_MESSAGE: &str = "Flatpak builds cannot download or install updates in the app. Install the latest bundle from the release page.";
const RETIRED_PACKAGE_MESSAGE: &str = "DEB and RPM packages are no longer published for ROSI 5. Install the AppImage or Flatpak manually from the latest release to continue receiving updates.";
const CHANNEL_NOT_SAVED: &str =
    "The selected update channel could not be saved before revalidation.";
const DEV_MODE_MESSAGE: &str = "Update checking is not available in development mode.";
const MSSTORE_MESSAGE: &str =
    "Updates for the Microsoft Store version are managed through the Microsoft Store app.";
const CHECK_BUSY_MESSAGE: &str = "Another update action is running. Check again when it finishes.";
/// A mutation holds a read permit until its native owner has accepted it.
/// The install worker drains those permits before the plugin's last settle
/// and keeps the write guard through direct Windows exit. A refusal or a
/// failed launch drops the guard. Shutdown itself must still be able to stop
/// sessions, record completions and flush the queue.
static INSTALL_ADMISSION: RwLock<()> = RwLock::new(());

pub(crate) fn admit_change() -> Result<RwLockReadGuard<'static, ()>, crate::ipc::IpcError> {
    INSTALL_ADMISSION.try_read().map_err(|_| {
        crate::ipc::IpcError::new(
            crate::ipc::NOT_AVAILABLE,
            "ROSI is installing an update. Try again after installation.",
        )
    })
}

/// Ticket source for channel changes. Each call takes the next ticket on arrival.
static CHANNEL_TICKETS: AtomicU64 = AtomicU64::new(0);
/// The newest channel ticket that was saved and handed to the state thread.
/// Held across the save, so an older call can never write after a newer one.
static CHANNEL_COMMITTED: Mutex<u64> = Mutex::new(0);

/// Takes the next channel ticket. Call it when the request arrives, not when it runs.
pub fn next_channel_ticket() -> u64 {
    CHANNEL_TICKETS.fetch_add(1, Ordering::SeqCst) + 1
}

/// One channel write's turn. Holding it keeps later writes waiting, so an older
/// request never writes after a newer one. Dropping it records nothing.
pub struct ChannelTurn {
    ticket: u64,
    committed: MutexGuard<'static, u64>,
}

impl ChannelTurn {
    /// `None` when a newer change already landed.
    pub fn claim(ticket: u64) -> Option<Self> {
        let committed = CHANNEL_COMMITTED
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        (ticket > *committed).then_some(Self { ticket, committed })
    }

    pub(crate) fn commit(mut self, channel: UpdateChannel, saved: Result<(), String>) {
        *self.committed = self.ticket;
        submit(Command::ChannelChanged { channel, saved });
    }

    /// Records a settings save that wrote `channel` over `previous`. The updater
    /// hears of it only when that changes something, so an Application reset that
    /// leaves the channel alone starts no check.
    pub fn saved(mut self, channel: UpdateChannel, previous: UpdateChannel) {
        let unsaved =
            request(|reply| Command::ChannelReady { reply }).is_some_and(|ready| ready.is_err());
        // Microsoft Store builds have no channel setting.
        if (channel != previous || unsaved) && platform::distribution_channel() != "msstore" {
            self.commit(channel, Ok(()));
        } else {
            *self.committed = self.ticket;
        }
    }
}

/// A feed answer the user may install. `bytes` is set once the download
/// completed and its target was confirmed; install consumes them.
struct Candidate {
    update: Update,
    version: String,
    target: Option<String>,
    sequence: u64,
    bytes: Option<Arc<Vec<u8>>>,
}

struct ActiveDownload {
    candidate: u64,
    generation: u64,
    started_at: Instant,
    last_emit: Option<Instant>,
    progress: Option<UpdaterProgressEvent>,
    /// Wakes the transfer worker, which drops its download future and so closes
    /// the connection. Sent once, by a cancel or a channel change.
    stop: oneshot::Sender<()>,
}

#[derive(Default)]
struct State {
    /// Bumped by every check, channel change, download start and cancel.
    checks: u64,
    /// Origin of the newest check. Stale checks never reach an emit, because
    /// their generation no longer matches `checks`.
    check_origin: Option<CheckOrigin>,
    /// A manual check was accepted and its one manual-origin outcome has not
    /// been emitted. Background checks that start meanwhile take over that
    /// outcome instead of silently invalidating the waiting check.
    manual_waiting: bool,
    /// Bumped by download start and cancel; a download is current only while it matches.
    downloads: u64,
    sequence: u64,
    pending: Option<Candidate>,
    /// Sequence of the candidate whose install already ran; restart retries use it.
    installed: Option<u64>,
    active: Option<ActiveDownload>,
    installing: bool,
    install_started: bool,
    recheck_after_install: bool,
    /// The channel the update identity was last validated for.
    known_channel: Option<UpdateChannel>,
    channel_unsaved: bool,
    flatpak: bool,
}

enum DownloadStart {
    Refused(DownloadOutcome),
    Start {
        generation: u64,
        update: Box<Update>,
        stopped: oneshot::Receiver<()>,
    },
}

enum CheckStart {
    Started {
        generation: u64,
        /// The origin the check actually serves. A background check adopts
        /// `Manual` while a manual outcome is still waiting.
        origin: CheckOrigin,
    },
    /// The engine is held by a live download or install. The caller is told why.
    Refused {
        refusal: CheckRefusal,
        generation: u64,
    },
}

enum InstallStart {
    Quiet,
    Proceed {
        sequence: u64,
        update: Box<Update>,
        bytes: Arc<Vec<u8>>,
        already_installed: bool,
    },
}

enum InstallGate {
    Stop,
    Fail(String),
    Proceed,
}

enum InstallOutcome {
    Quiet,
    Failed(String),
    Restarted,
}

/// What a check does next: finish, or start over with a new generation.
enum Step {
    Finished(Option<CheckRefusal>),
    Recheck,
}

enum Command {
    BeginCheck {
        origin: CheckOrigin,
        reply: Sender<CheckStart>,
    },
    CheckCurrent {
        generation: u64,
        reply: Sender<bool>,
    },
    SetFlatpak(bool),
    ChannelReady {
        reply: Sender<Result<(), String>>,
    },
    TargetKnown {
        generation: u64,
        target: Option<String>,
        reply: Sender<bool>,
    },
    Decide {
        generation: u64,
        target: Option<String>,
        confirmed: Option<String>,
        candidate: Option<Box<Update>>,
        current_version: String,
        reply: Sender<bool>,
    },
    CheckFailed {
        generation: u64,
        checked: Option<Option<String>>,
        confirmed: Option<Result<Option<String>, String>>,
        message: String,
        reply: Sender<bool>,
    },
    /// A started check ended without emitting a status: a refusal returned to
    /// its caller, or an adopted refusal that must become the manual error.
    CheckEnded {
        generation: u64,
        /// Report this refusal as the waiting manual check's one feed error.
        refusal: Option<String>,
        reply: Sender<()>,
    },
    BeginDownload {
        candidate_id: u64,
        reply: Sender<DownloadStart>,
    },
    DownloadProgress {
        generation: u64,
        transferred: u64,
        total: u64,
    },
    FinishDownload {
        generation: u64,
        result: Result<Vec<u8>, String>,
        confirmed: Option<Result<Option<String>, String>>,
        reply: Sender<DownloadOutcome>,
    },
    Transfer {
        reply: Sender<Option<UpdateTransfer>>,
    },
    CancelDownload {
        candidate_id: Option<u64>,
        generation: Option<u64>,
    },
    ChannelChanged {
        channel: UpdateChannel,
        saved: Result<(), String>,
    },
    BeginInstall {
        candidate_id: u64,
        reply: Sender<InstallStart>,
    },
    ConfirmInstall {
        sequence: u64,
        confirmed: Result<Option<String>, String>,
        reply: Sender<InstallGate>,
    },
    InstallWritten {
        sequence: u64,
        reply: Sender<bool>,
    },
    FinishInstall {
        sequence: u64,
        outcome: InstallOutcome,
    },
}

fn engine() -> &'static Sender<Command> {
    static ENGINE: OnceLock<Sender<Command>> = OnceLock::new();
    ENGINE.get_or_init(|| {
        let (sender, receiver) = channel();
        std::thread::spawn(move || {
            let mut state = State::default();
            for command in receiver {
                state.handle(command);
            }
        });
        sender
    })
}

/// Send a command and wait for its reply. Never call this from the state thread.
fn request<T>(build: impl FnOnce(Sender<T>) -> Command) -> Option<T> {
    let (reply, answer) = channel();
    engine().send(build(reply)).ok()?;
    answer.recv().ok()
}

fn submit(command: Command) {
    let _ = engine().send(command);
}

fn is_current(generation: u64) -> bool {
    request(|reply| Command::CheckCurrent { generation, reply }).unwrap_or(false)
}

const STARTUP_CHECK_DELAY: Duration = Duration::from_secs(2);

/// Set by the first readiness report of this process.
static STARTUP_ARMED: AtomicBool = AtomicBool::new(false);
/// Set while the startup check waits for first-launch setup to finish.
static AWAITING_SETUP: AtomicBool = AtomicBool::new(false);

/// The renderer is ready. Schedules the one startup check; later reports, such
/// as after a page reload, do nothing.
pub fn renderer_ready() {
    if !STARTUP_ARMED.swap(true, Ordering::SeqCst) {
        schedule_startup_check();
    }
}

/// Settings were saved with setup completed or skipped. Cheap, and safe to call
/// while the settings lock is held.
pub fn setup_finished() {
    if AWAITING_SETUP.swap(false, Ordering::SeqCst) {
        schedule_startup_check();
    }
}

fn schedule_startup_check() {
    std::thread::spawn(|| {
        std::thread::sleep(STARTUP_CHECK_DELAY);
        startup_check();
    });
}

/// Checks once, from the settings as they are now.
fn startup_check() {
    if window_is_leaving() {
        return record_startup("shutdown");
    }
    if platform::distribution_channel() == "msstore" {
        return record_startup("store");
    }
    // Marked before the read, so a setup that finishes meanwhile is not missed.
    AWAITING_SETUP.store(true, Ordering::SeqCst);
    let settings = settings::load();
    if settings.first_launch {
        return record_startup("firstLaunch");
    }
    if !AWAITING_SETUP.swap(false, Ordering::SeqCst) {
        // A save in between took the check over.
        return;
    }
    if !settings.check_updates_on_startup {
        return record_startup("disabled");
    }
    if !is_packaged_build() {
        return record_startup("unpackaged");
    }
    record_startup("checked");
    let _ = start_check(CheckOrigin::Background);
}

fn window_is_leaving() -> bool {
    crate::window::shutdown_started()
        || crate::window::APP_QUITTING.load(std::sync::atomic::Ordering::SeqCst)
}

fn is_packaged_build() -> bool {
    e2e_override(|config| config.is_packaged).unwrap_or_else(platform::is_packaged)
}

fn record_startup(decision: &'static str) {
    #[cfg(feature = "e2e")]
    e2e_probe::record_startup(decision);
    #[cfg(not(feature = "e2e"))]
    let _ = decision;
}

/// Checks the feed without a caller: startup, channel changes, and rechecks.
fn spawn_check() {
    std::thread::spawn(|| {
        let _ = start_check(CheckOrigin::Background);
    });
}

impl State {
    fn handle(&mut self, command: Command) {
        match command {
            Command::BeginCheck { origin, reply } => {
                let _ = reply.send(self.begin_check(origin));
            }
            Command::CheckCurrent { generation, reply } => {
                let _ = reply.send(self.checks == generation);
            }
            Command::SetFlatpak(flatpak) => self.flatpak = flatpak,
            Command::ChannelReady { reply } => {
                let _ = reply.send(if self.channel_unsaved {
                    Err(CHANNEL_NOT_SAVED.into())
                } else {
                    Ok(())
                });
            }
            Command::TargetKnown {
                generation,
                target,
                reply,
            } => {
                let _ = reply.send(self.target_known(generation, target));
            }
            Command::Decide {
                generation,
                target,
                confirmed,
                candidate,
                current_version,
                reply,
            } => {
                let _ = reply.send(self.decide(
                    generation,
                    target,
                    confirmed,
                    candidate,
                    current_version,
                ));
            }
            Command::CheckFailed {
                generation,
                checked,
                confirmed,
                message,
                reply,
            } => {
                let _ = reply.send(self.check_failed(generation, checked, confirmed, message));
            }
            Command::CheckEnded {
                generation,
                refusal,
                reply,
            } => {
                self.check_ended(generation, refusal);
                let _ = reply.send(());
            }
            Command::BeginDownload {
                candidate_id,
                reply,
            } => {
                let _ = reply.send(self.begin_download(candidate_id));
            }
            Command::DownloadProgress {
                generation,
                transferred,
                total,
            } => self.download_progress(generation, transferred, total),
            Command::FinishDownload {
                generation,
                result,
                confirmed,
                reply,
            } => {
                let _ = reply.send(self.finish_download(generation, result, confirmed));
            }
            Command::Transfer { reply } => {
                let _ = reply.send(self.transfer());
            }
            Command::CancelDownload {
                candidate_id,
                generation,
            } => {
                if self.active.as_ref().is_some_and(|active| {
                    candidate_id.is_none_or(|id| active.candidate == id)
                        && generation.is_none_or(|id| active.generation == id)
                }) {
                    self.cancel_download();
                }
            }
            Command::ChannelChanged { channel, saved } => self.channel_changed(channel, saved),
            Command::BeginInstall {
                candidate_id,
                reply,
            } => {
                let _ = reply.send(self.begin_install(candidate_id));
            }
            Command::ConfirmInstall {
                sequence,
                confirmed,
                reply,
            } => {
                let _ = reply.send(self.confirm_install(sequence, confirmed));
            }
            Command::InstallWritten { sequence, reply } => {
                let _ = reply.send(self.install_written(sequence));
            }
            Command::FinishInstall { sequence, outcome } => self.finish_install(sequence, outcome),
        }
    }

    fn busy(&self) -> bool {
        self.active.is_some() || self.installing
    }

    fn pending_sequence(&self) -> Option<u64> {
        self.pending.as_ref().map(|candidate| candidate.sequence)
    }

    /// Drops the candidate and the installed marker together.
    fn release(&mut self) {
        self.pending = None;
        self.installed = None;
    }

    /// Stops the active transfer and releases the engine and its candidate at
    /// once. The worker drops the transfer when it sees the stop; its report
    /// carries a stale generation, so it changes nothing.
    fn stop_active_download(&mut self) -> bool {
        let Some(active) = self.active.take() else {
            return false;
        };
        let _ = active.stop.send(());
        self.downloads += 1;
        if self.pending_sequence() == Some(active.candidate) {
            self.release();
        }
        true
    }

    fn begin_check(&mut self, origin: CheckOrigin) -> CheckStart {
        // A manual check owns the renderer's spinner until one manual-origin
        // outcome is emitted. A background check that starts while it waits
        // (startup, channel change, download recheck) takes over that outcome,
        // so the manual wait is never stranded by the generation bump.
        let adopted = origin == CheckOrigin::Background && self.manual_waiting;
        let origin = if adopted { CheckOrigin::Manual } else { origin };
        self.checks += 1;
        self.check_origin = Some(origin);
        if self.busy() {
            let refusal = CheckRefusal {
                reason: CheckRefusalReason::Busy,
                message: CHECK_BUSY_MESSAGE.into(),
            };
            if adopted {
                // Nothing else will report for this generation; settle the
                // waiting manual check once instead of leaving it loading.
                self.check_ended(self.checks, Some(refusal.message.clone()));
            }
            return CheckStart::Refused {
                refusal,
                generation: self.checks,
            };
        }
        if origin == CheckOrigin::Manual {
            self.manual_waiting = true;
        }
        emit_status(UpdaterStatusEvent::Checking { origin });
        CheckStart::Started {
            generation: self.checks,
            origin,
        }
    }

    /// Emits a feed-check outcome. A manual-origin outcome ends the one manual
    /// check the renderer is waiting for; background outcomes stay silent.
    fn emit_check_status(&mut self, event: UpdaterStatusEvent) {
        if self.current_origin() == CheckOrigin::Manual {
            self.manual_waiting = false;
        }
        emit_status(event);
    }

    /// Ends a started check that produced no status event. A refusal is
    /// reported as a feed error when it belongs to a waiting manual check.
    fn check_ended(&mut self, generation: u64, refusal: Option<String>) {
        if self.checks != generation {
            return;
        }
        if let Some(message) = refusal {
            let origin = self.current_origin();
            if origin == CheckOrigin::Manual {
                // The settled wait already got its one outcome. A recheck that
                // is refused after a download or install took the engine must
                // not add a stale error for the manual check it superseded.
                if !self.manual_waiting {
                    return;
                }
                self.manual_waiting = false;
            }
            emit_status(UpdaterStatusEvent::Error {
                message,
                kind: UpdaterErrorKind::Feed,
                origin: Some(origin),
            });
        } else if self.check_origin == Some(CheckOrigin::Manual) {
            self.manual_waiting = false;
        }
    }

    /// Ends a manual check whose generation a download or install is about to
    /// invalidate. Neither action starts a replacement check, so the worker is
    /// fenced and the one manual-origin outcome is emitted here. A download or
    /// install already owns the rest of the UI.
    fn settle_manual_check(&mut self) {
        if !self.manual_waiting {
            return;
        }
        self.manual_waiting = false;
        emit_status(UpdaterStatusEvent::Error {
            message: CHECK_BUSY_MESSAGE.into(),
            kind: UpdaterErrorKind::Feed,
            origin: Some(CheckOrigin::Manual),
        });
    }

    /// The origin of the check the state thread is currently serving.
    fn current_origin(&self) -> CheckOrigin {
        self.check_origin.unwrap_or(CheckOrigin::Background)
    }

    /// Returns false when the check must stop. A pending candidate for another
    /// target is released here, before the feed is asked.
    fn target_known(&mut self, generation: u64, target: Option<String>) -> bool {
        if self.checks != generation || self.busy() {
            return false;
        }
        let installed_candidate = self.installed.and_then(|installed| {
            self.pending
                .as_ref()
                .filter(|candidate| candidate.sequence == installed)
                .map(|candidate| (candidate.sequence, candidate.version.clone()))
        });
        if let Some((candidate_id, version)) = installed_candidate {
            self.emit_check_status(UpdaterStatusEvent::Downloaded {
                candidate_id,
                version,
            });
            return false;
        }
        if self.pending.as_ref().is_some_and(|c| c.target != target) {
            self.release();
        }
        true
    }

    fn decide(
        &mut self,
        generation: u64,
        target: Option<String>,
        confirmed: Option<String>,
        candidate: Option<Box<Update>>,
        current_version: String,
    ) -> bool {
        if self.checks != generation || self.busy() {
            return false;
        }
        if confirmed != target {
            // The channel moved during the feed request; this result is for the old one.
            if self.pending.as_ref().is_some_and(|c| c.target != confirmed) {
                self.release();
            }
            return true;
        }
        let Some(update) = candidate else {
            if self.pending.as_ref().is_some_and(|c| c.target == target) {
                let downloaded = self
                    .pending
                    .as_ref()
                    .filter(|c| c.bytes.is_some())
                    .map(|c| (c.sequence, c.version.clone()));
                if let Some((candidate_id, version)) = downloaded {
                    self.emit_check_status(UpdaterStatusEvent::Downloaded {
                        candidate_id,
                        version,
                    });
                    return false;
                }
                self.release();
            }
            let origin = self.current_origin();
            self.emit_check_status(UpdaterStatusEvent::NotAvailable {
                is_beta: is_beta_version(&current_version),
                version: current_version,
                origin,
            });
            return false;
        };
        let version = update.version.clone();
        let reused = self
            .pending
            .as_ref()
            .filter(|pending| {
                pending.version == version && pending.target == target && pending.bytes.is_some()
            })
            .map(|pending| (pending.sequence, pending.version.clone()));
        if let Some((candidate_id, version)) = reused {
            self.emit_check_status(UpdaterStatusEvent::Downloaded {
                candidate_id,
                version,
            });
            return false;
        }
        self.release();
        self.sequence += 1;
        let sequence = self.sequence;
        let release_notes = update.body.clone();
        self.pending = Some(Candidate {
            update: *update,
            version: version.clone(),
            target,
            sequence,
            bytes: None,
        });
        let is_beta = is_beta_version(&version);
        let manual_install = self.flatpak;
        let origin = self.current_origin();
        self.emit_check_status(UpdaterStatusEvent::Available {
            candidate_id: sequence,
            is_beta,
            version,
            release_notes,
            manual_install,
            origin,
        });
        false
    }

    /// A feed or target error. Re-resolves the target when the check had one,
    /// and restarts the check if the channel moved meanwhile.
    fn check_failed(
        &mut self,
        generation: u64,
        checked: Option<Option<String>>,
        confirmed: Option<Result<Option<String>, String>>,
        message: String,
    ) -> bool {
        if self.checks != generation {
            return false;
        }
        if let Some(checked) = checked {
            match confirmed {
                Some(Ok(target)) if target != checked => {
                    if self.pending.as_ref().is_some_and(|c| c.target != target) {
                        self.release();
                    }
                    return true;
                }
                Some(Ok(_)) => {}
                // A failed re-resolve is silent for a background check, but a
                // waiting manual check still needs its one outcome.
                Some(Err(_)) | None => {
                    if self.current_origin() == CheckOrigin::Manual {
                        self.emit_check_status(UpdaterStatusEvent::Error {
                            message: message.clone(),
                            kind: UpdaterErrorKind::Feed,
                            origin: Some(CheckOrigin::Manual),
                        });
                    }
                    return false;
                }
            }
        }
        let origin = self.current_origin();
        self.emit_check_status(UpdaterStatusEvent::Error {
            message,
            kind: UpdaterErrorKind::Feed,
            origin: Some(origin),
        });
        false
    }

    fn transfer(&self) -> Option<UpdateTransfer> {
        let pending = self.pending.as_ref()?;
        if let Some(active) = &self.active {
            return Some(UpdateTransfer::Downloading {
                generation: active.generation,
                candidate_id: active.candidate,
                version: pending.version.clone(),
                progress: active.progress.clone(),
            });
        }
        (pending.bytes.is_some() && !self.installing && self.installed.is_none()).then(|| {
            UpdateTransfer::Downloaded {
                generation: self.downloads,
                candidate_id: pending.sequence,
                version: pending.version.clone(),
            }
        })
    }

    fn begin_download(&mut self, candidate_id: u64) -> DownloadStart {
        if self.flatpak {
            return DownloadStart::Refused(DownloadOutcome::error(FLATPAK_MANUAL_INSTALL_MESSAGE));
        }
        let Some(pending) = self.pending.as_ref() else {
            return DownloadStart::Refused(DownloadOutcome::cancelled());
        };
        if pending.sequence != candidate_id {
            return DownloadStart::Refused(DownloadOutcome::cancelled());
        }
        if self.active.is_some() {
            return DownloadStart::Refused(DownloadOutcome::error(
                "A download is already in progress.",
            ));
        }
        if self.installing || self.installed == Some(pending.sequence) {
            return DownloadStart::Refused(DownloadOutcome::error(
                "This update is already being installed.",
            ));
        }
        let sequence = pending.sequence;
        let update = pending.update.clone();
        self.settle_manual_check();
        self.checks += 1;
        self.downloads += 1;
        let generation = self.downloads;
        let (stop, stopped) = oneshot::channel();
        self.active = Some(ActiveDownload {
            candidate: sequence,
            generation,
            started_at: Instant::now(),
            last_emit: None,
            progress: None,
            stop,
        });
        DownloadStart::Start {
            generation,
            update: Box::new(update),
            stopped,
        }
    }

    /// The download's generation is still the latest and its candidate is still pending.
    fn download_is_current(&self, generation: u64, sequence: u64) -> bool {
        self.downloads == generation && self.pending_sequence() == Some(sequence)
    }

    fn download_progress(&mut self, generation: u64, transferred: u64, total: u64) {
        let Some(active) = self.active.as_ref() else {
            return;
        };
        if active.generation != generation
            || !self.download_is_current(generation, active.candidate)
        {
            return;
        }
        let Some(active) = self.active.as_mut() else {
            return;
        };
        let now = Instant::now();
        if active
            .last_emit
            .is_some_and(|last| now.duration_since(last) < PROGRESS_EMIT_INTERVAL)
        {
            return;
        }
        active.last_emit = Some(now);
        let elapsed = now
            .duration_since(active.started_at)
            .as_secs_f64()
            .max(0.001);
        let percent = if total > 0 {
            (transferred as f64 / total as f64 * 100.0).min(100.0)
        } else {
            0.0
        };
        // `total` stays 0 when the server sent no Content-Length; the renderer
        // then shows received bytes and speed instead of a percentage.
        let progress = UpdaterProgressEvent {
            percent,
            bytes_per_second: transferred as f64 / elapsed,
            transferred,
            total,
        };
        active.progress = Some(progress.clone());
        emit_progress(progress);
    }

    /// Decides the outcome of a download that finished or failed. A transfer
    /// stopped by a cancel or a channel change has already released the engine,
    /// so its late report matches no active download and is dropped here.
    fn finish_download(
        &mut self,
        generation: u64,
        result: Result<Vec<u8>, String>,
        confirmed: Option<Result<Option<String>, String>>,
    ) -> DownloadOutcome {
        let Some(active) = self
            .active
            .take_if(|active| active.generation == generation)
        else {
            return DownloadOutcome::cancelled();
        };
        let sequence = active.candidate;
        let current = self.download_is_current(generation, sequence);
        let mut recheck = false;
        let outcome = match result {
            Err(message) => {
                if current {
                    emit_status(UpdaterStatusEvent::Error {
                        message: message.clone(),
                        kind: UpdaterErrorKind::Download,
                        origin: None,
                    });
                    DownloadOutcome::error(message)
                } else {
                    DownloadOutcome::cancelled()
                }
            }
            Ok(bytes) => match (current, confirmed) {
                (true, Some(Ok(effective))) => {
                    let target = self.pending.as_ref().and_then(|c| c.target.clone());
                    if effective != target {
                        // The channel moved while the bytes arrived; drop them and recheck.
                        self.release();
                        recheck = true;
                        DownloadOutcome::cancelled()
                    } else {
                        if let Some(candidate) = self.pending.as_mut() {
                            candidate.bytes = Some(Arc::new(bytes));
                            emit_status(UpdaterStatusEvent::Downloaded {
                                candidate_id: candidate.sequence,
                                version: candidate.version.clone(),
                            });
                        }
                        DownloadOutcome::success()
                    }
                }
                (true, Some(Err(message))) => {
                    self.release();
                    emit_status(UpdaterStatusEvent::Error {
                        message: message.clone(),
                        kind: UpdaterErrorKind::Download,
                        origin: None,
                    });
                    DownloadOutcome::error(message)
                }
                _ => DownloadOutcome::cancelled(),
            },
        };
        // The finally block: a download that saw a target change releases its
        // candidate; a recheck starts once nothing else runs.
        if recheck {
            if self.pending_sequence() == Some(sequence) {
                self.release();
            }
            if !self.installing {
                spawn_check();
            }
        }
        outcome
    }

    fn cancel_download(&mut self) {
        if !self.stop_active_download() {
            return;
        }
        self.checks += 1;
        emit_status(UpdaterStatusEvent::Cancelled);
    }

    fn channel_changed(&mut self, channel: UpdateChannel, saved: Result<(), String>) {
        // A save that failed earlier counts as a change once it finally succeeds.
        let was_unsaved = self.channel_unsaved;
        self.channel_unsaved = saved.is_err();
        let changed = self.known_channel != Some(channel) || (was_unsaved && saved.is_ok());
        self.known_channel = Some(channel);
        if !changed {
            return;
        }
        self.checks += 1;
        if self.installing {
            self.recheck_after_install = true;
            if !self.install_started && self.pending.is_some() {
                self.release();
            }
            return;
        }
        // A transfer for the old channel stops at once, as a cancel stops it, and
        // the check for the new channel starts without waiting for it.
        if self.stop_active_download() {
            emit_status(UpdaterStatusEvent::Cancelled);
        } else if self.pending.is_some() {
            self.release();
        }
        spawn_check();
    }

    fn begin_install(&mut self, candidate_id: u64) -> InstallStart {
        if self.flatpak {
            emit_status(UpdaterStatusEvent::Error {
                message: FLATPAK_MANUAL_INSTALL_MESSAGE.into(),
                kind: UpdaterErrorKind::Install,
                origin: None,
            });
            return InstallStart::Quiet;
        }
        let Some(pending) = self.pending.as_ref() else {
            return InstallStart::Quiet;
        };
        if pending.sequence != candidate_id {
            return InstallStart::Quiet;
        }
        let Some(bytes) = pending.bytes.clone() else {
            emit_status(UpdaterStatusEvent::Error {
                message: "No downloaded update is ready to install.".into(),
                kind: UpdaterErrorKind::Install,
                origin: None,
            });
            return InstallStart::Quiet;
        };
        if self.installing || self.active.is_some() {
            return InstallStart::Quiet;
        }
        let sequence = pending.sequence;
        let update = pending.update.clone();
        let already_installed = self.installed == Some(sequence);
        self.settle_manual_check();
        self.checks += 1;
        self.installing = true;
        #[cfg(feature = "e2e")]
        e2e_probe::record_install_start();
        self.install_started = already_installed;
        InstallStart::Proceed {
            sequence,
            update: Box::new(update),
            bytes,
            already_installed,
        }
    }

    fn downloaded_candidate_is(&self, sequence: u64) -> bool {
        self.pending
            .as_ref()
            .is_some_and(|c| c.sequence == sequence && c.bytes.is_some())
    }

    fn confirm_install(
        &mut self,
        sequence: u64,
        confirmed: Result<Option<String>, String>,
    ) -> InstallGate {
        if !self.downloaded_candidate_is(sequence) {
            return InstallGate::Stop;
        }
        match confirmed {
            Err(message) => InstallGate::Fail(message),
            Ok(effective) => {
                let target = self.pending.as_ref().and_then(|c| c.target.clone());
                if effective != target {
                    self.release();
                    self.recheck_after_install = true;
                    InstallGate::Stop
                } else {
                    self.install_started = true;
                    InstallGate::Proceed
                }
            }
        }
    }

    fn install_written(&mut self, sequence: u64) -> bool {
        if !self.downloaded_candidate_is(sequence) {
            return false;
        }
        self.installed = Some(sequence);
        true
    }

    fn finish_install(&mut self, sequence: u64, outcome: InstallOutcome) {
        match outcome {
            InstallOutcome::Quiet => {}
            InstallOutcome::Failed(message) => {
                if self.pending_sequence() == Some(sequence) {
                    emit_status(UpdaterStatusEvent::Error {
                        message,
                        kind: UpdaterErrorKind::Install,
                        origin: None,
                    });
                }
            }
            InstallOutcome::Restarted => {
                if self.pending_sequence() == Some(sequence) {
                    self.release();
                }
            }
        }
        self.installing = false;
        self.install_started = false;
        if self.recheck_after_install && self.active.is_none() {
            self.recheck_after_install = false;
            spawn_check();
        }
    }
}

fn emit_status(event: UpdaterStatusEvent) {
    app_state::emit("updater-status", event);
}

fn emit_progress(event: UpdaterProgressEvent) {
    app_state::emit("updater-progress", event);
}

/// `true` for the prerelease channels the renderer used to match with a regex.
pub fn is_beta_version(version: &str) -> bool {
    let lower = version.to_ascii_lowercase();
    lower.contains("-beta") || lower.contains("-alpha") || lower.contains("-rc")
}

/// The target a packaged macOS app used before per-arch zstd feeds existed.
fn legacy_target(compact: &str) -> Option<String> {
    compact
        .contains("-beta-")
        .then(|| compact[..compact.len() - "-zst".len()].to_string())
}

/// `linux-beta-<arch>-(deb|rpm)`: packages retired in ROSI 5.
fn retired_package_message(beta_target: &str) -> Option<&'static str> {
    let lower = beta_target.to_ascii_lowercase();
    let rest = lower.strip_prefix("linux-beta-")?;
    let (arch, kind) = rest.rsplit_once('-')?;
    let arch_ok = !arch.is_empty()
        && arch
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_');
    (arch_ok && (kind == "deb" || kind == "rpm")).then_some(RETIRED_PACKAGE_MESSAGE)
}

fn current_version(app: &AppHandle) -> String {
    app.package_info().version.to_string()
}

fn beta_target() -> String {
    e2e_override(|config| config.beta_target.clone())
        .unwrap_or_else(platform::get_beta_updater_target)
}

fn compact_target(beta: bool) -> Option<String> {
    if e2e_override(|config| config.disable_compact.then_some(())).is_some() {
        return None;
    }
    e2e_override(|config| config.compact_target.clone())
        .or_else(|| platform::get_compact_updater_target(beta))
}

/// The channel's target, as the renderer used to compute it. The channel is
/// read from settings, which `set_update_channel` writes before it revalidates.
fn resolve_target(app: &AppHandle) -> Result<Option<String>, String> {
    request(|reply| Command::ChannelReady { reply })
        .unwrap_or_else(|| Err("The update engine is not running.".into()))?;
    let channel = settings::load().update_channel;
    let beta = match channel {
        UpdateChannel::Beta => true,
        UpdateChannel::Auto => is_beta_version(&current_version(app)),
        UpdateChannel::Stable => false,
    };
    if let Some(target) = compact_target(beta) {
        return Ok(Some(target));
    }
    Ok(beta.then(beta_target))
}

fn build_updater(app: &AppHandle, target: Option<String>) -> Result<Updater, String> {
    let mut builder = app.updater_builder().timeout(check_timeout());
    let explicit = target.is_some();
    if let Some(target) = target {
        builder = builder.target(target);
    }
    let fixture = e2e_override(|config| {
        Some((
            config.endpoint.clone(),
            config.pubkey.clone(),
            config.production_templates,
        ))
    });
    let mut local = None;
    if let Some((endpoint, pubkey, production_templates)) = fixture {
        let url: url::Url = endpoint
            .parse()
            .map_err(|error: url::ParseError| error.to_string())?;
        builder = builder.pubkey(pubkey);
        if !production_templates {
            return builder
                .endpoints(vec![url])
                .and_then(|builder| builder.build())
                .map_err(|error| error.to_string());
        }
        local = Some(url);
    }
    if explicit || local.is_some() {
        let templates = app
            .config()
            .plugins
            .0
            .get("updater")
            .and_then(|config| config.get("endpoints"))
            .and_then(serde_json::Value::as_array)
            .ok_or_else(|| "No update endpoints are configured.".to_string())?;
        let mut endpoints = Vec::new();
        for template in templates.iter().filter_map(serde_json::Value::as_str) {
            // The explicit beta and compact keys already name their architecture.
            if explicit && template.contains("{{arch}}") {
                continue;
            }
            let url = match &local {
                Some(base) => base.join(template.rsplit('/').next().unwrap_or(template)),
                None => url::Url::parse(template),
            };
            endpoints.push(url.map_err(|error| error.to_string())?);
        }
        builder = builder
            .endpoints(endpoints)
            .map_err(|error| error.to_string())?;
    }
    builder.build().map_err(|error| error.to_string())
}

/// One feed request. Returns `Ok(None)` when the check is no longer current.
async fn check_target(
    app: &AppHandle,
    target: Option<String>,
    generation: u64,
    retry_on_error: bool,
) -> Result<Option<Update>, String> {
    let updater = build_updater(app, target.clone())?;
    let mut update = match updater.check().await {
        Ok(update) => update,
        Err(error) => {
            if !is_current(generation) {
                return Ok(None);
            }
            if target.is_none() || !retry_on_error {
                return Err(error.to_string());
            }
            // One in-place retry for an explicit target.
            updater.check().await.map_err(|error| error.to_string())?
        }
    };
    if !is_current(generation) {
        return Ok(None);
    }
    // Beta manifests are swapped onto the stable release through two adjacent
    // asset renames; a second lookup masks that short window. A failure here
    // keeps the "no update" answer from the first lookup.
    if update.is_none() && target.is_some() {
        update = updater.check().await.ok().flatten();
    }
    Ok(update)
}

/// Compact `-app-zst` targets fall back, once, to the universal feed.
async fn check_feed(
    app: &AppHandle,
    target: Option<String>,
    generation: u64,
) -> Result<Option<Update>, String> {
    let compact = target
        .as_deref()
        .filter(|target| target.ends_with(COMPACT_TARGET_SUFFIX))
        .map(str::to_owned);
    let Some(compact) = compact else {
        return check_target(app, target, generation, true).await;
    };
    match check_target(app, Some(compact.clone()), generation, false).await {
        Ok(update) => Ok(update),
        Err(error) => {
            if !is_current(generation) {
                return Ok(None);
            }
            // A release published without per-arch zstd archives still updates
            // through the universal .app.tar.gz feed. Logging never changes the check.
            let fallback = legacy_target(&compact);
            logging::warn(&format!(
                "updater: {compact} check failed, falling back to {} target: {error}",
                fallback.as_deref().unwrap_or("the default")
            ));
            check_target(app, fallback, generation, true).await
        }
    }
}

/// Report a check failure to the state thread. Re-resolves the target first
/// when the check already had one, as the renderer did before.
fn fail(generation: u64, checked: Option<Option<String>>, message: String) -> Step {
    let confirmed = match (&checked, app_state::app().cloned()) {
        (Some(_), Some(app)) if is_current(generation) => Some(resolve_target(&app)),
        _ => None,
    };
    let recheck = request(|reply| Command::CheckFailed {
        generation,
        checked,
        confirmed,
        message,
        reply,
    })
    .unwrap_or(false);
    if recheck {
        Step::Recheck
    } else {
        Step::Finished(None)
    }
}

fn check_once(generation: u64) -> Step {
    let Some(app) = app_state::app().cloned() else {
        return Step::Finished(None);
    };
    if platform::distribution_channel() == "msstore" {
        return Step::Finished(Some(CheckRefusal {
            reason: CheckRefusalReason::Message,
            message: MSSTORE_MESSAGE.into(),
        }));
    }
    let packaged = is_packaged_build();
    if !is_current(generation) {
        return Step::Finished(None);
    }
    if !packaged {
        return Step::Finished(Some(CheckRefusal {
            reason: CheckRefusalReason::DevMode,
            message: DEV_MODE_MESSAGE.into(),
        }));
    }
    let flatpak = e2e_override(|config| config.is_flatpak).unwrap_or_else(platform::flatpak);
    submit(Command::SetFlatpak(flatpak));
    if !is_current(generation) {
        return Step::Finished(None);
    }
    if let Some(message) = retired_package_message(&beta_target()) {
        let refusal = CheckRefusal {
            reason: CheckRefusalReason::Message,
            message: message.into(),
        };
        return Step::Finished(is_current(generation).then_some(refusal));
    }

    let target = match resolve_target(&app) {
        Ok(target) => target,
        Err(message) => return fail(generation, None, message),
    };
    let known = request(|reply| Command::TargetKnown {
        generation,
        target: target.clone(),
        reply,
    })
    .unwrap_or(false);
    if !known {
        return Step::Finished(None);
    }
    let candidate = match tauri::async_runtime::block_on(async {
        match tokio::time::timeout(
            check_deadline(),
            check_feed(&app, target.clone(), generation),
        )
        .await
        {
            Ok(result) => result,
            Err(_) => Err(CHECK_DEADLINE_MESSAGE.to_string()),
        }
    }) {
        Ok(candidate) => candidate,
        Err(message) => return fail(generation, Some(target), message),
    };
    let confirmed = match resolve_target(&app) {
        Ok(confirmed) => confirmed,
        Err(message) => return fail(generation, Some(target), message),
    };
    let current_version = current_version(&app);
    let recheck = request(|reply| Command::Decide {
        generation,
        target,
        confirmed,
        candidate: candidate.map(Box::new),
        current_version,
        reply,
    })
    .unwrap_or(false);
    if recheck {
        Step::Recheck
    } else {
        Step::Finished(None)
    }
}

/// Runs a check to its decision. A refusal before `Checking` is returned to
/// the caller, which is the only report it gets. A refusal of a recheck comes
/// after `Checking` and after the caller got `null`, so it is reported once,
/// as an `Error` status that ends the check, and nothing is returned.
fn start_check(origin: CheckOrigin) -> Option<CheckRefusal> {
    let mut rechecking = false;
    loop {
        let (generation, effective) = match request(|reply| Command::BeginCheck { origin, reply })?
        {
            CheckStart::Started { generation, origin } => (generation, origin),
            CheckStart::Refused {
                refusal,
                generation,
            } => {
                if !rechecking {
                    return Some(refusal);
                }
                let _ = request(|reply| Command::CheckEnded {
                    generation,
                    refusal: Some(refusal.message),
                    reply,
                });
                return None;
            }
        };
        rechecking = true;
        match check_once(generation) {
            Step::Finished(refusal) => {
                let refusal = refusal?;
                // A background check that adopted the waiting manual check
                // cannot hand its refusal to the ignored background caller;
                // report it as that manual check's feed error instead.
                let adopted = origin != effective;
                let _ = request(|reply| Command::CheckEnded {
                    generation,
                    refusal: adopted.then(|| refusal.message.clone()),
                    reply,
                });
                return (!adopted).then_some(refusal);
            }
            Step::Recheck => continue,
        }
    }
}

fn download_flow(candidate_id: u64) -> DownloadOutcome {
    let Some(app) = app_state::app().cloned() else {
        return DownloadOutcome::error("The update engine is not running.");
    };
    let start = request(|reply| Command::BeginDownload {
        candidate_id,
        reply,
    });
    let (generation, mut update, stopped) = match start {
        None => return DownloadOutcome::error("The update engine is not running."),
        Some(DownloadStart::Refused(outcome)) => return outcome,
        Some(DownloadStart::Start {
            generation,
            update,
            stopped,
        }) => (generation, update, stopped),
    };
    update.timeout = Some(download_timeout());
    let mut transferred: u64 = 0;
    let mut total: u64 = 0;
    let transfer = update.download(
        |chunk, content_length| {
            transferred += chunk as u64;
            total = content_length.unwrap_or(0);
            submit(Command::DownloadProgress {
                generation,
                transferred,
                total,
            });
        },
        || {},
    );
    // A stop drops the transfer future, which closes its connection. The state
    // thread released the engine when it sent the stop, so nothing is reported.
    let outcome = tauri::async_runtime::block_on(async {
        tokio::select! {
            finished = transfer => Some(finished.map_err(|error| error.to_string())),
            _ = stopped => None,
        }
    });
    let Some(result) = outcome else {
        return DownloadOutcome::cancelled();
    };
    let confirmed = result.is_ok().then(|| resolve_target(&app));
    request(|reply| Command::FinishDownload {
        generation,
        result,
        confirmed,
        reply,
    })
    .unwrap_or_else(|| DownloadOutcome::error("The update engine is not running."))
}

fn install_flow(candidate_id: u64) {
    let Some(app) = app_state::app().cloned() else {
        return;
    };
    let start = request(|reply| Command::BeginInstall {
        candidate_id,
        reply,
    });
    let Some(InstallStart::Proceed {
        sequence,
        update,
        bytes,
        already_installed,
    }) = start
    else {
        return;
    };
    let finish = |outcome: InstallOutcome| submit(Command::FinishInstall { sequence, outcome });
    // The pre-install flush is owned by this install. The plugin hook inside
    // `update.install` joins the same completed run without taking its own
    // claim; if the install or its restart fails while the app stays open, this
    // claim gives the shutdown marker back. Another live claim keeps it set.
    let mut shutdown: Option<crate::window::ShutdownClaim> = None;
    if !already_installed {
        e2e_hold(|config| config.install_confirm_hold_ms);
        let confirmed = resolve_target(&app);
        let gate = request(|reply| Command::ConfirmInstall {
            sequence,
            confirmed,
            reply,
        })
        .unwrap_or(InstallGate::Stop);
        match gate {
            InstallGate::Stop => return finish(InstallOutcome::Quiet),
            InstallGate::Fail(message) => return finish(InstallOutcome::Failed(message)),
            InstallGate::Proceed => {}
        }
        // Verify before the flush: a corrupted cached bundle must not stop
        // active work or latch the shutdown marker. `update.install` re-verifies
        // before its hook (the vendored API has no preverified install), so this
        // early check is the cost of keeping the flush behind the signature.
        if let Err(message) = update
            .verify(bytes.as_slice())
            .map_err(|error| error.to_string())
        {
            return finish(InstallOutcome::Failed(message));
        }
        shutdown = match crate::window::shutdown() {
            Ok(claim) => Some(claim),
            Err(message) => return finish(InstallOutcome::Failed(message)),
        };
        e2e_hold(|config| config.install_write_hold_ms);
        let _admission = INSTALL_ADMISSION
            .write()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Err(message) = install_bytes(&update, bytes.as_slice()) {
            release_install_shutdown(&mut shutdown);
            return finish(InstallOutcome::Failed(message));
        }
        let still_candidate =
            request(|reply| Command::InstallWritten { sequence, reply }).unwrap_or(false);
        if !still_candidate {
            release_install_shutdown(&mut shutdown);
            return finish(InstallOutcome::Quiet);
        }
    }
    // Windows installers exit the app themselves. Elsewhere the restart flushes
    // queue state first; a refused restart keeps the installed identity for retry.
    match restart_app(&app) {
        Ok(()) => {
            // Only the E2E probe returns here: the simulated restart leaves the
            // process alive, so the install's claim must be given back as well.
            release_install_shutdown(&mut shutdown);
            finish(InstallOutcome::Restarted)
        }
        Err(message) => {
            release_install_shutdown(&mut shutdown);
            finish(InstallOutcome::Failed(message))
        }
    }
}

/// Gives back a completed pre-install flush when the install does not leave the
/// app. A claim without a completed run is a no-op.
fn release_install_shutdown(shutdown: &mut Option<crate::window::ShutdownClaim>) {
    if let Some(claim) = shutdown.take() {
        claim.release();
    }
}

fn install_bytes(update: &Update, bytes: &[u8]) -> Result<(), String> {
    if e2e_install_probe_active() {
        // `install_flow` verified the bytes and took the flush claim in the
        // plugin's order. Emulate the registered before-exit hook here: it
        // joins without retaining a claim, so a later failure can clear the
        // marker once the install's own claim is released.
        crate::window::join_shutdown()?;
        #[cfg(feature = "e2e")]
        e2e_probe::launch()?;
        e2e_record_install();
        return Ok(());
    }
    update.install(bytes).map_err(|error| error.to_string())
}

fn restart_app(app: &AppHandle) -> Result<(), String> {
    if e2e_install_probe_active() {
        // The real shutdown flush still runs, so a refused queue backup refuses
        // the restart. Only the process restart is replaced by the probe; the
        // probe keeps ROSI running, so it releases the claim it joined.
        let claim = crate::window::shutdown()?;
        let result = e2e_restart_probe();
        claim.release();
        return result;
    }
    #[cfg(target_os = "macos")]
    {
        crate::window::restart_after_update(app)
    }
    #[cfg(not(target_os = "macos"))]
    {
        crate::window::restart(app)
    }
}

/// `updater-status`: checks for updates and reports the result as events.
/// Returns why a check did not start, or `null` when it started. `manual` is
/// `true` only for the user's Check button; startup calls omit it.
#[tauri::command]
pub async fn check_for_updates(manual: Option<bool>) -> Option<CheckRefusal> {
    let origin = if manual == Some(true) {
        CheckOrigin::Manual
    } else {
        CheckOrigin::Background
    };
    match tauri::async_runtime::spawn_blocking(move || start_check(origin)).await {
        Ok(refusal) => refusal,
        Err(error) => {
            logging::error(&format!("Update check stopped: {error}"));
            None
        }
    }
}

#[tauri::command]
pub async fn download_update(candidate_id: FalliblePayload<u64>) -> DownloadOutcome {
    let Ok(candidate_id) = candidate_id.into_result() else {
        return DownloadOutcome::error("The update candidate id is invalid.");
    };
    match tauri::async_runtime::spawn_blocking(move || download_flow(candidate_id)).await {
        Ok(outcome) => outcome,
        Err(error) => DownloadOutcome::error(error.to_string()),
    }
}

#[tauri::command]
pub async fn install_update(candidate_id: FalliblePayload<u64>, ticket: Option<SettingsTicket>) {
    let Ok(candidate_id) = candidate_id.into_result() else {
        emit_status(UpdaterStatusEvent::Error {
            message: "The update candidate id is invalid.".into(),
            kind: UpdaterErrorKind::Install,
            origin: None,
        });
        return;
    };
    let install = move || {
        // The install restarts ROSI, so pending settings edits must be on disk first.
        if let Some(Err(error)) = ticket.as_ref().map(settings::barrier_for_lifecycle) {
            emit_status(UpdaterStatusEvent::Error {
                message: error.message,
                kind: UpdaterErrorKind::Install,
                origin: None,
            });
            return;
        }
        install_flow(candidate_id);
    };
    if let Err(error) = tauri::async_runtime::spawn_blocking(install).await {
        logging::error(&format!("Update install stopped: {error}"));
    }
}

/// Async so the handler runs off the main thread, which the state thread's
/// event emits also need.
#[tauri::command]
pub async fn get_update_transfer() -> Option<UpdateTransfer> {
    tauri::async_runtime::spawn_blocking(|| request(|reply| Command::Transfer { reply }).flatten())
        .await
        .ok()
        .flatten()
}

#[tauri::command]
pub async fn cancel_update_download(candidate_id: Option<u64>, generation: Option<u64>) {
    submit(Command::CancelDownload {
        candidate_id,
        generation,
    });
}

/// Persists the channel, then revalidates it. A failed save refuses the next
/// check instead of revalidating against the old channel.
#[tauri::command]
pub async fn set_update_channel(channel: FalliblePayload<UpdateChannel>) {
    let Ok(channel) = channel.into_result() else {
        logging::warn("updater: ignored an update channel outside the closed set");
        return;
    };
    let ticket = next_channel_ticket();
    if let Err(error) =
        tauri::async_runtime::spawn_blocking(move || commit_channel(ticket, channel)).await
    {
        logging::error(&format!("Update channel change stopped: {error}"));
    }
}

/// Saves one channel change and hands it to the state thread. A call whose
/// ticket is older than the newest committed one is superseded and writes nothing.
fn commit_channel(ticket: u64, channel: UpdateChannel) {
    let Some(turn) = ChannelTurn::claim(ticket) else {
        return;
    };
    let saved = settings::save_patch(SettingsChanges {
        update_channel: Some(channel),
        ..SettingsChanges::default()
    })
    .map(|_| ());
    turn.commit(channel, saved);
}

// E2E-only hooks. The production build never sets them: `e2e_override` returns
// `None` there, so every call site keeps its production answer.

/// Points the updater at a local signed manifest server and overrides the
/// platform answers that differ in an E2E binary, which is never packaged.
/// Always compiled so call sites stay unconditional; only the e2e build fills it.
#[cfg_attr(not(feature = "e2e"), allow(dead_code))]
#[derive(Clone, Debug, Default, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct E2eUpdaterConfig {
    /// Endpoint template, e.g. `http://127.0.0.1:8080/latest-{{target}}.json`.
    pub endpoint: String,
    /// Base64 minisign public key, as in tauri.conf.json.
    pub pubkey: String,
    pub is_packaged: Option<bool>,
    pub is_flatpak: Option<bool>,
    pub beta_target: Option<String>,
    pub compact_target: Option<String>,
    #[serde(default)]
    pub disable_compact: bool,
    /// Verify downloads for real, record the install, and skip the restart.
    #[serde(default)]
    pub install_probe: bool,
    /// Restart attempts the probe refuses before it accepts one.
    #[serde(default)]
    pub restart_refusals: u32,
    /// Replaces the 30 s per-request check timeout.
    pub check_timeout_ms: Option<u64>,
    /// Replaces the 90 s whole-check deadline.
    pub check_deadline_ms: Option<u64>,
    /// Replaces the 30 min download timeout.
    pub download_timeout_ms: Option<u64>,
    /// Pauses an install before it confirms its target.
    pub install_confirm_hold_ms: Option<u64>,
    /// Pauses an install after its target is confirmed, before the bytes are written.
    pub install_write_hold_ms: Option<u64>,
    /// Pauses after the last settle, before simulated installer launch.
    pub install_launch_hold_ms: Option<u64>,
    #[serde(default)]
    pub launch_refusals: u32,
    #[serde(default)]
    pub production_templates: bool,
}

#[cfg(feature = "e2e")]
static E2E_CONFIG: std::sync::Mutex<Option<E2eUpdaterConfig>> = std::sync::Mutex::new(None);

#[cfg(feature = "e2e")]
mod e2e_probe {
    use std::sync::atomic::{AtomicU32, AtomicU64, Ordering};

    static LAUNCH_PENDING: std::sync::atomic::AtomicBool =
        std::sync::atomic::AtomicBool::new(false);
    static LAUNCH_REFUSALS: AtomicU32 = AtomicU32::new(0);
    static REFUSALS: AtomicU32 = AtomicU32::new(0);
    static INSTALLS: AtomicU64 = AtomicU64::new(0);
    static INSTALL_STARTS: AtomicU64 = AtomicU64::new(0);
    static RESTARTS: AtomicU64 = AtomicU64::new(0);
    static REFUSED: AtomicU64 = AtomicU64::new(0);
    static STARTUP: std::sync::Mutex<Vec<&'static str>> = std::sync::Mutex::new(Vec::new());

    pub fn record_startup(decision: &'static str) {
        startup().push(decision);
    }

    pub fn startup() -> std::sync::MutexGuard<'static, Vec<&'static str>> {
        STARTUP
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    #[derive(Debug, serde::Serialize)]
    #[serde(rename_all = "camelCase")]
    pub struct ProbeState {
        pub installs: u64,
        pub launch_pending: bool,
        /// Installs that took the engine, counted before any install work.
        pub install_starts: u64,
        pub restarts: u64,
        pub refused_restarts: u64,
        /// True while a successful pre-install flush is still latched. The app
        /// must release it when the install leaves ROSI open.
        pub shutdown_started: bool,
    }

    pub fn configure(config: &super::E2eUpdaterConfig) {
        REFUSALS.store(config.restart_refusals, Ordering::SeqCst);
        LAUNCH_REFUSALS.store(config.launch_refusals, Ordering::SeqCst);
    }

    pub fn launch() -> Result<(), String> {
        LAUNCH_PENDING.store(true, Ordering::SeqCst);
        super::e2e_hold(|config| config.install_launch_hold_ms);
        LAUNCH_PENDING.store(false, Ordering::SeqCst);
        if LAUNCH_REFUSALS
            .try_update(Ordering::SeqCst, Ordering::SeqCst, |left| {
                left.checked_sub(1)
            })
            .is_ok()
        {
            return Err("The E2E installer refused to launch.".to_string());
        }
        Ok(())
    }

    pub fn record_install() {
        INSTALLS.fetch_add(1, Ordering::SeqCst);
    }

    pub fn record_install_start() {
        INSTALL_STARTS.fetch_add(1, Ordering::SeqCst);
    }

    pub fn restart() -> Result<(), String> {
        let refused = REFUSALS
            .try_update(Ordering::SeqCst, Ordering::SeqCst, |left| {
                left.checked_sub(1)
            })
            .is_ok();
        if refused {
            REFUSED.fetch_add(1, Ordering::SeqCst);
            return Err("The E2E restart probe refused the restart.".into());
        }
        RESTARTS.fetch_add(1, Ordering::SeqCst);
        Ok(())
    }

    pub fn snapshot() -> ProbeState {
        ProbeState {
            installs: INSTALLS.load(Ordering::SeqCst),
            launch_pending: LAUNCH_PENDING.load(Ordering::SeqCst),
            install_starts: INSTALL_STARTS.load(Ordering::SeqCst),
            restarts: RESTARTS.load(Ordering::SeqCst),
            refused_restarts: REFUSED.load(Ordering::SeqCst),
            shutdown_started: crate::window::shutdown_started(),
        }
    }
}

/// Reads one E2E override. Production has no overrides.
#[cfg_attr(not(feature = "e2e"), allow(unused_variables))]
fn e2e_override<T>(pick: impl FnOnce(&E2eUpdaterConfig) -> Option<T>) -> Option<T> {
    #[cfg(feature = "e2e")]
    {
        E2E_CONFIG.lock().ok()?.as_ref().and_then(pick)
    }
    #[cfg(not(feature = "e2e"))]
    {
        let _ = pick;
        None
    }
}

fn check_timeout() -> Duration {
    e2e_override(|config| config.check_timeout_ms.map(Duration::from_millis))
        .unwrap_or(CHECK_TIMEOUT)
}

fn check_deadline() -> Duration {
    e2e_override(|config| config.check_deadline_ms.map(Duration::from_millis))
        .unwrap_or(CHECK_DEADLINE)
}

fn download_timeout() -> Duration {
    e2e_override(|config| config.download_timeout_ms.map(Duration::from_millis))
        .unwrap_or(DOWNLOAD_TIMEOUT)
}

/// Pauses an install at one named point. Production never holds.
fn e2e_hold(pick: impl FnOnce(&E2eUpdaterConfig) -> Option<u64>) {
    if let Some(ms) = e2e_override(pick) {
        std::thread::sleep(Duration::from_millis(ms));
    }
}

fn e2e_install_probe_active() -> bool {
    e2e_override(|config| config.install_probe.then_some(())).is_some()
}

fn e2e_record_install() {
    #[cfg(feature = "e2e")]
    e2e_probe::record_install();
}

fn e2e_restart_probe() -> Result<(), String> {
    #[cfg(feature = "e2e")]
    {
        e2e_probe::restart()
    }
    #[cfg(not(feature = "e2e"))]
    {
        Ok(())
    }
}

#[cfg(feature = "e2e")]
#[tauri::command]
pub fn e2e_configure_updater(
    window: tauri::WebviewWindow,
    config: E2eUpdaterConfig,
) -> Result<(), String> {
    if window.label() != app_state::MAIN_WINDOW {
        return Err("Only the main window may configure the E2E updater.".into());
    }
    e2e_probe::configure(&config);
    let mut slot = E2E_CONFIG
        .lock()
        .map_err(|_| "The E2E updater configuration is poisoned.".to_string())?;
    *slot = Some(config);
    Ok(())
}

#[cfg(feature = "e2e")]
#[tauri::command]
pub fn e2e_updater_probe(window: tauri::WebviewWindow) -> Result<e2e_probe::ProbeState, String> {
    if window.label() != app_state::MAIN_WINDOW {
        return Err("Only the main window may read the E2E updater probe.".into());
    }
    Ok(e2e_probe::snapshot())
}

/// What each startup check of this process decided, oldest first. `rearm` first
/// forgets them and the once-per-process mark, so the next readiness report runs
/// the check again: a spec cannot relaunch the app for every skip rule.
#[cfg(feature = "e2e")]
#[tauri::command]
pub fn e2e_startup_check(
    window: tauri::WebviewWindow,
    rearm: bool,
) -> Result<Vec<&'static str>, String> {
    if window.label() != app_state::MAIN_WINDOW {
        return Err("Only the main window may read the E2E startup check.".into());
    }
    if rearm {
        e2e_probe::startup().clear();
        AWAITING_SETUP.store(false, Ordering::SeqCst);
        STARTUP_ARMED.store(false, Ordering::SeqCst);
    }
    Ok(e2e_probe::startup().clone())
}
