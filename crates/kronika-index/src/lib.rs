//! A small allowlist of presentation series for immutable and captured Kronika
//! segments. Raw and unlisted metrics stay only in ZMS/WAL.

mod build;
mod cpu_capacity;
mod decode;
mod detect;
mod file;
mod findings;
mod health;
mod selection;
mod series;
#[cfg(feature = "posix")]
mod store;

pub use build::{
    BuildError, CollectionFacts, DERIVED_HEALTH_TYPE_ID, INSTANCE_METADATA_TYPE_ID,
    INSTANCE_METADATA_V1_TYPE_ID, INSTANCE_METADATA_V3_TYPE_ID, INSTANCE_METADATA_V4_TYPE_ID,
    OS_PSI_TYPE_ID, build, build_selected, collection_facts, keys, visit_health_points,
};
#[cfg(feature = "posix")]
pub use build::{build_from_history, build_from_reader, history_window_start};
pub use cpu_capacity::{cgroup_cpu_capacity, observed_cgroup_cpu_capacity};
pub use file::{ENTRY_LEN, HEADER_LEN, Index, IndexError, MAGIC, TargetedIndex};
pub use findings::{Finding, FindingBlock, FindingKind, MAX_FINDINGS_PER_BLOCK};
pub use health::{SourcePenalty, Stall, health, overall_health, postgres_penalty};
pub use selection::{
    finding_keys_for_sections, lock_wait_keys_for_sections, series_keys_for_sections,
};
pub use series::{
    ActiveBackendPoint, HealthPoint, LockWaitPoint, SeriesBlock, SeriesKey, SeriesKind,
    TransactionPoint,
};
#[cfg(feature = "posix")]
pub use store::{
    EXTENSION, LoadError, ResourceIndex, path_of, read, read_selected, resource_selected,
};
