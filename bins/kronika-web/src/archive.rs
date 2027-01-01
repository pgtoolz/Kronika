//! Read archived segments and report where each hour's data comes from.

use std::{
    collections::{BTreeMap, BTreeSet},
    ffi::OsString,
    fs, io,
    path::{Path, PathBuf},
    sync::{Arc, Condvar, Mutex, MutexGuard},
    time::Duration,
};

use anyhow::{Context as _, Result, ensure};
use hyper::{Response, StatusCode};
use kronika_archive::{
    ArchiveCacheLease, ArchiveCatalog, ArchiveClient, ArchiveDiskCache, ArchiveDownloadProgress,
    ArchiveEntry, ArchiveFetchError, CachedArchiveSegment, CatalogReader, CatalogStoreError,
    DecodeLimits, TransportError, UploadDestination,
};
use kronika_reader::{Reader, ReaderError, Segment};
use serde_json::{Value, json};

use crate::{body::WebBody, config::Config, response::json_response};

const CATALOG_REFRESH_INTERVAL: Duration = Duration::from_secs(45);
const ARCHIVE_ATTEMPT_TIMEOUT: Duration = Duration::from_secs(30);
const HOUR: i64 = 3_600_000_000;

#[derive(Clone, Copy)]
pub(crate) enum CatalogUse {
    Query,
    Status,
}

struct ArchiveBytes {
    file: fs::File,
    _lease: ArchiveCacheLease,
}

impl kronika_format::ReadAt for ArchiveBytes {
    fn read_exact_at(&self, buf: &mut [u8], offset: u64) -> io::Result<()> {
        self.file.read_exact_at(buf, offset)
    }

    fn byte_len(&self) -> io::Result<u64> {
        self.file.byte_len()
    }
}

pub(crate) fn open_segment(lease: ArchiveCacheLease) -> Result<Segment, ReaderError> {
    let id = lease.entry().id.get();
    let file = fs::File::open(lease.zms_path())?;
    Segment::open_verified_finished(
        ArchiveBytes {
            file,
            _lease: lease,
        },
        id,
    )
}

#[derive(Clone)]
pub(crate) struct ArchiveRuntime {
    inner: Arc<Inner>,
}

struct Inner {
    cache: ArchiveDiskCache,
    archive_only: bool,
    state: Mutex<State>,
    changed: Condvar,
}

#[derive(Default)]
struct State {
    catalog: Option<Arc<[Arc<ArchiveEntry>]>>,
    attempted: bool,
    failure: Option<CatalogFailure>,
    client: Option<ArchiveClient>,
}

#[derive(Clone, Copy)]
enum CatalogFailure {
    Missing,
    Unavailable,
}

#[derive(Debug)]
/// A cached file counts as a hit only if its metadata matches the catalog.
pub(crate) struct ArchiveEntries {
    catalog: Arc<[Arc<ArchiveEntry>]>,
    cached: Arc<[CachedArchiveSegment]>,
    has_catalog: bool,
}

#[derive(Clone)]
pub(crate) struct ArchiveItem {
    pub(crate) entry: Arc<ArchiveEntry>,
    pub(crate) cached: bool,
}

impl std::fmt::Debug for ArchiveRuntime {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ArchiveRuntime")
            .field("archive_only", &self.inner.archive_only)
            .finish_non_exhaustive()
    }
}

impl ArchiveEntries {
    pub(crate) const fn has_catalog(&self) -> bool {
        self.has_catalog
    }

    pub(crate) fn iter(&self) -> impl Iterator<Item = ArchiveItem> + '_ {
        let catalog = &self.catalog;
        let cached = &self.cached;
        catalog
            .iter()
            .map(move |entry| ArchiveItem {
                cached: cached
                    .binary_search_by_key(&entry.id, |cached| cached.entry.id)
                    .is_ok_and(|index| cached[index].entry == *entry),
                entry: Arc::clone(entry),
            })
            .chain(
                cached
                    .iter()
                    .filter(move |cached| {
                        catalog
                            .binary_search_by_key(&cached.entry.id, |entry| entry.id)
                            .is_err()
                    })
                    .map(|cached| ArchiveItem {
                        entry: Arc::clone(&cached.entry),
                        cached: true,
                    }),
            )
    }

    pub(crate) fn get(&self, id: i64) -> Option<ArchiveItem> {
        if let Ok(index) = self
            .catalog
            .binary_search_by_key(&id, |entry| entry.id.get())
        {
            let entry = Arc::clone(&self.catalog[index]);
            let cached = self
                .cached
                .binary_search_by_key(&id, |cached| cached.entry.id.get())
                .is_ok_and(|index| self.cached[index].entry == entry);
            return Some(ArchiveItem { entry, cached });
        }
        self.cached
            .binary_search_by_key(&id, |cached| cached.entry.id.get())
            .ok()
            .map(|index| ArchiveItem {
                entry: Arc::clone(&self.cached[index].entry),
                cached: true,
            })
    }
}

