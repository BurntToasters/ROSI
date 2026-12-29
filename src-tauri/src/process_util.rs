//! Child-process helpers: a minimal allow-listed environment, an enhanced
//! PATH for GUI launches, no console windows on Windows, process-group
//! spawning, whole-tree termination, and bounded output capture.

use shared_child::SharedChild;
use std::ffi::OsStr;
use std::io::Read;
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::sync::{mpsc, Arc, Mutex};
use std::time::Duration;
use tokio::sync::watch;

const ENV_ALLOWLIST: &[&str] = &[
    "HOME",
    "USER",
    "LOGNAME",
    "SHELL",
    "LANG",
    "LC_ALL",
    "LC_CTYPE",
    "TERM",
    "TMPDIR",
    "TEMP",
    "TMP",
    "USERPROFILE",
    "LOCALAPPDATA",
    "APPDATA",
    "SystemRoot",
    "SYSTEMDRIVE",
    "PROGRAMFILES",
    "PROGRAMFILES(X86)",
    "PROGRAMW6432",
    "PROGRAMDATA",
    "ALLUSERSPROFILE",
    "PUBLIC",
    "HOMEDRIVE",
    "HOMEPATH",
    "USERNAME",
    "COMSPEC",
    "WINDIR",
    "PATHEXT",
    "OS",
    "PROCESSOR_ARCHITECTURE",
    "PROCESSOR_ARCHITEW6432",
    "NUMBER_OF_PROCESSORS",
    "XDG_RUNTIME_DIR",
    "XDG_DATA_HOME",
    "XDG_CONFIG_HOME",
    "XDG_CACHE_HOME",
    "FLATPAK_ID",
    "DISPLAY",
    "WAYLAND_DISPLAY",
    "DBUS_SESSION_BUS_ADDRESS",
    "PYTHONUNBUFFERED",
];

const PIPE_DRAIN_TIMEOUT: Duration = Duration::from_secs(2);

#[cfg(windows)]
pub(crate) const CREATE_NO_WINDOW: u32 = 0x0800_0000;
#[cfg(windows)]
const CREATE_SUSPENDED: u32 = 0x0000_0004;

fn env_path(name: &str) -> PathBuf {
    std::env::var_os(name)
        .map(PathBuf::from)
        .unwrap_or_default()
}

/// PATH with common per-user tool locations prepended, so GUI launches (which
/// inherit a minimal PATH on macOS) still find Deno, Homebrew, and similar.
pub fn enhanced_path() -> std::ffi::OsString {
    let current = std::env::var_os("PATH").unwrap_or_default();
    let mut entries: Vec<PathBuf> = if cfg!(windows) {
        vec![
            env_path("USERPROFILE").join(".deno").join("bin"),
            env_path("LOCALAPPDATA").join("deno").join("bin"),
            // winget portable packages (Deno via "Install") link here; the
            // user PATH entry only reaches processes started after install.
            env_path("LOCALAPPDATA")
                .join("Microsoft")
                .join("WinGet")
                .join("Links"),
            PathBuf::from("C:\\Program Files\\deno"),
        ]
    } else {
        let home = crate::app_state::home_dir().unwrap_or_default();
        vec![
            home.join(".deno").join("bin"),
            PathBuf::from("/opt/homebrew/bin"),
            PathBuf::from("/usr/local/bin"),
            PathBuf::from("/usr/bin"),
            PathBuf::from("/bin"),
            PathBuf::from("/usr/sbin"),
            PathBuf::from("/sbin"),
            PathBuf::from("/home/linuxbrew/.linuxbrew/bin"),
            home.join(".local").join("bin"),
        ]
    };
    #[cfg(windows)]
    if let Some(directory) = std::env::current_exe()
        .ok()
        .and_then(|executable| executable.parent().map(PathBuf::from))
    {
        // Private FFmpeg launcher copies are invoked by yt-dlp from a temp
        // directory. Keep ROSI's packaged app-local DLL directory on their
        // inherited PATH so the early helper mode retains normal DLL lookup.
        entries.insert(0, directory);
    }
    entries.extend(std::env::split_paths(&current));
    entries.retain(|entry| !entry.as_os_str().is_empty());
    std::env::join_paths(entries).unwrap_or(current)
}

#[cfg(target_os = "linux")]
fn mounted_noexec(path: &std::path::Path) -> bool {
    use std::os::unix::ffi::OsStrExt;
    let Ok(path) = std::ffi::CString::new(path.as_os_str().as_bytes()) else {
        return false;
    };
    let mut stat: libc::statvfs = unsafe { std::mem::zeroed() };
    unsafe { libc::statvfs(path.as_ptr(), &mut stat) == 0 && stat.f_flag & libc::ST_NOEXEC != 0 }
}

