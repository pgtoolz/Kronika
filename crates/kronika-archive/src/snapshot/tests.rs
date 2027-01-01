use std::{
    collections::VecDeque,
    sync::{Mutex, MutexGuard},
    time::Duration,
};

use crate::{ArchiveProvider, ArchiveSection, ListEntry, ListPage, PAGE_ENTRIES};

use tokio::sync::Notify;

use super::*;

const DAY_START: i64 = 86_400_000_000 * 20_000;

#[derive(Debug)]
struct GetError {
    key: String,
    error: TransportError,
}

#[derive(Debug)]
struct GetCall {
    key: String,
    version: Option<ObjectVersion>,
}

#[derive(Debug)]
struct WriteCall {
    key: String,
    expected: Option<ObjectVersion>,
}

#[derive(Debug)]
struct WriteError {
    key: String,
    error: TransportError,
    commit: bool,
}

#[derive(Debug, Clone)]
struct RangeCall {
    key: String,
    object_len: u64,
    range: std::ops::Range<u64>,
    expected: ObjectVersion,
}

#[derive(Debug)]
struct RangeError {
    key: String,
    error: TransportError,
}

#[derive(Debug, Default)]
struct FakeState {
    objects: HashMap<String, VersionedBytes>,
    gets: Vec<GetCall>,
    writes: Vec<WriteCall>,
    get_errors: VecDeque<GetError>,
    write_errors: VecDeque<WriteError>,
    next_version: u64,
    list_pages: VecDeque<Result<ListPage, TransportError>>,
    list_calls: Vec<Option<String>>,
    range_calls: Vec<RangeCall>,
    range_errors: VecDeque<RangeError>,
    competing_head: Option<VersionedBytes>,
}

#[derive(Debug, Default)]
struct Fake {
    state: Mutex<FakeState>,
    head_write_started: Option<Arc<Notify>>,
    head_write_release: Option<Arc<Notify>>,
}

impl Fake {
    fn state(&self) -> MutexGuard<'_, FakeState> {
        self.state.lock().expect("fake lock")
    }

    fn install(&self, key: String, bytes: Vec<u8>) {
        let mut state = self.state();
        state.next_version += 1;
        let version = ObjectVersion(format!("v{}", state.next_version));
        state.objects.insert(key, VersionedBytes { bytes, version });
    }

    fn fail_get(&self, key: &str, error: TransportError) {
        self.state().get_errors.push_back(GetError {
            key: key.to_owned(),
            error,
        });
    }

    fn install_zms(&self, key: String, bytes: Vec<u8>, version: ObjectVersion) {
        self.state()
            .objects
            .insert(key, VersionedBytes { bytes, version });
    }

    fn push_list_page(&self, page: ListPage) {
        self.state().list_pages.push_back(Ok(page));
    }

    fn fail_list_page(&self, error: TransportError) {
        self.state().list_pages.push_back(Err(error));
    }

    fn fail_range(&self, key: &str, error: TransportError) {
        self.state().range_errors.push_back(RangeError {
            key: key.to_owned(),
            error,
        });
    }

    fn fail_write(&self, key: &str, error: TransportError, commit: bool) {
        self.state().write_errors.push_back(WriteError {
            key: key.to_owned(),
            error,
            commit,
        });
    }

    fn get_count(&self, key: &str) -> usize {
        self.state()
            .gets
            .iter()
            .filter(|call| call.key == key)
            .count()
    }

    fn write_count(&self, key: &str) -> usize {
        self.state()
            .writes
            .iter()
            .filter(|call| call.key == key)
            .count()
    }

    fn range_count(&self, key: &str) -> usize {
        self.state()
            .range_calls
            .iter()
            .filter(|call| call.key == key)
            .count()
    }

    fn head_bytes(&self) -> Vec<u8> {
        self.state().objects[HEAD_KEY].bytes.clone()
    }
}

#[allow(
    clippy::manual_async_fn,
    reason = "the explicit Send bound mirrors the private IndexIO contract"
)]
impl IndexIO for Fake {
    fn get(
        &self,
        key: &str,
        max_bytes: usize,
        if_none_match: Option<&ObjectVersion>,
    ) -> impl Future<Output = Result<GetOutcome, TransportError>> + Send {
        async move {
            let mut state = self.state();
            state.gets.push(GetCall {
                key: key.to_owned(),
                version: if_none_match.cloned(),
            });
            let injected = state
                .get_errors
                .iter()
                .position(|failure| failure.key == key)
                .and_then(|index| state.get_errors.remove(index));
            if let Some(failure) = injected {
                return Err(failure.error);
            }

            let object = state
                .objects
                .get(key)
                .cloned()
                .ok_or(TransportError::NotFound)?;
            drop(state);
            if object.bytes.len() > max_bytes {
                return Err(TransportError::SizeLimit);
            }
            if if_none_match == Some(&object.version) {
                return Ok(GetOutcome::NotModified);
            }
            Ok(GetOutcome::Object(object))
        }
    }

