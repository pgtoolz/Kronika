//! `kronika_list_recorded_sections`: logical sections in recorded data.

use std::collections::BTreeSet;
use std::sync::Arc;

use kronika_query::snapshot::{SearchFieldKind, search_fields};
use kronika_query::{
    CatalogField, CatalogRequest, CatalogSection, RelationGroup, RelationKind, Window,
    catalog_facts,
};
use rmcp::model::CallToolResult;
use serde_json::{Map, Value, json};

use crate::config::Config;

use super::semantics::{mcp_error, mcp_structured, storage_error};

pub(crate) fn call(
    config: &Config,
    arguments: Map<String, Value>,
    _cancelled: &dyn Fn() -> bool,
) -> CallToolResult {
    let input: super::input::GetContextInput =
        match serde_json::from_value(Value::Object(arguments)) {
            Ok(input) => input,
            Err(error) => {
                return super::semantics::invalid_arguments(
                    super::catalog::GET_CONTEXT_TOOL,
                    "an optional section name narrows the answer to one section",
                    error,
                );
            }
        };
    let dataset = match crate::query_adapter::NativeDataset::from_root(&config.data_root) {
        Ok(dataset) => Arc::new(dataset),
        Err(error) => return storage_error(&crate::api::ApiError::from(error)),
    };
    let context = crate::api::query_context(dataset, config.sources, config.synthetic_demo);
    let facts = match catalog_facts(
        &context,
        CatalogRequest {
            window: Window::default(),
        },
    ) {
        Ok(facts) => facts,
        Err(error) => return storage_error(&error),
    };
    let range = match exclusive_recorded_range(facts.recorded_range) {
        Ok(range) => range,
        Err(error) => return mcp_error(error),
    };
    if let Some(wanted) = &input.section
        && !facts
            .sections
            .iter()
            .any(|section| section.logical_name == wanted.as_str())
    {
        let recorded = facts
            .sections
            .iter()
            .map(|section| section.logical_name.to_owned())
            .collect::<Vec<_>>();
        return super::semantics::mcp_error_with(
            format!(
                "no recorded section named {wanted:?}; recorded: {}",
                recorded.join(", ")
            ),
            recorded,
        );
    }
    let sections = facts
        .sections
        .iter()
        .filter(|section| {
            input
                .section
                .as_deref()
                .is_none_or(|wanted| section.logical_name == wanted)
        })
        .map(section_value)
        .collect::<Vec<_>>();
    mcp_structured(json!({
        "recorded_from": range.map(|(from, _to)| from.to_string()),
        "recorded_to": range.map(|(_from, to)| to.to_string()),
        "sections": sections,
    }))
}

/// Finder output metrics that are not stored columns: rates, shares and means per grouping.
fn derived_metrics(logical_name: &str) -> Value {
    const GROUPS: [RelationGroup; 4] = [
        RelationGroup::Object,
        RelationGroup::Database,
        RelationGroup::Schema,
        RelationGroup::Tablespace,
    ];
    let kind = match logical_name {
        "pg_stat_user_tables" => RelationKind::Tables,
        "pg_stat_user_indexes" => RelationKind::Indexes,
        _ => return json!([]),
    };
    let mut seen = BTreeSet::new();
    json!(
        GROUPS
            .iter()
            .flat_map(|group| kind.fields(*group))
            .filter(|field| seen.insert(field.name()))
            .map(|field| {
                json!({
                    "name": field.name(),
                    "kind": field.kind_name(),
                    "unit": field.unit(),
                })
            })
            .collect::<Vec<_>>()
    )
}

/// Filter names accepted by the finders for this section, from the shared search catalog.
/// `metric` is the output field a quantity alias evaluates to; it can differ from the alias.
fn filter_aliases(logical_name: &str) -> Value {
    json!(
        search_fields(logical_name)
            .iter()
            .map(|field| {
                let (key, aliases) = field.names();
                let (kind, metric, unit) = match &field.kind {
                    SearchFieldKind::Identifier { .. } => ("id", None, None),
                    SearchFieldKind::String => ("text", None, None),
                    SearchFieldKind::Quantity(result) => {
                        ("quantity", Some(result.metric), field.unit())
                    }
                };
                json!({
                    "name": key,
                    "aliases": aliases,
                    "kind": kind,
                    "metric": metric,
                    "unit": unit,
                })
            })
            .collect::<Vec<_>>()
    )
}

