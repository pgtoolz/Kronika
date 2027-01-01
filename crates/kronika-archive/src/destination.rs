//! Archive destinations and object keys.

use anyhow::{Result, ensure};
use kronika_layout::{LayoutError, SegmentAddress, SegmentId};

/// The bucket and key prefix for one archive source.
#[derive(Debug, Clone)]
pub struct UploadDestination {
    pub(crate) bucket: String,
    source_prefix: String,
    pub(crate) provider: ArchiveProvider,
}

impl UploadDestination {
    /// Validates settings without loading credentials. If all options are absent,
    /// archiving is disabled and the result is `None`.
    ///
    /// # Errors
    ///
    /// Fails on unknown providers, incomplete or invalid settings, or S3 options with GCS.
    pub fn from_options(
        provider: Option<&str>,
        bucket: Option<&str>,
        source_prefix: Option<&str>,
        region: Option<&str>,
        endpoint: Option<&str>,
    ) -> Result<Option<Self>> {
        let Some(provider) = provider else {
            ensure!(
                bucket.is_none()
                    && source_prefix.is_none()
                    && region.is_none()
                    && endpoint.is_none(),
                "set --archive-provider or KRONIKA_ARCHIVE_PROVIDER to use archive settings"
            );
            return Ok(None);
        };
        let provider = match provider {
            "s3" => ArchiveProvider::S3(S3Config::new(
                region.unwrap_or_default(),
                endpoint.map(str::to_owned),
            )?),
            "gcs" => {
                ensure!(
                    region.is_none() && endpoint.is_none(),
                    "omit --archive-region and --archive-endpoint for GCS"
                );
                ArchiveProvider::GoogleCloudStorage
            }
            _ => anyhow::bail!("archive provider must be s3 or gcs"),
        };
        Self::new(
            bucket.unwrap_or_default(),
            source_prefix.unwrap_or_default(),
            provider,
        )
        .map(Some)
    }

    /// Sets the bucket and relative source prefix without contacting storage.
    ///
    /// # Errors
    ///
    /// Rejects blank bucket names and prefixes that are not canonical relative paths.
    pub fn new(
        bucket: impl Into<String>,
        source_prefix: impl Into<String>,
        provider: ArchiveProvider,
    ) -> Result<Self> {
        let bucket = bucket.into();
        let bucket = required(&bucket, "bucket")?;
        let source_prefix = source_prefix.into();
        ensure!(
            !source_prefix.trim().is_empty(),
            "archive prefix must not be empty"
        );
        ensure!(
            source_prefix.split('/').all(|component| {
                !component.is_empty()
                    && component == component.trim()
                    && component != "."
                    && component != ".."
            }) && !source_prefix.contains('\\')
                && !source_prefix.chars().any(char::is_control),
            "invalid archive prefix: use a relative path such as production/node-a"
        );
        Ok(Self {
            bucket,
            source_prefix,
            provider,
        })
    }

    /// Returns `<source-prefix>/YYYY/MM/DD/<SegmentId>.zms` using the UTC segment date.
    ///
    /// # Errors
    ///
    /// Returns [`LayoutError`] if the segment ID has no canonical address.
    pub fn zms_key(&self, segment_id: SegmentId) -> Result<String, LayoutError> {
        let address = SegmentAddress::new(segment_id)?;
        Ok(format!(
            "{}/{}/{}/{}/{}",
            self.source_prefix,
            address.day.year_component(),
            address.day.month_component(),
            address.day.day_component(),
            address.zms_name()
        ))
    }

    pub(crate) fn source_prefix(&self) -> &str {
        &self.source_prefix
    }

    /// Provider name used in configuration and diagnostics: `s3` or `gcs`.
    #[must_use]
    pub const fn provider_name(&self) -> &'static str {
        match &self.provider {
            ArchiveProvider::S3(_) => "s3",
            ArchiveProvider::GoogleCloudStorage => "gcs",
        }
    }

    /// Stable identifier for the recovery journal and disk cache. It hashes the
    /// provider, bucket, prefix, region and endpoint, not credentials.
    #[must_use]
    pub fn journal_binding(&self) -> String {
        use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
        use sha2::{Digest as _, Sha256};

        let (region, endpoint) = match &self.provider {
            ArchiveProvider::S3(config) => (
                config.region.as_str(),
                config.endpoint.as_deref().unwrap_or(""),
            ),
            ArchiveProvider::GoogleCloudStorage => ("", ""),
        };
        let mut hash = Sha256::new();
        for value in [
            self.provider_name(),
            &self.bucket,
            &self.source_prefix,
            region,
            endpoint,
        ] {
            hash.update((value.len() as u64).to_be_bytes());
            hash.update(value.as_bytes());
        }
        URL_SAFE_NO_PAD.encode(hash.finalize())
    }
}

