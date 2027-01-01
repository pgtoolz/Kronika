use http_body_util::BodyExt as _;
use hyper::header::CACHE_CONTROL;
use kronika_archive::ArchiveDiskCacheLimits;
use kronika_layout::SegmentId;

use super::*;

fn entry(id: i64, size: u64) -> ArchiveEntry {
    ArchiveEntry {
        id: SegmentId::new(id).expect("segment ID"),
        min_ts: id,
        max_ts: id + 999,
        size,
        sha256: Some([7; 32]),
        confirmed_at: Some(1),
        type_ids: vec![11],
        sections: std::iter::once(kronika_archive::ArchiveSection {
            type_id: 11,
            rows: 1,
            len: 1,
        })
        .collect(),
    }
}

fn cached(entry: ArchiveEntry) -> CachedArchiveSegment {
    CachedArchiveSegment {
        entry: Arc::new(entry),
        index_bytes: None,
    }
}

fn view(catalog: Vec<ArchiveEntry>, cached: Vec<CachedArchiveSegment>) -> ArchiveEntries {
    ArchiveEntries {
        catalog: catalog.into_iter().map(Arc::new).collect(),
        cached: Arc::from(cached),
        has_catalog: true,
    }
}

#[test]
fn catalog_metadata_wins_and_exact_cached_entries_are_offline_sources() {
    let current = entry(2, 200);
    let entries = view(
        vec![entry(1, 100), current],
        vec![
            cached(entry(1, 100)),
            cached(entry(2, 199)),
            cached(entry(3, 300)),
        ],
    );
    let items = entries
        .iter()
        .map(|item| (item.entry.id.get(), item.entry.size, item.cached))
        .collect::<Vec<_>>();
    assert_eq!(items, vec![(1, 100, true), (2, 200, false), (3, 300, true)]);
}

#[test]
fn local_ids_win_and_mixed_hours_use_remote_cache_local_priority() {
    let local = [LocalSegment {
        id: 1,
        from: 1,
        to: 1000,
    }];
    let remote_same_id = view(vec![entry(1, 100)], vec![]);
    assert_eq!(
        source_hours(&local, Some(&remote_same_id)),
        vec![json!({"from": 0, "to": HOUR - 1, "source": "local"})]
    );

    let mut second = entry(2, 200);
    second.min_ts = 2000;
    second.max_ts = HOUR;
    let mixed_remote = view(vec![entry(1, 100), second], vec![]);
    assert_eq!(
        source_hours(&local, Some(&mixed_remote)),
        vec![json!({"from": 0, "to": 2 * HOUR - 1, "source": "remote"})]
    );

    let local_cache = [LocalSegment {
        id: 4,
        from: 4,
        to: 1003,
    }];
    let mut fifth = entry(5, 500);
    fifth.min_ts = 4;
    fifth.max_ts = 1003;
    let mixed_cache = view(vec![], vec![cached(fifth)]);
    assert_eq!(
        source_hours(&local_cache, Some(&mixed_cache)),
        vec![json!({"from": 0, "to": HOUR - 1, "source": "cache"})]
    );

    let long = [LocalSegment {
        id: 4,
        from: 0,
        to: i64::MAX,
    }];
    assert_eq!(
        source_hours(&long, Some(&mixed_remote)),
        vec![
            json!({"from": 0, "to": 2 * HOUR - 1, "source": "remote"}),
            json!({"from": 2 * HOUR, "to": i64::MAX, "source": "local"}),
        ]
    );
}

#[test]
fn progress_excludes_local_and_counts_exact_cache_and_active_bytes() {
    let entries = view(
        vec![
            entry(1, 100),
            entry(2, 200),
            entry(4, 400),
            entry(9_000, 900),
        ],
        vec![
            cached(entry(1, 100)),
            cached(entry(3, 300)),
            cached(entry(4, 399)),
        ],
    );
    let local = BTreeSet::from([3]);
    let totals = progress_totals(Some(&entries), &local, 0, 1_000, |entry| {
        (entry.id.get() == 2).then_some(ArchiveDownloadProgress {
            written: 50,
            total: entry.size,
        })
    });
    assert_eq!(totals.total_files, 3);
    assert_eq!(totals.total_bytes, 700);
    assert_eq!(totals.ready_files, 1);
    assert_eq!(totals.ready_bytes, 100);
    assert_eq!(totals.downloading_files, 1);
    assert_eq!(totals.downloading_bytes, 50);
}

