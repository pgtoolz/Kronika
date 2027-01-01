use kronika_archive::ArchiveProvider;
use kronika_format::{Catalog, FORMAT_VERSION, MAGIC};
use kronika_layout::{FileKind, SegmentAddress};
use sha2::{Digest as _, Sha256};
use std::{
    fs,
    os::unix::fs::{FileExt as _, symlink},
    sync::{
        Arc, Mutex,
        atomic::{AtomicUsize, Ordering},
    },
};
use tempfile::TempDir;

use super::*;

const OLD: i64 = 1_700_000_000_000_000;
const NEW: i64 = OLD + 1_000_000;

#[derive(Clone, Default)]
struct MockUpload {
    state: Arc<Mutex<MockState>>,
}

#[derive(Default)]
struct MockState {
    objects: HashMap<String, Vec<u8>>,
    attempts: Vec<i64>,
    verify_attempts: Vec<i64>,
    fail_next: HashMap<i64, usize>,
    fail_verification: HashMap<i64, usize>,
    published: Vec<ArchiveEntry>,
    publish_calls: usize,
    fail_publications: usize,
}

impl MockUpload {
    fn fail_next(&self, id: i64, count: usize) {
        self.state
            .lock()
            .expect("mock state")
            .fail_next
            .insert(id, count);
    }
    fn fail_verification(&self, id: i64, count: usize) {
        self.state
            .lock()
            .expect("mock state")
            .fail_verification
            .insert(id, count);
    }

    fn fail_publications(&self, count: usize) {
        self.state.lock().expect("mock state").fail_publications = count;
    }

    fn insert(&self, key: String, bytes: &[u8]) {
        self.state
            .lock()
            .expect("mock state")
            .objects
            .insert(key, bytes.to_vec());
    }

    fn attempts(&self) -> Vec<i64> {
        self.state.lock().expect("mock state").attempts.clone()
    }

    fn verify_attempts(&self) -> Vec<i64> {
        self.state
            .lock()
            .expect("mock state")
            .verify_attempts
            .clone()
    }

    fn publish_calls(&self) -> usize {
        self.state.lock().expect("mock state").publish_calls
    }

    fn published(&self) -> Vec<ArchiveEntry> {
        self.state.lock().expect("mock state").published.clone()
    }

    fn object(&self, key: &str) -> Option<Vec<u8>> {
        self.state
            .lock()
            .expect("mock state")
            .objects
            .get(key)
            .cloned()
    }
}

impl Upload for MockUpload {
    async fn create_only(&self, prepared: PreparedUpload) -> Result<CreateOutcome, UploadError> {
        let id = prepared.id().get();
        let key = Self::key(id);
        let mut state = self.state.lock().expect("mock state");
        state.attempts.push(id);
        if let Some(remaining) = state.fail_next.get_mut(&id)
            && *remaining > 0
        {
            *remaining -= 1;
            return Err(UploadError::Unverified);
        }
        let mut bytes = vec![0; usize::try_from(prepared.size()).expect("test file length")];
        prepared.file().read_exact_at(&mut bytes, 0)?;
        let result = match state.objects.get(&key) {
            Some(existing) if existing == &bytes => Ok(CreateOutcome::VerifiedExisting),
            Some(_) => Err(UploadError::Conflict),
            None => {
                state.objects.insert(key, bytes);
                Ok(CreateOutcome::Created)
            }
        };
        drop(state);
        result
    }

    async fn verify_entry(&self, entry: &ArchiveEntry) -> Result<bool, UploadError> {
        let mut state = self.state.lock().expect("mock state");
        state.verify_attempts.push(entry.id.get());
        if let Some(remaining) = state.fail_verification.get_mut(&entry.id.get())
            && *remaining > 0
        {
            *remaining -= 1;
            return Err(UploadError::Unverified);
        }
        let result = match state.objects.get(&Self::key(entry.id.get())) {
            Some(bytes)
                if bytes.len() as u64 == entry.size
                    && entry.sha256 == Some(Sha256::digest(bytes).into()) =>
            {
                Ok(true)
            }
            Some(_) => Err(UploadError::Conflict),
            None => Ok(false),
        };
        drop(state);
        result
    }

