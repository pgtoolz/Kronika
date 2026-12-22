use std::io;

use kronika_query::QueryError;
use kronika_reader::ReaderError;
use serde_json::{Map, Value, json};

use super::test_config;
use crate::api::ApiError;
use crate::config::Config;
use crate::tests::artifacts::{Fixture, NamedIndexSnapshot};

fn arguments(value: &Value) -> Map<String, Value> {
    value.as_object().expect("arguments object").clone()
}

fn structured(result: rmcp::model::CallToolResult) -> Value {
    assert_eq!(result.is_error, Some(false));
    result.structured_content.expect("structured content")
}

fn assert_no_storage_coordinates(value: &Value) {
    match value {
        Value::Object(object) => {
            for field in [
                "detail_locator",
                "type_id",
                "segment_id",
                "row_ordinal",
                "row_key",
            ] {
                assert!(
                    !object.contains_key(field),
                    "public MCP value exposed {field}: {value:#?}",
                );
            }
            for child in object.values() {
                assert_no_storage_coordinates(child);
            }
        }
        Value::Array(values) => {
            for child in values {
                assert_no_storage_coordinates(child);
            }
        }
        _ => {}
    }
}

fn stale(message: &'static str) -> QueryError {
    QueryError::Unreadable(Box::new(ReaderError::Io(io::Error::new(
        io::ErrorKind::Interrupted,
        message,
    ))))
}

#[test]
fn native_snapshot_queries_replay_only_one_source_change() {
    let fixture = Fixture::new();
    let config = test_config(fixture.root().to_path_buf());

    let mut attempts = 0;
    let value = crate::mcp::run_snapshot_query(&config, |_context| {
        attempts += 1;
        if attempts == 1 {
            Err(stale("first active generation"))
        } else {
            Ok(42)
        }
    })
    .expect("second capture succeeds");
    assert_eq!(value, 42);
    assert_eq!(attempts, 2);

    let mut repeated = 0;
    let error = crate::mcp::run_snapshot_query(&config, |_context| {
        repeated += 1;
        Err::<(), _>(stale(if repeated == 1 {
            "first active generation"
        } else {
            "second active generation"
        }))
    })
    .expect_err("the second source change is returned");
    assert_eq!(repeated, 2);
    assert!(error.to_string().contains("second active generation"));

    let mut refused = 0;
    let error = crate::mcp::run_snapshot_query(&config, |_context| {
        refused += 1;
        Err::<(), _>(QueryError::BadFilter("filter".to_owned()))
    })
    .expect_err("semantic refusal is returned");
    assert_eq!(refused, 1);
    assert!(matches!(error, ApiError::BadFilter(_)));
}

fn detail(config: &Config, row: &Value) -> Value {
    assert_no_storage_coordinates(row);
    let detail_ref = row["detail_ref"]
        .as_str()
        .filter(|detail_ref| !detail_ref.is_empty())
        .expect("opaque detail_ref");
    let result = crate::mcp::row_detail::call(
        config,
        arguments(&json!({"detail_ref": detail_ref})),
        &|| false,
    );
    let detail = structured(result);
    assert_no_storage_coordinates(&detail);
    detail
}

#[test]
fn os_snapshots_sort_and_filter_before_limit_and_keep_exact_details() {
    let mut fixture = Fixture::new();
    fixture.append_reordering_mount_snapshot(100);
    fixture.finish();
    let config = test_config(fixture.root().to_path_buf());
    let call = |args: Value| crate::mcp::os::call(&config, arguments(&args), &|| false);
    let mounts = structured(call(
        json!({"section":"os_mountinfo","at":100,"limit":1,"sort":{"field":"total_bytes","direction":"desc"}}),
    ));
    assert_eq!(mounts["truncated"], true);
    let row = &mounts["rows"][0];
    assert_eq!(row["ts"], "100");
    assert_eq!(row["total_bytes"], "1000");
    assert_eq!(detail(&config, row)["total_bytes"], row["total_bytes"]);
    let mount = structured(call(
        json!({"section":"os_mountinfo","labels":{"minor":"18","fstype":"xfs"},"limit":1}),
    ));
    assert_eq!(mount["truncated"], false);
    assert_eq!(mount["rows"][0]["minor"], 18);
    assert_eq!(
        structured(call(json!({"section":"os_mountinfo","at":99,"limit":1})))["rows"],
        json!([])
    );
    for args in [
        json!({"section":"pg_settings","limit":1}),
        json!({"section":"os_fake","limit":1}),
        json!({"section":"os_mountinfo","limit":1,"labels":{"total_bytes":"900"}}),
        json!({"section":"os_process","limit":0}),
    ] {
        assert_eq!(call(args).is_error, Some(true));
    }
}