/// The bundled yt-dlp is a PyInstaller build that unpacks and maps shared
/// libraries from TMPDIR, so it cannot start when the temp dir is mounted
/// noexec (a common hardening). Returns a private exec-capable replacement.
#[cfg(target_os = "linux")]
fn exec_capable_tmpdir() -> Option<PathBuf> {
    static DIR: std::sync::OnceLock<Option<PathBuf>> = std::sync::OnceLock::new();
    DIR.get_or_init(|| {
        let current = std::env::temp_dir();
        if !mounted_noexec(&current) {
            return None;
        }
        let fallback = crate::app_state::data_dir().join("tmp");
        use std::os::unix::fs::DirBuilderExt;
        std::fs::DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(&fallback)
            .ok()?;
        if mounted_noexec(&fallback) {
            crate::logging::warn(&format!(
                "{} and {} are mounted noexec; yt-dlp may fail to start.",
                current.display(),
                fallback.display()
            ));
            return None;
        }
        crate::logging::info(&format!(
            "{} is mounted noexec; helper processes use {} instead.",
            current.display(),
            fallback.display()
        ));
        Some(fallback)
    })
    .clone()
}

/// Temp location for executable helper aliases. On Linux, do not create them
/// on a noexec temp mount where Python/FFmpeg subprocess launch would fail.
pub fn executable_temp_dir() -> Result<PathBuf, String> {
    let current = std::env::temp_dir();
    #[cfg(target_os = "linux")]
    if mounted_noexec(&current) {
        return exec_capable_tmpdir().ok_or_else(|| {
            "The system temporary directory is noexec and no executable helper directory is available."
                .to_string()
        });
    }
    Ok(current)
}

/// Build a command with piped stdout/stderr, null stdin, and a scrubbed
/// environment. `new_group` makes the child a process-group leader on Unix so
/// the whole tree (e.g. yt-dlp's merge FFmpeg) can be signalled together. On
/// Windows, the child starts suspended and resumes after Job Object assignment.
pub fn command<P: AsRef<OsStr>>(
    program: P,
    args: &[String],
    extra_env: &[(&str, &str)],
    new_group: bool,
) -> Command {
    let mut command = Command::new(program);
    command.args(args);
    command.env_clear();
    for key in ENV_ALLOWLIST {
        if let Some(value) = std::env::var_os(key) {
            command.env(key, value);
        }
    }
    // yt-dlp is a frozen Python app. Without these, Windows pipes use the
    // legacy ANSI code page and non-Latin titles/paths reach us mangled.
    command.env("PYTHONUTF8", "1");
    command.env("PYTHONIOENCODING", "utf-8");
    #[cfg(target_os = "linux")]
    if let Some(dir) = exec_capable_tmpdir() {
        command.env("TMPDIR", dir);
    }
    for (key, value) in extra_env {
        command.env(key, value);
    }
    command.env("PATH", enhanced_path());
    command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        let _ = new_group;
        // Do not let user-space code create descendants before this process
        // belongs to its owned Job Object.
        command.creation_flags(CREATE_NO_WINDOW | CREATE_SUSPENDED);
    }
    #[cfg(unix)]
    {
        // Release builds use `panic = "abort"`, so a ROSI abort skips every
        // cleanup path. Windows is covered by the kill-on-close job. Linux
        // direct children also get PR_SET_PDEATHSIG, set in `spawn` on the
        // process-lifetime `rosi-spawner` thread (PDEATHSIG tracks the forking
        // thread). It does not reach grandchildren such as yt-dlp's own
        // FFmpeg, and macOS has none. So `spawn` registers every child process
        // group with `process_watchdog`, which signals the registered groups
        // after ROSI dies.
        use std::os::unix::process::CommandExt;
        if new_group {
            command.process_group(0);
        }
    }
    command
}

struct ManagedState {
    status: Option<std::process::ExitStatus>,
    terminating: bool,
    /// True while this child's process group is registered with the watchdog.
    #[cfg(unix)]
    watchdog_registered: bool,
}

#[cfg(unix)]
impl ManagedState {
    /// Removes the group from the watchdog once. Call it only while the group
    /// leader is still unreaped or has just been reaped, so its PGID cannot be
    /// reused by an unrelated process before the watchdog forgets it.
    fn unregister_watchdog(&mut self, pgid: u32) {
        if std::mem::take(&mut self.watchdog_registered) {
            watchdog_unregister(pgid);
        }
    }
}

/// Shared child handle with a short polling gate around reaping. Tree
/// termination holds the gate while it escalates, so a waiter cannot reap the
/// group leader and free its PID before the process group has been checked.
pub struct ManagedChild {
    child: SharedChild,
    state: Mutex<ManagedState>,
    #[cfg(unix)]
    process_group: bool,
    #[cfg(windows)]
    job: WindowsJob,
}

