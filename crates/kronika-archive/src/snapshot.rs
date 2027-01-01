//! Reading and publishing archive catalogs.

use std::{collections::HashMap, fmt, sync::Arc};

use crate::{
    ArchiveCatalog, ArchiveClient, ArchiveEntry, CatalogError, CatalogHead, DecodeLimits,
    GetOutcome, HEAD_KEY, ObjectVersion, TransportError, UploadDestination, VersionedBytes,
    catalog::CatalogBuilder,
    reconcile::{self, RebuildIO},
};
use kronika_layout::SegmentId;

const MAX_PUBLISH_ATTEMPTS: usize = 3;

/// A read-only catalog cache for one source. Refreshes use conditional head
/// requests and reuse unchanged pages.
#[derive(Debug)]
pub struct CatalogReader {
    client: ArchiveClient,
    cache: SnapshotCache,
    limits: DecodeLimits,
}

impl CatalogReader {
    /// Starts with an empty cache for the client's source.
    #[must_use]
    pub fn new(client: ArchiveClient, limits: DecodeLimits) -> Self {
        Self {
            client,
            cache: SnapshotCache::default(),
            limits,
        }
    }

    /// The storage client used for refreshes.
    #[must_use]
    pub const fn client(&self) -> &ArchiveClient {
        &self.client
    }

    /// Refreshes the catalog. A missing head returns `None`; an empty catalog
    /// with an existing head returns `Some`.
    ///
    /// # Errors
    ///
    /// Storage errors, corrupt data or size limit violations abort the refresh
    /// and clear the cache.
    pub async fn refresh(&mut self) -> Result<Option<&ArchiveCatalog>, CatalogStoreError> {
        let previous = self.cache.state.take();
        let state = load_snapshot(&self.client, previous, self.limits, HeadRead::Refresh).await?;
        self.cache.state = Some(state);
        Ok(match self.cache.state.as_ref() {
            Some(CachedState::Present(snapshot)) => Some(&snapshot.catalog),
            Some(CachedState::Missing) => None,
            Some(CachedState::Unknown) => {
                unreachable!("reader never treats access denied as an unknown head")
            }
            None => unreachable!("a successfully loaded state was installed"),
        })
    }
}

/// Result of publishing one confirmed archive entry.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CatalogPublishOutcome {
    /// The writer created the head or replaced the version it read.
    Published,
    /// The catalog already contains a compatible record with this ID.
    AlreadyPublished,
}

/// Changes from a complete catalog rebuild.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RebuildReport {
    /// Distinct ZMS objects found under the source prefix.
    pub listed: usize,
    /// Previously unknown segments added to the catalog.
    pub added: usize,
    /// Segments newly marked missing by this rebuild.
    pub marked_missing: usize,
    /// Segments listed again after being marked missing.
    pub restored: usize,
    /// Total segments still marked missing after the rebuild.
    pub observed_missing: usize,
    /// Pages added to the head, including any that already existed in storage.
    pub pages_created: usize,
    /// Whether the writer published a new head.
    pub published: bool,
}

/// Publishes entries for one source. The writer creates or verifies each new
/// page before updating the head, and replaces only the head version it read.
#[derive(Debug)]
pub struct CatalogWriter {
    client: ArchiveClient,
    cache: SnapshotCache,
    limits: DecodeLimits,
    had_head: bool,
}

impl CatalogWriter {
    /// Creates a writer for the client's source.
    #[must_use]
    pub fn new(client: ArchiveClient, limits: DecodeLimits) -> Self {
        Self {
            client,
            cache: SnapshotCache::default(),
            limits,
            had_head: false,
        }
    }

    /// The storage client used for publication.
    #[must_use]
    pub const fn client(&self) -> &ArchiveClient {
        &self.client
    }

    /// Publishes a confirmed entry, deduplicating retries by segment ID.
    ///
    /// The writer tries to write the head at most three times, rereading it
    /// after each failed attempt before retrying. Cancellation never leaves
    /// an unconfirmed entry in the cache.
    ///
    /// # Errors
    ///
    /// Mismatched metadata, hashes or page contents yield [`CatalogError::Conflict`].
    /// Storage and catalog errors propagate through [`CatalogStoreError`]. If the
    /// initial head read is denied, the writer can create a head but not replace one.
    pub async fn publish(
        &mut self,
        entry: ArchiveEntry,
    ) -> Result<CatalogPublishOutcome, CatalogStoreError> {
        publish(
            &self.client,
            &mut self.cache,
            &mut self.had_head,
            self.limits,
            entry,
        )
        .await
    }

