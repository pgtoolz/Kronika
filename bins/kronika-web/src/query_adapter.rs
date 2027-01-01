//! Native captured-data adapter for shared query execution.

use kronika_archive::ArchiveEntry;
use kronika_query::{
    CapturedCatalog, DatasetListing, DatasetSegment, DatasetWarning, DatasetWarningSubject,
    IndexProvider, IndexResource, OpaqueCapture, PredecessorSelection, QueryDataset, QueryError,
    SegmentBounds, SegmentSelection,
};
use kronika_reader::{
    CatalogDiscovery, Listing, Reader, Segment, SegmentKind, SegmentRef, SegmentSection,
    StoreObject,
};
#[cfg(test)]
use std::path::Path;
use std::{
    collections::{BTreeMap, BTreeSet},
    ops::Bound,
    sync::Arc,
    time::Instant,
};

use crate::{
    archive::{self, ArchiveEntries, ArchiveRuntime, CatalogUse},
    config::Config,
};

/// Local files and WAL take precedence over archive entries with the same ID.
#[derive(Debug)]
pub(crate) struct NativeDataset {
    reader: Option<Reader>,
    archive: Option<ArchiveRuntime>,
    started: Instant,
}

#[derive(Debug)]
struct ArchiveCapture {
    runtime: ArchiveRuntime,
    entry: Arc<ArchiveEntry>,
}

