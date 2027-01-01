//! Publication history for ZMS objects, stored in a mutable head and immutable pages.

use std::{
    collections::{BTreeMap, BTreeSet, HashMap, HashSet},
    fmt,
    io::{self, Read as _},
    ops::{Bound, RangeBounds},
    sync::Arc,
};

use kronika_format::Catalog as ZmsCatalog;
use kronika_layout::{LayoutError, SegmentAddress, SegmentId};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use sha2::{Digest as _, Sha256};

/// Catalog and immutable-page format version.
pub const CATALOG_VERSION: u32 = 1;
/// Maximum number of records in an immutable page or the mutable tail.
pub const PAGE_ENTRIES: usize = 1024;
/// Key of the mutable catalog head, relative to the source prefix.
pub const HEAD_KEY: &str = "_index/head.json.zst";

const ZSTD_LEVEL: i32 = 3;

/// Size limits for decoding catalog objects.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[allow(
    clippy::struct_field_names,
    reason = "byte limits keep their units explicit"
)]
pub struct DecodeLimits {
    /// Maximum compressed size of the head or one page.
    pub max_compressed_bytes: usize,
    /// Maximum decompressed JSON size of the head or one page.
    pub max_decompressed_bytes: usize,
    /// Maximum combined decompressed JSON size of all pages.
    pub max_total_page_bytes: usize,
}

impl Default for DecodeLimits {
    fn default() -> Self {
        Self {
            max_compressed_bytes: 16 * 1024 * 1024,
            max_decompressed_bytes: 64 * 1024 * 1024,
            max_total_page_bytes: 256 * 1024 * 1024,
        }
    }
}

/// Totals for one type across all its ZMS sections.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct ArchiveSection {
    /// Registry type ID.
    pub type_id: u32,
    /// Total row count.
    pub rows: u64,
    /// Combined length of the section bodies in bytes.
    pub len: u64,
}

/// Metadata for one ZMS. A catalog entry doesn't guarantee the file still exists.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ArchiveEntry {
    /// Timestamp of the first window appended to the segment, in Unix microseconds.
    #[serde(with = "segment_id_json")]
    pub id: SegmentId,
    /// Earliest data timestamp in Unix microseconds.
    pub min_ts: i64,
    /// Latest data timestamp in Unix microseconds.
    pub max_ts: i64,
    /// ZMS size in bytes.
    pub size: u64,
    /// SHA-256 of the entire ZMS, unknown for entries recovered from the tail alone.
    #[serde(
        serialize_with = "sha256_hex::serialize_option",
        deserialize_with = "sha256_hex::deserialize_option"
    )]
    pub sha256: Option<[u8; 32]>,
    /// When the collector verified the upload, in Unix microseconds.
    pub confirmed_at: Option<i64>,
    /// Sorted, distinct IDs of types with at least one row.
    pub type_ids: Vec<u32>,
    /// Totals by type, including types with only empty sections.
    pub sections: Arc<[ArchiveSection]>,
}

impl ArchiveEntry {
    /// Reads time bounds and per-type totals from a validated ZMS catalog.
    ///
    /// Pass `None` for unknown values. Don't substitute an `ETag` for the hash
    /// or the object's modification time for the upload confirmation time.
    ///
    /// # Errors
    ///
    /// Returns [`LayoutError::SegmentIdOutOfRange`] for an unrepresentable ID.
    pub fn from_catalog(
        id: SegmentId,
        size: u64,
        sha256: Option<[u8; 32]>,
        confirmed_at: Option<i64>,
        catalog: &ZmsCatalog,
    ) -> Result<Self, LayoutError> {
        SegmentAddress::new(id)?;
        let mut sections = BTreeMap::<u32, ArchiveSection>::new();
        for entry in &catalog.entries {
            let section = sections.entry(entry.type_id).or_insert(ArchiveSection {
                type_id: entry.type_id,
                rows: 0,
                len: 0,
            });
            section.rows = section.rows.saturating_add(u64::from(entry.rows));
            section.len = section.len.saturating_add(entry.len);
        }
        let sections: Arc<[ArchiveSection]> = sections.into_values().collect();
        let type_ids = sections
            .iter()
            .filter(|section| section.rows != 0)
            .map(|section| section.type_id)
            .collect();
        Ok(Self {
            id,
            min_ts: catalog.min_ts,
            max_ts: catalog.max_ts,
            size,
            sha256,
            confirmed_at,
            type_ids,
            sections,
        })
    }
}