    /// Reconciles the catalog with a complete listing. Missing objects remain
    /// selectable and are flagged by [`ArchiveCatalog::is_observed_missing`].
    ///
    /// For each unknown object, two sequential reads fetch the tail and catalog
    /// at the listed version. Neither the whole-file SHA-256 nor the confirmation
    /// time can be recovered. Without a head, only listed objects can be recovered.
    ///
    /// For a large import, pause publication to avoid repeating the rebuild after
    /// a concurrent head update. Collection can continue.
    ///
    /// # Errors
    ///
    /// [`CatalogStoreError::RebuildConflict`] means another writer changed the
    /// head before publication. Listing, range read or validation errors stop the
    /// rebuild before it writes the head. Existing pages are never deleted.
    pub async fn rebuild(&mut self) -> Result<RebuildReport, CatalogStoreError> {
        rebuild(
            &self.client,
            self.client.destination(),
            &mut self.cache,
            &mut self.had_head,
            self.limits,
        )
        .await
    }

    /// The last loaded or published catalog, if still cached.
    #[must_use]
    pub fn catalog(&self) -> Option<&ArchiveCatalog> {
        match self.cache.state.as_ref() {
            Some(CachedState::Present(snapshot)) => Some(&snapshot.catalog),
            _ => None,
        }
    }
}

/// Catalog read, publication or rebuild error.
#[derive(Debug)]
pub enum CatalogStoreError {
    /// Object storage or request error.
    Transport(TransportError),
    /// Invalid catalog data, a size-limit violation, or a publication conflict.
    Catalog(CatalogError),
    /// Another writer changed the head during an administrative rebuild.
    RebuildConflict,
}

impl fmt::Display for CatalogStoreError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Transport(error) => error.fmt(f),
            Self::Catalog(error) => error.fmt(f),
            Self::RebuildConflict => write!(
                f,
                "archive catalog head changed during rebuild; retry the reconciliation"
            ),
        }
    }
}

impl std::error::Error for CatalogStoreError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::Transport(error) => Some(error),
            Self::Catalog(error) => Some(error),
            Self::RebuildConflict => None,
        }
    }
}

impl From<TransportError> for CatalogStoreError {
    fn from(error: TransportError) -> Self {
        Self::Transport(error)
    }
}

impl From<CatalogError> for CatalogStoreError {
    fn from(error: CatalogError) -> Self {
        Self::Catalog(error)
    }
}

pub(super) trait IndexIO: Sync {
    fn get(
        &self,
        key: &str,
        max_bytes: usize,
        if_none_match: Option<&ObjectVersion>,
    ) -> impl Future<Output = Result<GetOutcome, TransportError>> + Send;

    fn put(
        &self,
        key: &str,
        bytes: Vec<u8>,
        expected_version: Option<&ObjectVersion>,
    ) -> impl Future<Output = Result<ObjectVersion, TransportError>> + Send;
}

impl IndexIO for ArchiveClient {
    fn get(
        &self,
        key: &str,
        max_bytes: usize,
        if_none_match: Option<&ObjectVersion>,
    ) -> impl Future<Output = Result<GetOutcome, TransportError>> + Send {
        Self::get_index(self, key, max_bytes, if_none_match)
    }

    fn put(
        &self,
        key: &str,
        bytes: Vec<u8>,
        expected_version: Option<&ObjectVersion>,
    ) -> impl Future<Output = Result<ObjectVersion, TransportError>> + Send {
        Self::write_index(self, key, bytes, expected_version)
    }
}

#[derive(Debug, Default)]
struct SnapshotCache {
    state: Option<CachedState>,
}

#[derive(Debug)]
enum CachedState {
    Missing,
    /// The initial read was denied. The writer may create a head but not replace one.
    Unknown,
    Present(Box<PresentSnapshot>),
}

