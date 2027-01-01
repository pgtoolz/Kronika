//! File preparation and upload results.

use std::{
    fs::File,
    io::{Read as _, Seek as _},
};

use crate::ArchiveEntry;
use kronika_format::Crc32c;
use kronika_layout::{LayoutError, SegmentId};
use sha2::{Digest as _, Sha256};
use tokio::time::Instant;

const MAX_PREPARED_LEN: u64 = 5 * 1024 * 1024 * 1024;
pub(crate) const IO_BUFFER_SIZE: usize = 64 * 1024;

/// Result of a successful create-only upload.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CreateOutcome {
    /// The object was created by this attempt.
    Created,
    /// An existing object was read back and matched the local bytes.
    VerifiedExisting,
}

/// Upload failure without provider diagnostics.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum UploadError {
    /// The key exists with a different length or SHA-256.
    Conflict,
    /// The attempt did not prove that identical bytes are stored.
    Unverified,
}

impl std::fmt::Display for UploadError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            Self::Conflict => "archive object already exists with different bytes",
            Self::Unverified => "archive upload could not be verified",
        })
    }
}

impl std::error::Error for UploadError {}

impl From<std::io::Error> for UploadError {
    fn from(_error: std::io::Error) -> Self {
        Self::Unverified
    }
}

#[derive(Debug)]
pub(crate) struct PreparedFile {
    pub(crate) file: File,
    pub(crate) len: u64,
    pub(crate) sha256: [u8; 32],
    pub(crate) crc32c: u32,
}
/// An open file with its segment ID, length and checksums. The caller must
/// keep the contents unchanged until the upload completes.
#[derive(Debug)]
pub struct PreparedUpload {
    id: SegmentId,
    prepared: PreparedFile,
}

impl PreparedUpload {
    /// Segment ID supplied at preparation.
    #[must_use]
    pub const fn id(&self) -> SegmentId {
        self.id
    }
    /// File size in bytes at preparation.
    #[must_use]
    pub const fn size(&self) -> u64 {
        self.prepared.len
    }

    /// The original file handle, rewound after hashing.
    #[must_use]
    pub const fn file(&self) -> &File {
        &self.prepared.file
    }

    /// Combines the file size and SHA-256 with the supplied ZMS catalog.
    ///
    /// # Errors
    ///
    /// Returns [`LayoutError::SegmentIdOutOfRange`] for an unrepresentable ID.
    pub fn archive_entry(
        &self,
        confirmed_at: Option<i64>,
        catalog: &kronika_format::Catalog,
    ) -> Result<ArchiveEntry, LayoutError> {
        ArchiveEntry::from_catalog(
            self.id,
            self.prepared.len,
            Some(self.prepared.sha256),
            confirmed_at,
            catalog,
        )
    }
    pub(crate) fn into_prepared(self) -> PreparedFile {
        self.prepared
    }
}

/// Hashes and rewinds an open ZMS (limit: `5 GiB`) without reopening its path.
/// The timeout is checked after hashing, not during blocking reads.
///
/// # Errors
///
/// [`UploadError::Unverified`] indicates an invalid ID, an I/O error, a change
/// in length, an oversized file, or an expired deadline.
pub async fn prepare_upload(
    id: SegmentId,
    file: File,
    attempt_timeout: std::time::Duration,
) -> Result<PreparedUpload, UploadError> {
    kronika_layout::SegmentAddress::new(id).map_err(|_error| UploadError::Unverified)?;
    let deadline = Instant::now() + attempt_timeout;
    let prepared = prepare_file(file, deadline, MAX_PREPARED_LEN).await?;
    Ok(PreparedUpload { id, prepared })
}

/// Wait for blocking reads to finish even if the deadline passes.
pub(crate) async fn prepare_file(
    file: File,
    deadline: Instant,
    max_len: u64,
) -> Result<PreparedFile, UploadError> {
    tokio::task::spawn_blocking(move || prepare_blocking(file, deadline, max_len))
        .await
        .map_err(|_error| UploadError::Unverified)?
}

fn prepare_blocking(
    mut file: File,
    deadline: Instant,
    max_len: u64,
) -> Result<PreparedFile, UploadError> {
    let initial_len = file.metadata()?.len();
    if initial_len > max_len {
        return Err(UploadError::Unverified);
    }
    file.rewind()?;

    let mut sha256 = Sha256::new();
    let mut crc32c = Crc32c::new();
    let mut actual_len = 0_u64;
    let mut buffer = vec![0_u8; IO_BUFFER_SIZE];
    loop {
        let count = file.read(&mut buffer)?;
        if count == 0 {
            break;
        }
        sha256.update(&buffer[..count]);
        crc32c.update(&buffer[..count]);
        actual_len += count as u64;
        if actual_len > initial_len {
            return Err(UploadError::Unverified);
        }
    }
    if actual_len != initial_len {
        return Err(UploadError::Unverified);
    }

    file.rewind()?;
    if Instant::now() >= deadline {
        return Err(UploadError::Unverified);
    }
    Ok(PreparedFile {
        file,
        len: initial_len,
        sha256: sha256.finalize().into(),
        crc32c: crc32c.finalize(),
    })
}

#[cfg(test)]
mod tests {
    use std::io::{Seek as _, SeekFrom, Write as _};

    use super::*;

    #[tokio::test]
    async fn preparation_hashes_the_whole_open_file_and_rewinds() {
        let mut file = tempfile::tempfile().expect("temporary file");
        file.write_all(b"123456789").expect("write fixture");
        file.seek(SeekFrom::Start(4)).expect("move cursor");

        let mut prepared = prepare_file(
            file,
            Instant::now() + std::time::Duration::from_secs(1),
            1024,
        )
        .await
        .expect("prepare file");
        assert_eq!(prepared.len, 9);
        assert_eq!(prepared.crc32c, 0xe306_9283);
        assert_eq!(
            prepared.sha256,
            Sha256::digest(b"123456789").as_slice(),
            "SHA-256 covers bytes before the initial cursor"
        );
        assert_eq!(prepared.file.stream_position().expect("rewound cursor"), 0);
    }

    #[tokio::test]
    async fn oversized_file_is_rejected_before_reading_or_rewinding() {
        let mut file = tempfile::tempfile().expect("temporary file");
        file.write_all(b"12345").expect("write fixture");
        file.seek(SeekFrom::Start(3)).expect("move cursor");

        assert!(matches!(
            prepare_file(
                file.try_clone().expect("clone descriptor"),
                Instant::now() + std::time::Duration::from_secs(1),
                4
            )
            .await,
            Err(UploadError::Unverified)
        ));
        assert_eq!(file.stream_position().expect("unchanged cursor"), 3);
    }

    #[tokio::test]
    async fn bytes_beyond_the_initial_length_are_rejected() {
        // procfs reports length zero but yields bytes, simulating a concurrent append.
        let file = File::open("/proc/self/cmdline").expect("open procfs fixture");
        assert_eq!(file.metadata().expect("procfs metadata").len(), 0);

        assert!(matches!(
            prepare_file(
                file,
                Instant::now() + std::time::Duration::from_secs(1),
                1024
            )
            .await,
            Err(UploadError::Unverified)
        ));
    }

    #[tokio::test]
    async fn expired_preparation_deadline_finishes_without_network_work() {
        let file = tempfile::tempfile().expect("temporary file");
        assert!(matches!(
            prepare_file(file, Instant::now(), 1024).await,
            Err(UploadError::Unverified)
        ));
    }
}