#[cfg(windows)]
struct WindowsJob {
    handle: windows_sys::Win32::Foundation::HANDLE,
}

// The owned kernel handle stays valid until the final Arc<ManagedChild> drops.
// TerminateJobObject is safe to call concurrently with waiting on the child.
#[cfg(windows)]
unsafe impl Send for WindowsJob {}
#[cfg(windows)]
unsafe impl Sync for WindowsJob {}

#[cfg(windows)]
impl WindowsJob {
    fn terminate(&self) {
        unsafe {
            windows_sys::Win32::System::JobObjects::TerminateJobObject(self.handle, 1);
        }
    }
}

#[cfg(windows)]
fn assign_windows_job(pid: u32) -> std::io::Result<WindowsJob> {
    use std::ptr::null;
    use windows_sys::Win32::Foundation::{CloseHandle, HANDLE};
    use windows_sys::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
        SetInformationJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
        JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    };
    use windows_sys::Win32::System::Threading::{
        OpenProcess, PROCESS_SET_QUOTA, PROCESS_SUSPEND_RESUME, PROCESS_TERMINATE,
    };

    let job = unsafe { CreateJobObjectW(null(), null()) };
    if job.is_null() {
        return Err(std::io::Error::last_os_error());
    }
    let owned_job = WindowsJob { handle: job };
    let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
    limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    let configured = unsafe {
        SetInformationJobObject(
            job,
            JobObjectExtendedLimitInformation,
            (&limits as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast(),
            std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
        )
    };
    if configured == 0 {
        return Err(std::io::Error::last_os_error());
    }

    let process: HANDLE = unsafe {
        OpenProcess(
            PROCESS_SET_QUOTA | PROCESS_TERMINATE | PROCESS_SUSPEND_RESUME,
            0,
            pid,
        )
    };
    if process.is_null() {
        return Err(std::io::Error::last_os_error());
    }
    let assigned = unsafe { AssignProcessToJobObject(job, process) };
    if assigned == 0 {
        let error = std::io::Error::last_os_error();
        unsafe {
            CloseHandle(process);
        }
        return Err(error);
    }

    // CommandExt::creation_flags starts the primary thread suspended, so the
    // process cannot spawn descendants before it joins this owned job.
    // NtResumeProcess is an undocumented ntdll export. It returns an NTSTATUS
    // and does not set the thread's last error, so the status is reported.
    #[link(name = "ntdll")]
    extern "system" {
        fn NtResumeProcess(process_handle: HANDLE) -> i32;
    }
    let status = unsafe { NtResumeProcess(process) };
    unsafe {
        CloseHandle(process);
    }
    if status < 0 {
        return Err(std::io::Error::other(format!(
            "NtResumeProcess failed with NTSTATUS 0x{:08X}",
            status as u32
        )));
    }
    Ok(owned_job)
}

#[cfg(windows)]
impl Drop for WindowsJob {
    fn drop(&mut self) {
        if !self.handle.is_null() {
            // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE reaps descendants even if
            // the leader exited before the owner finished draining its pipes.
            unsafe {
                windows_sys::Win32::Foundation::CloseHandle(self.handle);
            }
        }
    }
}

/// How long a child has shown no sign of life. Windows keeps its clock running
/// while the computer sleeps, so one long gap between two looks is a sleep, not
/// silence, and counts as `LONGEST_STEP`.
pub struct Silence {
    seen: std::time::Instant,
    total: Duration,
}

impl Silence {
    /// How often to look.
    pub const STEP: Duration = Duration::from_secs(1);
    const LONGEST_STEP: Duration = Duration::from_secs(2);

    pub fn new() -> Self {
        Self {
            seen: std::time::Instant::now(),
            total: Duration::ZERO,
        }
    }

    pub fn reset(&mut self) {
        *self = Self::new();
    }

    /// Counts the time since the last look and returns the whole silence.
    pub fn look(&mut self) -> Duration {
        let now = std::time::Instant::now();
        self.total += now.duration_since(self.seen).min(Self::LONGEST_STEP);
        self.seen = now;
        self.total
    }
}

/// The silence after which a child counts as stalled. The test profile may
/// shorten it through the named file.
pub fn stall_limit(_seam: &str, limit: Duration) -> Duration {
    #[cfg(feature = "e2e")]
    if let Some(ms) = std::fs::read_to_string(crate::app_state::data_dir().join(_seam))
        .ok()
        .and_then(|value| value.parse::<u64>().ok())
    {
        return Duration::from_millis(ms.clamp(1000, 60_000));
    }
    limit
}

impl ManagedChild {
    fn state(&self) -> std::sync::MutexGuard<'_, ManagedState> {
        self.state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    #[cfg(unix)]
    pub fn id(&self) -> u32 {
        self.child.id()
    }