    fn put(
        &self,
        key: &str,
        bytes: Vec<u8>,
        expected_version: Option<&ObjectVersion>,
    ) -> impl Future<Output = Result<ObjectVersion, TransportError>> + Send {
        async move {
            if key == HEAD_KEY {
                if let Some(started) = &self.head_write_started {
                    started.notify_one();
                }
                if let Some(release) = &self.head_write_release {
                    release.notified().await;
                }
            }
            let mut state = self.state();
            state.writes.push(WriteCall {
                key: key.to_owned(),
                expected: expected_version.cloned(),
            });
            let injected = state
                .write_errors
                .iter()
                .position(|failure| failure.key == key)
                .and_then(|index| state.write_errors.remove(index));
            if let Some(failure) = injected {
                if failure.commit {
                    state.next_version += 1;
                    let version = ObjectVersion(format!("v{}", state.next_version));
                    state
                        .objects
                        .insert(key.to_owned(), VersionedBytes { bytes, version });
                }
                return Err(failure.error);
            }
            if key == HEAD_KEY
                && let Some(competing) = state.competing_head.take()
            {
                state.objects.insert(key.to_owned(), competing);
            }

            match (state.objects.get(key), expected_version) {
                (Some(current), Some(expected)) if &current.version != expected => {
                    return Err(TransportError::PreconditionFailed);
                }
                (Some(_), None) | (None, Some(_)) => {
                    return Err(TransportError::PreconditionFailed);
                }
                _ => {}
            }
            state.next_version += 1;
            let version = ObjectVersion(format!("v{}", state.next_version));
            state.objects.insert(
                key.to_owned(),
                VersionedBytes {
                    bytes,
                    version: version.clone(),
                },
            );
            drop(state);
            Ok(version)
        }
    }
}

#[allow(
    clippy::manual_async_fn,
    reason = "the explicit Send bound mirrors the private RebuildIO contract"
)]
impl RebuildIO for Fake {
    fn list_page(
        &self,
        continuation: Option<&str>,
    ) -> impl Future<Output = Result<ListPage, TransportError>> + Send {
        async move {
            let mut state = self.state();
            state.list_calls.push(continuation.map(str::to_owned));
            state
                .list_pages
                .pop_front()
                .unwrap_or(Err(TransportError::InvalidResponse))
        }
    }

    fn get_range(
        &self,
        key: &str,
        object_len: u64,
        range: std::ops::Range<u64>,
        expected_version: &ObjectVersion,
    ) -> impl Future<Output = Result<VersionedBytes, TransportError>> + Send {
        async move {
            let mut state = self.state();
            state.range_calls.push(RangeCall {
                key: key.to_owned(),
                object_len,
                range: range.clone(),
                expected: expected_version.clone(),
            });
            let injected = state
                .range_errors
                .iter()
                .position(|failure| failure.key == key)
                .and_then(|index| state.range_errors.remove(index));
            if let Some(failure) = injected {
                return Err(failure.error);
            }
            let object = state
                .objects
                .get(key)
                .cloned()
                .ok_or(TransportError::NotFound)?;
            if object.version != *expected_version {
                return Err(TransportError::PreconditionFailed);
            }
            drop(state);

            if object.bytes.len() as u64 != object_len
                || range.start >= range.end
                || range.end > object_len
            {
                return Err(TransportError::InvalidRange);
            }
            let start = usize::try_from(range.start).expect("fixture range start");
            let end = usize::try_from(range.end).expect("fixture range end");
            Ok(VersionedBytes {
                bytes: object.bytes[start..end].to_vec(),
                version: object.version,
            })
        }
    }
}

fn entry(index: i64) -> ArchiveEntry {
    let id = DAY_START + index;
    ArchiveEntry {
        id: SegmentId::new(id).expect("segment ID"),
        min_ts: id - 10,
        max_ts: id + 10,
        size: 128,
        sha256: Some([7; 32]),
        confirmed_at: Some(123_456),
        type_ids: vec![1, 2],
        sections: [
            ArchiveSection {
                type_id: 1,
                rows: 1,
                len: 1,
            },
            ArchiveSection {
                type_id: 2,
                rows: 1,
                len: 1,
            },
        ]
        .into_iter()
        .collect(),
    }
}

fn seed_catalog(io: &Fake, entries: &[ArchiveEntry]) {
    let mut catalog = ArchiveCatalog::new();
    let mut pages = Vec::new();
    for entry in entries {
        if let Some(page) = catalog
            .add(entry.clone())
            .expect("valid fixture")
            .and_then(|update| update.page)
        {
            pages.push((page.key(), page.bytes));
        }
    }
    for (key, bytes) in pages {
        io.install(key, bytes);
    }
    io.install(
        HEAD_KEY.to_owned(),
        catalog.encode_head().expect("encode fixture"),
    );
}

fn remote_catalog(io: &Fake) -> ArchiveCatalog {
    let (head, pages) = {
        let state = io.state();
        let head = state.objects[HEAD_KEY].bytes.clone();
        let decoded = CatalogHead::decode(&head, DecodeLimits::default()).expect("remote head");
        let pages = decoded
            .pages()
            .iter()
            .map(|page| state.objects[&page.key()].bytes.clone())
            .collect::<Vec<_>>();
        drop(state);

        (head, pages)
    };
    let pages = pages.iter().map(Vec::as_slice).collect::<Vec<_>>();
    ArchiveCatalog::decode(&head, &pages, DecodeLimits::default()).expect("remote catalog")
}

fn remote_entry_count(io: &Fake) -> usize {
    remote_catalog(io).entries().count()
}

async fn publish_entry(
    io: &Fake,
    cache: &mut SnapshotCache,
    had_head: &mut bool,
    entry: ArchiveEntry,
) -> Result<CatalogPublishOutcome, CatalogStoreError> {
    publish(io, cache, had_head, DecodeLimits::default(), entry).await
}

fn test_destination() -> UploadDestination {
    UploadDestination::new("bucket", "source", ArchiveProvider::GoogleCloudStorage)
        .expect("test destination")
}