    fn publish(
        &mut self,
        entry: ArchiveEntry,
    ) -> std::pin::Pin<
        Box<dyn Future<Output = Result<CatalogPublishOutcome, CatalogStoreError>> + Send + '_>,
    > {
        Box::pin(async move {
            let mut state = self.state.lock().expect("mock state");
            state.publish_calls += 1;
            if state.fail_publications > 0 {
                state.fail_publications -= 1;
                return Err(kronika_archive::TransportError::Unavailable.into());
            }
            if let Some(existing) = state
                .published
                .iter()
                .find(|existing| existing.id == entry.id)
            {
                if existing == &entry {
                    return Ok(CatalogPublishOutcome::AlreadyPublished);
                }
                return Err(CatalogError::Conflict { id: entry.id }.into());
            }
            state.published.push(entry);
            drop(state);
            Ok(CatalogPublishOutcome::Published)
        })
    }
}

impl MockUpload {
    fn key(raw_id: i64) -> String {
        UploadDestination::new(
            "archive-test",
            "node-a",
            ArchiveProvider::GoogleCloudStorage,
        )
        .expect("test destination")
        .zms_key(SegmentId::new(raw_id).expect("segment id"))
        .expect("archive key")
    }
}

struct Fixture {
    root: DataRoot,
    destination: UploadDestination,
    _directory: TempDir,
}

impl Fixture {
    fn new() -> Self {
        let directory = tempfile::tempdir().expect("archive fixture");
        let root = DataRoot::open(directory.path()).expect("fixture data root");
        let destination = UploadDestination::new(
            "archive-test",
            "node-a",
            ArchiveProvider::GoogleCloudStorage,
        )
        .expect("test destination");
        Self {
            root,
            destination,
            _directory: directory,
        }
    }

    fn write_segment(&self, raw_id: i64) -> SegmentAddress {
        let address = SegmentAddress::new(SegmentId::new(raw_id).expect("segment id"))
            .expect("segment address");
        let path = self.root.diagnostic_file_path(address, FileKind::Zms);
        fs::create_dir_all(path.parent().expect("day directory")).expect("create day");
        fs::write(path, segment_bytes(raw_id)).expect("write ZMS fixture");
        address
    }

    fn remove_segment(&self, address: SegmentAddress) {
        fs::remove_file(self.root.diagnostic_file_path(address, FileKind::Zms))
            .expect("remove ZMS fixture");
    }

    fn worker(&self, transport: MockUpload) -> Worker<MockUpload> {
        Worker::new(
            self.root.clone(),
            self.destination.clone(),
            transport,
            Duration::from_millis(5),
            Duration::from_millis(5),
        )
    }

    async fn restarted_worker(&self, transport: MockUpload) -> Worker<MockUpload> {
        let mut worker = self.worker(transport);
        worker.load_journal().await;
        worker
    }

    fn key(&self, raw_id: i64) -> String {
        self.destination
            .zms_key(SegmentId::new(raw_id).expect("segment id"))
            .expect("archive key")
    }

    fn has_journal(&self) -> bool {
        self.root
            .open_archive_pending()
            .expect("open archive journal")
            .is_some()
    }
}

fn segment_bytes(raw_id: i64) -> Vec<u8> {
    let catalog = Catalog {
        entries: Vec::new(),
        min_ts: raw_id,
        max_ts: raw_id + 1,
        format_version: FORMAT_VERSION,
        window_count: 1,
    };
    let mut bytes = MAGIC.to_vec();
    bytes.extend_from_slice(&catalog.encode());
    bytes
}

async fn pending_entry(
    fixture: &Fixture,
    worker: &mut Worker<MockUpload>,
    raw_id: i64,
) -> ArchiveEntry {
    let address =
        SegmentAddress::new(SegmentId::new(raw_id).expect("segment id")).expect("segment address");
    let file = fixture.root.open_zms(address).expect("open ZMS fixture");
    let catalog = kronika_store::read_catalog(&file).expect("read ZMS catalog");
    let prepared = prepare_upload(
        SegmentId::new(raw_id).expect("segment id"),
        file,
        Duration::from_secs(1),
    )
    .await
    .expect("prepare ZMS fixture");
    let entry = prepared
        .archive_entry(None, &catalog)
        .expect("archive entry");
    worker
        .journal
        .upsert(entry.clone())
        .await
        .expect("write intent");
    entry
}