#[derive(Debug)]
struct PresentSnapshot {
    version: ObjectVersion,
    catalog: ArchiveCatalog,
    pages: HashMap<[u8; 32], Arc<[u8]>>,
}

enum HeadRead {
    Refresh,
    InitialPublish,
    Rebuild,
}

async fn load_snapshot<T: IndexIO>(
    client: &T,
    previous: Option<CachedState>,
    limits: DecodeLimits,
    mode: HeadRead,
) -> Result<CachedState, CatalogStoreError> {
    let conditional = !matches!(mode, HeadRead::Rebuild);
    let version = match &previous {
        Some(CachedState::Present(snapshot)) if conditional => Some(&snapshot.version),
        _ => None,
    };
    let outcome = match client
        .get(HEAD_KEY, limits.max_compressed_bytes, version)
        .await
    {
        Ok(outcome) => outcome,
        Err(TransportError::NotFound) => return Ok(CachedState::Missing),
        Err(TransportError::AccessDenied) if matches!(mode, HeadRead::InitialPublish) => {
            return Ok(CachedState::Unknown);
        }
        Err(error) => return Err(error.into()),
    };
    match outcome {
        GetOutcome::NotModified => match previous {
            Some(CachedState::Present(snapshot)) if conditional => {
                Ok(CachedState::Present(snapshot))
            }
            _ => Err(TransportError::InvalidResponse.into()),
        },
        GetOutcome::Object(head) => load_present(client, previous, head, limits).await,
    }
}

async fn load_present<T: IndexIO>(
    client: &T,
    previous: Option<CachedState>,
    head: VersionedBytes,
    limits: DecodeLimits,
) -> Result<CachedState, CatalogStoreError> {
    let decoded_head = CatalogHead::decode(&head.bytes, limits)?;
    let references = decoded_head.pages().to_vec();
    let mut builder = CatalogBuilder::new(decoded_head, limits)?;
    let mut old_pages = match previous {
        Some(CachedState::Present(snapshot)) => snapshot.pages,
        _ => HashMap::new(),
    };
    let mut pages = HashMap::with_capacity(references.len());
    for reference in references {
        let bytes = if let Some(bytes) = old_pages.remove(&reference.sha256) {
            bytes
        } else {
            let outcome = client
                .get(&reference.key(), limits.max_compressed_bytes, None)
                .await?;
            let GetOutcome::Object(object) = outcome else {
                return Err(TransportError::InvalidResponse.into());
            };
            Arc::from(object.bytes)
        };
        builder.push_page(&bytes)?;
        pages.insert(reference.sha256, bytes);
    }
    Ok(CachedState::Present(Box::new(PresentSnapshot {
        version: head.version,
        catalog: builder.finish()?,
        pages,
    })))
}

async fn publish<T: IndexIO>(
    client: &T,
    cache: &mut SnapshotCache,
    had_head: &mut bool,
    limits: DecodeLimits,
    entry: ArchiveEntry,
) -> Result<CatalogPublishOutcome, CatalogStoreError> {
    let mut last_write_error = TransportError::Unavailable;
    for _attempt in 0..MAX_PUBLISH_ATTEMPTS {
        // Taking the cache here drops unconfirmed changes on error or cancellation.
        let previous = cache.state.take();
        let mode = if *had_head {
            HeadRead::Refresh
        } else {
            HeadRead::InitialPublish
        };
        let state = load_snapshot(client, previous, limits, mode).await?;
        let (mut catalog, expected_version, mut pages) = match state {
            CachedState::Missing | CachedState::Unknown => {
                if *had_head {
                    return Err(TransportError::NotFound.into());
                }
                (ArchiveCatalog::with_limits(limits), None, HashMap::new())
            }
            CachedState::Present(snapshot) => {
                *had_head = true;
                (snapshot.catalog, Some(snapshot.version), snapshot.pages)
            }
        };

        let update = match catalog.add(entry.clone()) {
            Ok(Some(update)) => update,
            Ok(None) => {
                cache.state = Some(CachedState::Present(Box::new(PresentSnapshot {
                    version: expected_version.ok_or(TransportError::InvalidResponse)?,
                    catalog,
                    pages,
                })));
                return Ok(CatalogPublishOutcome::AlreadyPublished);
            }
            Err(error) => return Err(error.into()),
        };

        if let Some(page) = update.page {
            let reference = page.reference;
            let key = page.key();
            let bytes = Arc::<[u8]>::from(page.bytes);
            create_or_verify_page(client, &key, &bytes, entry.id, limits).await?;
            pages.insert(reference.sha256, bytes);
        }

        match client
            .put(HEAD_KEY, update.head, expected_version.as_ref())
            .await
        {
            Ok(version) => {
                *had_head = true;
                cache.state = Some(CachedState::Present(Box::new(PresentSnapshot {
                    version,
                    catalog,
                    pages,
                })));
                return Ok(CatalogPublishOutcome::Published);
            }
            Err(error) => last_write_error = error,
        }
    }
    Err(last_write_error.into())
}