fn known_listed(destination: &UploadDestination, entry: &ArchiveEntry, version: &str) -> ListEntry {
    ListEntry {
        key: destination.zms_key(entry.id).expect("canonical key"),
        size: entry.size,
        version: ObjectVersion(version.to_owned()),
    }
}

fn live_zms(
    io: &Fake,
    destination: &UploadDestination,
    raw_id: i64,
    bytes: Vec<u8>,
    version: &str,
) -> ListEntry {
    let id = SegmentId::new(raw_id).expect("segment ID");
    let key = destination.zms_key(id).expect("canonical key");
    let version = ObjectVersion(version.to_owned());
    let size = bytes.len() as u64;
    io.install_zms(key.clone(), bytes, version.clone());
    ListEntry { key, size, version }
}

fn list_page(entries: Vec<ListEntry>, next_token: Option<&str>) -> ListPage {
    ListPage {
        entries,
        next_token: next_token.map(str::to_owned),
    }
}

async fn rebuild_archive(
    io: &Fake,
    cache: &mut SnapshotCache,
    had_head: &mut bool,
) -> Result<RebuildReport, CatalogStoreError> {
    rebuild(
        io,
        &test_destination(),
        cache,
        had_head,
        DecodeLimits::default(),
    )
    .await
}

#[tokio::test]
async fn first_head_repeat_and_conflicting_hash_are_idempotent_and_safe() {
    let io = Fake::default();
    let mut cache = SnapshotCache::default();
    let mut had_head = false;
    let original = entry(0);

    assert_eq!(
        publish_entry(&io, &mut cache, &mut had_head, original.clone())
            .await
            .expect("first publication"),
        CatalogPublishOutcome::Published
    );
    let first_head = io.head_bytes();
    assert_eq!(io.write_count(HEAD_KEY), 1);
    assert!(io.state().writes[0].expected.is_none());

    assert_eq!(
        publish_entry(&io, &mut cache, &mut had_head, original.clone())
            .await
            .expect("idempotent retry"),
        CatalogPublishOutcome::AlreadyPublished
    );
    assert_eq!(io.write_count(HEAD_KEY), 1);
    assert!(
        io.state()
            .gets
            .iter()
            .rev()
            .find(|call| call.key == HEAD_KEY)
            .expect("repeat head GET")
            .version
            .is_some(),
        "repeat uses a conditional head GET"
    );
    assert_eq!(io.head_bytes(), first_head);

    let mut conflicting = original;
    conflicting.sha256 = Some([8; 32]);
    assert!(matches!(
        publish_entry(&io, &mut cache, &mut had_head, conflicting).await,
        Err(CatalogStoreError::Catalog(CatalogError::Conflict { .. }))
    ));
    assert_eq!(io.head_bytes(), first_head);
}

#[tokio::test]
async fn lost_head_response_is_confirmed_by_rereading() {
    let io = Fake::default();
    io.fail_write(HEAD_KEY, TransportError::Unavailable, true);
    let mut cache = SnapshotCache::default();
    let mut had_head = false;

    assert_eq!(
        publish_entry(&io, &mut cache, &mut had_head, entry(0))
            .await
            .expect("stored head is discovered"),
        CatalogPublishOutcome::AlreadyPublished
    );
    assert_eq!(io.write_count(HEAD_KEY), 1);
    assert_eq!(remote_entry_count(&io), 1);
}

#[tokio::test]
async fn denied_first_head_is_reader_error_but_writer_uses_create_only() {
    let reader_io = Fake::default();
    reader_io.fail_get(HEAD_KEY, TransportError::AccessDenied);
    assert!(matches!(
        load_snapshot(&reader_io, None, DecodeLimits::default(), HeadRead::Refresh).await,
        Err(CatalogStoreError::Transport(TransportError::AccessDenied))
    ));
    assert_eq!(reader_io.write_count(HEAD_KEY), 0);

    let writer_io = Fake::default();
    writer_io.fail_get(HEAD_KEY, TransportError::AccessDenied);
    let mut cache = SnapshotCache::default();
    let mut had_head = false;
    assert_eq!(
        publish_entry(&writer_io, &mut cache, &mut had_head, entry(0))
            .await
            .expect("create-only does not require reading an absent head"),
        CatalogPublishOutcome::Published
    );
    assert_eq!(remote_entry_count(&writer_io), 1);
    assert_eq!(writer_io.write_count(HEAD_KEY), 1);
    assert!(writer_io.state().writes[0].expected.is_none());
}

#[tokio::test]
async fn denied_existing_head_is_reread_after_create_only_conflict() {
    let io = Fake::default();
    seed_catalog(&io, &[entry(0)]);
    io.fail_get(HEAD_KEY, TransportError::AccessDenied);
    let mut cache = SnapshotCache::default();
    let mut had_head = false;

    assert_eq!(
        publish_entry(&io, &mut cache, &mut had_head, entry(1))
            .await
            .expect("existing head is reread and merged"),
        CatalogPublishOutcome::Published
    );
    assert_eq!(remote_entry_count(&io), 2);
    let state = io.state();
    let head_writes = state
        .writes
        .iter()
        .filter(|call| call.key == HEAD_KEY)
        .collect::<Vec<_>>();
    assert_eq!(head_writes.len(), 2);
    assert!(head_writes[0].expected.is_none());
    assert!(head_writes[1].expected.is_some());
    drop(state);
}

