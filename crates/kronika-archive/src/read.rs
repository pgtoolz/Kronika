//! On-demand ZMS reads with a bounded file cache.

use std::{
    collections::{HashMap, HashSet},
    fmt,
    fs::File,
    io,
    ops::RangeBounds,
    path::{Path, PathBuf},
    sync::Arc,
    time::{Duration, Instant},
};

use kronika_format::ReadAt;
use kronika_layout::SegmentId;
use tokio::io::AsyncWriteExt as _;

use crate::{
    ArchiveClient, ArchiveEntry, CatalogStoreError, DecodeLimits, Predecessor, TransportError,
    snapshot::CatalogReader,
};

/// Limits for cached files and missing objects, per reader.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ArchiveCacheLimits {
    /// Maximum sum of cached ZMS sizes in bytes.
    pub max_bytes: u64,
    /// Maximum number of open cached files; the negative cache uses the same bound.
    pub max_files: usize,
}

/// A verified ZMS for positional reads. Clones share a file descriptor without
/// sharing a read offset. The file remains open after eviction until the last
/// handle is dropped.
#[derive(Debug, Clone)]
pub struct ArchiveSegment {
    /// ID of the open segment.
    pub id: SegmentId,
    file: Arc<File>,
}

impl ReadAt for ArchiveSegment {
    fn read_exact_at(&self, buf: &mut [u8], offset: u64) -> io::Result<()> {
        self.file.as_ref().read_exact_at(buf, offset)
    }

    fn byte_len(&self) -> io::Result<u64> {
        self.file.as_ref().byte_len()
    }
}

/// A segment that could not be fetched.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ArchiveFetchFailure {
    /// ID of the failed segment.
    pub id: SegmentId,
    /// Reason for the failure, including the underlying [`TransportError`] if any.
    pub error: ArchiveFetchError,
}

/// A per-segment fetch or verification failure.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ArchiveFetchError {
    /// Object storage or request error.
    Storage(TransportError),
    /// A digest, ZMS structure or section checksum failed validation.
    Integrity,
    /// The ZMS catalog disagrees with the entry's time bounds, types or section totals.
    MetadataMismatch,
    /// The requested files do not fit in the cache.
    CacheBudgetExceeded,
    /// A local cache operation failed.
    CacheIo,
}

impl fmt::Display for ArchiveFetchError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Storage(error) => error.fmt(f),
            Self::Integrity => f.write_str("archive ZMS failed integrity validation"),
            Self::MetadataMismatch => {
                f.write_str("ZMS metadata does not match the archive catalog")
            }
            Self::CacheBudgetExceeded => {
                f.write_str("not enough cache space for the selected ZMS files")
            }
            Self::CacheIo => f.write_str("archive cache file operation failed"),
        }
    }
}

impl std::error::Error for ArchiveFetchError {}

/// Results for selected segments not already available locally.
#[derive(Debug, Default)]
pub struct ArchiveFetch {
    /// Verified files from the cache or object storage.
    pub segments: Vec<ArchiveSegment>,
    /// Failures by segment ID.
    pub failures: Vec<ArchiveFetchFailure>,
}

/// Reads archived ZMS files into a private cache of unnamed temporary files.
///
/// Give each concurrent reader its own directory outside `DATA_ROOT`.
/// The reader validates each ZMS against the catalog and checks SHA-256
/// when the catalog contains a digest.
#[derive(Debug)]
pub struct ArchiveReader {
    catalog: CatalogReader,
    cache_dir: PathBuf,
    limits: ArchiveCacheLimits,
    max_segment_bytes: u64,
    missing_ttl: Duration,
    cache: FileCache,
    missing: HashMap<SegmentId, MissingEntry>,
}

impl ArchiveReader {
    /// Creates the cache directory without contacting storage. `max_segment_bytes`
    /// limits both downloads and ZMS validation. A zero file or byte budget
    /// prevents downloads of nonempty segments.
    ///
    /// # Errors
    ///
    /// Fails if the cache directory cannot be created.
    pub fn new(
        client: ArchiveClient,
        decode_limits: DecodeLimits,
        cache_dir: impl AsRef<Path>,
        limits: ArchiveCacheLimits,
        max_segment_bytes: u64,
        missing_ttl: Duration,
    ) -> io::Result<Self> {
        let cache_dir = cache_dir.as_ref();
        std::fs::create_dir_all(cache_dir)?;
        Ok(Self {
            catalog: CatalogReader::new(client, decode_limits),
            cache_dir: cache_dir.to_path_buf(),
            limits,
            max_segment_bytes,
            missing_ttl,
            cache: FileCache::default(),
            missing: HashMap::new(),
        })
    }