#[test]
fn cold_archive_waits_or_reports_an_error_and_cached_snapshot_is_offline() {
    let temporary = tempfile::tempdir().expect("temporary directory");
    let destination =
        UploadDestination::from_options(Some("gcs"), Some("archive"), Some("node-a"), None, None)
            .expect("destination")
            .expect("enabled");
    let cache = ArchiveDiskCache::open(
        temporary.path().join("cache"),
        &destination,
        ArchiveDiskCacheLimits {
            max_bytes: 1_000_000,
            idle_ttl: Duration::from_hours(1),
            max_concurrent_downloads: 4,
        },
    )
    .expect("empty cache");
    let runtime = ArchiveRuntime {
        inner: Arc::new(Inner {
            cache,
            archive_only: true,
            state: Mutex::new(State::default()),
            changed: Condvar::new(),
        }),
    };
    let empty = runtime
        .entries(CatalogUse::Status)
        .expect("status never waits");
    assert_eq!(runtime.status(&empty)["state"], "waiting");
    set_failure(&runtime, CatalogFailure::Unavailable);
    assert!(runtime.entries(CatalogUse::Query).is_err());
    assert_eq!(runtime.status(&empty)["state"], "error");

    let cached = view(vec![], vec![cached(entry(1, 100))]);
    assert_eq!(runtime.status(&cached)["state"], "offline");
    assert_eq!(runtime.status(&cached)["error"], "catalog_unavailable");
}

#[test]
fn overlap_validation_uses_canonical_paths_before_creating_cache() {
    let temporary = tempfile::tempdir().expect("temporary directory");
    let data = temporary.path().join("data");
    fs::create_dir(&data).expect("data root");
    for cache in [
        data.clone(),
        data.join("cache"),
        temporary.path().to_path_buf(),
    ] {
        assert!(validate_cache_location(&data, &cache).is_err(), "{cache:?}");
    }
    let missing = data.join("not-created");
    assert!(validate_cache_location(&data, &missing).is_err());
    assert!(!missing.exists());

    let outside = temporary.path().join("outside/cache");
    assert!(validate_cache_location(&data, &outside).is_ok());
    assert!(!outside.exists());

    #[cfg(unix)]
    {
        let link = temporary.path().join("linked-data");
        std::os::unix::fs::symlink(&data, &link).expect("data symlink");
        assert!(validate_cache_location(&data, &link.join("cache")).is_err());
    }
}

#[tokio::test]
async fn disabled_archive_status_is_local_no_store_and_has_zero_progress() {
    let temporary = tempfile::tempdir().expect("temporary directory");
    let config = Config {
        data_root: temporary.path().to_path_buf(),
        listen: "127.0.0.1:0".parse().expect("listen"),
        account: None,
        sources: crate::config::SOURCE_OS,
        synthetic_demo: false,
        export_gate: Arc::new(tokio::sync::Semaphore::new(1)),
        archive: None,
    };
    let response = sources(&config, None).expect("sources");
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(response.headers()[CACHE_CONTROL], "private,no-store");
    let body: Value = serde_json::from_slice(
        &response
            .into_body()
            .collect()
            .await
            .expect("body")
            .to_bytes(),
    )
    .expect("JSON");
    assert_eq!(body["archive"]["state"], "disabled");
    assert_eq!(body["hours"], json!([]));

    let response = progress(&config, None, 10, 20).expect("progress");
    assert_eq!(response.headers()[CACHE_CONTROL], "private,no-store");
    let body: Value = serde_json::from_slice(
        &response
            .into_body()
            .collect()
            .await
            .expect("body")
            .to_bytes(),
    )
    .expect("JSON");
    assert_eq!(body["from"], 10);
    assert_eq!(body["to"], 20);
    assert_eq!(body["total"], json!({"bytes": 0, "files": 0}));
    assert_eq!(body["ready"], json!({"bytes": 0, "files": 0}));
    assert_eq!(body["downloading"], json!({"bytes": 0, "files": 0}));
}

#[path = "archive/query.rs"]
mod query;
