//! The single App-lifetime canonical holding point. Replacement acceptance,
//! owner revocation and publication share one commit lock. Display replay does not.
mod binding;
pub use binding::SessionBinding;

use crate::{
    ClientError, DockEvent, EventCursor, InstanceExecution, InstanceLifecycle, InstanceReadResult,
    InstanceSnapshot, Result,
    run_cache::RunCache,
    session_journal::Segment,
    session_media::{MediaHandle, MediaScope, SessionMedia},
    session_records::RecordVersion,
};
use serde::Serialize;
use std::{
    collections::HashMap,
    path::PathBuf,
    sync::{Arc, Mutex},
};
use tokio::sync::watch;

#[derive(Clone, Debug, Serialize)]
#[serde(
    tag = "kind",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum ContentUpdate {
    MemoryRecord {
        #[serde(skip)]
        body: Arc<str>,
        entry_id: String,
        content_complete: bool,
        before_entry_id: Option<String>,
    },
    RecordChunk {
        entry_id: String,
        text: String,
        first: bool,
        /// End of this JSON record, which may itself still be a preview.
        complete: bool,
        /// The reader has the full body, not just the initial record or a preview.
        content_complete: bool,
        before_entry_id: Option<String>,
    },
    /// The display keeps its records up to and including `retained_through`
    /// (none: no record) and then receives this checkpoint's records.
    CheckpointBegin {
        read: InstanceReadResult,
        retained_through: Option<String>,
    },
    CheckpointEnd,
    /// The display releases its records older than this one.
    Window {
        first_entry_id: String,
    },
    EntryState {
        entry_id: String,
        loading: bool,
        error: Option<String>,
    },
    State {
        can_load_earlier: bool,
        loading: bool,
        error: Option<String>,
    },
}
#[derive(Clone, Debug, Serialize)]
pub enum SessionUpdate {
    Read(InstanceReadResult),
    ObservationCut(InstanceReadResult),
    Content {
        token: String,
        update: ContentUpdate,
    },
    Event(DockEvent),
    ReplayEvent {
        token: String,
        event: DockEvent,
    },
    Replaced(InstanceSnapshot),
    Status {
        state: String,
        message: Option<String>,
    },
}
#[derive(Clone, Debug, Serialize)]
pub struct SessionCommit {
    pub revision: u64,
    pub update: SessionUpdate,
}
#[derive(Clone, Default)]
pub struct SessionSnapshot {
    pub revision: u64,
    pub read: Option<Arc<InstanceReadResult>>,
    pub target: Option<InstanceSnapshot>,
    pub cursor: Option<EventCursor>,
    pub state: String,
    pub message: Option<String>,
    pub content_token: String,
    pub can_load_earlier: bool,
    terminal: bool,
}
#[derive(Clone)]
struct ReplacementCut {
    revision: u64,
    snapshot: SessionSnapshot,
    segment: Arc<Segment>,
    offset: u64,
    records: Vec<RecordVersion>,
    states: Vec<ContentUpdate>,
    records_revision: u64,
    waterline: u64,
    journal_revision: u64,
}
#[derive(Clone, Default)]
struct Signal {
    replacement: Option<Arc<ReplacementCut>>,
    revision: u64,
    status: (String, Option<String>),
}
#[derive(Clone, Copy, Eq, PartialEq, Hash)]
pub(crate) enum ReadArea {
    Earlier,
    Coverage,
    Descriptors,
}
pub(crate) enum ReadFailure {
    Earlier,
    Coverage(u64),
    Descriptors(u64),
}
/// Records a display holds when it starts at the latest output, and how many
/// more it is given each time it asks for earlier ones. The Host's first read
/// returns about this many, so a held conversation opens like a fresh one.
const DISPLAY_WINDOW: usize = 200;
/// A display following the latest output gives back its older records once it
/// holds this many, so a conversation followed for days stays this size.
const DISPLAY_RELEASE_AT: usize = DISPLAY_WINDOW * 2;
struct Entry {
    restored_images: crate::RestoredImageState,
    snapshot: SessionSnapshot,
    checkpoint: SessionSnapshot,
    checkpoint_offset: u64,
    checkpoint_segment: Arc<Segment>,
    checkpoint_journal_revision: u64,
    replacement_revision: u64,
    owner: u64,
    records: Vec<RecordVersion>,
    /// The display holds `records[display_start..]`; older ones stay here for
    /// it to ask for again without reading the Host.
    display_start: usize,
    records_revision: u64,
    earlier_loading: bool,
    read_errors: HashMap<ReadArea, String>,
    reads: crate::session_content_reader::BodyReads,
    /// A same-Session read that does not reach the held records yet; the reader
    /// reads back only until it meets the newest of them.
    pending: Option<PendingRead>,
    coverage_running: bool,
    /// A read back could not be joined: the current observer reads once more,
    /// whoever ran the read back. Kept until claimed, also across a pause.
    reread_pending: bool,
    rereads: watch::Sender<u64>,
    signal: watch::Sender<Signal>,
    segment: Arc<Segment>,
}
/// Where a same-Session read was accepted in the journal.
#[derive(Clone)]
pub(crate) struct ReadCut {
    pub read: InstanceReadResult,
    offset: u64,
    pub revision: u64,
    segment: Arc<Segment>,
}
#[derive(Clone)]
pub(crate) struct PendingRead {
    pub cut: ReadCut,
    pub records: Vec<RecordVersion>,
}
struct Inner {
    entries: HashMap<String, Entry>,
    owner: u64,
}
#[derive(Clone)]
pub struct SessionContent(
    Arc<Mutex<Inner>>,
    Arc<SessionMedia>,
    crate::RestoredImageState,
);
impl Default for SessionContent {
    fn default() -> Self {
        Self::with_root(
            std::env::temp_dir().join(format!("aludock-observation-{}", uuid::Uuid::new_v4())),
        )
    }
}
impl SessionContent {
    fn with_root(root: PathBuf) -> Self {
        Self::with_run(RunCache::lazy(root))
    }
    fn with_run(run: RunCache) -> Self {
        let root = Arc::new(run);
        let media = Arc::new(SessionMedia::new(root));
        Self(
            Arc::new(Mutex::new(Inner {
                entries: HashMap::new(),
                owner: 0,
            })),
            media,
            crate::RestoredImageState::default(),
        )
    }
    pub fn restored_images(&self) -> crate::RestoredImageState {
        self.2.clone()
    }