    /// Refreshes the catalog, selects segments with [`crate::ArchiveCatalog::select`],
    /// and skips `local_ids`. No objects are listed or written.
    ///
    /// Only confirmed absence is cached as a failure, for `missing_ttl`. Changes
    /// to a selected entry invalidate both cached files and cached failures.
    ///
    /// Segments over `max_segment_bytes` fail with [`TransportError::SizeLimit`]
    /// and do not count toward the budget. If cache hits and planned downloads
    /// together exceed either limit, the reader still returns the hits but rejects
    /// every planned download with [`ArchiveFetchError::CacheBudgetExceeded`]
    /// before requesting any ZMS data.
    ///
    /// # Errors
    ///
    /// Catalog refresh failures propagate as [`CatalogStoreError`]. A missing head
    /// is a [`TransportError::NotFound`], while an empty catalog succeeds. Check
    /// [`ArchiveFetch::failures`] for individual segment errors, even on success.
    pub async fn fetch_missing<R: RangeBounds<i64>>(
        &mut self,
        range: R,
        predecessor: Predecessor<'_>,
        local_ids: &HashSet<SegmentId>,
    ) -> Result<ArchiveFetch, CatalogStoreError> {
        let catalog = self
            .catalog
            .refresh()
            .await?
            .ok_or(CatalogStoreError::Transport(TransportError::NotFound))?;
        let selected = catalog
            .select(range, predecessor)
            .into_iter()
            .filter(|entry| !local_ids.contains(&entry.id))
            .cloned()
            .collect::<Vec<_>>();

        let now = Instant::now();
        self.missing.retain(|_, missing| missing.until > now);
        let mut plans = Vec::with_capacity(selected.len());
        let mut selected_bytes = 0_u128;
        let mut selected_files = 0_usize;
        for entry in selected {
            let id = entry.id;
            let cached = self.cache.get(&entry);
            if self
                .missing
                .get(&id)
                .is_some_and(|missing| missing.entry != entry)
            {
                self.missing.remove(&id);
            }
            if entry.size > self.max_segment_bytes {
                plans.push((
                    id,
                    Plan::Failed(ArchiveFetchError::Storage(TransportError::SizeLimit)),
                ));
            } else if let Some(file) = cached {
                selected_bytes += u128::from(entry.size);
                selected_files = selected_files.saturating_add(1);
                plans.push((id, Plan::Cached(ArchiveSegment { id, file })));
            } else if self.missing.contains_key(&id) {
                plans.push((
                    id,
                    Plan::Failed(ArchiveFetchError::Storage(TransportError::NotFound)),
                ));
            } else {
                selected_bytes += u128::from(entry.size);
                selected_files = selected_files.saturating_add(1);
                plans.push((id, Plan::Fetch(entry)));
            }
        }

        let over_budget = selected_bytes > u128::from(self.limits.max_bytes)
            || selected_files > self.limits.max_files;
        if over_budget {
            for (_, plan) in &mut plans {
                if matches!(plan, Plan::Fetch(_)) {
                    *plan = Plan::Failed(ArchiveFetchError::CacheBudgetExceeded);
                }
            }
        }

        let mut result = ArchiveFetch::default();
        for (id, plan) in plans {
            match plan {
                Plan::Cached(segment) => result.segments.push(segment),
                Plan::Failed(error) => result.failures.push(ArchiveFetchFailure { id, error }),
                Plan::Fetch(entry) => {
                    let missing_entry = entry.clone();
                    match self.download(entry).await {
                        Ok(segment) => {
                            self.missing.remove(&id);
                            result.segments.push(segment);
                        }
                        Err(error) => {
                            if error == ArchiveFetchError::Storage(TransportError::NotFound) {
                                self.remember_missing(missing_entry);
                            }
                            result.failures.push(ArchiveFetchFailure { id, error });
                        }
                    }
                }
            }
        }
        Ok(result)
    }

    async fn download(&mut self, entry: ArchiveEntry) -> Result<ArchiveSegment, ArchiveFetchError> {
        self.cache.make_room(entry.size, self.limits);
        let file =
            tempfile::tempfile_in(&self.cache_dir).map_err(|_error| ArchiveFetchError::CacheIo)?;
        let mut writer = tokio::fs::File::from_std(file);
        let key = self
            .catalog
            .client()
            .destination()
            .zms_key(entry.id)
            .map_err(|_error| ArchiveFetchError::Storage(TransportError::InvalidKey))?;
        let downloaded = self
            .catalog
            .client()
            .download_zms(&key, entry.size, &mut writer)
            .await
            .map_err(|error| match error {
                TransportError::Io => ArchiveFetchError::CacheIo,
                other => ArchiveFetchError::Storage(other),
            })?;
        writer
            .flush()
            .await
            .map_err(|_error| ArchiveFetchError::CacheIo)?;
        if entry
            .sha256
            .is_some_and(|expected| expected != downloaded.sha256)
        {
            return Err(ArchiveFetchError::Integrity);
        }

        let file = writer.into_std().await;
        let expected = entry.clone();
        let max_segment_bytes = self.max_segment_bytes;
        let file = tokio::task::spawn_blocking(move || {
            validate_zms_file(&file, &expected, max_segment_bytes)?;
            Ok::<_, ArchiveFetchError>(file)
        })
        .await
        .map_err(|_error| ArchiveFetchError::CacheIo)??;
        let file = Arc::new(file);
        self.cache
            .insert(entry.clone(), Arc::clone(&file), self.limits);
        Ok(ArchiveSegment { id: entry.id, file })
    }