/// Content-addressed reference to one immutable page.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct PageRef {
    /// SHA-256 of the compressed page.
    #[serde(with = "sha256_hex")]
    pub sha256: [u8; 32],
    /// Compressed page size in bytes.
    pub bytes: u64,
    /// Minimum of all record `min_ts` values on the page.
    pub min_ts: i64,
    /// Maximum of all record `max_ts` values on the page.
    pub max_ts: i64,
    /// Number of records on the page.
    pub entries: u32,
}

impl PageRef {
    /// Returns `_index/pages/<sha256>.json.zst` relative to the source prefix.
    #[must_use]
    pub fn key(&self) -> String {
        format!("_index/pages/{}.json.zst", sha256_hex::encode(&self.sha256))
    }
}

/// The mutable catalog head holds page references and the latest records.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CatalogHead {
    version: u32,
    pages: Vec<PageRef>,
    tail: Vec<ArchiveEntry>,
    #[serde(default, skip_serializing_if = "BTreeSet::is_empty")]
    observed_missing: BTreeSet<i64>,
}

impl CatalogHead {
    /// Decodes and validates the head without fetching pages.
    ///
    /// # Errors
    ///
    /// Fails on invalid metadata, unsupported versions, decompression errors, or size limits.
    pub fn decode(bytes: &[u8], limits: DecodeLimits) -> Result<Self, CatalogError> {
        let (head, _) = decode_json(bytes, limits, "head")?;
        validate_head(&head, limits)?;
        Ok(head)
    }

    /// Immutable page references in publication order.
    #[must_use]
    pub fn pages(&self) -> &[PageRef] {
        &self.pages
    }

    /// Records not yet written to an immutable page, in publication order.
    #[must_use]
    pub fn tail(&self) -> &[ArchiveEntry] {
        &self.tail
    }

    /// Whether the last complete listing omitted this ID. Reads may still succeed.
    #[must_use]
    pub fn is_observed_missing(&self, id: SegmentId) -> bool {
        self.observed_missing.contains(&id.get())
    }
}

/// Which segments to include before the requested time range.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Predecessor<'a> {
    /// Select only records overlapping the requested range.
    None,
    /// Include the segment that ended most recently before the range.
    Closest,
    /// For each requested type, include its last nonempty segment before the range.
    ForTypes(&'a [u32]),
}

/// A decoded catalog in publication order, not timestamp order.
#[derive(Debug, Clone)]
pub struct ArchiveCatalog {
    head: CatalogHead,
    pages: Vec<Page>,
    ids: HashSet<SegmentId>,
    limits: DecodeLimits,
    total_page_bytes: usize,
}

impl Default for ArchiveCatalog {
    fn default() -> Self {
        Self::new()
    }
}

impl ArchiveCatalog {
    /// Creates an empty version-1 catalog.
    #[must_use]
    pub fn new() -> Self {
        Self::with_limits(DecodeLimits::default())
    }

    #[must_use]
    pub(crate) fn with_limits(limits: DecodeLimits) -> Self {
        Self {
            head: CatalogHead {
                version: CATALOG_VERSION,
                pages: Vec::new(),
                tail: Vec::new(),
                observed_missing: BTreeSet::new(),
            },
            pages: Vec::new(),
            ids: HashSet::new(),
            limits,
            total_page_bytes: 0,
        }
    }

    /// Decodes a head and all pages, checking every page hash and reference.
    ///
    /// # Errors
    ///
    /// Fails on corrupt data, duplicate IDs, inconsistent page references, or size limits.
    pub fn decode(
        head_bytes: &[u8],
        page_bytes: &[&[u8]],
        limits: DecodeLimits,
    ) -> Result<Self, CatalogError> {
        Self::from_head(CatalogHead::decode(head_bytes, limits)?, page_bytes, limits)
    }

