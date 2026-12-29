//! Window lifecycle: startup splash, deferred main-window reveal, the
//! close flow (confirm while busy, flush settings, then destroy), restart, and
//! shutdown cleanup.

use crate::app_state::{MAIN_WINDOW, SPLASH_WINDOW};
use crate::constants::{SETTINGS_FLUSH_TIMEOUT, SPLASH_FADE_DELAY};
use crate::types::SettingsTicket;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::Mutex;
use tauri::{AppHandle, Manager, WebviewUrl, WebviewWindow, WebviewWindowBuilder};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};

static MAIN_VISIBLE: AtomicBool = AtomicBool::new(false);
static WINDOW_GENERATION: AtomicU64 = AtomicU64::new(0);
static CLOSE_IN_PROGRESS: AtomicBool = AtomicBool::new(false);
static CLOSE_CONFIRMING: AtomicBool = AtomicBool::new(false);
static CLOSE_ACKNOWLEDGED: AtomicBool = AtomicBool::new(false);
static CLOSE_GENERATION: AtomicU64 = AtomicU64::new(0);
// Native dialogs are asynchronous. Keep one timeout warning visible even if
// the user retries close repeatedly while the previous warning is open.
static CLOSE_TIMEOUT_DIALOG_VISIBLE: AtomicBool = AtomicBool::new(false);
static CLOSE_STATE_LOCK: Mutex<()> = Mutex::new(());
pub static APP_QUITTING: AtomicBool = AtomicBool::new(false);
// Set only by an explicit quit request. APP_QUITTING is cleared whenever a
// close is cancelled, so a forced close needs this to know the quit still applies.
static QUIT_REQUESTED: AtomicBool = AtomicBool::new(false);
// Background stops started when the macOS window closes. A reopened window
// stays hidden until they finish, so a stop cannot cancel work started in it.
static BACKGROUND_STOPS: AtomicUsize = AtomicUsize::new(0);
// Claimed by the first readiness report or the fallback timer. MAIN_VISIBLE is
// published only when the claimed reveal runs, after the splash fade and the
// background-stop wait.
static REVEAL_CLAIMED: AtomicBool = AtomicBool::new(false);
// Set while a forced-close prompt is open, so a second prompt is not stacked.
static FORCED_CLOSE_DIALOG_VISIBLE: AtomicBool = AtomicBool::new(false);

pub fn create_splash(app: &AppHandle) {
    if app.get_webview_window(SPLASH_WINDOW).is_some() {
        return;
    }
    let builder =
        WebviewWindowBuilder::new(app, SPLASH_WINDOW, WebviewUrl::App("splash.html".into()))
            .title("ROSI")
            .inner_size(360.0, 360.0)
            .resizable(false)
            .decorations(false)
            .shadow(false)
            .always_on_top(true)
            .skip_taskbar(true)
            .center();
    match builder.build() {
        Ok(splash) => {
            // A stuck splash must never outlive a failed startup.
            std::thread::spawn(move || {
                std::thread::sleep(std::time::Duration::from_secs(30));
                let _ = splash.destroy();
            });
        }
        Err(error) => crate::logging::warn(&format!("Could not create splash window: {error}")),
    }
}

fn close_splash(app: &AppHandle) {
    if let Some(splash) = app.get_webview_window(SPLASH_WINDOW) {
        let _ = splash.destroy();
    }
}

/// Only the bundled frontend (and the Vite dev server in debug builds) may
/// load in the main webview.
pub fn is_app_url(url: &tauri::Url) -> bool {
    match url.scheme() {
        "tauri" => url.host_str() == Some("localhost"),
        "http" | "https" => {
            let host = url.host_str().unwrap_or_default();
            host == "tauri.localhost"
                || (cfg!(debug_assertions)
                    && matches!(host, "localhost" | "127.0.0.1")
                    && url.port() == Some(5173))
        }
        "about" => url.as_str() == "about:blank",
        _ => false,
    }
}

/// Hand a blocked navigation to the system browser when it is a safe
/// external URL; everything else is dropped. Validation resolves DNS, so it
/// runs off the UI thread that delivers navigation callbacks.
fn open_blocked_url(app: &AppHandle, url: &tauri::Url) {
    use tauri_plugin_opener::OpenerExt;
    let app = app.clone();
    let url = url.clone();
    std::thread::spawn(move || {
        if crate::validation::is_safe_external_url(url.as_str()) {
            if let Err(error) = app.opener().open_url(url.as_str(), None::<&str>) {
                crate::logging::warn(&format!("Could not open external URL: {error}"));
            }
        } else {
            crate::logging::warn(&format!("Blocked navigation to {}", url.scheme()));
        }
    });
}

/// Injected into every frame of the main window before page scripts run.
/// WebView2 honours F5 / Ctrl+R / Ctrl+P and every engine offers Reload in its
/// default context menu; a reload would drop in-memory download state while
/// yt-dlp keeps running. Editable fields and text selections keep their
/// native menu so right-click Paste and Copy still work.
const WEBVIEW_GUARD_SCRIPT: &str = r#"
(function () {
  if (window.__ROSI_WEBVIEW_GUARD__) return;
  window.__ROSI_WEBVIEW_GUARD__ = true;
  function editable(target) {
    var el = target instanceof Element ? target : null;
    if (!el) return false;
    if (el.closest("textarea, [contenteditable=''], [contenteditable='true']")) return true;
    var input = el.closest("input");
    return !!input && !/^(button|checkbox|radio|range|color|file|submit|reset|image)$/i.test(input.type);
  }
  document.addEventListener("contextmenu", function (event) {
    var selection = window.getSelection && window.getSelection();
    var hasSelection = !!selection && !selection.isCollapsed && String(selection).trim() !== "";
    if (!editable(event.target) && !hasSelection) event.preventDefault();
  }, true);
  window.addEventListener("keydown", function (event) {
    var key = String(event.key || "").toLowerCase();
    var mod = event.ctrlKey || event.metaKey;
    if (key === "f5" || (mod && !event.altKey && (key === "r" || key === "p"))) {
      event.preventDefault();
    }
  }, true);
})();
"#;

