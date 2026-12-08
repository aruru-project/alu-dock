//! Local content reads. No display state and no second record collection: only
//! temporary request results and shared versions awaiting SessionContent admission.
use crate::{
    ClientError, ConversationReadContext, DockClient, InstanceSnapshot, Result, SessionContent,
    session_records::RecordVersion,
};

use crate::session_content::{ReadArea, ReadFailure};
use std::collections::{HashMap, HashSet};
// Request target, not a limit on a returned complete tool group.
const HISTORY_PAGE_TARGET: u16 = 50;
#[derive(Clone)]
struct Descriptor {
    context: ConversationReadContext,
    reference: String,
    revision: String,
    blocks: usize,
    needs_body: bool,
    metadata: RecordVersion,
}
#[derive(Default)]
pub(crate) struct BodyReads {
    running: bool,
    pub(crate) paused: bool,
    scanning: bool,
    cursor: Option<String>,
    context: ConversationReadContext,
    scan_done: bool,
    locator_generation: u64,
    seen_cursors: HashSet<String>,
    descriptors: HashMap<String, Descriptor>,
    active: HashSet<String>,
    errors: HashSet<String>,
    retried: HashSet<String>,
    interest: Vec<String>,
    full_requests: HashSet<String>,
}
impl BodyReads {
    fn wants_body(&self, record: &RecordVersion) -> bool {
        (self.interest.contains(&record.entry_id) || self.full_requests.contains(&record.entry_id))
            && !record.complete
            && (self.full_requests.contains(&record.entry_id)
                || self
                    .descriptors
                    .get(&record.entry_id)
                    .is_none_or(|descriptor| descriptor.needs_body))
    }

    pub(crate) fn errors_remove(&mut self, id: &str, complete: bool) {
        self.errors.remove(id);
        if complete {
            self.full_requests.remove(id);
        }
    }
    pub(crate) fn locator_matches(&self, generation: u64) -> bool {
        self.locator_generation == generation
    }
    fn reset_locator(&mut self) {
        self.cursor = None;
        self.context = ConversationReadContext::default();
        self.scan_done = false;
        self.locator_generation += 1;
        self.seen_cursors.clear();
    }
    pub fn states(&self) -> Vec<crate::ContentUpdate> {
        self.active
            .iter()
            .map(|id| crate::ContentUpdate::EntryState {
                entry_id: id.clone(),
                loading: true,
                error: None,
            })
            .chain(
                self.errors
                    .iter()
                    .map(|id| crate::ContentUpdate::EntryState {
                        entry_id: id.clone(),
                        loading: false,
                        error: Some("这部分内容暂时无法读取，请重试。".into()),
                    }),
            )
            .collect()
    }
}
enum BodyWork {
    Scan(Option<String>, u64, ConversationReadContext),
    Body(RecordVersion, Descriptor),
}
enum BodyResult {
    Page(
        u64,
        ConversationReadContext,
        Result<(crate::ConversationHistoryPage, String)>,
    ),
    Body(String, Result<RecordVersion>),
}

// Reference-view completeness includes image identities, not image downloads.
// The legacy fallback still uses this image-only check to leave bytes to media.
// A tool's empty result block is identity, not a demand for image base64.
fn descriptor_needs_body(item: &crate::ConversationHistoryEntry) -> bool {
    use crate::ContentBlock;
    !item.content_complete
        && (item.total_blocks > item.entry.content.len()
            || item.entry.content.iter().any(|block| match block {
                ContentBlock::Image { .. } => false,
                ContentBlock::ToolResult {
                    text,
                    omitted_fields,
                    ..
                } => !text.is_empty() || !omitted_fields.is_empty(),
                _ => true,
            }))
}