/// Storage service for an archive destination.
#[derive(Debug, Clone)]
pub enum ArchiveProvider {
    /// AWS S3 or an S3-compatible endpoint.
    S3(S3Config),
    /// Native Google Cloud Storage, not its S3 interoperability API.
    GoogleCloudStorage,
}

/// Region and endpoint for S3 or compatible storage.
#[derive(Debug, Clone)]
pub struct S3Config {
    pub(crate) region: String,
    pub(crate) endpoint: Option<String>,
}

impl S3Config {
    /// Configures an S3 region. A custom endpoint enables path-style addressing.
    ///
    /// # Errors
    ///
    /// Rejects blank regions and endpoints that lack an HTTP(S) scheme or host,
    /// or contain credentials, whitespace, a query or a fragment.
    pub fn new(region: impl Into<String>, endpoint: Option<String>) -> Result<Self> {
        let endpoint = endpoint
            .map(|endpoint| required(&endpoint, "S3 endpoint"))
            .transpose()?;
        if let Some(endpoint) = &endpoint {
            validate_endpoint(endpoint)?;
        }
        let region = region.into();
        Ok(Self {
            region: required(&region, "S3 region")?,
            endpoint,
        })
    }

    pub(crate) const fn force_path_style(&self) -> bool {
        self.endpoint.is_some()
    }
}

fn required(value: &str, field: &str) -> Result<String> {
    let value = value.trim();
    ensure!(!value.is_empty(), "archive {field} must not be empty");
    Ok(value.to_owned())
}

