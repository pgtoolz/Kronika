//! Upload closed segments newest first, then retry pending catalog updates.

use std::{
    collections::{HashMap, HashSet},
    fs::File,
    io::ErrorKind,
    time::Duration,
};

use crate::{
    clock::unix_now_us,
    logging::{LogLevel, field, log_event},
};
use kronika_archive::{
    ArchiveClient, ArchiveEntry, CatalogError, CatalogPublishOutcome, CatalogStoreError,
    CatalogWriter, CreateOutcome, DecodeLimits, PreparedUpload, UploadDestination, UploadError,
    prepare_upload,
};
use kronika_layout::{
    DataRoot, FileIdentity, LayoutError, LayoutLimits, SegmentArtifacts, SegmentId,
};
use tokio::{task::JoinHandle, time::Instant};

use super::journal::PendingJournal;

const SCAN_INTERVAL: Duration = Duration::from_secs(30);
const RETRY_BASE: Duration = Duration::from_secs(30);
const MAX_RETRY_DELAY: Duration = Duration::from_mins(15);
const INIT_TIMEOUT: Duration = Duration::from_secs(10);
const ATTEMPT_TIMEOUT: Duration = Duration::from_secs(30);

#[derive(Debug)]
pub(crate) struct ArchiveWorker {
    task: JoinHandle<()>,
}

impl Drop for ArchiveWorker {
    fn drop(&mut self) {
        self.task.abort();
    }
}

pub(crate) fn start(
    destination: Option<UploadDestination>,
    root: DataRoot,
) -> Option<ArchiveWorker> {
    let destination = destination?;
    let init_destination = destination.clone();
    let task = tokio::spawn(run(
        root,
        destination,
        move || {
            let destination = init_destination.clone();
            async move {
                let client = ArchiveClient::connect(&destination, ATTEMPT_TIMEOUT).await?;
                Ok(CatalogWriter::new(client, DecodeLimits::default()))
            }
        },
        SCAN_INTERVAL,
        RETRY_BASE,
    ));
    Some(ArchiveWorker { task })
}

trait Upload: Send + Sync + 'static {
    async fn create_only(&self, prepared: PreparedUpload) -> Result<CreateOutcome, UploadError>;
    async fn verify_entry(&self, entry: &ArchiveEntry) -> Result<bool, UploadError>;
    fn publish(
        &mut self,
        entry: ArchiveEntry,
    ) -> std::pin::Pin<
        Box<dyn Future<Output = Result<CatalogPublishOutcome, CatalogStoreError>> + Send + '_>,
    >;
}

impl Upload for CatalogWriter {
    async fn create_only(&self, prepared: PreparedUpload) -> Result<CreateOutcome, UploadError> {
        self.client().create_prepared(prepared).await
    }

    async fn verify_entry(&self, entry: &ArchiveEntry) -> Result<bool, UploadError> {
        self.client().verify_entry(entry).await
    }

    fn publish(
        &mut self,
        entry: ArchiveEntry,
    ) -> std::pin::Pin<
        Box<dyn Future<Output = Result<CatalogPublishOutcome, CatalogStoreError>> + Send + '_>,
    > {
        Box::pin(Self::publish(self, entry))
    }
}

async fn run<T, F, Fut>(
    root: DataRoot,
    destination: UploadDestination,
    mut init: F,
    scan_interval: Duration,
    retry_base: Duration,
) where
    T: Upload,
    F: FnMut() -> Fut + Send,
    Fut: Future<Output = Result<T, UploadError>> + Send,
{
    let provider = destination.provider_name();
    let transport = loop {
        if let Ok(Ok(transport)) = tokio::time::timeout(INIT_TIMEOUT, init()).await {
            break transport;
        }
        log_event(
            LogLevel::Warn,
            "archive_retry",
            &[
                field("provider", provider),
                field("reason", "init"),
                field("retry_ms", scan_interval.as_millis()),
            ],
        );
        tokio::time::sleep(scan_interval).await;
    };
    log_event(
        LogLevel::Info,
        "archive_started",
        &[field("provider", provider)],
    );
    let mut worker = Worker::new(root, destination, transport, scan_interval, retry_base);
    worker.load_journal().await;
    worker.run().await;
}

struct Worker<T> {
    root: DataRoot,
    destination: UploadDestination,
    transport: T,
    files: HashMap<SegmentId, TrackedFile>,
    segments: Vec<SegmentArtifacts>,
    next_scan: Instant,
    scan_interval: Duration,
    retry_base: Duration,
    journal: PendingJournal,
    journal_resolved: HashSet<SegmentId>,
    index_failures: u32,
    index_not_before: Instant,
    recovery_failures: u32,
    recovery_not_before: Instant,
}