    pub fn take_stdout(&self) -> Option<std::process::ChildStdout> {
        self.child.take_stdout()
    }

    pub fn take_stderr(&self) -> Option<std::process::ChildStderr> {
        self.child.take_stderr()
    }

    pub fn wait_timeout(
        self: &Arc<Self>,
        timeout: Duration,
    ) -> std::io::Result<Option<std::process::ExitStatus>> {
        let deadline = std::time::Instant::now().checked_add(timeout);
        loop {
            let mut state = self.state();
            if let Some(status) = state.status.as_ref() {
                return Ok(Some(*status));
            }
            // Keep cancellation responsive while retaining exclusive control
            // of the small interval in which SharedChild may reap the leader.
            let poll = deadline
                .map(|deadline| deadline.saturating_duration_since(std::time::Instant::now()))
                .unwrap_or(Duration::from_millis(50))
                .min(Duration::from_millis(50));
            #[cfg(unix)]
            let status = if child_exit_observed(self.child.id())? {
                if self.process_group {
                    // WNOWAIT keeps the exited group leader as a zombie until
                    // after this signal, so its PID/PGID cannot be reused.
                    // Once the leader has exited, any remaining group member
                    // is an orphaned helper and must not outlive the operation.
                    signal_group(self.child.id(), libc::SIGKILL);
                    // The group is dead and its leader still pins the PGID.
                    state.unregister_watchdog(self.child.id());
                }
                Some(self.child.wait()?)
            } else {
                None
            };
            #[cfg(windows)]
            let status = self.child.wait_timeout(poll)?;
            if let Some(status) = status {
                #[cfg(windows)]
                self.job.terminate();
                state.status = Some(status);
                state.terminating = false;
                return Ok(Some(status));
            }
            if deadline.is_some_and(|deadline| std::time::Instant::now() >= deadline) {
                return Ok(None);
            }
            drop(state);
            if cfg!(unix) {
                std::thread::sleep(poll);
            } else {
                // The Windows poll already waited on the process. A short
                // pause lets other lock users (such as `terminate_tree`) in;
                // without it this loop can retake the unfair lock every time.
                std::thread::sleep(Duration::from_millis(1));
            }
        }
    }

    pub fn wait(self: &Arc<Self>) -> std::io::Result<std::process::ExitStatus> {
        loop {
            if let Some(status) = self.wait_timeout(Duration::from_secs(24 * 60 * 60))? {
                return Ok(status);
            }
        }
    }
}

#[cfg(unix)]
fn child_exit_observed(pid: u32) -> std::io::Result<bool> {
    loop {
        let mut info: libc::siginfo_t = unsafe { std::mem::zeroed() };
        let result = unsafe {
            libc::waitid(
                libc::P_PID,
                pid as libc::id_t,
                &mut info,
                libc::WEXITED | libc::WNOHANG | libc::WNOWAIT,
            )
        };
        if result == 0 {
            return Ok(info.si_signo == libc::SIGCHLD);
        }
        let error = std::io::Error::last_os_error();
        if error.kind() != std::io::ErrorKind::Interrupted {
            return Err(error);
        }
    }
}

/// One spawn request for the `rosi-spawner` thread. The sender blocks on
/// `reply` until the spawner has finished with `command`.
#[cfg(target_os = "linux")]
struct SpawnJob {
    command: *mut Command,
    reply: mpsc::Sender<std::io::Result<SharedChild>>,
}

// SAFETY: `spawn_child` sends a job and then blocks on its reply, so the
// `&mut Command` behind `command` stays valid and is used by only the spawner
// until it sends the reply. The pointer is never used after that reply.
#[cfg(target_os = "linux")]
unsafe impl Send for SpawnJob {}

/// Sender to the process-lifetime `rosi-spawner` thread, or None when that
/// thread could not be started. PDEATHSIG fires when the thread that forked
/// the child exits, so children must be forked from a thread that lives as
/// long as ROSI does.
#[cfg(target_os = "linux")]
fn spawner() -> Option<&'static mpsc::Sender<SpawnJob>> {
    static SPAWNER: std::sync::OnceLock<Option<mpsc::Sender<SpawnJob>>> =
        std::sync::OnceLock::new();
    SPAWNER
        .get_or_init(|| {
            let (sender, receiver) = mpsc::channel::<SpawnJob>();
            std::thread::Builder::new()
                .name("rosi-spawner".into())
                .spawn(move || {
                    for job in receiver {
                        // SAFETY: see `unsafe impl Send for SpawnJob`.
                        let result = spawn_with_death_signal(unsafe { &mut *job.command });
                        let _ = job.reply.send(result);
                    }
                })
                .ok()
                .map(|_| sender)
        })
        .as_ref()
}