enum Captured<'a> {
    Local(&'a SegmentRef),
    Archive(&'a ArchiveCapture),
}

impl NativeDataset {
    #[cfg(test)]
    pub(crate) fn from_root(root: &Path) -> Result<Self, QueryError> {
        Ok(Self {
            reader: Some(Reader::open(root)?),
            archive: None,
            started: Instant::now(),
        })
    }

    pub(crate) fn from_config(config: &Config) -> Result<Self, QueryError> {
        Ok(Self {
            reader: config.local_root().map(Reader::open).transpose()?,
            archive: config
                .archive
                .as_ref()
                .and_then(|archive| archive.runtime.clone()),
            started: Instant::now(),
        })
    }

    fn descriptor(segment: SegmentRef) -> DatasetSegment {
        let sections = segment.shared_sections();
        let id = segment.id();
        let kind = segment.kind();
        let min_ts = segment.min_ts();
        let max_ts = segment.max_ts();
        let active_position = segment.active_position();
        DatasetSegment::new(
            OpaqueCapture::new(segment),
            id,
            kind,
            min_ts,
            max_ts,
            active_position,
            sections,
        )
    }

    fn archive_descriptor(entry: &Arc<ArchiveEntry>, runtime: &ArchiveRuntime) -> DatasetSegment {
        let sections: Arc<[SegmentSection]> = entry
            .sections
            .iter()
            .map(|section| SegmentSection {
                type_id: section.type_id,
                rows: section.rows,
                bytes: section.len,
            })
            .collect();
        DatasetSegment::new(
            OpaqueCapture::new(ArchiveCapture {
                runtime: runtime.clone(),
                entry: Arc::clone(entry),
            }),
            entry.id.get(),
            SegmentKind::Finished,
            entry.min_ts,
            entry.max_ts,
            None,
            sections,
        )
    }

    fn listing(listing: Listing) -> DatasetListing {
        DatasetListing {
            segments: listing.segments.into_iter().map(Self::descriptor).collect(),
            warnings: listing.warnings.into_iter().map(warning).collect(),
        }
    }

    fn captured(segment: &DatasetSegment) -> Result<Captured<'_>, QueryError> {
        if let Some(segment) = segment.capture().downcast_ref() {
            return Ok(Captured::Local(segment));
        }
        if let Some(segment) = segment.capture().downcast_ref() {
            return Ok(Captured::Archive(segment));
        }
        Err(QueryError::Unreadable(Box::new(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            "segment capture belongs to another data adapter",
        ))))
    }

    fn archive_entries(&self) -> Result<Option<Arc<ArchiveEntries>>, QueryError> {
        self.archive
            .as_ref()
            .map(|runtime| runtime.entries(CatalogUse::Query))
            .transpose()
            .map_err(|error| QueryError::Unreadable(Box::new(error)))
    }

    fn native_catalog(&self) -> Result<NativeCatalog<'_>, QueryError> {
        let discovery = self
            .reader
            .as_ref()
            .map(Reader::catalog_discovery)
            .transpose()?;
        let archive = self.archive_entries()?;
        let mut catalog = NativeCatalog {
            owner: self,
            discovery,
            archive,
            ranges: Vec::new(),
        };
        catalog.ranges = match (&catalog.discovery, &catalog.archive) {
            (Some(local), None) => local.ranges().collect(),
            (None, Some(remote)) => remote
                .iter()
                .map(|item| (item.entry.min_ts, item.entry.max_ts))
                .collect(),
            _ => catalog.inventory().into_values().collect(),
        };
        Ok(catalog)
    }

    fn open_archive(capture: &ArchiveCapture) -> Result<Segment, QueryError> {
        let lease = capture
            .runtime
            .lease(&capture.entry)
            .map_err(|error| QueryError::Unreadable(Box::new(error)))?;
        archive::open_segment(lease).map_err(QueryError::from)
    }

    fn load_archive(
        &self,
        capture: &ArchiveCapture,
        logical_name: &str,
        keys: &[kronika_index::SeriesKey],
        started: Instant,
    ) -> Result<IndexResource, QueryError> {
        let lease = capture
            .runtime
            .lease(&capture.entry)
            .map_err(|error| QueryError::Unreadable(Box::new(error)))?;
        if let Some(path) = lease.idx_path()
            && let Ok(index) = kronika_index::read_selected(&path, keys)
            && index.contains_targets(keys)
        {
            log_index(capture.entry.id.get(), logical_name, &index, true, started);
            return Ok(IndexResource { index });
        }

        let segment = archive::open_segment(lease)?;
        let mut history = Vec::new();
        let catalog = self.native_catalog()?;
        let can_persist = catalog
            .archive
            .as_ref()
            .is_some_and(|entries| entries.has_catalog());
        let selected = catalog.segments(SegmentSelection {
            bounds: SegmentBounds::half_open(
                kronika_index::history_window_start(&segment),
                segment.min_ts(),
            ),
            predecessor: PredecessorSelection::Closest,
        })?;
        for prior in selected.segments {
            history.push(self.open(&prior)?);
        }
        let index = kronika_index::build_from_history(&segment, history)
            .map_err(|error| QueryError::Unreadable(Box::new(error)))?;
        let bytes = index
            .encode()
            .map_err(|error| QueryError::Unreadable(Box::new(error)))?;
        let targeted = kronika_index::Index::decode_target(&bytes, keys)
            .map_err(|error| QueryError::Unreadable(Box::new(error)))?;
        let persisted = if can_persist {
            capture
                .runtime
                .put_index(&capture.entry, &bytes)
                .map_err(|error| QueryError::Unreadable(Box::new(error)))?
        } else {
            false
        };
        log_index(
            capture.entry.id.get(),
            logical_name,
            &targeted,
            persisted,
            started,
        );
        Ok(IndexResource { index: targeted })
    }
}

#[derive(Debug)]
struct NativeCatalog<'a> {
    owner: &'a NativeDataset,
    discovery: Option<CatalogDiscovery<'a>>,
    archive: Option<Arc<ArchiveEntries>>,
    ranges: Vec<(i64, i64)>,
}

