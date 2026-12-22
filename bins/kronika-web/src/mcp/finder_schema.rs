//! Finder row properties are a union across supported layouts and grouping levels.
//! Only the common envelope and coordinates are universal.

use std::sync::Arc;

use kronika_query::{RelationGroup, RelationKind, key_fields};
use rmcp::model::JsonObject;
use serde_json::{Value, json};
use std::collections::BTreeMap;

use super::catalog::{
    FIND_POSTGRESQL_ACTIVITY_TOOL, FIND_POSTGRESQL_DATABASES_TOOL, FIND_POSTGRESQL_INDEXES_TOOL,
    FIND_POSTGRESQL_LOCKS_TOOL, FIND_POSTGRESQL_PLANS_TOOL, FIND_POSTGRESQL_STATEMENTS_TOOL,
    FIND_POSTGRESQL_TABLES_TOOL, FIND_POSTGRESQL_VACUUM_TOOL, FIND_PROCESSES_TOOL, OS_TOOL,
    PLAN_TEXT_TOOL, QUERY_TEXT_TOOL,
};
use super::schema::output_schema_object;
use super::semantics::FinderOutput;

pub(super) fn finder_output_schema(name: &str) -> Arc<JsonObject> {
    let mut schema = output_schema_object::<FinderOutput>();
    let mut properties = JsonObject::new();
    let mut required = vec!["ts"];
    let mut items_description = String::from(
        "Fields not listed here follow the section entry in kronika_list_recorded_sections: class cumulative → number in unit/s (plan calls stay a count); gauge → number in unit; timestamp → decimal-string Unix microseconds; label → string, decimal string or null.",
    );
    match name {
        FIND_POSTGRESQL_TABLES_TOOL => {
            items_description = relation(&mut properties, RelationKind::Tables);
        }
        FIND_POSTGRESQL_INDEXES_TOOL => {
            items_description = relation(&mut properties, RelationKind::Indexes);
        }
        _ => {
            required.push("detail_ref");
            properties.insert(
                "detail_ref".into(),
                json!({"type":"string","description":"One stored row; pass unchanged to kronika_get_row_detail."}),
            );
            plain(&mut properties, name);
        }
    }
    properties.insert("ts".into(),json!({"type":["string","null"],"description":"Sample time, Unix microseconds; may differ from at and between sections."}));
    if matches!(name, QUERY_TEXT_TOOL | PLAN_TEXT_TOOL) {
        required.push("source");
        properties.insert(
            "source".into(),
            json!({"type":"string","description":"Recorded PostgreSQL view or extension."}),
        );
    } else {
        required.push("sample_from");
        properties.entry("sample_from").or_insert_with(|| json!({"type":["string","null"],"description":"Start of the rate interval, Unix microseconds; null for gauges, labels and missing baselines."}));
    }
    let schema_mut = Arc::make_mut(&mut schema);
    schema_mut["properties"]["truncated"]["description"] =
        json!("More rows matched than returned.");
    schema_mut["properties"]["rows"]["items"] = json!({
        "type":"object", "required":required, "properties":properties,
        "description":format!("{items_description} 64-bit integers are decimal strings; null is unavailable."),
        "additionalProperties":true
    });
    schema
}

fn relation(properties: &mut JsonObject, kind: RelationKind) -> String {
    let mut keys = Vec::new();
    let mut numbers: Vec<(&str, &str)> = Vec::new();
    let mut flags = Vec::new();
    let mut times = Vec::new();
    for group in [
        RelationGroup::Object,
        RelationGroup::Database,
        RelationGroup::Schema,
        RelationGroup::Tablespace,
    ] {
        for key in key_fields(kind, group) {
            keys.push(*key);
        }
        for field in kind.fields(group) {
            match field.kind_name() {
                "bool" => flags.push(field.name()),
                "timestamp" => times.push(field.name()),
                _ => numbers.push((field.name(), field.unit().unwrap_or("count"))),
            }
        }
    }
    for list in [&mut keys, &mut flags, &mut times] {
        list.sort_unstable();
        list.dedup();
    }
    numbers.sort_unstable();
    numbers.dedup();
    let mut by_unit: BTreeMap<&str, Vec<&str>> = BTreeMap::new();
    for (name, unit) in &numbers {
        by_unit.entry(unit).or_default().push(name);
    }
    let mut parts = vec![format!(
        "Identity fields, present by group: {}.",
        keys.join(", ")
    )];
    if !flags.is_empty() {
        parts.push(format!("Boolean fields: {}.", flags.join(", ")));
    }
    if !times.is_empty() {
        parts.push(format!(
            "Timestamp fields (decimal-string Unix microseconds; null is not proof of absence): {}.",
            times.join(", ")
        ));
    }
    parts.push(format!(
        "Numeric fields by unit (number or decimal string): {}.",
        by_unit
            .iter()
            .map(|(unit, names)| format!("{unit}: {}", names.join(", ")))
            .collect::<Vec<_>>()
            .join("; ")
    ));
    properties.insert("ts".into(), json!({"type":["string","null"]}));
    properties.insert("sample_from".into(), json!({"type":["string","null"]}));
    if kind == RelationKind::Indexes {
        properties.insert(
            "indexdef".into(),
            json!({"type":["string","null"],"description":"Recorded pg_get_indexdef() text; group=object only."}),
        );
    }
    parts.join(" ")
}