    /// Combines a decoded head with page bytes in the head's reference order.
    ///
    /// # Errors
    ///
    /// Fails if pages are missing, extra, corrupt, over the size limits, inconsistent
    /// with their references, or contain duplicate segment IDs.
    pub fn from_head(
        head: CatalogHead,
        page_bytes: &[&[u8]],
        limits: DecodeLimits,
    ) -> Result<Self, CatalogError> {
        if page_bytes.len() != head.pages.len() {
            return Err(invalid("page count does not match head references"));
        }
        let mut builder = CatalogBuilder::new(head, limits)?;
        for bytes in page_bytes {
            builder.push_page(bytes)?;
        }
        builder.finish()
    }

    /// Current head metadata and immutable page references.
    #[must_use]
    pub const fn head(&self) -> &CatalogHead {
        &self.head
    }

    /// All records in publication order, including backfills.
    pub fn entries(&self) -> impl Iterator<Item = &ArchiveEntry> {
        self.pages
            .iter()
            .flat_map(|page| page.entries.iter())
            .chain(self.head.tail.iter())
    }

    /// Whether the last complete listing omitted this ID. Selection still includes it.
    #[must_use]
    pub fn is_observed_missing(&self, id: SegmentId) -> bool {
        self.head.is_observed_missing(id)
    }
    /// Data timestamp ranges in publication order.
    pub fn ranges(&self) -> impl Iterator<Item = (i64, i64)> + '_ {
        self.entries().map(|entry| (entry.min_ts, entry.max_ts))
    }

    /// Encodes the head as Zstd-compressed JSON.
    ///
    /// # Errors
    ///
    /// Fails on JSON or Zstd encoding errors or if either size limit is exceeded.
    pub fn encode_head(&self) -> Result<Vec<u8>, CatalogError> {
        encode_json_with_limits(&self.head, "head", self.limits).map(|(bytes, _)| bytes)
    }

    /// Appends a publication. Store any new page before replacing [`HEAD_KEY`].
    ///
    /// A compatible duplicate returns `None` and leaves the original record
    /// unchanged. In particular, a retry cannot supply a missing hash: matching
    /// metadata alone does not prove that the bytes are identical.
    ///
    /// # Errors
    ///
    /// [`CatalogError::Conflict`] means the same ID has different sizes, time bounds,
    /// type IDs, section totals, or two different known hashes. Invalid metadata,
    /// encoding errors and size limits also prevent the update.
    pub fn add(&mut self, entry: ArchiveEntry) -> Result<Option<CatalogUpdate>, CatalogError> {
        validate_entry(&entry)?;
        if self.ids.contains(&entry.id) {
            let existing = self
                .entries()
                .find(|existing| existing.id == entry.id)
                .ok_or_else(|| invalid("ID index and entries are inconsistent"))?;
            ensure_compatible(existing, &entry)?;
            return Ok(None);
        }

        let id = entry.id;
        let mut candidate = self.head.clone();
        candidate.tail.push(entry);
        let mut total_page_bytes = self.total_page_bytes;
        let sealed = if candidate.tail.len() >= PAGE_ENTRIES {
            let next_tail = candidate.tail.split_off(PAGE_ENTRIES);
            let page = Page {
                version: CATALOG_VERSION,
                entries: std::mem::replace(&mut candidate.tail, next_tail),
            };
            let (bytes, decoded_bytes) = encode_json_with_limits(&page, "page", self.limits)?;
            total_page_bytes = total_page_bytes
                .checked_add(decoded_bytes)
                .filter(|total| *total <= self.limits.max_total_page_bytes)
                .ok_or(CatalogError::SizeLimit {
                    object: "all pages",
                    limit: self.limits.max_total_page_bytes,
                })?;
            let reference = PageRef::for_page(&page, &bytes);
            candidate.pages.push(reference);
            Some((page, EncodedPage { reference, bytes }))
        } else {
            None
        };
        let (head, _) = encode_json_with_limits(&candidate, "head", self.limits)?;
        self.head = candidate;
        self.ids.insert(id);
        self.total_page_bytes = total_page_bytes;
        Ok(Some(CatalogUpdate {
            page: sealed.map(|(page, encoded)| {
                self.pages.push(page);
                encoded
            }),
            head,
        }))
    }

    /// Merges a complete listing and encodes the head at most once.
    pub(crate) fn reconcile_entries(
        &mut self,
        entries: Vec<ArchiveEntry>,
        live_ids: Option<&HashSet<SegmentId>>,
    ) -> Result<CatalogRebuild, CatalogError> {
        let existing = self
            .entries()
            .map(|entry| (entry.id, entry))
            .collect::<HashMap<_, _>>();
        let mut pending = Vec::new();
        let mut pending_ids = HashMap::new();
        for entry in entries {
            validate_entry(&entry)?;
            if let Some(old) = existing.get(&entry.id) {
                ensure_compatible(old, &entry)?;
                continue;
            }
            if let Some(index) = pending_ids.get(&entry.id).copied() {
                ensure_compatible(&pending[index], &entry)?;
                continue;
            }
            pending_ids.insert(entry.id, pending.len());
            pending.push(entry);
        }

        let mut candidate = self.head.clone();
        let added = pending.len();
        let new_ids = pending.iter().map(|entry| entry.id).collect::<HashSet<_>>();
        if let Some(live_ids) = live_ids {
            candidate.observed_missing = self
                .ids
                .union(&new_ids)
                .filter(|id| !live_ids.contains(id))
                .map(|id| id.get())
                .collect();
        }
        let marked_missing = live_ids.map_or(0, |_| {
            candidate
                .observed_missing
                .difference(&self.head.observed_missing)
                .count()
        });
        let restored = live_ids.map_or(0, |_| {
            self.head
                .observed_missing
                .difference(&candidate.observed_missing)
                .count()
        });
        let observed_missing = candidate.observed_missing.len();

        let mut total_page_bytes = self.total_page_bytes;
        let mut decoded_pages = Vec::new();
        let mut new_pages = Vec::new();
        if added != 0 {
            for entry in pending {
                if candidate.tail.len() == PAGE_ENTRIES {
                    seal_rebuild_page(
                        &mut candidate,
                        self.limits,
                        &mut total_page_bytes,
                        &mut decoded_pages,
                        &mut new_pages,
                    )?;
                }
                candidate.tail.push(entry);
            }
            if candidate.tail.len() == PAGE_ENTRIES {
                seal_rebuild_page(
                    &mut candidate,
                    self.limits,
                    &mut total_page_bytes,
                    &mut decoded_pages,
                    &mut new_pages,
                )?;
            }
        }
        if candidate == self.head {
            return Ok(CatalogRebuild {
                pages: Vec::new(),
                head: Vec::new(),
                added,
                marked_missing,
                restored,
                observed_missing,
            });
        }
        let (head, _) = encode_json_with_limits(&candidate, "head", self.limits)?;
        self.head = candidate;
        self.pages.extend(decoded_pages);
        self.ids.extend(new_ids);
        self.total_page_bytes = total_page_bytes;
        Ok(CatalogRebuild {
            pages: new_pages,
            head,
            added,
            marked_missing,
            restored,
            observed_missing,
        })
    }

    /// Selects segments by data timestamps, adds any requested predecessors,
    /// and returns the result in segment ID order.
    #[must_use]
    pub fn select<R: RangeBounds<i64>>(
        &self,
        range: R,
        predecessor: Predecessor<'_>,
    ) -> Vec<&ArchiveEntry> {
        let mut selected = BTreeMap::new();
        for entry in self
            .entries()
            .filter(|entry| overlaps(&range, entry.min_ts, entry.max_ts))
        {
            selected.insert(entry.id, entry);
        }
        match predecessor {
            Predecessor::None => {}
            Predecessor::Closest => {
                if let Some(entry) = self
                    .entries()
                    .filter(|entry| before_start(&range, entry.max_ts))
                    .max_by_key(|entry| (entry.max_ts, entry.id))
                {
                    selected.entry(entry.id).or_insert(entry);
                }
            }
            Predecessor::ForTypes(type_ids) => {
                let mut remaining = type_ids.iter().copied().collect::<BTreeSet<_>>();
                let mut candidates = self
                    .entries()
                    .filter(|entry| before_start(&range, entry.max_ts))
                    .collect::<Vec<_>>();
                candidates
                    .sort_unstable_by_key(|entry| std::cmp::Reverse((entry.max_ts, entry.id)));
                for entry in candidates {
                    if remaining.is_empty() {
                        break;
                    }
                    let previous_len = remaining.len();
                    remaining.retain(|type_id| !entry.type_ids.contains(type_id));
                    if remaining.len() == previous_len {
                        continue;
                    }
                    selected.insert(entry.id, entry);
                }
            }
        }
        selected.into_values().collect()
    }
}