/// Forks `command` with PR_SET_PDEATHSIG(SIGKILL) so the child dies with ROSI,
/// including when ROSI aborts without running its cleanup. Runs on the spawner.
#[cfg(target_os = "linux")]
fn spawn_with_death_signal(command: &mut Command) -> std::io::Result<SharedChild> {
    use std::os::unix::process::CommandExt;

    // SAFETY: getpid has no preconditions.
    let parent = unsafe { libc::getpid() };
    // SAFETY: the hook runs in the forked child before exec and makes only
    // async-signal-safe calls: prctl, getppid, and building an error from
    // errno without allocating.
    unsafe {
        command.pre_exec(move || {
            // prctl is variadic and the kernel reads this argument as unsigned long.
            if libc::prctl(libc::PR_SET_PDEATHSIG, libc::SIGKILL as libc::c_ulong) != 0 {
                return Err(std::io::Error::last_os_error());
            }
            // ROSI may have died before prctl took effect. Then the child was
            // re-parented and would never receive the signal, so fail the spawn.
            if libc::getppid() != parent {
                return Err(std::io::Error::from_raw_os_error(libc::ESRCH));
            }
            Ok(())
        });
    }
    SharedChild::spawn(command)
}

/// Logs once that children start without PDEATHSIG. The watchdog still covers
/// their process groups.
#[cfg(target_os = "linux")]
fn warn_without_death_signal(reason: &str) {
    static LOGGED: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
    if !LOGGED.swap(true, std::sync::atomic::Ordering::SeqCst) {
        crate::logging::warn_deferred(&format!(
            "Starting helper processes without PR_SET_PDEATHSIG because {reason}; \
             they rely on the process watchdog if ROSI dies."
        ));
    }
}

/// Spawns through the spawner thread so the child gets PDEATHSIG. If the
/// spawner cannot be started or has stopped before taking the job, spawns on
/// the calling thread without the hook.
#[cfg(target_os = "linux")]
fn spawn_child(command: &mut Command) -> std::io::Result<SharedChild> {
    let Some(sender) = spawner() else {
        warn_without_death_signal("the rosi-spawner thread could not be started");
        return SharedChild::spawn(command);
    };
    let (reply, result) = mpsc::channel();
    let job = SpawnJob {
        command: std::ptr::from_mut(&mut *command),
        reply,
    };
    if let Err(mpsc::SendError(_unsent)) = sender.send(job) {
        // The job was never taken, so `command` is still exclusively ours.
        warn_without_death_signal("the rosi-spawner thread has stopped");
        return SharedChild::spawn(command);
    }
    // Blocking here keeps `command` borrowed until the spawner replies; see
    // the SAFETY note on `SpawnJob`. A reply channel closed without a result
    // means the spawner panicked after taking the job, so the child may
    // already exist. Report an error rather than spawn a second child.
    result.recv().unwrap_or_else(|_| {
        Err(std::io::Error::other(
            "rosi-spawner stopped before reporting the child process",
        ))
    })
}

pub fn spawn(command: &mut Command) -> std::io::Result<Arc<ManagedChild>> {
    #[cfg(target_os = "linux")]
    let child = spawn_child(command)?;
    #[cfg(not(target_os = "linux"))]
    let child = SharedChild::spawn(command)?;
    #[cfg(windows)]
    let job = match assign_windows_job(child.id()) {
        Ok(job) => job,
        Err(error) => {
            // The process was created suspended. If ownership cannot be
            // established, terminate it before returning the spawn failure.
            let _ = child.kill();
            let _ = child.wait();
            return Err(error);
        }
    };
    #[cfg(unix)]
    let process_group =
        unsafe { libc::getpgid(child.id() as libc::pid_t) == child.id() as libc::pid_t };
    #[cfg(unix)]
    if process_group {
        watchdog_note(crate::process_watchdog::register_group(child.id()));
    }
    Ok(Arc::new(ManagedChild {
        child,
        state: Mutex::new(ManagedState {
            status: None,
            terminating: false,
            #[cfg(unix)]
            watchdog_registered: process_group,
        }),
        #[cfg(unix)]
        process_group,
        #[cfg(windows)]
        job,
    }))
}

/// Logs the first watchdog write failure only. A missing watchdog never stops
/// or delays a download; helpers just lose the crash protection it adds.
#[cfg(unix)]
fn watchdog_note(result: std::io::Result<()>) {
    static LOGGED: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
    if let Err(error) = result {
        if !LOGGED.swap(true, std::sync::atomic::Ordering::SeqCst) {
            crate::logging::warn_deferred(&format!(
                "The process watchdog is not accepting updates ({error}); \
                 helper processes may outlive ROSI after a crash."
            ));
        }
    }
}

#[cfg(unix)]
fn watchdog_unregister(pgid: u32) {
    watchdog_note(crate::process_watchdog::unregister_group(pgid));
}