fn build_main(app: &AppHandle) -> Result<WebviewWindow, String> {
    let config = app
        .config()
        .app
        .windows
        .iter()
        .find(|window| window.label == MAIN_WINDOW)
        .cloned()
        .ok_or_else(|| "tauri.conf.json has no main window".to_string())?;
    let navigation_app = app.clone();
    let popup_app = app.clone();
    let builder =
        WebviewWindowBuilder::from_config(app, &config).map_err(|error| error.to_string())?;
    // E2E specs keep sampling the page while the window sits behind other apps.
    // Windows ignores `focused` for a window created hidden; `e2e_windows`
    // keeps the reveal from activating it there.
    #[cfg(feature = "e2e")]
    let builder = builder
        .background_throttling(tauri::utils::config::BackgroundThrottlingPolicy::Disabled)
        .focused(!e2e_background());
    // The renderer applies the native theme before reporting ready. Building
    // the webview must not load settings or probe a stored destination.
    builder
        .on_page_load(|_, payload| {
            if matches!(payload.event(), tauri::webview::PageLoadEvent::Started) {
                crate::app_menu::begin_page();
            }
        })
        .initialization_script_for_all_frames(WEBVIEW_GUARD_SCRIPT)
        .on_navigation(move |url| {
            if is_app_url(url) {
                return true;
            }
            open_blocked_url(&navigation_app, url);
            false
        })
        .on_new_window(move |url, _features| {
            open_blocked_url(&popup_app, &url);
            tauri::webview::NewWindowResponse::Deny
        })
        .build()
        .map_err(|error| error.to_string())
        .inspect(|window| {
            #[cfg(all(feature = "e2e", target_os = "macos"))]
            if e2e_background() {
                e2e_macos::keep_rendering(window);
            }
            fit_to_work_area(window);
        })
}

/// The configured 1200x900 (logical) window is taller than the work area of
/// common 1366x768 laptops at 125% scaling, which leaves the bottom of the UI
/// under the taskbar. Shrink it to fit the monitor the window opens on; the
/// page itself scrolls, and the OS still enforces the configured minimum.
fn fit_to_work_area(window: &WebviewWindow) {
    let monitor = window
        .current_monitor()
        .ok()
        .flatten()
        .or_else(|| window.primary_monitor().ok().flatten());
    let (Some(monitor), Ok(outer), Ok(inner)) = (monitor, window.outer_size(), window.inner_size())
    else {
        return;
    };
    let area = monitor.work_area().size;
    let max_width = area.width.saturating_mul(95) / 100;
    let max_height = area.height.saturating_mul(95) / 100;
    if outer.width <= max_width && outer.height <= max_height {
        return;
    }
    let frame_width = outer.width.saturating_sub(inner.width);
    let frame_height = outer.height.saturating_sub(inner.height);
    let size = tauri::PhysicalSize::new(
        outer.width.min(max_width).saturating_sub(frame_width),
        outer.height.min(max_height).saturating_sub(frame_height),
    );
    let _ = window.set_size(size);
    let _ = window.center();
}

/// Background E2E runs on macOS and Windows: the app never takes focus and its
/// window stays below other apps. scripts/test-e2e.js sets
/// `ROSI_E2E_BACKGROUND=1` unless CI or `ROSI_E2E_FOREGROUND=1` is set.
#[cfg(feature = "e2e")]
pub fn e2e_background() -> bool {
    (cfg!(target_os = "macos") || cfg!(target_os = "windows"))
        && std::env::var("ROSI_E2E_BACKGROUND").as_deref() == Ok("1")
}

/// Win32 reveal for Windows background runs. tao cannot show a window that was
/// created hidden without activating it: it removes its no-activate marker when
/// creation ends, so its `show` calls `ShowWindow(SW_SHOW)`, and `unminimize`
/// restores with activation. This path therefore uses Win32 directly.
///
/// tao's VISIBLE flag stays clear on purpose. With it set, every later tao flag
/// change runs `ShowWindow(SW_SHOW)` and activates the window. With it clear,
/// every later tao flag change runs `ShowWindow(SW_HIDE)` and hides it. So the
/// background path makes no tao flag setter calls after the reveal, and it does
/// not call tao's `set_always_on_bottom`, which goes through the same path.
/// `is_visible` reads `IsWindowVisible`, so it still reports the real state.
#[cfg(all(feature = "e2e", target_os = "windows"))]
mod e2e_windows {
    use tauri::WebviewWindow;
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        SetWindowPos, ShowWindow, HWND_BOTTOM, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE,
        SW_SHOWNOACTIVATE,
    };

    pub fn reveal_without_activation(window: &WebviewWindow) {
        let hwnd = match window.hwnd() {
            Ok(hwnd) => hwnd.0,
            Err(error) => {
                crate::logging::warn(&format!(
                    "E2E background: could not reach the main window ({error}); it stays hidden."
                ));
                return;
            }
        };
        let flags = SWP_NOACTIVATE | SWP_NOMOVE | SWP_NOSIZE;
        // SAFETY: `hwnd` is the live main-window handle from tauri. These calls
        // only change z-order and show state; none of them activates a window.
        unsafe {
            // Move to the bottom while hidden, so the first visible frame is
            // already below other windows.
            let _ = SetWindowPos(hwnd, HWND_BOTTOM, 0, 0, 0, 0, flags);
            let _ = ShowWindow(hwnd, SW_SHOWNOACTIVATE);
            // A newly shown window may land on top, so move it down again.
            let _ = SetWindowPos(hwnd, HWND_BOTTOM, 0, 0, 0, 0, flags);
        }
    }
}