#[test]
fn disabled_configuration_starts_no_worker() {
    let fixture = Fixture::new();
    assert!(start(None, fixture.root.clone()).is_none());
    assert!(!fixture.has_journal());
}

#[tokio::test]
async fn initialization_failure_is_retried_until_upload_succeeds() {
    let fixture = Fixture::new();
    fixture.write_segment(NEW);
    let transport = MockUpload::default();
    let init_calls = Arc::new(AtomicUsize::new(0));
    let key = fixture.key(NEW);
    let task = {
        let init_calls = Arc::clone(&init_calls);
        let init_transport = transport.clone();
        tokio::spawn(run(
            fixture.root.clone(),
            fixture.destination.clone(),
            move || {
                let call = init_calls.fetch_add(1, Ordering::Relaxed);
                let transport = init_transport.clone();
                async move {
                    if call == 0 {
                        Err(UploadError::Unverified)
                    } else {
                        Ok(transport)
                    }
                }
            },
            Duration::from_millis(5),
            Duration::from_millis(5),
        ))
    };

    tokio::time::timeout(Duration::from_secs(1), async {
        while transport.object(&key).is_none() {
            tokio::time::sleep(Duration::from_millis(1)).await;
        }
    })
    .await
    .expect("initialization must be retried");
    task.abort();

    assert_eq!(init_calls.load(Ordering::Relaxed), 2);
    assert_eq!(transport.attempts(), [NEW]);
    assert!(fixture.root.diagnostic_path().exists());
}

#[tokio::test]
async fn scans_only_closed_zms_and_sends_newest_before_old_backlog() {
    let fixture = Fixture::new();
    let old = fixture.write_segment(OLD);
    let new = fixture.write_segment(NEW);
    fs::write(fixture.root.diagnostic_path().join("active.wal"), b"wal").expect("WAL fixture");
    for address in [old, new] {
        let idx = fixture.root.diagnostic_file_path(address, FileKind::Idx);
        fs::write(idx, b"index").expect("IDX fixture");
        let zms = fixture.root.diagnostic_file_path(address, FileKind::Zms);
        fs::write(zms.with_extension("zms.tmp"), b"temporary").expect("temporary fixture");
    }
    let transport = MockUpload::default();
    let mut worker = fixture.worker(transport.clone());

    worker.step().await;
    worker.step().await;
    worker.step().await;

    assert_eq!(transport.attempts(), [NEW, OLD]);
    let state = transport.state.lock().expect("mock state");
    assert_eq!(state.objects.len(), 2);
    assert!(state.objects.contains_key(&fixture.key(OLD)));
    assert!(state.objects.contains_key(&fixture.key(NEW)));
    drop(state);
}

#[tokio::test]
async fn successful_files_are_quiet_until_restart_rechecks_them() {
    let fixture = Fixture::new();
    fixture.write_segment(NEW);
    let transport = MockUpload::default();
    let mut worker = fixture.worker(transport.clone());

    worker.step().await;
    worker.step().await;
    assert_eq!(transport.attempts(), [NEW]);

    let mut restarted = fixture.restarted_worker(transport.clone()).await;
    restarted.step().await;
    restarted.step().await;
    assert_eq!(transport.attempts(), [NEW, NEW]);
    assert_eq!(
        transport.object(&fixture.key(NEW)),
        Some(segment_bytes(NEW))
    );
}