#[cfg(unix)]
impl Drop for ManagedChild {
    fn drop(&mut self) {
        let pid = self.child.id();
        let state = self
            .state
            .get_mut()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if !state.watchdog_registered {
            return;
        }
        if state.status.is_none() {
            // No waiter remains, so the group must not run unattended. The
            // leader is still unreaped, which keeps the PGID from being reused.
            signal_group(pid, libc::SIGKILL);
        }
        state.unregister_watchdog(pid);
    }
}

#[cfg(unix)]
fn signal_group(pid: u32, signal: i32) -> bool {
    // A process-group leader has PGID == PID. For children that were not
    // spawned as leaders this targets an empty group and fails harmlessly.
    unsafe { libc::killpg(pid as libc::pid_t, signal) == 0 }
}

/// Stop a child and its descendants. Unix: SIGTERM to the process group, then
/// SIGKILL after five seconds. Windows: terminate the owned kill-on-close job.
pub fn terminate_tree(child: &Arc<ManagedChild>) {
    #[cfg(unix)]
    let pid = child.id();
    // A waiter in `wait_timeout` can hold the state lock for most of the time
    // (Windows mutexes are not fair), so the kill must not wait for that lock.
    // TerminateJobObject is safe to call concurrently with a wait and does
    // nothing to an empty job.
    #[cfg(windows)]
    child.job.terminate();
    let mut state = child.state();
    if state.terminating {
        return;
    }
    if state.status.is_some() {
        return;
    }
    state.terminating = true;
    #[cfg(unix)]
    {
        if child.process_group {
            if !signal_group(pid, libc::SIGTERM) {
                let _ = child.child.kill();
            }
            let deadline = std::time::Instant::now() + crate::process_watchdog::GRACE_PERIOD;
            loop {
                match child_exit_observed(pid) {
                    Ok(true) => {
                        // WNOWAIT leaves our exited leader unreaped, pinning
                        // its PID/PGID while orphaned descendants are killed.
                        signal_group(pid, libc::SIGKILL);
                        break;
                    }
                    Ok(false) if std::time::Instant::now() < deadline => {
                        std::thread::sleep(Duration::from_millis(25));
                    }
                    Ok(false) => {
                        // The still-live group leader pins this PGID, so the
                        // bounded grace-period escalation cannot hit a reused
                        // process group.
                        signal_group(pid, libc::SIGKILL);
                        let _ = child.child.kill();
                        break;
                    }
                    Err(_) => {
                        // If ownership can no longer be proven with waitid,
                        // only target the specific child handle.
                        let _ = child.child.kill();
                        break;
                    }
                }
            }
        } else {
            let _ = unsafe { libc::kill(pid as libc::pid_t, libc::SIGTERM) };
            if matches!(
                child
                    .child
                    .wait_timeout(crate::process_watchdog::GRACE_PERIOD),
                Ok(None)
            ) {
                let _ = child.child.kill();
            }
        }
        if child.process_group {
            // Every branch above has killed the group or the leader, and the
            // unreaped leader still pins the PGID.
            state.unregister_watchdog(pid);
        }
        if let Ok(status) = child.child.wait() {
            state.status = Some(status);
        }
    }
    #[cfg(windows)]
    {
        child.job.terminate();
        let _ = child.child.kill();
        if let Ok(status) = child.child.wait() {
            state.status = Some(status);
        }
    }
    state.terminating = false;
}

/// Reads a pipe to its end, keeping at most `limit` bytes. The reply says
/// whether any bytes were dropped, so a caller never parses a cut buffer.
fn drain<R: Read + Send + 'static>(
    reader: Option<R>,
    limit: usize,
) -> mpsc::Receiver<std::io::Result<(String, bool)>> {
    let (sender, receiver) = mpsc::channel();
    std::thread::spawn(move || {
        let Some(mut reader) = reader else {
            let _ = sender.send(Ok((String::new(), false)));
            return;
        };
        let mut kept = Vec::new();
        let mut truncated = false;
        let mut chunk = [0u8; 8192];
        loop {
            match reader.read(&mut chunk) {
                Ok(0) => break,
                Err(error) if error.kind() == std::io::ErrorKind::Interrupted => continue,
                Err(error) => {
                    let _ = sender.send(Err(error));
                    return;
                }
                Ok(read) => {
                    let room = limit.saturating_sub(kept.len());
                    truncated |= read > room;
                    kept.extend_from_slice(&chunk[..read.min(room)]);
                }
            }
        }
        let _ = sender.send(Ok((String::from_utf8_lossy(&kept).into_owned(), truncated)));
    });
    receiver
}