async fn cache_records(
    records: Vec<crate::HistoryRecord>,
    complete: bool,
) -> Result<Vec<RecordVersion>> {
    tokio::task::spawn_blocking(move || {
        records
            .iter()
            .map(|record| RecordVersion::new(record, complete))
            .collect()
    })
    .await
    .map_err(|error| ClientError::Protocol(format!("local record encoder interrupted: {error}")))?
}
fn record_parent(record: &RecordVersion) -> Option<String> {
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Parent {
        parent_id: Option<String>,
    }
    serde_json::from_str::<Parent>(&record.body).ok()?.parent_id
}
fn same_target(actual: &InstanceSnapshot, expected: &InstanceSnapshot, epoch: &str) -> bool {
    actual.id == expected.id
        && actual.runtime_generation == expected.runtime_generation
        && actual.executor.pi_session_id == expected.executor.pi_session_id
        && actual.owner_host_epoch.as_deref() == Some(epoch)
        && expected.owner_host_epoch.as_deref() == Some(epoch)
}
impl SessionContent {
    /// Visibility is demand, not a new content identity. Existing complete bodies
    /// are reused, pending requests are shared, and only this native runner owns
    /// descriptor locations or chooses a recovery read.
    pub fn set_read_interest(
        &self,
        key: &str,
        token: &str,
        client: DockClient,
        entry_ids: Vec<String>,
        retry: bool,
    ) {
        let mut cleared = Vec::new();
        let start = self
            .body_access(key, token, |reads, members| {
                reads.paused = false;
                let entry_ids: Vec<_> = entry_ids
                    .into_iter()
                    .filter(|id| members.iter().any(|record| &record.entry_id == id))
                    .collect();
                if retry {
                    reads.full_requests.extend(if entry_ids.is_empty() {
                        reads.errors.iter().cloned().collect()
                    } else {
                        entry_ids.clone()
                    });
                    cleared = reads
                        .errors
                        .iter()
                        .filter(|id| entry_ids.is_empty() || entry_ids.contains(id))
                        .cloned()
                        .collect();
                    for id in &cleared {
                        reads.errors.remove(id);
                        reads.retried.remove(id);
                        reads.descriptors.remove(id);
                    }
                    reads.retried.remove("");
                    reads.reset_locator();
                } else {
                    reads.interest = entry_ids;
                }
                if reads.scan_done
                    && members.iter().any(|record| {
                        reads.wants_body(record)
                            && !reads.errors.contains(&record.entry_id)
                            && !reads.descriptors.contains_key(&record.entry_id)
                    })
                {
                    reads.reset_locator();
                }
                !std::mem::replace(&mut reads.running, true)
            })
            .unwrap_or(false);
        for id in cleared {
            let _ = self.body_status(key, token, &id, false, None);
        }
        if start {
            self.spawn_body_reader(key, token, client);
        }
    }
    pub(crate) fn wake_body_reader(&self, key: &str, token: &str, client: DockClient) {
        let start = self
            .body_access(key, token, |reads, _| {
                !reads.paused && !std::mem::replace(&mut reads.running, true)
            })
            .unwrap_or(false);
        if start {
            self.spawn_body_reader(key, token, client);
        }
    }
    fn spawn_body_reader(&self, key: &str, token: &str, client: DockClient) {
        let (service, key, token) = (self.clone(), key.to_owned(), token.to_owned());
        tokio::spawn(async move {
            service.run_bodies(key, token, client).await;
        });
    }
    async fn run_bodies(&self, key: String, token: String, client: DockClient) {
        let Some(target) = self
            .body_target(&key, &token)
            .filter(|target| target.lifecycle == crate::InstanceLifecycle::Active)
        else {
            self.body_access(&key, &token, |reads, _| reads.running = false);
            return;
        };
        let mut jobs = tokio::task::JoinSet::new();
        loop {
            while jobs.len() < 2 {
                let work = self
                    .body_access(&key, &token, |reads, members| {
                        if reads.paused {
                            return None;
                        }
                        let mut pending: Vec<_> = members
                            .iter()
                            .filter(|record| {
                                reads.wants_body(record)
                                    && !reads.active.contains(&record.entry_id)
                                    && !reads.errors.contains(&record.entry_id)
                            })
                            .collect();
                        pending.sort_by_key(|record| {
                            reads
                                .interest
                                .iter()
                                .position(|id| id == &record.entry_id)
                                .unwrap_or(usize::MAX)
                        });
                        for record in &pending {
                            if let Some(descriptor) = reads.descriptors.get(&record.entry_id) {
                                reads.active.insert(record.entry_id.clone());
                                return Some(BodyWork::Body(
                                    descriptor.metadata.clone(),
                                    descriptor.clone(),
                                ));
                            }
                        }
                        if !pending.is_empty() && !reads.scanning && !reads.scan_done {
                            reads.scanning = true;
                            return Some(BodyWork::Scan(
                                reads.cursor.clone(),
                                reads.locator_generation,
                                reads.context,
                            ));
                        }
                        None
                    })
                    .flatten();
                let Some(work) = work else { break };
                let client = client.clone();
                let target = target.clone();
                match work {
                    BodyWork::Scan(cursor, generation, mut context) => {
                        jobs.spawn(async move {
                            let result = client
                                .conversation_history(
                                    &target.id,
                                    cursor.as_deref(),
                                    HISTORY_PAGE_TARGET,
                                    &mut context,
                                )
                                .await;
                            BodyResult::Page(generation, context, result)
                        });
                    }
                    BodyWork::Body(version, descriptor) => {
                        let _ = self.body_status(&key, &token, &version.entry_id, true, None);
                        let content = self.clone();
                        let authority = key.clone();
                        jobs.spawn(async move {
                            let id = version.entry_id.clone();
                            let result = async {
                                let mut record =
                                    tokio::task::spawn_blocking(move || version.read())
                                        .await
                                        .map_err(|error| {
                                            ClientError::Protocol(format!(
                                                "local record reader interrupted: {error}"
                                            ))
                                        })??;
                                let preview = record.content.clone();
                                record.content = client
                                    .hydrate_content(
                                        &target.id,
                                        target.owner_host_epoch.as_deref().unwrap_or_default(),
                                        target.runtime_generation,
                                        &descriptor.revision,
                                        &descriptor.reference,
                                        descriptor.blocks,
                                        descriptor.context,
                                    )
                                    .await?;
                                restore_body_metadata(&preview, &mut record.content);
                                tokio::task::spawn_blocking(move || {
                                    content.prepare_complete_record(&authority, &target, record)
                                })
                                .await
                                .map_err(|error| {
                                    ClientError::Protocol(format!(
                                        "local body writer interrupted: {error}"
                                    ))
                                })?
                            }
                            .await;
                            BodyResult::Body(id, result)
                        });
                    }
                }
            }
            let Some(result) = jobs.join_next().await else {
                let more = self
                    .body_access(&key, &token, |reads, members| {
                        let pending = !reads.paused
                            && members.iter().any(|record| {
                                reads.wants_body(record)
                                    && !reads.errors.contains(&record.entry_id)
                                    && (reads.descriptors.contains_key(&record.entry_id)
                                        || !reads.scan_done)
                            });
                        if !pending {
                            reads.running = false;
                        }
                        pending
                    })
                    .unwrap_or(false);
                if more {
                    continue;
                }
                return;
            };
            let result = match result {
                Ok(result) => result,
                Err(error) => {
                    let generation = self
                        .body_access(&key, &token, |reads, members| {
                            reads.running = false;
                            reads.scanning = false;
                            reads.active.clear();
                            reads.scan_done = true;
                            for record in members.iter().filter(|record| !record.complete) {
                                reads.errors.insert(record.entry_id.clone());
                            }
                            reads.locator_generation
                        })
                        .unwrap_or_default();
                    let _ = self.content_failure(
                        &key,
                        &token,
                        ReadFailure::Descriptors(generation),
                        &ClientError::Protocol(format!("local content task interrupted: {error}")),
                    );
                    return;
                }
            };
            match result {
                BodyResult::Page(generation, context, result) => {
                    let current = self
                        .body_access(&key, &token, |reads, _| {
                            reads.scanning = false;
                            reads.locator_generation == generation
                        })
                        .unwrap_or(false);
                    if !current {
                        continue;
                    }
                    match result {
                        Ok((page, epoch)) if same_target(&page.instance, &target, &epoch) => {
                            let advances = self
                                .body_access(&key, &token, |reads, _| {
                                    reads.retried.remove("");
                                    page.next_cursor.as_ref().is_none_or(|cursor| {
                                        reads.seen_cursors.insert(cursor.clone())
                                    })
                                })
                                .unwrap_or(false);
                            if !advances {
                                self.body_access(&key, &token, |reads, _| reads.scan_done = true);
                                let _ = self.content_failure(
                                    &key,
                                    &token,
                                    ReadFailure::Descriptors(generation),
                                    &ClientError::Protocol("descriptor cursor repeated".into()),
                                );
                                continue;
                            }
                            let _ =
                                self.clear_content_error(&key, &token, Some(ReadArea::Descriptors));
                            let current = self
                                .body_access(&key, &token, |reads, _| {
                                    if reads.locator_generation != generation {
                                        return false;
                                    }
                                    reads.cursor = page.next_cursor.clone();
                                    reads.context = context;
                                    reads.scan_done = !page.has_earlier;
                                    true
                                })
                                .unwrap_or(false);
                            if !current {
                                continue;
                            }
                            for item in page.entries {
                                let wanted = self
                                    .body_access(&key, &token, |reads, members| {
                                        reads.locator_generation == generation
                                            && members.iter().any(|record| {
                                                record.entry_id == item.entry.entry_id
                                                    && !record.complete
                                            })
                                    })
                                    .unwrap_or(false);
                                if !wanted {
                                    continue;
                                }
                                let id = item.entry.entry_id.clone();
                                let needs_body = descriptor_needs_body(&item);
                                let version = if item.content_complete {
                                    let (content, authority, target) =
                                        (self.clone(), key.clone(), target.clone());
                                    tokio::task::spawn_blocking(move || {
                                        content.prepare_complete_record(
                                            &authority, &target, item.entry,
                                        )
                                    })
                                    .await
                                    .map_err(|error| {
                                        ClientError::Protocol(format!(
                                            "local body writer interrupted: {error}"
                                        ))
                                    })
                                    .and_then(|result| result)
                                } else {
                                    cache_records(vec![item.entry], false)
                                        .await
                                        .map(|mut records| records.remove(0))
                                };
                                match version {
                                    Ok(version) => {
                                        let current = self
                                            .body_access(&key, &token, |reads, _| {
                                                if reads.locator_generation != generation {
                                                    return false;
                                                }
                                                if !item.content_complete {
                                                    reads.descriptors.insert(
                                                        id.clone(),
                                                        Descriptor {
                                                            context,
                                                            reference: item.content_ref,
                                                            revision: page.revision.clone(),
                                                            blocks: item.total_blocks,
                                                            needs_body,
                                                            metadata: version.clone(),
                                                        },
                                                    );
                                                }
                                                true
                                            })
                                            .unwrap_or(false);
                                        if !current {
                                            continue;
                                        }
                                        if let Err(error) = self.publish_body(&key, &token, version)
                                        {
                                            let _ = self.content_failure(
                                                &key,
                                                &token,
                                                ReadFailure::Descriptors(generation),
                                                &error,
                                            );
                                        } else if item.content_complete {
                                            let _ =
                                                self.body_status(&key, &token, &id, false, None);
                                        }
                                    }
                                    Err(error) => {
                                        let _ = self.content_failure(
                                            &key,
                                            &token,
                                            ReadFailure::Descriptors(generation),
                                            &error,
                                        );
                                    }
                                }
                            }
                            if !page.has_earlier {
                                let missing = self
                                    .body_access(&key, &token, |reads, members| {
                                        if reads.locator_generation != generation {
                                            return Vec::new();
                                        }
                                        let ids: Vec<_> = members
                                            .iter()
                                            .filter(|record| {
                                                reads.wants_body(record)
                                                    && !reads
                                                        .descriptors
                                                        .contains_key(&record.entry_id)
                                                    && !reads.active.contains(&record.entry_id)
                                            })
                                            .map(|record| record.entry_id.clone())
                                            .collect();
                                        for id in &ids {
                                            reads.errors.insert(id.clone());
                                        }
                                        ids
                                    })
                                    .unwrap_or_default();
                                for id in missing {
                                    let _ = self.body_status(
                                        &key,
                                        &token,
                                        &id,
                                        false,
                                        Some("这部分内容暂时无法读取，请重试。".into()),
                                    );
                                }
                            }
                        }
                        result => {
                            let error = result.err().unwrap_or_else(|| {
                                ClientError::Protocol("descriptor target changed".into())
                            });
                            let retry = self
                                .body_access(&key, &token, |reads, _| {
                                    if reads.locator_generation != generation {
                                        return true;
                                    }
                                    if reads.retried.insert(String::new()) {
                                        reads.reset_locator();
                                        true
                                    } else {
                                        reads.scan_done = true;
                                        false
                                    }
                                })
                                .unwrap_or(false);
                            if !retry {
                                let _ = self.content_failure(
                                    &key,
                                    &token,
                                    ReadFailure::Descriptors(generation),
                                    &error,
                                );
                            }
                        }
                    }
                }
                BodyResult::Body(id, result) => {
                    self.body_access(&key, &token, |reads, _| {
                        reads.active.remove(&id);
                    });
                    let result = result.and_then(|record| self.publish_body(&key, &token, record));
                    match result {
                        Ok(_) => {
                            let _ = self.body_status(&key, &token, &id, false, None);
                        }
                        Err(error) => {
                            let stale = matches!(&error, ClientError::Protocol(_))
                                || matches!(&error, ClientError::Host { code, .. } if code == "invalid_cursor");
                            let retry = self
                                .body_access(&key, &token, |reads, _| {
                                    if stale && reads.retried.insert(id.clone()) {
                                        reads.descriptors.remove(&id);
                                        reads.reset_locator();
                                        true
                                    } else {
                                        reads.errors.insert(id.clone());
                                        false
                                    }
                                })
                                .unwrap_or(false);
                            let message = if matches!(error, ClientError::Storage { .. }) {
                                "本地内容暂时无法保存，请检查可用空间后重试。"
                            } else {
                                "这部分内容暂时无法读取，请重试。"
                            };
                            let _ = self.body_status(
                                &key,
                                &token,
                                &id,
                                false,
                                (!retry).then(|| message.into()),
                            );
                        }
                    }
                }
            }
        }
    }