/// E2E background runs keep the main page rendering while the window sits
/// behind other apps. WebKit treats a covered window as occluded and marks the
/// page hidden, which stops animation frames and CSS transitions. Turning
/// WebKit's occlusion detection off for the main webview leaves the window's
/// level, focus and visibility alone. The selector is private, so every call
/// goes through `respondsToSelector:` first and a missing selector is only
/// logged.
#[cfg(all(feature = "e2e", target_os = "macos"))]
mod e2e_macos {
    use std::ffi::{c_char, c_void};
    use tauri::WebviewWindow;

    type Id = *mut c_void;
    type Sel = *mut c_void;

    #[link(name = "objc", kind = "dylib")]
    extern "C" {
        fn sel_registerName(name: *const c_char) -> Sel;
        // Never called through this declaration. Each call casts its address to
        // the exact signature it uses, which arm64 requires.
        fn objc_msgSend();
    }

    pub fn reveal_without_activation(window: &WebviewWindow) {
        let _ = window.set_always_on_bottom(true);
        // Tao's show() calls makeKeyAndOrderFront:. Order the window behind its
        // peers without making it key or disturbing the user's active app.
        if let Err(error) = window.with_webview(|webview| unsafe {
            let order_back: unsafe extern "C" fn(Id, Sel, Id) =
                std::mem::transmute(objc_msgSend as *const c_void);
            order_back(
                webview.ns_window(),
                sel_registerName(c"orderBack:".as_ptr()),
                std::ptr::null_mut(),
            );
        }) {
            crate::logging::warn(&format!("Could not reveal the E2E window: {error}"));
        }
    }

    /// Stops WebKit from reporting the main webview as occluded. `with_webview`
    /// runs the closure on the main thread (WKWebView access requires it) and
    /// does nothing if the webview is already gone.
    pub fn keep_rendering(window: &WebviewWindow) {
        let result = window.with_webview(|webview| {
            // SAFETY: called on the main thread by `with_webview`; the pointer
            // is the live WKWebView that wry owns for this webview.
            let outcome = unsafe { disable_occlusion_detection(webview.inner()) };
            match outcome {
                Ok(previous) => crate::logging::info(&format!(
                    "E2E background: WebKit occlusion detection off for the main webview (was {}).",
                    if previous { "on" } else { "off" }
                )),
                Err(reason) => crate::logging::warn(&format!(
                    "E2E background: occlusion detection not changed ({reason}); the page may pause while hidden."
                )),
            }
        });
        if let Err(error) = result {
            crate::logging::warn(&format!(
                "E2E background: could not reach the main webview ({error})."
            ));
        }
    }

    /// Returns the previous setting when the private accessors exist.
    ///
    /// # Safety
    /// `view` must be null or a valid WKWebView pointer, and the caller must be
    /// on the main thread.
    unsafe fn disable_occlusion_detection(view: *mut c_void) -> Result<bool, &'static str> {
        if view.is_null() {
            return Err("no WKWebView");
        }
        let send_responds: unsafe extern "C" fn(Id, Sel, Sel) -> i8 =
            std::mem::transmute(objc_msgSend as *const c_void);
        let send_get: unsafe extern "C" fn(Id, Sel) -> i8 =
            std::mem::transmute(objc_msgSend as *const c_void);
        let send_set: unsafe extern "C" fn(Id, Sel, i8) =
            std::mem::transmute(objc_msgSend as *const c_void);

        let responds = sel_registerName(c"respondsToSelector:".as_ptr());
        let getter = sel_registerName(c"_windowOcclusionDetectionEnabled".as_ptr());
        let setter = sel_registerName(c"_setWindowOcclusionDetectionEnabled:".as_ptr());
        if send_responds(view, responds, getter) == 0 || send_responds(view, responds, setter) == 0
        {
            return Err("private selector missing on this WebKit");
        }
        let previous = send_get(view, getter) != 0;
        send_set(view, setter, 0);
        Ok(previous)
    }
}

fn reveal(window: &WebviewWindow) {
    #[cfg(feature = "e2e")]
    if e2e_background() {
        reveal_e2e_background(window);
        return;
    }
    let _ = window.unminimize();
    let _ = window.show();
    let _ = window.set_focus();
}

/// Only macOS and Windows enable background mode; each has a non-activating reveal.
#[cfg(feature = "e2e")]
fn reveal_e2e_background(window: &WebviewWindow) {
    #[cfg(target_os = "windows")]
    e2e_windows::reveal_without_activation(window);
    #[cfg(target_os = "macos")]
    e2e_macos::reveal_without_activation(window);
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    let _ = window;
}

/// Create the (hidden) main window if needed, or focus the existing one.
pub fn show_main_window(app: &AppHandle) -> Result<(), String> {
    if let Some(window) = app.get_webview_window(MAIN_WINDOW) {
        if MAIN_VISIBLE.load(Ordering::SeqCst) {
            reveal(&window);
        } else if let Some(splash) = app.get_webview_window(SPLASH_WINDOW) {
            // Relaunched while still starting: bring the splash forward so the
            // second launch visibly lands on the running instance.
            let _ = splash.set_focus();
        }
        return Ok(());
    }
    MAIN_VISIBLE.store(false, Ordering::SeqCst);
    REVEAL_CLAIMED.store(false, Ordering::SeqCst);
    // Only a successful shutdown destroys the main window, so a window built
    // here follows finished shutdown work. A quit keeps its marker.
    if !APP_QUITTING.load(Ordering::SeqCst) {
        reset_shutdown_marker();
    }
    let window = build_main(app)?;
    let generation = WINDOW_GENERATION.load(Ordering::SeqCst);
    let handle = app.clone();
    // Fallback: reveal even if the renderer never reports readiness.
    std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_secs(15));
        let main_thread = handle.clone();
        let _ = handle.run_on_main_thread(move || {
            if WINDOW_GENERATION.load(Ordering::SeqCst) != generation
                || REVEAL_CLAIMED.swap(true, Ordering::SeqCst)
            {
                return;
            }
            crate::logging::warn_deferred(
                "Main window did not report ready in time; showing it anyway.",
            );
            MAIN_VISIBLE.store(true, Ordering::SeqCst);
            close_splash(&main_thread);
            reveal(&window);
        });
    });
    Ok(())
}