#[test]
fn zero_query_id_keeps_the_recorded_statement_inline() {
    let mut fixture = Fixture::new();
    fixture.append_statement_snapshots(&[(100, 0, 1, 1.0), (100, 11, 2, 1.0)]);
    fixture.finish();
    let config = test_config(fixture.root().to_path_buf());
    let output = structured(crate::mcp::postgresql::call_statements(
        &config,
        arguments(&json!({"limit":5})),
        &|| false,
    ));
    let rows = output["rows"].as_array().expect("rows");
    assert_eq!(rows.len(), 2);
    let zero = rows
        .iter()
        .find(|row| row["queryid"] == "0")
        .expect("zero id");
    assert_eq!(zero["query"]["stored_text"], "boundary statement 0");
    assert_eq!(zero["query"], detail(&config, zero)["query"]);
    let other = rows
        .iter()
        .find(|row| row["queryid"] == "11")
        .expect("known id");
    assert!(other.get("query").is_none());
}

#[test]
fn direct_text_preserves_bigints_all_matches_and_detail_shape() {
    use crate::mcp::catalog::{PLAN_TEXT_TOOL, QUERY_TEXT_TOOL};
    let mut fixture = Fixture::new();
    fixture.append_statement_snapshots(&[(100, i64::MIN, 1, 1.0)]);
    fixture.append_plan_snapshots(&[(100, 11, 2, 1.0), (100, 12, 3, 1.0)]);
    fixture.finish();
    let config = test_config(fixture.root().to_path_buf());
    let call =
        |name, args: Value| crate::mcp::text::call(&config, name, arguments(&args), &|| false);
    let sql = structured(call(
        QUERY_TEXT_TOOL,
        json!({"at":100, "query_id":i64::MIN.to_string(), "database":"operators", "role":"reporter"}),
    ));
    let row = &sql["rows"][0];
    assert_eq!(
        row["query"]["stored_text"],
        format!("boundary statement {}", i64::MIN)
    );
    assert_eq!(row["query"], detail(&config, row)["query"]);
    assert_eq!(row["source"], "pg_stat_statements");
    let plans = structured(call(PLAN_TEXT_TOOL, json!({"plan_id":"-7"})));
    assert_eq!(plans["rows"].as_array().expect("matches").len(), 2);
    let one = structured(call(PLAN_TEXT_TOOL, json!({"plan_id":-7,"query_id":12})));
    assert_eq!(one["rows"][0]["plan"]["stored_text"], "boundary plan 12");
    assert_eq!(one["rows"][0]["statement_query_id"], "12");
    assert_eq!(
        structured(call(PLAN_TEXT_TOOL, json!({"plan_id":-7,"limit":1})))["truncated"],
        true
    );
    for bad in [
        json!({}),
        json!({"query_id":"1.5"}),
        json!({"query_id":1,"limit":101}),
        json!({"query_id":1,"plan_id":1}),
    ] {
        assert_eq!(call(QUERY_TEXT_TOOL, bad).is_error, Some(true));
    }
}

#[test]
fn process_time_selects_rows_without_exposing_internal_sample_metadata() {
    let mut fixture = Fixture::new();
    fixture.append_process_gauge_rows(&[(100, 101, 50, "alpha"), (300, 101, 60, "alpha")]);
    fixture.finish();
    let config = test_config(fixture.root().to_path_buf());

    let latest = structured(crate::mcp::processes::call(
        &config,
        arguments(&json!({ "limit": 10 })),
        &|| false,
    ));
    assert_eq!(latest["rows"].as_array().map(Vec::len), Some(1));
    assert!(latest.get("as_of").is_none());

    let selected = structured(crate::mcp::processes::call(
        &config,
        arguments(&json!({
            "at": 400,
            "filters": [{"field": "pid", "op": "eq", "value": 999}],
            "limit": 10
        })),
        &|| false,
    ));
    assert_eq!(selected["rows"], json!([]));

    let edge = structured(crate::mcp::processes::call(
        &config,
        arguments(&json!({ "at": 20_000_300, "limit": 10 })),
        &|| false,
    ));
    assert_eq!(edge["rows"].as_array().expect("rows").len(), 1);

    let outside = structured(crate::mcp::processes::call(
        &config,
        arguments(&json!({ "at": 20_000_301, "limit": 10 })),
        &|| false,
    ));
    assert_eq!(outside["rows"], json!([]));
}

