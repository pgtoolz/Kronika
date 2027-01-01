use std::{convert::Infallible, sync::Mutex};

use bytes::Bytes;
use http_body_util::{BodyExt as _, Full};
use hyper::{
    Method, Request, Response, StatusCode, body::Incoming, server::conn::http1, service::service_fn,
};
use hyper_util::rt::TokioIo;
use sha2::{Digest as _, Sha256};
use tempfile::TempDir;

use super::*;
use crate::{ArchiveCatalog, ArchiveProvider, S3Config, Transport, UploadDestination, s3};

use crate::test_support::zms;
const BUCKET: &str = "kronika-read-test";
const PREFIX: &str = "node-a";
const DAY: i64 = 86_400_000_000;
pub(crate) const ID1: i64 = DAY * 20_000 + 1_000;
pub(crate) const ID2: i64 = DAY * 20_000 + 2_000;
pub(crate) const ID3: i64 = DAY * 20_000 + 3_000;
pub(crate) const MAX_ZMS: u64 = 1024 * 1024;

#[derive(Debug, Clone)]
struct RecordedRequest {
    method: Method,
    path: String,
}

#[derive(Debug, Clone)]
struct MockObject {
    body: Bytes,
    version: u64,
}

#[derive(Default)]
struct MockState {
    objects: HashMap<String, MockObject>,
    failures: HashMap<String, (StatusCode, &'static str)>,
    requests: Vec<RecordedRequest>,
    gates: HashMap<String, Arc<tokio::sync::Notify>>,
}

pub(crate) struct MockServer {
    endpoint: String,
    state: Arc<Mutex<MockState>>,
    accept_task: tokio::task::JoinHandle<()>,
}

impl MockServer {
    pub(crate) async fn start() -> Self {
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
            .await
            .expect("bind archive read mock");
        let endpoint = format!("http://{}", listener.local_addr().expect("mock address"));
        let state = Arc::new(Mutex::new(MockState::default()));
        let accept_state = Arc::clone(&state);
        let accept_task = tokio::spawn(async move {
            loop {
                let Ok((stream, _)) = listener.accept().await else {
                    break;
                };
                let state = Arc::clone(&accept_state);
                tokio::spawn(async move {
                    let service = service_fn(move |request| handle(Arc::clone(&state), request));
                    let _connection = http1::Builder::new()
                        .serve_connection(TokioIo::new(stream), service)
                        .await;
                });
            }
        });
        Self {
            endpoint,
            state,
            accept_task,
        }
    }

    pub(crate) fn insert(&self, key: &str, bytes: &[u8]) {
        let mut state = self.state.lock().expect("mock state");
        let path = format!("/{BUCKET}/{key}");
        let version = state
            .objects
            .get(&path)
            .map_or(1, |object| object.version + 1);
        state.objects.insert(
            path,
            MockObject {
                body: Bytes::copy_from_slice(bytes),
                version,
            },
        );
    }

    fn remove(&self, key: &str) {
        self.state
            .lock()
            .expect("mock state")
            .objects
            .remove(&format!("/{BUCKET}/{key}"));
    }

    fn fail(&self, key: &str, status: StatusCode, code: &'static str) {
        self.state
            .lock()
            .expect("mock state")
            .failures
            .insert(format!("/{BUCKET}/{key}"), (status, code));
    }

    fn clear_failure(&self, key: &str) {
        self.state
            .lock()
            .expect("mock state")
            .failures
            .remove(&format!("/{BUCKET}/{key}"));
    }

    pub(crate) fn get_count(&self, key: &str) -> usize {
        let path = format!("/{BUCKET}/{key}");
        self.state
            .lock()
            .expect("mock state")
            .requests
            .iter()
            .filter(|request| request.method == Method::GET && request.path == path)
            .count()
    }

    pub(crate) fn client(&self, prefix: &str) -> (ArchiveClient, UploadDestination) {
        let destination = test_destination(&self.endpoint, prefix);
        let transport =
            s3::S3Transport::connect_test(&self.endpoint, BUCKET, Duration::from_secs(2));
        (
            ArchiveClient {
                destination: destination.clone(),
                transport: Transport::S3(transport),
            },
            destination,
        )
    }

    pub(crate) fn block(&self, key: &str) {
        self.state.lock().expect("mock state").gates.insert(
            format!("/{BUCKET}/{key}"),
            Arc::new(tokio::sync::Notify::new()),
        );
    }