impl ArchiveRuntime {
    /// Recover the cache before serving requests. Don't wait for the network.
    pub(crate) async fn start(config: &mut Config) -> Result<Option<Self>> {
        let Some(settings) = config.archive.clone() else {
            return Ok(None);
        };
        if !settings.archive_only {
            validate_cache_location(&config.data_root, &settings.cache_dir)?;
        }
        let cache_settings = settings.clone();
        let cache = tokio::task::spawn_blocking(move || {
            ArchiveDiskCache::open(
                cache_settings.cache_dir,
                &cache_settings.destination,
                cache_settings.limits,
            )
        })
        .await
        .context("join archive cache recovery")?
        .context("open archive disk cache")?;
        let runtime = Self {
            inner: Arc::new(Inner {
                cache,
                archive_only: settings.archive_only,
                state: Mutex::new(State::default()),
                changed: Condvar::new(),
            }),
        };
        tokio::spawn(refresh_catalog(runtime.clone(), settings.destination));
        if let Some(archive) = config.archive.as_mut() {
            archive.runtime = Some(runtime.clone());
        }
        Ok(Some(runtime))
    }

    /// Wait for the first catalog read only if a query has no local or cached data.
    pub(crate) fn entries(
        &self,
        purpose: CatalogUse,
    ) -> Result<Arc<ArchiveEntries>, ArchiveUnavailable> {
        let cached = self.inner.cache.snapshot();
        let cold =
            matches!(purpose, CatalogUse::Query) && self.inner.archive_only && cached.is_empty();
        if cold {
            let mut state = lock(&self.inner.state);
            while state.catalog.is_none() && !state.attempted {
                state = self
                    .inner
                    .changed
                    .wait(state)
                    .unwrap_or_else(std::sync::PoisonError::into_inner);
            }
            if state.catalog.is_none() {
                return Err(ArchiveUnavailable);
            }
        }
        let state = lock(&self.inner.state);
        let has_catalog = state.catalog.is_some();
        let catalog = state.catalog.clone().unwrap_or_else(|| Arc::from([]));
        drop(state);
        let cached = if cold {
            self.inner.cache.snapshot()
        } else {
            cached
        };
        Ok(Arc::new(ArchiveEntries {
            catalog,
            cached: Arc::from(cached),
            has_catalog,
        }))
    }

    /// Call from a blocking worker: a cache miss waits for the download.
    pub(crate) fn lease(
        &self,
        entry: &ArchiveEntry,
    ) -> Result<ArchiveCacheLease, ArchiveFetchError> {
        if let Some(lease) = self.inner.cache.cached(entry)? {
            return Ok(lease);
        }
        let client = lock(&self.inner.state)
            .client
            .clone()
            .ok_or(ArchiveFetchError::Storage(TransportError::Unavailable))?;
        let runtime =
            tokio::runtime::Handle::try_current().map_err(|_error| ArchiveFetchError::CacheIo)?;
        runtime.block_on(self.inner.cache.fetch(entry, &client))
    }

    pub(crate) fn put_index(
        &self,
        entry: &ArchiveEntry,
        bytes: &[u8],
    ) -> Result<bool, ArchiveFetchError> {
        self.inner.cache.put_index(entry, bytes)
    }

    fn status(&self, entries: &ArchiveEntries) -> Value {
        let state = lock(&self.inner.state);
        let fallback = state.catalog.is_some() || !entries.cached.is_empty();
        let phase = if state.failure.is_some() {
            if fallback { "offline" } else { "error" }
        } else if !state.attempted && state.catalog.is_none() && entries.cached.is_empty() {
            "waiting"
        } else {
            "ready"
        };
        let catalog = if !state.attempted {
            if state.client.is_some() {
                "refreshing"
            } else {
                "waiting"
            }
        } else if state.failure.is_some() && state.catalog.is_some() {
            "stale"
        } else if state.failure.is_some() {
            "error"
        } else {
            "ready"
        };
        json!({
            "enabled": true,
            "state": phase,
            "catalog": catalog,
            "error": state.failure.map(|failure| match failure {
                CatalogFailure::Missing => "catalog_missing",
                CatalogFailure::Unavailable => "catalog_unavailable",
            }),
        })
    }
}

#[derive(Debug)]
pub(crate) struct ArchiveUnavailable;

impl std::fmt::Display for ArchiveUnavailable {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("archive catalog is unavailable and the cache is empty")
    }
}

impl std::error::Error for ArchiveUnavailable {}

