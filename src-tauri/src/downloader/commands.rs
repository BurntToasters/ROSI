//! Manual downloads: the shared start, and the cancel command.

use super::{
    can_start, cancel_owned_session, cancel_owned_session_by_id, cancel_request, start_download,
    OwnerConflict,
};
use crate::download_options::ResolvedDownloadOptions;
use crate::progress;
use crate::types::{DownloadCompletion, Owner};

/// The runner briefly holds no session between items, so the session slot
/// alone cannot tell that a queue run owns the downloader.
pub(crate) fn queue_owns_downloader() -> bool {
    crate::queue::is_running() || !can_start(Owner::Manual)
}

/// Installs a manual session. Returns its id and the phases it plans.
pub(crate) fn start_manual(
    resolved: ResolvedDownloadOptions,
    request_id: Option<String>,
) -> Result<(u64, progress::Plan), OwnerConflict> {
    // Manual completions are recorded by `complete_session` on the caller that
    // finishes the session, so no detached writer can outlive shutdown. The
    // coordinator's sink for this session is therefore unused: its receiver is
    // dropped here and the coordinator ignores the failed send.
    let (completion, _unused_sink) = std::sync::mpsc::channel::<DownloadCompletion>();
    // The plan comes from the same effective settings `start_download` uses,
    // so the renderer does not read global settings to plan phases.
    let plan = progress::resolve_plan(&resolved.effective_settings);
    start_download(
        resolved,
        Owner::Manual,
        request_id,
        None,
        completion,
        |_| None,
    )
    .map(|session_id| (session_id, plan))
}

#[tauri::command]
pub async fn get_manual_download() -> Result<crate::types::ManualDownloadSnapshot, String> {
    tauri::async_runtime::spawn_blocking(super::session_owner::manual_snapshot)
        .await
        .map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn cancel_download(session_id: Option<u64>, request_id: Option<String>) {
    // Cancellation waits for helper exit and file publication; keep that off
    // the async runtime's worker threads. Only a manual session is cancelled:
    // a queue item keeps running under the queue's own cancel. With an id, only
    // that session is cancelled, and only while it is still the manual session;
    // a stale id (finished, or replaced by a newer download) is a no-op. With a
    // request ID, only that submission is cancelled, whether or not it has
    // installed its session yet. An ID no submission can carry matches nothing.
    let _ = tauri::async_runtime::spawn_blocking(move || match (request_id, session_id) {
        (Some(request_id), _) => {
            if crate::submit::is_request_id(&request_id) {
                cancel_request(request_id);
            }
        }
        (None, Some(id)) => cancel_owned_session_by_id(id, Owner::Manual, true),
        (None, None) => cancel_owned_session(Owner::Manual, true),
    })
    .await;
}
