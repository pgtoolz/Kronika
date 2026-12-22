//! Typed MCP arguments. Shared finder fields retain one wire contract.

use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

use crate::route::{MAX_SNAPSHOT_PAGE_SIZE, Order, RelationGroup};
use kronika_query::snapshot::SEARCH_MAX_CLAUSES;
use kronika_query::{DEFAULT_TOP, MAX_TOP};

use super::filter::FilterInput;
use super::time::TimeSpecInput;

/// Executes ordered stored-data rankings over one half-open time window.
#[derive(Debug, Deserialize, Serialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub(crate) struct OverviewInput {
    /// Inclusive start of the recorded interval. Accepts Unix microseconds as
    /// a JSON integer or decimal string, RFC 3339, `now`, or `now-N`.
    pub(crate) from: TimeSpecInput,
    /// Exclusive end of the recorded interval. Accepts the same time forms as
    /// `from`.
    pub(crate) to: TimeSpecInput,
    /// Ordered nonempty ranking groups. Each field expands to an independent
    /// result position; exact duplicates remain in place.
    #[schemars(length(min = 1))]
    pub(crate) rankings: Vec<OverviewRankingInput>,
}

#[derive(Debug, Deserialize, Serialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub(crate) struct OverviewRankingInput {
    /// Recorded logical section. `kronika_list_recorded_sections` lists valid
    /// names.
    #[schemars(length(min = 1, max = 128))]
    pub(crate) section: String,
    /// One to four numeric fields. Each field is ranked independently in the
    /// listed order, repeated names remain in place, and every emitted result
    /// identifies the section, one field, and its exact unit.
    #[schemars(length(min = 1, max = 4))]
    pub(crate) fields: Vec<String>,
    /// Maximum entities returned for this field result. It does not combine
    /// fields. Defaults to 25 when omitted.
    #[serde(default = "default_overview_top")]
    #[schemars(range(min = 1, max = MAX_TOP))]
    pub(crate) top: u64,
}

const fn default_overview_top() -> u64 {
    DEFAULT_TOP as u64
}

/// Narrows the answer to one recorded section; omit it for all of them.
#[derive(Debug, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub(crate) struct GetContextInput {
    /// One recorded logical section name; omit for every recorded section.
    #[serde(default)]
    pub(crate) section: Option<String>,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Deserialize, Serialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub(crate) enum SettingsScopeInput {
    /// Return every row except those whose recorded source is exactly `default`.
    #[default]
    NonDefault,
    /// Return every recorded `PostgreSQL` setting row.
    All,
}

/// Selects the recorded `PostgreSQL` settings included with instance facts.
#[derive(Debug, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub(crate) struct GetInstanceInput {
    /// `non_default` omits only rows whose recorded `source` is exactly
    /// `default`; null, missing, and unknown sources remain. `all` returns
    /// defaults too. Omit for `non_default`.
    #[serde(default)]
    pub(crate) settings: SettingsScopeInput,
}

/// Output identity for table and index tools. `object` keeps one table or
/// index identity. Other values aggregate matching objects; each metric uses
/// its own reducer.
#[derive(Debug, Clone, Copy, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub(crate) enum GroupInput {
    /// One row per recorded table or index.
    Object,
    /// One aggregate row per database.
    Database,
    /// One aggregate row per schema.
    Schema,
    /// One aggregate row per tablespace.
    Tablespace,
}

impl From<GroupInput> for RelationGroup {
    fn from(value: GroupInput) -> Self {
        match value {
            GroupInput::Object => Self::Object,
            GroupInput::Database => Self::Database,
            GroupInput::Schema => Self::Schema,
            GroupInput::Tablespace => Self::Tablespace,
        }
    }
}

#[derive(Debug, Clone, Copy, Deserialize, JsonSchema)]
#[schemars(inline)]
#[serde(rename_all = "snake_case")]
pub(crate) enum DirectionInput {
    Asc,
    Desc,
}

impl From<DirectionInput> for Order {
    fn from(value: DirectionInput) -> Self {
        match value {
            DirectionInput::Asc => Self::Asc,
            DirectionInput::Desc => Self::Desc,
        }
    }
}

/// {field, direction}; omit for identity order.
#[derive(Debug, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub(crate) struct SortInput {
    /// Output field name from the tool description. Unknown names are rejected.
    pub(crate) field: String,
    /// asc: lowest first; desc: highest first. Nulls last.
    pub(crate) direction: DirectionInput,
}