    fn remember_missing(&mut self, entry: ArchiveEntry) {
        let id = entry.id;
        let Some(until) = Instant::now().checked_add(self.missing_ttl) else {
            return;
        };
        if self.missing_ttl.is_zero() || self.limits.max_files == 0 {
            return;
        }
        if self.missing.len() >= self.limits.max_files
            && let Some(oldest) = self
                .missing
                .iter()
                .min_by_key(|(_, missing)| missing.until)
                .map(|(id, _)| *id)
        {
            self.missing.remove(&oldest);
        }
        self.missing.insert(id, MissingEntry { entry, until });
    }
}

pub(crate) fn validate_zms_file(
    file: &File,
    expected: &ArchiveEntry,
    max_segment_bytes: u64,
) -> Result<(), ArchiveFetchError> {
    kronika_store::validate_finished_zms(file, max_segment_bytes)
        .map_err(|error| resource_error(&error))?;
    let catalog =
        kronika_store::read_resource_catalog(file).map_err(|error| resource_error(&error))?;
    let actual = ArchiveEntry::from_catalog(
        expected.id,
        expected.size,
        expected.sha256,
        expected.confirmed_at,
        &catalog,
    )
    .map_err(|_error| ArchiveFetchError::Integrity)?;
    if actual != *expected {
        return Err(ArchiveFetchError::MetadataMismatch);
    }
    Ok(())
}

const fn resource_error(error: &kronika_store::ResourceError) -> ArchiveFetchError {
    match error {
        kronika_store::ResourceError::Unavailable(_) => ArchiveFetchError::CacheIo,
        _ => ArchiveFetchError::Integrity,
    }
}

enum Plan {
    Cached(ArchiveSegment),
    Fetch(ArchiveEntry),
    Failed(ArchiveFetchError),
}

#[derive(Debug)]
struct MissingEntry {
    entry: ArchiveEntry,
    until: Instant,
}

#[derive(Debug, Default)]
struct FileCache {
    entries: HashMap<SegmentId, CachedFile>,
    bytes: u64,
    clock: u64,
}

#[derive(Debug)]
struct CachedFile {
    entry: ArchiveEntry,
    file: Arc<File>,
    used: u64,
}

impl FileCache {
    fn get(&mut self, entry: &ArchiveEntry) -> Option<Arc<File>> {
        if self
            .entries
            .get(&entry.id)
            .is_some_and(|cached| cached.entry != *entry)
        {
            self.remove(entry.id);
        }
        self.clock = self.clock.saturating_add(1);
        let clock = self.clock;
        let cached = self.entries.get_mut(&entry.id)?;
        cached.used = clock;
        Some(Arc::clone(&cached.file))
    }

    fn remove(&mut self, id: SegmentId) {
        if let Some(removed) = self.entries.remove(&id) {
            self.bytes = self.bytes.saturating_sub(removed.entry.size);
        }
    }

    fn make_room(&mut self, incoming: u64, limits: ArchiveCacheLimits) {
        while self.bytes.saturating_add(incoming) > limits.max_bytes
            || self.entries.len() >= limits.max_files
        {
            let Some(oldest) = self
                .entries
                .iter()
                .min_by_key(|(_, cached)| cached.used)
                .map(|(id, _)| *id)
            else {
                break;
            };
            self.remove(oldest);
        }
    }

    fn insert(&mut self, entry: ArchiveEntry, file: Arc<File>, limits: ArchiveCacheLimits) {
        self.clock = self.clock.saturating_add(1);
        self.bytes = self.bytes.saturating_add(entry.size);
        self.entries.insert(
            entry.id,
            CachedFile {
                entry,
                file,
                used: self.clock,
            },
        );
        debug_assert!(
            self.bytes <= limits.max_bytes && self.entries.len() <= limits.max_files,
            "cache insertion must retain both configured limits"
        );
    }
}

#[cfg(test)]
pub(crate) mod tests;