#[allow(
    clippy::infinite_loop,
    reason = "archive refresh worker stops when dropped"
)]
async fn refresh_catalog(runtime: ArchiveRuntime, destination: UploadDestination) {
    let mut reader = None;
    loop {
        if reader.is_none() {
            match ArchiveClient::connect(&destination, ARCHIVE_ATTEMPT_TIMEOUT).await {
                Ok(client) => {
                    lock(&runtime.inner.state).client = Some(client.clone());
                    reader = Some(CatalogReader::new(client, DecodeLimits::default()));
                }
                Err(_error) => set_failure(&runtime, CatalogFailure::Unavailable),
            }
        }
        if let Some(catalog) = reader.as_mut() {
            match catalog.refresh().await {
                Ok(Some(catalog)) => install_catalog(&runtime, catalog),
                Ok(None) => set_failure(&runtime, CatalogFailure::Missing),
                Err(CatalogStoreError::Transport(TransportError::NotFound)) => {
                    set_failure(&runtime, CatalogFailure::Missing);
                }
                Err(_error) => set_failure(&runtime, CatalogFailure::Unavailable),
            }
        }
        if let Err(error) = runtime.inner.cache.prune() {
            eprintln!("kronika-web: archive cache prune: {error}");
        }
        tokio::time::sleep(CATALOG_REFRESH_INTERVAL).await;
    }
}

fn install_catalog(runtime: &ArchiveRuntime, catalog: &ArchiveCatalog) {
    let mut entries = catalog.entries().cloned().collect::<Vec<_>>();
    entries.sort_unstable_by_key(|entry| entry.id);
    let entries = entries.into_iter().map(Arc::new).collect::<Vec<_>>();
    let mut state = lock(&runtime.inner.state);
    state.catalog = Some(Arc::from(entries));
    state.attempted = true;
    state.failure = None;
    drop(state);
    runtime.inner.changed.notify_all();
}

fn set_failure(runtime: &ArchiveRuntime, failure: CatalogFailure) {
    let mut state = lock(&runtime.inner.state);
    state.attempted = true;
    state.failure = Some(failure);
    drop(state);
    runtime.inner.changed.notify_all();
}

#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
enum Source {
    Local,
    Cache,
    Remote,
}

impl Source {
    const fn as_str(self) -> &'static str {
        match self {
            Self::Local => "local",
            Self::Cache => "cache",
            Self::Remote => "remote",
        }
    }
}

#[derive(Clone, Copy)]
struct LocalSegment {
    id: i64,
    from: i64,
    to: i64,
}

pub(crate) fn sources(
    config: &Config,
    runtime: Option<&ArchiveRuntime>,
) -> Result<Response<WebBody>> {
    let local = local_segments(config)?;
    let owned = status_entries(runtime)?;
    let entries = owned.as_deref();
    let archive = archive_status(runtime, entries);
    Ok(json_response(
        StatusCode::OK,
        json!({"record": "archive_sources", "archive": archive, "hours": source_hours(&local, entries)})
            .to_string(),
    ))
}

fn source_hours(local: &[LocalSegment], entries: Option<&ArchiveEntries>) -> Vec<Value> {
    let local_ids = local
        .iter()
        .map(|segment| segment.id)
        .collect::<BTreeSet<_>>();
    // A clock jump can span years. Count segment boundaries, not individual hours.
    let mut changes = BTreeMap::<i64, [i64; 3]>::new();
    let mut include = |from: i64, to: i64, source: Source| {
        changes.entry(from.div_euclid(HOUR)).or_default()[source as usize] += 1;
        changes.entry(to.div_euclid(HOUR) + 1).or_default()[source as usize] -= 1;
    };
    for segment in local {
        include(segment.from, segment.to, Source::Local);
    }
    if let Some(entries) = entries {
        for item in entries.iter() {
            if !local_ids.contains(&item.entry.id.get()) {
                let source = if item.cached {
                    Source::Cache
                } else {
                    Source::Remote
                };
                include(item.entry.min_ts, item.entry.max_ts, source);
            }
        }
    }
    let mut ranges = Vec::new();
    let mut active = [0_i64; 3];
    let mut current: Option<Source> = None;
    let mut from = 0;
    for (hour, delta) in changes {
        for (count, change) in active.iter_mut().zip(delta) {
            *count += change;
        }
        let next = [Source::Remote, Source::Cache, Source::Local]
            .into_iter()
            .find(|source| active[*source as usize] > 0);
        if next != current {
            if let Some(source) = current {
                let to = (hour - 1).saturating_mul(HOUR).saturating_add(HOUR - 1);
                ranges.push(json!({"from": from, "to": to, "source": source.as_str()}));
            }
            from = hour.saturating_mul(HOUR);
            current = next;
        }
    }
    ranges
}

