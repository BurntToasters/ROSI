#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod activity;
mod app_menu;
mod app_state;
mod command_builders;
mod constants;
mod coordinator;
mod deno;
mod download_options;
mod downloader;
#[cfg(feature = "e2e")]
mod e2e_adapters;
mod ffmpeg_guard;
mod fs_util;
mod gpu;
mod ip_policy;
mod ipc;
mod legacy;
mod logging;
mod media_info;
mod network_security;
mod notices;
mod notifications;
mod platform;
mod preview_cache;
mod process_util;
#[cfg(unix)]
mod process_watchdog;
mod progress;
mod queue;
mod settings;
mod sidecars;
mod staging;
mod stats;
mod submit;
mod types;
mod updater;
mod validation;
mod window;

#[cfg(target_os = "macos")]
use tauri::Manager;

fn production_integrations_enabled() -> bool {
    !cfg!(feature = "e2e")
}

fn report_missing_ytdlp(app: &tauri::AppHandle) -> bool {
    let Some(path) = sidecars::bundled_path(sidecars::YTDLP_SIDECAR) else {
        return false;
    };
    if path.is_file() {
        return false;
    }
    use tauri_plugin_dialog::{DialogExt, MessageDialogKind};
    logging::error(&format!("yt-dlp binary not found at {}", path.display()));
    let handle = app.clone();
    app.dialog()
        .message(format!(
            "yt-dlp binary not found at {}.\nPlease reinstall ROSI.",
            path.display()
        ))
        .title("Missing Dependency")
        .kind(MessageDialogKind::Error)
        .show(move |_| handle.exit(1));
    true
}

#[cfg(target_os = "windows")]
fn webview2_runtime_present() -> bool {
    // wry asks the WebView2 loader directly, so this honors Fixed Version
    // runtimes selected through WEBVIEW2_BROWSER_EXECUTABLE_FOLDER and needs
    // neither registry access nor a child process.
    match tauri::webview_version() {
        Ok(version) if !version.trim().is_empty() => true,
        Ok(_) => false,
        Err(error) => {
            let message = error.to_string();
            if webview2_missing_runtime_error(&message) {
                return false;
            }
            // Unknown failures must not block startup; window creation reports
            // any real problem.
            logging::warn(&format!(
                "Could not query the WebView2 runtime version; assuming it is available: {message}"
            ));
            true
        }
    }
}

#[cfg(target_os = "windows")]
fn webview2_missing_runtime_error(message: &str) -> bool {
    // GetAvailableCoreWebView2BrowserVersionString reports a missing runtime as
    // HRESULT_FROM_WIN32(ERROR_FILE_NOT_FOUND); some loader versions report
    // ERROR_NOT_FOUND. wry's error type is opaque, so match the HRESULT printed
    // in its message instead of the localized message text.
    const MISSING_RUNTIME_HRESULTS: [&str; 2] = ["0x80070002", "0x80070490"];
    let message = message.to_ascii_lowercase();
    MISSING_RUNTIME_HRESULTS
        .iter()
        .any(|hresult| message.contains(hresult))
}

#[cfg(not(target_os = "windows"))]
fn webview2_runtime_present() -> bool {
    true
}

fn report_missing_webview2(app: &tauri::AppHandle) -> bool {
    if webview2_runtime_present() {
        return false;
    }
    use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
    use tauri_plugin_opener::OpenerExt;

    const RUNTIME_URL: &str = "https://developer.microsoft.com/microsoft-edge/webview2/";
    logging::error("Microsoft Edge WebView2 Evergreen Runtime is not installed.");
    let handle = app.clone();
    app.dialog()
        .message(
            "ROSI needs the Microsoft Edge WebView2 Runtime to open its window. Install the Evergreen Runtime, then start ROSI again.",
        )
        .title("WebView2 Runtime Required")
        .kind(MessageDialogKind::Error)
        .buttons(MessageDialogButtons::OkCancelCustom(
            "Open download page".to_string(),
            "Exit".to_string(),
        ))
        .show(move |open_download| {
            if open_download {
                if let Err(error) = handle.opener().open_url(RUNTIME_URL, None::<&str>) {
                    logging::error(&format!(
                        "Could not open the Microsoft WebView2 Runtime download page: {error}"
                    ));
                }
            }
            handle.exit(1);
        });
    true
}