impl NativeCatalog<'_> {
    fn inventory(&self) -> BTreeMap<i64, (i64, i64)> {
        let mut inventory = BTreeMap::new();
        if let Some(archive) = &self.archive {
            for item in archive.iter() {
                inventory.insert(item.entry.id.get(), (item.entry.min_ts, item.entry.max_ts));
            }
        }
        if let Some(discovery) = &self.discovery {
            for (id, min_ts, max_ts) in discovery.segment_bounds() {
                inventory.insert(id, (min_ts, max_ts));
            }
        }
        inventory
    }

    fn descriptor(&self, id: i64, local_ids: &BTreeSet<i64>) -> Result<DatasetSegment, QueryError> {
        if local_ids.contains(&id) {
            let discovery = self.discovery.as_ref().ok_or_else(|| {
                QueryError::Unreadable(Box::new(std::io::Error::new(
                    std::io::ErrorKind::InvalidData,
                    "local segment capture is missing its reader",
                )))
            })?;
            let listing = discovery.clone().segment(id)?;
            let segment = listing.segments.first().ok_or_else(|| {
                QueryError::Unreadable(Box::new(std::io::Error::new(
                    std::io::ErrorKind::InvalidData,
                    "captured local segment disappeared without a change signal",
                )))
            })?;
            return Ok(NativeDataset::descriptor(segment.clone()));
        }
        let item = self.archive.as_ref().and_then(|entries| entries.get(id));
        match (item, &self.owner.archive) {
            (Some(item), Some(runtime)) => {
                Ok(NativeDataset::archive_descriptor(&item.entry, runtime))
            }
            _ => Err(QueryError::Unreadable(Box::new(std::io::Error::new(
                std::io::ErrorKind::InvalidData,
                "captured archive segment is missing its handle",
            )))),
        }
    }

    fn add_predecessors(
        &self,
        bounds: SegmentBounds,
        predecessor: PredecessorSelection,
        local_ids: &BTreeSet<i64>,
        selected: &mut BTreeMap<i64, DatasetSegment>,
    ) -> Result<(), QueryError> {
        match predecessor {
            PredecessorSelection::None => {}
            PredecessorSelection::Closest => {
                let inventory = self.inventory();
                if let Some((id, _)) = inventory
                    .iter()
                    .filter(|(_, (_, max_ts))| before_start(bounds, *max_ts))
                    .max_by_key(|(id, (_, max_ts))| (*max_ts, **id))
                    && !selected.contains_key(id)
                {
                    selected.insert(*id, self.descriptor(*id, local_ids)?);
                }
            }
            PredecessorSelection::ForLayouts(type_ids) => {
                let inventory = self.inventory();
                let mut remaining = type_ids.into_iter().collect::<BTreeSet<_>>();
                let mut candidates = inventory
                    .iter()
                    .filter(|(_, (_, max_ts))| before_start(bounds, *max_ts))
                    .collect::<Vec<_>>();
                candidates
                    .sort_unstable_by_key(|(id, (_, max_ts))| std::cmp::Reverse((*max_ts, **id)));
                for (id, _) in candidates {
                    if remaining.is_empty() {
                        break;
                    }
                    let requested = remaining.iter().copied().collect::<Vec<_>>();
                    let local = local_ids.contains(id);
                    if local
                        && self.discovery.as_ref().and_then(|discovery| {
                            discovery.may_contain_any_nonempty_type(*id, &requested)
                        }) == Some(false)
                    {
                        continue;
                    }
                    if !local
                        && self
                            .archive
                            .as_ref()
                            .and_then(|entries| entries.get(*id))
                            .is_none_or(|item| {
                                !item
                                    .entry
                                    .type_ids
                                    .iter()
                                    .any(|type_id| remaining.contains(type_id))
                            })
                    {
                        continue;
                    }
                    let descriptor = self.descriptor(*id, local_ids)?;
                    let matched = descriptor
                        .sections()
                        .iter()
                        .filter(|section| section.rows > 0 && remaining.contains(&section.type_id))
                        .map(|section| section.type_id)
                        .collect::<Vec<_>>();
                    if matched.is_empty() {
                        continue;
                    }
                    for type_id in matched {
                        remaining.remove(&type_id);
                    }
                    selected.insert(*id, descriptor);
                }
            }
        }
        Ok(())
    }
}