#[tauri::command]
pub fn mark_main_window_ready(app: AppHandle, window: WebviewWindow) {
    if window.label() != MAIN_WINDOW {
        return;
    }
    // Ahead of the reveal claim: the fallback timer may have taken it, and the
    // updater keeps its own once-per-process mark.
    crate::app_menu::flush_pending_menu_actions();
    crate::updater::renderer_ready();
    let generation = WINDOW_GENERATION.load(Ordering::SeqCst);
    if REVEAL_CLAIMED.swap(true, Ordering::SeqCst) {
        return;
    }
    crate::logging::info("Main window reported ready.");
    let delay = if app.get_webview_window(SPLASH_WINDOW).is_some() {
        SPLASH_FADE_DELAY
    } else {
        std::time::Duration::ZERO
    };
    std::thread::spawn(move || {
        std::thread::sleep(delay);
        // Bounded, so a stuck stop cannot keep the window hidden forever.
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(15);
        while BACKGROUND_STOPS.load(Ordering::SeqCst) > 0 && std::time::Instant::now() < deadline {
            std::thread::sleep(std::time::Duration::from_millis(25));
        }
        let handle = app.clone();
        let _ = app.run_on_main_thread(move || {
            if WINDOW_GENERATION.load(Ordering::SeqCst) != generation {
                return;
            }
            // Published here, after both waits, so a relaunch that finds the
            // window cannot reveal it earlier.
            MAIN_VISIBLE.store(true, Ordering::SeqCst);
            close_splash(&handle);
            reveal(&window);
        });
    });
}

fn destroy_main(app: &AppHandle) -> Result<(), String> {
    let Some(window) = app.get_webview_window(MAIN_WINDOW) else {
        cancel_close();
        return Err("The main window was unavailable after state flush.".into());
    };
    if let Err(error) = window.destroy() {
        cancel_close();
        return Err(format!("Could not close the main window: {error}"));
    }
    Ok(())
}

fn cancel_close() {
    let _state = CLOSE_STATE_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    // Every caller abandons the close for good, so a quit it belonged to is over.
    abandon_quit();
    cancel_close_locked();
}

/// ROSI stays open: forget the quit, and tell macOS if a logout waits for it.
fn abandon_quit() {
    QUIT_REQUESTED.store(false, Ordering::SeqCst);
    APP_QUITTING.store(false, Ordering::SeqCst);
    #[cfg(target_os = "macos")]
    crate::app_menu::answer_session_end(false);
}

/// The quit is confirmed. AppKit ends the process itself when it asked.
fn leave(app: &AppHandle) {
    #[cfg(target_os = "macos")]
    if crate::app_menu::answer_session_end(true) {
        return;
    }
    app.exit(0);
}

#[cfg(target_os = "macos")]
pub fn quit_requested() -> bool {
    QUIT_REQUESTED.load(Ordering::SeqCst)
}

fn cancel_close_locked() {
    CLOSE_IN_PROGRESS.store(false, Ordering::SeqCst);
    CLOSE_CONFIRMING.store(false, Ordering::SeqCst);
    CLOSE_ACKNOWLEDGED.store(false, Ordering::SeqCst);
    CLOSE_GENERATION.fetch_add(1, Ordering::SeqCst);
    APP_QUITTING.store(false, Ordering::SeqCst);
    crate::logging::warn("Close cancelled because durable state could not be confirmed.");
}

fn cancel_close_generation(generation: u64) -> bool {
    let _state = CLOSE_STATE_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    if CLOSE_GENERATION.load(Ordering::SeqCst) != generation
        || !CLOSE_IN_PROGRESS.load(Ordering::SeqCst)
    {
        return false;
    }
    cancel_close_locked();
    true
}

fn expire_unacknowledged_close_generation(generation: u64) -> bool {
    let _state = CLOSE_STATE_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    if CLOSE_GENERATION.load(Ordering::SeqCst) != generation
        || !CLOSE_IN_PROGRESS.load(Ordering::SeqCst)
        || CLOSE_ACKNOWLEDGED.load(Ordering::SeqCst)
    {
        return false;
    }
    cancel_close_locked();
    true
}

fn acknowledge_close_generation(generation: u64) -> bool {
    let _state = CLOSE_STATE_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    if CLOSE_GENERATION.load(Ordering::SeqCst) != generation
        || !CLOSE_IN_PROGRESS.load(Ordering::SeqCst)
    {
        return false;
    }
    CLOSE_ACKNOWLEDGED.store(true, Ordering::SeqCst);
    true
}

#[cfg(feature = "e2e")]
#[tauri::command]
pub fn e2e_cancel_close_request(window: WebviewWindow, generation: u64) -> Result<(), String> {
    if window.label() != MAIN_WINDOW {
        return Err("Only the main window may cancel an E2E close request.".into());
    }
    let _state = CLOSE_STATE_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    if CLOSE_GENERATION.load(Ordering::SeqCst) != generation
        || !CLOSE_IN_PROGRESS.load(Ordering::SeqCst)
    {
        return Err("The E2E close request is no longer current.".into());
    }
    CLOSE_IN_PROGRESS.store(false, Ordering::SeqCst);
    CLOSE_CONFIRMING.store(false, Ordering::SeqCst);
    CLOSE_ACKNOWLEDGED.store(false, Ordering::SeqCst);
    CLOSE_GENERATION.fetch_add(1, Ordering::SeqCst);
    abandon_quit();
    crate::logging::info("E2E close request retired after renderer flush acknowledgement.");
    Ok(())
}

