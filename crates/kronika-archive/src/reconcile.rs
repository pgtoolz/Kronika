//! Administrative catalog reconciliation from live ZMS objects.

use std::collections::{HashMap, HashSet};

use kronika_format::{
    Catalog, FORMAT_VERSION, MAGIC, TAIL_INDEX_LEN, TailIndex, validate_catalog_layout,
};
use kronika_layout::SegmentId;

use crate::{
    ArchiveCatalog, ArchiveClient, ArchiveEntry, CatalogError, CatalogStoreError, ListEntry,
    ListPage, ObjectVersion, TransportError, UploadDestination, VersionedBytes, snapshot::IndexIO,
};

const MAX_LIST_PAGES: usize = 100_000;
const MAX_LIST_ENTRIES: usize = 1_000_000;
const MAX_CATALOG_BYTES: u64 = 64 * 1024 * 1024;

pub(crate) struct Reconciliation {
    pub(crate) live_ids: HashSet<SegmentId>,
    pub(crate) entries: Vec<ArchiveEntry>,
    pub(crate) listed: usize,
}

pub(crate) trait RebuildIO: IndexIO {
    fn list_page(
        &self,
        continuation: Option<&str>,
    ) -> impl Future<Output = Result<ListPage, TransportError>> + Send;

    fn get_range(
        &self,
        key: &str,
        object_len: u64,
        range: std::ops::Range<u64>,
        expected_version: &ObjectVersion,
    ) -> impl Future<Output = Result<VersionedBytes, TransportError>> + Send;
}

impl RebuildIO for ArchiveClient {
    fn list_page(
        &self,
        continuation: Option<&str>,
    ) -> impl Future<Output = Result<ListPage, TransportError>> + Send {
        Self::list_zms_page(self, continuation)
    }

    fn get_range(
        &self,
        key: &str,
        object_len: u64,
        range: std::ops::Range<u64>,
        expected_version: &ObjectVersion,
    ) -> impl Future<Output = Result<VersionedBytes, TransportError>> + Send {
        Self::get_zms_range(self, key, object_len, range, expected_version)
    }
}

pub(crate) async fn collect<T: RebuildIO>(
    client: &T,
    destination: &UploadDestination,
    catalog: &ArchiveCatalog,
) -> Result<Reconciliation, CatalogStoreError> {
    let existing = catalog
        .entries()
        .map(|entry| (entry.id, entry))
        .collect::<HashMap<_, _>>();
    let mut live = HashMap::new();
    let mut order = Vec::new();
    let mut tokens = HashSet::new();
    let mut continuation = None;
    let mut raw_entries = 0_usize;

    for _ in 0..MAX_LIST_PAGES {
        let page = client.list_page(continuation.as_deref()).await?;
        raw_entries = raw_entries
            .checked_add(page.entries.len())
            .filter(|count| *count <= MAX_LIST_ENTRIES)
            .ok_or(CatalogError::SizeLimit {
                object: "LIST entries",
                limit: MAX_LIST_ENTRIES,
            })?;
        for listed in page.entries {
            let id = listed_id(destination, &listed)?;
            if let Some(previous) = live.get(&id) {
                if previous != &listed {
                    return Err(CatalogError::Conflict { id }.into());
                }
                continue;
            }
            live.insert(id, listed);
            order.push(id);
        }
        continuation = page.next_token;
        if let Some(token) = &continuation {
            if !tokens.insert(token.clone()) {
                return Err(TransportError::InvalidResponse.into());
            }
        } else {
            let live_ids = live.keys().copied().collect::<HashSet<_>>();
            let mut entries = Vec::new();
            for id in order {
                let listed = &live[&id];
                if let Some(old) = existing.get(&id) {
                    if old.size != listed.size {
                        return Err(CatalogError::Conflict { id }.into());
                    }
                } else {
                    entries.push(read_range_entry(client, id, listed).await?);
                }
            }
            return Ok(Reconciliation {
                listed: live_ids.len(),
                live_ids,
                entries,
            });
        }
    }
    Err(CatalogError::SizeLimit {
        object: "LIST pages",
        limit: MAX_LIST_PAGES,
    }
    .into())
}

fn listed_id(
    destination: &UploadDestination,
    listed: &ListEntry,
) -> Result<SegmentId, TransportError> {
    let id = listed
        .key
        .rsplit('/')
        .next()
        .and_then(|name| name.strip_suffix(".zms"))
        .and_then(|raw| raw.parse::<i64>().ok())
        .and_then(|raw| SegmentId::new(raw).ok())
        .ok_or(TransportError::InvalidKey)?;
    if destination.zms_key(id).ok().as_deref() != Some(listed.key.as_str()) {
        return Err(TransportError::InvalidKey);
    }
    Ok(id)
}

async fn read_range_entry<T: RebuildIO>(
    client: &T,
    id: SegmentId,
    listed: &ListEntry,
) -> Result<ArchiveEntry, CatalogStoreError> {
    let tail_at = listed
        .size
        .checked_sub(TAIL_INDEX_LEN as u64)
        .ok_or(TransportError::InvalidRange)?;
    let tail = client
        .get_range(
            &listed.key,
            listed.size,
            tail_at..listed.size,
            &listed.version,
        )
        .await?;
    if tail.version != listed.version {
        return Err(TransportError::InvalidResponse.into());
    }
    let tail = TailIndex::decode(
        tail.bytes
            .as_slice()
            .try_into()
            .map_err(|_error| TransportError::UnexpectedLength)?,
    )
    .map_err(|_error| TransportError::InvalidResponse)?;
    let catalog_len = u64::from(tail.catalog_len);
    if catalog_len > MAX_CATALOG_BYTES {
        return Err(TransportError::SizeLimit.into());
    }
    let catalog_at = tail_at
        .checked_sub(catalog_len)
        .filter(|offset| *offset >= MAGIC.len() as u64)
        .ok_or(TransportError::InvalidResponse)?;
    let catalog_bytes = client
        .get_range(
            &listed.key,
            listed.size,
            catalog_at..tail_at,
            &listed.version,
        )
        .await?;
    if catalog_bytes.version != listed.version {
        return Err(TransportError::InvalidResponse.into());
    }
    let catalog =
        Catalog::decode(&catalog_bytes.bytes).map_err(|_error| TransportError::InvalidResponse)?;
    if catalog.format_version != FORMAT_VERSION {
        return Err(TransportError::InvalidResponse.into());
    }
    validate_catalog_layout(&catalog, catalog_at)
        .map_err(|_error| TransportError::InvalidResponse)?;
    ArchiveEntry::from_catalog(id, listed.size, None, None, &catalog)
        .map_err(|_error| TransportError::InvalidResponse.into())
}