#[derive(Debug)]
struct TrackedFile {
    identity: FileIdentity,
    status: FileStatus,
}

#[derive(Debug)]
enum FileStatus {
    Uploaded,
    Conflict,
    Retry { failures: u32, not_before: Instant },
}
enum IndexOutcome {
    Published,
    Deferred,
    Conflict,
}

impl<T: Upload> Worker<T> {
    fn new(
        root: DataRoot,
        destination: UploadDestination,
        transport: T,
        scan_interval: Duration,
        retry_base: Duration,
    ) -> Self {
        let journal = PendingJournal::empty(root.clone(), destination.journal_binding());
        Self {
            root,
            destination,
            transport,
            files: HashMap::new(),
            scan_interval,
            segments: Vec::new(),
            next_scan: Instant::now(),
            retry_base,
            journal,
            journal_resolved: HashSet::new(),
            index_failures: 0,
            index_not_before: Instant::now(),
            recovery_failures: 0,
            recovery_not_before: Instant::now(),
        }
    }

    async fn load_journal(&mut self) {
        if let Ok(journal) =
            PendingJournal::load(self.root.clone(), self.destination.journal_binding()).await
        {
            self.journal = journal;
        } else {
            self.journal =
                PendingJournal::empty(self.root.clone(), self.destination.journal_binding());
            Self::degraded("journal_load");
        }
    }

    #[allow(clippy::infinite_loop, reason = "worker stops when dropped")]
    async fn run(mut self) {
        loop {
            let delay = self.step().await;
            tokio::time::sleep(delay).await;
        }
    }

    async fn step(&mut self) -> Duration {
        self.refresh().await;
        if let Some(segment) = self.next_segment() {
            self.process(segment).await;
            return Duration::ZERO;
        }
        if self.recover_next().await {
            return Duration::ZERO;
        }
        self.next_scan.saturating_duration_since(Instant::now())
    }

    async fn refresh(&mut self) {
        if self.next_scan > Instant::now() {
            return;
        }
        let root = self.root.clone();
        let scanned = tokio::task::spawn_blocking(move || {
            root.scan(LayoutLimits::default())
                .map(|snapshot| snapshot.segments)
        })
        .await;
        match scanned {
            Ok(Ok(segments)) => {
                self.files.retain(|id, tracked| {
                    segments
                        .binary_search_by_key(id, |segment| segment.address.id)
                        .is_ok_and(|index| segments[index].zms_identity == tracked.identity)
                });
                self.segments = segments;
            }
            _ => log_event(
                LogLevel::Warn,
                "archive_retry",
                &[
                    field("reason", "scan"),
                    field("retry_ms", self.scan_interval.as_millis()),
                ],
            ),
        }
        self.next_scan = Instant::now() + self.scan_interval;
    }

    fn next_segment(&mut self) -> Option<SegmentArtifacts> {
        let now = Instant::now();
        while let Some(segment) = self.segments.pop() {
            let eligible = self.files.get(&segment.address.id).is_none_or(|tracked| {
                matches!(
                    tracked.status,
                    FileStatus::Retry { not_before, .. } if not_before <= now
                )
            });
            if eligible {
                return Some(segment);
            }
        }
        None
    }

    async fn process(&mut self, segment: SegmentArtifacts) {
        let id = segment.address.id;
        if let Some(confirmed) = self
            .journal
            .entry(id)
            .filter(|entry| entry.confirmed_at.is_some())
            .cloned()
        {
            let status = match self.publish_confirmed(confirmed).await {
                IndexOutcome::Conflict => FileStatus::Conflict,
                IndexOutcome::Published | IndexOutcome::Deferred => FileStatus::Uploaded,
            };
            self.track(&segment, status);
            return;
        }
        let root = self.root.clone();
        let opened = tokio::task::spawn_blocking(move || open_segment(&root, segment))
            .await
            .unwrap_or(OpenOutcome::Failure);
        let file = match opened {
            OpenOutcome::File(file) => file,
            OpenOutcome::Missing | OpenOutcome::Changed => {
                self.files.remove(&id);
                return;
            }
            OpenOutcome::Failure => {
                self.retry(segment, "local");
                return;
            }
        };

        let catalog = tokio::task::spawn_blocking(move || {
            kronika_store::read_catalog(&file)
                .map(|catalog| (file, catalog))
                .map_err(|_error| UploadError::Unverified)
        })
        .await
        .map_err(|_error| UploadError::Unverified)
        .and_then(|result| result);
        let Ok((file, catalog)) = catalog else {
            self.retry(segment, "metadata");
            return;
        };
        let Ok(prepared) = prepare_upload(id, file, ATTEMPT_TIMEOUT).await else {
            self.retry(segment, "prepare");
            return;
        };
        let Ok(entry) = prepared.archive_entry(None, &catalog) else {
            self.retry(segment, "metadata");
            return;
        };
        self.journal_resolved.remove(&id);
        if self.journal.upsert(entry.clone()).await.is_err() {
            Self::degraded("journal_write");
        }

        match self.transport.create_only(prepared).await {
            Ok(outcome) => self.finish_upload(segment, entry, outcome).await,
            Err(UploadError::Conflict) => {
                self.track(&segment, FileStatus::Conflict);
                log_event(
                    LogLevel::Warn,
                    "archive_conflict",
                    &[field("segment_id", id.get())],
                );
                self.resolve_intent(id).await;
            }
            Err(UploadError::Unverified) => self.retry(segment, "unverified"),
        }
    }

