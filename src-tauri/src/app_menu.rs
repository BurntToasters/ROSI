//! Native macOS application menu. Custom items are delivered to the renderer
//! as `menu-action` events (queued until the main window reports ready).

use tauri::AppHandle;

// Some while waiting for the page's listeners, None after the handshake.
// Visibility alone never authorizes delivery.
static PENDING_MENU_ACTIONS: std::sync::Mutex<Option<Vec<String>>> =
    std::sync::Mutex::new(Some(Vec::new()));

pub fn begin_page() {
    PENDING_MENU_ACTIONS
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .get_or_insert_with(Vec::new);
}

pub fn discard_menu_actions() {
    *PENDING_MENU_ACTIONS
        .lock()
        .unwrap_or_else(|p| p.into_inner()) = Some(Vec::new());
}

pub fn flush_pending_menu_actions() {
    let pending = PENDING_MENU_ACTIONS
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .take()
        .unwrap_or_default();
    for action in pending {
        crate::app_state::emit("menu-action", action);
    }
}

#[cfg(target_os = "macos")]
fn deliver(app: &AppHandle, action: &str) {
    if let Err(error) = crate::window::show_main_window(app) {
        crate::logging::warn(&format!(
            "Failed to show main window for menu action: {error}"
        ));
    }
    let mut pending = PENDING_MENU_ACTIONS
        .lock()
        .unwrap_or_else(|p| p.into_inner());
    if let Some(actions) = pending.as_mut() {
        actions.push(action.to_string());
        return;
    }
    drop(pending);
    crate::app_state::emit("menu-action", action.to_string());
}

#[cfg(target_os = "macos")]
pub fn install(app: &AppHandle) -> Result<(), String> {
    use tauri::menu::{AboutMetadata, MenuBuilder, MenuItem, SubmenuBuilder};
    use tauri_plugin_opener::OpenerExt;

    termination::install()?;
    const SETTINGS: &str = "open-settings";
    const CHECK_UPDATES: &str = "check-for-updates";
    const TOGGLE_SIDEBAR: &str = "toggle-sidebar";
    const LICENSES: &str = "show-licenses";
    const DOCS: &str = "menu-docs";
    const ISSUES: &str = "menu-issues";
    const QUIT: &str = "menu-quit";
    const DOCS_URL: &str = "https://github.com/BurntToasters/ROSI#readme";
    const ISSUES_URL: &str = "https://github.com/BurntToasters/ROSI/issues";

    let item = |id: &str, label: &str, accelerator: Option<&str>| {
        MenuItem::with_id(app, id, label, true, accelerator).map_err(|error| error.to_string())
    };
    let settings = item(SETTINGS, "Settings…", Some("CmdOrCtrl+,"))?;
    let check_updates = item(CHECK_UPDATES, "Check for Updates…", None)?;
    let toggle_sidebar = item(TOGGLE_SIDEBAR, "Toggle Sidebar", None)?;
    let licenses = item(LICENSES, "View Licenses", None)?;
    let docs = item(DOCS, "Documentation", None)?;
    let issues = item(ISSUES, "Report an Issue", None)?;
    let quit = item(QUIT, "Quit ROSI", Some("CmdOrCtrl+Q"))?;

    let about = AboutMetadata {
        name: Some("ROSI".into()),
        version: Some(env!("CARGO_PKG_VERSION").into()),
        copyright: Some("Copyright © BurntToasters".into()),
        ..Default::default()
    };
    let mut app_menu = SubmenuBuilder::new(app, "ROSI")
        .about(Some(about))
        .separator()
        .item(&settings);
    if crate::platform::distribution_channel() != "msstore" {
        app_menu = app_menu.item(&check_updates);
    }
    let app_menu = app_menu
        .separator()
        .services()
        .separator()
        .hide()
        .hide_others()
        .show_all()
        .separator()
        .item(&quit)
        .build()
        .map_err(|error| error.to_string())?;
    let edit = SubmenuBuilder::new(app, "Edit")
        .undo()
        .redo()
        .separator()
        .cut()
        .copy()
        .paste()
        .select_all()
        .build()
        .map_err(|error| error.to_string())?;
    let view = SubmenuBuilder::new(app, "View")
        .item(&toggle_sidebar)
        .separator()
        .fullscreen()
        .build()
        .map_err(|error| error.to_string())?;
    let window = SubmenuBuilder::new(app, "Window")
        .close_window()
        .minimize()
        .maximize()
        .separator()
        .bring_all_to_front()
        .build()
        .map_err(|error| error.to_string())?;
    let help = SubmenuBuilder::new(app, "Help")
        .item(&docs)
        .item(&issues)
        .separator()
        .item(&licenses)
        .build()
        .map_err(|error| error.to_string())?;
    let _ = help.set_as_help_menu_for_nsapp();
    let _ = window.set_as_windows_menu_for_nsapp();
    let menu = MenuBuilder::new(app)
        .item(&app_menu)
        .item(&edit)
        .item(&view)
        .item(&window)
        .item(&help)
        .build()
        .map_err(|error| error.to_string())?;
    app.set_menu(menu).map_err(|error| error.to_string())?;

    app.on_menu_event(|app, event| match event.id().as_ref() {
        id @ (SETTINGS | CHECK_UPDATES | TOGGLE_SIDEBAR | LICENSES) => deliver(app, id),
        DOCS => {
            let _ = app.opener().open_url(DOCS_URL, None::<&str>);
        }
        ISSUES => {
            let _ = app.opener().open_url(ISSUES_URL, None::<&str>);
        }
        QUIT => crate::window::request_quit(app),
        _ => {}
    });
    Ok(())
}