    pub fn in_directory(root: PathBuf) -> Result<Self> {
        Ok(Self::with_run(RunCache::open(&root)?))
    }
    pub async fn conversation_image(
        &self,
        client: &crate::DockClient,
        scope: MediaScope,
        content_ref: &str,
        mime_type: &str,
        attachment_authority: &str,
        file_id: Option<&str>,
    ) -> Result<MediaHandle> {
        // The WebView supplies only the standard fileId, not Machine identity.
        // Resolve that identity from the accepted native observation, separately
        // from the stable connection authority supplied by the local caller.
        let attachment = file_id.and_then(|file_id| {
            let inner = self.0.lock().unwrap();
            let snapshot = &inner.entries.get(&scope.authority)?.snapshot;
            let target = snapshot.target.as_ref()?;
            let cursor = snapshot.cursor.as_ref()?;
            if target.id != scope.instance_id
                || cursor.host_epoch != scope.host_epoch
                || target.runtime_generation != scope.runtime_generation
                || cursor.runtime_generation != scope.runtime_generation
            {
                return None;
            }
            Some(crate::session_media::ReceiptKey {
                authority: attachment_authority.into(),
                machine_host_id: target.host_id.clone()?,
                file_id: file_id.into(),
            })
        });
        self.1
            .conversation_image(client, scope, content_ref, mime_type, attachment)
            .await
    }
    pub fn import_attachment_file(
        &self,
        path: &std::path::Path,
    ) -> Result<Arc<crate::AttachmentSource>> {
        if !std::fs::symlink_metadata(path)?.file_type().is_file() {
            return Err(ClientError::AttachmentSourceChanged);
        }
        let mut options = std::fs::OpenOptions::new();
        options.read(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.custom_flags(libc::O_NOFOLLOW);
        }
        let reader = options.open(path)?;
        if !reader.metadata()?.is_file() {
            return Err(ClientError::AttachmentSourceChanged);
        }
        self.import_attachment(reader)
    }
    pub fn import_attachment(
        &self,
        reader: impl std::io::Read,
    ) -> Result<Arc<crate::AttachmentSource>> {
        self.1.import_attachment(reader)
    }
    pub fn attachment_preview(
        &self,
        source: Arc<crate::AttachmentSource>,
        mime_type: &str,
    ) -> Result<MediaHandle> {
        self.1.attachment_preview(source, mime_type)
    }
    pub(crate) fn register_attachment_receipt(
        &self,
        source: Arc<crate::AttachmentSource>,
        key: crate::session_media::ReceiptKey,
        receipt: &crate::AttachmentDto,
    ) -> Result<()> {
        self.1.register_receipt(source, key, receipt)
    }
    pub async fn published_image(
        &self,
        client: &crate::DockClient,
        scope: MediaScope,
        file: &crate::PublishedFileDto,
    ) -> Result<MediaHandle> {
        self.1.published_image(client, scope, file).await
    }
    pub fn copy_media(&self, handle: &str, sink: impl std::io::Write) -> Result<MediaHandle> {
        self.1.copy_to(handle, sink)
    }
    pub fn inline_image(
        &self,
        scope: MediaScope,
        mime_type: &str,
        data: &str,
    ) -> Result<MediaHandle> {
        self.1.inline_image(scope, mime_type, data)
    }
    pub fn open_media(&self, handle: &str) -> Result<(MediaHandle, std::fs::File)> {
        self.1.open(handle)
    }
    pub fn claim(&self, key: &str) -> u64 {
        let mut inner = self.0.lock().unwrap();
        inner.owner += 1;
        let owner = inner.owner;
        let entry = inner.entries.entry(key.into()).or_insert_with(|| {
            let segment = Segment::new();
            Entry {
                restored_images: self.2.clone(),
                snapshot: SessionSnapshot {
                    content_token: uuid::Uuid::new_v4().to_string(),
                    ..Default::default()
                },
                checkpoint: SessionSnapshot::default(),
                checkpoint_offset: 0,
                checkpoint_segment: segment.clone(),
                checkpoint_journal_revision: 0,
                replacement_revision: 0,
                owner,
                records: Vec::new(),
                display_start: 0,
                records_revision: 0,
                earlier_loading: false,
                read_errors: HashMap::new(),
                reads: Default::default(),
                pending: None,
                coverage_running: false,
                reread_pending: false,
                rereads: watch::channel(0).0,
                signal: watch::channel(Signal::default()).0,
                segment,
            }
        });
        entry.owner = owner;
        owner
    }
    pub fn owns(&self, key: &str, owner: u64) -> bool {
        self.0
            .lock()
            .unwrap()
            .entries
            .get(key)
            .is_some_and(|e| e.owner == owner)
    }
    pub fn contains(&self, key: &str) -> bool {
        self.0.lock().unwrap().entries.contains_key(key)
    }
    pub fn needs_read(&self, key: &str, owner: u64) -> bool {
        self.0
            .lock()
            .unwrap()
            .entries
            .get(key)
            .filter(|e| e.owner == owner)
            .is_none_or(|e| e.snapshot.read.is_none())
    }
    pub fn terminal(&self, key: &str, owner: u64) -> bool {
        self.0
            .lock()
            .unwrap()
            .entries
            .get(key)
            .filter(|entry| entry.owner == owner)
            .is_some_and(|entry| entry.snapshot.terminal)
    }
    pub fn cursor(&self, key: &str, owner: u64) -> Option<EventCursor> {
        self.0
            .lock()
            .unwrap()
            .entries
            .get(key)
            .filter(|e| e.owner == owner)
            .and_then(|e| e.snapshot.cursor.clone())
    }
    /// Pin shared record bodies, the commit position and notifications.
    /// No body decoding or copying under this lock.
    pub fn bind(&self, key: &str) -> Result<SessionBinding> {
        let mut inner = self.0.lock().unwrap();
        let entry = inner
            .entries
            .get_mut(key)
            .ok_or_else(|| ClientError::Protocol("observation target is not accepted".into()))?;
        entry.reads.paused = false;
        Ok(SessionBinding::new(entry))
    }