pub(crate) fn progress(
    config: &Config,
    runtime: Option<&ArchiveRuntime>,
    from: i64,
    to: i64,
) -> Result<Response<WebBody>> {
    let local_ids = local_segments(config)?
        .into_iter()
        .map(|segment| segment.id)
        .collect::<BTreeSet<_>>();
    let owned = status_entries(runtime)?;
    let entries = owned.as_deref();
    let totals = progress_totals(entries, &local_ids, from, to, |entry| {
        runtime.and_then(|runtime| runtime.inner.cache.download_progress(entry.id))
    });
    let archive = archive_status(runtime, entries);
    Ok(json_response(
        StatusCode::OK,
        json!({
            "record": "archive_progress",
            "from": from,
            "to": to,
            "archive": archive,
            "total": {"bytes": totals.total_bytes, "files": totals.total_files},
            "ready": {"bytes": totals.ready_bytes, "files": totals.ready_files},
            "downloading": {"bytes": totals.downloading_bytes, "files": totals.downloading_files},
        })
        .to_string(),
    ))
}

#[derive(Default)]
struct ProgressTotals {
    total_bytes: u64,
    total_files: u64,
    ready_bytes: u64,
    ready_files: u64,
    downloading_bytes: u64,
    downloading_files: u64,
}

fn progress_totals(
    entries: Option<&ArchiveEntries>,
    local_ids: &BTreeSet<i64>,
    from: i64,
    to: i64,
    mut download: impl FnMut(&ArchiveEntry) -> Option<ArchiveDownloadProgress>,
) -> ProgressTotals {
    let mut totals = ProgressTotals::default();
    if let Some(entries) = entries {
        for item in entries.iter() {
            let entry = item.entry;
            if local_ids.contains(&entry.id.get()) || entry.min_ts > to || entry.max_ts < from {
                continue;
            }
            totals.total_bytes = totals.total_bytes.saturating_add(entry.size);
            totals.total_files = totals.total_files.saturating_add(1);
            if item.cached {
                totals.ready_bytes = totals.ready_bytes.saturating_add(entry.size);
                totals.ready_files = totals.ready_files.saturating_add(1);
            } else if let Some(progress) = download(&entry)
                && progress.total == entry.size
            {
                totals.downloading_bytes = totals
                    .downloading_bytes
                    .saturating_add(progress.written.min(entry.size));
                totals.downloading_files = totals.downloading_files.saturating_add(1);
            }
        }
    }
    totals
}

fn status_entries(
    runtime: Option<&ArchiveRuntime>,
) -> Result<Option<Arc<ArchiveEntries>>, ArchiveUnavailable> {
    runtime
        .map(|runtime| runtime.entries(CatalogUse::Status))
        .transpose()
}

fn archive_status(runtime: Option<&ArchiveRuntime>, entries: Option<&ArchiveEntries>) -> Value {
    match (runtime, entries) {
        (Some(runtime), Some(entries)) => runtime.status(entries),
        _ => json!({"enabled": false, "state": "disabled", "catalog": "disabled", "error": null}),
    }
}

fn local_segments(config: &Config) -> Result<Vec<LocalSegment>> {
    let Some(root) = config.local_root().filter(|_| config.archive.is_some()) else {
        return Ok(Vec::new());
    };
    let reader = Reader::open(root).context("open local data for archive status")?;
    let discovery = reader.catalog_discovery()?;
    Ok(discovery
        .segment_bounds()
        .map(|(id, from, to)| LocalSegment { id, from, to })
        .collect())
}

fn validate_cache_location(data_root: &Path, cache_dir: &Path) -> Result<()> {
    let data_root = canonical_target(data_root)?;
    let cache_dir = canonical_target(cache_dir)?;
    ensure!(
        !data_root.starts_with(&cache_dir) && !cache_dir.starts_with(&data_root),
        "archive cache directory must not overlap the local data root"
    );
    Ok(())
}

/// Resolve symlinks before checking for overlap, even if the cache doesn't exist yet.
fn canonical_target(path: &Path) -> Result<PathBuf> {
    let absolute = if path.is_absolute() {
        path.to_path_buf()
    } else {
        std::env::current_dir()?.join(path)
    };
    let mut ancestor = absolute.as_path();
    let mut suffix = Vec::<OsString>::new();
    let mut target = loop {
        match fs::canonicalize(ancestor) {
            Ok(target) => break target,
            Err(error) if error.kind() == io::ErrorKind::NotFound => {
                let name = ancestor.file_name().ok_or_else(|| {
                    io::Error::new(error.kind(), "invalid absolute archive cache path")
                })?;
                let parent = ancestor.parent().ok_or(error)?;
                suffix.push(name.to_os_string());
                ancestor = parent;
            }
            Err(error) => return Err(error.into()),
        }
    };
    for component in suffix.iter().rev() {
        if component == ".." {
            target.pop();
        } else if component != "." {
            target.push(component);
        }
    }
    Ok(target)
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

#[cfg(test)]
#[path = "tests/archive.rs"]
mod tests;
