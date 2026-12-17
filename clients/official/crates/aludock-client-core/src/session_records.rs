//! Immutable in-memory record versions. Membership and publication remain
//! under SessionContent's lock; checkpoints and actual readers share the body.
use crate::{HistoryRecord, Result};
use std::sync::Arc;

#[derive(Clone, Debug)]
pub(crate) struct RecordVersion {
    pub entry_id: String,
    pub complete: bool,
    pub body: Arc<str>,
    /// Read once when the version is made, so a display window can keep tool
    /// groups whole without decoding bodies.
    pub tools: Arc<RecordTools>,
}
/// The tool calls a record makes and the results it carries, as the page groups them.
#[derive(Debug, Default)]
pub(crate) struct RecordTools {
    pub calls: Vec<String>,
    pub results: Vec<String>,
}
impl RecordTools {
    fn of<'a>(
        source: Option<&str>,
        tool_call_id: Option<&'a str>,
        blocks: impl Iterator<Item = (&'a str, &'a str)>,
    ) -> Arc<Self> {
        let mut tools = Self::default();
        if let Some(id) = tool_call_id {
            if source == Some("tool") {
                tools.results.push(id.into());
            } else {
                tools.calls.push(id.into());
            }
        }
        for (kind, id) in blocks {
            match kind {
                "tool_call" => tools.calls.push(id.into()),
                "tool_result" => tools.results.push(id.into()),
                _ => {}
            }
        }
        Arc::new(tools)
    }
}
impl RecordVersion {
    pub fn new(record: &HistoryRecord, complete: bool) -> Result<Self> {
        use crate::ContentBlock::{ToolCall, ToolResult};
        let blocks = record.content.iter().filter_map(|block| match block {
            ToolCall { tool_call_id, .. } => Some(("tool_call", tool_call_id.as_str())),
            ToolResult { tool_call_id, .. } => Some(("tool_result", tool_call_id.as_str())),
            _ => None,
        });
        Ok(Self {
            entry_id: record.entry_id.clone(),
            complete,
            body: serde_json::to_string(record)?.into(),
            tools: RecordTools::of(
                Some(record.source.as_str()),
                record.tool_call_id.as_deref(),
                blocks,
            ),
        })
    }
    pub fn from_value(entry_id: &str, record: &serde_json::Value, complete: bool) -> Result<Self> {
        let blocks = record["content"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|block| Some((block["type"].as_str()?, block["toolCallId"].as_str()?)));
        Ok(Self {
            entry_id: entry_id.into(),
            complete,
            body: serde_json::to_string(record)?.into(),
            tools: RecordTools::of(
                record["source"].as_str(),
                record["toolCallId"].as_str(),
                blocks,
            ),
        })
    }
    pub fn read(&self) -> Result<HistoryRecord> {
        Ok(serde_json::from_str(&self.body)?)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{ContentUpdate, SessionCommit, SessionUpdate, session_journal::Segment};

    #[test]
    fn superseded_body_remains_shared_until_its_actual_replay_releases_it() {
        let version =
            RecordVersion::from_value("entry", &serde_json::json!({"text":"accepted"}), true)
                .unwrap();
        let body = Arc::downgrade(&version.body);
        let segment = Segment::new();
        segment
            .append(&SessionCommit {
                revision: 1,
                update: SessionUpdate::Content {
                    token: "scope".into(),
                    update: ContentUpdate::MemoryRecord {
                        body: version.body.clone(),
                        entry_id: version.entry_id.clone(),
                        content_complete: version.complete,
                        before_entry_id: None,
                    },
                },
            })
            .unwrap();
        let mut reader = segment.reader(0);
        drop(version);
        let replay = reader.try_batch();
        drop(segment);
        drop(reader);
        assert_eq!(body.upgrade().as_deref(), Some("{\"text\":\"accepted\"}"));
        drop(replay);
        assert!(
            body.upgrade().is_none(),
            "no App-lifetime side map retains an obsolete body"
        );
    }
}