    fn prepare_complete_record(
        &self,
        authority: &str,
        target: &InstanceSnapshot,
        record: crate::HistoryRecord,
    ) -> Result<RecordVersion> {
        let mut value = serde_json::to_value(&record)?;
        for block in value["content"].as_array_mut().expect("record content") {
            if block["type"] != "image" {
                continue;
            }
            let Some(data) = block["data"].as_str() else {
                continue;
            };
            let mime = block["mimeType"].as_str().unwrap_or_default();
            let image = self.inline_image(
                crate::MediaScope {
                    authority: authority.into(),
                    instance_id: target.id.clone(),
                    host_epoch: target.owner_host_epoch.clone().unwrap_or_default(),
                    runtime_generation: target.runtime_generation,
                },
                mime,
                data,
            )?;
            if block["fileId"].is_null() {
                let matches: Vec<_> = record
                    .attachments
                    .iter()
                    .filter(|attachment| {
                        attachment.sha256 == image.sha256
                            && attachment.size_bytes == image.size_bytes
                    })
                    .collect();
                if matches.len() == 1 {
                    block["fileId"] = matches[0].file_id.clone().into();
                }
            }
            block.as_object_mut().unwrap().remove("data");
            block["nativeMedia"] = serde_json::to_value(image)?;
        }
        RecordVersion::from_value(&record.entry_id, &value, true)
    }
    pub async fn retry_content(
        &self,
        key: &str,
        token: &str,
        client: &DockClient,
        entry_ids: Vec<String>,
    ) -> Result<()> {
        let (service, key, token, client) = (
            self.clone(),
            key.to_owned(),
            token.to_owned(),
            client.clone(),
        );
        tokio::spawn(async move {
            if service.content_token(&key).as_deref() != Some(token.as_str()) {
                return Ok(());
            }
            let retry_earlier = service.should_retry_earlier(&key, &token);
            service.clear_content_error(&key, &token, None)?;
            service.set_read_interest(&key, &token, client.clone(), entry_ids, true);
            if retry_earlier {
                service.load_earlier(&key, &token, &client).await?;
            }
            if service.content_token(&key).as_deref() != Some(token.as_str()) {
                return Ok(());
            }
            service.reconcile_checkpoint(&key, &client).await?;
            Ok(())
        })
        .await
        .map_err(|error| {
            ClientError::Protocol(format!("content retry task interrupted: {error}"))
        })?
    }
    /// Records released by the display come back from here; only older ones are
    /// read from the Host. The displayed lower boundary, not a descriptor page's
    /// cursor, chooses that request. Concurrent clicks share the native in-flight state.
    pub async fn load_earlier(&self, key: &str, token: &str, client: &DockClient) -> Result<()> {
        if self.reveal_earlier(key, token)? {
            self.wake_body_reader(key, token, client.clone());
            return Ok(());
        }
        let Some((target, anchor)) = self.earlier_request(key, token)? else {
            return Ok(());
        };
        let (service, key, token, client) = (
            self.clone(),
            key.to_owned(),
            token.to_owned(),
            client.clone(),
        );
        tokio::spawn(async move {
            service
                .read_earlier(&key, &token, &client, target, anchor)
                .await
        })
        .await
        .map_err(|error| {
            ClientError::Protocol(format!("earlier content task interrupted: {error}"))
        })?
    }
    async fn read_earlier(
        &self,
        key: &str,
        token: &str,
        client: &DockClient,
        target: InstanceSnapshot,
        anchor: String,
    ) -> Result<()> {
        let result = async {
            let (page, epoch) = client
                .session_history(&target.id, Some(&anchor), HISTORY_PAGE_TARGET)
                .await?;
            if !same_target(&page.instance, &target, &epoch) {
                return Err(ClientError::Protocol(
                    "history target changed during a local read".into(),
                ));
            }
            let records = cache_records(page.entries, false).await?;
            self.finish_earlier(key, token, &anchor, records, page.has_earlier)?;
            self.wake_body_reader(key, token, client.clone());
            Ok(())
        }
        .await;
        if let Err(error) = &result {
            if !self.content_failure(key, token, ReadFailure::Earlier, error)? {
                return Ok(());
            }
        }
        result
    }
    /// A read carrying more new records than the held ones meet is read back
    /// from the Host until it reaches the newest held record, so the reading
    /// grows with what is new, not with what is held. Until then the held
    /// records and the raw tail stay displayed.
    pub async fn reconcile_checkpoint(&self, key: &str, client: &DockClient) -> Result<()> {
        let Some(token) = self.begin_coverage(key) else {
            return Ok(());
        };
        let (service, key, client) = (self.clone(), key.to_owned(), client.clone());
        tokio::spawn(async move {
            loop {
                let result = service.reconcile_candidate(&key, &client, &token).await;
                if !service.end_coverage(&key, &token, result.is_ok()) {
                    return result;
                }
            }
        })
        .await
        .map_err(|error| {
            ClientError::Protocol(format!("content coverage task interrupted: {error}"))
        })?
    }
    async fn reconcile_candidate(
        &self,
        key: &str,
        client: &DockClient,
        expected_token: &str,
    ) -> Result<()> {
        let Some((token, pending, held)) = self.coverage_request(key) else {
            return Ok(());
        };
        if token != expected_token {
            return Ok(());
        }
        let revision = pending.cut.revision;
        let result = async {
            let target = &pending.cut.read.instance;
            let mut records = pending.records;
            let mut has_earlier = true;
            while has_earlier && !records.iter().any(|record| held.contains(&record.entry_id)) {
                let Some(first) = records.first() else {
                    return Err(ClientError::Protocol(
                        "truncated checkpoint has no history anchor".into(),
                    ));
                };
                let (page, epoch) = client
                    .session_history(&target.id, Some(&first.entry_id), HISTORY_PAGE_TARGET)
                    .await?;
                if !same_target(&page.instance, target, &epoch) {
                    return Err(ClientError::Protocol(
                        "checkpoint target changed during coverage read".into(),
                    ));
                }
                if page.entries.is_empty() && page.has_earlier {
                    return Err(ClientError::Protocol(
                        "history did not advance its anchored interval".into(),
                    ));
                }
                // A page joins the records after it when the history did not change
                // since the read, or when it ends at the parent of the record after
                // it. Records appended meanwhile can turn the anchor into a member
                // of a tool group: the Host then pages from before that group's
                // call, leaving out what lies between. A page not proven to join
                // proves nothing: the held records and raw tail stay, and
                // observation reads once more.
                let joined = page.history_revision == pending.cut.read.history_revision
                    || record_parent(first).is_some_and(|parent| {
                        page.entries
                            .last()
                            .is_some_and(|last| last.entry_id == parent)
                    });
                if !joined {
                    self.abandon_coverage(key, &token, revision)?;
                    return Ok(());
                }
                let mut prefix = cache_records(page.entries, false).await?;
                prefix.extend(records);
                records = prefix;
                has_earlier = page.has_earlier;
            }
            if let Some(accepted) =
                self.finish_coverage(key, &token, revision, records, has_earlier)?
            {
                self.wake_body_reader(key, &accepted, client.clone());
            }
            Ok(())
        }
        .await;
        if let Err(error) = &result {
            if !self.content_failure(key, &token, ReadFailure::Coverage(revision), error)? {
                return Ok(());
            }
        }
        result
    }
}