fn plain(properties: &mut JsonObject, name: &str) {
    match name {
        FIND_PROCESSES_TOOL
        | FIND_POSTGRESQL_ACTIVITY_TOOL
        | FIND_POSTGRESQL_LOCKS_TOOL
        | FIND_POSTGRESQL_DATABASES_TOOL
        | FIND_POSTGRESQL_VACUUM_TOOL
        | FIND_POSTGRESQL_STATEMENTS_TOOL
        | FIND_POSTGRESQL_PLANS_TOOL
        | PLAN_TEXT_TOOL
        | QUERY_TEXT_TOOL => {}
        OS_TOOL => {
            properties.insert("scope".into(),json!({"type":["integer","null"],"description":"Recorded collection scope; other fields follow the requested section in kronika_list_recorded_sections."}));
            return;
        }
        _ => return,
    }
    // Field names, classes and units are in kronika_list_recorded_sections for this section.
    // Only the non-catalog shapes are listed here; listing every column costs ~5 KB per tool.
    for (key, owners) in [
        (
            "query",
            [
                FIND_POSTGRESQL_ACTIVITY_TOOL,
                FIND_POSTGRESQL_LOCKS_TOOL,
                FIND_POSTGRESQL_STATEMENTS_TOOL,
                QUERY_TEXT_TOOL,
            ]
            .as_slice(),
        ),
        (
            "plan",
            [FIND_POSTGRESQL_PLANS_TOOL, PLAN_TEXT_TOOL].as_slice(),
        ),
    ] {
        if owners.contains(&name) {
            properties.insert(key.into(), stored_text());
        }
    }
    if matches!(name, PLAN_TEXT_TOOL | FIND_POSTGRESQL_PLANS_TOOL) {
        properties.insert("statement_query_id".into(),json!({"type":["string","null"],"description":"Statement key: queryid_stat_statements on VADV, queryid otherwise."}));
    }
    if name == FIND_POSTGRESQL_PLANS_TOOL {
        properties.insert(
            "calls_per_second".into(),
            json!({"type":["number","null"],"description":"Rate, unlike cumulative calls."}),
        );
    }
    if matches!(
        name,
        FIND_POSTGRESQL_PLANS_TOOL | FIND_POSTGRESQL_STATEMENTS_TOOL
    ) {
        for (field, description) in [
            (
                "derived_mean_exec_ms_per_call",
                "Interval execution ms/call",
            ),
            ("derived_rows_per_call", "Rows/call"),
            ("derived_blocks_per_call", "Blocks/call"),
            ("derived_hit_fraction", "Hit fraction, not percent"),
            ("derived_plan_time_fraction", "Planning time fraction"),
            ("derived_wal_per_call", "WAL bytes/call"),
            ("derived_cv", "Coefficient of variation"),
        ] {
            properties.insert(
                field.into(),
                json!({"type":["number","null"],"description":description}),
            );
        }
    }
}

fn stored_text() -> Value {
    json!({
        "type":["object","null"],
        "description":"Present only when the row has no usable ID. Empty stored_text with a null ID is a background backend, not an empty statement.",
        "properties":{
            "stored_text":{"type":"string"},
            "full_len":{"type":"string","description":"Byte length before storage truncation."},
            "truncated":{"type":"boolean"},
            "sha256":{"type":["string","null"]}
        },
        "required":["stored_text","full_len","truncated","sha256"]
    })
}
