//! CLI arguments and environment fallbacks, validated before runtime startup.

use std::ffi::OsString;
use std::fmt;
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use anyhow::{Context as _, Result};
use clap::{CommandFactory, FromArgMatches, Parser, ValueEnum};
use kronika_archive::UploadDestination;
pub(crate) use kronika_query::{SOURCE_OS, SOURCE_POSTGRESQL};
use tokio::sync::Semaphore;
// --sources describes configured families in the catalog; it does not filter recorded data.
const SUPPORTED_SOURCES: u32 = SOURCE_OS | SOURCE_POSTGRESQL;

/// The validated server contract.
#[derive(Debug, Clone)]
pub(crate) struct Config {
    /// Data root containing journal, segments, and derived indexes.
    pub(crate) data_root: PathBuf,
    /// Address to listen on.
    pub(crate) listen: SocketAddr,
    /// Optional account enabling browser, API, and MCP authentication.
    pub(crate) account: Option<Account>,
    /// Source-family configuration reported by the catalog.
    pub(crate) sources: u32,
    /// Label this recording as synthetic demo data in the catalog.
    pub(crate) synthetic_demo: bool,
    /// Process-wide admission for standalone export preparation.
    pub(crate) export_gate: Arc<Semaphore>,
    /// Optional read-only archive and its persistent disk cache.
    pub(crate) archive: Option<ArchiveConfig>,
}

impl Config {
    pub(crate) fn local_root(&self) -> Option<&Path> {
        (!self
            .archive
            .as_ref()
            .is_some_and(|archive| archive.archive_only))
        .then_some(&self.data_root)
    }
}

#[derive(Debug, Clone)]
pub(crate) struct ArchiveConfig {
    pub(crate) destination: UploadDestination,
    pub(crate) cache_dir: PathBuf,
    pub(crate) limits: kronika_archive::ArchiveDiskCacheLimits,
    pub(crate) archive_only: bool,
    pub(crate) runtime: Option<crate::archive::ArchiveRuntime>,
}

/// Credentials accepted directly and used to derive browser sessions.
#[derive(Clone, PartialEq, Eq)]
pub(crate) struct Account {
    /// User name.
    pub(crate) user: String,
    /// Password.
    pub(crate) password: String,
}

impl fmt::Debug for Account {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("Account { credentials: [redacted] }")
    }
}

/// Browse a Kronika recording and serve its HTTP API and MCP tools.
#[derive(Parser)]
#[command(name = "kronika-web", version, after_long_help = crate::help::EXAMPLES)]
struct Args {
    /// Local recording directory. Omit to read only from the archive.
    #[arg(
        long,
        env = "KRONIKA_STORAGE_DIR",
        value_name = "DIR",
        required_unless_present = "archive_provider",
        hide_env_values = true
    )]
    storage_dir: Option<PathBuf>,
    /// IP address and port for plain HTTP; hostnames are not accepted.
    #[arg(
        long,
        env = "KRONIKA_WEB_LISTEN",
        default_value = "127.0.0.1:8080",
        value_name = "IP:PORT",
        hide_env_values = true
    )]
    listen: SocketAddr,
    /// Configured sources: none, os, postgresql, all (legacy bitsets 0..3 also work).
    #[arg(long, env = "KRONIKA_WEB_SOURCES", default_value = "all", value_name = "SOURCES", value_parser = source_set, hide_env_values = true)]
    sources: u32,
    /// Authentication user; set together with --password, or leave both unset.
    #[arg(long, env = "KRONIKA_WEB_USER", hide_env_values = true)]
    user: Option<String>,
    /// Authentication password; set together with --user, or leave both unset.
    #[arg(long, env = "KRONIKA_WEB_PASSWORD", hide_env_values = true)]
    password: Option<String>,
    /// Mark the recording as generated demo data.
    #[arg(long, env = "KRONIKA_WEB_DEMO", value_enum, hide_env_values = true)]
    demo: Option<Demo>,
    /// Read archived ZMS files from S3 or Google Cloud Storage. Off by default.
    #[arg(
        long,
        env = "KRONIKA_WEB_ARCHIVE_PROVIDER",
        value_name = "s3|gcs",
        help_heading = "Archive",
        hide_env_values = true
    )]
    archive_provider: Option<String>,
    /// Bucket containing the archive.
    #[arg(
        long,
        env = "KRONIKA_WEB_ARCHIVE_BUCKET",
        value_name = "BUCKET",
        help_heading = "Archive",
        hide_env_values = true
    )]
    archive_bucket: Option<String>,
    /// Object key prefix used by the collector, e.g. production/node-a.
    #[arg(
        long,
        env = "KRONIKA_WEB_ARCHIVE_PREFIX",
        value_name = "PREFIX",
        help_heading = "Archive",
        hide_env_values = true
    )]
    archive_prefix: Option<String>,
    /// Bucket region. Required for S3, not accepted for GCS.
    #[arg(
        long,
        env = "KRONIKA_WEB_ARCHIVE_REGION",
        value_name = "REGION",
        help_heading = "Archive",
        hide_env_values = true
    )]
    archive_region: Option<String>,
    /// Custom HTTP or HTTPS endpoint for S3-compatible storage.
    #[arg(
        long,
        env = "KRONIKA_WEB_ARCHIVE_ENDPOINT",
        value_name = "URL",
        help_heading = "Archive",
        hide_env_values = true
    )]
    archive_endpoint: Option<String>,
    /// Directory for cached files. Required with an archive; keep it outside --storage-dir.
    #[arg(
        long,
        env = "KRONIKA_WEB_CACHE_DIR",
        value_name = "DIR",
        help_heading = "Archive",
        hide_env_values = true
    )]
    cache_dir: Option<PathBuf>,
    /// Cache size in bytes, including space reserved for downloads.
    #[arg(long, env = "KRONIKA_WEB_CACHE_MAX_BYTES", default_value_t = 1024 * 1024 * 1024, value_parser = clap::value_parser!(u64).range(1..), help_heading = "Archive", hide_env_values = true)]
    cache_max_bytes: u64,
    /// Expire cached files this many seconds after last use.
    #[arg(long, env = "KRONIKA_WEB_CACHE_MAX_AGE", default_value_t = 3600, value_parser = clap::value_parser!(u64).range(1..), help_heading = "Archive", hide_env_values = true)]
    cache_max_age: u64,
    /// Maximum simultaneous downloads (1 to 16).
    #[arg(long, env = "KRONIKA_WEB_ARCHIVE_MAX_DOWNLOADS", default_value_t = 4, value_parser = download_concurrency, help_heading = "Archive", hide_env_values = true)]
    archive_max_downloads: usize,
}