#[test]
fn relation_and_recorded_postgresql_cadences_bound_current_samples() {
    let mut fixture = Fixture::new();
    fixture.append_named_table_snapshots(&[(200, 1, 11, 10, "db", "public", "orders")]);
    let indexes: [NamedIndexSnapshot<'_>; 1] = [(
        200,
        1,
        21,
        10,
        "db",
        "public",
        "orders",
        "orders_pkey",
        "CREATE UNIQUE INDEX orders_pkey ON orders USING btree (id)",
    )];
    fixture.append_named_index_snapshots(&indexes);
    fixture.append_postgres_health_with_interval(100, 1, 60);
    fixture.finish();
    let config = test_config(fixture.root().to_path_buf());

    for call in [
        crate::mcp::postgresql::call_tables,
        crate::mcp::postgresql::call_indexes,
    ] {
        let result = structured(call(
            &config,
            arguments(&json!({
                "at": 750_000_200,
                "group": "object",
                "limit": 10
            })),
            &|| false,
        ));
        assert_eq!(result["rows"].as_array().expect("rows").len(), 1);
        assert_eq!(result["rows"][0]["tablespace"], "pg_default");
    }

    let filtered = structured(crate::mcp::postgresql::call_indexes(
        &config,
        arguments(&json!({
            "at": 200, "group": "object", "limit": 10,
            "filters": [
                {"field":"definition", "op":"contains", "value":"(id)"},
                {"field":"access_method", "op":"eq", "value":"btree"}
            ]
        })),
        &|| false,
    ));
    assert_eq!(filtered["rows"][0]["amname"], "btree");

    let old_table = structured(crate::mcp::postgresql::call_tables(
        &config,
        arguments(&json!({
            "at": 750_000_201,
            "group": "object",
            "limit": 10
        })),
        &|| false,
    ));
    assert_eq!(old_table["rows"], json!([]));

    let recorded_cadence = structured(crate::mcp::postgresql::call_activity(
        &config,
        arguments(&json!({ "at": 150_000_150, "limit": 10 })),
        &|| false,
    ));
    assert_eq!(recorded_cadence["rows"].as_array().expect("rows").len(), 2);

    let outside_recorded_cadence = structured(crate::mcp::postgresql::call_activity(
        &config,
        arguments(&json!({ "at": 150_000_151, "limit": 10 })),
        &|| false,
    ));
    assert_eq!(outside_recorded_cadence["rows"], json!([]));
}

#[test]
fn active_metadata_and_default_postgresql_cadences_bound_samples() {
    let mut active = Fixture::new();
    active.append_postgres_health_with_interval(100, 1, 60);
    let config = test_config(active.root().to_path_buf());
    let edge = structured(crate::mcp::postgresql::call_activity(
        &config,
        arguments(&json!({ "at": 150_000_150, "limit": 10 })),
        &|| false,
    ));
    assert_eq!(edge["rows"].as_array().expect("rows").len(), 2);

    let mut fallback = Fixture::new();
    fallback.append_postgres_health_with_interval(100, 1, 0);
    fallback.finish();
    let config = test_config(fallback.root().to_path_buf());
    let edge = structured(crate::mcp::postgresql::call_activity(
        &config,
        arguments(&json!({ "at": 75_000_150, "limit": 10 })),
        &|| false,
    ));
    assert_eq!(edge["rows"].as_array().map(Vec::len), Some(2));
    let outside = structured(crate::mcp::postgresql::call_activity(
        &config,
        arguments(&json!({ "at": 75_000_151, "limit": 10 })),
        &|| false,
    ));
    assert_eq!(outside["rows"], json!([]));
}