impl CapturedCatalog for NativeCatalog<'_> {
    fn ranges(&self) -> &[(i64, i64)] {
        &self.ranges
    }

    fn segments(&self, selection: SegmentSelection) -> Result<DatasetListing, QueryError> {
        let bounds = (selection.bounds.start, selection.bounds.end);
        if let (Some(discovery), None) = (&self.discovery, &self.archive) {
            let discovery = discovery.clone();
            let listing = match selection.predecessor {
                PredecessorSelection::None => discovery.segments(bounds),
                PredecessorSelection::Closest => discovery.segments_with_predecessor(bounds),
                PredecessorSelection::ForLayouts(types) => {
                    discovery.segments_with_predecessors_for(bounds, &types)
                }
            }?;
            log_catalog_open(listing.segments.len(), &listing, self.owner.started);
            return Ok(NativeDataset::listing(listing));
        }
        let local = self
            .discovery
            .as_ref()
            .map(|discovery| discovery.clone().segments(bounds))
            .transpose()?;
        let local_ids = self
            .discovery
            .as_ref()
            .map_or_else(BTreeSet::new, |discovery| {
                discovery.segment_bounds().map(|(id, _, _)| id).collect()
            });
        if let Some(listing) = &local {
            log_catalog_open(listing.segments.len(), listing, self.owner.started);
        }

        let mut selected = BTreeMap::new();
        if let Some(archive) = &self.archive {
            for item in archive.iter().filter(|item| {
                !local_ids.contains(&item.entry.id.get())
                    && overlaps(selection.bounds, item.entry.min_ts, item.entry.max_ts)
            }) {
                selected.insert(
                    item.entry.id.get(),
                    NativeDataset::archive_descriptor(
                        &item.entry,
                        self.owner
                            .archive
                            .as_ref()
                            .expect("archive entries have a runtime"),
                    ),
                );
            }
        }
        if let Some(listing) = &local {
            for segment in &listing.segments {
                selected.insert(segment.id(), NativeDataset::descriptor(segment.clone()));
            }
        }

        self.add_predecessors(
            selection.bounds,
            selection.predecessor,
            &local_ids,
            &mut selected,
        )?;

        Ok(DatasetListing {
            segments: selected.into_values().collect(),
            warnings: local
                .map(|listing| listing.warnings.into_iter().map(warning).collect())
                .unwrap_or_default(),
        })
    }
}

impl QueryDataset for NativeDataset {
    fn catalog(&self) -> Result<Box<dyn CapturedCatalog + '_>, QueryError> {
        Ok(Box::new(self.native_catalog()?))
    }

    fn segment(&self, id: i64) -> Result<DatasetListing, QueryError> {
        let local = self
            .reader
            .as_ref()
            .map(|reader| reader.catalog_segment(id))
            .transpose()?;
        if let Some(listing) = &local {
            log_warnings(listing);
            if !listing.segments.is_empty() {
                if let Some(segment) = listing.segments.first() {
                    eprintln!(
                        "kronika-web: segment_open id={} kind={} sections={} elapsed_us={}",
                        segment.id(),
                        match segment.kind() {
                            SegmentKind::Finished => "finished",
                            SegmentKind::Active => "active",
                        },
                        segment.sections().len(),
                        self.started.elapsed().as_micros(),
                    );
                }
                return Ok(Self::listing(local.expect("checked local listing")));
            }
        }
        let archive = self.archive_entries()?;
        let segments = match (archive.and_then(|entries| entries.get(id)), &self.archive) {
            (Some(item), Some(runtime)) => vec![Self::archive_descriptor(&item.entry, runtime)],
            _ => Vec::new(),
        };
        Ok(DatasetListing {
            segments,
            warnings: local
                .map(|listing| listing.warnings.into_iter().map(warning).collect())
                .unwrap_or_default(),
        })
    }

    fn open(&self, segment: &DatasetSegment) -> Result<Segment, QueryError> {
        match Self::captured(segment)? {
            Captured::Local(segment) => self
                .reader
                .as_ref()
                .expect("local capture has a reader")
                .open_segment(segment)
                .map_err(QueryError::from),
            Captured::Archive(segment) => Self::open_archive(segment),
        }
    }

    fn at_active_position(
        &self,
        segment: &DatasetSegment,
        position: u64,
    ) -> Result<DatasetSegment, QueryError> {
        let Captured::Local(segment) = Self::captured(segment)? else {
            return Err(QueryError::BadCursor);
        };
        let pinned = segment.at_active_position(position)?;
        Ok(Self::descriptor(pinned))
    }
}

