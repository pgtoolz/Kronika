//! Numeric readings, without chart pixels, interpolation or time bucketing.
use std::collections::BTreeMap;

use kronika_query::{MetricPoint, MetricSeries, metric_series};
use rmcp::model::CallToolResult;
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};

use super::catalog::SERIES_TOOL;
use super::os::label_filters;
use super::semantics::{bounded_limit, invalid_arguments, mcp_error, mcp_structured};
use super::time::{TimeSpecInput, resolve_bounded_range};
use crate::config::Config;

#[derive(Clone, Copy, Default, Deserialize, Serialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
enum Sort {
    /// Earliest sample first. Includes unavailable readings as null.
    #[default]
    Time,
    /// Highest observed values first, across all matching entities and times.
    Peak,
    /// Lowest observed values first. Real zeros participate; nulls do not.
    Low,
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub(super) struct SeriesInput {
    /// One `os_*` section (including `os_process`), or timeline for derived chart values.
    section: String,
    /// Gauge or cumulative field of the section, or a timeline lane: `cpu_busy`, `cpu_stall`, `io_stall`, `disk_busy`, `cg_cpu_share`, `cg_cpu_throttle`, `cg_cpu_psi`, `cg_mem_psi`, `cg_io_psi`, memory, `cg_memory`, `cg_pids_share` (percent); `disk_queue` (requests); `net_rx`, `net_tx`, `cg_io_read`, `cg_io_write` (bytes/s); `net_drop`, `net_errors`, `mem_oom`, `cg_oom` (count/s); `mem_swap` (pages/s); `cg_cpu_cores` (cores); `cg_memory_bytes` (bytes); `cg_pids` (count).
    field: String,
    /// Inclusive start (Unix microseconds, RFC 3339 or now-N).
    from: TimeSpecInput,
    /// Exclusive end. At most one hour; counter baselines may precede from by up to 15 minutes.
    to: TimeSpecInput,
    /// Up to eight exact `os_*` label predicates, AND, e.g. `{"pid":"58720"}` or `{"device":"nvme0n1"}`. Not used for timeline.
    #[serde(default)]
    labels: BTreeMap<String, String>,
    #[serde(default)]
    sort: Sort,
    /// Points to return after sorting. Both extrema always cover the entire matched window.
    #[schemars(range(min = 1, max = 5000))]
    limit: u32,
}

#[derive(Serialize, JsonSchema)]
struct Point<'a> {
    /// Recorded sample timestamp, Unix microseconds.
    ts: String,
    /// Predecessor timestamp for a measured interval, otherwise null.
    sample_from: Option<String>,
    value: Option<f64>,
    /// Object identity, e.g. pid and starttime, device, interface, or cgroup.
    labels: &'a Value,
}

impl<'a> From<&'a MetricPoint> for Point<'a> {
    fn from(p: &'a MetricPoint) -> Self {
        Self {
            ts: p.ts.to_string(),
            sample_from: p.sample_from.map(|ts| ts.to_string()),
            value: p.value,
            labels: &p.labels,
        }
    }
}

#[derive(Serialize, JsonSchema)]
pub(super) struct SeriesOutput<'a> {
    section: String,
    field: String,
    from: String,
    to: String,
    unit: String,
    sort: Sort,
    /// Readings inside [from,to) before limit, including unavailable ones.
    samples: usize,
    /// Nonzero if catalog discovery reported potentially missing recordings.
    catalog_warnings: usize,
    /// Null values: first sample of an entity, a process started inside the window, a counter
    /// reset, a missing baseline or a gap over 15 minutes. Normal for `os_process`; compare with samples.
    unavailable: usize,
    minimum: Option<Point<'a>>,
    maximum: Option<Point<'a>>,
    points: Vec<Point<'a>>,
    truncated: bool,
}

fn render(
    series: &mut MetricSeries,
    input: SeriesInput,
    from: i64,
    to: i64,
    limit: usize,
) -> Value {
    let points = &mut series.points;
    let samples = points.len();
    let unavailable = points.iter().filter(|p| p.value.is_none()).count();
    points.sort_by_key(|p| p.ts);
    if !matches!(input.sort, Sort::Time) {
        points.retain(|p| p.value.is_some());
        points.sort_by(|a, b| {
            let order = a
                .value
                .unwrap_or_default()
                .total_cmp(&b.value.unwrap_or_default());
            if matches!(input.sort, Sort::Peak) {
                order.reverse()
            } else {
                order
            }
        });
    }
    let available = points.iter().filter(|p| p.value.is_some());
    let minimum = available.clone().min_by(|a, b| {
        a.value
            .unwrap_or_default()
            .total_cmp(&b.value.unwrap_or_default())
    });
    let maximum = available.min_by(|a, b| {
        b.value
            .unwrap_or_default()
            .total_cmp(&a.value.unwrap_or_default())
    });
    json!(SeriesOutput {
        section: input.section,
        field: input.field,
        from: from.to_string(),
        to: to.to_string(),
        unit: if series.rate {
            format!("{}/s", series.unit)
        } else {
            series.unit.to_owned()
        },
        sort: input.sort,
        samples,
        catalog_warnings: series.catalog_warnings,
        unavailable,
        minimum: minimum.map(Point::from),
        maximum: maximum.map(Point::from),
        truncated: points.len() > limit,
        points: points.iter().take(limit).map(Point::from).collect(),
    })
}

pub(super) fn call(
    config: &Config,
    arguments: Map<String, Value>,
    cancelled: &dyn Fn() -> bool,
) -> CallToolResult {
    let mut input: SeriesInput = match serde_json::from_value(Value::Object(arguments)) {
        Ok(v) => v,
        Err(error) => {
            return invalid_arguments(
                SERIES_TOOL,
                "section, field, from, to and limit are required",
                error,
            );
        }
    };
    let range = match resolve_bounded_range(
        &input.from,
        &input.to,
        kronika_query::MAX_EVENTS_WINDOW_MICROS,
    ) {
        Ok(v) => v,
        Err(error) => return mcp_error(error.to_string()),
    };
    let limit = match bounded_limit("limit", input.limit, 5000) {
        Ok(v) => v,
        Err(e) => return e,
    };
    let filters = match label_filters(&input.section, std::mem::take(&mut input.labels)) {
        Ok(v) => v,
        Err(e) => return e,
    };
    match super::run_snapshot_query(config, |context| {
        metric_series(
            context,
            &input.section,
            &input.field,
            range,
            filters.clone(),
            cancelled,
        )
    }) {
        Ok(mut series) => mcp_structured(render(
            &mut series,
            input,
            range.from(),
            range.to_exclusive(),
            limit,
        )),
        // A bare column name comes from label validation; anything else already explains itself.
        Err(crate::api::ApiError::BadFilter(reason)) => mcp_error(if reason.contains(' ') {
            reason
        } else {
            format!(
                "labels: {reason} is not a label field of this section; labels accept exact text or decimal-string label values"
            )
        }),
        Err(error) => super::semantics::storage_error(&error),
    }
}
