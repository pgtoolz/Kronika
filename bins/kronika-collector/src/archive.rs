mod journal;
mod worker;

use anyhow::Result;
pub(crate) use kronika_archive::UploadDestination;

pub(crate) use worker::start;

/// Validate after parsing so a bad archive setting doesn't stop collection.
#[derive(Debug, Default, clap::Args)]
pub(crate) struct ArchiveOptions {
    /// Upload closed ZMS files to S3 or Google Cloud Storage. Off by default.
    #[arg(
        long = "archive-provider",
        env = "KRONIKA_ARCHIVE_PROVIDER",
        value_name = "s3|gcs",
        help_heading = "Archive",
        hide_env_values = true
    )]
    provider: Option<String>,
    /// Existing bucket for the archive.
    #[arg(
        long = "archive-bucket",
        env = "KRONIKA_ARCHIVE_BUCKET",
        value_name = "BUCKET",
        help_heading = "Archive",
        hide_env_values = true
    )]
    bucket: Option<String>,
    /// Object key prefix unique to this collector, e.g. production/node-a.
    #[arg(
        long = "archive-prefix",
        env = "KRONIKA_ARCHIVE_PREFIX",
        value_name = "PREFIX",
        help_heading = "Archive",
        hide_env_values = true
    )]
    prefix: Option<String>,
    /// Bucket region. Required for S3, not accepted for GCS.
    #[arg(
        long = "archive-region",
        env = "KRONIKA_ARCHIVE_REGION",
        value_name = "REGION",
        help_heading = "Archive",
        hide_env_values = true
    )]
    region: Option<String>,
    /// Custom HTTP or HTTPS endpoint for S3-compatible storage.
    #[arg(
        long = "archive-endpoint",
        env = "KRONIKA_ARCHIVE_ENDPOINT",
        value_name = "URL",
        help_heading = "Archive",
        hide_env_values = true
    )]
    endpoint: Option<String>,
}

impl ArchiveOptions {
    pub(crate) fn validated(&self) -> Result<Option<UploadDestination>> {
        UploadDestination::from_options(
            self.provider.as_deref(),
            self.bucket.as_deref(),
            self.prefix.as_deref(),
            self.region.as_deref(),
            self.endpoint.as_deref(),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn archive_is_disabled_by_default() {
        assert!(
            ArchiveOptions::default()
                .validated()
                .expect("valid default")
                .is_none()
        );
    }

    #[test]
    fn invalid_archive_combination_does_not_reject_collector_configuration() {
        let config = crate::config::parse_from([
            "kronika-collector",
            "--storage-dir",
            "/recording",
            "--archive-provider",
            "gcs",
            "--archive-bucket",
            "archive",
            "--archive-prefix",
            "node-a",
            "--archive-endpoint",
            "https://wrong.example",
        ])
        .expect("archive-only error must be non-fatal");
        assert!(config.archive.is_none());
        assert!(config.archive_diagnostic.is_some());
    }

    #[test]
    fn unknown_cli_provider_disables_only_archive_without_echoing_the_value() {
        let config = crate::config::parse_from([
            "kronika-collector",
            "--storage-dir",
            "/recording",
            "--archive-provider",
            "RAW_SECRET",
        ])
        .expect("unknown archive provider must be non-fatal");
        assert_eq!(config.storage_dir, std::path::Path::new("/recording"));
        assert!(config.archive.is_none());
        let diagnostic = config.archive_diagnostic.as_deref().expect("warning");
        assert!(!diagnostic.contains("RAW_SECRET"));
    }
}