fn close_generation_is_current(generation: u64) -> bool {
    let _state = CLOSE_STATE_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    CLOSE_IN_PROGRESS.load(Ordering::SeqCst)
        && CLOSE_GENERATION.load(Ordering::SeqCst) == generation
}

fn consume_close_generation(generation: u64) -> bool {
    let _state = CLOSE_STATE_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    if !CLOSE_IN_PROGRESS.load(Ordering::SeqCst)
        || !CLOSE_ACKNOWLEDGED.load(Ordering::SeqCst)
        || CLOSE_GENERATION.load(Ordering::SeqCst) != generation
    {
        return false;
    }
    // Retire the token before releasing the lock so a late timeout cannot
    // cancel this close after durability has been confirmed.
    CLOSE_GENERATION.fetch_add(1, Ordering::SeqCst);
    CLOSE_ACKNOWLEDGED.store(false, Ordering::SeqCst);
    true
}

pub(crate) fn closing() -> bool {
    CLOSE_IN_PROGRESS.load(Ordering::SeqCst)
        || APP_QUITTING.load(Ordering::SeqCst)
        || shutdown_started()
}

fn begin_flush_and_close(app: AppHandle) {
    let generation = {
        let _state = CLOSE_STATE_LOCK
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        CLOSE_IN_PROGRESS.store(true, Ordering::SeqCst);
        CLOSE_ACKNOWLEDGED.store(false, Ordering::SeqCst);
        CLOSE_GENERATION.fetch_add(1, Ordering::SeqCst) + 1
    };
    crate::submit::invalidate_window();
    crate::app_state::emit("prepare-for-close", generation);
    std::thread::spawn(move || {
        std::thread::sleep(SETTINGS_FLUSH_TIMEOUT);
        if expire_unacknowledged_close_generation(generation) {
            crate::logging::warn(
                "Timed out waiting for renderer settings flush; leaving the app open.",
            );
            if CLOSE_TIMEOUT_DIALOG_VISIBLE
                .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
                .is_ok()
            {
                offer_forced_close(
                    &app,
                    "Save Still Pending",
                    "ROSI could not confirm that settings and the download queue were saved.\n\nKeep ROSI open and try closing again after the save finishes, or close without saving the latest changes.",
                    || CLOSE_TIMEOUT_DIALOG_VISIBLE.store(false, Ordering::SeqCst),
                );
            }
        }
    });
}

/// Main window close: refuse while a Deno install runs, confirm while a
/// download or queue is active, ask the renderer to flush pending settings,
/// then destroy the window.
pub fn on_main_close_requested(app: &AppHandle, api: &tauri::CloseRequestApi) {
    api.prevent_close();
    if CLOSE_IN_PROGRESS.load(Ordering::SeqCst) {
        return;
    }
    if crate::deno::install_running() {
        // A package manager is running Deno's installer. Closing under it would
        // leave the install half-done, so the window stays open and any quit
        // request is withdrawn, as a cancelled close is.
        abandon_quit();
        crate::notices::show(
            "Deno Is Installing",
            "ROSI will stay open until the Deno install finishes. Close ROSI again after it completes.",
            crate::notices::NoticeKind::Warning,
            true,
        );
        return;
    }
    if CLOSE_CONFIRMING.swap(true, Ordering::SeqCst) {
        return;
    }
    let handle = app.clone();
    std::thread::spawn(move || {
        // Queue restoration can still be running when the user first closes.
        if !crate::downloader::is_busy() && !crate::queue::is_running() {
            begin_flush_and_close(handle);
            CLOSE_CONFIRMING.store(false, Ordering::SeqCst);
            return;
        }
        let mut dialog = handle
            .dialog()
            .message("A download is currently in progress.\n\nClosing ROSI now will cancel the active download. Are you sure?")
            .title("Download in Progress")
            .kind(MessageDialogKind::Warning)
            .buttons(MessageDialogButtons::OkCancelCustom(
                "Close Anyway".to_string(),
                "Cancel".to_string(),
            ));
        if let Some(window) = handle.get_webview_window(MAIN_WINDOW) {
            dialog = dialog.parent(&window);
        }
        // Only the test profile may supply the native "Close Anyway" response.
        #[cfg(feature = "e2e")]
        let confirmed =
            std::fs::remove_file(crate::app_state::data_dir().join("e2e-confirm-active-close"))
                .is_ok()
                || dialog.blocking_show();
        #[cfg(not(feature = "e2e"))]
        let confirmed = dialog.blocking_show();
        CLOSE_CONFIRMING.store(false, Ordering::SeqCst);
        if confirmed {
            begin_flush_and_close(handle);
        } else {
            abandon_quit();
        }
    });
}