#[cfg(feature = "e2e")]
#[tauri::command]
fn e2e_emit_stale_download_events(
    window: tauri::WebviewWindow,
    current_session_id: u64,
    stale_queue_snapshot: Option<bool>,
) -> Result<(), String> {
    if window.label() != app_state::MAIN_WINDOW {
        return Err("Only the main window may emit E2E download events.".into());
    }
    if !(2..=1_000_000_000).contains(&current_session_id) {
        return Err("The E2E session ID is outside the permitted range.".into());
    }
    if stale_queue_snapshot.unwrap_or(false) {
        // The coordinator starts revisions at 1, so revision 0 is older than
        // any snapshot the renderer has seen. Applying it would drop every row.
        app_state::emit(
            "queue-update",
            serde_json::json!({ "revision": 0, "items": [] }),
        );
        return Ok(());
    }
    let stale_session_id = current_session_id - 1;
    app_state::emit(
        "complete",
        "✅ Download complete (stale E2E event).".to_string(),
    );
    app_state::emit(
        "download-complete",
        serde_json::json!({
            "id": format!("e2e-stale-{stale_session_id}"),
            "sessionId": stale_session_id,
            "owner": "manual",
            "outcome": "success",
            "statusMessage": "✅ Download complete (stale E2E event).",
            "url": "https://video.invalid/stale-event",
            "request": {},
            "startedAt": 0,
            "completedAt": 1
        }),
    );
    app_state::emit(
        "job-progress",
        serde_json::json!({
            "sessionId": stale_session_id,
            "phase": "idle",
            "phasePercent": null,
            "itemOverallPercent": 0.0,
            "overallPercent": 0.0,
            "status": "Idle",
            "indeterminate": false
        }),
    );
    Ok(())
}

#[cfg(feature = "e2e")]
#[tauri::command]
fn e2e_updater_install_probe(window: tauri::WebviewWindow) -> Result<(), String> {
    if window.label() != app_state::MAIN_WINDOW {
        return Err("Only the main window may run the E2E updater install probe.".into());
    }
    let claim = window::shutdown()?;
    // The probe keeps the process alive, so give the marker back for the rest
    // of the suite instead of leaving a completed shutdown latched.
    claim.release();
    Ok(())
}

#[cfg(feature = "e2e")]
#[tauri::command]
fn e2e_network_pipelining_probe(window: tauri::WebviewWindow) -> Result<serde_json::Value, String> {
    if window.label() != app_state::MAIN_WINDOW {
        return Err("Only the main window may run the E2E network probe.".into());
    }
    network_security::e2e_pipelining_probe()
}

macro_rules! generate_app_handler {
    ($($extra:path),* $(,)?) => {
        tauri::generate_handler![
            settings::open_settings,
            settings::update_settings,
            settings::get_default_settings,
            settings::reset_settings,
            settings::transfer::export_settings,
            settings::transfer::import_settings,
            stats::get_stats,
            stats::reset_stats,
            activity::get_download_activity,
            activity::clear_download_activity,
            media_info::cancel_formats,
            media_info::cancel_video_info,
            media_info::look_up_formats,
            media_info::look_up_video,
            downloader::cancel_download,
            submit::submit_download,
            submit::describe_submission,
            download_options::resolve_preset_options,
            queue::extract_queue_urls,
            queue::remove_from_queue,
            queue::retry_queue_item,
            queue::reorder_queue_item,
            queue::clear_queue,
            queue::clear_finished_queue,
            queue::get_queue,
            queue::get_queue_snapshot,
            downloader::get_manual_download,
            queue::queue_item_report,
            queue::start_queue,
            queue::cancel_queue,
            platform::select_download_location,
            platform::open_external,
            platform::open_file_location,
            deno::check_deno_installed,
            deno::install_deno,
            platform::get_app_info,
            updater::check_for_updates,
            updater::download_update,
            updater::install_update,
            updater::cancel_update_download,
            updater::get_update_transfer,
            updater::set_update_channel,
            window::restart_app,
            logging::log_error,
            window::notify_settings_flushed,
            window::mark_main_window_ready,
            $($extra),*
        ]
    };
}

