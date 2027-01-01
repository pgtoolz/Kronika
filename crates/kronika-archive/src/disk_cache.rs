//! Persistent cache for verified ZMS files, separated by archive destination.

use std::{
    collections::{BTreeMap, HashMap},
    fmt, fs,
    fs::{File, OpenOptions},
    io::{self, Read as _, Write as _},
    path::{Path, PathBuf},
    sync::{Arc, Mutex, MutexGuard},
    time::{Duration, SystemTime},
};

use kronika_layout::{SegmentAddress, SegmentId};
use serde::{Deserialize, Serialize};
use sha2::{Digest as _, Sha256};
use tokio::sync::{Semaphore, watch};
use tokio::task::JoinError;

use crate::{ArchiveClient, ArchiveEntry, ArchiveFetchError, TransportError, UploadDestination};

const FORMAT_VERSION: u32 = 1;
const OWNER_FILE: &str = ".owner.json";
const OWNER_LOCK: &str = ".owner.lock";
const MAX_METADATA_BYTES: u64 = 64 * 1024;
const HASH_CHUNK_BYTES: usize = 64 * 1024;
const DOWNLOAD_TEMP_PREFIX: &str = ".archive-download-";
const INDEX_TEMP_PREFIX: &str = ".archive-index-";
const METADATA_TEMP_PREFIX: &str = ".archive-meta-";

/// Disk and download limits shared by all clones of a cache.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ArchiveDiskCacheLimits {
    /// Byte budget for ZMS and IDX files, including space reserved for writes.
    pub max_bytes: u64,
    /// Idle time after which an unpinned entry can be removed by [`ArchiveDiskCache::prune`].
    pub idle_ttl: Duration,
    /// Maximum number of object-storage downloads in flight.
    pub max_concurrent_downloads: usize,
}

/// Metadata available offline for a cached segment.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CachedArchiveSegment {
    /// Catalog metadata validated against the cached ZMS.
    pub entry: Arc<ArchiveEntry>,
    /// Size in bytes of the optional IDX file.
    pub index_bytes: Option<u64>,
}

/// Progress of an active or queued download.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ArchiveDownloadProgress {
    /// Temporary file size, or zero while queued or if the size is unavailable.
    pub written: u64,
    /// Expected ZMS size in bytes.
    pub total: u64,
}

/// A persistent cache for one archive destination. Clones share an exclusive
/// lock on its directory. The cache scans and removes files only inside that
/// directory.
#[derive(Clone)]
pub struct ArchiveDiskCache {
    inner: Arc<Inner>,
}

struct Inner {
    root: PathBuf,
    binding: String,
    limits: ArchiveDiskCacheLimits,
    state: Mutex<State>,
    downloads: Semaphore,
    _owner: File,
}

#[derive(Default)]
struct State {
    entries: BTreeMap<SegmentId, CacheEntry>,
    downloads: HashMap<SegmentId, Arc<Download>>,
    bytes: u64,
    reserved: u64,
    clock: u64,
}

struct CacheEntry {
    entry: Arc<ArchiveEntry>,
    index_bytes: Option<u64>,
    last_access: SystemTime,
    last_used: u64,
    leases: usize,
}

struct Download {
    entry: ArchiveEntry,
    temporary: Mutex<Option<PathBuf>>,
    completion: watch::Sender<Option<Result<(), ArchiveFetchError>>>,
}

/// Pins a segment against eviction until the last clone drops. Paths follow
/// the `YYYY/MM/DD` layout.
#[derive(Clone)]
pub struct ArchiveCacheLease {
    inner: Arc<LeaseInner>,
}

struct LeaseInner {
    cache: Arc<Inner>,
    entry: Arc<ArchiveEntry>,
    has_index: bool,
}

impl fmt::Debug for ArchiveCacheLease {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ArchiveCacheLease")
            .field("id", &self.inner.entry.id)
            .field("has_index", &self.inner.has_index)
            .finish_non_exhaustive()
    }
}

impl ArchiveCacheLease {
    /// Catalog entry matched when the lease was acquired.
    #[must_use]
    pub fn entry(&self) -> &ArchiveEntry {
        &self.inner.entry
    }

    /// Canonical path of the pinned ZMS.
    #[must_use]
    pub fn zms_path(&self) -> PathBuf {
        segment_path(&self.inner.cache.root, self.inner.entry.id, "zms")
    }