// Previews may remove text blocks. Match the ordered image subsequence only
// when it is complete; never zip preview indices against complete block indices.
fn restore_body_metadata(preview: &[crate::ContentBlock], content: &mut [crate::ContentBlock]) {
    use crate::ContentBlock::{Image, ToolResult};
    for block in content.iter_mut() {
        if let ToolResult {
            tool_call_id,
            tool_name,
            presentation,
            nested_calls,
            ..
        } = block
        {
            if let Some(ToolResult { presentation: prior, nested_calls: prior_calls, .. }) = preview.iter().find(|prior| matches!(prior, ToolResult { tool_call_id: id, tool_name: name, .. } if id == tool_call_id && name == tool_name)) {
                *presentation = prior.clone();
                // The body carries the calls itself; a body from an older Host leaves them to the preview.
                if nested_calls.is_none() {
                    *nested_calls = prior_calls.clone();
                }
            }
        }
    }
    let images: Vec<_> = preview
        .iter()
        .filter(|block| matches!(block, Image { .. }))
        .collect();
    let actual: Vec<_> = content
        .iter_mut()
        .filter(|block| matches!(block, Image { .. }))
        .collect();
    if images.len() != actual.len() {
        return;
    }
    for (preview, block) in images.into_iter().zip(actual) {
        if let (
            Image {
                mime_type: expected,
                content_ref,
                file_id,
                ..
            },
            Image {
                mime_type,
                content_ref: reference,
                file_id: file,
                ..
            },
        ) = (preview, block)
        {
            if mime_type == expected {
                *reference = content_ref.clone();
                *file = file_id.clone();
            }
        }
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use crate::tls::{read_json_line, write_json_line};
    use crate::{
        ConnectionRouter, ContentUpdate, HistoryRecord, IdentityStore, LocalDockEndpoint,
        SessionUpdate,
    };
    use serde_json::{Value, json};
    use std::time::Duration;

    fn cursor(sequence: u64) -> Value {
        json!({"hostEpoch":"epoch","instanceId":"work","runtimeGeneration":1,"sequence":sequence})
    }
    fn target(sequence: u64) -> Value {
        json!({"id":"work","creationOperationId":"create","displayName":"Work","cwd":"/isolated","lifecycle":"active","execution":"idle","compacting":false,"lastRun":"never","reopenable":false,"runtimeGeneration":1,"ownerHostEpoch":"epoch","pending":{"steering":0,"followUp":0,"total":0},"executor":{"kind":"pi","piSessionId":"session"},"toolsExpanded":false,"createdAt":"now","updatedAt":"now","executionChangedAt":"now","eventCursor":cursor(sequence)})
    }
    fn record(n: usize) -> HistoryRecord {
        serde_json::from_value(json!({"recordId":format!("r{n}"),"entryId":format!("h{n}"),"parentId":if n==0 {None} else {Some(format!("h{}",n-1))},"kind":"message","source":"user","visibility":"visible","content":[{"type":"text","text":format!("record-{n}")}]})).unwrap()
    }
    fn read(
        sequence: u64,
        first: usize,
        last: usize,
        truncated: bool,
    ) -> crate::InstanceReadResult {
        serde_json::from_value(json!({"instance":target(sequence),"page":{"events":[],"earliest":cursor(sequence),"latest":cursor(sequence),"truncated":false,"epochChanged":false,"generationChanged":false},"recentHistory":(first..=last).map(record).collect::<Vec<_>>(),"historyRevision":1,"historyTruncated":truncated,"pendingMessages":[]})).unwrap()
    }
    async fn delivered(
        binding: &mut crate::SessionBinding,
        records: usize,
        events: usize,
    ) -> (Vec<String>, usize) {
        let mut ids = Vec::new();
        let mut seen_events = 0;
        while ids.len() < records || seen_events < events {
            for commit in tokio::time::timeout(Duration::from_secs(3), binding.next_batch())
                .await
                .unwrap()
                .unwrap()
            {
                match commit.update {
                    SessionUpdate::Content {
                        update:
                            ContentUpdate::RecordChunk {
                                entry_id,
                                complete: true,
                                ..
                            },
                        ..
                    } => ids.push(entry_id),
                    SessionUpdate::Event(_) | SessionUpdate::ReplayEvent { .. } => seen_events += 1,
                    _ => {}
                }
            }
        }
        (ids, seen_events)
    }
    fn temp_content(name: &str) -> (std::path::PathBuf, SessionContent) {
        let root = std::env::temp_dir().join(format!("{name}-{}", uuid::Uuid::new_v4()));
        let content = SessionContent::in_directory(root.clone()).unwrap();
        (root, content)
    }
    fn live(sequence: u64) -> SessionUpdate {
        SessionUpdate::Event(serde_json::from_value(json!({"instanceId":"work","runtimeGeneration":1,"sequence":sequence,"scope":"instance","occurredAt":"now","type":"message.completed","data":{"messageId":format!("live-{sequence}"),"role":"assistant","content":[{"type":"text","text":"live"}]}})).unwrap())
    }
    /// The display's next checkpoint: the record it keeps through, and the records it receives.
    async fn next_checkpoint(binding: &mut crate::SessionBinding) -> (Option<String>, Vec<String>) {
        let (mut retained, mut ids, mut begun) = (None, Vec::new(), false);
        loop {
            for commit in tokio::time::timeout(Duration::from_secs(3), binding.next_batch())
                .await
                .unwrap()
                .unwrap()
            {
                let SessionUpdate::Content { update, .. } = commit.update else {
                    continue;
                };
                match update {
                    ContentUpdate::CheckpointBegin {
                        retained_through, ..
                    } => (begun, retained) = (true, retained_through),
                    ContentUpdate::RecordChunk {
                        entry_id,
                        complete: true,
                        ..
                    } if begun => ids.push(entry_id),
                    ContentUpdate::CheckpointEnd if begun => return (retained, ids),
                    _ => {}
                }
            }
        }
    }
    /// Content updates up to the next read state, which ends a reveal or a release.
    async fn until_state(binding: &mut crate::SessionBinding) -> Vec<ContentUpdate> {
        let mut updates = Vec::new();
        loop {
            for commit in tokio::time::timeout(Duration::from_secs(3), binding.next_batch())
                .await
                .unwrap()
                .unwrap()
            {
                if let SessionUpdate::Content { update, .. } = commit.update {
                    let state = matches!(update, ContentUpdate::State { .. });
                    updates.push(update);
                    if state {
                        return updates;
                    }
                }
            }
        }
    }
    async fn earlier(binding: &mut crate::SessionBinding) -> (Option<String>, Vec<String>) {
        let mut anchor = None;
        let mut ids = Vec::new();
        for update in until_state(binding).await {
            if let ContentUpdate::RecordChunk {
                entry_id,
                complete: true,
                before_entry_id,
                ..
            } = update
            {
                anchor = before_entry_id;
                ids.push(entry_id);
            }
        }
        (anchor, ids)
    }
    fn names(range: std::ops::Range<usize>) -> Vec<String> {
        range.map(|n| format!("h{n}")).collect()
    }
    // A conversation followed for days re-read and re-sent all of its held
    // history after every reply. The Host's latest page meets the held records;
    // only the records newer than them reach the display.
    #[tokio::test]
    async fn a_settled_read_sends_the_display_only_records_newer_than_it_holds() {
        let (root, content) = temp_content("content-continue");
        let owner = content.claim("work");
        content
            .commit("work", owner, SessionUpdate::Read(read(10, 0, 150, false)))
            .unwrap();
        let mut display = content.bind("work").unwrap();
        assert_eq!(delivered(&mut display, 151, 0).await.0.len(), 151);
        for sequence in 11..=20 {
            content.commit("work", owner, live(sequence)).unwrap();
        }
        content
            .commit("work", owner, SessionUpdate::Read(read(20, 100, 180, true)))
            .unwrap();
        let (retained, ids) = next_checkpoint(&mut display).await;
        assert_eq!(retained.as_deref(), Some("h150"));
        assert_eq!(ids, names(151..181));
        let mut rebound = content.bind("work").unwrap();
        assert!(!rebound.snapshot.can_load_earlier);
        let (ids, events) = delivered(&mut rebound, 181, 0).await;
        assert_eq!(ids, names(0..181));
        assert_eq!(events, 0, "the read retired the live replies it covers");
        drop((display, rebound, content));
        std::fs::remove_dir_all(root).unwrap();
    }
    /// A record that calls the tool `call`, or carries its result.
    fn tool_record(n: usize, call: &str, result: bool) -> HistoryRecord {
        let mut record = record(n);
        record.source = if result { "tool" } else { "assistant" }.into();
        record.content = vec![serde_json::from_value(if result {
            json!({"type":"tool_result","toolCallId":call,"toolName":"read","text":"","isError":false})
        } else {
            json!({"type":"tool_call","toolCallId":call,"toolName":"read","args":{}})
        })
        .unwrap()];
        record
    }
    // A run that adds more records than the Host's latest page used to replace
    // the held ones as if the Session had changed, dropping both the retained
    // history and images taken back from the Queue. It is read back only until
    // it meets the newest held record; the history stays, nothing is replaced.
    #[tokio::test]
    async fn a_read_beyond_the_held_records_reads_back_only_to_the_newest_of_them() {
        // Pages join through parents while the history grows, or through an
        // unchanged history revision, which needs no parent IDs (optional in V2).
        read_back_to_held(true, 2).await;
        read_back_to_held(false, 1).await;
    }
    async fn read_back_to_held(parents: bool, page_revision: u64) {
        let record = move |n| {
            let mut record = record(n);
            if !parents {
                record.parent_id = None;
            }
            record
        };
        // Keep the Unix socket below SUN_LEN with an isolated, longer TMPDIR.
        let root = std::env::temp_dir().join(format!(
            "gap-{}",
            &uuid::Uuid::new_v4().simple().to_string()[..12]
        ));
        std::fs::create_dir(&root).unwrap();
        let socket = root.join("s");
        let listener = tokio::net::UnixListener::bind(&socket).unwrap();
        let peer = tokio::spawn(async move {
            for (anchor, first, last) in
                [("h300", 250, 299), ("h250", 200, 249), ("h200", 150, 199)]
            {
                let (stream, _) = listener.accept().await.unwrap();
                let mut stream = tokio::io::BufReader::new(stream);
                let hello: Value = read_json_line(&mut stream, 1_048_576).await.unwrap();
                write_json_line(&mut stream, &json!({"kind":"hello_ack","catalogSchemaVersion":1,"version":2,"requestId":hello["requestId"],"host":{"hostId":"host","hostEpoch":"epoch","name":"Test","protocolVersion":2},"capabilities":hello["requiredCapabilities"],"limits":{"maxLineBytes":16777216}})).await.unwrap();
                let request: Value = read_json_line(&mut stream, 1_048_576).await.unwrap();
                assert_eq!(request["params"]["beforeEntryId"], anchor);
                write_json_line(&mut stream, &json!({"kind":"response","hostEpoch":"epoch","version":2,"requestId":request["requestId"],"ok":true,"result":{"instance":target(30),"historyRevision":page_revision,"entries":(first..=last).map(record).collect::<Vec<_>>(),"hasEarlier":true,"nextBeforeEntryId":format!("h{first}")}})).await.unwrap();
            }
        });
        let store = IdentityStore::new(root.join("identity"));
        let client = DockClient::new(
            ConnectionRouter::local(
                &store,
                LocalDockEndpoint::configured(socket.to_str().unwrap()).unwrap(),
                "gap-test".into(),
            )
            .unwrap(),
        );
        let content = SessionContent::in_directory(root.join("cache")).unwrap();
        let owner = content.claim("work");
        content
            .commit("work", owner, SessionUpdate::Read(read(10, 0, 150, false)))
            .unwrap();
        let token = content.content_token("work").unwrap();
        let mut display = content.bind("work").unwrap();
        delivered(&mut display, 151, 0).await;
        let mut latest = read(30, 300, 499, true);
        for entry in &mut latest.recent_history {
            *entry = record(entry.entry_id[1..].parse().unwrap());
        }
        content
            .commit("work", owner, SessionUpdate::Read(latest))
            .unwrap();
        content.reconcile_checkpoint("work", &client).await.unwrap();
        peer.await.unwrap();
        assert!(
            display.take_replacement().is_none(),
            "the Session did not change"
        );
        assert_eq!(content.content_token("work").unwrap(), token);
        // 349 new records: the display moves to the latest window, handed whole.
        assert_eq!(next_checkpoint(&mut display).await, (None, names(300..500)));
        assert!(content.reveal_earlier("work", &token).unwrap());
        assert_eq!(
            earlier(&mut display).await,
            (Some("h300".into()), names(100..300)),
            "both the read-back records and the earlier held ones stay here"
        );
        drop((display, content));
        std::fs::remove_dir_all(root).unwrap();
    }
    // A tool result appended while reading back can make the Host page from
    // before that tool's call, leaving a gap. Joining across it would look like
    // a changed Session and drop Queue images taken back into the editor.
    #[tokio::test]
    async fn a_page_that_does_not_reach_the_records_after_it_changes_nothing() {
        // The call sits mid-history (a page before it remains), or opens the
        // history (the Host answers with an empty last page).
        page_skipping_a_grown_group(100, Some((50, 99))).await;
        page_skipping_a_grown_group(0, None).await;
    }
    async fn page_skipping_a_grown_group(call_at: usize, page: Option<(usize, usize)>) {
        let root = std::env::temp_dir().join(format!(
            "skip-{}",
            &uuid::Uuid::new_v4().simple().to_string()[..12]
        ));
        std::fs::create_dir(&root).unwrap();
        let socket = root.join("s");
        let listener = tokio::net::UnixListener::bind(&socket).unwrap();
        let peer = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let mut stream = tokio::io::BufReader::new(stream);
            let hello: Value = read_json_line(&mut stream, 1_048_576).await.unwrap();
            write_json_line(&mut stream, &json!({"kind":"hello_ack","catalogSchemaVersion":1,"version":2,"requestId":hello["requestId"],"host":{"hostId":"host","hostEpoch":"epoch","name":"Test","protocolVersion":2},"capabilities":hello["requiredCapabilities"],"limits":{"maxLineBytes":16777216}})).await.unwrap();
            let request: Value = read_json_line(&mut stream, 1_048_576).await.unwrap();
            assert_eq!(request["params"]["beforeEntryId"], "h300");
            // h500 answered the call: the group from the call to h500 now holds h300.
            let entries: Vec<_> = page.map_or(Vec::new(), |(first, last)| {
                (first..=last).map(record).collect()
            });
            write_json_line(&mut stream, &json!({"kind":"response","hostEpoch":"epoch","version":2,"requestId":request["requestId"],"ok":true,"result":{"instance":target(30),"historyRevision":3,"entries":entries,"hasEarlier":page.is_some(),"nextBeforeEntryId":page.map(|(first, _)| format!("h{first}"))}})).await.unwrap();
        });
        let store = IdentityStore::new(root.join("identity"));
        let client = DockClient::new(
            ConnectionRouter::local(
                &store,
                LocalDockEndpoint::configured(socket.to_str().unwrap()).unwrap(),
                "skip-test".into(),
            )
            .unwrap(),
        );
        let content = SessionContent::in_directory(root.join("cache")).unwrap();
        let owner = content.claim("work");
        let mut held = read(10, 0, 150, false);
        held.recent_history[call_at] = tool_record(call_at, "call-slow", false);
        content
            .commit("work", owner, SessionUpdate::Read(held))
            .unwrap();
        let token = content.content_token("work").unwrap();
        let mut display = content.bind("work").unwrap();
        delivered(&mut display, 151, 0).await;
        content
            .commit("work", owner, SessionUpdate::Read(read(30, 300, 499, true)))
            .unwrap();
        let rereads = content.reread_requests("work").unwrap();
        content.reconcile_checkpoint("work", &client).await.unwrap();
        peer.await.unwrap();
        assert!(
            display.take_replacement().is_none(),
            "the Session did not change"
        );
        assert_eq!(content.content_token("work").unwrap(), token);
        assert!(content.coverage_request("work").is_none());
        assert!(rereads.has_changed().unwrap(), "the observer is woken");
        assert!(
            content.claim_reread("work", owner),
            "the current observer reads once more, even if it subscribes later"
        );
        assert!(!content.claim_reread("work", owner), "once");
        let mut rebound = content.bind("work").unwrap();
        assert_eq!(delivered(&mut rebound, 151, 0).await.0, names(0..151));
        drop((display, rebound, content));
        std::fs::remove_dir_all(root).unwrap();
    }
    // Starting exactly at the oldest held record, a read adds nothing older: the
    // known beginning stays known, and no empty "earlier" offer appears.
    #[tokio::test]
    async fn a_read_from_the_oldest_held_record_keeps_the_known_beginning() {
        let (root, content) = temp_content("content-known-beginning");
        let owner = content.claim("work");
        content
            .commit("work", owner, SessionUpdate::Read(read(10, 0, 150, false)))
            .unwrap();
        content
            .commit("work", owner, SessionUpdate::Read(read(20, 0, 160, true)))
            .unwrap();
        assert!(!content.bind("work").unwrap().snapshot.can_load_earlier);
        drop(content);
        std::fs::remove_dir_all(root).unwrap();
    }
    // An older Host's single-frame read may fit no history at all.
    #[tokio::test]
    async fn a_read_carrying_no_records_keeps_the_held_ones() {
        let (root, content) = temp_content("content-empty-read");
        let owner = content.claim("work");
        content
            .commit("work", owner, SessionUpdate::Read(read(10, 0, 150, false)))
            .unwrap();
        content.commit("work", owner, live(11)).unwrap();
        content
            .commit("work", owner, SessionUpdate::Read(read(11, 1, 0, true)))
            .unwrap();
        let mut rebound = content.bind("work").unwrap();
        assert_eq!(delivered(&mut rebound, 151, 1).await, (names(0..151), 1));
        drop((rebound, content));
        std::fs::remove_dir_all(root).unwrap();
    }
    // A display never starts between a tool call and its result, even with other
    // records in between; when its start moves, the whole window is handed over
    // so the page holds exactly what native thinks it holds.
    #[tokio::test]
    async fn a_window_keeps_a_tool_call_with_its_results() {
        let (root, content) = temp_content("content-tool-window");
        let owner = content.claim("work");
        let mut first = read(10, 0, 299, false);
        first.recent_history[99] = tool_record(99, "call-x", false);
        first.recent_history[101] = tool_record(101, "call-x", true);
        content
            .commit("work", owner, SessionUpdate::Read(first))
            .unwrap();
        let display = content.bind("work").unwrap();
        let mut display = display;
        assert_eq!(delivered(&mut display, 201, 0).await.0, names(99..300));
        // A long tool group crosses where the next window would start.
        let mut long = read(20, 250, 550, true);
        long.recent_history[0] = tool_record(250, "call-g", false);
        for n in 251..=550 {
            long.recent_history[n - 250] = tool_record(n, "call-g", true);
        }
        content
            .commit("work", owner, SessionUpdate::Read(long))
            .unwrap();
        assert_eq!(next_checkpoint(&mut display).await, (None, names(250..551)));
        let token = content.content_token("work").unwrap();
        content.release_display("work", &token).unwrap();
        let mut rebound = content.bind("work").unwrap();
        assert_eq!(delivered(&mut rebound, 301, 0).await.0, names(250..551));
        drop((display, rebound, content));
        std::fs::remove_dir_all(root).unwrap();
    }
    // Tool IDs may repeat across turns; a result belongs to the nearest earlier
    // call, as on the Host and the page, not to a later call with its ID.
    #[tokio::test]
    async fn a_result_keeps_its_own_call_when_a_later_call_reuses_the_id() {
        let (root, content) = temp_content("content-reused-id");
        let owner = content.claim("work");
        let mut first = read(10, 0, 299, false);
        first.recent_history[60] = tool_record(60, "x", false);
        first.recent_history[110] = tool_record(110, "x", true);
        first.recent_history[150] = tool_record(150, "x", false);
        content
            .commit("work", owner, SessionUpdate::Read(first))
            .unwrap();
        let mut display = content.bind("work").unwrap();
        assert_eq!(delivered(&mut display, 240, 0).await.0, names(60..300));
        drop((display, content));
        std::fs::remove_dir_all(root).unwrap();
    }
    // A tool may return after hundreds of records; its result must not stand
    // apart from a call the display started after.
    #[tokio::test]
    async fn a_late_tool_result_brings_its_call_back_into_the_window() {
        let (root, content) = temp_content("content-late-result");
        let owner = content.claim("work");
        let mut first = read(10, 0, 300, false);
        first.recent_history[60] = tool_record(60, "call-long", false);
        content
            .commit("work", owner, SessionUpdate::Read(first))
            .unwrap();
        let mut display = content.bind("work").unwrap();
        assert_eq!(delivered(&mut display, 200, 0).await.0, names(101..301));
        // A body that failed to load before the window left it.
        let token = content.content_token("work").unwrap();
        content.body_access("work", &token, |reads, _| reads.errors.insert("h70".into()));
        let mut returned = read(20, 101, 301, true);
        returned.recent_history[200] = tool_record(301, "call-long", true);
        content
            .commit("work", owner, SessionUpdate::Read(returned))
            .unwrap();
        let updates = until_state(&mut display).await;
        assert!(updates.iter().any(|update| matches!(
            update,
            ContentUpdate::CheckpointBegin {
                retained_through: None,
                ..
            }
        )));
        let shown: Vec<_> = updates
            .iter()
            .filter_map(|update| match update {
                ContentUpdate::RecordChunk {
                    entry_id,
                    complete: true,
                    ..
                } => Some(entry_id.clone()),
                _ => None,
            })
            .collect();
        assert_eq!(shown, names(60..302));
        assert!(
            updates.iter().any(|update| matches!(update,
                ContentUpdate::EntryState { entry_id, error: Some(_), .. } if entry_id == "h70")),
            "a failed body shown again still offers its retry"
        );
        let mut rebound = content.bind("work").unwrap();
        assert_eq!(delivered(&mut rebound, 242, 0).await.0, names(60..302));
        drop((display, rebound, content));
        std::fs::remove_dir_all(root).unwrap();
    }
    // Typing slowed with every record ever shown. The display gives back what a
    // reader at the latest output does not need, and gets it again from here.
    #[tokio::test]
    async fn the_display_releases_older_records_and_gets_them_back_without_the_host() {
        let (root, content) = temp_content("content-window");
        let owner = content.claim("work");
        content
            .commit("work", owner, SessionUpdate::Read(read(10, 0, 150, false)))
            .unwrap();
        // 449 records arrive at once: the display moves to the latest window.
        content
            .commit("work", owner, SessionUpdate::Read(read(20, 100, 599, true)))
            .unwrap();
        let token = content.content_token("work").unwrap();
        let mut display = content.bind("work").unwrap();
        assert!(display.snapshot.can_load_earlier);
        assert_eq!(delivered(&mut display, 200, 0).await.0, names(400..600));
        assert!(content.reveal_earlier("work", &token).unwrap());
        assert_eq!(
            earlier(&mut display).await,
            (Some("h400".into()), names(200..400))
        );
        // 400 records are still a window a reader can hold.
        content.release_display("work", &token).unwrap();
        assert!(content.reveal_earlier("work", &token).unwrap());
        assert_eq!(
            earlier(&mut display).await,
            (Some("h200".into()), names(0..200))
        );
        assert!(
            content.earlier_request("work", &token).unwrap().is_none(),
            "the whole conversation is held, the Host has nothing older"
        );
        content.release_display("work", &token).unwrap();
        let released = until_state(&mut display).await;
        assert!(released.iter().any(|update| matches!(update,
            ContentUpdate::Window { first_entry_id } if first_entry_id == "h400")));
        assert!(released.iter().any(|update| matches!(
            update,
            ContentUpdate::State {
                can_load_earlier: true,
                ..
            }
        )));
        let mut rebound = content.bind("work").unwrap();
        assert_eq!(delivered(&mut rebound, 200, 0).await.0, names(400..600));
        drop((display, rebound, content));
        std::fs::remove_dir_all(root).unwrap();
    }
    #[tokio::test]
    async fn a_proven_branch_replaces_old_content_before_replay_and_keeps_its_new_tail() {
        let root = std::env::temp_dir().join(format!("content-branch-{}", uuid::Uuid::new_v4()));
        let content = SessionContent::in_directory(root.clone()).unwrap();
        let owner = content.claim("work");
        content
            .commit("work", owner, SessionUpdate::Read(read(10, 0, 1, false)))
            .unwrap();
        let old_token = content.content_token("work").unwrap();
        let late = RecordVersion::new(&record(1), true).unwrap();
        let mut display = content.bind("work").unwrap();
        for sequence in 11..=400 {
            content.commit("work", owner, SessionUpdate::Event(serde_json::from_value(json!({"instanceId":"work","runtimeGeneration":1,"sequence":sequence,"scope":"instance","occurredAt":"now","type":"message.completed","data":{"messageId":format!("old-live-{sequence}"),"role":"assistant","content":[{"type":"text","text":"old branch"}]}})).unwrap())).unwrap();
        }
        // Non-truncated current history is itself a complete membership proof,
        // even if a navigation event was missed while the display was detached.
        let mut branch = read(500, 800, 801, false);
        branch.recent_history[0].parent_id = Some("h0".into());
        branch.recent_history.insert(0, record(0));
        content
            .commit("work", owner, SessionUpdate::Read(branch))
            .unwrap();
        content.commit("work", owner, SessionUpdate::Event(serde_json::from_value(json!({"instanceId":"work","runtimeGeneration":1,"sequence":501,"scope":"instance","occurredAt":"now","type":"message.completed","data":{"messageId":"new-live","role":"assistant","content":[{"type":"text","text":"new branch tail"}]}})).unwrap())).unwrap();
        assert!(
            !content.publish_body("work", &old_token, late).unwrap(),
            "an old body cannot publish across the proven branch cut"
        );
        let replacement = display
            .take_replacement()
            .expect("membership replacement uses the existing priority lane");
        assert_ne!(replacement.content_token, old_token);
        let (ids, events) = delivered(&mut display, 3, 1).await;
        assert_eq!(ids, ["h0", "h800", "h801"]);
        assert_eq!(events, 1);
        drop(display);
        drop(content);
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn visible_mixed_or_missing_text_still_demands_a_complete_body() {
        // Master-side review: image-only tools carry an empty result identity;
        // a missing later block or any nonempty text must still be readable.
        let descriptor = |content: Value, total_blocks| {
            serde_json::from_value::<crate::ConversationHistoryEntry>(json!({
            "entry": {"recordId":"r","entryId":"e","kind":"message","source":"tool_result","visibility":"visible","content":content},
            "contentRef":"opaque", "contentComplete":false,"totalBlocks":total_blocks
        })).unwrap()
        };
        let image = json!({"type":"image","mimeType":"image/png","contentRef":"opaque-image"});
        let empty = json!({"type":"tool_result","toolCallId":"tool","toolName":"read","text":"","isError":false});
        assert!(!descriptor_needs_body(&descriptor(
            json!([empty, image]),
            2
        )));
        assert!(
            descriptor_needs_body(&descriptor(json!([empty, image]), 3)),
            "missing blocks might contain necessary text"
        );
        assert!(descriptor_needs_body(&descriptor(
            json!([{"type":"text","text":"not provably complete"}, image]),
            2
        )));
        let mut omitted = empty.clone();
        omitted["omittedFields"] = json!(["text"]);
        assert!(descriptor_needs_body(&descriptor(
            json!([omitted, image]),
            2
        )));
    }

    #[test]
    fn completing_text_keeps_image_identity_after_preview_text_blocks_were_removed() {
        use crate::ContentBlock::{Image, Text};
        let preview = vec![Image {
            mime_type: "image/png".into(),
            content_ref: Some("opaque-image".into()),
            data: None,
            file_id: Some("attachment".into()),
        }];
        let mut full = vec![
            Text {
                text: "previously omitted text".into(),
            },
            Image {
                mime_type: "image/png".into(),
                content_ref: None,
                data: Some("original bytes".into()),
                file_id: None,
            },
        ];
        restore_body_metadata(&preview, &mut full);
        assert!(matches!(&full[0], Text { text } if text == "previously omitted text"));
        assert!(
            matches!(&full[1], Image { content_ref: Some(reference), file_id: Some(file), data: Some(data), .. } if reference == "opaque-image" && file == "attachment" && data == "original bytes")
        );
    }
    // Card #350: a long codemode result is read in full; its calls come with the full content, or,
    // from an older Host, only with the preview. A crowded preview may leave them out.
    #[test]
    fn completing_a_long_tool_result_keeps_the_calls_the_tool_made() {
        use crate::ContentBlock::ToolResult;
        let result = |text: &str, nested_calls: Option<serde_json::Value>| ToolResult {
            tool_call_id: "script".into(),
            tool_name: "codemode".into(),
            text: text.into(),
            is_error: false,
            published_file: None,
            presentation: None,
            nested_calls,
            omitted_fields: Vec::new(),
        };
        let calls =
            json!({"calls":[{"toolName":"mcp__harbor__echo","status":"ok"}],"complete":true});
        let preview = vec![result("Script completed", Some(calls.clone()))];
        let mut full = vec![result(
            "Script completed\nOutput:\nharbor echoed lantern",
            None,
        )];
        restore_body_metadata(&preview, &mut full);
        assert!(
            matches!(&full[0], ToolResult { text, nested_calls: Some(restored), .. } if text.ends_with("harbor echoed lantern") && *restored == calls)
        );
        let crowded = vec![result("", None)];
        let mut full = vec![result(
            "Script completed\nOutput:\nharbor echoed lantern",
            Some(calls.clone()),
        )];
        restore_body_metadata(&crowded, &mut full);
        assert!(matches!(&full[0], ToolResult { nested_calls: Some(kept), .. } if *kept == calls));
    }
    #[test]
    fn body_record_roundtrip_keeps_existing_protocol_metadata_including_explicit_null() {
        for metadata in [json!({"custom":{"value":7}}), Value::Null] {
            let mut wire = serde_json::to_value(record(1)).unwrap();
            wire["metadata"] = metadata.clone();
            wire["metadataOmittedFields"] = json!(["/largeField"]);
            wire["fullOutputPath"] = json!("/remote/opaque-output");
            wire["firstKeptEntryId"] = json!("kept");
            wire["tokensBefore"] = json!(1234);
            wire["fromEntryId"] = json!("from");
            wire["targetEntryId"] = json!("target");
            let decoded: HistoryRecord = serde_json::from_value(wire).unwrap();
            let encoded = serde_json::to_value(decoded).unwrap();
            assert_eq!(encoded["metadata"], metadata);
            assert!(encoded.as_object().unwrap().contains_key("metadata"));
            assert_eq!(encoded["metadataOmittedFields"], json!(["/largeField"]));
            assert_eq!(encoded["fullOutputPath"], "/remote/opaque-output");
            assert_eq!(encoded["firstKeptEntryId"], "kept");
            assert_eq!(encoded["tokensBefore"], 1234);
            assert_eq!(encoded["fromEntryId"], "from");
            assert_eq!(encoded["targetEntryId"], "target");
        }
    }
}