#[tauri::command]
pub async fn notify_settings_flushed(
    app: AppHandle,
    window: WebviewWindow,
    generation: u64,
    ticket: Option<SettingsTicket>,
) -> Result<(), String> {
    if window.label() != MAIN_WINDOW {
        return Err("Only the main window can complete a close request.".into());
    }
    if !acknowledge_close_generation(generation) {
        return Err("The close request expired before its state flush completed.".into());
    }
    let shutdown = tauri::async_runtime::spawn_blocking(move || {
        #[cfg(feature = "e2e")]
        if let Some(delay) = std::env::var("ROSI_E2E_CLOSE_SHUTDOWN_DELAY_MS")
            .ok()
            .and_then(|value| value.parse::<u64>().ok())
            .map(|milliseconds| milliseconds.min(10_000))
        {
            std::thread::sleep(std::time::Duration::from_millis(delay));
        }
        settings_on_disk(ticket)?;
        shutdown_for_close(generation)
    })
    .await;
    let claim = match shutdown {
        Ok(result) => result,
        Err(error) => Err(format!("Could not finish application shutdown: {error}")),
    };
    let claim = match claim {
        Ok(claim) => claim,
        Err(error) => {
            cancel_close_generation(generation);
            offer_forced_close(
                &app,
                "Could Not Save Before Closing",
                &format!("ROSI could not durably save its state before closing.\n\n{error}\n\nKeep ROSI open to retry, or close without saving the latest changes."),
                || {},
            );
            return Err(format!(
                "Could not durably save application state before closing: {error}"
            ));
        }
    };
    if !consume_close_generation(generation) {
        // The close expired while shutdown ran; the app stays open, so the
        // completed preflush must not keep blocking installs.
        claim.release();
        return Err("The close request expired before its state flush completed.".into());
    }
    if let Err(error) = destroy_main(&app) {
        // A missing window means the close already completed; a failed destroy
        // keeps the window open, so give the claim back for that case.
        if app.get_webview_window(MAIN_WINDOW).is_some() {
            claim.release();
        }
        return Err(error);
    }
    crate::logging::info("Settings and download queue flushed; closing main window.");
    Ok(())
}

pub fn on_main_destroyed(app: &AppHandle) {
    crate::submit::invalidate_window();
    WINDOW_GENERATION.fetch_add(1, Ordering::SeqCst);
    crate::app_menu::discard_menu_actions();
    crate::logging::info("Main window closed.");
    MAIN_VISIBLE.store(false, Ordering::SeqCst);
    {
        let _state = CLOSE_STATE_LOCK
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        CLOSE_IN_PROGRESS.store(false, Ordering::SeqCst);
        CLOSE_ACKNOWLEDGED.store(false, Ordering::SeqCst);
        CLOSE_GENERATION.fetch_add(1, Ordering::SeqCst);
    }
    close_splash(app);
    #[cfg(target_os = "macos")]
    if !APP_QUITTING.load(Ordering::SeqCst) {
        // macOS keeps the app in the Dock; a closed window still stops work.
        // Stopping waits for child processes, which must not block this UI
        // thread.
        stop_active_work_in_background();
        return;
    }
    if APP_QUITTING.load(Ordering::SeqCst) {
        leave(app);
    }
}

/// Quit from the app menu: run the normal close flow first, then exit.
#[cfg(target_os = "macos")]
pub fn request_quit(app: &AppHandle) {
    // The single "shutting down" guard: a repeated quit request while a quit
    // is already under way (or a restart) is ignored.
    if APP_QUITTING.swap(true, Ordering::SeqCst) {
        return;
    }
    QUIT_REQUESTED.store(true, Ordering::SeqCst);
    match app.get_webview_window(MAIN_WINDOW) {
        Some(window) => {
            if let Err(error) = window.close() {
                cancel_close();
                crate::logging::error(&format!("Could not begin a durable quit: {error}"));
                crate::notices::show(
                    "Could Not Quit ROSI",
                    &format!("ROSI could not begin quitting safely: {error}"),
                    crate::notices::NoticeKind::Error,
                    false,
                );
            }
        }
        // Shutdown flushes to disk and waits for child processes, so it runs
        // off the main thread; the outcome is handled the same way.
        None => {
            let handle = app.clone();
            std::thread::spawn(move || match join_shutdown() {
                Ok(()) => leave(&handle),
                Err(error) => {
                    abandon_quit();
                    crate::notices::show(
                        "Could Not Quit ROSI",
                        &format!(
                            "ROSI could not save its data, so it will remain open.\n\n{error}"
                        ),
                        crate::notices::NoticeKind::Error,
                        false,
                    );
                }
            });
        }
    }
}

/// Last resort when durable state cannot be confirmed (for example a stuck
/// renderer or an unwritable profile): the user may close anyway. Active work
/// still stops and the queue gets one best-effort write first.
fn offer_forced_close(
    app: &AppHandle,
    title: &str,
    message: &str,
    on_dismiss: impl FnOnce() + Send + 'static,
) {
    if FORCED_CLOSE_DIALOG_VISIBLE.swap(true, Ordering::SeqCst) {
        // The open prompt already offers the same two choices. This caller's
        // dialog will never show, so release its guard now.
        crate::logging::warn("A forced-close prompt is already open; not showing another.");
        on_dismiss();
        return;
    }
    let handle = app.clone();
    let mut dialog = app
        .dialog()
        .message(message)
        .title(title)
        .kind(MessageDialogKind::Warning)
        .buttons(MessageDialogButtons::OkCancelCustom(
            "Close Without Saving".to_string(),
            "Keep ROSI Open".to_string(),
        ));
    if let Some(window) = app.get_webview_window(MAIN_WINDOW) {
        dialog = dialog.parent(&window);
    }
    dialog.show(move |close| {
        FORCED_CLOSE_DIALOG_VISIBLE.store(false, Ordering::SeqCst);
        on_dismiss();
        if !close {
            abandon_quit();
            return;
        }
        std::thread::spawn(move || force_close(handle));
    });
}

fn force_close(app: AppHandle) {
    crate::logging::warn("Closing without confirmed durable state at the user's request.");
    stop_active_work();
    if let Err(error) = crate::queue::flush() {
        crate::logging::error(&format!(
            "Best-effort queue save before forced close failed: {error}"
        ));
    }
    if let Err(error) = crate::activity::flush_pending() {
        crate::logging::error(&format!(
            "Best-effort activity save before forced close failed: {error}"
        ));
    }
    {
        let _state = CLOSE_STATE_LOCK
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        CLOSE_IN_PROGRESS.store(true, Ordering::SeqCst);
        CLOSE_GENERATION.fetch_add(1, Ordering::SeqCst);
    }
    if QUIT_REQUESTED.load(Ordering::SeqCst) {
        // The window is about to be destroyed; keep the quit exit path armed
        // so the macOS close handler exits instead of leaving the app in the Dock.
        APP_QUITTING.store(true, Ordering::SeqCst);
    }
    let main_thread = app.clone();
    let _ = app.run_on_main_thread(move || {
        if let Some(window) = main_thread.get_webview_window(MAIN_WINDOW) {
            if let Err(error) = window.destroy() {
                crate::logging::error(&format!("Could not close the main window: {error}"));
                cancel_close();
            }
        }
    });
}