/// Checks the total size as pages arrive so a loader can stop fetching early.
#[derive(Debug)]
pub(crate) struct CatalogBuilder {
    head: CatalogHead,
    pages: Vec<Page>,
    ids: HashSet<SegmentId>,
    limits: DecodeLimits,
    total_page_bytes: usize,
}

impl CatalogBuilder {
    pub(crate) fn new(head: CatalogHead, limits: DecodeLimits) -> Result<Self, CatalogError> {
        validate_head(&head, limits)?;
        let pages = Vec::with_capacity(head.pages.len());
        Ok(Self {
            head,
            pages,
            ids: HashSet::new(),
            limits,
            total_page_bytes: 0,
        })
    }

    pub(crate) fn push_page(&mut self, bytes: &[u8]) -> Result<(), CatalogError> {
        let reference = self
            .head
            .pages
            .get(self.pages.len())
            .copied()
            .ok_or_else(|| invalid("more pages than head references"))?;
        if bytes.len() as u64 != reference.bytes {
            return Err(invalid("page size does not match its reference"));
        }
        if Sha256::digest(bytes).as_slice() != reference.sha256 {
            return Err(invalid("page SHA-256 does not match its reference"));
        }
        let (page, decoded_bytes) = decode_json::<Page>(bytes, self.limits, "page")?;
        self.total_page_bytes = self
            .total_page_bytes
            .checked_add(decoded_bytes)
            .filter(|total| *total <= self.limits.max_total_page_bytes)
            .ok_or(CatalogError::SizeLimit {
                object: "all pages",
                limit: self.limits.max_total_page_bytes,
            })?;
        validate_page(&page, &reference)?;
        for entry in &page.entries {
            if !self.ids.insert(entry.id) {
                return Err(invalid("duplicate segment ID across pages"));
            }
        }
        self.pages.push(page);
        Ok(())
    }

