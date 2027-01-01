//! Track uploads until they appear in the archive catalog.

use std::{collections::HashSet, io::Read as _, sync::Arc};

use anyhow::{Result, ensure};
use kronika_archive::ArchiveEntry;
use kronika_layout::{DataRoot, SegmentAddress, SegmentId};
use serde::{Deserialize, Serialize};

const JOURNAL_VERSION: u32 = 1;
const MAX_PENDING_BYTES: u64 = 1024 * 1024;
const MAX_PENDING_ENTRIES: usize = 128;

#[derive(Debug)]
pub(super) struct PendingJournal {
    root: DataRoot,
    binding: Arc<str>,
    entries: Vec<ArchiveEntry>,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct JournalFile {
    version: u32,
    destination: String,
    entries: Vec<ArchiveEntry>,
}

impl PendingJournal {
    pub(super) fn empty(root: DataRoot, binding: String) -> Self {
        Self {
            root,
            binding: Arc::from(binding),
            entries: Vec::new(),
        }
    }

    pub(super) async fn load(root: DataRoot, binding: String) -> Result<Self> {
        let read_root = root.clone();
        let read_binding = binding.clone();
        let loaded =
            tokio::task::spawn_blocking(move || read_journal(&read_root, &read_binding)).await??;
        Ok(Self {
            root,
            binding: Arc::from(binding),
            entries: loaded,
        })
    }

    pub(super) fn entries(&self) -> &[ArchiveEntry] {
        &self.entries
    }

    pub(super) fn entry(&self, id: SegmentId) -> Option<&ArchiveEntry> {
        self.entries.iter().find(|entry| entry.id == id)
    }

    /// Retry this entry last. The order only matters until restart.
    pub(super) fn defer(&mut self, id: SegmentId) {
        if let Some(index) = self.entries.iter().position(|entry| entry.id == id)
            && index + 1 < self.entries.len()
        {
            let entry = self.entries.remove(index);
            self.entries.push(entry);
        }
    }

    /// Record the upload before PUT and set `confirmed_at` once verified.
    pub(super) async fn upsert(&mut self, entry: ArchiveEntry) -> Result<()> {
        let mut entries = self.entries.clone();
        if let Some(existing) = entries.iter_mut().find(|existing| existing.id == entry.id) {
            // A rescan must not replace the metadata of an object already uploaded.
            if existing.confirmed_at.is_some() {
                return Ok(());
            }
            *existing = entry;
        } else {
            ensure!(
                entries.len() < MAX_PENDING_ENTRIES,
                "archive journal is full"
            );
            entries.insert(0, entry);
        }
        self.persist(&entries).await?;
        self.entries = entries;
        Ok(())
    }

    pub(super) async fn remove(&mut self, id: SegmentId) -> Result<()> {
        let mut entries = self.entries.clone();
        let original_len = entries.len();
        entries.retain(|entry| entry.id != id);
        if entries.len() == original_len {
            return Ok(());
        }
        self.persist(&entries).await?;
        self.entries = entries;
        Ok(())
    }

    async fn persist(&self, entries: &[ArchiveEntry]) -> Result<()> {
        let root = self.root.clone();
        let encoded = if entries.is_empty() {
            None
        } else {
            let bytes = serde_json::to_vec(&JournalFile {
                version: JOURNAL_VERSION,
                destination: self.binding.to_string(),
                entries: entries.to_vec(),
            })?;
            ensure!(
                bytes.len() as u64 <= MAX_PENDING_BYTES,
                "archive journal is full"
            );
            Some(bytes)
        };
        tokio::task::spawn_blocking(move || {
            encoded.map_or_else(
                || root.remove_archive_pending(),
                |bytes| root.replace_archive_pending(&bytes),
            )
        })
        .await??;
        Ok(())
    }
}

fn read_journal(root: &DataRoot, binding: &str) -> Result<Vec<ArchiveEntry>> {
    let Some(file) = root.open_archive_pending()? else {
        return Ok(Vec::new());
    };
    ensure!(
        file.metadata()?.len() <= MAX_PENDING_BYTES,
        "archive journal is full"
    );
    let mut bytes = Vec::new();
    file.take(MAX_PENDING_BYTES + 1).read_to_end(&mut bytes)?;
    ensure!(
        bytes.len() as u64 <= MAX_PENDING_BYTES,
        "archive journal is full"
    );
    let journal: JournalFile = serde_json::from_slice(&bytes)?;
    ensure!(
        journal.version == JOURNAL_VERSION,
        "unsupported archive journal"
    );
    ensure!(
        journal.entries.len() <= MAX_PENDING_ENTRIES,
        "archive journal is full"
    );
    if journal.destination != binding {
        root.remove_archive_pending()?;
        return Ok(Vec::new());
    }

    let mut ids = HashSet::new();
    for entry in &journal.entries {
        ensure!(entry.sha256.is_some(), "missing SHA-256 in archive journal");
        ensure!(
            entry.min_ts <= entry.max_ts,
            "invalid archive journal timestamps"
        );
        SegmentAddress::new(entry.id)?;
        ensure!(ids.insert(entry.id), "duplicate archive journal entry");
        ensure!(
            entry.type_ids.windows(2).all(|pair| pair[0] < pair[1]),
            "invalid archive journal type IDs"
        );
    }
    Ok(journal.entries)
}