fn validate_endpoint(endpoint: &str) -> Result<()> {
    let authority_and_path = endpoint
        .strip_prefix("https://")
        .or_else(|| endpoint.strip_prefix("http://"))
        .filter(|rest| !rest.is_empty() && !rest.starts_with('/'));
    let authority = authority_and_path
        .and_then(|rest| rest.split('/').next())
        .unwrap_or_default();
    ensure!(
        !authority.is_empty()
            && !authority.starts_with(':')
            && !endpoint.chars().any(char::is_whitespace)
            && !endpoint.chars().any(char::is_control)
            && !endpoint.contains(['@', '?', '#']),
        "use an absolute HTTP or HTTPS URL for the S3 endpoint, without credentials, query or fragment"
    );
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    const LEAP_DAY: i64 = 1_709_164_800_000_000;
    const NEXT_DAY: i64 = 1_709_251_200_000_000;

    fn destination(prefix: &str) -> UploadDestination {
        UploadDestination::new(
            "kronika-archive",
            prefix,
            ArchiveProvider::GoogleCloudStorage,
        )
        .expect("valid destination")
    }

    #[test]
    fn archive_is_disabled_by_default() {
        assert!(
            UploadDestination::from_options(None, None, None, None, None)
                .expect("valid default")
                .is_none()
        );
    }

    #[test]
    fn closed_zms_keys_use_the_operator_source_prefix() {
        for (prefix, expected) in [
            ("node-a", "node-a/2024/02/29/1709164800000000.zms"),
            (
                "org/production/node-a",
                "org/production/node-a/2024/02/29/1709164800000000.zms",
            ),
        ] {
            let destination = destination(prefix);
            assert_eq!(destination.bucket, "kronika-archive");
            assert_eq!(
                destination
                    .zms_key(SegmentId::new(LEAP_DAY).expect("segment id"))
                    .expect("object key"),
                expected
            );
        }
    }

    #[test]
    fn closed_zms_keys_change_at_the_utc_day_boundary() {
        let destination = destination("node-a");
        for (timestamp, day) in [(NEXT_DAY - 1, "2024/02/29"), (NEXT_DAY, "2024/03/01")] {
            assert_eq!(
                destination
                    .zms_key(SegmentId::new(timestamp).expect("segment id"))
                    .expect("object key"),
                format!("node-a/{day}/{timestamp}.zms")
            );
        }
    }

    #[test]
    fn s3_endpoint_selects_path_style_and_gcs_is_native() {
        let aws = S3Config::new("eu-west-1", None).expect("AWS configuration");
        let aws = UploadDestination::new("kronika-archive", "node-a", ArchiveProvider::S3(aws))
            .expect("AWS destination");
        let ArchiveProvider::S3(aws) = aws.provider else {
            panic!("expected AWS S3 provider");
        };
        assert_eq!(aws.region, "eu-west-1");
        assert_eq!(aws.endpoint, None);
        assert!(!aws.force_path_style());

        let local = S3Config::new("us-east-1", Some("http://127.0.0.1:9000".to_owned()))
            .expect("local S3 configuration");
        assert_eq!(local.endpoint.as_deref(), Some("http://127.0.0.1:9000"));
        assert!(local.force_path_style());

        let gcs = destination("node-a");
        assert!(matches!(gcs.provider, ArchiveProvider::GoogleCloudStorage));
        assert_eq!(gcs.provider_name(), "gcs");
    }

    #[test]
    fn missing_and_incomplete_destination_configuration_is_rejected() {
        for bucket in ["", " \t\n"] {
            assert!(
                UploadDestination::new(bucket, "node-a", ArchiveProvider::GoogleCloudStorage,)
                    .is_err(),
                "empty bucket must be rejected"
            );
        }
        for prefix in ["", " \t\n"] {
            assert!(
                UploadDestination::new(
                    "kronika-archive",
                    prefix,
                    ArchiveProvider::GoogleCloudStorage,
                )
                .is_err(),
                "empty source prefix must be rejected"
            );
        }
        for region in ["", " \t\n"] {
            assert!(S3Config::new(region, None).is_err());
        }
        assert!(S3Config::new("us-east-1", Some(" \t".to_owned())).is_err());
    }

    #[test]
    fn ambiguous_and_dangerous_source_prefixes_are_rejected() {
        for prefix in [
            "/node-a",
            "node-a/",
            "node-a ",
            "node-a\n",
            "org/ /node-a",
            "node-a//child",
            ".",
            "..",
            "./node-a",
            "node-a/.",
            "../node-a",
            "node-a/..",
            "node-a/../node-b",
            "node-a\\..\\node-b",
            "node-a/\0/node-b",
            "node-a/\n/node-b",
        ] {
            assert!(
                UploadDestination::new(
                    "kronika-archive",
                    prefix,
                    ArchiveProvider::GoogleCloudStorage,
                )
                .is_err(),
                "unsafe source prefix {prefix:?} must be rejected"
            );
        }
    }

    #[test]
    fn complete_s3_and_gcs_options_are_validated_without_credentials() {
        let destination = UploadDestination::from_options(
            Some("s3"),
            Some("archive"),
            Some("org/node-a"),
            Some("eu-west-1"),
            Some("http://127.0.0.1:9000"),
        )
        .expect("valid S3 options")
        .expect("enabled S3 archive");
        let ArchiveProvider::S3(config) = destination.provider else {
            panic!("S3 provider");
        };
        assert!(config.force_path_style());

        assert!(matches!(
            UploadDestination::from_options(
                Some("gcs"),
                Some("archive"),
                Some("org/node-a"),
                None,
                None,
            )
            .map(|destination| destination.map(|value| value.provider)),
            Ok(Some(ArchiveProvider::GoogleCloudStorage))
        ));
    }

    #[test]
    fn incomplete_or_cross_provider_options_are_rejected() {
        for options in [
            (None, Some("archive"), None, None, None),
            (Some("s3"), Some("archive"), Some("node-a"), None, None),
            (
                Some("gcs"),
                Some("archive"),
                Some("node-a"),
                Some("eu-west-1"),
                None,
            ),
            (
                Some("gcs"),
                Some("archive"),
                Some("node-a"),
                None,
                Some("https://storage.example"),
            ),
        ] {
            let (provider, bucket, prefix, region, endpoint) = options;
            assert!(
                UploadDestination::from_options(provider, bucket, prefix, region, endpoint)
                    .is_err()
            );
        }
    }

    #[test]
    fn unsafe_s3_endpoints_are_rejected_without_echoing_them() {
        for endpoint in [
            "storage.example",
            "ftp://storage.example",
            "http:///missing-host",
            "http://:9000/missing-host",
            "https://user:RAW_SECRET@storage.example",
            "https://storage.example/?token=RAW_SECRET",
            "https://storage.example/#RAW_SECRET",
            "https://storage.example/a b",
        ] {
            let error =
                S3Config::new("us-east-1", Some(endpoint.to_owned())).expect_err("unsafe endpoint");
            assert!(!error.to_string().contains("RAW_SECRET"));
        }
    }
}
