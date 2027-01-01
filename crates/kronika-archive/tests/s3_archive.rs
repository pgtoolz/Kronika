//! Collector ZMS round trip. Only the shell script performs destructive operations.

#![allow(
    unused_crate_dependencies,
    reason = "this integration test reaches implementation dependencies through the production library"
)]

use std::{
    collections::HashSet,
    env, fs,
    path::{Path, PathBuf},
    time::Duration,
};

use kronika_archive::{
    ArchiveCacheLimits, ArchiveClient, ArchiveEntry, ArchiveFetch, ArchiveFetchError,
    ArchiveProvider, ArchiveReader, CatalogReader, CatalogWriter, DecodeLimits, Predecessor,
    S3Config, TransportError, UploadDestination,
};
use kronika_format::ReadAt as _;
use kronika_layout::SegmentId;

const TIMEOUT: Duration = Duration::from_mins(1);

fn required_env(name: &str) -> String {
    env::var(name).expect("required opt-in test environment")
}

async fn client() -> ArchiveClient {
    let destination = UploadDestination::new(
        required_env("KRONIKA_S3_TEST_BUCKET"),
        required_env("KRONIKA_S3_TEST_PREFIX"),
        ArchiveProvider::S3(
            S3Config::new(
                required_env("KRONIKA_S3_TEST_REGION"),
                Some(required_env("KRONIKA_S3_TEST_ENDPOINT")),
            )
            .expect("S3 test config"),
        ),
    )
    .expect("archive destination");
    ArchiveClient::connect(&destination, Duration::from_secs(30))
        .await
        .expect("connect to loopback RustFS")
}

async fn new_reader(cache_dir: &Path) -> ArchiveReader {
    ArchiveReader::new(
        client().await,
        DecodeLimits::default(),
        cache_dir,
        ArchiveCacheLimits {
            max_bytes: 256 * 1024 * 1024,
            max_files: 16,
        },
        5 * 1024 * 1024 * 1024,
        Duration::ZERO,
    )
    .expect("private archive cache")
}

async fn fetch(reader: &mut ArchiveReader, entry: &ArchiveEntry) -> ArchiveFetch {
    reader
        .fetch_missing(
            entry.min_ts..=entry.max_ts,
            Predecessor::None,
            &HashSet::new(),
        )
        .await
        .expect("refresh archive catalog")
}

fn assert_control_bytes(fetch: &ArchiveFetch, id: SegmentId, expected: &[u8]) {
    assert!(
        !fetch.failures.iter().any(|failure| failure.id == id),
        "selected collector ZMS failed to download"
    );
    let segment = fetch
        .segments
        .iter()
        .find(|segment| segment.id == id)
        .expect("selected collector ZMS");
    let mut actual = vec![0; expected.len()];
    segment
        .read_exact_at(&mut actual, 0)
        .expect("read fetched ZMS");
    assert!(actual == expected, "fetched bytes differ from control ZMS");
}