#[test]
fn in_combines_plain_and_relation_filter_values() {
    let mut fixture = Fixture::new();
    fixture.append_process_gauge_rows(&[(100, 101, 50, "alpha"), (100, 102, 40, "beta")]);
    fixture.append_named_table_snapshots(&[
        (100, 1, 11, 0, "db", "public", "alpha"),
        (100, 1, 12, 0, "db", "public", "beta"),
    ]);
    fixture.finish();
    let config = test_config(fixture.root().to_path_buf());

    let scalar = structured(crate::mcp::processes::call(
        &config,
        arguments(&json!({
            "filters": [{"field": "pid", "op": "eq", "value": 101}],
            "limit": 10
        })),
        &|| false,
    ));
    assert_eq!(scalar["rows"].as_array().expect("rows").len(), 1);

    let any = structured(crate::mcp::processes::call(
        &config,
        arguments(&json!({
            "filters": [{
                "field": "pid",
                "op": "in",
                "values": [101, "101", 901, 902, 903, 904, 905, 906]
            }],
            "limit": 10
        })),
        &|| false,
    ));
    assert_eq!(any["rows"].as_array().expect("rows").len(), 1);

    let and_or = structured(crate::mcp::processes::call(
        &config,
        arguments(&json!({
            "filters": [
                {"field": "command", "op": "in", "values": ["ALPHA", "beta"]},
                {"field": "pid", "op": "in", "values": [102, 999]}
            ],
            "limit": 10
        })),
        &|| false,
    ));
    let rows = and_or["rows"].as_array().expect("rows");
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0]["pid"], 102);

    let scalar = structured(crate::mcp::postgresql::call_tables(
        &config,
        arguments(&json!({
            "group": "object",
            "filters": [{"field": "table_name", "op": "eq", "value": "alpha"}],
            "limit": 10
        })),
        &|| false,
    ));
    assert_eq!(scalar["rows"].as_array().expect("rows").len(), 1);

    let any = structured(crate::mcp::postgresql::call_tables(
        &config,
        arguments(&json!({
            "group": "object",
            "filters": [{
                "field": "table_name",
                "op": "in",
                "values": ["alpha", "missing-1", "missing-2", "missing-3",
                           "missing-4", "missing-5", "missing-6", "missing-7"]
            }],
            "limit": 10
        })),
        &|| false,
    ));
    assert_eq!(any["rows"].as_array().expect("rows").len(), 1);
}

#[test]
fn finder_results_truncate_without_a_continuation_contract() {
    let mut fixture = Fixture::new();
    fixture.append_process_gauge_rows(&[(100, 101, 50, "alpha"), (100, 102, 40, "beta")]);
    fixture.finish();
    let config = test_config(fixture.root().to_path_buf());

    let result = crate::mcp::processes::call(&config, arguments(&json!({ "limit": 1 })), &|| false);
    assert_eq!(result.is_error, Some(false));
    let content: Value = serde_json::from_str(&result.content[0].as_text().expect("JSON").text)
        .expect("content JSON");
    let output = result.structured_content.expect("structured content");
    assert_eq!(content, output);
    assert_eq!(output["truncated"], true);
    assert_eq!(output["rows"].as_array().expect("rows").len(), 1);
    for obsolete in ["has_more", "next_from", "next_cursor", "cursor"] {
        assert!(output.get(obsolete).is_none(), "obsolete field {obsolete}");
    }
}

#[test]
fn a_predecessor_before_the_current_window_still_feeds_rates() {
    const CURRENT: i64 = 20_000_100;
    const INTERMEDIATE_SEGMENT: i64 = 1_709_164_800_000_500;
    const CURRENT_SEGMENT: i64 = 1_709_164_800_001_000;
    let mut fixture = Fixture::new();
    fixture.append_process_counter_rows(&[(100, Some(100))]);
    fixture.append_named_table_snapshots(&[(100, 1, 11, 10, "db", "public", "orders")]);
    fixture.finish_and_continue(INTERMEDIATE_SEGMENT);
    fixture.append_log_error(10_000_100);
    fixture.finish_and_continue(CURRENT_SEGMENT);
    fixture.append_process_counter_rows(&[(CURRENT, Some(200))]);
    fixture.append_named_table_snapshots(&[(750_000_100, 1, 11, 40, "db", "public", "orders")]);
    fixture.finish();
    let config = test_config(fixture.root().to_path_buf());

    let process = structured(crate::mcp::processes::call(
        &config,
        arguments(&json!({ "at": CURRENT + 20_000_000, "limit": 10 })),
        &|| false,
    ));
    assert_eq!(process["rows"][0]["read_bytes"], 5.0);
    let process_detail = detail(&config, &process["rows"][0]);
    assert_eq!(process_detail["at"], CURRENT.to_string());
    assert_eq!(process_detail["sample_from"], "100");
    assert_eq!(process_detail["read_bytes"], 5.0);
    assert_eq!(process_detail["raw_counters"]["read_bytes"], "200");

    let table = structured(crate::mcp::postgresql::call_tables(
        &config,
        arguments(&json!({
            "at": 1_500_000_100_i64,
            "group": "object",
            "limit": 10
        })),
        &|| false,
    ));
    assert_eq!(table["rows"][0]["seq_scan"], 0.04);
}

