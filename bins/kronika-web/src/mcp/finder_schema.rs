//! Finder row schemas are envelopes: field names, classes and units live in
//! `kronika_list_recorded_sections`; the common row contract (`ts`, `sample_from`,
//! `detail_ref`, text objects) is stated once in the server instructions.

use std::fmt::Write as _;
use std::sync::Arc;

use rmcp::model::JsonObject;
use serde_json::json;

use super::catalog::{
    FIND_POSTGRESQL_INDEXES_TOOL, FIND_POSTGRESQL_STATEMENTS_TOOL, FIND_POSTGRESQL_TABLES_TOOL,
    PLAN_TEXT_TOOL,
};
use super::schema::output_schema_object;
use super::semantics::FinderOutput;

pub(super) fn finder_output_schema(name: &str) -> Arc<JsonObject> {
    let mut schema = output_schema_object::<FinderOutput>();
    let section = match name {
        FIND_POSTGRESQL_TABLES_TOOL => Some("pg_stat_user_tables"),
        FIND_POSTGRESQL_INDEXES_TOOL => Some("pg_stat_user_indexes"),
        _ => None,
    };
    let mut description = String::from(
        "Row fields, classes and units: the section entry in kronika_list_recorded_sections",
    );
    if let Some(section) = section {
        let _ = write!(
            description,
            " ({section}: `derived_metrics` by group; `filter_aliases` for predicates)"
        );
    }
    if matches!(name, FIND_POSTGRESQL_STATEMENTS_TOOL | PLAN_TEXT_TOOL) {
        description
            .push_str("; derived_* fields are per-call or share metrics computed by this tool");
    }
    description.push_str(
        ". Rows also carry ts, sample_from and detail_ref as described in the instructions.",
    );
    let schema_mut = Arc::make_mut(&mut schema);
    schema_mut["properties"]["truncated"] = json!({"type":"boolean"});
    schema_mut["properties"]["rows"] = json!({
        "type":"array",
        "items":{"type":"object","additionalProperties":true,"description":description}
    });
    schema
}
