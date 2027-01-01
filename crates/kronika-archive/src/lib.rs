//! Archive closed ZMS segments in S3 or Google Cloud Storage.
//!
//! [`ArchiveClient`] never overwrites a ZMS object. [`ArchiveCatalog`] tracks
//! publication history in memory; [`CatalogReader`] and [`CatalogWriter`]
//! load and publish it in object storage.

mod catalog;

mod destination;
mod disk_cache;
mod gcs;
mod read;
mod reconcile;
mod s3;
mod snapshot;
#[cfg(test)]
mod test_support;
mod transport;
mod upload;

use std::{fs::File, ops::Range, time::Duration};

use rustls::crypto::CryptoProvider;

pub use catalog::{
    ArchiveCatalog, ArchiveEntry, ArchiveSection, CATALOG_VERSION, CatalogError, CatalogHead,
    CatalogUpdate, DecodeLimits, EncodedPage, HEAD_KEY, PAGE_ENTRIES, PageRef, Predecessor,
};

pub use destination::{ArchiveProvider, S3Config, UploadDestination};
pub use disk_cache::{
    ArchiveCacheLease, ArchiveDiskCache, ArchiveDiskCacheLimits, ArchiveDownloadProgress,
    CachedArchiveSegment,
};
pub use read::{
    ArchiveCacheLimits, ArchiveFetch, ArchiveFetchError, ArchiveFetchFailure, ArchiveReader,
    ArchiveSegment,
};
pub use snapshot::{
    CatalogPublishOutcome, CatalogReader, CatalogStoreError, CatalogWriter, RebuildReport,
};
pub use transport::{
    DownloadedObject, GetOutcome, ListEntry, ListPage, ObjectVersion, TransportError,
    VersionedBytes,
};
pub use upload::{CreateOutcome, PreparedUpload, UploadError, prepare_upload};

/// Client for one archive destination.
#[derive(Debug, Clone)]
pub struct ArchiveClient {
    destination: UploadDestination,
    transport: Transport,
}

#[derive(Debug, Clone)]
enum Transport {
    S3(s3::S3Transport),
    Gcs(Box<gcs::GcsTransport>),
}

impl ArchiveClient {
    /// Uses the provider's default credential chain. For [`Self::create_only`],
    /// `attempt_timeout` includes local hashing, but blocking reads can delay
    /// the deadline check until hashing finishes.
    ///
    /// # Errors
    ///
    /// Returns [`UploadError::Unverified`] if TLS or client setup fails.
    pub async fn connect(
        destination: &UploadDestination,
        attempt_timeout: Duration,
    ) -> Result<Self, UploadError> {
        configure_crypto_provider()?;
        let transport = match &destination.provider {
            ArchiveProvider::S3(config) => Transport::S3(
                s3::S3Transport::connect(config, destination.bucket.clone(), attempt_timeout).await,
            ),
            ArchiveProvider::GoogleCloudStorage => Transport::Gcs(Box::new(
                gcs::GcsTransport::connect(destination.bucket.clone(), attempt_timeout).await?,
            )),
        };
        Ok(Self {
            destination: destination.clone(),
            transport,
        })
    }
    pub(crate) const fn destination(&self) -> &UploadDestination {
        &self.destination
    }

    /// Uploads the open file at a key from [`UploadDestination::zms_key`].
    /// If the object exists, its bytes must match the file.
    ///
    /// # Errors
    ///
    /// Different content returns [`UploadError::Conflict`]. Other failures return
    /// [`UploadError::Unverified`], including invalid keys rejected before network I/O.
    pub async fn create_only(&self, key: &str, file: File) -> Result<CreateOutcome, UploadError> {
        if !transport::is_zms_key(self.destination.source_prefix(), key) {
            return Err(UploadError::Unverified);
        }
        match &self.transport {
            Transport::S3(transport) => transport.create_only(key, file).await,
            Transport::Gcs(transport) => Box::pin(transport.create_only(key, file)).await,
        }
    }

    /// Uploads a file from [`prepare_upload`] using its segment ID and checksums.
    ///
    /// # Errors
    ///
    /// Returns the same errors as [`Self::create_only`].
    pub async fn create_prepared(
        &self,
        prepared: PreparedUpload,
    ) -> Result<CreateOutcome, UploadError> {
        let key = self
            .destination
            .zms_key(prepared.id())
            .map_err(|_error| UploadError::Unverified)?;
        let prepared = prepared.into_prepared();
        match &self.transport {
            Transport::S3(transport) => transport.create_prepared(&key, prepared).await,
            Transport::Gcs(transport) => Box::pin(transport.create_prepared(&key, prepared)).await,
        }
    }

    /// Checks a remote object against the entry's size and SHA-256.
    /// Returns `false` only if storage confirms the object is absent.
    ///
    /// # Errors
    ///
    /// A SHA-256 mismatch returns [`UploadError::Conflict`]. A missing digest,
    /// wrong length, invalid key or failed download returns [`UploadError::Unverified`].
    pub async fn verify_entry(&self, entry: &ArchiveEntry) -> Result<bool, UploadError> {
        let Some(expected_sha256) = entry.sha256 else {
            return Err(UploadError::Unverified);
        };
        let key = self
            .destination
            .zms_key(entry.id)
            .map_err(|_error| UploadError::Unverified)?;
        let mut sink = tokio::io::sink();
        match self.download_zms(&key, entry.size, &mut sink).await {
            Ok(downloaded) if downloaded.sha256 == expected_sha256 => Ok(true),
            Ok(_) => Err(UploadError::Conflict),
            Err(TransportError::NotFound) => Ok(false),
            Err(_) => Err(UploadError::Unverified),
        }
    }