    /// Path to the IDX file if present when the lease was acquired.
    #[must_use]
    pub fn idx_path(&self) -> Option<PathBuf> {
        self.inner
            .has_index
            .then(|| segment_path(&self.inner.cache.root, self.inner.entry.id, "idx"))
    }
}

impl Drop for LeaseInner {
    fn drop(&mut self) {
        let mut state = lock_unpoisoned(&self.cache.state);
        if let Some(cached) = state.entries.get_mut(&self.entry.id) {
            cached.leases = cached.leases.saturating_sub(1);
        }
    }
}

impl fmt::Debug for ArchiveDiskCache {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ArchiveDiskCache")
            .field("root", &self.inner.root)
            .field("limits", &self.inner.limits)
            .finish_non_exhaustive()
    }
}

impl ArchiveDiskCache {
    /// Opens or creates `cache_dir/archive-<journal_binding>` without contacting
    /// storage. Keep `cache_dir` outside every local `DATA_ROOT`.
    ///
    /// Recovery blocks while it validates ZMS files, including section checksums
    /// and any known SHA-256 digests. It discards corrupt entries.
    ///
    /// # Errors
    ///
    /// Fails if download concurrency is zero, the directory belongs to another
    /// destination or is locked, or a filesystem operation fails.
    pub fn open(
        cache_dir: impl AsRef<Path>,
        destination: &UploadDestination,
        limits: ArchiveDiskCacheLimits,
    ) -> io::Result<Self> {
        if limits.max_concurrent_downloads == 0 {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "archive cache download concurrency must be positive",
            ));
        }
        ensure_directory(cache_dir.as_ref())?;
        let binding = destination.journal_binding();
        let root = cache_dir.as_ref().join(format!("archive-{binding}"));
        let root_empty = match fs::symlink_metadata(&root) {
            Ok(metadata) => {
                if metadata.file_type().is_symlink() || !metadata.is_dir() {
                    return Err(io::Error::new(
                        io::ErrorKind::InvalidInput,
                        "archive cache root must be a real directory",
                    ));
                }
                fs::read_dir(&root)?.next().transpose()?.is_none()
            }
            Err(error) if error.kind() == io::ErrorKind::NotFound => {
                create_private_root(&root)?;
                true
            }
            Err(error) => return Err(error),
        };
        let owner_path = root.join(OWNER_FILE);
        if !root_empty {
            match fs::symlink_metadata(&owner_path) {
                Ok(_) => {}
                Err(error) if error.kind() == io::ErrorKind::NotFound => {
                    return Err(io::Error::new(
                        io::ErrorKind::InvalidData,
                        "nonempty archive cache root has no owner",
                    ));
                }
                Err(error) => return Err(error),
            }
        }
        let owner = OwnerFile {
            version: FORMAT_VERSION,
            binding: binding.clone(),
        };
        match OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&owner_path)
        {
            Ok(mut file) => {
                serde_json::to_writer(&mut file, &owner).map_err(io::Error::other)?;
                file.flush()?;
            }
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {
                let existing: OwnerFile = read_json(&owner_path)?;
                if existing != owner {
                    return Err(io::Error::new(
                        io::ErrorKind::InvalidData,
                        "archive cache root belongs to another destination or format",
                    ));
                }
            }
            Err(error) => return Err(error),
        }
        let owner_lock = open_nofollow(&root.join(OWNER_LOCK), true)?;
        owner_lock.try_lock()?;
        let cache = Self {
            inner: Arc::new(Inner {
                root,
                binding,
                limits,
                state: Mutex::new(State::default()),
                downloads: Semaphore::new(limits.max_concurrent_downloads),
                _owner: owner_lock,
            }),
        };
        cache.recover()?;
        cache.normalize_recovered_clock();
        cache.prune()?;
        Ok(cache)
    }

    /// Cache directory for diagnostics. Read files through an [`ArchiveCacheLease`].
    #[must_use]
    pub fn root(&self) -> &Path {
        &self.inner.root
    }

    /// Lists cached segments in segment ID order without contacting storage.
    #[must_use]
    pub fn snapshot(&self) -> Vec<CachedArchiveSegment> {
        lock_unpoisoned(&self.inner.state)
            .entries
            .values()
            .map(|cached| CachedArchiveSegment {
                entry: Arc::clone(&cached.entry),
                index_bytes: cached.index_bytes,
            })
            .collect()
    }

    /// Pins a matching entry without contacting storage. If the ID matches but
    /// the metadata differs, evicts the unleased entry and returns `None`.
    ///
    /// # Errors
    ///
    /// File operations can fail with [`ArchiveFetchError::CacheIo`]. A lease
    /// that prevents eviction returns [`ArchiveFetchError::CacheBudgetExceeded`].
    pub fn cached(
        &self,
        entry: &ArchiveEntry,
    ) -> Result<Option<ArchiveCacheLease>, ArchiveFetchError> {
        let mut state = lock_unpoisoned(&self.inner.state);
        lease_locked(&self.inner, &mut state, entry)
    }

    /// Pins a cached segment or downloads and verifies it first. Concurrent
    /// requests for the same entry share a download. Network I/O does not hold
    /// the cache lock.
    ///
    /// # Errors
    ///
    /// Fails on a destination or metadata mismatch, a storage or verification
    /// error, insufficient space, or a local I/O error.
    pub async fn fetch(
        &self,
        entry: &ArchiveEntry,
        client: &ArchiveClient,
    ) -> Result<ArchiveCacheLease, ArchiveFetchError> {
        if self.inner.binding != client.destination().journal_binding() {
            return Err(ArchiveFetchError::Storage(TransportError::InvalidKey));
        }
        loop {
            if let Some(lease) = self.cached(entry)? {
                return Ok(lease);
            }
            let (download, owner) = {
                let mut state = lock_unpoisoned(&self.inner.state);
                let registration = if let Some(download) = state.downloads.get(&entry.id) {
                    if download.entry != *entry {
                        return Err(ArchiveFetchError::MetadataMismatch);
                    }
                    (Arc::clone(download), false)
                } else {
                    let (completion, _) = watch::channel(None);
                    let download = Arc::new(Download {
                        entry: entry.clone(),
                        temporary: Mutex::new(None),
                        completion,
                    });
                    state.downloads.insert(entry.id, Arc::clone(&download));
                    (download, true)
                };
                drop(state);
                registration
            };
            if owner {
                return self.download(entry.clone(), client, download).await;
            }
            let mut completion = download.completion.subscribe();
            if completion.borrow().is_none() {
                completion
                    .changed()
                    .await
                    .map_err(|_error| ArchiveFetchError::CacheIo)?;
            }
            let result = *completion.borrow();
            if let Some(Err(error)) = result {
                return Err(error);
            }
        }
    }

    /// Atomically installs IDX bytes without validating their format. Returns
    /// `false` if the entry is missing or there is no room for the new file.
    ///
    /// # Errors
    ///
    /// Propagates errors from [`Self::cached`]. Eviction or write failures
    /// return [`ArchiveFetchError::CacheIo`].
    pub fn put_index(&self, entry: &ArchiveEntry, bytes: &[u8]) -> Result<bool, ArchiveFetchError> {
        let Some(lease) = self.cached(entry)? else {
            return Ok(false);
        };
        let incoming = u64::try_from(bytes.len())
            .map_err(|_overflow| ArchiveFetchError::Storage(TransportError::SizeLimit))?;
        let reservation = match Reservation::new(&self.inner, incoming, Some(entry.id)) {
            Ok(reservation) => reservation,
            Err(ArchiveFetchError::CacheBudgetExceeded) => return Ok(false),
            Err(error) => return Err(error),
        };
        let directory =
            ensure_segment_directory(&self.inner.root, entry.id).map_err(cache_error)?;
        let mut temporary = tempfile::Builder::new()
            .prefix(INDEX_TEMP_PREFIX)
            .tempfile_in(&directory)
            .map_err(cache_error)?;
        temporary.write_all(bytes).map_err(cache_error)?;
        temporary.flush().map_err(cache_error)?;
        temporary.as_file().sync_all().map_err(cache_error)?;
        let idx_path = segment_path(&self.inner.root, entry.id, "idx");
        let mut state = lock_unpoisoned(&self.inner.state);
        temporary
            .persist(&idx_path)
            .map_err(|error| cache_error(error.error))?;
        let cached = state
            .entries
            .get_mut(&entry.id)
            .ok_or(ArchiveFetchError::CacheIo)?;
        let old = cached.index_bytes.unwrap_or(0);
        cached.index_bytes = Some(incoming);
        state.bytes = state.bytes.saturating_sub(old).saturating_add(incoming);
        drop(state);
        drop(reservation);
        drop(lease);
        Ok(true)
    }

    /// Removes expired entries, then evicts the least recently used entries
    /// until the cache fits its budget or only pinned entries remain.
    ///
    /// # Errors
    ///
    /// Returns an I/O error if a managed cache file cannot be removed.
    pub fn prune(&self) -> io::Result<()> {
        let mut state = lock_unpoisoned(&self.inner.state);
        let now = SystemTime::now();
        let expired = state
            .entries
            .iter()
            .filter(|(_, cached)| {
                cached.leases == 0
                    && now
                        .duration_since(cached.last_access)
                        .is_ok_and(|idle| idle >= self.inner.limits.idle_ttl)
            })
            .map(|(id, _)| *id)
            .collect::<Vec<_>>();
        for id in expired {
            evict(&self.inner, &mut state, id)?;
        }
        while state.bytes.saturating_add(state.reserved) > self.inner.limits.max_bytes {
            let Some(id) = eviction_candidate(&state, None) else {
                break;
            };
            evict(&self.inner, &mut state, id)?;
        }
        Ok(())
    }

    /// Reads the temporary file size, or returns `None` if no download is registered.
    #[must_use]
    pub fn download_progress(&self, id: SegmentId) -> Option<ArchiveDownloadProgress> {
        let download = lock_unpoisoned(&self.inner.state)
            .downloads
            .get(&id)
            .cloned()?;
        let written = lock_unpoisoned(&download.temporary)
            .as_ref()
            .and_then(|path| fs::metadata(path).ok())
            .map_or(0, |metadata| metadata.len());
        Some(ArchiveDownloadProgress {
            written,
            total: download.entry.size,
        })
    }

    async fn download(
        &self,
        entry: ArchiveEntry,
        client: &ArchiveClient,
        download: Arc<Download>,
    ) -> Result<ArchiveCacheLease, ArchiveFetchError> {
        let mut registration = Registration {
            inner: Arc::clone(&self.inner),
            id: entry.id,
            download: Arc::clone(&download),
            finished: false,
        };
        let _permit = self
            .inner
            .downloads
            .acquire()
            .await
            .map_err(|_error| ArchiveFetchError::CacheIo)?;
        if let Some(lease) = self.cached(&entry)? {
            registration.finish(Ok(()));
            return Ok(lease);
        }
        let result = self.download_to_disk(&entry, client, &download).await;
        registration.finish(result.as_ref().map(|_| ()).map_err(|error| *error));
        result
    }

    async fn download_to_disk(
        &self,
        entry: &ArchiveEntry,
        client: &ArchiveClient,
        download: &Download,
    ) -> Result<ArchiveCacheLease, ArchiveFetchError> {
        let reservation = Reservation::new(&self.inner, entry.size, None)?;
        let directory =
            ensure_segment_directory(&self.inner.root, entry.id).map_err(cache_error)?;
        let temporary = tempfile::Builder::new()
            .prefix(DOWNLOAD_TEMP_PREFIX)
            .tempfile_in(&directory)
            .map_err(cache_error)?;
        *lock_unpoisoned(&download.temporary) = Some(temporary.path().to_path_buf());
        let key = client
            .destination()
            .zms_key(entry.id)
            .map_err(|_error| ArchiveFetchError::Storage(TransportError::InvalidKey))?;
        let mut writer = tokio::fs::File::from_std(temporary.reopen().map_err(cache_error)?);
        let downloaded = client
            .download_zms(&key, entry.size, &mut writer)
            .await
            .map_err(|error| match error {
                TransportError::Io => ArchiveFetchError::CacheIo,
                other => ArchiveFetchError::Storage(other),
            })?;
        tokio::io::AsyncWriteExt::flush(&mut writer)
            .await
            .map_err(cache_error)?;
        writer.sync_all().await.map_err(cache_error)?;
        drop(writer);
        if entry
            .sha256
            .is_some_and(|expected| expected != downloaded.sha256)
        {
            return Err(ArchiveFetchError::Integrity);
        }

        let expected = entry.clone();
        let max_bytes = self.inner.limits.max_bytes;
        let root = self.inner.root.clone();
        let (temporary, reservation) = tokio::task::spawn_blocking(move || {
            super::read::validate_zms_file(temporary.as_file(), &expected, max_bytes)?;
            Ok::<_, ArchiveFetchError>((temporary, reservation))
        })
        .await
        .map_err(join_error)??;
        let zms_path = segment_path(&root, entry.id, "zms");
        temporary
            .persist(&zms_path)
            .map_err(|error| cache_error(error.error))?;
        let now = SystemTime::now();
        if let Err(error) = write_metadata(&root, entry, now) {
            let _cleanup = fs::remove_file(&zms_path);
            return Err(cache_error(error));
        }

        let mut state = lock_unpoisoned(&self.inner.state);
        if state.entries.contains_key(&entry.id) {
            return Err(ArchiveFetchError::MetadataMismatch);
        }
        state.clock = state.clock.saturating_add(1);
        let clock = state.clock;
        state.bytes = state.bytes.saturating_add(entry.size);
        let shared_entry = Arc::new(entry.clone());
        state.entries.insert(
            entry.id,
            CacheEntry {
                entry: Arc::clone(&shared_entry),
                index_bytes: None,
                last_access: now,
                last_used: clock,
                leases: 1,
            },
        );
        drop(state);
        drop(reservation);
        Ok(ArchiveCacheLease {
            inner: Arc::new(LeaseInner {
                cache: Arc::clone(&self.inner),
                entry: shared_entry,
                has_index: false,
            }),
        })
    }

    fn recover(&self) -> io::Result<()> {
        for year in fs::read_dir(self.root())? {
            let year = year?;
            if is_owner_file(&year, OWNER_FILE) || is_owner_file(&year, OWNER_LOCK) {
                continue;
            }
            if !year.file_type()?.is_dir() {
                continue;
            }
            for month in fs::read_dir(year.path())? {
                let month = month?;
                if !month.file_type()?.is_dir() {
                    continue;
                }
                for day in fs::read_dir(month.path())? {
                    let day = day?;
                    if !day.file_type()?.is_dir() {
                        continue;
                    }
                    self.recover_day(&day.path())?;
                }
            }
        }
        Ok(())
    }

    fn normalize_recovered_clock(&self) {
        let mut state = lock_unpoisoned(&self.inner.state);
        let mut ids = state
            .entries
            .iter()
            .map(|(id, cached)| (cached.last_access, *id))
            .collect::<Vec<_>>();
        ids.sort_unstable();
        state.clock = 0;
        for (_, id) in ids {
            state.clock = state.clock.saturating_add(1);
            let clock = state.clock;
            if let Some(cached) = state.entries.get_mut(&id) {
                cached.last_used = clock;
            }
        }
    }

    fn recover_day(&self, directory: &Path) -> io::Result<()> {
        let mut entries = BTreeMap::new();
        for item in fs::read_dir(directory)? {
            let item = item?;
            let path = item.path();
            let name = item.file_name();
            if name.to_string_lossy().starts_with(DOWNLOAD_TEMP_PREFIX)
                || name.to_string_lossy().starts_with(INDEX_TEMP_PREFIX)
                || name.to_string_lossy().starts_with(METADATA_TEMP_PREFIX)
            {
                fs::remove_file(path)?;
                continue;
            }
            let Some(extension) = path.extension().and_then(|value| value.to_str()) else {
                continue;
            };
            if !matches!(extension, "zms" | "idx" | "json") {
                continue;
            }
            let Some(id) = canonical_entry_id(self.root(), &path) else {
                continue;
            };
            entries
                .entry(id)
                .and_modify(|has_zms| *has_zms |= extension == "zms")
                .or_insert(extension == "zms");
        }
        for (id, has_zms) in entries {
            if !has_zms {
                let paths = EntryPaths::new(self.root(), id);
                remove_if_exists(&paths.idx)?;
                remove_if_exists(&paths.metadata)?;
                continue;
            }
            match self.recover_entry(id) {
                Ok(()) => {}
                Err(error) if error.kind() == io::ErrorKind::InvalidData => {
                    remove_entry_files(self.root(), id)?;
                }
                Err(error) => return Err(error),
            }
        }
        Ok(())
    }

    fn recover_entry(&self, id: SegmentId) -> io::Result<()> {
        let paths = EntryPaths::new(self.root(), id);
        let metadata: EntryMetadata = read_json(&paths.metadata).map_err(|error| {
            if error.kind() == io::ErrorKind::NotFound {
                invalid_cache()
            } else {
                error
            }
        })?;
        if metadata.version != FORMAT_VERSION || metadata.entry.id != id {
            return Err(invalid_cache());
        }
        let file = open_nofollow(&paths.zms, false).map_err(|error| {
            if error.kind() == io::ErrorKind::NotFound {
                invalid_cache()
            } else {
                error
            }
        })?;
        if file.metadata()?.len() != metadata.entry.size {
            return Err(invalid_cache());
        }
        if metadata.entry.sha256.is_some() {
            let actual = sha256(&mut file.try_clone()?)?;
            if metadata.entry.sha256 != Some(actual) {
                return Err(invalid_cache());
            }
        }
        super::read::validate_zms_file(&file, &metadata.entry, metadata.entry.size).map_err(
            |error| match error {
                ArchiveFetchError::CacheIo => io::Error::other("archive cache ZMS read failed"),
                _ => invalid_cache(),
            },
        )?;
        let index_bytes = match open_nofollow(&paths.idx, false) {
            Ok(index) => Some(index.metadata()?.len()),
            Err(error) if error.kind() == io::ErrorKind::NotFound => None,
            Err(error) => return Err(error),
        };
        let mut state = lock_unpoisoned(&self.inner.state);
        state.bytes = state
            .bytes
            .saturating_add(metadata.entry.size)
            .saturating_add(index_bytes.unwrap_or(0));
        state.entries.insert(
            id,
            CacheEntry {
                entry: Arc::new(metadata.entry),
                index_bytes,
                last_access: metadata.last_access,
                last_used: 0,
                leases: 0,
            },
        );
        drop(state);
        Ok(())
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct OwnerFile {
    version: u32,
    binding: String,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct EntryMetadata {
    version: u32,
    entry: ArchiveEntry,
    #[serde(with = "system_time_micros")]
    last_access: SystemTime,
}

struct EntryPaths {
    zms: PathBuf,
    idx: PathBuf,
    metadata: PathBuf,
}

impl EntryPaths {
    fn new(root: &Path, id: SegmentId) -> Self {
        Self {
            zms: segment_path(root, id, "zms"),
            idx: segment_path(root, id, "idx"),
            metadata: segment_path(root, id, "json"),
        }
    }
}

struct Reservation {
    inner: Arc<Inner>,
    bytes: u64,
}

impl Reservation {
    fn new(
        inner: &Arc<Inner>,
        bytes: u64,
        protected: Option<SegmentId>,
    ) -> Result<Self, ArchiveFetchError> {
        if bytes > inner.limits.max_bytes {
            return Err(ArchiveFetchError::CacheBudgetExceeded);
        }
        let mut state = lock_unpoisoned(&inner.state);
        while state
            .bytes
            .saturating_add(state.reserved)
            .saturating_add(bytes)
            > inner.limits.max_bytes
        {
            let Some(id) = eviction_candidate(&state, protected) else {
                return Err(ArchiveFetchError::CacheBudgetExceeded);
            };
            evict(inner, &mut state, id).map_err(cache_error)?;
        }
        state.reserved = state.reserved.saturating_add(bytes);
        drop(state);
        Ok(Self {
            inner: Arc::clone(inner),
            bytes,
        })
    }
}

impl Drop for Reservation {
    fn drop(&mut self) {
        let mut state = lock_unpoisoned(&self.inner.state);
        state.reserved = state.reserved.saturating_sub(self.bytes);
    }
}

struct Registration {
    inner: Arc<Inner>,
    id: SegmentId,
    download: Arc<Download>,
    finished: bool,
}

impl Registration {
    fn finish(&mut self, result: Result<(), ArchiveFetchError>) {
        let mut state = lock_unpoisoned(&self.inner.state);
        if state
            .downloads
            .get(&self.id)
            .is_some_and(|current| Arc::ptr_eq(current, &self.download))
        {
            state.downloads.remove(&self.id);
        }
        drop(state);
        self.download.completion.send_replace(Some(result));
        self.finished = true;
    }
}

impl Drop for Registration {
    fn drop(&mut self) {
        if !self.finished {
            self.finish(Err(ArchiveFetchError::CacheIo));
        }
    }
}

fn lease_locked(
    inner: &Arc<Inner>,
    state: &mut State,
    entry: &ArchiveEntry,
) -> Result<Option<ArchiveCacheLease>, ArchiveFetchError> {
    let mismatch = state
        .entries
        .get(&entry.id)
        .is_some_and(|cached| cached.entry.as_ref() != entry);
    if mismatch {
        if state
            .entries
            .get(&entry.id)
            .is_some_and(|cached| cached.leases != 0)
        {
            return Err(ArchiveFetchError::CacheBudgetExceeded);
        }
        evict(inner, state, entry.id).map_err(cache_error)?;
        return Ok(None);
    }
    if !state.entries.contains_key(&entry.id) {
        return Ok(None);
    }
    let paths = EntryPaths::new(&inner.root, entry.id);
    open_nofollow(&paths.zms, false).map_err(cache_error)?;
    let idx = match open_nofollow(&paths.idx, false) {
        Ok(file) => Some(file),
        Err(error) if error.kind() == io::ErrorKind::NotFound => None,
        Err(error) => return Err(cache_error(error)),
    };
    let has_index = idx.is_some();
    let now = SystemTime::now();
    write_metadata(&inner.root, entry, now).map_err(cache_error)?;
    state.clock = state.clock.saturating_add(1);
    let clock = state.clock;
    let cached = state
        .entries
        .get_mut(&entry.id)
        .ok_or(ArchiveFetchError::CacheIo)?;
    cached.last_access = now;
    cached.last_used = clock;
    cached.leases = cached.leases.saturating_add(1);
    let entry = Arc::clone(&cached.entry);
    Ok(Some(ArchiveCacheLease {
        inner: Arc::new(LeaseInner {
            cache: Arc::clone(inner),
            entry,
            has_index,
        }),
    }))
}

fn eviction_candidate(state: &State, protected: Option<SegmentId>) -> Option<SegmentId> {
    state
        .entries
        .iter()
        .filter(|(id, cached)| Some(**id) != protected && cached.leases == 0)
        .min_by_key(|(_, cached)| cached.last_used)
        .map(|(id, _)| *id)
}

fn evict(inner: &Inner, state: &mut State, id: SegmentId) -> io::Result<()> {
    remove_entry_files(&inner.root, id)?;
    if let Some(cached) = state.entries.remove(&id) {
        state.bytes = state
            .bytes
            .saturating_sub(cached.entry.size)
            .saturating_sub(cached.index_bytes.unwrap_or(0));
    }
    Ok(())
}

fn remove_entry_files(root: &Path, id: SegmentId) -> io::Result<()> {
    let paths = EntryPaths::new(root, id);
    for path in [paths.zms, paths.idx, paths.metadata] {
        remove_if_exists(&path)?;
    }
    Ok(())
}

fn remove_if_exists(path: &Path) -> io::Result<()> {
    match fs::remove_file(path) {
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
        result => result,
    }
}

fn write_metadata(root: &Path, entry: &ArchiveEntry, last_access: SystemTime) -> io::Result<()> {
    let directory = ensure_segment_directory(root, entry.id)?;
    let metadata = EntryMetadata {
        version: FORMAT_VERSION,
        entry: entry.clone(),
        last_access,
    };
    let mut temporary = tempfile::Builder::new()
        .prefix(METADATA_TEMP_PREFIX)
        .tempfile_in(&directory)?;
    serde_json::to_writer(&mut temporary, &metadata).map_err(io::Error::other)?;
    temporary.flush()?;
    temporary
        .persist(segment_path(root, entry.id, "json"))
        .map_err(|error| error.error)?;
    Ok(())
}

fn read_json<T: serde::de::DeserializeOwned>(path: &Path) -> io::Result<T> {
    let file = open_nofollow(path, false)?;
    let mut bytes = file.take(MAX_METADATA_BYTES + 1);
    let mut json = Vec::new();
    bytes.read_to_end(&mut json)?;
    if json.len() as u64 > MAX_METADATA_BYTES {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "archive cache metadata exceeds its bound",
        ));
    }
    serde_json::from_slice(&json).map_err(|error| io::Error::new(io::ErrorKind::InvalidData, error))
}

