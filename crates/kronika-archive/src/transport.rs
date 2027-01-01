//! Object versions, conditional reads and listings.

use std::{fmt, ops::Range};

use kronika_layout::{SegmentAddress, SegmentId};

use super::catalog::HEAD_KEY;

/// An S3 `ETag` or a GCS generation used for conditional requests.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct ObjectVersion(pub(crate) String);

impl ObjectVersion {
    /// The version token as supplied by storage.
    #[must_use]
    pub fn as_str(&self) -> &str {
        &self.0
    }
}

/// Bytes from a single object version.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VersionedBytes {
    /// Object body or requested byte range.
    pub bytes: Vec<u8>,
    /// Version read by this request.
    pub version: ObjectVersion,
}

/// Result of a conditional catalog read.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum GetOutcome {
    /// The supplied version is still current; no object body was returned.
    NotModified,
    /// The object body and its version.
    Object(VersionedBytes),
}

/// Metadata for a completed ZMS download.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DownloadedObject {
    /// Version returned by object storage.
    pub version: ObjectVersion,
    /// SHA-256 of the bytes written.
    pub sha256: [u8; 32],
}

/// A live ZMS object in a listing.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ListEntry {
    /// Full canonical object key, including the source prefix.
    pub key: String,
    /// Object size in bytes.
    pub size: u64,
    /// Version at the time of listing.
    pub version: ObjectVersion,
}

/// One page of objects under a source prefix.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ListPage {
    /// Objects with canonical ZMS keys.
    pub entries: Vec<ListEntry>,
    /// Pass this token to the next request. `None` marks the last page.
    pub next_token: Option<String>,
}

/// Object-storage failure without SDK diagnostics, credentials, or request data.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TransportError {
    /// The requested object does not exist (`NoSuchKey` / HTTP 404).
    NotFound,
    /// Storage denied the operation (`AccessDenied` / HTTP 403).
    AccessDenied,
    /// The object must be restored from cold storage before reading.
    Cold,
    /// An `ETag` or generation precondition failed (HTTP 412).
    PreconditionFailed,
    /// The requested version is still current (HTTP 304).
    NotModified,
    /// The key is not canonical for this source.
    InvalidKey,
    /// A version token is not valid for the selected provider.
    InvalidVersion,
    /// A byte range is empty or lies beyond the known object length.
    InvalidRange,
    /// Response metadata is missing, inconsistent, or for another version.
    InvalidResponse,
    /// The body exceeded the caller's byte limit.
    SizeLimit,
    /// The body ended before the required number of bytes arrived.
    UnexpectedLength,
    /// The destination writer failed.
    Io,
    /// The request timed out or failed for an unknown reason.
    Unavailable,
}

impl fmt::Display for TransportError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let message = match self {
            Self::NotFound => "archive object not found",
            Self::AccessDenied => "archive object access denied",
            Self::Cold => "archive object requires restoration from cold storage",
            Self::PreconditionFailed => "archive object precondition failed",
            Self::NotModified => "archive object not modified",
            Self::InvalidKey => "invalid archive object key",
            Self::InvalidVersion => "invalid archive object version",
            Self::InvalidRange => "invalid archive object byte range",
            Self::InvalidResponse => "inconsistent archive object response",
            Self::SizeLimit => "archive object exceeds the byte limit",
            Self::UnexpectedLength => "archive object ended before the expected length",
            Self::Io => "failed to write downloaded archive object",
            Self::Unavailable => "archive request failed or timed out",
        };
        f.write_str(message)
    }
}

impl std::error::Error for TransportError {}

pub(crate) fn index_key(source_prefix: &str, key: &str) -> Result<String, TransportError> {
    let page_name = key
        .strip_prefix("_index/pages/")
        .and_then(|name| name.strip_suffix(".json.zst"));
    let valid_page = page_name.is_some_and(|hash| {
        hash.len() == 64
            && hash
                .bytes()
                .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
    });
    if key == HEAD_KEY || valid_page {
        Ok(format!("{source_prefix}/{key}"))
    } else {
        Err(TransportError::InvalidKey)
    }
}

