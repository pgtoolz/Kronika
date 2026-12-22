//! Direct text retrieval uses the same point selection and predicates as the finders.

use kronika_query::snapshot::{FinderQuery, FinderSurface, execute_plain};
use rmcp::model::CallToolResult;
use schemars::JsonSchema;
use serde::Deserialize;
use serde_json::{Map, Value};

use super::catalog::QUERY_TEXT_TOOL;
use super::filter::{FilterAtom, FilterInput};
use super::postgresql::{finder_query, plain_row_to_json};
use super::semantics::{
    bounded_limit, finder_output, invalid_arguments, mcp_error, mcp_structured,
};
use super::time::TimeSpecInput;
use crate::config::Config;

#[derive(Clone, Copy, Default, Deserialize, serde::Serialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
enum Source {
    #[default]
    PgStatStatements,
    PgStatActivity,
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub(super) struct QueryInput {
    /// Exact signed `PostgreSQL` query ID; decimal strings preserve all 64 bits.
    query_id: FilterAtom,
    /// Representative statement or the individual backend texts at this snapshot.
    #[serde(default)]
    source: Source,
    /// Unix microseconds or RFC 3339; omitted selects the latest recorded point.
    at: Option<TimeSpecInput>,
    /// Database name, case-insensitive equality.
    database: Option<String>,
    /// Role name, case-insensitive equality.
    role: Option<String>,
    /// Maximum matching texts, including distinct PIDs or toplevel values.
    #[serde(default = "default_limit")]
    #[schemars(range(min = 1, max = 100))]
    limit: u32,
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub(super) struct PlanInput {
    /// Exact plan ID as an integer or decimal string.
    plan_id: FilterAtom,
    /// Optional statement ID (`queryid_stat_statements` for VADV, otherwise queryid).
    query_id: Option<FilterAtom>,
    /// Unix microseconds or RFC 3339; omitted selects the latest recorded point.
    at: Option<TimeSpecInput>,
    /// Database name, case-insensitive equality.
    database: Option<String>,
    /// Role name, case-insensitive equality.
    role: Option<String>,
    /// Maximum matching plans; plan IDs are not globally unique.
    #[serde(default = "default_limit")]
    #[schemars(range(min = 1, max = 100))]
    limit: u32,
}

const fn default_limit() -> u32 {
    25
}

fn request(name: &str, arguments: Value) -> Result<FinderQuery, CallToolResult> {
    let mut filters = Vec::new();
    let (surface, at, database, role, limit, query_id) = if name == QUERY_TEXT_TOOL {
        let input: QueryInput = serde_json::from_value(arguments)
            .map_err(|e| invalid_arguments(name, "query_id is required", e))?;
        let surface = match input.source {
            Source::PgStatStatements => FinderSurface::Statements,
            Source::PgStatActivity => FinderSurface::Activity,
        };
        (
            surface,
            input.at,
            input.database,
            input.role,
            input.limit,
            Some(input.query_id),
        )
    } else {
        let input: PlanInput = serde_json::from_value(arguments)
            .map_err(|e| invalid_arguments(name, "plan_id is required", e))?;
        filters.push(FilterInput::Eq {
            field: "plan_id".into(),
            value: input.plan_id,
        });
        (
            FinderSurface::Plans,
            input.at,
            input.database,
            input.role,
            input.limit,
            input.query_id,
        )
    };
    bounded_limit("limit", limit, 100)?;
    if let Some(value) = query_id {
        filters.push(FilterInput::Eq {
            field: "query_id".into(),
            value,
        });
    }
    for (field, value) in [("database", database), ("role", role)] {
        if let Some(text) = value {
            filters.push(FilterInput::Eq {
                field: field.into(),
                value: FilterAtom::Text(text),
            });
        }
    }
    finder_query(name, surface, None, at.as_ref(), &filters, None, limit)
}

pub(super) fn includes(key: &str) -> bool {
    matches!(
        key,
        "ts" | "datid"
            | "dbid"
            | "datname"
            | "userid"
            | "usename"
            | "pid"
            | "backend_start"
            | "state"
            | "query_id"
            | "queryid"
            | "queryid_stat_statements"
            | "planid"
            | "toplevel"
            | "query"
            | "plan"
    )
}

pub(super) fn call(
    config: &Config,
    name: &str,
    arguments: Map<String, Value>,
    cancelled: &dyn Fn() -> bool,
) -> CallToolResult {
    let query = match request(name, Value::Object(arguments)) {
        Ok(query) => query,
        Err(error) => return error,
    };
    let section = query.surface.logical_name();
    super::run_finder_query(
        config,
        section,
        |context| execute_plain(context, &query, cancelled),
        |result| {
            let mut rows = Vec::with_capacity(result.rows.len());
            for mut row in result.rows {
                row.fields.retain(|key, _| includes(key));
                row.fields.insert("source".into(), Value::from(section));
                let Ok(value) = plain_row_to_json(section, row) else {
                    return mcp_error("could not encode recorded text");
                };
                rows.push(value);
            }
            mcp_structured(finder_output(rows, result.truncated))
        },
    )
}