fn sha256(reader: &mut File) -> io::Result<[u8; 32]> {
    let mut hash = Sha256::new();
    let mut buffer = vec![0_u8; HASH_CHUNK_BYTES];
    loop {
        let count = reader.read(&mut buffer)?;
        if count == 0 {
            break;
        }
        hash.update(&buffer[..count]);
    }
    Ok(hash.finalize().into())
}

fn segment_path(root: &Path, id: SegmentId, extension: &str) -> PathBuf {
    day_path(root, id)
        .unwrap_or_else(|_error| root.to_path_buf())
        .join(format!("{id}.{extension}"))
}

fn day_path(root: &Path, id: SegmentId) -> io::Result<PathBuf> {
    let address = SegmentAddress::new(id).map_err(io::Error::other)?;
    Ok(root
        .join(address.day.year_component())
        .join(address.day.month_component())
        .join(address.day.day_component()))
}

fn canonical_entry_id(root: &Path, path: &Path) -> Option<SegmentId> {
    let relative = path.strip_prefix(root).ok()?;
    let mut components = relative.components();
    let year = components.next()?.as_os_str().to_str()?;
    let month = components.next()?.as_os_str().to_str()?;
    let day = components.next()?.as_os_str().to_str()?;
    let name = components.next()?.as_os_str().to_str()?;
    if components.next().is_some() {
        return None;
    }
    let id = SegmentId::new(name.split_once('.')?.0.parse().ok()?).ok()?;
    let address = SegmentAddress::new(id).ok()?;
    (year == address.day.year_component()
        && month == address.day.month_component()
        && day == address.day.day_component())
    .then_some(id)
}

