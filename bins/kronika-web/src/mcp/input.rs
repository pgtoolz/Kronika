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
    pub(crate) from: TimeSpecInput,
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

#[derive(Debug, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub(crate) struct SortInput {
    // Semantics are stated once on each tool's `sort` property.
    pub(crate) field: String,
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
            #[schemars(range(min = 1, max = MAX_SNAPSHOT_PAGE_SIZE))]
            pub(crate) limit: u32,
        }
    )*};
}

finder_inputs! {
    /// Input for `kronika_find_postgresql_tables`.
    TablesInput {
        group: GroupInput,
        filters,
        sort,
    }
    /// Input for `kronika_find_postgresql_indexes`.
    IndexesInput {
        group: GroupInput,
        filters,
        sort,
    }
    /// Input for `kronika_find_postgresql_activity`.
    ActivityInput {
        filters,
        sort,
    }
    /// Input for `kronika_find_postgresql_locks`. Every returned row includes
    /// `blocked_by`, a list of direct blocker PIDs; it is not filterable.
    LocksInput {
        filters,
        sort,
    }
    /// Input for `kronika_find_postgresql_vacuum`.
    VacuumInput {
        filters,
        sort,
    }
    /// Input for `kronika_find_postgresql_databases`.
    DatabasesInput {
        filters,
        sort,
    }
    /// Input for `kronika_find_postgresql_statements`.
    StatementsInput {
        filters,
        sort,
    }
    /// Input for `kronika_find_postgresql_plans`.
    PlansInput {
        filters,
        sort,
    }
    /// Input for `kronika_find_processes`.
    ProcessesInput {
        filters,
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
    pub(crate) from: TimeSpecInput,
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