#[tokio::test]
async fn page_access_denied_never_enters_unknown_head_fallback() {
    let io = Fake::default();
    let entries = (0..i64::try_from(PAGE_ENTRIES).expect("page size"))
        .map(entry)
        .collect::<Vec<_>>();
    seed_catalog(&io, &entries);
    let before = io.head_bytes();
    let page_key = io
        .state()
        .objects
        .keys()
        .find(|key| key.starts_with("_index/pages/"))
        .expect("sealed page")
        .clone();
    io.fail_get(&page_key, TransportError::AccessDenied);
    let mut cache = SnapshotCache::default();
    let mut had_head = false;

    assert!(matches!(
        publish_entry(
            &io,
            &mut cache,
            &mut had_head,
            entry(i64::try_from(PAGE_ENTRIES).expect("page size")),
        )
        .await,
        Err(CatalogStoreError::Transport(TransportError::AccessDenied))
    ));
    assert_eq!(io.head_bytes(), before);
    assert_eq!(io.write_count(HEAD_KEY), 0);
}

#[tokio::test]
async fn known_missing_head_is_not_recreated() {
    let io = Fake::default();
    let mut cache = SnapshotCache::default();
    let mut had_head = false;
    publish_entry(&io, &mut cache, &mut had_head, entry(0))
        .await
        .expect("initial head");
    io.state().objects.remove(HEAD_KEY);

    assert!(matches!(
        publish_entry(&io, &mut cache, &mut had_head, entry(1)).await,
        Err(CatalogStoreError::Transport(TransportError::NotFound))
    ));
    assert_eq!(io.write_count(HEAD_KEY), 1);
}

#[tokio::test]
async fn new_catalog_uses_configured_decode_limits() {
    let io = Fake::default();
    let limits = DecodeLimits {
        max_decompressed_bytes: 1,
        ..DecodeLimits::default()
    };
    let mut cache = SnapshotCache::default();
    let mut had_head = false;

    assert!(matches!(
        publish(&io, &mut cache, &mut had_head, limits, entry(0)).await,
        Err(CatalogStoreError::Catalog(CatalogError::SizeLimit {
            object: "head",
            ..
        }))
    ));
    assert_eq!(io.write_count(HEAD_KEY), 0);
}

#[tokio::test]
async fn failure_between_page_and_head_reuses_only_identical_page_bytes() {
    let io = Fake::default();
    let entries = (0..i64::try_from(PAGE_ENTRIES - 1).expect("page size"))
        .map(entry)
        .collect::<Vec<_>>();
    seed_catalog(&io, &entries);
    io.fail_write(HEAD_KEY, TransportError::Unavailable, false);
    let mut cache = SnapshotCache::default();
    let mut had_head = false;
    let last = entry(i64::try_from(PAGE_ENTRIES - 1).expect("page size"));

    assert_eq!(
        publish_entry(&io, &mut cache, &mut had_head, last)
            .await
            .expect("page survives and head retries"),
        CatalogPublishOutcome::Published
    );
    assert_eq!(remote_entry_count(&io), PAGE_ENTRIES);
    let page_key = io
        .state()
        .objects
        .keys()
        .find(|key| key.starts_with("_index/pages/"))
        .expect("sealed page")
        .clone();
    assert_eq!(io.write_count(&page_key), 2, "second create is create-only");
    assert!(io.get_count(&page_key) >= 1, "existing page was verified");
    assert_eq!(io.write_count(HEAD_KEY), 2);
}

#[tokio::test]
async fn mismatched_existing_page_is_a_conflict_and_preserves_head() {
    let io = Fake::default();
    let entries = (0..i64::try_from(PAGE_ENTRIES - 1).expect("page size"))
        .map(entry)
        .collect::<Vec<_>>();
    seed_catalog(&io, &entries);
    let before = io.head_bytes();
    let last = entry(i64::try_from(PAGE_ENTRIES - 1).expect("page size"));
    let mut catalog = ArchiveCatalog::new();
    for entry in entries {
        catalog.add(entry).expect("valid fixture");
    }
    let page = catalog
        .add(last.clone())
        .expect("valid addition")
        .and_then(|update| update.page)
        .expect("closed page");
    io.install(page.key(), b"different page bytes".to_vec());
    let mut cache = SnapshotCache::default();
    let mut had_head = false;

    assert!(matches!(
        publish_entry(&io, &mut cache, &mut had_head, last).await,
        Err(CatalogStoreError::Catalog(CatalogError::Conflict { .. }))
    ));
    assert_eq!(io.head_bytes(), before);
    assert_eq!(io.write_count(HEAD_KEY), 0);
    assert!(cache.state.is_none());
}

#[tokio::test]
async fn access_denied_never_overwrites_an_existing_head() {
    let io = Fake::default();
    seed_catalog(&io, &[entry(0)]);
    let before = io.head_bytes();
    for _ in 0..MAX_PUBLISH_ATTEMPTS {
        io.fail_write(HEAD_KEY, TransportError::AccessDenied, false);
    }
    let mut cache = SnapshotCache::default();
    let mut had_head = false;

    assert!(matches!(
        publish_entry(&io, &mut cache, &mut had_head, entry(1)).await,
        Err(CatalogStoreError::Transport(TransportError::AccessDenied))
    ));
    assert_eq!(io.head_bytes(), before);
    assert_eq!(io.write_count(HEAD_KEY), MAX_PUBLISH_ATTEMPTS);
    assert!(
        io.state()
            .writes
            .iter()
            .filter(|call| call.key == HEAD_KEY)
            .all(|call| call.expected.is_some())
    );
}