    pub fn commit(&self, key: &str, owner: u64, mut update: SessionUpdate) -> Result<bool> {
        // Recovery Read can be the first proof of a new Session. Admit only
        // its small identity fact before body encoding, under the
        // same owner/domain/order fence used for the later read publication.
        if let SessionUpdate::Read(read) = &update {
            let mut inner = self.0.lock().unwrap();
            let Some(entry) = inner.entries.get_mut(key).filter(|e| e.owner == owner) else {
                return Ok(false);
            };
            let cursor = &read.page.latest;
            if cursor.instance_id != read.instance.id
                || cursor.runtime_generation != read.instance.runtime_generation
                || read
                    .instance
                    .owner_host_epoch
                    .as_deref()
                    .is_some_and(|epoch| epoch != cursor.host_epoch)
                || entry.snapshot.cursor.as_ref().is_some_and(|current| {
                    current.instance_id != cursor.instance_id
                        || current.host_epoch != cursor.host_epoch
                        || current.runtime_generation > cursor.runtime_generation
                        || (current.runtime_generation == cursor.runtime_generation
                            && current.sequence > cursor.sequence)
                })
            {
                return Ok(false);
            }
            if entry.snapshot.target.as_ref().is_some_and(|previous| {
                previous.runtime_generation != read.instance.runtime_generation
                    || previous.executor.pi_session_id != read.instance.executor.pi_session_id
            }) {
                let mut next = entry.snapshot.clone();
                let mut target = read.instance.clone();
                target.event_cursor = cursor.clone();
                replace_snapshot(&mut next, target.clone());
                publish(entry, next, SessionUpdate::Replaced(target))?;
            }
        } else if !self.owns(key, owner) {
            return Ok(false);
        }
        // Body encoding never holds the canonical commit lock. A late
        // prepared version still has to pass the owner/domain checks below.
        let prepared = if let SessionUpdate::Read(read) = &update {
            read.recent_history
                .iter()
                .map(|record| RecordVersion::new(record, false))
                .collect::<Result<Vec<_>>>()?
        } else {
            Vec::new()
        };
        let mut inner = self.0.lock().unwrap();
        let Some(entry) = inner.entries.get_mut(key).filter(|e| e.owner == owner) else {
            return Ok(false);
        };
        let mut next = entry.snapshot.clone();
        let mut incoming_records = None;
        match &mut update {
            SessionUpdate::Read(read) => {
                if next.cursor.as_ref().is_some_and(|cursor| {
                    cursor.host_epoch != read.page.latest.host_epoch
                        || cursor.runtime_generation > read.page.latest.runtime_generation
                        || (cursor.runtime_generation == read.page.latest.runtime_generation
                            && cursor.sequence > read.page.latest.sequence)
                }) {
                    return Ok(false);
                }
                let same_domain = next.read.as_ref().is_some_and(|previous| {
                    previous.instance.runtime_generation == read.instance.runtime_generation
                        && previous.instance.executor.pi_session_id
                            == read.instance.executor.pi_session_id
                        && previous.page.latest.host_epoch == read.page.latest.host_epoch
                });
                if same_domain {
                    // The read continues the held records where it meets them,
                    // so only its newer records reach the display.
                    next.cursor = Some(read.page.latest.clone());
                    next.target = Some(read.instance.clone());
                    let mut facts = read.clone();
                    facts.recent_history.clear();
                    publish(entry, next, SessionUpdate::ObservationCut(facts))?;
                    // An older Host may fit no history into a single-frame read.
                    // That proves nothing about the records held here or their
                    // raw tail, so both stay until a read that carries records.
                    // It also supersedes an older pending read, whose cut is
                    // no longer the latest fact about this Session.
                    if read.history_truncated && prepared.is_empty() {
                        entry.pending = None;
                        if entry.read_errors.remove(&ReadArea::Coverage).is_some() {
                            publish_read_state(entry)?;
                        }
                        return Ok(true);
                    }
                    // This Read is the one more that was wanted, if any.
                    entry.reread_pending = false;
                    let cut = ReadCut {
                        read: read.clone(),
                        offset: entry.segment.end(),
                        revision: entry.snapshot.revision,
                        segment: entry.segment.clone(),
                    };
                    entry.read_errors.remove(&ReadArea::Coverage);
                    match continue_records(
                        &entry.records,
                        prepared,
                        read.history_truncated,
                        entry.snapshot.can_load_earlier,
                    ) {
                        Ok((records, has_earlier)) => {
                            entry.pending = None;
                            finish_checkpoint_entry(entry, cut, records, has_earlier)?;
                        }
                        // More records arrived than this read carries: until the
                        // reader reaches the held ones, they and the raw tail stay.
                        Err(records) => entry.pending = Some(PendingRead { cut, records }),
                    }
                    return Ok(true);
                }
                next.content_token = uuid::Uuid::new_v4().to_string();
                next.can_load_earlier = read.history_truncated;
                entry.reread_pending = false;
                incoming_records = Some(prepared);
                read.recent_history.clear();
                next.terminal = terminal_lifecycle(read.instance.lifecycle);
                if !next.terminal && entry.snapshot.terminal {
                    next.state = "connecting".into();
                    next.message = None;
                }
                next.read = Some(Arc::new(read.clone()));
                next.target = Some(read.instance.clone());
                next.cursor = Some(read.page.latest.clone());
            }
            SessionUpdate::Event(event) => {
                let Some(cursor) = &next.cursor else {
                    return Ok(false);
                };
                if event.instance_id != cursor.instance_id
                    || event.runtime_generation < cursor.runtime_generation
                    || (event.runtime_generation == cursor.runtime_generation
                        && event.sequence <= cursor.sequence)
                {
                    return Ok(false);
                }
                if matches!(
                    event.event_type.as_str(),
                    "session.replaced" | "session.navigated"
                ) {
                    let Some(mut target) = next.target.clone() else {
                        return Ok(false);
                    };
                    target.runtime_generation = event.runtime_generation;
                    if event.event_type == "session.replaced" {
                        if let Some(id) = event.data["piSessionId"].as_str() {
                            target.executor.pi_session_id = id.into();
                        }
                        // Resume marks the current saved Session by this file.
                        target.executor.session_file =
                            event.data["sessionFile"].as_str().map(str::to_owned);
                        target.name = event.data["name"].as_str().map(str::to_owned);
                        target.pending = crate::PendingCounts {
                            steering: 0,
                            follow_up: 0,
                            total: 0,
                        };
                        if let Some(name) = event.data["displayName"].as_str() {
                            target.display_name = name.into();
                        }
                    }
                    target.event_cursor.runtime_generation = event.runtime_generation;
                    target.event_cursor.sequence = event.sequence;
                    replace_snapshot(&mut next, target.clone());
                    update = SessionUpdate::Replaced(target);
                } else {
                    let terminal = match event.event_type.as_str() {
                        "instance.stopped" => Some(InstanceLifecycle::Stopped),
                        "instance.runtime_error" => Some(InstanceLifecycle::RuntimeError),
                        "instance.state_changed" => match event.data["lifecycle"].as_str() {
                            Some("stopped") => Some(InstanceLifecycle::Stopped),
                            Some("host_lost") => Some(InstanceLifecycle::HostLost),
                            Some("runtime_error") => Some(InstanceLifecycle::RuntimeError),
                            _ => None,
                        },
                        _ => None,
                    };
                    if let Some(lifecycle) = terminal {
                        next.terminal = true;
                        if let Some(target) = &mut next.target {
                            target.lifecycle = lifecycle;
                            target.execution = InstanceExecution::Unavailable;
                            target.owner_host_epoch = None;
                        }
                    }
                    if let Some(cursor) = &mut next.cursor {
                        cursor.runtime_generation = event.runtime_generation;
                        cursor.sequence = event.sequence;
                    }
                }
            }
            // Receipt replacements must use replace(), which checks freshness
            // and revokes the old owner in the same critical section.
            SessionUpdate::Replaced(_) => {
                return Err(ClientError::Protocol(
                    "receipt requires atomic replacement entrance".into(),
                ));
            }
            SessionUpdate::Content { .. }
            | SessionUpdate::ObservationCut(_)
            | SessionUpdate::ReplayEvent { .. } => {
                return Err(ClientError::Protocol(
                    "content updates require the content entrance".into(),
                ));
            }
            SessionUpdate::Status { state, message } => {
                if next.terminal
                    && matches!(
                        state.as_str(),
                        "paused" | "connecting" | "connected" | "disconnected"
                    )
                {
                    return Ok(false);
                }
                if matches!(state.as_str(), "stopped" | "unavailable") {
                    next.terminal = true;
                }
                next.state = state.clone();
                next.message = message.clone();
            }
        }
        let initial_read = matches!(update, SessionUpdate::Read(_));
        publish_with_checkpoint(entry, next, update, None, incoming_records)?;
        if initial_read {
            let mut read = (**entry.snapshot.read.as_ref().unwrap()).clone();
            read.history_truncated = display_can_load_earlier(entry);
            let mut updates = vec![ContentUpdate::CheckpointBegin {
                read,
                retained_through: None,
            }];
            updates.extend(
                displayed(entry)
                    .iter()
                    .map(|record| record_update(record, None)),
            );
            updates.push(ContentUpdate::CheckpointEnd);
            updates.push(ContentUpdate::State {
                can_load_earlier: display_can_load_earlier(entry),
                loading: false,
                error: None,
            });
            content_transaction(entry, updates, |_| {})?;
        }
        Ok(true)
    }
    pub(crate) fn report_display_error(&self, key: &str, message: &str) {
        let mut inner = self.0.lock().unwrap();
        if let Some(entry) = inner.entries.get_mut(key) {
            let mut next = entry.snapshot.clone();
            next.state = "content_error".into();
            next.message = Some(message.into());
            let _ = publish(
                entry,
                next,
                SessionUpdate::Status {
                    state: "content_error".into(),
                    message: Some(message.into()),
                },
            );
        }
    }
    /// Only newer accepted content from the same Host proves a request stale.
    /// Older or missing content never requires a preflight read.
    pub fn check_target(
        &self,
        key: &str,
        host_epoch: &str,
        runtime_generation: u64,
    ) -> Result<Option<crate::InstanceSnapshot>> {
        let inner = self.0.lock().unwrap();
        let instance = inner.entries.get(key).and_then(|entry| {
            entry.snapshot.target.clone().or_else(|| {
                entry
                    .snapshot
                    .read
                    .as_ref()
                    .map(|read| read.instance.clone())
            })
        });
        if instance.as_ref().is_some_and(|instance| {
            instance.event_cursor.host_epoch == host_epoch
                && instance.runtime_generation > runtime_generation
        }) {
            return Err(ClientError::Protocol(
                "the action belongs to a replaced Work".into(),
            ));
        }
        // Older or unrelated cached content cannot veto the caller's current target.
        let instance = instance.filter(|instance| {
            instance.event_cursor.host_epoch == host_epoch
                && instance.runtime_generation == runtime_generation
        });
        Ok(instance)
    }
    /// Local content identity survives observation ownership and WebView rebinding.
    pub fn content_token(&self, key: &str) -> Option<String> {
        self.0
            .lock()
            .unwrap()
            .entries
            .get(key)
            .map(|entry| entry.snapshot.content_token.clone())
    }
    pub(crate) fn owned_content_token(&self, key: &str, owner: u64) -> Option<String> {
        self.0
            .lock()
            .unwrap()
            .entries
            .get(key)
            .filter(|entry| entry.owner == owner)
            .map(|entry| entry.snapshot.content_token.clone())
    }
    pub(crate) fn begin_coverage(&self, key: &str) -> Option<String> {
        let mut inner = self.0.lock().unwrap();
        let entry = inner.entries.get_mut(key)?;
        if entry.coverage_running || entry.pending.is_none() {
            return None;
        }
        entry.coverage_running = true;
        Some(entry.snapshot.content_token.clone())
    }
    pub(crate) fn end_coverage(&self, key: &str, token: &str, successful: bool) -> bool {
        let mut inner = self.0.lock().unwrap();
        let Some(entry) = inner
            .entries
            .get_mut(key)
            .filter(|entry| entry.snapshot.content_token == token)
        else {
            return false;
        };
        if entry.pending.is_some()
            && (successful || !entry.read_errors.contains_key(&ReadArea::Coverage))
        {
            return true;
        }
        entry.coverage_running = false;
        false
    }
    /// The pending read and the IDs of the records held now.
    pub(crate) fn coverage_request(
        &self,
        key: &str,
    ) -> Option<(String, PendingRead, std::collections::HashSet<String>)> {
        let inner = self.0.lock().unwrap();
        let entry = inner.entries.get(key)?;
        Some((
            entry.snapshot.content_token.clone(),
            entry.pending.clone()?,
            entry
                .records
                .iter()
                .map(|record| record.entry_id.clone())
                .collect(),
        ))
    }
    /// The pending read could not be connected to the held records; they and
    /// the raw tail stay, and observation reads once more.
    pub(crate) fn abandon_coverage(&self, key: &str, token: &str, revision: u64) -> Result<()> {
        let mut inner = self.0.lock().unwrap();
        if let Some(entry) = inner.entries.get_mut(key).filter(|entry| {
            entry.snapshot.content_token == token
                && entry
                    .pending
                    .as_ref()
                    .is_some_and(|pending| pending.cut.revision == revision)
        }) {
            entry.pending = None;
            entry.reread_pending = true;
            entry.rereads.send_modify(|count| *count += 1);
            if entry.read_errors.remove(&ReadArea::Coverage).is_some() {
                publish_read_state(entry)?;
            }
        }
        Ok(())
    }
    /// Wakes the observer of `key` when one more Read is requested.
    pub(crate) fn reread_requests(&self, key: &str) -> Option<watch::Receiver<u64>> {
        Some(self.0.lock().unwrap().entries.get(key)?.rereads.subscribe())
    }
    /// One more Read is wanted from the current observer. The request stays
    /// until a Read carrying records is accepted from that observer.
    pub(crate) fn reread_wanted(&self, key: &str, owner: u64) -> bool {
        self.0
            .lock()
            .unwrap()
            .entries
            .get(key)
            .is_some_and(|entry| entry.owner == owner && entry.reread_pending)
    }
    /// A wanted Read could not catch up with the view twice in a row: say so,
    /// and let the retry read again. A later accepted Read clears it.
    pub(crate) fn report_behind(&self, key: &str, owner: u64) -> Result<()> {
        let mut inner = self.0.lock().unwrap();
        let Some(entry) = inner
            .entries
            .get_mut(key)
            .filter(|entry| entry.owner == owner)
        else {
            return Ok(());
        };
        entry
            .read_errors
            .insert(ReadArea::Coverage, "对话还没有更新到最新，请重试。".into());
        publish_read_state(entry)
    }
    /// An explicit retry asks the current observer for the Read still wanted.
    pub(crate) fn request_reread(&self, key: &str) {
        if let Some(entry) = self
            .0
            .lock()
            .unwrap()
            .entries
            .get(key)
            .filter(|entry| entry.reread_pending)
        {
            entry.rereads.send_modify(|count| *count += 1);
        }
    }
    /// `records` reach back from the pending read to a held record, or to the
    /// beginning of the conversation (`has_earlier` false). Records held by
    /// then, including an earlier page accepted meanwhile, are kept.
    pub(crate) fn finish_coverage(
        &self,
        key: &str,
        token: &str,
        revision: u64,
        records: Vec<RecordVersion>,
        has_earlier: bool,
    ) -> Result<Option<String>> {
        let mut inner = self.0.lock().unwrap();
        let Some(entry) = inner
            .entries
            .get_mut(key)
            .filter(|entry| entry.snapshot.content_token == token)
        else {
            return Ok(None);
        };
        let Some(pending) = entry
            .pending
            .clone()
            .filter(|pending| pending.cut.revision == revision)
        else {
            return Ok(None);
        };
        let (records, has_earlier) = match continue_records(
            &entry.records,
            records,
            has_earlier,
            entry.snapshot.can_load_earlier,
        ) {
            Ok(continued) => continued,
            Err(_) => return Ok(None),
        };
        entry.pending = None;
        finish_checkpoint_entry(entry, pending.cut, records, has_earlier)?;
        Ok(Some(entry.snapshot.content_token.clone()))
    }
    /// A view that starts at the latest output (opening another Work) is given
    /// only the latest window; older held records stay here.
    pub fn show_latest(&self, key: &str) {
        let mut inner = self.0.lock().unwrap();
        let Some(entry) = inner.entries.get_mut(key) else {
            return;
        };
        let start = latest_window_start(&entry.records);
        if start > entry.display_start {
            entry.display_start = start;
            entry.records_revision += 1;
            entry.signal.send_replace(current_signal(entry));
        }
    }
    /// A display following the latest output gives back older records once it
    /// holds more than it needs; it can ask for them again.
    pub fn release_display(&self, key: &str, token: &str) -> Result<()> {
        let mut inner = self.0.lock().unwrap();
        let Some(entry) = inner
            .entries
            .get_mut(key)
            .filter(|entry| entry.snapshot.content_token == token)
        else {
            return Ok(());
        };
        if displayed(entry).len() <= DISPLAY_RELEASE_AT {
            return Ok(());
        }
        let start = latest_window_start(&entry.records);
        if start <= entry.display_start {
            return Ok(());
        }
        let updates = vec![
            ContentUpdate::Window {
                first_entry_id: entry.records[start].entry_id.clone(),
            },
            ContentUpdate::State {
                can_load_earlier: true,
                loading: entry.earlier_loading,
                error: read_error(entry),
            },
        ];
        content_transaction(entry, updates, |entry| {
            entry.display_start = start;
            entry.records_revision += 1;
        })
    }
    /// Earlier records still held here are given back without reading the Host.
    pub(crate) fn reveal_earlier(&self, key: &str, token: &str) -> Result<bool> {
        let mut inner = self.0.lock().unwrap();
        let Some(entry) = inner
            .entries
            .get_mut(key)
            .filter(|entry| entry.snapshot.content_token == token)
        else {
            return Ok(false);
        };
        let end = entry.display_start;
        let Some(anchor) = entry.records.get(end).filter(|_| end > 0) else {
            return Ok(false);
        };
        let anchor = anchor.entry_id.clone();
        let start = display_boundary(&entry.records, end.saturating_sub(DISPLAY_WINDOW), end);
        let mut updates: Vec<_> = entry.records[start..end]
            .iter()
            .map(|record| record_update(record, Some(anchor.clone())))
            .collect();
        // Their reading state returns with them: a body still loading or one
        // that failed (and is not read again by itself) shows it again.
        let returned: std::collections::HashSet<_> = entry.records[start..end]
            .iter()
            .map(|record| record.entry_id.as_str())
            .collect();
        updates.extend(entry.reads.states().into_iter().filter(|state| {
            matches!(state, ContentUpdate::EntryState { entry_id, .. }
                if returned.contains(entry_id.as_str()))
        }));
        updates.push(ContentUpdate::State {
            can_load_earlier: start > 0 || entry.snapshot.can_load_earlier,
            loading: entry.earlier_loading,
            error: read_error(entry),
        });
        content_transaction(entry, updates, |entry| {
            entry.display_start = start;
            entry.records_revision += 1;
        })?;
        Ok(true)
    }
    pub(crate) fn earlier_request(
        &self,
        key: &str,
        token: &str,
    ) -> Result<Option<(InstanceSnapshot, String)>> {
        let mut inner = self.0.lock().unwrap();
        let Some(entry) = inner.entries.get_mut(key).filter(|entry| {
            entry.snapshot.content_token == token
                && !entry.earlier_loading
                && entry.display_start == 0
                && entry.snapshot.can_load_earlier
        }) else {
            return Ok(None);
        };
        let Some(first) = entry.records.first() else {
            return Ok(None);
        };
        let request = (
            entry.snapshot.target.clone().unwrap(),
            first.entry_id.clone(),
        );
        let error = [ReadArea::Coverage, ReadArea::Descriptors]
            .into_iter()
            .find_map(|area| entry.read_errors.get(&area).cloned());
        content_transaction(
            entry,
            vec![ContentUpdate::State {
                can_load_earlier: true,
                loading: true,
                error,
            }],
            |entry| {
                entry.read_errors.remove(&ReadArea::Earlier);
                entry.earlier_loading = true;
            },
        )?;
        Ok(Some(request))
    }
    pub(crate) fn finish_earlier(
        &self,
        key: &str,
        token: &str,
        anchor: &str,
        records: Vec<RecordVersion>,
        has_earlier: bool,
    ) -> Result<bool> {
        let mut inner = self.0.lock().unwrap();
        let Some(entry) = inner
            .entries
            .get_mut(key)
            .filter(|entry| entry.snapshot.content_token == token)
        else {
            return Ok(false);
        };
        if entry
            .records
            .first()
            .is_none_or(|first| first.entry_id != anchor)
        {
            let update = ContentUpdate::State {
                can_load_earlier: display_can_load_earlier(entry),
                loading: false,
                error: read_error(entry),
            };
            content_transaction(entry, vec![update], |entry| entry.earlier_loading = false)?;
            return Ok(false);
        }
        // A display that released its older records meanwhile no longer holds
        // the anchor; the page is kept here for it to ask for later.
        let shown = entry.display_start == 0;
        let mut updates: Vec<_> = if shown {
            records
                .iter()
                .map(|record| record_update(record, Some(anchor.into())))
                .collect()
        } else {
            Vec::new()
        };
        updates.push(ContentUpdate::State {
            can_load_earlier: has_earlier || !shown,
            loading: false,
            error: read_error(entry),
        });
        let added = records.len();
        content_transaction(entry, updates, |entry| {
            let existing = std::mem::take(&mut entry.records);
            entry.records = records;
            entry.records.extend(existing);
            if !shown {
                entry.display_start += added;
            }
            entry.records_revision += 1;
            entry.snapshot.can_load_earlier = has_earlier;
            entry.earlier_loading = false;
        })?;
        Ok(true)
    }
    pub(crate) fn content_failure(
        &self,
        key: &str,
        token: &str,
        failure: ReadFailure,
        error: &ClientError,
    ) -> Result<bool> {
        let mut inner = self.0.lock().unwrap();
        let Some(entry) = inner
            .entries
            .get_mut(key)
            .filter(|entry| entry.snapshot.content_token == token)
        else {
            return Ok(false);
        };
        let area = match failure {
            ReadFailure::Earlier => {
                entry.earlier_loading = false;
                ReadArea::Earlier
            }
            ReadFailure::Coverage(revision) => {
                if entry
                    .pending
                    .as_ref()
                    .is_none_or(|pending| pending.cut.revision != revision)
                {
                    return Ok(false);
                }
                ReadArea::Coverage
            }
            ReadFailure::Descriptors(generation) => {
                if !entry.reads.locator_matches(generation) {
                    return Ok(false);
                }
                ReadArea::Descriptors
            }
        };
        if area == ReadArea::Earlier && !entry.snapshot.can_load_earlier {
            publish_read_state(entry)?;
            return Ok(false);
        }
        let message = if matches!(error, ClientError::Storage { .. }) {
            "本地对话暂时无法保存，请检查可用空间后重试。"
        } else {
            "这部分对话暂时无法读取，请重试。"
        };
        entry.read_errors.insert(area, message.into());
        publish_read_state(entry)?;
        Ok(true)
    }
    pub(crate) fn clear_content_error(
        &self,
        key: &str,
        token: &str,
        area: Option<ReadArea>,
    ) -> Result<()> {
        let mut inner = self.0.lock().unwrap();
        let Some(entry) = inner
            .entries
            .get_mut(key)
            .filter(|entry| entry.snapshot.content_token == token)
        else {
            return Ok(());
        };
        if let Some(area) = area {
            if entry.read_errors.remove(&area).is_none() {
                return Ok(());
            }
        } else {
            entry.read_errors.clear();
        }
        publish_read_state(entry)
    }
    pub(crate) fn should_retry_earlier(&self, key: &str, token: &str) -> bool {
        self.0
            .lock()
            .unwrap()
            .entries
            .get(key)
            .is_some_and(|entry| {
                entry.snapshot.content_token == token
                    && entry.read_errors.contains_key(&ReadArea::Earlier)
            })
    }
    pub(crate) fn pause_content_reads(&self, key: &str) {
        if let Some(entry) = self.0.lock().unwrap().entries.get_mut(key) {
            entry.reads.paused = true;
        }
    }
    pub(crate) fn body_access<T>(
        &self,
        key: &str,
        token: &str,
        action: impl FnOnce(&mut crate::session_content_reader::BodyReads, &[RecordVersion]) -> T,
    ) -> Option<T> {
        let mut inner = self.0.lock().unwrap();
        let entry = inner
            .entries
            .get_mut(key)
            .filter(|entry| entry.snapshot.content_token == token)?;
        Some(action(&mut entry.reads, &entry.records))
    }
    pub(crate) fn body_target(&self, key: &str, token: &str) -> Option<InstanceSnapshot> {
        self.0
            .lock()
            .unwrap()
            .entries
            .get(key)
            .filter(|entry| entry.snapshot.content_token == token)?
            .snapshot
            .target
            .clone()
    }
    pub(crate) fn publish_body(
        &self,
        key: &str,
        token: &str,
        record: RecordVersion,
    ) -> Result<bool> {
        let mut inner = self.0.lock().unwrap();
        let Some(entry) = inner
            .entries
            .get_mut(key)
            .filter(|entry| entry.snapshot.content_token == token)
        else {
            return Ok(false);
        };
        let Some(index) = entry
            .records
            .iter()
            .position(|item| item.entry_id == record.entry_id)
        else {
            return Ok(false);
        };
        if entry.records[index].complete {
            return Ok(true);
        }
        // A record the display released is kept complete for when it returns.
        if index < entry.display_start {
            entry.reads.errors_remove(&record.entry_id, record.complete);
            entry.records[index] = record;
            entry.records_revision += 1;
            return Ok(true);
        }
        content_transaction(entry, vec![record_update(&record, None)], |entry| {
            entry.reads.errors_remove(&record.entry_id, record.complete);
            entry.records[index] = record;
            entry.records_revision += 1;
        })?;
        Ok(true)
    }
    pub(crate) fn body_status(
        &self,
        key: &str,
        token: &str,
        entry_id: &str,
        loading: bool,
        error: Option<String>,
    ) -> Result<()> {
        let mut inner = self.0.lock().unwrap();
        let Some(entry) = inner
            .entries
            .get_mut(key)
            .filter(|entry| entry.snapshot.content_token == token)
        else {
            return Ok(());
        };
        // A record the display released has no place to show its reading state.
        if entry.records[..entry.display_start.min(entry.records.len())]
            .iter()
            .any(|record| record.entry_id == entry_id)
        {
            return Ok(());
        }
        publish(
            entry,
            entry.snapshot.clone(),
            SessionUpdate::Content {
                token: token.into(),
                update: ContentUpdate::EntryState {
                    entry_id: entry_id.into(),
                    loading,
                    error,
                },
            },
        )
    }
    pub fn replace(
        &self,
        key: &str,
        target: InstanceSnapshot,
        branch_changed: bool,
    ) -> Result<bool> {
        let mut inner = self.0.lock().unwrap();
        let Some(entry) = inner.entries.get(key) else {
            return Ok(false);
        };
        let result = &target.event_cursor;
        if result.instance_id != target.id
            || result.runtime_generation != target.runtime_generation
            || target.owner_host_epoch.as_deref() != Some(result.host_epoch.as_str())
        {
            return Ok(false);
        }
        if let Some(current) = &entry.snapshot.cursor {
            if current.host_epoch != result.host_epoch
                || current.instance_id != result.instance_id
                || current.runtime_generation > result.runtime_generation
            {
                return Ok(false);
            }
            if current.runtime_generation == result.runtime_generation {
                // Host appends session.navigated before returning its snapshot.
                // Its authoritative journal position orders same-domain branches;
                // equal positions are event-before-reply / duplicate receipts.
                if !branch_changed
                    || result.sequence <= current.sequence
                    || entry.snapshot.target.as_ref().is_some_and(|current| {
                        current.executor.pi_session_id != target.executor.pi_session_id
                    })
                {
                    return Ok(false);
                }
            }
        }
        inner.owner += 1;
        let owner = inner.owner;
        let entry = inner.entries.get_mut(key).unwrap();
        let mut next = entry.snapshot.clone();
        replace_snapshot(&mut next, target.clone());
        publish(entry, next, SessionUpdate::Replaced(target))?;
        entry.owner = owner;
        Ok(true)
    }
}
fn replace_snapshot(snapshot: &mut SessionSnapshot, target: InstanceSnapshot) {
    snapshot.content_token = uuid::Uuid::new_v4().to_string();
    snapshot.can_load_earlier = false;
    snapshot.terminal = terminal_lifecycle(target.lifecycle);
    snapshot.read = None;
    snapshot.cursor = Some(target.event_cursor.clone());
    snapshot.target = Some(target);
}
fn publish(entry: &mut Entry, next: SessionSnapshot, update: SessionUpdate) -> Result<()> {
    publish_with_checkpoint(entry, next, update, None, None)
}
fn publish_with_checkpoint(
    entry: &mut Entry,
    mut next: SessionSnapshot,
    update: SessionUpdate,
    replay: Option<(&Arc<Segment>, u64, &EventCursor, u64)>,
    records: Option<Vec<RecordVersion>>,
) -> Result<()> {
    next.revision = entry.snapshot.revision + 1;
    // Recovery can discover a replacement without observing its event (for
    // example generation_changed while disconnected). Keep the complete Read,
    // but grant that accepted identity change the same priority cut as receipts.
    let replacement = matches!(update, SessionUpdate::Replaced(_))
        || matches!(&update, SessionUpdate::Read(read) if entry.snapshot.target.as_ref().is_some_and(|previous|
            previous.runtime_generation != read.instance.runtime_generation
                || previous.executor.pi_session_id != read.instance.executor.pi_session_id));
    let checkpoint = matches!(update, SessionUpdate::Read(_) | SessionUpdate::Replaced(_));
    let rotate = checkpoint || matches!(update, SessionUpdate::ObservationCut(_));
    let commit = SessionCommit {
        revision: next.revision,
        update,
    };
    let segment = if rotate {
        Segment::new()
    } else {
        entry.segment.clone()
    };
    let offset = segment.append(&commit)?;
    if replacement || records.is_some() {
        install_records(entry, &next, records);
    }
    if replacement {
        if let Some(target) = &next.target {
            entry.restored_images.session_changed(target);
        }
        entry.replacement_revision = commit.revision;
    }
    if rotate {
        entry.segment.link(segment.clone());
        entry.segment = segment;
    }
    if checkpoint {
        checkpoint_at(entry, &next, offset, replay);
    }
    entry.snapshot = next;
    entry.signal.send_replace(current_signal(entry));
    Ok(())
}