    pub(crate) fn finish(mut self) -> Result<ArchiveCatalog, CatalogError> {
        if self.pages.len() != self.head.pages.len() {
            return Err(invalid("page count does not match head references"));
        }
        for entry in &self.head.tail {
            if !self.ids.insert(entry.id) {
                return Err(invalid("duplicate segment ID in head and pages"));
            }
        }
        for raw_id in &self.head.observed_missing {
            let id = SegmentId::new(*raw_id)
                .map_err(|_error| invalid("observed-missing ID is outside the segment layout"))?;
            if !self.ids.contains(&id) {
                return Err(invalid("observed-missing ID has no catalog entry"));
            }
        }
        Ok(ArchiveCatalog {
            head: self.head,
            pages: self.pages,
            ids: self.ids,
            limits: self.limits,
            total_page_bytes: self.total_page_bytes,
        })
    }
}

/// Objects to publish after adding a record.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CatalogUpdate {
    /// New immutable page, if the tail filled up.
    pub page: Option<EncodedPage>,
    /// New complete contents of [`HEAD_KEY`].
    pub head: Vec<u8>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct CatalogRebuild {
    pub(crate) pages: Vec<EncodedPage>,
    pub(crate) head: Vec<u8>,
    pub(crate) added: usize,
    pub(crate) marked_missing: usize,
    pub(crate) restored: usize,
    pub(crate) observed_missing: usize,
}

#[derive(Debug, Clone, PartialEq, Eq)]
/// A compressed page and its content address.
pub struct EncodedPage {
    /// Page reference in the new head.
    pub reference: PageRef,
    /// Compressed page bytes.
    pub bytes: Vec<u8>,
}

