//! Finder row properties are a union across supported layouts and grouping levels.
//! Only the common envelope and coordinates are universal.

use std::sync::Arc;

use kronika_query::{RelationGroup, RelationKind, key_fields};
use kronika_registry::{ColumnClass, ColumnType, logical_section_name, registry};
use rmcp::model::JsonObject;
use serde_json::{Value, json};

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
    match name {
        FIND_POSTGRESQL_TABLES_TOOL => relation(&mut properties, RelationKind::Tables),
        FIND_POSTGRESQL_INDEXES_TOOL => relation(&mut properties, RelationKind::Indexes),
        _ => {
            required.push("detail_ref");
            properties.insert(
                "detail_ref".into(),
                json!({"type":"string","description":"Exact stored row; opaque."}),
            );
            plain(&mut properties, name);
        }
    }
    properties.insert("ts".into(),json!({"type":["string","null"],"description":"Actual observation time in Unix microseconds; not the requested at."}));
    if matches!(name, QUERY_TEXT_TOOL | PLAN_TEXT_TOOL) {
        required.push("source");
        properties.insert(
            "source".into(),
            json!({"type":"string","description":"Recorded PostgreSQL view or extension."}),
        );
    } else {
        required.push("sample_from");
        properties.entry("sample_from").or_insert_with(|| json!({"type":["string","null"],"description":"Earlier boundary for counter rates, Unix microseconds; null when unavailable. Gauges refer to ts."}));
    }
    let schema_mut = Arc::make_mut(&mut schema);
    schema_mut["properties"]["truncated"]["description"] =
        json!("More matching rows exist; independent of stored text truncation.");
    schema_mut["properties"]["rows"]["items"] = json!({
        "type":"object", "required":required, "properties":properties,
        "description":"Fields depend on the recorded layout and grouping. Exact 64-bit integers are decimal strings. Null means unavailable.",
        "additionalProperties":true
    });
    schema
}

fn relation(properties: &mut JsonObject, kind: RelationKind) {
    properties.insert("sample_from".into(), json!({"type":["string","null"],"description":"Earliest contributing boundary in Unix microseconds. Grouped rates may span different sample pairs."}));
    for group in [
        RelationGroup::Object,
        RelationGroup::Database,
        RelationGroup::Schema,
        RelationGroup::Tablespace,
    ] {
        for key in key_fields(kind, group) {
            properties.insert((*key).into(), json!({"type":["string","null"]}));
        }
        for field in kind.fields(group) {
            let mut spec = match field.kind_name() {
                "bool" => json!({"type":["boolean","null"]}),
                "timestamp" => {
                    json!({"type":["string","null"],"description":"Last known time, Unix microseconds; null is not proof of absence."})
                }
                "number" => json!({"type":["number","string","null"]}),
                _ => json!({"type":["string","null"]}),
            };
            if let Some(unit) = field.unit() {
                spec["description"] = json!(unit);
            }
            properties.insert(field.name().into(), spec);
        }
    }
    if kind == RelationKind::Indexes {
        properties.insert("indexdef".into(),json!({"type":["string","null"],"description":"Recorded pg_get_indexdef() for group=object."}));
    }
}

fn plain(properties: &mut JsonObject, name: &str) {
    let sections: &[&str] = match name {
        FIND_PROCESSES_TOOL => &["os_process"],
        FIND_POSTGRESQL_ACTIVITY_TOOL => &["pg_stat_activity"],
        FIND_POSTGRESQL_LOCKS_TOOL => &["pg_locks"],
        FIND_POSTGRESQL_DATABASES_TOOL => &["pg_stat_database"],
        FIND_POSTGRESQL_VACUUM_TOOL => &["pg_stat_progress_vacuum"],
        FIND_POSTGRESQL_STATEMENTS_TOOL => &["pg_stat_statements"],
        FIND_POSTGRESQL_PLANS_TOOL | PLAN_TEXT_TOOL => &["pg_store_plans"],
        QUERY_TEXT_TOOL => &["pg_stat_activity", "pg_stat_statements"],
        OS_TOOL => {
            properties.insert("scope".into(),json!({"type":["integer","null"],"description":"Recorded collection scope. Other properties follow the requested section in kronika_list_recorded_sections; cumulative fields use registry units/s."}));
            return;
        }
        _ => return,
    };
    for layout in registry() {
        if !logical_section_name(layout.type_id.get()).is_some_and(|s| sections.contains(&s)) {
            continue;
        }
        for col in layout.columns {
            if col.name == "cmdline"
                || (matches!(name, PLAN_TEXT_TOOL | QUERY_TEXT_TOOL)
                    && !super::text::includes(col.name))
            {
                continue;
            }
            let spec = if matches!(col.name, "query" | "plan") {
                stored_text()
            } else if col.class == ColumnClass::Cumulative
                && !(col.name == "calls" && name == FIND_POSTGRESQL_PLANS_TOOL)
            {
                let unit = col.unit.map_or("units", kronika_registry::Unit::code);
                json!({"type":["number","null"],"description":format!("{unit}/s")})
            } else {
                match col.ty {
                    ColumnType::Ts => {
                        json!({"type":["string","null"],"description":"Unix microseconds"})
                    }
                    ColumnType::I64 | ColumnType::U64 => json!({"type":["string","null"]}),
                    ColumnType::StrId => json!({"type":["string","object","null"]}),
                    ColumnType::Bool => json!({"type":["boolean","null"]}),
                    ColumnType::ListI32 => {
                        json!({"type":["array","null"],"items":{"type":"integer"}})
                    }
                    ColumnType::F32 | ColumnType::F64 => json!({"type":["number","null"]}),
                    _ => json!({"type":["integer","null"]}),
                }
            };
            properties.insert(col.name.into(), spec);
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
        "description":"Captured text. In finder lists only when the ID is unavailable or zero. The source may already have shortened it.",
        "properties":{
            "stored_text":{"type":"string"},
            "full_len":{"type":"string","description":"Byte length before storage truncation."},
            "truncated":{"type":"boolean"},
            "sha256":{"type":["string","null"]}
        },
        "required":["stored_text","full_len","truncated","sha256"]
    })
}