fn install_records(entry: &mut Entry, next: &SessionSnapshot, records: Option<Vec<RecordVersion>>) {
    if let Some(records) = records {
        entry.records = records;
    } else if next.read.is_none() {
        entry.records.clear();
    }
    entry.display_start = latest_window_start(&entry.records);
    entry.records_revision += 1;
    let paused = entry.reads.paused;
    entry.reads = Default::default();
    entry.reads.paused = paused;
    entry.read_errors.clear();
    entry.pending = None;
    entry.coverage_running = false;
    entry.earlier_loading = false;
}
fn checkpoint_at(
    entry: &mut Entry,
    snapshot: &SessionSnapshot,
    offset: u64,
    replay: Option<(&Arc<Segment>, u64, &EventCursor, u64)>,
) {
    entry.checkpoint = snapshot.clone();
    entry.checkpoint_segment = entry.segment.clone();
    entry.checkpoint_offset = offset;
    entry.checkpoint_journal_revision = snapshot.revision;
    if let Some((segment, offset, cursor, revision)) = replay {
        entry.checkpoint_segment = segment.clone();
        entry.checkpoint_offset = offset;
        entry.checkpoint.cursor = Some(cursor.clone());
        entry.checkpoint_journal_revision = revision;
    }
}

/// The records after a same-Session read, which runs from its first record to
/// the latest one; `truncated`: older records exist before it. The held records
/// before the first one they share with it stay, so the read only adds what is
/// newer. A complete read is the whole membership by itself; one that shares no
/// held record is returned (`Err`) to be read back until it reaches them.
fn continue_records(
    held: &[RecordVersion],
    read: Vec<RecordVersion>,
    truncated: bool,
    held_has_earlier: bool,
) -> std::result::Result<(Vec<RecordVersion>, bool), Vec<RecordVersion>> {
    if !truncated || held.is_empty() {
        return Ok((read, truncated));
    }
    let shared = {
        let held_at: HashMap<&str, usize> = held
            .iter()
            .enumerate()
            .map(|(index, record)| (record.entry_id.as_str(), index))
            .collect();
        read.iter().enumerate().find_map(|(from, record)| {
            held_at
                .get(record.entry_id.as_str())
                .map(|&index| (from, index))
        })
    };
    let Some((from, index)) = shared else {
        return Err(read);
    };
    // Meeting the oldest held record, the read is the whole membership; it says
    // whether anything is older only when it reaches before that record.
    if index == 0 {
        let has_earlier = if from > 0 {
            truncated
        } else {
            held_has_earlier
        };
        return Ok((read, has_earlier));
    }
    let mut records = held[..index].to_vec();
    records.extend(read.into_iter().skip(from));
    Ok((records, held_has_earlier))
}

