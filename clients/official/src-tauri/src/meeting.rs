use crate::attachment_import::{attachment_upload_error, pick_attachment_sources};
use crate::connection_state::{ConnectionRuntimeState, dock_client, resolve_connection_store};
use crate::errors::{CommandError, lifecycle_error};
use crate::file_delivery::{
    DELIVERABLE_SAVE_FAILED_MESSAGE, deliverable_command_error, save_to_picked_file,
};
use aludock_client_core::{
    AttachmentDto, AttachmentState, AttachmentUploadCancellation, DockClient, MeetingAction,
    MeetingActivity, MeetingList, MeetingPage, MeetingRoom,
};
use std::io::Write;
use tauri::State;

fn selected_client(
    runtime: &ConnectionRuntimeState,
    connection_id: &str,
    selection_generation: u64,
) -> Result<DockClient, CommandError> {
    let store = resolve_connection_store(runtime, connection_id, selection_generation)?;
    dock_client(runtime, connection_id, selection_generation, &store)
}

#[tauri::command]
pub(crate) async fn meeting_list(
    runtime: State<'_, ConnectionRuntimeState>,
    connection_id: String,
    selection_generation: u64,
    before: Option<String>,
) -> Result<MeetingList, CommandError> {
    selected_client(&runtime, &connection_id, selection_generation)?
        .meeting_list(before.as_deref())
        .await
        .map_err(CommandError::from)
}

#[tauri::command]
pub(crate) async fn meeting_read(
    runtime: State<'_, ConnectionRuntimeState>,
    connection_id: String,
    selection_generation: u64,
    meeting_id: String,
    after: Option<u64>,
) -> Result<MeetingPage, CommandError> {
    selected_client(&runtime, &connection_id, selection_generation)?
        .meeting_read(&meeting_id, after)
        .await
        .map_err(CommandError::from)
}

#[tauri::command]
pub(crate) async fn meeting_act(
    runtime: State<'_, ConnectionRuntimeState>,
    connection_id: String,
    selection_generation: u64,
    operation_id: String,
    action: MeetingAction,
) -> Result<MeetingRoom, CommandError> {
    selected_client(&runtime, &connection_id, selection_generation)?
        .meeting_act(&action, &operation_id)
        .await
        .map_err(CommandError::from)
}

#[tauri::command]
pub(crate) async fn meeting_activity(
    runtime: State<'_, ConnectionRuntimeState>,
    connection_id: String,
    selection_generation: u64,
    instance_id: String,
    session_id: String,
) -> Result<MeetingActivity, CommandError> {
    selected_client(&runtime, &connection_id, selection_generation)?
        .meeting_activity(&instance_id, &session_id)
        .await
        .map_err(CommandError::from)
}

#[tauri::command]
pub(crate) async fn meeting_pick_attachments(
    app: tauri::AppHandle,
    runtime: State<'_, ConnectionRuntimeState>,
    state: State<'_, AttachmentState>,
    connection_id: String,
    selection_generation: u64,
) -> Result<Vec<AttachmentDto>, CommandError> {
    let store = resolve_connection_store(&runtime, &connection_id, selection_generation)?;
    let sources = pick_attachment_sources(&app, &state).await?;
    let mut files = Vec::with_capacity(sources.len());
    for (source, name, media_type) in sources {
        // Recheck selection after the picker and between files. Do not redirect
        // a pending upload to another Main if the user switched hosts.
        let client = dock_client(&runtime, &connection_id, selection_generation, &store)?;
        let receipt = client
            .upload_attachment_file(
                source.path(),
                &uuid::Uuid::new_v4().to_string(),
                None,
                &name,
                media_type.as_deref(),
                &AttachmentUploadCancellation::default(),
                |_| {},
            )
            .await
            .map_err(attachment_upload_error)?;
        files.push(receipt.attachment);
    }
    Ok(files)
}

fn markdown_name(requested: &str) -> String {
    let cleaned = requested.replace(|c: char| c.is_control() || r#"/\:*?"<>|"#.contains(c), "_");
    let name = cleaned.trim_matches(|c: char| c.is_whitespace() || c == '.');
    if name.is_empty() {
        "内阁方案.md".to_owned()
    } else if name.to_ascii_lowercase().ends_with(".md") {
        name.to_owned()
    } else {
        format!("{name}.md")
    }
}

#[tauri::command]
pub(crate) async fn meeting_export(
    app: tauri::AppHandle,
    runtime: State<'_, ConnectionRuntimeState>,
    connection_id: String,
    selection_generation: u64,
    name: String,
    text: String,
) -> Result<bool, CommandError> {
    resolve_connection_store(&runtime, &connection_id, selection_generation)?;
    // Keep the commit alive even if the WebView goes away during the copy.
    tauri::async_runtime::spawn(async move {
        save_to_picked_file(&app, &markdown_name(&name), move |target| {
            target.write_all(text.as_bytes()).map_err(|_| {
                deliverable_command_error("meeting_export_failed", DELIVERABLE_SAVE_FAILED_MESSAGE)
            })
        })
        .await
        .map(|saved| saved.is_some())
        .map_err(|mut error| {
            error.details = None;
            error
        })
    })
    .await
    .map_err(|_| lifecycle_error())?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_meeting_title_can_only_suggest_a_markdown_filename_to_the_picker() {
        // A remote title must never specify a directory or a different file type.
        assert_eq!(markdown_name(r"../会议\方案.exe"), "_会议_方案.exe.md");
        assert_eq!(markdown_name("会议方案.md"), "会议方案.md");
    }
}