pub(crate) fn is_zms_key(source_prefix: &str, key: &str) -> bool {
    let Some(relative) = key
        .strip_prefix(source_prefix)
        .and_then(|key| key.strip_prefix('/'))
    else {
        return false;
    };
    let mut components = relative.split('/');
    let (Some(year), Some(month), Some(day), Some(file_name), None) = (
        components.next(),
        components.next(),
        components.next(),
        components.next(),
        components.next(),
    ) else {
        return false;
    };
    let Some(raw_id) = file_name.strip_suffix(".zms") else {
        return false;
    };
    let Ok(raw_id) = raw_id.parse::<i64>() else {
        return false;
    };
    let Ok(id) = SegmentId::new(raw_id) else {
        return false;
    };
    let Ok(address) = SegmentAddress::new(id) else {
        return false;
    };
    year == address.day.year_component()
        && month == address.day.month_component()
        && day == address.day.day_component()
        && file_name == address.zms_name()
}

pub(crate) const fn checked_range(
    range: Range<u64>,
    object_len: u64,
) -> Result<u64, TransportError> {
    if range.start >= range.end || range.end > object_len {
        return Err(TransportError::InvalidRange);
    }
    Ok(range.end - range.start)
}

pub(crate) struct ExactLength {
    expected: u64,
    actual: u64,
}

impl ExactLength {
    pub(crate) const fn new(expected: u64) -> Self {
        Self {
            expected,
            actual: 0,
        }
    }

    pub(crate) fn add(&mut self, count: usize) -> Result<(), TransportError> {
        self.actual = self
            .actual
            .checked_add(count as u64)
            .ok_or(TransportError::SizeLimit)?;
        if self.actual > self.expected {
            return Err(TransportError::SizeLimit);
        }
        Ok(())
    }

    pub(crate) const fn finish(self) -> Result<(), TransportError> {
        if self.actual == self.expected {
            Ok(())
        } else {
            Err(TransportError::UnexpectedLength)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const PREFIX: &str = "organization/source";
    const ID: i64 = 1_709_164_800_000_000;

    #[test]
    fn index_keys_are_limited_to_the_versioned_catalog_layout() {
        let hash = "0123456789abcdef".repeat(4);
        assert_eq!(
            index_key(PREFIX, HEAD_KEY).expect("head key"),
            "organization/source/_index/head.json.zst"
        );
        assert_eq!(
            index_key(PREFIX, &format!("_index/pages/{hash}.json.zst")).expect("page key"),
            format!("organization/source/_index/pages/{hash}.json.zst")
        );
        for key in [
            "segment.zms",
            "_index/pages/../head.json.zst",
            "_index/pages/ABCD.json.zst",
            "_index/other.json.zst",
            "/_index/head.json.zst",
        ] {
            assert_eq!(index_key(PREFIX, key), Err(TransportError::InvalidKey));
        }
    }

    #[test]
    fn zms_keys_must_match_the_canonical_segment_address_and_source() {
        let destination =
            SegmentAddress::new(SegmentId::new(ID).expect("segment ID")).expect("segment address");
        let key = format!(
            "{PREFIX}/{}/{}/{}/{}",
            destination.day.year_component(),
            destination.day.month_component(),
            destination.day.day_component(),
            destination.zms_name()
        );
        assert!(is_zms_key(PREFIX, &key));
        assert!(!is_zms_key("other", &key));
        assert!(!is_zms_key(
            PREFIX,
            &key.replace("2024/02/29", "2024/02/28")
        ));
        assert!(!is_zms_key(PREFIX, &key.replace(".zms", ".idx")));
        assert!(!is_zms_key(PREFIX, &format!("{key}/extra")));
    }

    #[test]
    fn exact_length_accepts_only_the_required_number_of_bytes() {
        let mut length = ExactLength::new(3);
        length.add(2).expect("below limit");
        length.add(1).expect("at limit");
        length.finish().expect("exact body");

        let mut short = ExactLength::new(3);
        short.add(2).expect("below limit");
        assert_eq!(short.finish(), Err(TransportError::UnexpectedLength));

        let mut long = ExactLength::new(3);
        assert_eq!(long.add(4), Err(TransportError::SizeLimit));
    }
}