fn finish_checkpoint_entry(
    entry: &mut Entry,
    cut: ReadCut,
    mut records: Vec<RecordVersion>,
    has_earlier: bool,
) -> Result<()> {
    let branch_changed = {
        let membership: std::collections::HashSet<_> = records
            .iter()
            .map(|record| record.entry_id.as_str())
            .collect();
        entry
            .records
            .iter()
            .any(|old| !membership.contains(old.entry_id.as_str()))
    };
    let complete: HashMap<_, _> = entry
        .records
        .iter()
        .filter(|record| record.complete)
        .map(|record| (&record.entry_id, record))
        .collect();
    for record in &mut records {
        if let Some(previous) = complete.get(&record.entry_id) {
            *record = (*previous).clone();
        }
    }
    let mut read = cut.read;
    read.recent_history.clear();
    if branch_changed {
        read.history_truncated = has_earlier || latest_window_start(&records) > 0;
        let mut next = entry.snapshot.clone();
        next.content_token = uuid::Uuid::new_v4().to_string();
        next.read = Some(Arc::new(read.clone()));
        next.can_load_earlier = has_earlier;
        return publish_with_checkpoint(
            entry,
            next,
            SessionUpdate::Replaced(read.instance.clone()),
            Some((&cut.segment, cut.offset, &read.page.latest, cut.revision)),
            Some(records),
        );
    }
    // Leading records equal to the held ones are already on the display.
    let unchanged = entry
        .records
        .iter()
        .zip(&records)
        .take_while(|(old, new)| old.entry_id == new.entry_id && old.body == new.body)
        .count();
    // The display keeps its first record, unless more than a window of
    // records arrived at once (it moves to the latest window) or a new result
    // belongs to a call before that record (it moves back to the call). A moved
    // start hands over the whole window, so both sides start at the same record.
    let first_shown = entry
        .records
        .get(entry.display_start)
        .map(|record| record.entry_id.as_str());
    let shown_at = first_shown
        .and_then(|id| records.iter().position(|record| record.entry_id == id))
        .filter(|_| records.len() - unchanged <= DISPLAY_WINDOW);
    let display_start = match shown_at {
        Some(start) => display_boundary(&records, start, records.len()),
        None => latest_window_start(&records),
    };
    let send_from = if shown_at == Some(display_start) {
        unchanged.max(display_start)
    } else {
        display_start
    };
    let can_load_earlier = display_start > 0 || has_earlier;
    read.history_truncated = can_load_earlier;
    let mut updates = vec![ContentUpdate::CheckpointBegin {
        read: read.clone(),
        retained_through: (send_from > display_start)
            .then(|| records[send_from - 1].entry_id.clone()),
    }];
    updates.extend(
        records[send_from..]
            .iter()
            .map(|record| record_update(record, None)),
    );
    // Records shown again (the window moved back) bring their reading state.
    let sent: std::collections::HashSet<_> = records[send_from..]
        .iter()
        .map(|record| record.entry_id.as_str())
        .collect();
    updates.extend(entry.reads.states().into_iter().filter(|state| {
        matches!(state, ContentUpdate::EntryState { entry_id, .. }
            if sent.contains(entry_id.as_str()))
    }));
    updates.push(ContentUpdate::CheckpointEnd);
    let remaining_error = [ReadArea::Earlier, ReadArea::Descriptors]
        .into_iter()
        .filter(|area| has_earlier || *area != ReadArea::Earlier)
        .find_map(|area| entry.read_errors.get(&area).cloned());
    updates.push(ContentUpdate::State {
        can_load_earlier,
        loading: entry.earlier_loading,
        error: remaining_error,
    });
    content_transaction(entry, updates, |entry| {
        // A history continuation only covers the prefix that existed when it
        // was issued. New replies must be located from the latest page, even
        // if an older scan is still in flight. Keep known bodies and locations.
        if entry.records.last().map(|item| &item.entry_id)
            != records.last().map(|item| &item.entry_id)
        {
            entry.reads.reset_locator();
        }
        entry.records = records;
        entry.display_start = display_start;
        entry.records_revision += 1;
        entry.read_errors.remove(&ReadArea::Coverage);
        if !has_earlier {
            entry.read_errors.remove(&ReadArea::Earlier);
        }
        entry.snapshot.read = Some(Arc::new(read.clone()));
        entry.snapshot.can_load_earlier = has_earlier;
        entry.checkpoint = entry.snapshot.clone();
        entry.checkpoint.cursor = Some(read.page.latest);
        entry.checkpoint.revision = cut.revision;
        entry.checkpoint_offset = cut.offset;
        entry.checkpoint_journal_revision = cut.revision;
        entry.checkpoint_segment = cut.segment;
    })?;
    Ok(())
}