impl EncodedPage {
    /// Content-addressed page key relative to the source prefix.
    #[must_use]
    pub fn key(&self) -> String {
        self.reference.key()
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Page {
    version: u32,
    entries: Vec<ArchiveEntry>,
}

impl PageRef {
    fn for_page(page: &Page, bytes: &[u8]) -> Self {
        Self {
            sha256: Sha256::digest(bytes).into(),
            bytes: bytes.len() as u64,
            min_ts: page
                .entries
                .iter()
                .map(|entry| entry.min_ts)
                .min()
                .expect("sealed pages are nonempty"),
            max_ts: page
                .entries
                .iter()
                .map(|entry| entry.max_ts)
                .max()
                .expect("sealed pages are nonempty"),
            entries: u32::try_from(page.entries.len()).expect("page length is bounded"),
        }
    }
}

/// Catalog validation, encoding, or publication error.
#[derive(Debug)]
pub enum CatalogError {
    /// The same segment ID has incompatible metadata or different known hashes.
    Conflict {
        /// Segment ID shared by the conflicting records.
        id: SegmentId,
    },
    /// Unsupported catalog or page version.
    UnsupportedVersion {
        /// Version found in the object.
        version: u32,
    },
    /// Structurally invalid or inconsistent catalog metadata.
    InvalidFormat(String),
    /// Compressed or decompressed object exceeds its configured limit.
    SizeLimit {
        /// Object whose limit was exceeded.
        object: &'static str,
        /// Configured byte limit.
        limit: usize,
    },
    /// Zstd decoding or encoding failed.
    Compression(io::Error),
}

impl fmt::Display for CatalogError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Conflict { id } => write!(f, "conflicting publication metadata for segment {id}"),
            Self::UnsupportedVersion { version } => {
                write!(f, "unsupported archive catalog version {version}")
            }
            Self::InvalidFormat(message) => write!(f, "invalid archive catalog: {message}"),
            Self::SizeLimit { object, limit } => {
                write!(f, "archive catalog {object} exceeds {limit}-byte limit")
            }
            Self::Compression(error) => write!(f, "archive catalog compression failed: {error}"),
        }
    }
}

impl std::error::Error for CatalogError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::Compression(error) => Some(error),
            _ => None,
        }
    }
}

impl From<io::Error> for CatalogError {
    fn from(error: io::Error) -> Self {
        Self::Compression(error)
    }
}

fn validate_head(head: &CatalogHead, limits: DecodeLimits) -> Result<(), CatalogError> {
    if head.version != CATALOG_VERSION {
        return Err(CatalogError::UnsupportedVersion {
            version: head.version,
        });
    }
    if head.tail.len() > PAGE_ENTRIES {
        return Err(invalid("head tail exceeds the page limit"));
    }
    let mut ids = HashSet::with_capacity(head.tail.len());
    for entry in &head.tail {
        validate_entry(entry)?;
        if !ids.insert(entry.id) {
            return Err(invalid("duplicate segment ID in head tail"));
        }
    }
    for page in &head.pages {
        if page.min_ts > page.max_ts
            || page.entries == 0
            || page.entries as usize > PAGE_ENTRIES
            || page.bytes == 0
        {
            return Err(invalid("invalid page reference bounds, count, or size"));
        }
        if page.bytes > limits.max_compressed_bytes as u64 {
            return Err(CatalogError::SizeLimit {
                object: "page",
                limit: limits.max_compressed_bytes,
            });
        }
    }
    Ok(())
}

fn validate_page(page: &Page, reference: &PageRef) -> Result<(), CatalogError> {
    if page.version != CATALOG_VERSION {
        return Err(CatalogError::UnsupportedVersion {
            version: page.version,
        });
    }
    if page.entries.is_empty() || page.entries.len() > PAGE_ENTRIES {
        return Err(invalid(
            "immutable page is empty or exceeds its entry limit",
        ));
    }
    for entry in &page.entries {
        validate_entry(entry)?;
    }
    let actual = PageRef::for_page(page, &[]);
    if actual.min_ts != reference.min_ts
        || actual.max_ts != reference.max_ts
        || actual.entries != reference.entries
    {
        return Err(invalid(
            "page aggregate bounds or count do not match its reference",
        ));
    }
    Ok(())
}

fn validate_entry(entry: &ArchiveEntry) -> Result<(), CatalogError> {
    SegmentAddress::new(entry.id).map_err(|error| invalid(&error.to_string()))?;
    if entry.min_ts > entry.max_ts || entry.size == 0 {
        return Err(invalid("invalid segment timestamps or zero object size"));
    }
    if entry.type_ids.windows(2).any(|pair| pair[0] >= pair[1])
        || entry
            .sections
            .windows(2)
            .any(|pair| pair[0].type_id >= pair[1].type_id)
    {
        return Err(invalid(
            "segment type IDs and sections must be sorted and unique",
        ));
    }
    let nonempty = entry
        .sections
        .iter()
        .filter(|section| section.rows != 0)
        .map(|section| section.type_id)
        .collect::<Vec<_>>();
    if entry.type_ids != nonempty {
        return Err(invalid("segment type IDs do not match nonempty sections"));
    }
    Ok(())
}