#[tokio::test]
async fn reader_distinguishes_missing_from_empty_and_reuses_pages() {
    let io = Fake::default();
    let state = load_snapshot(&io, None, DecodeLimits::default(), HeadRead::Refresh)
        .await
        .expect("missing head");
    assert!(matches!(state, CachedState::Missing));

    seed_catalog(&io, &[]);
    let state = load_snapshot(&io, None, DecodeLimits::default(), HeadRead::Refresh)
        .await
        .expect("empty existing head");
    let CachedState::Present(empty) = state else {
        panic!("existing empty head must be present");
    };
    assert_eq!(empty.catalog.entries().count(), 0);

    let entries = (0..i64::try_from(PAGE_ENTRIES).expect("page size"))
        .map(entry)
        .collect::<Vec<_>>();
    seed_catalog(&io, &entries);
    let page_key = io
        .state()
        .objects
        .keys()
        .find(|key| key.starts_with("_index/pages/"))
        .expect("page")
        .clone();
    let previous = Some(CachedState::Present(empty));
    let state = load_snapshot(&io, previous, DecodeLimits::default(), HeadRead::Refresh)
        .await
        .expect("load one page");
    assert_eq!(io.get_count(&page_key), 1);

    let state = load_snapshot(&io, Some(state), DecodeLimits::default(), HeadRead::Refresh)
        .await
        .expect("304 keeps snapshot");
    assert_eq!(io.get_count(&page_key), 1);

    let mut with_tail = entries;
    with_tail.push(entry(i64::try_from(PAGE_ENTRIES).expect("page size")));
    seed_catalog(&io, &with_tail);
    let state = load_snapshot(&io, Some(state), DecodeLimits::default(), HeadRead::Refresh)
        .await
        .expect("changed head reuses page");
    assert_eq!(io.get_count(&page_key), 1, "unchanged page was not fetched");
    let CachedState::Present(with_tail_snapshot) = state else {
        panic!("changed head must produce a snapshot");
    };
    assert_eq!(
        with_tail_snapshot.catalog.entries().count(),
        PAGE_ENTRIES + 1
    );

    io.install(page_key.clone(), b"corrupt".to_vec());
    assert!(matches!(
        load_snapshot(&io, None, DecodeLimits::default(), HeadRead::Rebuild).await,
        Err(CatalogStoreError::Catalog(CatalogError::InvalidFormat(_)))
    ));
}

#[tokio::test]
async fn aggregate_page_limit_stops_before_fetching_remaining_pages() {
    let io = Fake::default();
    let entries = (0..i64::try_from(PAGE_ENTRIES * 2).expect("two pages"))
        .map(entry)
        .collect::<Vec<_>>();
    seed_catalog(&io, &entries);
    let limits = DecodeLimits {
        max_total_page_bytes: 1,
        ..DecodeLimits::default()
    };

    assert!(matches!(
        load_snapshot(&io, None, limits, HeadRead::Refresh).await,
        Err(CatalogStoreError::Catalog(CatalogError::SizeLimit {
            object: "all pages",
            ..
        }))
    ));
    assert_eq!(
        io.state()
            .gets
            .iter()
            .filter(|call| call.key.starts_with("_index/pages/"))
            .count(),
        1,
        "the second page is not fetched after the aggregate limit fails"
    );
}

#[tokio::test]
async fn cancelled_publication_drops_the_speculative_cache() {
    let mut io = Fake::default();
    let started = Arc::new(Notify::new());
    let release = Arc::new(Notify::new());
    io.head_write_started = Some(Arc::clone(&started));
    io.head_write_release = Some(Arc::clone(&release));
    let mut cache = SnapshotCache::default();
    let mut had_head = false;

    {
        let attempt = publish_entry(&io, &mut cache, &mut had_head, entry(0));
        tokio::pin!(attempt);
        tokio::select! {
            () = started.notified() => {}
            result = &mut attempt => panic!("gated write unexpectedly completed: {result:?}"),
        }
    }
    assert!(cache.state.is_none(), "cancelled entry is not cached");
    io.head_write_started = None;
    io.head_write_release = None;
    release.notify_waiters();
    assert_eq!(
        tokio::time::timeout(
            Duration::from_secs(1),
            publish_entry(&io, &mut cache, &mut had_head, entry(0)),
        )
        .await
        .expect("retry completes")
        .expect("retry publishes"),
        CatalogPublishOutcome::Published
    );
    assert_eq!(remote_entry_count(&io), 1);
}