#[tokio::test]
async fn outage_rotations_deletion_and_recovery_without_restart_send_remaining_files() {
    const MIDDLE: i64 = OLD + 500_000;

    let fixture = Fixture::new();
    fixture.write_segment(OLD);
    let transport = MockUpload::default();
    transport.fail_next(OLD, usize::MAX);
    let mut worker = fixture.worker(transport.clone());

    worker.step().await;
    assert_eq!(transport.attempts(), [OLD]);

    let middle = fixture.write_segment(MIDDLE);
    transport.fail_next(MIDDLE, usize::MAX);
    tokio::time::sleep(Duration::from_millis(12)).await;
    worker.step().await;
    assert_eq!(transport.attempts(), [OLD, MIDDLE]);

    fixture.remove_segment(middle);
    fixture.write_segment(NEW);
    transport.fail_next(NEW, usize::MAX);
    tokio::time::sleep(Duration::from_millis(12)).await;
    worker.step().await;
    assert_eq!(transport.attempts(), [OLD, MIDDLE, NEW]);
    for id in [OLD, MIDDLE, NEW] {
        assert_eq!(transport.object(&fixture.key(id)), None);
    }

    for id in [OLD, MIDDLE, NEW] {
        transport.fail_next(id, 0);
    }
    let recovered_from = transport.attempts().len();
    tokio::time::sleep(Duration::from_millis(12)).await;
    worker.step().await;
    worker.step().await;

    assert_eq!(transport.attempts()[recovered_from..], [NEW, OLD]);
    assert_eq!(
        transport.object(&fixture.key(NEW)),
        Some(segment_bytes(NEW))
    );
    assert_eq!(
        transport.object(&fixture.key(OLD)),
        Some(segment_bytes(OLD))
    );
    assert_eq!(transport.object(&fixture.key(MIDDLE)), None);
    let remaining = fixture
        .root
        .scan(LayoutLimits::default())
        .expect("remaining local segments")
        .segments
        .into_iter()
        .map(|segment| segment.address.id.get())
        .collect::<Vec<_>>();
    assert_eq!(remaining, [OLD, NEW]);
}

#[tokio::test]
async fn unverified_results_back_off_then_retry_without_a_busy_loop() {
    let fixture = Fixture::new();
    fixture.write_segment(NEW);
    let transport = MockUpload::default();
    transport.fail_next(NEW, 1);
    let mut worker = fixture.worker(transport.clone());

    worker.step().await;
    worker.next_scan = Instant::now();
    worker.step().await;
    assert_eq!(
        transport.attempts(),
        [NEW],
        "retry delay must be observed after a fresh scan"
    );

    tokio::time::sleep(Duration::from_millis(12)).await;
    worker.step().await;
    assert_eq!(transport.attempts(), [NEW, NEW]);
    assert!(matches!(
        worker
            .files
            .get(&SegmentId::new(NEW).expect("id"))
            .expect("tracked")
            .status,
        FileStatus::Uploaded
    ));
}

#[tokio::test]
async fn one_snapshot_drains_backlog_and_refreshes_for_fresh_priority() {
    let fixture = Fixture::new();
    let ids = (0..8)
        .map(|offset| OLD + offset * 1_000)
        .collect::<Vec<_>>();
    for id in &ids {
        fixture.write_segment(*id);
    }
    let transport = MockUpload::default();
    let mut worker = fixture.worker(transport.clone());
    worker.scan_interval = Duration::from_mins(1);

    for _ in 0..4 {
        worker.step().await;
    }
    assert_eq!(
        transport.attempts(),
        ids.iter().rev().take(4).copied().collect::<Vec<_>>()
    );

    fixture.write_segment(NEW);
    worker.step().await;
    assert_eq!(transport.attempts().last(), Some(&ids[3]));
    assert_eq!(transport.object(&fixture.key(NEW)), None);

    worker.next_scan = Instant::now();
    worker.step().await;
    assert_eq!(transport.attempts().last(), Some(&NEW));
    assert_eq!(
        transport.object(&fixture.key(NEW)),
        Some(segment_bytes(NEW))
    );
}

#[tokio::test]
async fn newest_open_failure_uses_retry_without_blocking_an_older_file() {
    let fixture = Fixture::new();
    fixture.write_segment(OLD);
    let new = fixture.write_segment(NEW);
    let snapshot = fixture
        .root
        .scan(LayoutLimits::default())
        .expect("metadata snapshot");
    let new_path = fixture.root.diagnostic_file_path(new, FileKind::Zms);
    fs::remove_file(&new_path).expect("remove newest ZMS");
    fs::create_dir(&new_path).expect("replace newest ZMS with a directory");

    let transport = MockUpload::default();
    let mut worker = fixture.worker(transport.clone());
    worker.segments = snapshot.segments;
    worker.next_scan = Instant::now() + Duration::from_mins(1);

    worker.step().await;
    assert!(transport.attempts().is_empty());
    assert!(matches!(
        worker.files.get(&new.id).expect("newest file retry").status,
        FileStatus::Retry { failures: 1, .. }
    ));

    worker.step().await;
    assert_eq!(transport.attempts(), [OLD]);
    assert_eq!(
        transport.object(&fixture.key(OLD)),
        Some(segment_bytes(OLD))
    );
}