    pub(crate) fn release(&self, key: &str) {
        let gate = self
            .state
            .lock()
            .expect("mock state")
            .gates
            .remove(&format!("/{BUCKET}/{key}"));
        if let Some(gate) = gate {
            gate.notify_one();
        }
    }

    fn assert_only_get_without_list(&self) {
        for request in &self.state.lock().expect("mock state").requests {
            assert_eq!(request.method, Method::GET);
            assert_ne!(request.path, format!("/{BUCKET}"), "unexpected LIST");
            assert_ne!(request.path, format!("/{BUCKET}/"), "unexpected LIST");
        }
    }
}

impl Drop for MockServer {
    fn drop(&mut self) {
        self.accept_task.abort();
    }
}

async fn handle(
    state: Arc<Mutex<MockState>>,
    request: Request<Incoming>,
) -> Result<Response<Full<Bytes>>, Infallible> {
    let method = request.method().clone();
    let path = request.uri().path().to_owned();
    let if_none_match = request
        .headers()
        .get("if-none-match")
        .and_then(|value| value.to_str().ok())
        .map(str::to_owned);
    if request.into_body().collect().await.is_err() {
        return Ok(error(StatusCode::BAD_REQUEST, "IncompleteBody"));
    }
    let (object, etag, gate) = {
        let mut state = state.lock().expect("mock state");
        state.requests.push(RecordedRequest {
            method: method.clone(),
            path: path.clone(),
        });
        if method != Method::GET {
            return Ok(error(StatusCode::METHOD_NOT_ALLOWED, "MethodNotAllowed"));
        }
        if let Some((status, code)) = state.failures.get(&path) {
            return Ok(error(*status, code));
        }
        if path == format!("/{BUCKET}") || path == format!("/{BUCKET}/") {
            return Ok(Response::new(Full::new(Bytes::from_static(
            b"<?xml version=\"1.0\"?><ListBucketResult><IsTruncated>false</IsTruncated></ListBucketResult>",
        ))));
        }
        let Some(object) = state.objects.get(&path).cloned() else {
            return Ok(error(StatusCode::NOT_FOUND, "NoSuchKey"));
        };
        let etag = format!("\"v{}\"", object.version);
        if if_none_match.as_deref() == Some(etag.as_str()) {
            return Ok(Response::builder()
                .status(StatusCode::NOT_MODIFIED)
                .header("etag", etag)
                .body(Full::new(Bytes::new()))
                .expect("304 response"));
        }
        let gate = state.gates.get(&path).cloned();
        drop(state);
        (object, etag, gate)
    };
    if let Some(gate) = gate {
        gate.notified().await;
    }
    Ok(Response::builder()
        .status(StatusCode::OK)
        .header("etag", etag)
        .header("content-length", object.body.len())
        .body(Full::new(object.body))
        .expect("GET response"))
}

fn error(status: StatusCode, code: &str) -> Response<Full<Bytes>> {
    Response::builder()
        .status(status)
        .body(Full::new(Bytes::from(format!(
            "<?xml version=\"1.0\"?><Error><Code>{code}</Code><Message>mock</Message></Error>"
        ))))
        .expect("error response")
}

pub(crate) fn entry(raw_id: i64, bytes: &[u8], known_sha: bool) -> ArchiveEntry {
    let id = SegmentId::new(raw_id).expect("segment ID");
    let sha256 = known_sha.then(|| Sha256::digest(bytes).into());
    if let Ok(catalog) = kronika_store::read_resource_catalog(&bytes) {
        return ArchiveEntry::from_catalog(id, bytes.len() as u64, sha256, Some(123), &catalog)
            .expect("archive entry");
    }
    // Invalid-ZMS fixtures fail integrity before their placeholder catalog is read.
    ArchiveEntry {
        id,
        min_ts: raw_id,
        max_ts: raw_id + 10,
        size: bytes.len() as u64,
        sha256,
        confirmed_at: Some(123),
        type_ids: Vec::new(),
        sections: Arc::from([]),
    }
}

fn test_destination(endpoint: &str, prefix: &str) -> UploadDestination {
    UploadDestination::new(
        BUCKET,
        prefix,
        ArchiveProvider::S3(
            S3Config::new("us-east-1", Some(endpoint.to_owned())).expect("S3 config"),
        ),
    )
    .expect("destination")
}

fn head_key() -> String {
    format!("{PREFIX}/{}", crate::HEAD_KEY)
}

fn encoded_head(entries: &[ArchiveEntry]) -> Vec<u8> {
    let mut catalog = ArchiveCatalog::new();
    for entry in entries {
        catalog.add(entry.clone()).expect("catalog entry");
    }
    catalog.encode_head().expect("catalog head")
}

async fn harness(
    entries: &[ArchiveEntry],
    max_bytes: u64,
    max_files: usize,
    missing_ttl: Duration,
) -> (MockServer, ArchiveReader, TempDir, UploadDestination) {
    let server = MockServer::start().await;
    let head = encoded_head(entries);
    server.insert(&head_key(), &head);
    let destination = test_destination(&server.endpoint, PREFIX);
    let transport = s3::S3Transport::connect_test(&server.endpoint, BUCKET, Duration::from_secs(2));
    let client = ArchiveClient {
        destination: destination.clone(),
        transport: Transport::S3(transport),
    };
    let directory = tempfile::tempdir().expect("cache directory");
    let reader = ArchiveReader::new(
        client,
        DecodeLimits::default(),
        directory.path(),
        ArchiveCacheLimits {
            max_bytes,
            max_files,
        },
        MAX_ZMS,
        missing_ttl,
    )
    .expect("archive reader");
    (server, reader, directory, destination)
}

async fn fetch(reader: &mut ArchiveReader, raw_id: i64) -> ArchiveFetch {
    reader
        .fetch_missing(raw_id - 1..=raw_id + 11, Predecessor::None, &HashSet::new())
        .await
        .expect("catalog refresh")
}

fn assert_bytes(segment: &ArchiveSegment, expected: &[u8]) {
    let mut actual = vec![0; expected.len()];
    segment
        .read_exact_at(&mut actual, 0)
        .expect("positional read");
    assert_eq!(actual, expected);
    kronika_store::validate_finished_zms(segment, MAX_ZMS).expect("valid returned ZMS");
}

fn expire_missing(reader: &mut ArchiveReader) {
    for missing in reader.missing.values_mut() {
        missing.until = Instant::now()
            .checked_sub(Duration::from_secs(1))
            .expect("test clock predates one second");
    }
}

#[tokio::test]
async fn local_ids_cache_hits_and_unknown_sha_avoid_repeat_zms_gets() {
    let first = zms(ID1, b"first");
    let second = zms(ID2, b"second");
    let second_entry = entry(ID2, &second, false);
    let (server, mut reader, _directory, destination) = harness(
        &[entry(ID1, &first, true), second_entry.clone()],
        MAX_ZMS,
        4,
        Duration::from_secs(30),
    )
    .await;
    let second_key = destination.zms_key(second_entry.id).expect("second key");
    server.insert(&second_key, &second);

    let local = HashSet::from([SegmentId::new(ID1).expect("local ID")]);
    let result = reader
        .fetch_missing(ID1 - 1..=ID2 + 11, Predecessor::None, &local)
        .await
        .expect("catalog refresh");
    assert_eq!(result.segments.len(), 1);
    assert_eq!(result.segments[0].id, second_entry.id);
    assert!(result.failures.is_empty());
    assert_bytes(&result.segments[0], &second);
    assert_eq!(server.get_count(&second_key), 1);

    let result = reader
        .fetch_missing(ID1 - 1..=ID2 + 11, Predecessor::None, &local)
        .await
        .expect("catalog refresh");
    assert_eq!(result.segments.len(), 1);
    assert!(result.failures.is_empty());
    assert_eq!(server.get_count(&second_key), 1, "cache hit needs no GET");

    let predecessor = reader
        .fetch_missing(ID2 + 11..=ID2 + 20, Predecessor::Closest, &HashSet::new())
        .await
        .expect("predecessor selection");
    assert_eq!(predecessor.segments.len(), 1);
    assert_eq!(predecessor.segments[0].id, second_entry.id);
    assert!(predecessor.failures.is_empty());
    assert_eq!(server.get_count(&second_key), 1, "predecessor uses cache");
    let local_key = destination
        .zms_key(SegmentId::new(ID1).expect("local ID"))
        .expect("local key");
    assert_eq!(
        server.get_count(&local_key),
        0,
        "local ID must not be downloaded"
    );
    server.assert_only_get_without_list();
}

#[tokio::test]
async fn selection_budget_is_preflight_and_eviction_preserves_open_files() {
    let first = zms(ID1, b"first");
    let second = zms(ID2, b"second");
    let entries = [entry(ID1, &first, true), entry(ID2, &second, true)];
    let (server, mut reader, _directory, destination) = harness(
        &entries,
        first.len().max(second.len()) as u64,
        2,
        Duration::ZERO,
    )
    .await;
    let first_key = destination.zms_key(entries[0].id).expect("first key");
    let second_key = destination.zms_key(entries[1].id).expect("second key");
    server.insert(&first_key, &first);
    server.insert(&second_key, &second);

    let result = reader
        .fetch_missing(ID1 - 1..=ID2 + 11, Predecessor::None, &HashSet::new())
        .await
        .expect("catalog refresh");
    assert!(result.segments.is_empty());
    assert_eq!(result.failures.len(), 2);
    assert!(
        result
            .failures
            .iter()
            .all(|failure| failure.error == ArchiveFetchError::CacheBudgetExceeded)
    );
    assert_eq!(server.get_count(&first_key), 0);
    assert_eq!(server.get_count(&second_key), 0);

    let first_result = fetch(&mut reader, ID1).await;
    let retained = first_result
        .segments
        .into_iter()
        .next()
        .expect("first file");
    let second_result = fetch(&mut reader, ID2).await;
    assert_eq!(second_result.segments.len(), 1);
    assert_bytes(&retained, &first);
    assert_eq!(server.get_count(&first_key), 1);
    assert_eq!(server.get_count(&second_key), 1);

    let first_again = fetch(&mut reader, ID1).await;
    assert_eq!(first_again.segments.len(), 1);
    assert_eq!(
        server.get_count(&first_key),
        2,
        "evicted file is fetched again"
    );
    server.assert_only_get_without_list();
}

#[tokio::test]
async fn missing_is_partial_and_retried_only_after_negative_ttl() {
    let present = zms(ID1, b"present");
    let missing_entry = entry(ID2, &zms(ID2, b"missing"), true);
    let entries = [entry(ID1, &present, true), missing_entry.clone()];
    let (server, mut reader, _directory, destination) =
        harness(&entries, MAX_ZMS, 4, Duration::from_hours(1)).await;
    let present_key = destination.zms_key(entries[0].id).expect("present key");
    let missing_key = destination.zms_key(missing_entry.id).expect("missing key");
    server.insert(&present_key, &present);

    for expected_missing_gets in [1, 1] {
        let result = reader
            .fetch_missing(ID1 - 1..=ID2 + 11, Predecessor::None, &HashSet::new())
            .await
            .expect("catalog refresh");
        assert_eq!(result.segments.len(), 1);
        assert_eq!(
            result.failures,
            [ArchiveFetchFailure {
                id: missing_entry.id,
                error: ArchiveFetchError::Storage(TransportError::NotFound),
            }]
        );
        assert_eq!(server.get_count(&missing_key), expected_missing_gets);
        assert_eq!(server.get_count(&present_key), 1);
    }
    expire_missing(&mut reader);
    let result = fetch(&mut reader, ID2).await;
    assert_eq!(result.failures.len(), 1);
    assert_eq!(
        server.get_count(&missing_key),
        2,
        "expired absence is retried"
    );

    server.insert(&missing_key, &zms(ID2, b"missing"));
    expire_missing(&mut reader);
    let result = fetch(&mut reader, ID2).await;
    assert_eq!(result.segments.len(), 1);
    assert!(result.failures.is_empty());
    server.assert_only_get_without_list();
}

#[tokio::test]
async fn denied_cold_and_transient_failures_are_distinct_and_not_negative_cached() {
    let bytes = zms(ID1, b"available");
    let entries = [entry(ID1, &bytes, true)];
    let (server, mut reader, _directory, destination) =
        harness(&entries, MAX_ZMS, 2, Duration::from_mins(1)).await;
    let key = destination.zms_key(entries[0].id).expect("ZMS key");
    server.insert(&key, &bytes);

    for (status, code, expected) in [
        (
            StatusCode::FORBIDDEN,
            "AccessDenied",
            TransportError::AccessDenied,
        ),
        (
            StatusCode::FORBIDDEN,
            "InvalidObjectState",
            TransportError::Cold,
        ),
        (
            StatusCode::INTERNAL_SERVER_ERROR,
            "InternalError",
            TransportError::Unavailable,
        ),
    ] {
        server.fail(&key, status, code);
        let failed = fetch(&mut reader, ID1).await;
        assert!(failed.segments.is_empty());
        assert_eq!(
            failed.failures[0].error,
            ArchiveFetchError::Storage(expected)
        );
        server.clear_failure(&key);
    }
    let recovered = fetch(&mut reader, ID1).await;
    assert_eq!(recovered.segments.len(), 1);
    assert_eq!(
        server.get_count(&key),
        4,
        "every non-absence failure is retried"
    );
    server.assert_only_get_without_list();
}

#[tokio::test]
async fn corrupt_unknown_sha_and_mismatched_valid_zms_are_explicit_failures() {
    let valid = zms(ID1, b"valid");
    let mut corrupt = valid.clone();
    corrupt[4] ^= 0x55;
    let mut wrong_metadata = entry(ID2, &zms(ID2, b"wrong metadata"), true);
    wrong_metadata.min_ts -= 1;
    let malformed = vec![0_u8; valid.len()];
    let entries = [
        entry(ID1, &valid, true),
        wrong_metadata,
        entry(ID3, &malformed, false),
    ];
    let (server, mut reader, _directory, destination) =
        harness(&entries, MAX_ZMS, 4, Duration::from_mins(1)).await;
    let first_key = destination.zms_key(entries[0].id).expect("first key");
    let second_bytes = zms(ID2, b"wrong metadata");
    let second_key = destination.zms_key(entries[1].id).expect("second key");
    let third_key = destination.zms_key(entries[2].id).expect("third key");
    server.insert(&first_key, &corrupt);
    server.insert(&second_key, &second_bytes);
    server.insert(&third_key, &malformed);

    let result = reader
        .fetch_missing(ID1 - 1..=ID3 + 11, Predecessor::None, &HashSet::new())
        .await
        .expect("catalog refresh");
    assert!(result.segments.is_empty());
    assert_eq!(
        result
            .failures
            .iter()
            .map(|failure| failure.error)
            .collect::<Vec<_>>(),
        [
            ArchiveFetchError::Integrity,
            ArchiveFetchError::MetadataMismatch,
            ArchiveFetchError::Integrity,
        ]
    );

    server.insert(&first_key, &valid);
    let repaired = fetch(&mut reader, ID1).await;
    assert_eq!(
        repaired.segments.len(),
        1,
        "integrity failure is not cached"
    );
    assert_eq!(server.get_count(&first_key), 2);
    server.assert_only_get_without_list();
}

#[tokio::test]
async fn another_sources_object_is_never_used_for_a_missing_canonical_key() {
    let bytes = zms(ID1, b"foreign");
    let entries = [entry(ID1, &bytes, true)];
    let (server, mut reader, _directory, destination) =
        harness(&entries, MAX_ZMS, 2, Duration::ZERO).await;
    let foreign = test_destination(&server.endpoint, "node-b")
        .zms_key(entries[0].id)
        .expect("foreign key");
    server.insert(&foreign, &bytes);

    let result = fetch(&mut reader, ID1).await;
    assert!(result.segments.is_empty());
    assert_eq!(
        result.failures[0].error,
        ArchiveFetchError::Storage(TransportError::NotFound)
    );
    assert_eq!(server.get_count(&foreign), 0);
    assert_eq!(
        server.get_count(&destination.zms_key(entries[0].id).expect("source key")),
        1
    );
    server.assert_only_get_without_list();
}

#[tokio::test]
async fn oversized_entry_fails_without_get_or_blocking_other_segments() {
    let oversized_bytes = zms(ID1, b"oversized");
    let mut oversized = entry(ID1, &oversized_bytes, true);
    oversized.size = MAX_ZMS + 1;
    let good = zms(ID2, b"good");
    let entries = [oversized.clone(), entry(ID2, &good, true)];
    let (server, mut reader, _directory, destination) =
        harness(&entries, MAX_ZMS, 2, Duration::ZERO).await;
    let oversized_key = destination.zms_key(oversized.id).expect("oversized key");
    let good_key = destination.zms_key(entries[1].id).expect("good key");
    server.insert(&oversized_key, &oversized_bytes);
    server.insert(&good_key, &good);
    assert_eq!(fetch(&mut reader, ID2).await.segments.len(), 1);

    let result = reader
        .fetch_missing(ID1 - 1..=ID2 + 11, Predecessor::None, &HashSet::new())
        .await
        .expect("catalog refresh");
    assert_eq!(result.segments.len(), 1);
    assert_eq!(result.segments[0].id, entries[1].id);
    assert_eq!(
        result.failures,
        [ArchiveFetchFailure {
            id: oversized.id,
            error: ArchiveFetchError::Storage(TransportError::SizeLimit),
        }]
    );
    assert_eq!(server.get_count(&oversized_key), 0);
    assert_eq!(server.get_count(&good_key), 1, "warm cache remains usable");
    server.assert_only_get_without_list();
}

#[tokio::test]
async fn missing_head_is_an_error_but_an_existing_empty_catalog_is_successful() {
    let bytes = zms(ID1, b"cached");
    let entries = [entry(ID1, &bytes, true)];
    let (server, mut reader, _directory, destination) =
        harness(&entries, MAX_ZMS, 2, Duration::ZERO).await;
    let key = destination.zms_key(entries[0].id).expect("ZMS key");
    server.insert(&key, &bytes);
    assert_eq!(fetch(&mut reader, ID1).await.segments.len(), 1);

    server.remove(&head_key());
    let error = reader
        .fetch_missing(ID1 - 1..=ID1 + 11, Predecessor::None, &HashSet::new())
        .await
        .expect_err("missing head must not become an empty interval");
    assert!(matches!(
        error,
        CatalogStoreError::Transport(TransportError::NotFound)
    ));
    assert_eq!(server.get_count(&key), 1);
    server.assert_only_get_without_list();

    let (empty_server, mut empty_reader, _empty_directory, _empty_destination) =
        harness(&[], MAX_ZMS, 2, Duration::ZERO).await;
    let empty = fetch(&mut empty_reader, ID1).await;
    assert!(empty.segments.is_empty());
    assert!(empty.failures.is_empty());
    empty_server.assert_only_get_without_list();
}

#[tokio::test]
async fn changed_entries_invalidate_positive_and_negative_caches() {
    let old_first = zms(ID1, b"old first");
    let old_missing = zms(ID2, b"old missing");
    let old_entries = [entry(ID1, &old_first, true), entry(ID2, &old_missing, true)];
    let (server, mut reader, _directory, destination) =
        harness(&old_entries, MAX_ZMS, 4, Duration::from_hours(1)).await;
    let first_key = destination.zms_key(old_entries[0].id).expect("first key");
    let second_key = destination.zms_key(old_entries[1].id).expect("second key");
    server.insert(&first_key, &old_first);

    for expected_gets in [1, 1] {
        let result = reader
            .fetch_missing(ID1 - 1..=ID2 + 11, Predecessor::None, &HashSet::new())
            .await
            .expect("catalog refresh");
        assert_eq!(result.segments.len(), 1);
        assert_eq!(result.failures.len(), 1);
        assert_eq!(server.get_count(&first_key), expected_gets);
        assert_eq!(server.get_count(&second_key), expected_gets);
    }

    let new_first = zms(ID1, b"new first");
    let new_second = zms(ID2, b"new second");
    let new_entries = [entry(ID1, &new_first, true), entry(ID2, &new_second, true)];
    server.insert(&first_key, &new_first);
    server.insert(&second_key, &new_second);
    server.insert(&head_key(), &encoded_head(&new_entries));

    let changed = reader
        .fetch_missing(ID1 - 1..=ID2 + 11, Predecessor::None, &HashSet::new())
        .await
        .expect("changed catalog refresh");
    assert_eq!(changed.segments.len(), 2);
    assert!(changed.failures.is_empty());
    assert_bytes(&changed.segments[0], &new_first);
    assert_bytes(&changed.segments[1], &new_second);
    assert_eq!(
        server.get_count(&first_key),
        2,
        "changed SHA invalidates hit"
    );
    assert_eq!(
        server.get_count(&second_key),
        2,
        "changed entry invalidates negative hit"
    );
    server.assert_only_get_without_list();
}