/// The records the display holds.
fn displayed(entry: &Entry) -> &[RecordVersion] {
    &entry.records[entry.display_start.min(entry.records.len())..]
}
/// Older records exist, held here or on the Host. The Host's are asked for
/// before the oldest held record; without one there is nothing to offer.
fn display_can_load_earlier(entry: &Entry) -> bool {
    entry.display_start > 0 || (entry.snapshot.can_load_earlier && !entry.records.is_empty())
}
fn latest_window_start(records: &[RecordVersion]) -> usize {
    display_boundary(
        records,
        records.len().saturating_sub(DISPLAY_WINDOW),
        records.len(),
    )
}
/// A display showing `records[start..end]` never starts between a tool call and
/// its results, however many records separate them: the Host pages keep such a
/// group whole, and apart the page would show a result without its call. As
/// on the Host and the page, a result belongs to the nearest earlier call with
/// its ID (IDs may repeat across turns); one without such a call stands alone.
/// Each record is looked at once; tool IDs were read when its version was made.
fn display_boundary(records: &[RecordVersion], start: usize, end: usize) -> usize {
    use std::collections::HashSet;
    /// Results in `records`, in order, that no earlier call among them answers.
    fn unanswered<'a>(records: &'a [RecordVersion], unmatched: &mut HashSet<&'a str>) {
        let mut calls = HashSet::new();
        for record in records {
            for result in &record.tools.results {
                if !calls.contains(result.as_str()) {
                    unmatched.insert(result.as_str());
                }
            }
            calls.extend(record.tools.calls.iter().map(String::as_str));
        }
    }
    let end = end.min(records.len());
    let mut start = start.min(end);
    let mut unmatched = HashSet::new();
    unanswered(&records[start..end], &mut unmatched);
    // Walking back, the first call met for a waiting result is its owner; the
    // records it brings in may wait for still earlier calls.
    for index in (0..start).rev() {
        if unmatched.is_empty() {
            break;
        }
        let record = &records[index];
        if !record
            .tools
            .calls
            .iter()
            .any(|call| unmatched.contains(call.as_str()))
        {
            continue;
        }
        for call in &record.tools.calls {
            unmatched.remove(call.as_str());
        }
        unanswered(&records[index..start], &mut unmatched);
        start = index;
    }
    start
}

