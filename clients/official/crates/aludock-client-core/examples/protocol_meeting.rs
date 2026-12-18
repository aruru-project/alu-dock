//! Real Main gate. Exercise the owner's public transcript without starting a model turn.
use aludock_client_core::{
    AttachmentUploadCancellation, ConnectionRouter, DockClient, IdentityStore, LocalDockEndpoint,
    MeetingAction, MeetingMode,
};
use std::{env, path::PathBuf};
use uuid::Uuid;

#[tokio::main(flavor = "current_thread")]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let args: Vec<String> = env::args().collect();
    let client = DockClient::new(ConnectionRouter::local(
        &IdentityStore::new(PathBuf::from(&args[2])),
        LocalDockEndpoint::configured(&args[1])?,
        "meeting-client-gate".into(),
    )?);
    let room = client
        .meeting_act(
            &MeetingAction::Create {
                title: "设计讨论".into(),
                mode: MeetingMode::Manual,
            },
            &Uuid::new_v4().to_string(),
        )
        .await?;
    let id = room.summary.id;
    let list = client.meeting_list(None).await?;
    assert!(
        list.meetings
            .iter()
            .any(|item| item.id == id && item.title == "设计讨论")
    );
    let initial = client.meeting_read(&id, None).await?;
    let file = client
        .upload_attachment_file(
            &args[3],
            &Uuid::new_v4().to_string(),
            None,
            "说明.txt",
            Some("text/plain"),
            &AttachmentUploadCancellation::default(),
            |_| {},
        )
        .await?
        .attachment;
    let post: MeetingAction = serde_json::from_value(serde_json::json!({
        "kind":"post", "meetingId":id, "text":"  看附件。\n\n请给两个方案。\n", "attachments":[file.file_id]
    }))?;
    let room = client
        .meeting_act(&post, &Uuid::new_v4().to_string())
        .await?;
    let page = client
        .meeting_read(&id, Some(initial.room.summary.latest_sequence))
        .await?;
    let ipc = serde_json::to_value(page)?;
    assert_eq!(ipc["room"]["id"], id);
    assert_eq!(ipc["room"]["latestSequence"], room.summary.latest_sequence);
    assert_eq!(ipc["entries"][0]["text"], "  看附件。\n\n请给两个方案。\n");
    assert_eq!(ipc["entries"][0]["attachments"][0]["fileId"], file.file_id);
    Ok(())
}