#[test]
fn finder_chooses_the_latest_actual_sample_across_overlapping_segments() {
    const SECOND_SEGMENT: i64 = 1_709_164_800_001_000;
    let mut fixture = Fixture::new();
    fixture.append_process_gauge_rows(&[(300, 101, 60, "later")]);
    fixture.finish_and_continue(SECOND_SEGMENT);
    fixture.append_process_gauge_rows(&[(200, 101, 40, "earlier")]);
    fixture.append_log_error(400);
    fixture.finish();
    let config = test_config(fixture.root().to_path_buf());

    let result = structured(crate::mcp::processes::call(
        &config,
        arguments(&json!({ "at": 300, "limit": 10 })),
        &|| false,
    ));
    assert_eq!(result["rows"][0]["comm"], "later");
    let detail = detail(&config, &result["rows"][0]);
    assert_eq!(detail["at"], "300");
    assert_eq!(detail["comm"], "later");
}

#[test]
fn missing_rollback_and_real_zero_counter_rates_remain_distinct() {
    for (rows, expected) in [
        (vec![(200, Some(100))], Value::Null),
        (vec![(100, Some(100)), (200, Some(50))], Value::Null),
        (vec![(100, Some(100)), (200, Some(100))], json!(0.0)),
    ] {
        let mut fixture = Fixture::new();
        fixture.append_process_counter_rows(&rows);
        fixture.finish();
        let config = test_config(fixture.root().to_path_buf());
        let result = structured(crate::mcp::processes::call(
            &config,
            arguments(&json!({ "at": 200, "limit": 10 })),
            &|| false,
        ));
        assert_eq!(result["rows"][0]["read_bytes"], expected);
    }
}

#[test]
fn cancellation_is_an_error_instead_of_an_empty_success() {
    let mut fixture = Fixture::new();
    fixture.append_process_gauge_rows(&[(100, 101, 50, "alpha")]);
    fixture.finish();
    let config = test_config(fixture.root().to_path_buf());
    let result = crate::mcp::processes::call(&config, arguments(&json!({ "limit": 10 })), &|| true);
    assert_eq!(result.is_error, Some(true));
    assert_eq!(
        result.structured_content.expect("structured error")["message"],
        "request cancelled"
    );
}

#[test]
fn every_plain_postgresql_finder_accepts_an_explicit_point() {
    let mut fixture = Fixture::new();
    fixture.append_process_gauge_rows(&[(100, 101, 50, "alpha")]);
    fixture.finish();
    let config = test_config(fixture.root().to_path_buf());
    for call in [
        crate::mcp::postgresql::call_locks,
        crate::mcp::postgresql::call_vacuum,
        crate::mcp::postgresql::call_databases,
        crate::mcp::postgresql::call_statements,
        crate::mcp::postgresql::call_plans,
    ] {
        let result = structured(call(
            &config,
            arguments(&json!({ "at": 100, "limit": 1 })),
            &|| false,
        ));
        assert_eq!(result["rows"], json!([]));
        assert!(result.get("as_of").is_none());
    }
}

#[test]
fn omitted_at_uses_the_global_store_bound_and_drops_an_old_vacuum() {
    let mut fixture = Fixture::new();
    fixture.append_postgres_vacuum_rows(&[(100, 42, "scanning heap", 10, 5, 0)]);
    fixture.append_log_error(75_000_101);
    fixture.finish();
    let config = test_config(fixture.root().to_path_buf());

    let result = structured(crate::mcp::postgresql::call_vacuum(
        &config,
        arguments(&json!({ "limit": 10 })),
        &|| false,
    ));

    assert_eq!(result, json!({"rows": [], "truncated": false}));
}

#[test]
fn an_unknown_sort_is_rejected_even_when_the_surface_has_no_sample() {
    let mut fixture = Fixture::new();
    fixture.append_process_gauge_rows(&[(100, 101, 50, "alpha")]);
    fixture.finish();
    let config = test_config(fixture.root().to_path_buf());
    let result = crate::mcp::postgresql::call_vacuum(
        &config,
        arguments(&json!({
            "at": 100,
            "sort": {"field": "made_up", "direction": "asc"},
            "limit": 1
        })),
        &|| false,
    );
    assert_eq!(result.is_error, Some(true));
    let message = &result.content[0].as_text().expect("error text").text;
    assert!(message.contains("no such sort field"), "{message}");
    assert!(!message.contains("made_up"), "{message}");
}