#[tokio::test]
async fn rebuild_recovers_zms_only_archive_with_two_pinned_ranges() {
    let io = Fake::default();
    let destination = test_destination();
    let newer_id = DAY_START + 20;
    let older_id = DAY_START - 20;
    let newer = live_zms(
        &io,
        &destination,
        newer_id,
        crate::test_support::zms(newer_id, b"newer"),
        "newer-v1",
    );
    let older = live_zms(
        &io,
        &destination,
        older_id,
        crate::test_support::zms(older_id, b"older"),
        "older-v1",
    );
    io.push_list_page(list_page(vec![newer.clone()], Some("next")));
    io.push_list_page(list_page(vec![newer.clone(), older.clone()], None));
    let mut cache = SnapshotCache::default();
    let mut had_head = false;

    let report = rebuild_archive(&io, &mut cache, &mut had_head)
        .await
        .expect("recover live ZMS");
    assert_eq!(report.listed, 2);
    assert_eq!(report.added, 2);
    assert!(report.published);
    assert_eq!(io.write_count(HEAD_KEY), 1);
    assert_eq!(io.state().list_calls, vec![None, Some("next".to_owned())]);
    let catalog = remote_catalog(&io);
    let entries = catalog.entries().collect::<Vec<_>>();
    assert_eq!(
        entries
            .iter()
            .map(|entry| entry.id.get())
            .collect::<Vec<_>>(),
        [newer_id, older_id]
    );
    for entry in entries {
        assert_eq!(entry.sha256, None);
        assert_eq!(entry.confirmed_at, None);
        assert_eq!(entry.type_ids, [1_006_001]);
    }
    for listed in [&newer, &older] {
        assert_eq!(io.range_count(&listed.key), 2);
        let state = io.state();

        let calls = state
            .range_calls
            .iter()
            .filter(|call| call.key == listed.key)
            .cloned()
            .collect::<Vec<_>>();
        drop(state);
        assert_eq!(calls[0].range, listed.size - 8..listed.size);
        assert_eq!(calls[1].range.end, listed.size - 8);
        assert!(calls.iter().all(|call| call.expected == listed.version));
        assert!(calls.iter().all(|call| call.object_len == listed.size));
    }
    assert!(
        io.state()
            .gets
            .iter()
            .all(|call| call.key == HEAD_KEY || call.key.starts_with("_index/pages/")),
        "rebuild must not issue a full ZMS GET"
    );

    io.push_list_page(list_page(vec![newer, older], None));
    let before_head_writes = io.write_count(HEAD_KEY);
    let before_ranges = io.state().range_calls.len();
    let unchanged = rebuild_archive(&io, &mut cache, &mut had_head)
        .await
        .expect("idempotent rebuild");
    assert!(!unchanged.published);
    assert_eq!(unchanged.added, 0);
    assert_eq!(io.write_count(HEAD_KEY), before_head_writes);
    assert_eq!(io.state().range_calls.len(), before_ranges);
}

#[tokio::test]
async fn rebuild_late_backfill_preserves_known_history_and_skips_its_ranges() {
    let io = Fake::default();
    let known = entry(100);
    seed_catalog(&io, std::slice::from_ref(&known));
    let destination = test_destination();
    let known_live = known_listed(&destination, &known, "known-v1");
    let backfill_id = DAY_START - 100;
    let backfill = live_zms(
        &io,
        &destination,
        backfill_id,
        crate::test_support::zms(backfill_id, b"late"),
        "backfill-v1",
    );
    io.push_list_page(list_page(vec![known_live.clone(), backfill.clone()], None));
    let mut cache = SnapshotCache::default();
    let mut had_head = false;

    let report = rebuild_archive(&io, &mut cache, &mut had_head)
        .await
        .expect("append late backfill");
    assert_eq!(report.added, 1);
    assert_eq!(report.restored, 0);
    let catalog = remote_catalog(&io);
    let entries = catalog.entries().collect::<Vec<_>>();
    assert_eq!(entries[0].id, known.id);
    assert_eq!(entries[0].sha256, known.sha256);
    assert_eq!(entries[0].confirmed_at, known.confirmed_at);
    assert_eq!(entries[1].id.get(), backfill_id);
    assert_eq!(entries[1].sha256, None);
    assert_eq!(io.range_count(&known_live.key), 0);
    assert_eq!(io.range_count(&backfill.key), 2);
}

#[tokio::test]
async fn rebuild_marks_lifecycle_absence_and_clears_it_on_return() {
    let io = Fake::default();
    let retained = entry(0);
    let disappeared = entry(1);
    seed_catalog(&io, &[retained.clone(), disappeared.clone()]);
    let destination = test_destination();
    let retained_live = known_listed(&destination, &retained, "retained-v1");
    let returned_live = known_listed(&destination, &disappeared, "returned-v1");
    let mut cache = SnapshotCache::default();
    let mut had_head = false;

    io.push_list_page(list_page(vec![retained_live.clone()], None));
    let missing = rebuild_archive(&io, &mut cache, &mut had_head)
        .await
        .expect("mark observed absence");
    assert_eq!(missing.marked_missing, 1);
    assert_eq!(missing.observed_missing, 1);
    assert!(remote_catalog(&io).is_observed_missing(disappeared.id));
    let missing_catalog = remote_catalog(&io);
    let selected = missing_catalog.select(.., crate::Predecessor::None);
    assert!(selected.iter().any(|entry| entry.id == disappeared.id));
    assert_eq!(
        remote_catalog(&io)
            .entries()
            .find(|entry| entry.id == disappeared.id)
            .and_then(|entry| entry.sha256),
        disappeared.sha256
    );

    io.push_list_page(list_page(vec![retained_live.clone()], None));
    let head_writes = io.write_count(HEAD_KEY);
    let repeated = rebuild_archive(&io, &mut cache, &mut had_head)
        .await
        .expect("unchanged absence");
    assert!(!repeated.published);
    assert_eq!(repeated.marked_missing, 0);
    assert_eq!(io.write_count(HEAD_KEY), head_writes);

    io.push_list_page(list_page(vec![retained_live, returned_live], None));
    let returned = rebuild_archive(&io, &mut cache, &mut had_head)
        .await
        .expect("clear observed absence on return");
    assert_eq!(returned.restored, 1);
    assert_eq!(returned.observed_missing, 0);
    assert!(!remote_catalog(&io).is_observed_missing(disappeared.id));
    assert_eq!(io.state().range_calls.len(), 0);
}