fn receive_drain(
    receiver: mpsc::Receiver<std::io::Result<(String, bool)>>,
    deadline: std::time::Instant,
) -> std::io::Result<Option<(String, bool)>> {
    match receiver.recv_timeout(deadline.saturating_duration_since(std::time::Instant::now())) {
        Ok(output) => output.map(Some),
        Err(mpsc::RecvTimeoutError::Disconnected) => {
            Err(std::io::Error::other("Child output reader disconnected."))
        }
        Err(mpsc::RecvTimeoutError::Timeout) => Ok(None),
    }
}

pub struct Output {
    pub code: Option<i32>,
    pub stdout: String,
    pub stderr: String,
    pub timed_out: bool,
    /// True when stdout was longer than its capture limit; `stdout` then holds
    /// only the first part of the stream.
    pub stdout_truncated: bool,
}

/// Run a command to completion (or timeout), capturing bounded output.
pub fn run_with_timeout(
    command: &mut Command,
    timeout: Duration,
    max_stdout: usize,
    max_stderr: usize,
) -> std::io::Result<Output> {
    let child = spawn(command)?;
    wait_with_output(&child, timeout, max_stdout, max_stderr)
}

pub fn wait_with_output(
    child: &Arc<ManagedChild>,
    timeout: Duration,
    max_stdout: usize,
    max_stderr: usize,
) -> std::io::Result<Output> {
    let stdout = drain(child.take_stdout(), max_stdout);
    let stderr = drain(child.take_stderr(), max_stderr);
    let mut timed_out = false;
    let mut wait_error = None;
    let status = match child.wait_timeout(timeout) {
        Ok(Some(status)) => Some(status),
        Ok(None) => {
            timed_out = true;
            terminate_tree(child);
            child.wait().ok()
        }
        Err(error) => {
            wait_error = Some(error);
            terminate_tree(child);
            child.wait().ok()
        }
    };
    let drain_deadline = std::time::Instant::now() + PIPE_DRAIN_TIMEOUT;
    let stdout = receive_drain(stdout, drain_deadline)?;
    let stderr = receive_drain(stderr, drain_deadline)?;
    timed_out |= stdout.is_none() || stderr.is_none();
    let (stdout, stdout_truncated) = stdout.unwrap_or_default();
    let (stderr, _) = stderr.unwrap_or_default();
    if let Some(error) = wait_error {
        return Err(error);
    }
    let Some(status) = status else {
        return Err(std::io::Error::other(
            "Child process status is unavailable.",
        ));
    };
    let output = Output {
        code: status.code(),
        stdout,
        stderr,
        timed_out,
        stdout_truncated,
    };
    Ok(output)
}

/// A cancellable, single-slot child process (formats / video-info lookups).
pub struct TrackedSlot {
    state: Mutex<TrackedState>,
    starting: Mutex<()>,
}

struct TrackedState {
    generation: u64,
    client_id: u64,
    // A cancel can run on the blocking pool before the corresponding reserve.
    // Remembering the highest sequence seen also rejects delayed replacements.
    last_seq: u64,
    current: Option<TrackedOperation>,
}

struct TrackedOperation {
    generation: u64,
    lookup: (u64, u64),
    child: Option<Arc<ManagedChild>>,
    cancelled: Arc<watch::Sender<bool>>,
}

pub enum ReservationError {
    StaleClient,
    Cancelled,
}

pub enum TrackedError {
    Spawn(String),
    Cancelled,
    TimedOut,
}

/// A single-slot reservation acquired before the settings barrier. Dropping
/// it releases the slot only if no newer request has replaced it.
pub struct TrackedReservation<'a> {
    slot: &'a TrackedSlot,
    generation: u64,
    cancelled: Arc<watch::Sender<bool>>,
}

impl TrackedReservation<'_> {
    pub fn is_cancelled(&self) -> bool {
        *self.cancelled.borrow()
    }

    /// A receiver that observes this reservation's cancellation. It starts
    /// with the current value, so a cancel that already happened is seen.
    pub fn cancellation_flag(&self) -> watch::Receiver<bool> {
        self.cancelled.subscribe()
    }
}

impl Drop for TrackedReservation<'_> {
    fn drop(&mut self) {
        self.slot
            .release_reservation(self.generation, &self.cancelled);
    }
}

impl TrackedSlot {
    pub const fn new() -> Self {
        Self {
            state: Mutex::new(TrackedState {
                generation: 0,
                client_id: 0,
                last_seq: 0,
                current: None,
            }),
            starting: Mutex::new(()),
        }
    }

    pub fn open_client(&self, client_id: u64) {
        let mut state = self.state.lock().unwrap_or_else(|p| p.into_inner());
        state.client_id = client_id;
        state.last_seq = 0;
    }