    async fn finish_upload(
        &mut self,
        segment: SegmentArtifacts,
        entry: ArchiveEntry,
        outcome: CreateOutcome,
    ) {
        let id = segment.address.id;
        log_event(
            LogLevel::Info,
            "archive_uploaded",
            &[
                field("segment_id", id.get()),
                field(
                    "outcome",
                    match outcome {
                        CreateOutcome::Created => "created",
                        CreateOutcome::VerifiedExisting => "verified_existing",
                    },
                ),
            ],
        );
        let Some(confirmed_at) = Self::confirmation_time() else {
            if self.journal.entry(id).is_some() {
                self.track(&segment, FileStatus::Uploaded);
            } else {
                self.retry(segment, "journal");
            }
            return;
        };
        let mut confirmed = entry;
        confirmed.confirmed_at = Some(confirmed_at);
        if self.journal.upsert(confirmed.clone()).await.is_err() {
            Self::degraded("journal_confirm");
        }
        match self.publish_confirmed(confirmed).await {
            IndexOutcome::Published => self.track(&segment, FileStatus::Uploaded),
            IndexOutcome::Conflict => self.track(&segment, FileStatus::Conflict),
            IndexOutcome::Deferred if self.journal.entry(id).is_some() => {
                self.track(&segment, FileStatus::Uploaded);
            }
            IndexOutcome::Deferred => self.retry(segment, "journal"),
        }
    }

    async fn recover_next(&mut self) -> bool {
        let now = Instant::now();
        let Some(entry) = self
            .journal
            .entries()
            .iter()
            .find(|entry| {
                !self.journal_resolved.contains(&entry.id)
                    && if entry.confirmed_at.is_some() {
                        self.index_not_before <= now
                    } else {
                        self.recovery_not_before <= now
                    }
            })
            .cloned()
        else {
            return false;
        };

        if entry.confirmed_at.is_some() {
            self.publish_confirmed(entry).await;
            return true;
        }
        match self.transport.verify_entry(&entry).await {
            Ok(true) => {
                let Some(confirmed_at) = Self::confirmation_time() else {
                    self.journal.defer(entry.id);
                    self.schedule_recovery_retry();
                    return true;
                };
                let mut confirmed = entry;
                confirmed.confirmed_at = Some(confirmed_at);
                if self.journal.upsert(confirmed.clone()).await.is_err() {
                    Self::degraded("journal_confirm");
                    self.journal.defer(confirmed.id);
                    self.schedule_recovery_retry();
                    return true;
                }
                self.recovery_failures = 0;
                self.recovery_not_before = Instant::now();
                self.publish_confirmed(confirmed).await;
            }
            Ok(false) => {
                self.recovery_failures = 0;
                log_event(
                    LogLevel::Warn,
                    "archive_recovery_missing",
                    &[field("segment_id", entry.id.get())],
                );
                self.resolve_intent(entry.id).await;
            }
            Err(UploadError::Conflict) => {
                self.recovery_failures = 0;
                log_event(
                    LogLevel::Warn,
                    "archive_conflict",
                    &[field("segment_id", entry.id.get())],
                );
                self.resolve_intent(entry.id).await;
            }
            Err(UploadError::Unverified) => {
                self.journal.defer(entry.id);
                let delay = self.schedule_recovery_retry();
                log_event(
                    LogLevel::Warn,
                    "archive_retry",
                    &[
                        field("segment_id", entry.id.get()),
                        field("reason", "recovery"),
                        field("retry_ms", delay.as_millis()),
                    ],
                );
            }
        }
        true
    }