fn read_error(entry: &Entry) -> Option<String> {
    [ReadArea::Earlier, ReadArea::Coverage, ReadArea::Descriptors]
        .into_iter()
        .find_map(|area| entry.read_errors.get(&area).cloned())
}
fn publish_read_state(entry: &mut Entry) -> Result<()> {
    publish(
        entry,
        entry.snapshot.clone(),
        SessionUpdate::Content {
            token: entry.snapshot.content_token.clone(),
            update: ContentUpdate::State {
                can_load_earlier: display_can_load_earlier(entry),
                loading: entry.earlier_loading,
                error: read_error(entry),
            },
        },
    )
}
fn content_states(entry: &Entry) -> Vec<ContentUpdate> {
    if entry.snapshot.target.is_none() {
        return Vec::new();
    }
    let shown: std::collections::HashSet<_> = displayed(entry)
        .iter()
        .map(|record| record.entry_id.as_str())
        .collect();
    let mut states: Vec<_> = entry
        .reads
        .states()
        .into_iter()
        .filter(|state| {
            !matches!(state, ContentUpdate::EntryState { entry_id, .. }
                if !shown.contains(entry_id.as_str()))
        })
        .collect();
    if !entry.records.is_empty() || entry.earlier_loading || !entry.read_errors.is_empty() {
        states.push(ContentUpdate::State {
            can_load_earlier: display_can_load_earlier(entry),
            loading: entry.earlier_loading,
            error: read_error(entry),
        });
    }
    states
}