#[derive(Clone, Copy, ValueEnum)]
enum Demo {
    Synthetic,
}

/// Parse and validate without starting runtime threads or touching storage/network.
pub(crate) fn parse_from(
    args: impl IntoIterator<Item = impl Into<OsString> + Clone>,
) -> Result<Config, clap::Error> {
    let mut command = Args::command();
    let matches = command.try_get_matches_from_mut(args)?;
    let args = Args::from_arg_matches(&matches)?;
    let account = account(args.user, args.password).map_err(|error| {
        command.error(clap::error::ErrorKind::ValueValidation, error.to_string())
    })?;
    let destination = UploadDestination::from_options(
        args.archive_provider.as_deref(),
        args.archive_bucket.as_deref(),
        args.archive_prefix.as_deref(),
        args.archive_region.as_deref(),
        args.archive_endpoint.as_deref(),
    )
    .map_err(|error| {
        command.error(
            clap::error::ErrorKind::ValueValidation,
            error
                .to_string()
                .replace("KRONIKA_ARCHIVE_", "KRONIKA_WEB_ARCHIVE_"),
        )
    })?;
    if destination.is_none() && args.cache_dir.is_some() {
        return Err(command.error(
            clap::error::ErrorKind::ValueValidation,
            "--cache-dir / KRONIKA_WEB_CACHE_DIR requires --archive-provider",
        ));
    }
    let archive_only = args.storage_dir.is_none();
    let archive = destination
        .map(|destination| -> Result<ArchiveConfig, clap::Error> {
            let cache_dir = args.cache_dir.clone().ok_or_else(|| {
                command.error(
                    clap::error::ErrorKind::ValueValidation,
                    "--cache-dir / KRONIKA_WEB_CACHE_DIR is required with --archive-provider",
                )
            })?;
            Ok(ArchiveConfig {
                destination,
                cache_dir,
                limits: kronika_archive::ArchiveDiskCacheLimits {
                    max_bytes: args.cache_max_bytes,
                    idle_ttl: Duration::from_secs(args.cache_max_age),
                    max_concurrent_downloads: args.archive_max_downloads,
                },
                archive_only,
                runtime: None,
            })
        })
        .transpose()?;
    Ok(Config {
        data_root: args.storage_dir.unwrap_or_default(),
        listen: args.listen,
        account,
        sources: args.sources,
        synthetic_demo: args.demo.is_some(),
        export_gate: Arc::new(Semaphore::new(1)),
        archive,
    })
}

fn account(user: Option<String>, password: Option<String>) -> Result<Option<Account>> {
    if user.is_none() && password.is_none() {
        return Ok(None);
    }
    let user = user.context(
        "--user / KRONIKA_WEB_USER is not set; set both credentials or leave both unset",
    )?;
    let password = password.context(
        "--password / KRONIKA_WEB_PASSWORD is not set; set both credentials or leave both unset",
    )?;
    if user.is_empty() {
        anyhow::bail!("--user / KRONIKA_WEB_USER is empty");
    }
    if password.is_empty() {
        anyhow::bail!("--password / KRONIKA_WEB_PASSWORD is empty");
    }
    Ok(Some(Account { user, password }))
}

fn download_concurrency(raw: &str) -> Result<usize, String> {
    let value = raw
        .parse::<usize>()
        .map_err(|_error| "expected an integer in 1..=16".to_owned())?;
    if (1..=16).contains(&value) {
        Ok(value)
    } else {
        Err("archive download concurrency must be in 1..=16".to_owned())
    }
}

fn source_set(raw: &str) -> Result<u32, String> {
    let sources = match raw {
        "none" => 0,
        "os" => SOURCE_OS,
        "postgresql" => SOURCE_POSTGRESQL,
        "all" => SUPPORTED_SOURCES,
        value => value.parse::<u32>().map_err(|_error| {
            "expected none, os, postgresql, all, or a source bitset 0..3".to_owned()
        })?,
    };
    if sources & !SUPPORTED_SOURCES != 0 {
        return Err("source bitset must contain only OS (1) and PostgreSQL (2) bits".to_owned());
    }
    Ok(sources)
}

#[cfg(test)]
#[path = "tests/config.rs"]
mod tests;