#[tokio::test]
async fn rebuild_list_failures_and_token_cycles_publish_nothing() {
    let io = Fake::default();
    let known = entry(0);
    seed_catalog(&io, std::slice::from_ref(&known));
    let destination = test_destination();
    let listed = known_listed(&destination, &known, "known-v1");
    let original_head = io.head_bytes();
    let mut cache = SnapshotCache::default();
    let mut had_head = false;

    io.push_list_page(list_page(vec![listed], Some("unfinished")));
    io.fail_list_page(TransportError::Unavailable);
    assert!(matches!(
        rebuild_archive(&io, &mut cache, &mut had_head).await,
        Err(CatalogStoreError::Transport(TransportError::Unavailable))
    ));
    assert_eq!(io.head_bytes(), original_head);
    assert_eq!(io.write_count(HEAD_KEY), 0);
    assert_eq!(io.state().range_calls.len(), 0);

    let io = Fake::default();
    let mut cache = SnapshotCache::default();
    let mut had_head = false;
    io.push_list_page(list_page(Vec::new(), Some("cycle")));
    io.push_list_page(list_page(Vec::new(), Some("cycle")));
    assert!(matches!(
        rebuild_archive(&io, &mut cache, &mut had_head).await,
        Err(CatalogStoreError::Transport(
            TransportError::InvalidResponse
        ))
    ));
    assert_eq!(io.write_count(HEAD_KEY), 0);
    assert!(!io.state().objects.contains_key(HEAD_KEY));
}

#[tokio::test]
async fn rebuild_range_cold_and_corruption_preserve_the_verified_head() {
    for corruption in [None, Some(false), Some(true)] {
        let io = Fake::default();
        let known = entry(0);
        seed_catalog(&io, std::slice::from_ref(&known));
        let original_head = io.head_bytes();
        let destination = test_destination();
        let known_live = known_listed(&destination, &known, "known-v1");
        let raw_id = DAY_START + 50;
        let mut bytes = crate::test_support::zms(raw_id, b"payload");
        if let Some(invalid_layout) = corruption {
            let tail_at = bytes.len() - kronika_format::TAIL_INDEX_LEN;
            let tail =
                kronika_format::TailIndex::decode(bytes[tail_at..].try_into().expect("tail bytes"))
                    .expect("tail index");
            let catalog_at = tail_at - tail.catalog_len as usize;
            if invalid_layout {
                let mut catalog = kronika_format::Catalog::decode(&bytes[catalog_at..tail_at])
                    .expect("fixture catalog");
                catalog.entries[0].offset = u64::MAX;
                let encoded = catalog.encode();
                bytes.splice(catalog_at.., encoded);
            } else {
                bytes[catalog_at + 8] ^= 1;
            }
        }
        let unknown = live_zms(&io, &destination, raw_id, bytes, "unknown-v1");
        if corruption.is_none() {
            io.fail_range(&unknown.key, TransportError::Cold);
        }
        io.push_list_page(list_page(vec![known_live, unknown.clone()], None));
        let mut cache = SnapshotCache::default();
        let mut had_head = false;

        let error = rebuild_archive(&io, &mut cache, &mut had_head)
            .await
            .expect_err("cold or corrupt ZMS must abort rebuild");
        if corruption.is_none() {
            assert!(matches!(
                error,
                CatalogStoreError::Transport(TransportError::Cold)
            ));
        } else {
            assert!(matches!(
                error,
                CatalogStoreError::Transport(TransportError::InvalidResponse)
            ));
        }
        assert_eq!(io.head_bytes(), original_head);
        assert_eq!(io.write_count(HEAD_KEY), 0);
        assert_eq!(remote_catalog(&io).entries().count(), 1);
        let expected_ranges = if corruption.is_none() { 1 } else { 2 };
        assert_eq!(io.range_count(&unknown.key), expected_ranges);
    }
}

#[tokio::test]
async fn rebuild_denied_head_and_oversized_catalog_are_not_absence() {
    let io = Fake::default();
    io.fail_get(HEAD_KEY, TransportError::AccessDenied);
    let mut cache = SnapshotCache::default();
    let mut had_head = false;
    assert!(matches!(
        rebuild_archive(&io, &mut cache, &mut had_head).await,
        Err(CatalogStoreError::Transport(TransportError::AccessDenied))
    ));
    assert!(io.state().list_calls.is_empty());
    assert_eq!(io.write_count(HEAD_KEY), 0);

    let io = Fake::default();
    let destination = test_destination();
    let raw_id = DAY_START + 75;
    let mut bytes = crate::test_support::zms(raw_id, b"payload");
    let tail_at = bytes.len() - kronika_format::TAIL_INDEX_LEN;
    bytes[tail_at..tail_at + 4].copy_from_slice(&(64 * 1024 * 1024 + 1_u32).to_le_bytes());
    let unknown = live_zms(&io, &destination, raw_id, bytes, "unknown-v1");
    io.push_list_page(list_page(vec![unknown.clone()], None));
    let mut cache = SnapshotCache::default();
    let mut had_head = false;
    assert!(matches!(
        rebuild_archive(&io, &mut cache, &mut had_head).await,
        Err(CatalogStoreError::Transport(TransportError::SizeLimit))
    ));
    assert_eq!(io.range_count(&unknown.key), 1);
    assert_eq!(io.write_count(HEAD_KEY), 0);
}