#[cfg(test)]
fn encode_json<T: Serialize>(value: &T, object: &'static str) -> Result<Vec<u8>, CatalogError> {
    encode_json_with_limits(value, object, DecodeLimits::default()).map(|(bytes, _)| bytes)
}

fn encode_json_with_limits<T: Serialize>(
    value: &T,
    object: &'static str,
    limits: DecodeLimits,
) -> Result<(Vec<u8>, usize), CatalogError> {
    let json = serde_json::to_vec(value).map_err(|error| invalid(&error.to_string()))?;
    if json.len() > limits.max_decompressed_bytes {
        return Err(CatalogError::SizeLimit {
            object,
            limit: limits.max_decompressed_bytes,
        });
    }
    let bytes = zstd::stream::encode_all(json.as_slice(), ZSTD_LEVEL)?;
    if bytes.len() > limits.max_compressed_bytes {
        return Err(CatalogError::SizeLimit {
            object,
            limit: limits.max_compressed_bytes,
        });
    }
    Ok((bytes, json.len()))
}

fn decode_json<T: DeserializeOwned>(
    bytes: &[u8],
    limits: DecodeLimits,
    object: &'static str,
) -> Result<(T, usize), CatalogError> {
    if bytes.len() > limits.max_compressed_bytes {
        return Err(CatalogError::SizeLimit {
            object,
            limit: limits.max_compressed_bytes,
        });
    }
    let mut decoder = zstd::stream::Decoder::new(bytes)?;
    let window = usize::BITS
        - limits
            .max_decompressed_bytes
            .max(1024)
            .saturating_sub(1)
            .leading_zeros();
    // Level 3 without a pledged input size can advertise a 2 MiB window.
    decoder.window_log_max(window.clamp(21, 31))?;
    let take = u64::try_from(limits.max_decompressed_bytes)
        .unwrap_or(u64::MAX)
        .saturating_add(1);
    let mut json = Vec::new();
    decoder.take(take).read_to_end(&mut json)?;
    if json.len() > limits.max_decompressed_bytes {
        return Err(CatalogError::SizeLimit {
            object,
            limit: limits.max_decompressed_bytes,
        });
    }
    let value = serde_json::from_slice(&json).map_err(|error| invalid(&error.to_string()))?;
    Ok((value, json.len()))
}

fn seal_rebuild_page(
    head: &mut CatalogHead,
    limits: DecodeLimits,
    total_page_bytes: &mut usize,
    decoded_pages: &mut Vec<Page>,
    new_pages: &mut Vec<EncodedPage>,
) -> Result<(), CatalogError> {
    debug_assert_eq!(
        head.tail.len(),
        PAGE_ENTRIES,
        "only a full tail can be sealed"
    );
    let page = Page {
        version: CATALOG_VERSION,
        entries: std::mem::take(&mut head.tail),
    };
    let (bytes, decoded_bytes) = encode_json_with_limits(&page, "page", limits)?;
    *total_page_bytes = total_page_bytes
        .checked_add(decoded_bytes)
        .filter(|total| *total <= limits.max_total_page_bytes)
        .ok_or(CatalogError::SizeLimit {
            object: "all pages",
            limit: limits.max_total_page_bytes,
        })?;
    let reference = PageRef::for_page(&page, &bytes);
    head.pages.push(reference);
    decoded_pages.push(page);
    new_pages.push(EncodedPage { reference, bytes });
    Ok(())
}

fn ensure_compatible(existing: &ArchiveEntry, new: &ArchiveEntry) -> Result<(), CatalogError> {
    let incompatible_metadata = existing.size != new.size
        || existing.min_ts != new.min_ts
        || existing.max_ts != new.max_ts
        || existing.type_ids != new.type_ids
        || existing.sections != new.sections;
    let different_known_hashes = matches!(
        (existing.sha256, new.sha256),
        (Some(old), Some(new)) if old != new
    );
    if incompatible_metadata || different_known_hashes {
        return Err(CatalogError::Conflict { id: new.id });
    }
    Ok(())
}