#[tokio::test]
async fn disappeared_files_are_pruned_and_do_not_block_survivors() {
    let fixture = Fixture::new();
    fixture.write_segment(OLD);
    let new = fixture.write_segment(NEW);
    let transport = MockUpload::default();
    transport.fail_next(NEW, 1);
    let mut worker = fixture.worker(transport.clone());
    worker.step().await;

    fixture.remove_segment(new);
    tokio::time::sleep(Duration::from_millis(12)).await;

    worker.step().await;

    assert_eq!(transport.attempts(), [NEW, OLD]);
    assert!(!worker.files.contains_key(&new.id));
    assert_eq!(
        transport.object(&fixture.key(OLD)),
        Some(segment_bytes(OLD))
    );
}

#[tokio::test]
async fn conflicts_are_not_overwritten_or_retried_for_the_same_identity() {
    let fixture = Fixture::new();
    fixture.write_segment(NEW);
    let key = fixture.key(NEW);
    let transport = MockUpload::default();
    transport.insert(key.clone(), b"other-bytes");
    let mut worker = fixture.worker(transport.clone());

    worker.step().await;
    worker.next_scan = Instant::now();
    worker.step().await;

    assert_eq!(transport.attempts(), [NEW]);
    assert_eq!(transport.object(&key), Some(b"other-bytes".to_vec()));
    assert!(matches!(
        worker
            .files
            .get(&SegmentId::new(NEW).expect("id"))
            .expect("tracked")
            .status,
        FileStatus::Conflict
    ));
    assert!(transport.published().is_empty());
}

#[tokio::test]
async fn restart_verifies_unconfirmed_remote_bytes_after_local_rotation() {
    let fixture = Fixture::new();
    let address = fixture.write_segment(OLD);
    let transport = MockUpload::default();
    let mut crashed = fixture.worker(transport.clone());
    pending_entry(&fixture, &mut crashed, OLD).await;
    transport.insert(fixture.key(OLD), &segment_bytes(OLD));
    fixture.remove_segment(address);
    drop(crashed);

    let mut restarted = fixture.restarted_worker(transport.clone()).await;
    restarted.step().await;

    assert_eq!(transport.verify_attempts(), [OLD]);
    assert_eq!(transport.attempts(), Vec::<i64>::new());
    assert_eq!(transport.published().len(), 1);
    assert_eq!(transport.published()[0].id.get(), OLD);
    assert!(transport.published()[0].confirmed_at.is_some());
    assert!(!fixture.has_journal());
}

#[tokio::test]
async fn failure_after_confirmation_is_published_after_restart_without_local_zms() {
    let fixture = Fixture::new();
    let address = fixture.write_segment(NEW);
    let transport = MockUpload::default();
    transport.fail_publications(1);
    let mut crashed = fixture.worker(transport.clone());

    crashed.step().await;
    assert!(transport.object(&fixture.key(NEW)).is_some());
    assert!(transport.published().is_empty());
    assert!(fixture.has_journal());
    assert!(crashed.journal.entries()[0].confirmed_at.is_some());
    fixture.remove_segment(address);
    drop(crashed);

    let mut restarted = fixture.restarted_worker(transport.clone()).await;
    restarted.step().await;

    assert_eq!(transport.verify_attempts(), Vec::<i64>::new());
    assert_eq!(transport.published().len(), 1);
    assert_eq!(transport.published()[0].id.get(), NEW);
    assert!(!fixture.has_journal());
}