fn create_private_root(path: &Path) -> io::Result<()> {
    let mut builder = fs::DirBuilder::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt as _;
        builder.mode(0o700);
    }
    builder.create(path)
}

fn ensure_segment_directory(root: &Path, id: SegmentId) -> io::Result<PathBuf> {
    let address = SegmentAddress::new(id).map_err(io::Error::other)?;
    let year = root.join(address.day.year_component());
    ensure_directory(&year)?;
    let month = year.join(address.day.month_component());
    ensure_directory(&month)?;
    let day = month.join(address.day.day_component());
    ensure_directory(&day)?;
    Ok(day)
}

fn ensure_directory(path: &Path) -> io::Result<()> {
    match fs::create_dir(path) {
        Ok(()) => {}
        Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {}
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            if let Some(parent) = path.parent() {
                ensure_directory(parent)?;
            }
            fs::create_dir(path)?;
        }
        Err(error) => return Err(error),
    }
    let metadata = fs::symlink_metadata(path)?;
    if metadata.file_type().is_symlink() || !metadata.is_dir() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "archive cache directories must not be symlinks or regular files",
        ));
    }
    Ok(())
}

fn open_nofollow(path: &Path, create: bool) -> io::Result<File> {
    let mut options = OpenOptions::new();
    options.read(true).write(create).create(create);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt as _;
        options.custom_flags(libc::O_NOFOLLOW);
    }
    options.open(path)
}