fn section_value(section: &CatalogSection) -> Value {
    json!({
        "logical_name": section.logical_name,
        "source_family": section.source_family,
        "source": source(section.logical_name),
        "rows": section.rows.to_string(),
        "bytes": section.bytes.to_string(),
        "fields": section.fields.iter().map(field_value).collect::<Vec<_>>(),
        "filter_aliases": filter_aliases(section.logical_name),
        "derived_metrics": derived_metrics(section.logical_name),
    })
}

fn source(section: &str) -> &str {
    match section {
        "instance_metadata" => {
            "Recorded environment, host clock and collection settings; fields vary by version."
        }
        "pg_stat_user_tables" => {
            "pg_stat_user_tables + pg_statio_user_tables, pg_class, tablespaces, size functions and TOAST statistics. Tuple counts are estimates; last_* are timestamps, not an event log."
        }
        "pg_stat_user_indexes" => {
            "pg_stat_user_indexes + pg_statio_user_indexes, pg_index flags, pg_am and pg_get_indexdef()."
        }
        "pg_locks" => {
            "pg_locks + pg_blocking_pids() + pg_stat_activity; sampled direct blocking edges."
        }
        "pg_stat_activity" => {
            "pg_stat_activity; current or last backend SQL, possibly literal or already shortened."
        }
        "pg_stat_progress_vacuum" => {
            "pg_stat_progress_vacuum; sampled work in progress, not completed runs."
        }
        "pg_stat_statements" | "pg_stat_statements_info" => {
            "pg_stat_statements extension; representative SQL and statistics since entry creation/reset."
        }
        "pg_store_plans" | "pg_store_plans_info" => {
            "pg_store_plans extension; recorded plans, not newly executed EXPLAIN. Layout varies by extension."
        }
        "pg_settings" => "pg_settings snapshot; defaults and values depend on server version.",
        "pg_wal_storage" => "PostgreSQL WAL storage observations.",
        "pgbouncer_events" => "Parsed PgBouncer log entries.",
        "os_cpu" => {
            "/proc/stat; cpu_id=-1 is the aggregate, not another core. Counters in jiffies."
        }
        "os_process" => {
            "Linux /proc per process; pid + starttime distinguish lifetimes. CPU in jiffies, resident memory in KiB."
        }
        "os_process_status" => "/proc/PID/status; process memory and context switches.",
        "os_diskstats" => {
            "/proc/diskstats; device major:minor. io_time_ms is cumulative busy time, not a percentage."
        }
        "os_block_topology" => {
            "Linux sysfs block device relationships; stacked devices may see the same I/O."
        }
        "os_mountinfo" => "Linux mount information and filesystem capacity, space and inodes.",
        "os_psi" => {
            "Linux PSI; resource 0 CPU, 1 memory, 2 I/O. some/full totals in microseconds; scope distinguishes host and cgroup."
        }
        "os_user" => "Recorded UID to username mapping.",
        "os_cpufreq" | "os_cpufreq_policy" | "os_topology" => {
            "Linux CPU topology or frequency policy from sysfs and CPU metadata."
        }
        "os_numa" => "Per-node Linux NUMA observations.",
        "os_kernel_limits" => "Linux kernel limits from procfs.",
        "os_netdev" => "/proc/net/dev and interface metadata; per-interface traffic.",
        "os_softirq" => "/proc/softirqs; counts by vector.",
        name if name.starts_with("os_cgroup") => {
            "Linux cgroup controller data and membership; v1/v2, scope, quotas and availability depend on the recorded environment."
        }
        name if name.starts_with("pg_log_") => {
            "Parsed PostgreSQL server logs; coverage depends on logging settings and capture."
        }
        name if name.starts_with("pg_") => {
            "Recorded PostgreSQL system view; available columns depend on version."
        }
        "os_snmp" | "os_snmp6" | "os_netstat" => "Linux /proc/net protocol statistics.",
        name if name.starts_with("os_") => "Linux procfs system observations.",
        _ => section,
    }
}

fn field_value(field: &CatalogField) -> Value {
    json!({
        "name": field.name,
        "class": field.class,
        "unit": field.unit,
    })
}

fn exclusive_recorded_range(range: Option<(i64, i64)>) -> Result<Option<(i64, i64)>, &'static str> {
    range
        .map(|(from, to)| {
            to.checked_add(1)
                .map(|to_exclusive| (from, to_exclusive))
                .ok_or("last recorded timestamp cannot form an exclusive upper bound")
        })
        .transpose()
}

#[cfg(test)]
#[path = "../tests/mcp/context.rs"]
mod tests;
