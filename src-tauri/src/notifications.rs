//! OS notifications for a finished manual download and a drained queue run. The
//! saved `notifications` setting is read when each one is sent. E2E builds
//! record them instead of showing them (failure modes in
//! e2e/v5-fixes/submit/failure-modes.md).

use crate::types::{DownloadCompletion, Outcome};

const FAILURE_BODY_MAX: usize = 160;

/// Sends on the calling thread. The OS call can be slow and the settings read
/// takes a lock, so never call this on the session owner or coordinator thread.
fn send(title: &str, body: &str) {
    let Some(app) = crate::app_state::app() else {
        return;
    };
    if !crate::settings::notifications_enabled() {
        return;
    }
    #[cfg(feature = "e2e")]
    {
        let _ = app;
        e2e::record(title, body);
    }
    #[cfg(not(feature = "e2e"))]
    {
        use tauri_plugin_notification::NotificationExt;
        if let Err(error) = app.notification().builder().title(title).body(body).show() {
            crate::logging::error(&format!("Error showing notification: {error}"));
        }
    }
}

/// The notification for a finished manual download. A cancel is silent.
pub fn download_finished(completion: &DownloadCompletion) {
    match completion.outcome {
        Outcome::Success => {
            let path = completion.output_path.as_deref().or_else(|| {
                completion
                    .output_paths
                    .as_ref()
                    .and_then(|paths| paths.last())
                    .map(String::as_str)
            });
            let body = match path.and_then(|path| path.rsplit(['/', '\\']).next()) {
                Some(name) => format!("Saved: {name}"),
                None => "Your download has finished.".to_string(),
            };
            send("Download Complete!", &body);
        }
        Outcome::Failed => send(
            "Download Failed",
            &failure_body(completion.error.as_deref(), &completion.status_message),
        ),
        Outcome::Cancelled => {}
    }
}

/// One line of the reason, short enough for the OS notification to stay readable.
fn failure_body(error: Option<&str>, status_message: &str) -> String {
    let first_line = |text: &str| {
        text.lines()
            .map(str::trim)
            .find(|line| !line.is_empty())
            .map(str::to_string)
    };
    let Some(line) = error
        .and_then(first_line)
        .or_else(|| first_line(status_message))
    else {
        return "The download could not be completed.".to_string();
    };
    let line = crate::validation::redact_urls_in_text(&line);
    if line.chars().count() <= FAILURE_BODY_MAX {
        return line;
    }
    let cut: String = line.chars().take(FAILURE_BODY_MAX - 1).collect();
    format!("{}…", cut.trim_end())
}

/// The notification for a queue run that drained by itself. Returns at once, so
/// the coordinator can call it.
pub fn queue_complete(completed: usize, failed: usize) {
    std::thread::spawn(move || {
        send(
            "Queue Complete",
            &format!("{completed} completed, {failed} failed."),
        );
    });
}

#[cfg(feature = "e2e")]
mod e2e {
    use std::collections::VecDeque;
    use std::sync::Mutex;

    const KEPT: usize = 64;

    #[derive(Clone, serde::Serialize)]
    pub struct Recorded {
        pub title: String,
        pub body: String,
        /// Rises by one for every notification of this process.
        pub order: u64,
    }

    static RECORD: Mutex<(u64, VecDeque<Recorded>)> = Mutex::new((0, VecDeque::new()));

    pub fn record(title: &str, body: &str) {
        let mut record = RECORD.lock().unwrap_or_else(|p| p.into_inner());
        record.0 += 1;
        let order = record.0;
        if record.1.len() == KEPT {
            record.1.pop_front();
        }
        record.1.push_back(Recorded {
            title: title.to_string(),
            body: body.to_string(),
            order,
        });
    }

    pub fn snapshot() -> Vec<Recorded> {
        RECORD
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .1
            .iter()
            .cloned()
            .collect()
    }
}

/// A finished session as the E2E text checks describe it.
#[cfg(feature = "e2e")]
#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct E2eFinished {
    outcome: Outcome,
    #[serde(default)]
    status_message: String,
    error: Option<String>,
    output_path: Option<String>,
}

/// The notifications this E2E process recorded, oldest first. With `finished`,
/// first runs the manual download text rules on it, for reasons yt-dlp cannot
/// be made to produce on demand.
#[cfg(feature = "e2e")]
#[tauri::command]
pub async fn e2e_notifications(
    window: tauri::WebviewWindow,
    finished: Option<E2eFinished>,
) -> Result<Vec<e2e::Recorded>, String> {
    if window.label() != crate::app_state::MAIN_WINDOW {
        return Err("Only the main window may read the E2E notifications.".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        if let Some(finished) = finished {
            download_finished(&DownloadCompletion {
                id: String::new(),
                session_id: None,
                owner: crate::types::Owner::Manual,
                queue_item_id: None,
                outcome: finished.outcome,
                status_message: finished.status_message,
                url: String::new(),
                profile: None,
                preset_id: None,
                preset_name: None,
                request: Default::default(),
                filename: None,
                output_path: finished.output_path,
                output_paths: None,
                failed_paths: None,
                saved_count: None,
                failed_count: None,
                partial_playlist: None,
                size_bytes: None,
                format: None,
                error: finished.error,
                started_at: 0,
                completed_at: 0,
                request_id: None,
                playlist_refused: None,
            });
        }
        e2e::snapshot()
    })
    .await
    .map_err(|error| error.to_string())
}