pub fn stop_active_work() {
    crate::submit::invalidate_window();
    crate::queue::stop();
    crate::media_info::cancel_all();
}

/// Runs `stop_active_work` on a worker thread. Only the macOS window-close
/// path calls this, so it is unused on other platforms.
#[cfg(target_os = "macos")]
fn stop_active_work_in_background() {
    struct Pending;
    impl Drop for Pending {
        fn drop(&mut self) {
            BACKGROUND_STOPS.fetch_sub(1, Ordering::SeqCst);
        }
    }
    BACKGROUND_STOPS.fetch_add(1, Ordering::SeqCst);
    let pending = Pending;
    let spawned = std::thread::Builder::new()
        .name("rosi-stop-work".into())
        .spawn(move || {
            let _pending = pending;
            stop_active_work();
        });
    if let Err(error) = spawned {
        // The closure (and its guard) was dropped with the failed spawn.
        crate::logging::warn(&format!("Could not start the stop-work thread: {error}"));
        stop_active_work();
    }
}

/// One owned claim on the latched marker. Every operation that may decide to
/// stay open takes its own claim, so releasing one claim leaves the marker set
/// while another operation still owns it. Dropping a claim keeps the marker:
/// the process is expected to leave.
#[must_use = "dropping the claim keeps the shutdown marker latched"]
pub struct ShutdownClaim {
    epoch: u64,
}

impl ShutdownClaim {
    /// Gives this operation's claim back when it does not leave the app after
    /// all (a refused restart or install, or a failed save after shutdown). The
    /// marker is cleared only when the last live claim is released; a later
    /// run has a different epoch, so a stale claim cannot clear it.
    pub fn release(self) {
        let mut state = SHUTDOWN_STATE
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let clear = match state.complete.as_mut() {
            Some(complete) if complete.epoch == self.epoch => {
                complete.claims = complete.claims.saturating_sub(1);
                complete.claims == 0
            }
            _ => false,
        };
        if clear {
            state.complete = None;
            SHUTDOWN_STARTED.store(false, Ordering::SeqCst);
        }
    }
}

struct CompletedShutdown {
    epoch: u64,
    /// How many owner claims are still live. A claim-less join (the plugin
    /// before-exit hook or the final Exit) does not add one.
    claims: usize,
}

struct ShutdownState {
    next_epoch: u64,
    /// The completed run whose marker is still latched.
    complete: Option<CompletedShutdown>,
}

static SHUTDOWN_STATE: Mutex<ShutdownState> = Mutex::new(ShutdownState {
    next_epoch: 1,
    complete: None,
});

/// Runs the steps while the state lock is held and records the completed run
/// with `claims` initial owners. A failure stays retryable and clears the
/// marker, so ROSI can install again while it stays open.
fn run_shutdown_steps(
    state: &mut ShutdownState,
    generation: Option<u64>,
    claims: usize,
) -> Result<ShutdownClaim, String> {
    let epoch = state.next_epoch;
    state.next_epoch += 1;
    SHUTDOWN_STARTED.store(true, Ordering::SeqCst);
    match shutdown_steps(generation) {
        Ok(()) => {
            state.complete = Some(CompletedShutdown { epoch, claims });
            Ok(ShutdownClaim { epoch })
        }
        Err(error) => {
            SHUTDOWN_STARTED.store(false, Ordering::SeqCst);
            Err(error)
        }
    }
}

/// Flush once before stopping work so a failed write leaves it running, then
/// flush the post-cancellation queue state before the process exits.
///
/// Runs the shutdown steps once and keeps the marker latched on success. The
/// lock is held across the steps, so a concurrent shutdown waits and then joins
/// the completed run instead of flushing twice. Each owner gets its own claim;
/// the marker clears only when every owner releases.
fn shutdown_with_close_generation(generation: Option<u64>) -> Result<ShutdownClaim, String> {
    let mut state = SHUTDOWN_STATE
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    if let Some(complete) = state.complete.as_mut() {
        complete.claims += 1;
        return Ok(ShutdownClaim {
            epoch: complete.epoch,
        });
    }
    run_shutdown_steps(&mut state, generation, 1)
}

/// Runs the shutdown if none has completed, but joins without adding a claim.
/// The plugin's before-exit hook uses this so its nested call cannot outlive
/// the install that owns the marker; the final Exit uses it because the process
/// is leaving and cannot release anything.
///
/// A completed run may be older than the work still alive: the window stays
/// usable while an install writes its bundle. The join then settles that work
/// (stop, then flush the queue and Activity) under the same lock, without
/// touching the completed run, its claims or the started flag.
pub fn join_shutdown() -> Result<(), String> {
    let mut state = SHUTDOWN_STATE
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    if state.complete.is_some() {
        return settle_after_shutdown();
    }
    run_shutdown_steps(&mut state, None, 0).map(|_| ())
}

/// Clears a completed shutdown before a window that follows it is built. Only a
/// reopen without a quit calls this; a quit keeps its marker.
fn reset_shutdown_marker() {
    let mut state = SHUTDOWN_STATE
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    state.complete = None;
    SHUTDOWN_STARTED.store(false, Ordering::SeqCst);
}

