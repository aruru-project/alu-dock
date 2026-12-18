//! Main owns the room and its public record. A seat's activity is a separate,
//! read-only preview for the owner; it is never part of a meeting request.
use serde::{Deserialize, Serialize};

use crate::{
    AttachmentDto, ContentBlock, DockClient, HistoryRecord, Result, capabilities::MEETING,
};

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum MeetingMode {
    Auto,
    Manual,
    #[serde(other)]
    Unrecognized,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MeetingSummary {
    pub id: String,
    pub title: String,
    pub mode: MeetingMode,
    pub state: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub phase: Option<String>,
    pub round: u64,
    pub revision: u64,
    pub latest_sequence: u64,
    pub member_count: u64,
    pub plan_version: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub confirmed_version: Option<u64>,
    pub updated_at: String,
}

#[derive(Debug, Deserialize, Serialize)]
pub struct MeetingList {
    pub meetings: Vec<MeetingSummary>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub next: Option<String>,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MeetingSeat {
    pub instance_id: String,
    pub session_id: String,
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub role: Option<String>,
    pub automatic: bool,
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub verdict: Option<String>,
}

#[derive(Debug, Deserialize, Serialize)]
pub struct MeetingRoom {
    #[serde(flatten)]
    pub summary: MeetingSummary,
    pub seats: Vec<MeetingSeat>,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MeetingAuthor {
    pub instance_id: String,
    pub name: String,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MeetingEntry {
    pub sequence: u64,
    pub round: u64,
    pub at: String,
    pub kind: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub author: Option<MeetingAuthor>,
    pub text: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub target_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub target_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reply_to: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub version: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub verdict: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub attachments: Vec<AttachmentDto>,
}

#[derive(Debug, Deserialize, Serialize)]
pub struct MeetingPage {
    pub room: MeetingRoom,
    pub entries: Vec<MeetingEntry>,
    pub more: bool,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(
    tag = "kind",
    rename_all = "lowercase",
    rename_all_fields = "camelCase"
)]
pub enum MeetingAction {
    Create {
        title: String,
        mode: MeetingMode,
    },
    Invite {
        meeting_id: String,
        instance_id: String,
        session_id: String,
        name: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        role: Option<String>,
        automatic: bool,
    },
    Automatic {
        meeting_id: String,
        instance_id: String,
        automatic: bool,
    },
    Mode {
        meeting_id: String,
        mode: MeetingMode,
    },
    Post {
        meeting_id: String,
        text: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        target_id: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        reply_to: Option<u64>,
        #[serde(skip_serializing_if = "Option::is_none")]
        attachments: Option<Vec<String>>,
    },
    Call {
        meeting_id: String,
        instance_id: String,
    },
    Draft {
        meeting_id: String,
        instance_id: String,
    },
    Remove {
        meeting_id: String,
        instance_id: String,
    },
    Interrupt {
        meeting_id: String,
        instance_id: String,
    },
    Next {
        meeting_id: String,
    },
    Pause {
        meeting_id: String,
    },
    Resume {
        meeting_id: String,
    },
    End {
        meeting_id: String,
    },
    Propose {
        meeting_id: String,
        text: String,
        base_version: u64,
    },
    Review {
        meeting_id: String,
        version: u64,
    },
    Confirm {
        meeting_id: String,
        version: u64,
    },
}

impl DockClient {
    pub async fn meeting_list(&self, before: Option<&str>) -> Result<MeetingList> {
        #[derive(Serialize)]
        struct Params<'a> {
            #[serde(skip_serializing_if = "Option::is_none")]
            before: Option<&'a str>,
        }
        self.request("meeting.list", &Params { before }, MEETING, None)
            .await
    }

    pub async fn meeting_read(&self, meeting_id: &str, after: Option<u64>) -> Result<MeetingPage> {
        #[derive(Serialize)]
        #[serde(rename_all = "camelCase")]
        struct Params<'a> {
            meeting_id: &'a str,
            #[serde(skip_serializing_if = "Option::is_none")]
            after: Option<u64>,
        }
        self.request("meeting.read", &Params { meeting_id, after }, MEETING, None)
            .await
    }

    pub async fn meeting_act(
        &self,
        action: &MeetingAction,
        operation_id: &str,
    ) -> Result<MeetingRoom> {
        #[derive(Serialize)]
        #[serde(rename_all = "camelCase")]
        struct Params<'a> {
            operation_id: &'a str,
            action: &'a MeetingAction,
        }
        self.request(
            "meeting.act",
            &Params {
                operation_id,
                action,
            },
            MEETING,
            Some(operation_id),
        )
        .await
    }

    pub async fn meeting_activity(
        &self,
        instance_id: &str,
        session_id: &str,
    ) -> Result<MeetingActivity> {
        // Only a small window of the Host's existing checkpoint, not a new
        // observation, a subscription, or a request for full text or images.
        let (page, _) = self.session_history(instance_id, None, 10).await?;
        // Check the identity returned with the records, not a possibly stale
        // Work list. The owner's other client might have changed sessions.
        let session_changed = page.instance.executor.pi_session_id != session_id;
        Ok(MeetingActivity {
            session_changed,
            items: if session_changed {
                Vec::new()
            } else {
                page.entries.iter().filter_map(activity_item).collect()
            },
        })
    }
}

#[derive(Debug, Serialize)]
pub struct MeetingActivity {
    #[serde(rename = "sessionChanged", skip_serializing_if = "std::ops::Not::not")]
    pub session_changed: bool,
    pub items: Vec<MeetingActivityItem>,
}

#[derive(Debug, Serialize)]
#[serde(tag = "kind", content = "text", rename_all = "lowercase")]
pub enum MeetingActivityItem {
    User(String),
    Assistant(String),
    Agent(String),
    Tool(String),
}

fn activity_item(record: &HistoryRecord) -> Option<MeetingActivityItem> {
    if record.visibility != "conversation" || record.display == Some(false) {
        return None;
    }
    let kind = match (record.kind.as_str(), record.source.as_str()) {
        ("message", "user") => MeetingActivityItem::User,
        ("message", "assistant") => MeetingActivityItem::Assistant,
        ("message", "tool") => return record.tool_name.clone().map(MeetingActivityItem::Tool),
        ("custom_message", "extension")
            if record.custom_type.as_deref() == Some("dock-work-message") =>
        {
            let sender = record.work_message.as_ref()?["from"]["name"].as_str()?;
            return Some(MeetingActivityItem::Agent(sender.to_owned()));
        }
        _ => return None,
    };
    let text = record.content.iter().find_map(|block| match block {
        ContentBlock::Text { text } if !text.trim().is_empty() => Some(text.trim()),
        _ => None,
    })?;
    // A short excerpt for the side view only. Public posts and plans above are verbatim.
    let mut chars = text.chars();
    let mut excerpt: String = chars.by_ref().take(160).collect();
    if chars.next().is_some() {
        excerpt.push('…');
    }
    Some(kind(excerpt))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn the_owner_sees_speakers_and_tool_names_while_private_blocks_stay_in_the_work() {
        let records: Vec<HistoryRecord> = serde_json::from_value(json!([
            {"recordId":"1","entryId":"1","kind":"message","source":"user","visibility":"conversation",
             "content":[{"type":"text","text":"方案？"}]},
            {"recordId":"2","entryId":"2","kind":"message","source":"assistant","visibility":"conversation",
             "content":[{"type":"thinking","text":"private"},{"type":"text","text":"我先看看"},
                        {"type":"tool_call","toolName":"read","toolCallId":"t","args":{"path":"private"}}]},
            {"recordId":"3","entryId":"3","kind":"message","source":"tool","visibility":"conversation","toolName":"read",
             "content":[{"type":"tool_result","toolName":"read","toolCallId":"t","text":"private","isError":false}]},
            {"recordId":"4","entryId":"4","kind":"custom_message","source":"extension","visibility":"conversation",
             "customType":"dock-work-message","workMessage":{"kind":"message","from":{"name":"设计","id":"w","relation":"peer"}},
             "content":[{"type":"text","text":"private"}]},
            {"recordId":"5","entryId":"5","kind":"message","source":"user","visibility":"hidden",
             "content":[{"type":"text","text":"private"}]}
        ])).unwrap();
        let preview = MeetingActivity {
            session_changed: false,
            items: records.iter().filter_map(activity_item).collect(),
        };
        assert_eq!(
            serde_json::to_value(preview).unwrap(),
            json!({"items":[
                {"kind":"user","text":"方案？"},
                {"kind":"assistant","text":"我先看看"},
                {"kind":"tool","text":"read"},
                {"kind":"agent","text":"设计"}
            ]})
        );
    }
}