#[tokio::test]
async fn missing_or_conflicting_unconfirmed_objects_are_never_published() {
    let fixture = Fixture::new();
    fixture.write_segment(OLD);
    fixture.write_segment(NEW);
    let transport = MockUpload::default();
    transport.insert(fixture.key(NEW), b"different remote bytes");
    let mut worker = fixture.restarted_worker(transport.clone()).await;
    pending_entry(&fixture, &mut worker, OLD).await;
    pending_entry(&fixture, &mut worker, NEW).await;

    assert!(worker.recover_next().await);
    assert!(worker.recover_next().await);
    assert!(!worker.recover_next().await);

    assert_eq!(transport.verify_attempts(), [NEW, OLD]);
    assert!(transport.published().is_empty());
    assert!(!fixture.has_journal());
    assert!(worker.journal_resolved.is_empty());
}

#[tokio::test]
async fn index_backoff_does_not_delay_new_uploads_and_recovers_later() {
    let fixture = Fixture::new();
    fixture.write_segment(OLD);
    fixture.write_segment(NEW);
    let transport = MockUpload::default();
    transport.fail_publications(usize::MAX);
    let mut worker = fixture.worker(transport.clone());
    worker.retry_base = Duration::from_mins(1);

    worker.step().await;
    worker.step().await;

    assert_eq!(transport.attempts(), [NEW, OLD]);
    assert!(transport.object(&fixture.key(NEW)).is_some());
    assert!(transport.object(&fixture.key(OLD)).is_some());
    assert_eq!(transport.publish_calls(), 1);
    assert_eq!(worker.journal.entries().len(), 2);

    transport.fail_publications(0);
    worker.index_not_before = Instant::now();
    worker.step().await;
    worker.step().await;

    assert_eq!(transport.published().len(), 2);
    assert!(!fixture.has_journal());
}

#[tokio::test]
async fn corrupt_or_oversized_journal_does_not_stop_new_delivery() {
    for contents in [b"not json".to_vec(), vec![b'x'; 1024 * 1024 + 1]] {
        let fixture = Fixture::new();
        if contents.len() <= 1024 * 1024 {
            fixture
                .root
                .replace_archive_pending(&contents)
                .expect("write corrupt journal");
        } else {
            fs::write(
                fixture.root.diagnostic_path().join("archive.pending"),
                &contents,
            )
            .expect("write oversized journal");
        }
        fixture.write_segment(NEW);
        let transport = MockUpload::default();
        let mut worker = fixture.restarted_worker(transport.clone()).await;

        worker.step().await;

        assert_eq!(transport.attempts(), [NEW]);
        assert_eq!(transport.published().len(), 1);
    }
}

#[tokio::test]
async fn journal_from_another_destination_is_not_replayed() {
    let fixture = Fixture::new();
    fixture.write_segment(OLD);
    let transport = MockUpload::default();
    let mut old_worker = fixture.worker(transport.clone());
    pending_entry(&fixture, &mut old_worker, OLD).await;
    transport.insert(fixture.key(OLD), &segment_bytes(OLD));
    drop(old_worker);

    let mut changed = fixture.worker(transport.clone());
    changed.destination = UploadDestination::new(
        "archive-test",
        "another-node",
        ArchiveProvider::GoogleCloudStorage,
    )
    .expect("changed destination");
    changed.load_journal().await;
    changed.recover_next().await;

    assert!(changed.journal.entries().is_empty());
    assert!(transport.published().is_empty());
    assert!(!fixture.has_journal());
}

#[tokio::test]
async fn confirmed_journal_entry_survives_local_recheck_and_remote_conflict() {
    let fixture = Fixture::new();
    fixture.write_segment(OLD);
    let transport = MockUpload::default();
    transport.insert(fixture.key(OLD), b"conflicting remote bytes");
    let mut worker = fixture.worker(transport.clone());
    let mut confirmed = pending_entry(&fixture, &mut worker, OLD).await;
    confirmed.confirmed_at = Some(123_456);
    worker
        .journal
        .upsert(confirmed.clone())
        .await
        .expect("confirm intent");
    let mut downgraded = confirmed.clone();
    downgraded.confirmed_at = None;
    downgraded.min_ts -= 1;
    worker
        .journal
        .upsert(downgraded)
        .await
        .expect("confirmed entry is immutable");
    worker.index_not_before = Instant::now() + Duration::from_mins(1);

    worker.step().await;

    assert!(transport.attempts().is_empty());
    assert!(transport.verify_attempts().is_empty());
    assert!(transport.published().is_empty());
    assert_eq!(worker.journal.entry(confirmed.id), Some(&confirmed));
}