fn is_owner_file(entry: &fs::DirEntry, name: &str) -> bool {
    entry.file_name() == name
}

fn invalid_cache() -> io::Error {
    io::Error::new(
        io::ErrorKind::InvalidData,
        "invalid or incomplete archive cache entry",
    )
}

fn cache_error(error: impl Into<io::Error>) -> ArchiveFetchError {
    let _error = error.into();
    ArchiveFetchError::CacheIo
}

fn join_error(_error: JoinError) -> ArchiveFetchError {
    ArchiveFetchError::CacheIo
}

fn lock_unpoisoned<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

mod system_time_micros {
    use std::time::{Duration, SystemTime, UNIX_EPOCH};

    use serde::{Deserialize, Deserializer, Serializer};

    pub(super) fn serialize<S>(time: &SystemTime, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: Serializer,
    {
        let micros = match time.duration_since(UNIX_EPOCH) {
            Ok(duration) => i64::try_from(duration.as_micros()).unwrap_or(i64::MAX),
            Err(error) => -i64::try_from(error.duration().as_micros()).unwrap_or(i64::MAX),
        };
        serializer.serialize_i64(micros)
    }

    pub(super) fn deserialize<'de, D>(deserializer: D) -> Result<SystemTime, D::Error>
    where
        D: Deserializer<'de>,
    {
        let micros = i64::deserialize(deserializer)?;
        let duration = Duration::from_micros(micros.unsigned_abs());
        if micros >= 0 {
            UNIX_EPOCH.checked_add(duration)
        } else {
            UNIX_EPOCH.checked_sub(duration)
        }
        .ok_or_else(|| serde::de::Error::custom("archive cache timestamp is out of range"))
    }
}

#[cfg(test)]
mod tests;