#[cfg(not(target_os = "macos"))]
pub fn install(_app: &AppHandle) -> Result<(), String> {
    Ok(())
}

/// Tao exposes applicationWillTerminate: after the decision has already been
/// made. Add just the missing decision method to its live delegate. Never
/// replace a delegate or an existing implementation.
#[cfg(target_os = "macos")]
mod termination {
    use std::ffi::{c_char, c_void};

    type Id = *mut c_void;
    type Sel = *mut c_void;

    #[link(name = "objc", kind = "dylib")]
    extern "C" {
        fn objc_getClass(name: *const c_char) -> Id;
        fn object_getClass(object: Id) -> Id;
        fn class_getInstanceMethod(class: Id, name: Sel) -> Id;
        fn class_addMethod(class: Id, name: Sel, imp: *const c_void, types: *const c_char) -> i8;
        fn sel_registerName(name: *const c_char) -> Sel;
        fn objc_msgSend();
    }

    // AppKit receives exactly one immediate NSTerminateCancel. ROSI takes
    // over the asynchronous quit on the ordinary event loop, so the renderer
    // can still answer and show dialogs. Its eventual app.exit uses Tao's
    // stop path and cannot reenter applicationShouldTerminate:.
    extern "C" fn should_terminate(_: Id, _: Sel, _: Id) -> usize {
        if let Some(app) = crate::app_state::app() {
            crate::window::request_quit(app);
        }
        0
    }

    // SAFETY: only called on the main thread. NSApplication's singleton
    // lives for the entire process. All calls use their exact ABI.
    unsafe fn application() -> Id {
        let get: unsafe extern "C" fn(Id, Sel) -> Id =
            std::mem::transmute(objc_msgSend as *const c_void);
        get(
            objc_getClass(c"NSApplication".as_ptr()),
            sel_registerName(c"sharedApplication".as_ptr()),
        )
    }

    pub fn install() -> Result<(), String> {
        // SAFETY: setup runs on the main thread. Tao owns its delegate, and
        // class_addMethod keeps the static callback for the process lifetime.
        // NSUInteger is unsigned long on both supported Mac architectures.
        unsafe {
            let app = application();
            let get: unsafe extern "C" fn(Id, Sel) -> Id =
                std::mem::transmute(objc_msgSend as *const c_void);
            let delegate = get(app, sel_registerName(c"delegate".as_ptr()));
            let class = object_getClass(delegate);
            let selector = sel_registerName(c"applicationShouldTerminate:".as_ptr());
            if class.is_null()
                || !class_getInstanceMethod(class, selector).is_null()
                || class_addMethod(
                    class,
                    selector,
                    should_terminate as *const c_void,
                    c"Q@:@".as_ptr(),
                ) == 0
            {
                return Err("Could not install the native quit confirmation handler.".into());
            }
            // Refresh AppKit's optional delegate method cache.
            let set: unsafe extern "C" fn(Id, Sel, Id) =
                std::mem::transmute(objc_msgSend as *const c_void);
            set(app, sel_registerName(c"setDelegate:".as_ptr()), delegate);
        }
        Ok(())
    }

    #[cfg(feature = "e2e")]
    pub fn terminate() {
        // SAFETY: synchronous command on the main thread of the isolated
        // E2E application. Only its own NSApplication receives terminate:.
        unsafe {
            let send: unsafe extern "C" fn(Id, Sel, Id) =
                std::mem::transmute(objc_msgSend as *const c_void);
            send(
                application(),
                sel_registerName(c"terminate:".as_ptr()),
                std::ptr::null_mut(),
            );
        }
    }
}

#[cfg(feature = "e2e")]
#[tauri::command]
pub fn e2e_macos_lifecycle(window: tauri::WebviewWindow, action: String) -> Result<(), String> {
    if window.label() != crate::app_state::MAIN_WINDOW {
        return Err("Only the main window may exercise the application menu.".into());
    }
    #[cfg(target_os = "macos")]
    {
        use tauri::Manager;
        match action.as_str() {
            "terminate" => {
                termination::terminate();
                return Ok(());
            }
            "menu" => {
                begin_page();
                deliver(window.app_handle(), "open-settings");
                deliver(window.app_handle(), "show-licenses");
                return Ok(());
            }
            _ => {}
        }
    }
    Err(format!("Unsupported native lifecycle action: {action}"))
}