    async fn publish_confirmed(&mut self, entry: ArchiveEntry) -> IndexOutcome {
        if self.journal_resolved.contains(&entry.id) || self.index_not_before > Instant::now() {
            return IndexOutcome::Deferred;
        }
        match self.transport.publish(entry.clone()).await {
            Ok(_) => {
                self.index_failures = 0;
                self.index_not_before = Instant::now();
                if self.journal.remove(entry.id).await.is_err() {
                    Self::degraded("journal_remove");
                    self.schedule_index_retry();
                }
                IndexOutcome::Published
            }
            Err(CatalogStoreError::Catalog(CatalogError::Conflict { .. })) => {
                log_event(
                    LogLevel::Warn,
                    "archive_index_conflict",
                    &[field("segment_id", entry.id.get())],
                );
                self.resolve_intent(entry.id).await;
                IndexOutcome::Conflict
            }
            Err(_) => {
                let delay = self.schedule_index_retry();
                log_event(
                    LogLevel::Warn,
                    "archive_index_degraded",
                    &[
                        field("segment_id", entry.id.get()),
                        field("reason", "publish"),
                        field("retry_ms", delay.as_millis()),
                    ],
                );
                IndexOutcome::Deferred
            }
        }
    }

    async fn resolve_intent(&mut self, id: SegmentId) {
        if self.journal.remove(id).await.is_err() {
            self.journal_resolved.insert(id);
            Self::degraded("journal_remove");
        } else {
            self.journal_resolved.remove(&id);
        }
    }

    fn confirmation_time() -> Option<i64> {
        unix_now_us().map_or_else(
            |_| {
                Self::degraded("clock");
                None
            },
            Some,
        )
    }

    fn degraded(reason: &'static str) {
        log_event(
            LogLevel::Warn,
            "archive_index_degraded",
            &[field("reason", reason)],
        );
    }

    fn schedule_index_retry(&mut self) -> Duration {
        self.index_failures = self.index_failures.saturating_add(1);
        let delay = self.retry_delay(self.index_failures);
        self.index_not_before = Instant::now() + delay;
        delay
    }

    fn schedule_recovery_retry(&mut self) -> Duration {
        self.recovery_failures = self.recovery_failures.saturating_add(1);
        let delay = self.retry_delay(self.recovery_failures);
        self.recovery_not_before = Instant::now() + delay;
        delay
    }

    fn retry(&mut self, segment: SegmentArtifacts, reason: &'static str) {
        let id = segment.address.id;
        let (failures, retry_delay) = self.schedule_retry(segment);
        log_event(
            LogLevel::Warn,
            "archive_retry",
            &[
                field("segment_id", id.get()),
                field("reason", reason),
                field("retry_ms", retry_delay.as_millis()),
                field("attempt", failures),
            ],
        );
    }

    fn track(&mut self, segment: &SegmentArtifacts, status: FileStatus) {
        self.files.insert(
            segment.address.id,
            TrackedFile {
                identity: segment.zms_identity,
                status,
            },
        );
    }

    fn schedule_retry(&mut self, segment: SegmentArtifacts) -> (u32, Duration) {
        let failures = self
            .files
            .get(&segment.address.id)
            .map_or(0, |tracked| match tracked.status {
                FileStatus::Retry { failures, .. } => failures,
                FileStatus::Uploaded | FileStatus::Conflict => 0,
            })
            .saturating_add(1);
        let retry_delay = self.retry_delay(failures);
        self.track(
            &segment,
            FileStatus::Retry {
                failures,
                not_before: Instant::now() + retry_delay,
            },
        );
        (failures, retry_delay)
    }

    fn retry_delay(&self, failures: u32) -> Duration {
        let factor = 1_u32 << failures.saturating_sub(1).min(5);
        self.retry_base
            .checked_mul(factor)
            .unwrap_or(MAX_RETRY_DELAY)
            .min(MAX_RETRY_DELAY)
    }
}

enum OpenOutcome {
    File(File),
    Missing,
    Changed,
    Failure,
}

fn open_segment(root: &DataRoot, segment: SegmentArtifacts) -> OpenOutcome {
    let file = match root.open_zms(segment.address) {
        Ok(file) => file,
        Err(LayoutError::Io(error)) if error.kind() == ErrorKind::NotFound => {
            return OpenOutcome::Missing;
        }
        Err(_) => return OpenOutcome::Failure,
    };
    match FileIdentity::from_file(&file) {
        Ok(identity) if identity == segment.zms_identity => OpenOutcome::File(file),
        Ok(_) => OpenOutcome::Changed,
        Err(_) => OpenOutcome::Failure,
    }
}

#[cfg(test)]
mod tests;