/// Set while shutdown runs or after it completed. A Deno install confirmed
/// after this point does not start its package manager.
static SHUTDOWN_STARTED: AtomicBool = AtomicBool::new(false);

pub fn shutdown_started() -> bool {
    SHUTDOWN_STARTED.load(Ordering::SeqCst)
}

fn shutdown_steps(generation: Option<u64>) -> Result<(), String> {
    // A running Deno package manager is waited for, not killed. The install
    // has its own timeout, so this wait is bounded. An unanswered confirm
    // dialog is not waited for: it has no timeout, and an install confirmed
    // after SHUTDOWN_STARTED is set does not start.
    while crate::deno::installer_process_running() {
        std::thread::sleep(std::time::Duration::from_millis(250));
    }
    crate::queue::flush().map_err(|error| {
        crate::logging::error(&format!(
            "Could not confirm the queue before shutdown: {error}"
        ));
        error
    })?;
    if let Some(generation) = generation {
        if !close_generation_is_current(generation) {
            return Err("The close request expired before shutdown completed.".into());
        }
    }
    stop_active_work();
    crate::queue::flush().map_err(|error| {
        crate::logging::error(&format!("Could not confirm the final queue state: {error}"));
        error
    })?;
    // Activity is saved last: completions from the stop above are recorded
    // as they arrive, and a failed earlier save is retried here.
    flush_records()
}

/// Stops work started after a completed shutdown and saves what it changed.
/// The caller holds the state lock, so a real shutdown cannot interleave.
fn settle_after_shutdown() -> Result<(), String> {
    stop_active_work();
    crate::queue::flush().map_err(|error| {
        crate::logging::error(&format!("Could not confirm the final queue state: {error}"));
        error
    })?;
    flush_records()
}

fn flush_records() -> Result<(), String> {
    let activity = crate::activity::flush_pending().inspect_err(|error| {
        crate::logging::error(&format!("Could not save download activity: {error}"));
    });
    crate::stats::flush_pending();
    activity
}

fn shutdown_for_close(generation: u64) -> Result<ShutdownClaim, String> {
    shutdown_with_close_generation(Some(generation))
}

pub fn shutdown() -> Result<ShutdownClaim, String> {
    shutdown_with_close_generation(None)
}

pub fn restart_with(
    app: &AppHandle,
    before_restart: impl FnOnce() -> Result<(), String>,
) -> Result<(), String> {
    // Only the first restart or quit request proceeds. A concurrent one is
    // refused and must not reset the flag that the first one still needs.
    if APP_QUITTING.swap(true, Ordering::SeqCst) {
        return Err("ROSI is already restarting or quitting.".into());
    }
    let claim = match shutdown() {
        Ok(claim) => claim,
        Err(error) => {
            APP_QUITTING.store(false, Ordering::SeqCst);
            return Err(error);
        }
    };
    if let Err(error) = before_restart() {
        // The app stays open, so this operation's claim must not keep blocking
        // installs; another live claim still keeps its marker.
        APP_QUITTING.store(false, Ordering::SeqCst);
        claim.release();
        return Err(error);
    }
    app.restart()
}

pub fn restart(app: &AppHandle) -> Result<(), String> {
    restart_with(app, || Ok(()))
}

/// Packaged macOS in-app update restart: wait for this process to exit before
/// reopening the existing bundle through LaunchServices, without `-n`.
#[cfg(target_os = "macos")]
pub fn restart_after_update(app: &AppHandle) -> Result<(), String> {
    restart_with(app, || {
        use std::os::unix::process::CommandExt;
        use std::process::{Command, Stdio};
        let env = app.env();
        let binary = tauri::process::current_binary(&env).map_err(|error| {
            format!("Could not resolve the running application binary for restart: {error}")
        })?;
        let Some(bundle) = macos_bundle_root(&binary) else {
            // Unpackaged runs keep Tauri's normal restart path.
            return Ok(());
        };
        let spawned = Command::new("/bin/sh")
            .arg("-c")
            .arg(include_str!("macos-update-relaunch.sh"))
            .arg("rosi-update-relaunch")
            .arg(std::process::id().to_string())
            .arg(bundle)
            .args(env.args_os.iter().skip(1))
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .process_group(0)
            .spawn();
        if let Err(error) = spawned {
            return Err(format!(
                "Could not start the macOS update relaunch helper for {}: {error}",
                bundle.display()
            ));
        }
        // Request a graceful exit so RunEvent::Exit still runs the watchdog and
        // final shutdown, then wait off the main thread as AppHandle::restart does.
        app.exit(0);
        loop {
            std::thread::sleep(std::time::Duration::MAX);
        }
    })
}

/// Returns the bundle root for an absolute `*.app/Contents/MacOS/<executable>`
/// binary path. Any other shape is treated as an unpackaged run.
#[cfg(target_os = "macos")]
fn macos_bundle_root(binary: &std::path::Path) -> Option<&std::path::Path> {
    if !binary.is_absolute() {
        return None;
    }
    let macos = binary.parent()?;
    let bundle = macos.parent()?.parent()?;
    if !macos.ends_with("Contents/MacOS") {
        return None;
    }
    bundle
        .extension()?
        .eq_ignore_ascii_case(std::ffi::OsStr::new("app"))
        .then_some(bundle)
}

/// Waits for the edits a lifecycle command's ticket names. Blocking pool only.
fn settings_on_disk(ticket: Option<SettingsTicket>) -> Result<(), String> {
    ticket.map_or(Ok(()), |ticket| {
        crate::settings::barrier_for_lifecycle(&ticket).map_err(|error| error.message)
    })
}

#[tauri::command]
pub async fn restart_app(app: AppHandle, ticket: Option<SettingsTicket>) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        settings_on_disk(ticket)?;
        restart(&app)
    })
    .await
    .map_err(|error| error.to_string())?
}
