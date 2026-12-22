//! Linux snapshots use the same bounded selector as the process finder.

use std::collections::BTreeMap;

use kronika_query::snapshot::{FinderOrder, FinderQuery, FinderSurface, execute_os};
use kronika_query::{Filter, is_detail_text};
use kronika_registry::{logical_section_name, registry};
use rmcp::model::CallToolResult;
use schemars::JsonSchema;
use serde::Deserialize;
use serde_json::{Map, Value};

use super::catalog::OS_TOOL;
use super::input::SortInput;
use super::semantics::{
    bounded_limit, finder_output, invalid_arguments, mcp_error, mcp_structured,
};
use super::time::{TimeSpecInput, resolve_point};
use crate::config::Config;
use crate::route::MAX_SNAPSHOT_PAGE_SIZE;

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub(super) struct OsInput {
    /// One recorded `os_*` section, e.g. `os_diskstats`, `os_cpu`, `os_psi`, `os_cgroup_v2_memory` or `os_topology`.
    section: String,
    /// Latest recorded sample at or before this time, at most one hour old. Omit for the archive end.
    at: Option<TimeSpecInput>,
    /// Up to eight exact label matches (AND), e.g. `{"device":"nvme0n1"}`. Numeric labels use decimal strings.
    #[serde(default)]
    labels: BTreeMap<String, String>,
    /// Recorded field and direction, e.g. `io_time_ms` desc. Sort before limit; nulls last.
    sort: Option<SortInput>,
    /// Maximum rows returned; truncated indicates more matches.
    #[schemars(range(min = 1, max = MAX_SNAPSHOT_PAGE_SIZE))]
    limit: u32,
}

pub(super) fn label_filters(
    section: &str,
    labels: BTreeMap<String, String>,
) -> Result<Vec<Filter>, CallToolResult> {
    if labels.len() > 8 {
        return Err(mcp_error("at most eight exact labels are accepted"));
    }
    labels
        .into_iter()
        .map(|(column, value)| {
            if value.chars().count() > 256 || is_detail_text(section, &column) {
                return Err(mcp_error(
                    "labels must be public compact fields with values up to 256 characters",
                ));
            }
            Ok(Filter { column, value })
        })
        .collect()
}

pub(super) fn call(
    config: &Config,
    arguments: Map<String, Value>,
    cancelled: &dyn Fn() -> bool,
) -> CallToolResult {
    let input: OsInput = match serde_json::from_value(Value::Object(arguments)) {
        Ok(input) => input,
        Err(error) => return invalid_arguments(OS_TOOL, "section and limit are required", error),
    };
    let section = registry()
        .iter()
        .filter_map(|layout| logical_section_name(layout.type_id.get()))
        .find(|name| name.starts_with("os_") && *name == input.section);
    let Some(section) = section else {
        return mcp_error("expected a registered os_* section");
    };
    let labels = match label_filters(section, input.labels) {
        Ok(filters) => filters,
        Err(error) => return error,
    };
    let point = match resolve_point(input.at.as_ref()) {
        Ok(point) => point,
        Err(error) => return invalid_arguments(OS_TOOL, "invalid at", error),
    };
    let limit = match bounded_limit("limit", input.limit, MAX_SNAPSHOT_PAGE_SIZE) {
        Ok(limit) => limit,
        Err(error) => return error,
    };
    let query = FinderQuery {
        surface: FinderSurface::Linux(section),
        point,
        limit,
        group: None,
        search: None,
        order: input.sort.map(|s| FinderOrder {
            field: s.field,
            direction: s.direction.into(),
        }),
    };
    super::run_finder_query(
        config,
        section,
        |context| execute_os(context, &query, labels.clone(), cancelled),
        |result| {
            let mut rows = Vec::with_capacity(result.rows.len());
            for mut row in result.rows {
                row.fields
                    .retain(|field, _| !is_detail_text(section, field));
                let Ok(value) = super::postgresql::plain_row_to_json(section, row) else {
                    return mcp_error("could not encode OS observation");
                };
                rows.push(value);
            }
            mcp_structured(finder_output(rows, result.truncated))
        },
    )
}
