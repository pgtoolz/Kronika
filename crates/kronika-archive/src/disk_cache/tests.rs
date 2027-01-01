use tempfile::TempDir;

use super::*;
use crate::{
    read::tests::{ID1, ID2, ID3, MockServer, entry},
    test_support::zms,
};

const PREFIX: &str = "node-a";

fn limits(
    max_bytes: u64,
    idle_ttl: Duration,
    max_concurrent_downloads: usize,
) -> ArchiveDiskCacheLimits {
    ArchiveDiskCacheLimits {
        max_bytes,
        idle_ttl,
        max_concurrent_downloads,
    }
}

async fn wait_get(server: &MockServer, key: &str, expected: usize) {
    for _ in 0..200 {
        if server.get_count(key) == expected {
            return;
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    panic!("timed out waiting for {expected} GET(s) of {key}");
}

#[tokio::test]
async fn offline_restart_rejects_foreign_clients_changed_metadata_and_corruption() {
    let server = MockServer::start().await;
    let (client, destination) = server.client(PREFIX);
    let bytes = zms(ID1, b"offline");
    let entry = entry(ID1, &bytes, true);
    let key = destination.zms_key(entry.id).expect("ZMS key");
    server.insert(&key, &bytes);
    let directory = tempfile::tempdir().expect("cache directory");
    let cache = ArchiveDiskCache::open(
        directory.path(),
        &destination,
        limits(1024 * 1024, Duration::from_hours(1), 1),
    )
    .expect("open cache");
    let lease = cache.fetch(&entry, &client).await.expect("download");
    assert_eq!(fs::read(lease.zms_path()).expect("cached ZMS"), bytes);
    let zms_path = lease.zms_path();
    drop(lease);
    assert_eq!(server.get_count(&key), 1);

    let (_foreign_client, foreign_destination) = server.client("node-b");
    let foreign_client = ArchiveClient::connect(&foreign_destination, Duration::from_secs(1))
        .await
        .expect("foreign client");
    assert!(matches!(
        cache.fetch(&entry, &foreign_client).await,
        Err(ArchiveFetchError::Storage(TransportError::InvalidKey))
    ));
    assert!(
        ArchiveDiskCache::open(
            directory.path(),
            &destination,
            limits(1024 * 1024, Duration::from_hours(1), 1),
        )
        .is_err()
    );
    drop(cache);
    drop(server);

    let cache = ArchiveDiskCache::open(
        directory.path(),
        &destination,
        limits(1024 * 1024, Duration::from_hours(1), 1),
    )
    .expect("offline restart");
    assert_eq!(
        cache.snapshot(),
        vec![CachedArchiveSegment {
            entry: Arc::new(entry.clone()),
            index_bytes: None,
        }]
    );
    let lease = cache
        .cached(&entry)
        .expect("cache hit")
        .expect("cached lease");
    assert_eq!(fs::read(lease.zms_path()).expect("offline ZMS"), bytes);
    let mut changed = entry.clone();
    changed.confirmed_at = Some(456);
    assert_eq!(
        cache.cached(&changed).expect_err("pinned ID conflict"),
        ArchiveFetchError::CacheBudgetExceeded
    );
    drop(lease);
    assert!(cache.cached(&changed).expect("replace metadata").is_none());
    assert!(cache.cached(&entry).expect("old metadata miss").is_none());
    let root = cache.root().to_path_buf();
    drop(cache);

    fs::create_dir_all(zms_path.parent().expect("day directory")).expect("recreate day");
    fs::write(&zms_path, &bytes).expect("restore cached ZMS");
    write_metadata(&root, &entry, SystemTime::now()).expect("restore metadata");
    let mut corrupt = bytes;
    corrupt[8] ^= 1;
    fs::write(&zms_path, corrupt).expect("corrupt cached ZMS");
    let cache = ArchiveDiskCache::open(
        directory.path(),
        &destination,
        limits(1024 * 1024, Duration::from_hours(1), 1),
    )
    .expect("discard corrupt generation");
    assert!(cache.snapshot().is_empty());
    assert!(!zms_path.exists());
}

#[tokio::test]
async fn idx_is_counted_during_budget_restart_and_eviction() {
    let server = MockServer::start().await;
    let (client, destination) = server.client(PREFIX);
    let first = zms(ID1, b"first");
    let second = zms(ID2, b"other");
    let first_entry = entry(ID1, &first, true);
    let second_entry = entry(ID2, &second, true);
    let first_key = destination.zms_key(first_entry.id).expect("first key");
    let second_key = destination.zms_key(second_entry.id).expect("second key");
    server.insert(&first_key, &first);
    server.insert(&second_key, &second);
    let directory = tempfile::tempdir().expect("cache directory");
    let cache_limits = limits(first_entry.size + 16, Duration::from_hours(1), 1);
    let cache =
        ArchiveDiskCache::open(directory.path(), &destination, cache_limits).expect("open cache");
    let first_lease = cache.fetch(&first_entry, &client).await.expect("first");
    let first_path = first_lease.zms_path();
    drop(first_lease);
    assert!(cache.put_index(&first_entry, &[7; 16]).expect("IDX fits"));
    assert!(
        !cache
            .put_index(&first_entry, &[8; 17])
            .expect("IDX does not fit")
    );
    assert_eq!(cache.snapshot()[0].index_bytes, Some(16));
    drop(cache);

    let cache = ArchiveDiskCache::open(directory.path(), &destination, cache_limits)
        .expect("restart with IDX");
    assert_eq!(cache.snapshot()[0].index_bytes, Some(16));
    let second_lease = cache.fetch(&second_entry, &client).await.expect("second");
    assert_eq!(
        cache.snapshot(),
        vec![CachedArchiveSegment {
            entry: Arc::new(second_entry.clone()),
            index_bytes: None,
        }]
    );
    let second_path = second_lease.zms_path();
    drop(second_lease);
    assert!(!first_path.exists());
    assert!(!first_path.with_extension("idx").exists());
    assert!(cache.put_index(&second_entry, b"idx").expect("sidecar"));
    drop(cache);

    // A failed deletion can leave canonical sidecars without their ZMS.
    fs::remove_file(&second_path).expect("simulate partial eviction");
    let cache = ArchiveDiskCache::open(directory.path(), &destination, cache_limits)
        .expect("clean orphan sidecars");
    assert!(cache.snapshot().is_empty());
    assert!(!second_path.with_extension("idx").exists());
    assert!(!second_path.with_extension("json").exists());
}

#[tokio::test]
async fn lru_ttl_and_leases_protect_only_live_requests() {
    let server = MockServer::start().await;
    let (client, destination) = server.client(PREFIX);
    let first = zms(ID1, b"first");
    let second = zms(ID2, b"second");
    let third = zms(ID3, b"third");
    let entries = [
        entry(ID1, &first, true),
        entry(ID2, &second, true),
        entry(ID3, &third, true),
    ];
    for (entry, bytes) in entries.iter().zip([&first, &second, &third]) {
        server.insert(&destination.zms_key(entry.id).expect("key"), bytes);
    }
    let directory = tempfile::tempdir().expect("cache directory");
    let cache = ArchiveDiskCache::open(
        directory.path(),
        &destination,
        limits(entries[0].size + entries[1].size, Duration::ZERO, 1),
    )
    .expect("open cache");
    drop(cache.fetch(&entries[0], &client).await.expect("first"));
    drop(cache.fetch(&entries[1], &client).await.expect("second"));
    let first_lease = cache
        .cached(&entries[0])
        .expect("hit")
        .expect("first lease");
    let third_lease = cache.fetch(&entries[2], &client).await.expect("third");
    assert_eq!(
        cache
            .snapshot()
            .into_iter()
            .map(|cached| cached.entry.id)
            .collect::<Vec<_>>(),
        vec![entries[0].id, entries[2].id]
    );

    drop(third_lease);
    cache.prune().expect("TTL prune");
    assert_eq!(cache.snapshot().len(), 1);
    assert_eq!(cache.snapshot()[0].entry.id, entries[0].id);
    assert!(first_lease.zms_path().exists());
    drop(first_lease);
    cache.prune().expect("drop lease");
    assert!(cache.snapshot().is_empty());
}

#[tokio::test]
async fn recovered_lru_uses_last_access_not_segment_id_order() {
    let server = MockServer::start().await;
    let (client, destination) = server.client(PREFIX);
    let older = zms(ID2, b"older");
    let newer = zms(ID1, b"newer");
    let incoming = zms(ID3, b"third");
    let older_entry = entry(ID2, &older, true);
    let newer_entry = entry(ID1, &newer, true);
    let incoming_entry = entry(ID3, &incoming, true);
    for (entry, bytes) in [
        (&older_entry, &older),
        (&newer_entry, &newer),
        (&incoming_entry, &incoming),
    ] {
        server.insert(&destination.zms_key(entry.id).expect("key"), bytes);
    }
    let directory = tempfile::tempdir().expect("cache directory");
    let cache_limits = limits(
        older_entry.size + newer_entry.size,
        Duration::from_hours(1),
        1,
    );
    let cache =
        ArchiveDiskCache::open(directory.path(), &destination, cache_limits).expect("open cache");
    drop(cache.fetch(&older_entry, &client).await.expect("older"));
    drop(cache.fetch(&newer_entry, &client).await.expect("newer"));
    let root = cache.root().to_path_buf();
    drop(cache);
    let now = SystemTime::now();
    write_metadata(&root, &older_entry, now - Duration::from_secs(2)).expect("older timestamp");
    write_metadata(&root, &newer_entry, now - Duration::from_secs(1)).expect("newer timestamp");

    let cache = ArchiveDiskCache::open(directory.path(), &destination, cache_limits)
        .expect("restart cache");
    drop(
        cache
            .fetch(&incoming_entry, &client)
            .await
            .expect("incoming"),
    );
    assert_eq!(
        cache
            .snapshot()
            .into_iter()
            .map(|cached| cached.entry.id)
            .collect::<Vec<_>>(),
        vec![newer_entry.id, incoming_entry.id]
    );
}

#[tokio::test]
async fn concurrent_fetches_coalesce_bound_downloads_and_report_progress() {
    let server = MockServer::start().await;
    let (client, destination) = server.client(PREFIX);
    let client = Arc::new(client);
    let first = zms(ID1, b"first");
    let second = zms(ID2, b"second");
    let first_entry = entry(ID1, &first, true);
    let second_entry = entry(ID2, &second, true);
    let first_key = destination.zms_key(first_entry.id).expect("first key");
    let second_key = destination.zms_key(second_entry.id).expect("second key");
    server.insert(&first_key, &first);
    server.insert(&second_key, &second);
    server.block(&first_key);
    server.block(&second_key);
    let directory = tempfile::tempdir().expect("cache directory");
    let cache = ArchiveDiskCache::open(
        directory.path(),
        &destination,
        limits(1024 * 1024, Duration::from_hours(1), 1),
    )
    .expect("open cache");

    let spawn_fetch = |entry: ArchiveEntry| {
        let cache = cache.clone();
        let client = Arc::clone(&client);
        tokio::spawn(async move { cache.fetch(&entry, client.as_ref()).await })
    };
    let first_owner = spawn_fetch(first_entry.clone());
    let first_waiter = spawn_fetch(first_entry.clone());
    wait_get(&server, &first_key, 1).await;
    let second_owner = spawn_fetch(second_entry.clone());
    tokio::task::yield_now().await;
    assert_eq!(server.get_count(&second_key), 0);
    let active = cache
        .download_progress(first_entry.id)
        .expect("active progress");
    assert_eq!(active.total, first_entry.size);
    assert!(active.written <= active.total);
    assert_eq!(
        cache.download_progress(second_entry.id),
        Some(ArchiveDownloadProgress {
            written: 0,
            total: second_entry.size,
        })
    );

    server.release(&first_key);
    first_owner
        .await
        .expect("first owner task")
        .expect("first owner");
    first_waiter
        .await
        .expect("first waiter task")
        .expect("first waiter");
    wait_get(&server, &second_key, 1).await;
    server.release(&second_key);
    second_owner
        .await
        .expect("second owner task")
        .expect("second owner");
    assert_eq!(server.get_count(&first_key), 1);
    assert_eq!(server.get_count(&second_key), 1);
    assert!(cache.download_progress(first_entry.id).is_none());

    let third = zms(ID3, b"third");
    let third_entry = entry(ID3, &third, true);
    let third_key = destination.zms_key(third_entry.id).expect("third key");
    server.insert(&third_key, &third);
    server.block(&third_key);
    let third_owner = spawn_fetch(third_entry.clone());
    let third_waiter = spawn_fetch(third_entry.clone());
    wait_get(&server, &third_key, 1).await;
    third_owner.abort();
    assert!(third_owner.await.expect_err("owner aborted").is_cancelled());
    assert_eq!(
        third_waiter
            .await
            .expect("third waiter task")
            .expect_err("owner cancellation"),
        ArchiveFetchError::CacheIo
    );
    assert!(cache.download_progress(third_entry.id).is_none());
    server.release(&third_key);
    drop(
        cache
            .fetch(&third_entry, client.as_ref())
            .await
            .expect("retry"),
    );
    assert_eq!(server.get_count(&third_key), 2);
}

#[test]
fn cache_root_requires_an_owner_and_is_created_privately() {
    let directory = tempfile::tempdir().expect("cache directory");
    let destination = UploadDestination::new(
        "bucket",
        "prefix",
        crate::ArchiveProvider::GoogleCloudStorage,
    )
    .expect("destination");
    let root = directory
        .path()
        .join(format!("archive-{}", destination.journal_binding()));
    fs::create_dir(&root).expect("foreign root");
    fs::write(root.join("foreign"), b"keep").expect("foreign file");
    assert!(
        ArchiveDiskCache::open(
            directory.path(),
            &destination,
            limits(1024, Duration::from_secs(1), 1),
        )
        .is_err()
    );
    assert!(!root.join(OWNER_FILE).exists());
    assert!(!root.join(OWNER_LOCK).exists());
    assert_eq!(
        fs::read(root.join("foreign")).expect("foreign file"),
        b"keep"
    );

    fs::remove_dir_all(&root).expect("remove test fixture");
    let cache = ArchiveDiskCache::open(
        directory.path(),
        &destination,
        limits(1024, Duration::from_secs(1), 1),
    )
    .expect("create private root");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt as _;
        assert_eq!(
            fs::metadata(cache.root())
                .expect("root metadata")
                .permissions()
                .mode()
                & 0o777,
            0o700
        );
    }
}

#[test]
fn cache_root_does_not_follow_a_symlink() {
    let directory = tempfile::tempdir().expect("cache directory");
    let destination = UploadDestination::new(
        "bucket",
        "prefix",
        crate::ArchiveProvider::GoogleCloudStorage,
    )
    .expect("destination");
    let real = TempDir::new().expect("real directory");
    #[cfg(unix)]
    std::os::unix::fs::symlink(real.path(), directory.path().join("linked")).expect("symlink");
    #[cfg(unix)]
    assert!(
        ArchiveDiskCache::open(
            directory.path().join("linked"),
            &destination,
            limits(1024, Duration::from_secs(1), 1),
        )
        .is_err()
    );
}