/// Work is stopped; the watchdog still stops any helper group it tracks.
#[cfg(unix)]
fn notify_watchdog_clean_exit() {
    if let Err(error) = process_watchdog::clean_exit() {
        logging::warn(&format!("Could not notify the process watchdog: {error}"));
    }
}

#[cfg(not(unix))]
fn notify_watchdog_clean_exit() {}

fn main() {
    logging::install_panic_hook();
    if let Some(exit_code) = ffmpeg_guard::dispatch_from_argv() {
        std::process::exit(exit_code);
    }
    // The crash watchdog is a private mode of this binary. Like the media-tool
    // launcher, it must run before any Tauri setup.
    #[cfg(unix)]
    if let Some(exit_code) = process_watchdog::dispatch_from_argv() {
        std::process::exit(exit_code);
    }

    #[cfg(feature = "e2e")]
    if app_state::test_data_dir().is_none() {
        eprintln!("ROSI E2E needs an isolated absolute ROSI_E2E_DATA_DIR.");
        std::process::exit(2);
    }

    #[cfg(target_os = "linux")]
    let repaired_gdk_backend = platform::repair_appimage_gdk_backend();
    let mut builder = tauri::Builder::default()
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_opener::init());

    #[cfg(feature = "e2e")]
    {
        #[cfg(target_os = "macos")]
        if window::e2e_background() {
            builder = builder.activate_ignoring_other_apps(false);
        }
        builder = builder
            .plugin(tauri_plugin_wdio::init())
            .plugin(tauri_plugin_wdio_webdriver::init());
    }

    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        if production_integrations_enabled() {
            builder = builder.plugin(tauri_plugin_single_instance::init(|app, _argv, _cwd| {
                if app_state::app().is_none() {
                    return;
                }
                // Window work from the single-instance callback can deadlock
                // WebView2 on Windows; dispatch after the callback returns.
                let handle = app.clone();
                std::thread::spawn(move || {
                    let main_thread = handle.clone();
                    let _ = handle.run_on_main_thread(move || {
                        if let Err(error) = window::show_main_window(&main_thread) {
                            logging::warn(&format!("Failed to focus main window: {error}"));
                        }
                    });
                });
            }));
        }
        // Microsoft Store builds update through the Store, never in-app.
        if platform::distribution_channel() != "msstore" {
            // Windows installs exit via process::exit, skipping RunEvent::Exit.
            builder = builder.plugin(
                tauri_plugin_updater::Builder::new()
                    .on_before_exit(|| {
                        logging::info("Flushing application state before installing the update.");
                        // Join, never add a claim: the install flow owns the
                        // marker and releases it if the install stays open.
                        window::join_shutdown()
                    })
                    .build(),
            );
        }
    }

    #[cfg(feature = "e2e")]
    let invoke_handler: Box<tauri::ipc::InvokeHandler<tauri::Wry>> =
        Box::new(generate_app_handler![
            e2e_emit_stale_download_events,
            e2e_network_pipelining_probe,
            e2e_updater_install_probe,
            updater::e2e_configure_updater,
            updater::e2e_updater_probe,
            window::e2e_cancel_close_request,
            app_menu::e2e_macos_lifecycle,
            notices::e2e_native_notices,
            notifications::e2e_notifications,
            activity::e2e_record_activity,
            updater::e2e_startup_check,
            e2e_adapters::e2e_get_settings,
            e2e_adapters::e2e_save_settings,
            e2e_adapters::e2e_download_video,
            e2e_adapters::e2e_add_to_queue,
            e2e_adapters::e2e_resolve_download_options,
            e2e_adapters::e2e_detect_gpu,
        ]);
    #[cfg(not(feature = "e2e"))]
    let invoke_handler: Box<tauri::ipc::InvokeHandler<tauri::Wry>> =
        Box::new(generate_app_handler![]);

    let app = builder
        .setup(move |app| {
            #[cfg(all(feature = "e2e", target_os = "macos"))]
            if window::e2e_background() {
                // No Dock icon and no activation, so E2E launches never steal focus.
                app.set_activation_policy(tauri::ActivationPolicy::Accessory);
            }
            if let Err(error) = app_state::init(app.handle()) {
                // No state has been opened. Never run recovery, logging, or a
                // shutdown flush from the instance that failed to acquire it.
                eprintln!("{error}");
                #[cfg(feature = "e2e")]
                std::process::exit(1);
                #[cfg(not(feature = "e2e"))]
                {
                    use tauri_plugin_dialog::{DialogExt, MessageDialogKind};
                    app.dialog().message(error).title("Could Not Open ROSI")
                        .kind(MessageDialogKind::Error)
                        .show(|_| std::process::exit(1));
                    return Ok(());
                }
            }
            logging::info(&format!(
                "ROSI {} starting ({} {})",
                env!("CARGO_PKG_VERSION"),
                std::env::consts::OS,
                std::env::consts::ARCH
            ));
            // The main window is configured with create=false, so this native
            // recovery dialog runs before WebView2 can be initialized.
            if report_missing_webview2(app.handle()) {
                return Ok(());
            }
            #[cfg(target_os = "linux")]
            if repaired_gdk_backend {
                logging::info("No X display for the AppImage's forced X11 backend; using Wayland.");
            }
            // Stops helper processes if ROSI dies without cleanup. Failure
            // only loses that crash protection.
            #[cfg(unix)]
            if let Err(error) = process_watchdog::start() {
                logging::warn(&format!(
                    "Could not start the process watchdog; helpers may outlive a ROSI crash: {error}"
                ));
            }
            // Before anything reads settings, the queue, or stats.
            legacy::import_on_first_launch(app.handle());
            if report_missing_ytdlp(app.handle()) {
                return Ok(());
            }
            // Queue commands wait on coordinator construction. Never make the
            // UI thread or the reveal timer wait for restored destinations.
            std::thread::spawn(queue::init);
            std::thread::spawn(staging::sweep_orphans_on_startup);
            std::thread::spawn(ffmpeg_guard::sweep_stale_launchers);
            #[cfg(target_os = "linux")]
            if std::env::var_os("APPIMAGE").is_some() {
                std::thread::spawn(staging::sweep_appimage_update_backups);
            }
            std::thread::spawn(|| {
                let _ = sidecars::ytdlp_path();
                sidecars::verify_bundled();
            });
            if let Err(error) = app_menu::install(app.handle()) {
                logging::warn(&format!("Failed to install macOS app menu: {error}"));
            }
            if platform::is_packaged() && production_integrations_enabled() {
                window::create_splash(app.handle());
            }
            window::show_main_window(app.handle())
                .map_err(|error| -> Box<dyn std::error::Error> { error.into() })?;
            Ok(())
        })
        .invoke_handler(invoke_handler)
        .build(tauri::generate_context!())
        .expect("failed to initialize Tauri application");

    app.run(|app_handle, event| match event {
        tauri::RunEvent::WindowEvent {
            label,
            event: tauri::WindowEvent::CloseRequested { api, .. },
            ..
        } if label == app_state::MAIN_WINDOW => window::on_main_close_requested(app_handle, &api),
        tauri::RunEvent::WindowEvent {
            label,
            event: tauri::WindowEvent::Destroyed,
            ..
        } if label == app_state::MAIN_WINDOW => window::on_main_destroyed(app_handle),
        tauri::RunEvent::ExitRequested { code, api, .. } => {
            // macOS keeps running in the Dock after its last window closes.
            if cfg!(target_os = "macos")
                && code.is_none()
                && !window::APP_QUITTING.load(std::sync::atomic::Ordering::SeqCst)
            {
                api.prevent_exit();
            }
        }
        tauri::RunEvent::Exit if app_state::app().is_some() => match window::join_shutdown() {
            // After a failed shutdown no marker is sent, so the watchdog stops
            // anything still running. A completed shutdown (for example the
            // close flow) is joined here instead of being flushed twice.
            Ok(()) => notify_watchdog_clean_exit(),
            Err(error) => logging::error(&format!(
                "Could not confirm durable state during final shutdown: {error}"
            )),
        },
        #[cfg(target_os = "macos")]
        tauri::RunEvent::Reopen {
            has_visible_windows: false,
            ..
        } if app_handle
            .get_webview_window(app_state::MAIN_WINDOW)
            .is_none()
            && !window::APP_QUITTING.load(std::sync::atomic::Ordering::SeqCst) =>
        {
            if let Err(error) = window::show_main_window(app_handle) {
                logging::warn(&format!("Failed to reopen main window: {error}"));
            }
        }
        _ => {}
    });
}