#[tokio::test]
async fn failed_confirmation_write_during_index_backoff_delays_repeated_get() {
    let fixture = Fixture::new();
    fixture.write_segment(OLD);
    let transport = MockUpload::default();
    transport.insert(fixture.key(OLD), &segment_bytes(OLD));
    let mut worker = fixture.worker(transport.clone());
    pending_entry(&fixture, &mut worker, OLD).await;
    worker.index_not_before = Instant::now() + Duration::from_mins(1);
    symlink(
        "do-not-follow",
        fixture.root.diagnostic_path().join("archive.pending.tmp"),
    )
    .expect("break journal temporary");

    assert!(worker.recover_next().await);

    assert_eq!(transport.verify_attempts(), [OLD]);
    assert_eq!(worker.journal.entries()[0].confirmed_at, None);
    assert_eq!(worker.recovery_failures, 1);
    assert!(worker.recovery_not_before > Instant::now());
    assert!(!worker.recover_next().await);
    assert_eq!(transport.verify_attempts(), [OLD]);
}

#[tokio::test]
async fn undurable_upload_with_failed_index_is_retried_not_marked_uploaded() {
    let fixture = Fixture::new();
    fixture.write_segment(OLD);
    let transport = MockUpload::default();
    transport.fail_publications(1);
    let mut worker = fixture.worker(transport.clone());
    let temporary = fixture.root.diagnostic_path().join("archive.pending.tmp");
    symlink("do-not-follow", &temporary).expect("break journal temporary");

    worker.step().await;

    assert!(matches!(
        worker
            .files
            .get(&SegmentId::new(OLD).expect("id"))
            .expect("tracked")
            .status,
        FileStatus::Retry { failures: 1, .. }
    ));
    assert!(worker.journal.entries().is_empty());
    worker.step().await;
    assert_eq!(transport.attempts(), [OLD], "local retry must back off");

    fs::remove_file(temporary).expect("repair journal temporary");
    tokio::time::sleep(Duration::from_millis(12)).await;
    worker.step().await;

    assert_eq!(transport.attempts(), [OLD, OLD]);
    assert_eq!(transport.published().len(), 1);
    assert!(matches!(
        worker
            .files
            .get(&SegmentId::new(OLD).expect("id"))
            .expect("tracked")
            .status,
        FileStatus::Uploaded
    ));
    assert!(!fixture.has_journal());
}

#[tokio::test]
async fn permanently_unverified_recovery_does_not_block_the_next_entry() {
    let fixture = Fixture::new();
    fixture.write_segment(OLD);
    fixture.write_segment(NEW);
    let transport = MockUpload::default();
    transport.insert(fixture.key(OLD), &segment_bytes(OLD));
    transport.insert(fixture.key(NEW), &segment_bytes(NEW));
    transport.fail_verification(OLD, usize::MAX);
    let mut worker = fixture.worker(transport.clone());
    pending_entry(&fixture, &mut worker, NEW).await;
    pending_entry(&fixture, &mut worker, OLD).await;
    let journal_path = fixture.root.diagnostic_path().join("archive.pending");
    let disk_before = fs::read(&journal_path).expect("read journal");

    assert!(worker.recover_next().await);

    assert_eq!(worker.journal.entries()[0].id.get(), NEW);
    assert_eq!(
        fs::read(&journal_path).expect("read unchanged journal"),
        disk_before,
        "in-memory defer must not rewrite the journal"
    );
    tokio::time::sleep(Duration::from_millis(12)).await;
    assert!(worker.recover_next().await);

    assert_eq!(transport.verify_attempts(), [OLD, NEW]);
    assert_eq!(
        transport
            .published()
            .iter()
            .map(|entry| entry.id.get())
            .collect::<Vec<_>>(),
        [NEW]
    );
    assert_eq!(worker.journal.entries()[0].id.get(), OLD);
    assert!(worker.journal_resolved.is_empty());
}