fn invalid(message: &str) -> CatalogError {
    CatalogError::InvalidFormat(message.to_owned())
}

fn overlaps<R: RangeBounds<i64>>(range: &R, min_ts: i64, max_ts: i64) -> bool {
    let start = match range.start_bound() {
        Bound::Unbounded => i64::MIN,
        Bound::Included(start) => *start,
        Bound::Excluded(start) => {
            let Some(start) = start.checked_add(1) else {
                return false;
            };
            start
        }
    };
    let end = match range.end_bound() {
        Bound::Unbounded => i64::MAX,
        Bound::Included(end) => *end,
        Bound::Excluded(end) => {
            let Some(end) = end.checked_sub(1) else {
                return false;
            };
            end
        }
    };
    min_ts.max(start) <= max_ts.min(end)
}

fn before_start<R: RangeBounds<i64>>(range: &R, max_ts: i64) -> bool {
    match range.start_bound() {
        Bound::Unbounded => false,
        Bound::Included(start) => max_ts < *start,
        Bound::Excluded(start) => max_ts <= *start,
    }
}

mod segment_id_json {
    use kronika_layout::SegmentId;
    use serde::{Deserialize, Deserializer, Serializer};

    #[allow(
        clippy::trivially_copy_pass_by_ref,
        reason = "serde field serializers receive a reference"
    )]
    pub(super) fn serialize<S: Serializer>(
        id: &SegmentId,
        serializer: S,
    ) -> Result<S::Ok, S::Error> {
        serializer.serialize_i64(id.get())
    }

    pub(super) fn deserialize<'de, D: Deserializer<'de>>(
        deserializer: D,
    ) -> Result<SegmentId, D::Error> {
        SegmentId::new(i64::deserialize(deserializer)?).map_err(serde::de::Error::custom)
    }
}

mod sha256_hex {
    use serde::{Deserialize, Deserializer, Serializer};

    pub(super) fn encode(hash: &[u8; 32]) -> String {
        const HEX: &[u8; 16] = b"0123456789abcdef";
        let mut encoded = String::with_capacity(64);
        for byte in hash {
            encoded.push(char::from(HEX[usize::from(byte >> 4)]));
            encoded.push(char::from(HEX[usize::from(byte & 15)]));
        }
        encoded
    }

    pub(super) fn serialize<S: Serializer>(
        hash: &[u8; 32],
        serializer: S,
    ) -> Result<S::Ok, S::Error> {
        serializer.serialize_str(&encode(hash))
    }

    #[allow(
        clippy::ref_option,
        reason = "serde field serializers receive a reference"
    )]
    pub(super) fn serialize_option<S: Serializer>(
        hash: &Option<[u8; 32]>,
        serializer: S,
    ) -> Result<S::Ok, S::Error> {
        match hash {
            Some(hash) => serializer.serialize_some(&encode(hash)),
            None => serializer.serialize_none(),
        }
    }

    pub(super) fn deserialize<'de, D: Deserializer<'de>>(
        deserializer: D,
    ) -> Result<[u8; 32], D::Error> {
        decode(&String::deserialize(deserializer)?).map_err(serde::de::Error::custom)
    }

    pub(super) fn deserialize_option<'de, D: Deserializer<'de>>(
        deserializer: D,
    ) -> Result<Option<[u8; 32]>, D::Error> {
        Option::<String>::deserialize(deserializer)?
            .map(|hash| decode(&hash).map_err(serde::de::Error::custom))
            .transpose()
    }

    fn decode(encoded: &str) -> Result<[u8; 32], &'static str> {
        let bytes = encoded.as_bytes();
        if bytes.len() != 64
            || !bytes
                .iter()
                .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(byte))
        {
            return Err("SHA-256 must be exactly 64 lowercase hexadecimal characters");
        }
        let mut hash = [0_u8; 32];
        for (index, output) in hash.iter_mut().enumerate() {
            *output = (nibble(bytes[index * 2]) << 4) | nibble(bytes[index * 2 + 1]);
        }
        Ok(hash)
    }

    const fn nibble(byte: u8) -> u8 {
        if byte.is_ascii_digit() {
            byte - b'0'
        } else {
            byte - b'a' + 10
        }
    }
}

#[cfg(test)]
#[path = "catalog/tests.rs"]
mod tests;