impl IndexProvider for NativeDataset {
    fn load(
        &self,
        segment: &DatasetSegment,
        logical_name: &str,
        keys: &[kronika_index::SeriesKey],
    ) -> Result<IndexResource, QueryError> {
        let started = Instant::now();
        if let Captured::Archive(capture) = Self::captured(segment)? {
            return self.load_archive(capture, logical_name, keys, started);
        }
        let Captured::Local(segment_ref) = Self::captured(segment)? else {
            unreachable!("local capture was checked")
        };
        let reader = self.reader.as_ref().expect("local capture has a reader");
        let resource = kronika_index::resource_selected(reader.root(), reader, segment_ref, keys)
            .map_err(|error| QueryError::Unreadable(Box::new(error)))?;
        log_index(
            segment.id(),
            logical_name,
            &resource.index,
            resource.persisted,
            started,
        );
        Ok(IndexResource {
            index: resource.index,
        })
    }
}

fn log_index(
    segment_id: i64,
    logical_name: &str,
    index: &kronika_index::TargetedIndex,
    persisted: bool,
    started: Instant,
) {
    let point_count = index.blocks.iter().map(index_block_len).sum::<usize>();
    eprintln!(
        "kronika-web: index_resource segment_id={segment_id} logical_name={logical_name} persisted={persisted} blocks={} points={point_count} elapsed_us={}",
        index.blocks.len(),
        started.elapsed().as_micros(),
    );
}

const fn index_block_len(block: &kronika_index::SeriesBlock) -> usize {
    match block {
        kronika_index::SeriesBlock::OsHealth(points)
        | kronika_index::SeriesBlock::OverallHealth(points)
        | kronika_index::SeriesBlock::PostgresHealth(points) => points.len(),
        kronika_index::SeriesBlock::PgTransactions { points, .. } => points.len(),
        kronika_index::SeriesBlock::PgActiveBackends { points, .. } => points.len(),
        kronika_index::SeriesBlock::PgLockWaiting { points, .. } => points.len(),
        kronika_index::SeriesBlock::Findings(block) => block.findings.len(),
    }
}

fn log_catalog_open(segment_count: usize, listing: &Listing, started: Instant) {
    log_warnings(listing);
    eprintln!(
        "kronika-web: catalog_open segments={segment_count} warnings={} elapsed_us={}",
        listing.warnings.len(),
        started.elapsed().as_micros(),
    );
}

fn log_warnings(listing: &Listing) {
    for warning in &listing.warnings {
        eprintln!("kronika-web: store warning code={}", warning.reason.code());
    }
}

const fn warning(warning: kronika_reader::StoreWarning) -> DatasetWarning {
    let subject = match warning.affected {
        StoreObject::Segment(address) => DatasetWarningSubject::Segment(address.id.get()),
        StoreObject::ActiveJournal => DatasetWarningSubject::ActiveJournal,
        StoreObject::Foreign(path) => DatasetWarningSubject::ForeignEntry {
            name_hash: path.name_hash,
            name_len: path.name_len,
        },
        _ => DatasetWarningSubject::Other,
    };
    DatasetWarning {
        subject,
        code: warning.reason.code(),
    }
}

const fn overlaps(bounds: SegmentBounds, min_ts: i64, max_ts: i64) -> bool {
    !before_start(bounds, max_ts) && !after_end(bounds, min_ts)
}

const fn before_start(bounds: SegmentBounds, max_ts: i64) -> bool {
    match bounds.start {
        Bound::Included(start) => max_ts < start,
        Bound::Excluded(start) => max_ts <= start,
        Bound::Unbounded => false,
    }
}

const fn after_end(bounds: SegmentBounds, min_ts: i64) -> bool {
    match bounds.end {
        Bound::Included(end) => min_ts > end,
        Bound::Excluded(end) => min_ts >= end,
        Bound::Unbounded => false,
    }
}