    /// A targeted cancel never takes a replacement. Shutdown owns every slot.
    pub fn cancel(&self, lookup: Option<(u64, u64)>) {
        let operation = {
            let mut state = self
                .state
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if let Some((client_id, seq)) = lookup {
                if state.client_id != client_id {
                    return;
                }
                state.last_seq = state.last_seq.max(seq);
                if state
                    .current
                    .as_ref()
                    .is_none_or(|op| op.lookup != (client_id, seq))
                {
                    return;
                }
            }
            state.generation = state.generation.wrapping_add(1);
            state.current.take()
        };
        if let Some(operation) = operation {
            operation.cancelled.send_replace(true);
            if let Some(child) = operation.child {
                terminate_tree(&child);
            }
        }
    }

    /// Reserve the slot on the blocking pool in renderer sequence order.
    /// Replacing a pending reservation invalidates its token;
    /// replacing a running one also terminates its process tree.
    pub fn reserve(
        &self,
        client_id: u64,
        seq: u64,
    ) -> Result<TrackedReservation<'_>, ReservationError> {
        let starting = self
            .starting
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let cancelled = Arc::new(watch::channel(false).0);
        let (generation, previous) = {
            let mut state = self
                .state
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if client_id == 0 || state.client_id != client_id {
                return Err(ReservationError::StaleClient);
            }
            if seq <= state.last_seq {
                return Err(ReservationError::Cancelled);
            }
            state.last_seq = seq;
            state.generation = state.generation.wrapping_add(1);
            let generation = state.generation;
            let previous = state.current.take();
            state.current = Some(TrackedOperation {
                generation,
                lookup: (client_id, seq),
                child: None,
                cancelled: Arc::clone(&cancelled),
            });
            (generation, previous)
        };
        if let Some(previous) = previous {
            previous.cancelled.send_replace(true);
            if let Some(child) = previous.child {
                terminate_tree(&child);
            }
        }
        drop(starting);
        Ok(TrackedReservation {
            slot: self,
            generation,
            cancelled,
        })
    }

    fn reservation_is_current(&self, reservation: &TrackedReservation<'_>) -> bool {
        let state = self
            .state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        state.generation == reservation.generation
            && state.current.as_ref().is_some_and(|operation| {
                operation.generation == reservation.generation
                    && Arc::ptr_eq(&operation.cancelled, &reservation.cancelled)
                    && !reservation.is_cancelled()
            })
    }

    fn release_reservation(&self, generation: u64, cancelled: &Arc<watch::Sender<bool>>) {
        let mut state = self
            .state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if state.generation == generation
            && state.current.as_ref().is_some_and(|operation| {
                operation.generation == generation && Arc::ptr_eq(&operation.cancelled, cancelled)
            })
        {
            state.current = None;
        }
    }

    /// Run a command using a reservation captured before an asynchronous
    /// handoff. Cancellation during preparation refuses to spawn; cancellation
    /// racing spawn kills the late child before it can become the active job.
    pub fn run_reserved_with<T>(
        &self,
        reservation: TrackedReservation<'_>,
        mut command: Command,
        timeout: Duration,
        max_stdout: usize,
        max_stderr: usize,
        transform: impl FnOnce(Output) -> T,
    ) -> Result<T, TrackedError> {
        // Serialize replacement through publication, but never hold this gate
        // while waiting for a child. `cancel` can still invalidate a pending
        // reservation while spawn is in progress.
        let starting = self
            .starting
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if !self.reservation_is_current(&reservation) {
            return Err(TrackedError::Cancelled);
        }
        let child = match spawn(&mut command) {
            Ok(child) => child,
            Err(error) => return Err(TrackedError::Spawn(error.to_string())),
        };
        let registered = {
            let mut state = self
                .state
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if state.generation == reservation.generation
                && state.current.as_ref().is_some_and(|operation| {
                    operation.generation == reservation.generation
                        && Arc::ptr_eq(&operation.cancelled, &reservation.cancelled)
                        && !reservation.is_cancelled()
                })
            {
                if let Some(operation) = state.current.as_mut() {
                    operation.child = Some(Arc::clone(&child));
                }
                true
            } else {
                false
            }
        };
        drop(starting);
        if !registered {
            reservation.cancelled.send_replace(true);
            terminate_tree(&child);
            return Err(TrackedError::Cancelled);
        }
        let output = wait_with_output(&child, timeout, max_stdout, max_stderr);
        if !self.reservation_is_current(&reservation) {
            return Err(TrackedError::Cancelled);
        }
        let output = match output {
            Ok(output) => output,
            Err(error) => return Err(TrackedError::Spawn(error.to_string())),
        };
        if output.timed_out {
            return Err(TrackedError::TimedOut);
        }
        let transformed = transform(output);
        if !self.reservation_is_current(&reservation) {
            return Err(TrackedError::Cancelled);
        }
        Ok(transformed)
    }
}