fn record_update(record: &RecordVersion, before_entry_id: Option<String>) -> ContentUpdate {
    ContentUpdate::MemoryRecord {
        body: record.body.clone(),
        entry_id: record.entry_id.clone(),
        content_complete: record.complete,
        before_entry_id,
    }
}
fn content_transaction(
    entry: &mut Entry,
    updates: Vec<ContentUpdate>,
    apply: impl FnOnce(&mut Entry),
) -> Result<()> {
    let revision = entry.snapshot.revision;
    let commits: Vec<_> = updates
        .into_iter()
        .enumerate()
        .map(|(index, update)| SessionCommit {
            revision: revision + index as u64 + 1,
            update: SessionUpdate::Content {
                token: entry.snapshot.content_token.clone(),
                update,
            },
        })
        .collect();
    entry.segment.append_many(&commits)?;
    entry.snapshot.revision = commits.last().map_or(revision, |commit| commit.revision);
    apply(entry);
    entry.signal.send_replace(current_signal(entry));
    Ok(())
}
fn terminal_lifecycle(lifecycle: InstanceLifecycle) -> bool {
    matches!(
        lifecycle,
        InstanceLifecycle::Stopped | InstanceLifecycle::HostLost | InstanceLifecycle::RuntimeError
    )
}

fn current_signal(entry: &Entry) -> Signal {
    Signal {
        replacement: replacement_cut(entry),
        revision: entry.snapshot.revision,
        status: (entry.snapshot.state.clone(), entry.snapshot.message.clone()),
    }
}
fn replacement_cut(entry: &Entry) -> Option<Arc<ReplacementCut>> {
    if entry.replacement_revision == 0 {
        return None;
    }
    if let Some(cut) = entry.signal.borrow().replacement.as_ref().filter(|cut| {
        cut.revision == entry.replacement_revision
            && cut.records_revision == entry.records_revision
            && cut.snapshot.revision == entry.checkpoint.revision
    }) {
        return Some(cut.clone());
    }
    let mut snapshot = entry.checkpoint.clone();
    snapshot.state = entry.snapshot.state.clone();
    snapshot.message = entry.snapshot.message.clone();
    snapshot.can_load_earlier = display_can_load_earlier(entry);
    Some(Arc::new(ReplacementCut {
        revision: entry.replacement_revision,
        snapshot,
        segment: entry.checkpoint_segment.clone(),
        offset: entry.checkpoint_offset,
        records: displayed(entry).to_vec(),
        states: content_states(entry),
        records_revision: entry.records_revision,
        waterline: entry.snapshot.revision,
        journal_revision: entry.checkpoint_journal_revision,
    }))
}
