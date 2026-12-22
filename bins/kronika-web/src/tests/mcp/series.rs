use serde_json::{Value, json};

use super::test_config;
use crate::config::Config;
use crate::tests::artifacts::Fixture;

#[test]
fn timeline_preserves_disk_identity_and_the_actual_measurement_pair() {
    let mut fixture = Fixture::new();
    fixture.append_resolved_diskstats(&[(100, 1, 10), (1_000_100, 1, 30)]);
    fixture.finish();
    let config = test_config(fixture.root().to_path_buf());
    let output = call(
        &config,
        json!({"section":"timeline","field":"disk_busy","from":100,"to":1_000_101,"sort":"peak","limit":1}),
    );
    assert_eq!(output["unit"], "percent");
    assert_eq!(output["samples"], 2);
    assert_eq!(output["unavailable"], 1);
    assert_eq!(output["maximum"]["value"], 0.0);
    assert_eq!(output["maximum"]["labels"]["name"], "fixture-device");
    assert_eq!(output["maximum"]["ts"], "1000100");
    assert_eq!(output["maximum"]["sample_from"], "100");
}

#[test]
fn process_baselines_require_the_same_start_time_and_survive_large_counters() {
    let mut fixture = Fixture::new();
    fixture.append_quantitative_processes();
    fixture.finish();
    let config = test_config(fixture.root().to_path_buf());
    let result = call(
        &config,
        json!({"section":"os_process","field":"read_bytes","from":2_000_000,"to":2_000_001,"limit":10,"sort":"peak"}),
    );
    assert_eq!(result["samples"], 6);
    assert_eq!(result["unavailable"], 3); // PID reuse, reset, new process
    assert_eq!(result["maximum"]["labels"]["pid"], 1);
    assert_eq!(result["maximum"]["value"], 1_048_576.0);
    assert_eq!(result["points"][1]["value"], 100.0);
    assert_eq!(result["minimum"]["value"], 0.0);
}

#[test]
fn rate_baseline_can_cross_segments_but_not_a_long_gap() {
    let mut fixture = Fixture::new();
    fixture.append_process_counter_rows(&[(100, Some(1))]);
    fixture.finish_and_continue(1_709_164_800_001_000);
    fixture.append_process_counter_rows(&[(1_000_100, Some(4)), (902_000_100, Some(9999))]);
    fixture.finish();
    let config = test_config(fixture.root().to_path_buf());
    let result = call(
        &config,
        json!({"section":"os_process","field":"read_bytes","from":1_000_100,"to":903_000_000,"limit":10}),
    );
    assert_eq!(result["unavailable"], 1);
    assert_eq!(result["maximum"]["value"], 3.0);
    assert_eq!(result["maximum"]["sample_from"], "100");
    assert_eq!(result["points"][1]["value"], Value::Null);
}

fn call(config: &Config, input: Value) -> Value {
    let Value::Object(args) = input else {
        panic!("expected input object")
    };
    let result = crate::mcp::series::call(config, args, &|| false);
    assert_eq!(result.is_error, Some(false), "{result:?}");
    result.structured_content.expect("readings")
}

#[test]
fn rate_peaks_have_bounds_and_ignore_resets_nulls_and_the_exclusive_end() {
    let mut fixture = Fixture::new();
    fixture.append_process_counter_rows(&[
        (100, Some(100)),
        (1_000_100, Some(110)),
        (1_500_100, Some(210)),
        (2_000_100, Some(5)),
        (3_000_100, Some(5)),
        (4_000_100, None),
        (5_000_100, Some(900)),
        (6_000_100, Some(9999)),
    ]);
    fixture.finish();
    let config = test_config(fixture.root().to_path_buf());
    let mut args = json!({"section":"os_process","field":"read_bytes","from":"1000100","to":"6000100","limit":1,"labels":{"pid":"41"}});
    let first = call(&config, args.clone());
    assert_eq!(first["unit"], "bytes/s");
    assert_eq!(first["samples"], 6);
    assert_eq!(first["unavailable"], 3);
    assert_eq!(first["points"][0]["value"], 10.0);
    assert_eq!(first["points"][0]["sample_from"], "100");
    assert_eq!(first["maximum"]["ts"], "1500100");
    assert_eq!(first["maximum"]["sample_from"], "1000100");
    assert_eq!(first["maximum"]["value"], 200.0);
    assert_eq!(first["minimum"]["value"], 0.0);
    assert_eq!(first["truncated"], true);
    args["sort"] = json!("peak");
    let peak = call(&config, args.clone());
    assert_eq!(peak["points"][0], first["maximum"]);
    args["sort"] = json!("low");
    assert_eq!(call(&config, args)["points"][0], first["minimum"]);
}

#[test]
fn short_process_spike_is_not_filtered_by_a_window_total_or_first_page() {
    let mut fixture = Fixture::new();
    fixture.append_process_gauge_rows(&[
        (100, 1, 90, "steady"),
        (200, 1, 90, "steady"),
        (300, 1, 90, "steady"),
        (200, 2, 100, "short"),
    ]);
    fixture.finish();
    let config = test_config(fixture.root().to_path_buf());
    let mut args = json!({"section":"os_process","field":"rmem_kb","from":100,"to":301,"limit":1,"sort":"peak"});
    let got = call(&config, args.clone());
    assert_eq!(got["points"][0]["ts"], "200");
    assert_eq!(got["points"][0]["value"], 100.0);
    assert_eq!(got["points"][0]["labels"]["pid"], 2);
    assert_eq!(got["points"][0]["labels"]["comm"], "short");
    assert!(got["points"][0]["labels"].get("cmdline").is_none());
    args["labels"] = json!({"pid":"1"});
    let steady = call(&config, args.clone());
    assert_eq!(steady["maximum"]["value"], 90.0);
    assert_eq!(steady["maximum"]["ts"], "100");
    args["labels"] = json!({"pid":"123"});
    let empty = call(&config, args);
    assert!(empty["maximum"].is_null());
    assert_eq!(empty["samples"], 0);
}

#[test]
fn series_refuses_invalid_sections_fields_ranges_and_unbounded_results() {
    let fixture = Fixture::new();
    let config = test_config(fixture.root().to_path_buf());
    for (key, value) in [
        ("field", json!("comm")),
        ("section", json!("pg_settings")),
        ("limit", json!(5001)),
        ("to", json!(3_600_000_001_i64)),
        ("sort", json!("bogus")),
        ("labels", json!({"cmdline":"x"})),
    ] {
        let mut args =
            json!({"section":"os_process","field":"rmem_kb","from":0,"to":501,"limit":1});
        args[key] = value;
        let result =
            crate::mcp::series::call(&config, args.as_object().expect("object").clone(), &|| {
                false
            });
        assert_eq!(result.is_error, Some(true), "{args}");
    }
}
