use std::collections::BTreeSet;
use std::io;
use std::ops::Range;
use std::sync::Arc;

use kronika_archive::ArchiveEntry;
use kronika_reader::{Reader, ReaderError, Segment, SegmentRef};
use kronika_slice::{SliceCapture, SliceError, SliceSource};

use crate::archive::{self, ArchiveRuntime, CatalogUse};
use crate::config::Config;

pub(super) struct ExportSource {
    reader: Option<Reader>,
    archive: Option<ArchiveRuntime>,
}

pub(super) enum ExportSegment {
    Local(SegmentRef),
    Archive {
        runtime: ArchiveRuntime,
        entry: Arc<ArchiveEntry>,
    },
}

impl ExportSegment {
    fn id(&self) -> i64 {
        match self {
            Self::Local(segment) => segment.id(),
            Self::Archive { entry, .. } => entry.id.get(),
        }
    }
}

impl ExportSource {
    pub(super) fn from_config(config: &Config) -> Result<Self, ReaderError> {
        Ok(Self {
            reader: config.local_root().map(Reader::open).transpose()?,
            archive: config
                .archive
                .as_ref()
                .and_then(|archive| archive.runtime.clone()),
        })
    }
}

impl SliceSource for ExportSource {
    type Segment = ExportSegment;

    fn capture(&self, range: Range<i64>) -> Result<SliceCapture<Self::Segment>, SliceError> {
        let local = self
            .reader
            .as_ref()
            .map(|reader| reader.capture(range.clone()))
            .transpose()?;
        let mut local_ids = BTreeSet::new();
        let mut segments = Vec::new();
        let warnings = if let Some(SliceCapture {
            segments: local,
            warnings: local_warnings,
        }) = local
        {
            local_ids.extend(local.iter().map(SegmentRef::id));
            segments.extend(local.into_iter().map(ExportSegment::Local));
            local_warnings
        } else {
            Vec::new()
        };
        if let Some(runtime) = &self.archive {
            let entries = runtime
                .entries(CatalogUse::Query)
                .map_err(|error| SliceError::Io(io::Error::other(error)))?;
            segments.extend(
                entries
                    .iter()
                    .filter(|item| archive_entry_is_needed(&item.entry, &local_ids, &range))
                    .map(|item| ExportSegment::Archive {
                        runtime: runtime.clone(),
                        entry: item.entry,
                    }),
            );
        }
        segments.sort_unstable_by_key(ExportSegment::id);
        Ok(SliceCapture { segments, warnings })
    }

    fn open(&self, segment: &Self::Segment) -> Result<Segment, SliceError> {
        match segment {
            ExportSegment::Local(segment) => self
                .reader
                .as_ref()
                .expect("a local capture has a reader")
                .open_segment(segment)
                .map_err(SliceError::from),
            ExportSegment::Archive { runtime, entry } => {
                let lease = runtime
                    .lease(entry)
                    .map_err(|error| SliceError::Io(io::Error::other(error)))?;
                archive::open_segment(lease).map_err(SliceError::from)
            }
        }
    }
}

pub(super) fn archive_entry_is_needed(
    entry: &ArchiveEntry,
    local_ids: &BTreeSet<i64>,
    range: &Range<i64>,
) -> bool {
    !local_ids.contains(&entry.id.get()) && entry.min_ts < range.end && entry.max_ts >= range.start
}