#[tokio::test]
async fn rebuild_head_conflict_preserves_the_competing_update_and_retries() {
    let io = Fake::default();
    let original = entry(0);
    seed_catalog(&io, std::slice::from_ref(&original));
    let destination = test_destination();
    let original_live = known_listed(&destination, &original, "original-v1");
    let raw_id = DAY_START + 50;
    let unknown = live_zms(
        &io,
        &destination,
        raw_id,
        crate::test_support::zms(raw_id, b"payload"),
        "unknown-v1",
    );
    let competing_entry = entry(2);
    let mut competing = ArchiveCatalog::new();
    competing.add(original.clone()).expect("original entry");
    competing
        .add(competing_entry.clone())
        .expect("competing entry");
    io.state().competing_head = Some(VersionedBytes {
        bytes: competing.encode_head().expect("competing head"),
        version: ObjectVersion("competing-head".to_owned()),
    });
    io.push_list_page(list_page(
        vec![original_live.clone(), unknown.clone()],
        None,
    ));
    let mut cache = SnapshotCache::default();
    let mut had_head = false;

    assert!(matches!(
        rebuild_archive(&io, &mut cache, &mut had_head).await,
        Err(CatalogStoreError::RebuildConflict)
    ));
    let after_conflict = remote_catalog(&io);
    assert_eq!(after_conflict.entries().count(), 2);
    assert!(
        after_conflict
            .entries()
            .any(|entry| entry.id == competing_entry.id)
    );
    assert!(
        !after_conflict
            .entries()
            .any(|entry| entry.id.get() == raw_id)
    );

    let competing_live = known_listed(&destination, &competing_entry, "competing-v1");
    io.push_list_page(list_page(
        vec![
            original_live.clone(),
            competing_live.clone(),
            unknown.clone(),
        ],
        None,
    ));
    let retry = rebuild_archive(&io, &mut cache, &mut had_head)
        .await
        .expect("retry from competing head");
    assert_eq!(retry.added, 1);
    let after_retry = remote_catalog(&io);
    assert_eq!(after_retry.entries().count(), 3);
    assert!(
        after_retry
            .entries()
            .any(|entry| entry.id == competing_entry.id)
    );
    assert!(after_retry.entries().any(|entry| entry.id.get() == raw_id));
    assert_eq!(io.range_count(&original_live.key), 0);
    assert_eq!(io.range_count(&competing_live.key), 0);
    assert_eq!(io.range_count(&unknown.key), 4);
}

#[tokio::test]
async fn rebuild_batches_page_creation_and_reuses_pages_for_availability() {
    let io = Fake::default();
    let destination = test_destination();
    let mut live = Vec::with_capacity(PAGE_ENTRIES);
    for index in 0..PAGE_ENTRIES {
        let raw_id = DAY_START + i64::try_from(index).expect("page index");
        live.push(live_zms(
            &io,
            &destination,
            raw_id,
            crate::test_support::zms(raw_id, b"x"),
            "page-v1",
        ));
    }
    io.push_list_page(list_page(live.clone(), None));
    let mut cache = SnapshotCache::default();
    let mut had_head = false;
    let report = rebuild_archive(&io, &mut cache, &mut had_head)
        .await
        .expect("batch rebuild");
    assert_eq!(report.added, PAGE_ENTRIES);
    assert_eq!(report.pages_created, 1);
    assert_eq!(io.write_count(HEAD_KEY), 1);
    assert_eq!(io.state().range_calls.len(), PAGE_ENTRIES * 2);
    let page_key = remote_catalog(&io).head().pages()[0].key();
    assert_eq!(io.write_count(&page_key), 1);

    io.push_list_page(list_page(live[..PAGE_ENTRIES - 1].to_vec(), None));
    let missing = rebuild_archive(&io, &mut cache, &mut had_head)
        .await
        .expect("availability-only rebuild");
    assert_eq!(missing.marked_missing, 1);
    assert_eq!(missing.pages_created, 0);
    assert_eq!(io.write_count(&page_key), 1);
    assert_eq!(io.state().range_calls.len(), PAGE_ENTRIES * 2);
    assert_eq!(remote_catalog(&io).head().pages().len(), 1);
}

#[tokio::test]
async fn rebuild_lifecycle_only_update_keeps_a_full_tail_unsealed() {
    let io = Fake::default();
    let mut almost_full = ArchiveCatalog::new();
    for index in 0..PAGE_ENTRIES - 1 {
        let id = i64::try_from(index).expect("tail index");
        almost_full.add(entry(id)).expect("add tail entry");
    }
    let mut head = serde_json::to_value(almost_full.head()).expect("serialize partial tail");
    let last = entry(i64::try_from(PAGE_ENTRIES - 1).expect("last tail index"));
    head["tail"]
        .as_array_mut()
        .expect("tail array")
        .push(serde_json::to_value(last).expect("serialize last tail entry"));
    let head = serde_json::from_value::<CatalogHead>(head).expect("full tail head");
    let full = ArchiveCatalog::from_head(head, &[], DecodeLimits::default())
        .expect("a decoded full tail is valid before the next addition");
    io.install(
        HEAD_KEY.to_owned(),
        full.encode_head().expect("encode full tail"),
    );

    let destination = test_destination();
    let retained = entry(0);
    io.push_list_page(list_page(
        vec![known_listed(&destination, &retained, "retained-v1")],
        None,
    ));
    let mut cache = SnapshotCache::default();
    let mut had_head = false;
    let report = rebuild_archive(&io, &mut cache, &mut had_head)
        .await
        .expect("Lifecycle-only rebuild must not seal a full tail");

    assert_eq!(report.added, 0);
    assert_eq!(report.pages_created, 0);
    assert_eq!(report.marked_missing, PAGE_ENTRIES - 1);
    assert_eq!(report.observed_missing, PAGE_ENTRIES - 1);
    assert!(report.published);
    let rebuilt = remote_catalog(&io);
    assert!(rebuilt.head().pages().is_empty());
    assert_eq!(rebuilt.head().tail().len(), PAGE_ENTRIES);
    assert!(rebuilt.is_observed_missing(entry(1).id));
    assert!(!rebuilt.is_observed_missing(retained.id));
    assert_eq!(io.state().range_calls.len(), 0);
}