async fn run_action(control: &Path, action: &str) {
    fs::write(control.join(action), []).expect("request script action");
    tokio::time::timeout(TIMEOUT, async {
        while !control.join(format!("{action}.done")).exists() {
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    })
    .await
    .expect("script did not complete requested action");
}

#[allow(
    clippy::too_many_lines,
    reason = "one ordered real-storage scenario keeps shell actions and history checks together"
)]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "explicit opt-in: scripts/test-s3-archive.sh owns disposable loopback RustFS"]
async fn s3_archive_reader_rebuild_and_lifecycle_against_loopback() {
    let id = SegmentId::new(
        required_env("KRONIKA_S3_TEST_SEGMENT_ID")
            .parse()
            .expect("numeric collector segment ID"),
    )
    .expect("valid collector segment ID");
    let expected = fs::read(required_env("KRONIKA_S3_TEST_REFERENCE")).expect("control ZMS bytes");
    let local_zms = PathBuf::from(required_env("KRONIKA_S3_TEST_LOCAL_ZMS"));
    let control = PathBuf::from(required_env("KRONIKA_S3_TEST_CONTROL"));
    let cache = PathBuf::from(required_env("KRONIKA_S3_TEST_CACHE"));

    // Wait for catalog publication, not just the ZMS upload.
    let mut catalog = CatalogReader::new(client().await, DecodeLimits::default());
    let entry = tokio::time::timeout(TIMEOUT, async {
        loop {
            if let Some(snapshot) = catalog.refresh().await.expect("read catalog head")
                && let Some(entry) = snapshot.entries().find(|entry| entry.id == id)
            {
                assert!(
                    snapshot
                        .select(entry.min_ts..=entry.max_ts, Predecessor::None)
                        .iter()
                        .any(|selected| selected.id == id),
                    "collector entry is not selected by its real time range"
                );
                break entry.clone();
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    })
    .await
    .expect("collector ZMS was not published to the catalog");

    let mut reader = new_reader(&cache).await;
    let skipped = reader
        .fetch_missing(
            entry.min_ts..=entry.max_ts,
            Predecessor::None,
            &HashSet::from([id]),
        )
        .await
        .expect("skip local segment ID");
    assert!(
        !skipped.segments.iter().any(|segment| segment.id == id),
        "local segment ID was downloaded"
    );
    assert!(
        !skipped.failures.iter().any(|failure| failure.id == id),
        "local segment ID produced an archive failure"
    );

    run_action(&control, "stop-collector").await;
    assert!(!local_zms.exists(), "local collector ZMS must be lost");
    assert_control_bytes(&fetch(&mut reader, &entry).await, id, &expected);

    run_action(&control, "delete-head").await;
    let mut writer = CatalogWriter::new(client().await, DecodeLimits::default());
    let rebuilt = writer.rebuild().await.expect("rebuild without head");
    assert!(rebuilt.published, "headless rebuild did not publish a head");
    assert!(rebuilt.added >= 1, "headless rebuild recovered no entries");
    let recovered = writer
        .catalog()
        .and_then(|catalog| catalog.entries().find(|entry| entry.id == id))
        .expect("recover collector entry")
        .clone();
    assert_eq!(recovered.min_ts, entry.min_ts, "rebuild changed min_ts");
    assert_eq!(recovered.max_ts, entry.max_ts, "rebuild changed max_ts");
    assert_eq!(recovered.size, entry.size, "rebuild changed size");
    assert_eq!(recovered.type_ids, entry.type_ids, "rebuild changed types");
    assert_eq!(recovered.sha256, None, "Range rebuild invented SHA-256");
    assert_eq!(
        recovered.confirmed_at, None,
        "Range rebuild invented confirmation time"
    );
    let history = writer
        .catalog()
        .unwrap()
        .entries()
        .cloned()
        .collect::<Vec<_>>();
    drop(reader);
    let mut reader = new_reader(&cache).await;
    assert_control_bytes(&fetch(&mut reader, &recovered).await, id, &expected);

    run_action(&control, "delete-zms").await;
    let missing = writer.rebuild().await.expect("mark Lifecycle absence");
    assert_eq!(missing.marked_missing, 1, "absence was not marked once");
    assert!(
        writer.catalog().unwrap().is_observed_missing(id),
        "deleted ZMS lacks observed_missing"
    );
    assert_eq!(
        writer
            .catalog()
            .unwrap()
            .entries()
            .cloned()
            .collect::<Vec<_>>(),
        history,
        "Lifecycle absence erased publication history"
    );
    drop(reader);
    let mut reader = new_reader(&cache).await;
    let unavailable = fetch(&mut reader, &recovered).await;
    assert!(
        !unavailable.segments.iter().any(|segment| segment.id == id),
        "deleted ZMS was returned as readable"
    );
    assert!(
        unavailable.failures.iter().any(|failure| {
            failure.id == id
                && failure.error == ArchiveFetchError::Storage(TransportError::NotFound)
        }),
        "deleted ZMS did not return NotFound"
    );

    run_action(&control, "restore-zms").await;
    let restored = writer.rebuild().await.expect("clear Lifecycle absence");
    assert_eq!(restored.restored, 1, "returned ZMS was not restored once");
    assert_eq!(
        restored.observed_missing, 0,
        "observed_missing remained after return"
    );
    assert!(
        !writer.catalog().unwrap().is_observed_missing(id),
        "returned ZMS retains observed_missing"
    );
    assert_eq!(
        writer
            .catalog()
            .unwrap()
            .entries()
            .cloned()
            .collect::<Vec<_>>(),
        history,
        "restoration changed publication history"
    );
    drop(reader);
    let mut reader = new_reader(&cache).await;
    assert_control_bytes(&fetch(&mut reader, &recovered).await, id, &expected);
}