// Keep schema names and field documentation specific to each tool while sharing
// the point, filtering, ordering, and row-limit envelope. Do not flatten a common
// struct here: that would change the advertised schemas and unknown-field rules.
macro_rules! finder_inputs {
    ($(
        $(#[$doc:meta])*
        $name:ident {
            $(group: $group:ty,)?
            $(#[$filter_doc:meta])*
            filters,
            $(#[$sort_doc:meta])*
            sort,
        }
    )*) => {$(
        $(#[$doc])*
        #[derive(Debug, Deserialize, JsonSchema)]
        #[serde(deny_unknown_fields)]
        pub(crate) struct $name {
            /// Recorded point to read; omitted means the latest recorded timestamp.
            #[serde(default)]
            pub(crate) at: Option<TimeSpecInput>,
            $(
                /// Identity level of each returned row: `object`, `database`, `schema`, or
                /// `tablespace`.
                pub(crate) group: $group,
            )?
            $(#[$filter_doc])*
            #[serde(default)]
            #[schemars(length(max = SEARCH_MAX_CLAUSES))]
            pub(crate) filters: Vec<FilterInput>,
            $(#[$sort_doc])*
            #[serde(default)]
            pub(crate) sort: Option<SortInput>,
            /// Maximum rows returned. If additional rows matched, `truncated` is true.
            #[schemars(range(min = 1, max = MAX_SNAPSHOT_PAGE_SIZE))]
            pub(crate) limit: u32,
        }
    )*};
}

finder_inputs! {
    /// Input for `kronika_find_postgresql_tables`.
    TablesInput {
        group: GroupInput,
        /// Aliases differ from output names. text: `text`, `database`, `schema`, `table_name`, `tablespace`; quantity: `size` (bytes), `table_count`, `xid_age` (count), `buffer_hit` (points), `seq_scan_rate`, `change_rate`, `autovacuum_rate` (count/s), `autovacuum_mean` (ms).
        filters,
        /// Output field for the selected `group`, e.g. `seq_scan`, `n_live_tup`, `dead_pct`, `xid_age`.
        sort,
    }
    /// Input for `kronika_find_postgresql_indexes`.
    IndexesInput {
        group: GroupInput,
        /// Aliases differ from output names. text: `text`, `database`, `schema`, `table_name`, `index_name`, `access_method`, `definition`, `tablespace`; quantity: `size` (bytes), `index_count` (count), `buffer_hit` (points), `scan_rate` (count/s).
        filters,
        /// Output field for the selected `group`, e.g. `idx_scan`, `tuples_per_scan`, `main_fork_bytes`, `state_severity`.
        sort,
    }
    /// Input for `kronika_find_postgresql_activity`.
    ActivityInput {
        /// text: `text`, `database`, `role`, `application`, `client_addr`, `backend_type`, `state`, `wait_event_type`, `wait_event`; id: `pid`, `query_id`; quantity: `backend_xid_age`, `backend_xmin_age` (count).
        filters,
        /// Output field name (not a filter alias), e.g. `pid`, `datname`, `state`, `backend_xid_age`, `query_start`.
        sort,
    }
    /// Input for `kronika_find_postgresql_locks`. Every returned row includes
    /// `blocked_by`, a list of direct blocker PIDs; it is not filterable.
    LocksInput {
        /// text: `text`, `database`, `role`, `state`, `lock_type`, `lock_mode`, `table_name`; id: `pid`.
        filters,
        /// Output field name (not a filter alias), e.g. `pid`, `datname`, `state`, `lock_locktype`, `lock_relname`, `waitstart`.
        sort,
    }
    /// Input for `kronika_find_postgresql_vacuum`.
    VacuumInput {
        /// text: `text`, `database`, `schema`, `table_name`, `phase`, `is_autovacuum` (`"true"`/`"false"`); id: `pid`; quantity: `heap_blks_total`, `heap_blks_scanned`, `heap_blks_vacuumed` (count).
        filters,
        /// Output field name, e.g. `pid`, `schemaname`, `relname`, `phase`, `heap_blks_scanned`.
        sort,
    }
    /// Input for `kronika_find_postgresql_databases`.
    DatabasesInput {
        /// text: `text`, `database`; id: `datid`; quantity: `numbackends` (count), `xact_commit`, `xact_rollback`, `deadlocks`, `temp_bytes` (compared as per-microsecond deltas; returned as per-second rates).
        filters,
        /// Output field name; cumulative fields sort by interval rate.
        sort,
    }
    /// Input for `kronika_find_postgresql_statements`.
    StatementsInput {
        /// Aliases differ from output names. text: `text`, `database`, `role`; id: `query_id`; count/s: `call_rate`, `row_rate`, `plan_rate`; ms/s: `exec_time_rate`, `planning_time_rate`, `{shared,local,temp}_{read,write}_time_rate`; ms: `mean_exec`, `min_exec_since_reset`, `max_exec_since_reset`, `mean_exec_since_reset`, `stddev_exec_since_reset`; unitless: `rows_per_call`, `exec_cv`; points: `planning_share`, `buffer_hit`; bytes/s: `{shared,local,temp}_buffer_{hit,read,dirty,write}_rate`, `wal_rate`; bytes: `buffer_per_call`, `wal_per_call`.
        filters,
        /// Output field name or a `derived_*` field, e.g. `calls`, `total_exec_time`, `rows`, `wal_bytes`.
        sort,
    }
    /// Input for `kronika_find_postgresql_plans`.
    PlansInput {
        /// Aliases differ from output names. text: `text`, `database`, `role`; id: `query_id`, `plan_id`; count: `calls`; count/s: `call_rate`, `row_rate`, `slow_call_rate`; ms/s: `exec_time_rate`, `planning_time_rate`, `{shared,local,temp}_{read,write}_time_rate`; ms: `mean_exec`, `min_exec_since_reset`, `max_exec_since_reset`, `mean_exec_since_reset`, `stddev_exec_since_reset`; unitless: `rows_per_call`, `exec_cv`; points: `planning_share`, `buffer_hit`; bytes/s: `{shared,local,temp}_buffer_{hit,read,dirty,write}_rate`; bytes: `buffer_per_call`.
        filters,
        /// Output field name or a `derived_*` field. `calls` sorts by its interval rate.
        sort,
    }
    /// Input for `kronika_find_processes`.
    ProcessesInput {
        /// Aliases differ from output names. text: `text`, `user`, `effective_user`, `command`, `state`; id: `user_id`, `effective_user_id`, `pid`, `parent_pid`; bytes: `rss`, `vsz`, `swap`; count: `threads`; cores: `cpu_cores`, `user_cpu_cores`, `system_cpu_cores`; bytes/s: `disk_read_rate`, `disk_write_rate`, `logical_read_rate`, `logical_write_rate`; count/s: `read_syscall_rate`, `write_syscall_rate`, `major_fault_rate`, `minor_fault_rate`, `context_switch_rate`, `voluntary_context_switch_rate`, `involuntary_context_switch_rate`; ms/s: `run_delay`, `block_io_delay`.
        filters,
        /// Output field name (not a filter alias), e.g. `pid`, `comm`, `rmem_kb`, `vmem_kb`, `num_threads`, `utime`, `read_bytes`, `rundelay_ns`.
        sort,
    }
}

/// Opaque reference emitted by a result that supports full row detail.
#[derive(Debug, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub(crate) struct RowDetailInput {
    /// Opaque reference emitted by Kronika. Copy it unchanged to
    /// `kronika_get_row_detail`.
    #[schemars(length(
        min = 1,
        max = kronika_query::DETAIL_REF_MAX_ENCODED_BYTES
    ))]
    pub(crate) detail_ref: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub(crate) enum EventsRepresentation {
    Groups,
    Occurrences,
}

impl EventsRepresentation {
    pub(crate) const fn into_query(self) -> kronika_query::EventsRepresentation {
        match self {
            Self::Groups => kronika_query::EventsRepresentation::Groups,
            Self::Occurrences => kronika_query::EventsRepresentation::Occurrences,
        }
    }
}

/// Reads selected recorded event sections over a half-open time window.
#[derive(Debug, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub(crate) struct EventsInput {
    /// Recorded sections to read: `pg_log_errors`, `pg_log_checkpoints`,
    /// `pg_log_autovacuum`, `pg_log_slow_queries`, `pg_log_lock_waits`,
    /// `pg_log_temp_files`, `pg_log_lifecycle`, `pgbouncer_events`. Omit or
    /// use null for every source valid for the representation; an empty array
    /// reads none. Repeats are removed after their first occurrence.
    #[serde(default)]
    pub(crate) sources: Option<Vec<String>>,
    /// Inclusive start of the recorded interval. Accepts Unix microseconds as
    /// a JSON integer or decimal string, RFC 3339, `now`, or `now-N`.
    pub(crate) from: TimeSpecInput,
    /// Exclusive end of the recorded interval. Accepts the same time forms as
    /// `from`; the interval may not exceed one hour.
    pub(crate) to: TimeSpecInput,
    /// `groups` returns merged event summaries. `occurrences` returns
    /// individual recorded events.
    #[serde(default = "default_events_representation")]
    pub(crate) representation: EventsRepresentation,
    /// Maximum events or groups returned. If more matched, `truncated` is true.
    #[schemars(range(min = 1, max = MAX_SNAPSHOT_PAGE_SIZE))]
    pub(crate) limit: u32,
}

const fn default_events_representation() -> EventsRepresentation {
    EventsRepresentation::Groups
}