    /// Reads a catalog head or page at a source-relative key (at most `max_bytes`).
    /// If `if_none_match` is current, returns [`GetOutcome::NotModified`] instead.
    ///
    /// # Errors
    ///
    /// Fails on non-catalog keys, storage errors, inconsistent metadata or oversized bodies.
    pub async fn get_index(
        &self,
        key: &str,
        max_bytes: usize,
        if_none_match: Option<&ObjectVersion>,
    ) -> Result<GetOutcome, TransportError> {
        let key = transport::index_key(self.destination.source_prefix(), key)?;
        match &self.transport {
            Transport::S3(transport) => transport.get_object(&key, max_bytes, if_none_match).await,
            Transport::Gcs(transport) => transport.get_object(&key, max_bytes, if_none_match).await,
        }
    }

    /// Reads a byte range of a ZMS at `expected_version`. The response must
    /// describe the requested range and match the full length `object_len`.
    ///
    /// # Errors
    ///
    /// A stale version can return [`TransportError::PreconditionFailed`]. Invalid
    /// keys or ranges, storage errors and incomplete or inconsistent responses also fail.
    pub async fn get_zms_range(
        &self,
        key: &str,
        object_len: u64,
        range: Range<u64>,
        expected_version: &ObjectVersion,
    ) -> Result<VersionedBytes, TransportError> {
        if !transport::is_zms_key(self.destination.source_prefix(), key) {
            return Err(TransportError::InvalidKey);
        }
        transport::checked_range(range.clone(), object_len)?;
        match &self.transport {
            Transport::S3(transport) => {
                transport
                    .get_range(key, object_len, range, expected_version)
                    .await
            }
            Transport::Gcs(transport) => {
                transport
                    .get_range(key, object_len, range, expected_version)
                    .await
            }
        }
    }

    /// Streams exactly `expected_len` bytes to `writer` and returns their SHA-256.
    ///
    /// # Errors
    ///
    /// An invalid key, storage error, timeout, length mismatch or write error
    /// can abort the download. The writer may contain a partial file.
    pub async fn download_zms<W: tokio::io::AsyncWrite + Unpin>(
        &self,
        key: &str,
        expected_len: u64,
        writer: &mut W,
    ) -> Result<DownloadedObject, TransportError> {
        if !transport::is_zms_key(self.destination.source_prefix(), key) {
            return Err(TransportError::InvalidKey);
        }
        match &self.transport {
            Transport::S3(transport) => transport.download(key, expected_len, writer).await,
            Transport::Gcs(transport) => transport.download(key, expected_len, writer).await,
        }
    }

    /// With `None`, creates a catalog head or page only if absent. With `Some`,
    /// replaces only [`HEAD_KEY`] and only if its version still matches.
    ///
    /// # Errors
    ///
    /// [`TransportError::PreconditionFailed`] means the object already exists on
    /// creation or the head version changed. Invalid keys and storage errors also fail.
    pub async fn write_index(
        &self,
        key: &str,
        bytes: Vec<u8>,
        expected_version: Option<&ObjectVersion>,
    ) -> Result<ObjectVersion, TransportError> {
        if expected_version.is_some() && key != HEAD_KEY {
            return Err(TransportError::InvalidKey);
        }
        let key = transport::index_key(self.destination.source_prefix(), key)?;
        match &self.transport {
            Transport::S3(transport) => transport.write_index(&key, bytes, expected_version).await,
            Transport::Gcs(transport) => transport.write_index(&key, bytes, expected_version).await,
        }
    }

    /// Lists one page of ZMS objects under the source prefix. Filtering out other
    /// keys can leave an empty page with a continuation token.
    ///
    /// # Errors
    ///
    /// Fails on storage errors, timeouts or entries outside the source prefix.
    pub async fn list_zms_page(
        &self,
        continuation: Option<&str>,
    ) -> Result<ListPage, TransportError> {
        let source_prefix = self.destination.source_prefix();
        let page = match &self.transport {
            Transport::S3(transport) => transport.list_page(source_prefix, continuation).await,
            Transport::Gcs(transport) => transport.list_page(source_prefix, continuation).await,
        }?;
        let expected_prefix = format!("{source_prefix}/");
        let mut entries = Vec::new();
        for entry in page.entries {
            if !entry.key.starts_with(&expected_prefix) {
                return Err(TransportError::InvalidResponse);
            }
            if transport::is_zms_key(source_prefix, &entry.key) {
                entries.push(entry);
            }
        }
        Ok(ListPage {
            entries,
            next_token: page.next_token,
        })
    }
}

// Both SDKs can share the AWS-LC default. PostgreSQL selects ring separately.
fn configure_crypto_provider() -> Result<(), UploadError> {
    if CryptoProvider::get_default().is_none() {
        let installation = rustls::crypto::aws_lc_rs::default_provider().install_default();
        if installation.is_err() && CryptoProvider::get_default().is_none() {
            return Err(UploadError::Unverified);
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use super::*;

    #[test]
    fn tls_provider_selection_is_idempotent_and_ring_clients_remain_independent() {
        configure_crypto_provider().expect("install archive TLS provider");
        configure_crypto_provider().expect("reuse archive TLS provider");
        assert!(CryptoProvider::get_default().is_some());

        let _postgres_style_client = rustls::ClientConfig::builder_with_provider(Arc::new(
            rustls::crypto::ring::default_provider(),
        ))
        .with_safe_default_protocol_versions()
        .expect("ring remains usable alongside the archive provider");
    }
}