async fn rebuild<T: RebuildIO>(
    client: &T,
    destination: &UploadDestination,
    cache: &mut SnapshotCache,
    had_head: &mut bool,
    limits: DecodeLimits,
) -> Result<RebuildReport, CatalogStoreError> {
    let previous = cache.state.take();
    let state = load_snapshot(client, previous, limits, HeadRead::Rebuild).await?;
    let (mut catalog, expected_version, mut pages) = match state {
        CachedState::Missing | CachedState::Unknown => {
            if *had_head {
                return Err(TransportError::NotFound.into());
            }
            (ArchiveCatalog::with_limits(limits), None, HashMap::new())
        }
        CachedState::Present(snapshot) => {
            *had_head = true;
            (snapshot.catalog, Some(snapshot.version), snapshot.pages)
        }
    };

    let reconciliation = reconcile::collect(client, destination, &catalog).await?;
    let conflict_id = reconciliation.entries.first().map(|entry| entry.id);
    let listed = reconciliation.listed;
    let update =
        catalog.reconcile_entries(reconciliation.entries, Some(&reconciliation.live_ids))?;
    let should_publish = !update.head.is_empty() || expected_version.is_none();
    let pages_created = update.pages.len();

    if should_publish {
        for page in update.pages {
            let reference = page.reference;
            let key = page.key();
            let bytes = Arc::<[u8]>::from(page.bytes);
            let id = conflict_id.ok_or(TransportError::InvalidResponse)?;
            create_or_verify_page(client, &key, &bytes, id, limits).await?;
            pages.insert(reference.sha256, bytes);
        }
        let head = if update.head.is_empty() {
            catalog.encode_head()?
        } else {
            update.head
        };
        let version = match client.put(HEAD_KEY, head, expected_version.as_ref()).await {
            Ok(version) => version,
            Err(TransportError::PreconditionFailed) => {
                return Err(CatalogStoreError::RebuildConflict);
            }
            Err(error) => return Err(error.into()),
        };
        *had_head = true;
        cache.state = Some(CachedState::Present(Box::new(PresentSnapshot {
            version,
            catalog,
            pages,
        })));
    } else {
        cache.state = Some(CachedState::Present(Box::new(PresentSnapshot {
            version: expected_version.ok_or(TransportError::InvalidResponse)?,
            catalog,
            pages,
        })));
    }

    Ok(RebuildReport {
        listed,
        added: update.added,
        marked_missing: update.marked_missing,
        restored: update.restored,
        observed_missing: update.observed_missing,
        pages_created,
        published: should_publish,
    })
}

async fn create_or_verify_page<T: IndexIO>(
    client: &T,
    key: &str,
    bytes: &[u8],
    id: SegmentId,
    limits: DecodeLimits,
) -> Result<(), CatalogStoreError> {
    if client.put(key, bytes.to_vec(), None).await.is_ok() {
        return Ok(());
    }
    let outcome = client.get(key, limits.max_compressed_bytes, None).await?;
    match outcome {
        GetOutcome::Object(existing) if existing.bytes == bytes => Ok(()),
        GetOutcome::Object(_) => Err(CatalogError::Conflict { id }.into()),
        GetOutcome::NotModified => Err(TransportError::InvalidResponse.into()),
    }
}

#[cfg(test)]
mod tests;
