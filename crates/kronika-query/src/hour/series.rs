//! Recorded, unbucketed measurements. An extremum is a sample, not a window total.

use std::collections::{BTreeMap, btree_map::Entry};
use std::sync::Arc;

use kronika_reader::{Cell, Row, Segment};
use kronika_registry::{ColumnClass, Unit, logical_section_name, registry};
use serde_json::{Map, Value};

use super::lanes;
use crate::heatmap::MAX_COUNTER_GAP_US as MAX_GAP_US;
use crate::projection::{chunk_dictionary, plans, validate_filters};
use crate::render::cell;
use crate::snapshot::{OrderedNumber, counter_delta, ordered_cell};
use crate::{
    DataRequest, DatasetSegment, Filter, Plan, QueryContext, QueryError, SegmentBounds,
    SegmentRequest, SegmentSelection, TimeRange, Window,
};

// Bound the working set independently of the requested output length.
const MAX_SAMPLES: usize = 250_000;

/// One observed gauge or rate ending at a recorded sample.
#[derive(Debug, Clone)]
pub struct MetricPoint {
    /// Measurement timestamp (Unix microseconds).
    pub ts: i64,
    /// Earlier sample for an interval measurement.
    pub sample_from: Option<i64>,
    /// Measured value; absent when a difference cannot be computed.
    pub value: Option<f64>,
    /// Public identity and display labels resolved against the source dictionary.
    pub labels: Arc<Value>,
}

/// One metric, before transport-specific ordering and response limits.
#[derive(Debug)]
pub struct MetricSeries {
    /// Registry unit, or the display unit for a derived timeline lane.
    pub unit: &'static str,
    /// Whether values represent recorded-counter changes per second.
    pub rate: bool,
    /// Catalog warnings indicate potential omissions in the requested time range.
    pub catalog_warnings: usize,
    /// Points inside the requested half-open range.
    pub points: Vec<MetricPoint>,
}

struct Track {
    labels: Arc<Value>,
    samples: BTreeMap<i64, Cell>,
}

#[derive(Default)]
struct Tracks {
    by_key: BTreeMap<(u32, Vec<u8>), Track>,
    count: usize,
    key_bytes: usize,
}

/// Read a numeric Linux field or a derived host timeline lane from captured data.
///
/// # Errors
/// Refuses non-metric columns, invalid labels, overlarge selections and unreadable recordings.
pub fn metric_series(
    context: &QueryContext,
    section: &str,
    field: &str,
    range: TimeRange,
    filters: Vec<Filter>,
    cancelled: &dyn Fn() -> bool,
) -> Result<MetricSeries, QueryError> {
    if cancelled() {
        return Err(QueryError::Cancelled);
    }
    if section == "timeline" {
        if !filters.is_empty() {
            return Err(QueryError::BadFilter(
                "timeline lanes do not accept labels".into(),
            ));
        }
        return timeline(context, field, range, cancelled);
    }
    let known = registry()
        .iter()
        .filter(|layout| {
            section.starts_with("os_")
                && logical_section_name(layout.type_id.get()) == Some(section)
        })
        .collect::<Vec<_>>();
    if known.is_empty() {
        return Err(QueryError::NoSuchSection);
    }
    validate_filters(&known, &filters)?;
    let mut fields = known.iter().filter_map(|layout| layout.column(field));
    let metric = fields
        .next()
        .filter(|column| matches!(column.class, ColumnClass::Gauge | ColumnClass::Cumulative))
        .ok_or_else(|| QueryError::NoSuchColumn(field.into()))?;
    if fields.any(|other| (other.unit, other.class) != (metric.unit, metric.class)) {
        return Err(QueryError::MixedUnits(field.into()));
    }
    let rate = metric.class == ColumnClass::Cumulative;
    let start = if rate {
        range.from().saturating_sub(MAX_GAP_US)
    } else {
        range.from()
    };
    let bounds = SegmentBounds::half_open(start, range.to_exclusive());
    let listing = context
        .dataset
        .catalog()?
        .segments(SegmentSelection::new(bounds))?;
    let mut tracks = Tracks::default();
    let mut request = DataRequest {
        segment: SegmentRequest {
            section: section.into(),
            segment_id: 0,
        },
        fields: vec![field.into()],
        filters,
        type_id: None,
        after: None,
    };
    for descriptor in listing.segments {
        if cancelled() {
            return Err(QueryError::Cancelled);
        }
        if !descriptor
            .sections()
            .iter()
            .any(|s| logical_section_name(s.type_id) == Some(section))
        {
            continue;
        }
        let segment = context.dataset.open(&descriptor)?;
        request.segment.segment_id = descriptor.id();
        for mut plan in plans(&segment, &request, true)? {
            if !plan.applies() || plan.contract.column(field).is_none() {
                continue;
            }
            let labels = series_labels(&plan);
            plan.add_projection_columns(&labels);
            tracks.scan(
                &segment,
                &plan,
                &labels,
                start,
                range.to_exclusive(),
                cancelled,
            )?;
        }
    }
    let mut points = Vec::with_capacity(tracks.count);
    for track in tracks.by_key.into_values() {
        if cancelled() {
            return Err(QueryError::Cancelled);
        }
        track.emit(range, rate, &mut points);
    }
    Ok(MetricSeries {
        unit: metric.unit.map_or("none", Unit::code),
        catalog_warnings: listing.warnings.len(),
        rate,
        points,
    })
}

// Registry identity can be PID alone. Never bridge process lifetimes or scopes.
fn series_labels(plan: &Plan) -> Vec<&'static str> {
    let mut labels = plan.contract.identity.to_vec();
    for name in ["scope", "starttime", "comm", "device", "cgroup_identity"] {
        if !labels.contains(&name)
            && plan
                .contract
                .column(name)
                .is_some_and(|col| col.class == ColumnClass::Label)
        {
            labels.push(name);
        }
    }
    labels
}

impl Tracks {
    fn scan(
        &mut self,
        segment: &Segment,
        plan: &Plan,
        labels: &[&str],
        start: i64,
        end: i64,
        cancelled: &dyn Fn() -> bool,
    ) -> Result<(), QueryError> {
        let timestamp = plan.timestamp.ok_or(QueryError::NoSuchSection)?;
        let mut chunk = Vec::with_capacity(1024);
        let mut failure = None;
        segment.visit_rows(
            plan.type_id,
            &plan.projection,
            0,
            usize::MAX,
            |ordinal, row| {
                if cancelled() {
                    failure = Some(QueryError::Cancelled);
                    return false;
                }
                if matches!(row.get(timestamp), Some(Cell::Ts(ts)) if *ts >= start && *ts < end) {
                    chunk.push((ordinal, row));
                }
                if chunk.len() == 1024 {
                    failure = self
                        .add_chunk(segment, plan, labels, timestamp, &mut chunk)
                        .err();
                }
                failure.is_none()
            },
        )?;
        if let Some(error) = failure {
            return Err(error);
        }
        self.add_chunk(segment, plan, labels, timestamp, &mut chunk)
    }

    fn add_chunk(
        &mut self,
        segment: &Segment,
        plan: &Plan,
        labels: &[&str],
        timestamp: &str,
        chunk: &mut Vec<(u64, Row)>,
    ) -> Result<(), QueryError> {
        let dictionary = chunk_dictionary(segment, chunk)?;
        let column = plan.fields[0].column.ok_or(QueryError::NoSuchSection)?;
        for (_, row) in chunk.drain(..) {
            if !plan.matches(&row, &dictionary) {
                continue;
            }
            let Some(Cell::Ts(ts)) = row.get(timestamp) else {
                continue;
            };
            let mut identity = Map::new();
            for &name in labels {
                if let Some(stored) = row.get(name) {
                    identity.insert(name.into(), cell(stored, &dictionary)?);
                }
            }
            let key = serde_json::to_vec(&identity)?;
            let size = key.len();
            let track = match self.by_key.entry((plan.type_id, key)) {
                Entry::Occupied(entry) => entry.into_mut(),
                Entry::Vacant(entry) => {
                    self.key_bytes += size;
                    entry.insert(Track {
                        labels: Arc::new(Value::Object(identity)),
                        samples: BTreeMap::new(),
                    })
                }
            };
            self.count += 1;
            if self.count > MAX_SAMPLES || self.key_bytes > 16 * 1024 * 1024 {
                return Err(QueryError::BadFilter(
"series too large: more than 250000 input samples or 16 MiB of entity labels; narrow from/to or select fewer entities with labels".into()
                ));
            }
            // An ambiguous duplicate must not generate a fictitious rate.
            let value = row.get(column).cloned().unwrap_or(Cell::Null);
            track
                .samples
                .entry(*ts)
                .and_modify(|old| {
                    if old != &value {
                        *old = Cell::Null;
                    }
                })
                .or_insert(value);
        }
        Ok(())
    }
}

impl Track {
    fn emit(self, range: TimeRange, rate: bool, points: &mut Vec<MetricPoint>) {
        let mut previous: Option<(i64, Cell)> = None;
        for (ts, stored) in self.samples {
            if range.contains(ts) {
                let mut from = None;
                let value = if rate {
                    previous.as_ref().and_then(|(before, prior)| {
                        let us = u32::try_from(ts.checked_sub(*before)?).ok()?;
                        if us == 0 || i64::from(us) > MAX_GAP_US {
                            return None;
                        }
                        from = Some(*before);
                        let delta = counter_delta(&stored, prior)?.as_f64();
                        Some(delta * 1_000_000.0 / f64::from(us))
                    })
                } else {
                    ordered_cell(&stored).map(OrderedNumber::as_f64)
                };
                points.push(MetricPoint {
                    ts,
                    sample_from: from,
                    value: value.filter(|v| v.is_finite()),
                    labels: Arc::clone(&self.labels),
                });
            }
            previous = Some((ts, stored));
        }
    }
}

/// Derived dashboard lanes: name, display unit, whether values are interval rates.
const LANES: &[(&str, &str, bool)] = &[
    ("cpu_busy", "percent", true),
    ("cpu_stall", "percent", true),
    ("io_stall", "percent", true),
    ("disk_busy", "percent", true),
    ("cg_cpu_share", "percent", true),
    ("cg_cpu_throttle", "percent", true),
    ("cg_cpu_psi", "percent", true),
    ("cg_mem_psi", "percent", true),
    ("cg_io_psi", "percent", true),
    ("memory", "percent", false),
    ("cg_memory", "percent", false),
    ("cg_pids_share", "percent", false),
    ("disk_queue", "requests", true),
    ("net_rx", "bytes/s", true),
    ("net_tx", "bytes/s", true),
    ("cg_io_read", "bytes/s", true),
    ("cg_io_write", "bytes/s", true),
    ("net_drop", "count/s", true),
    ("net_errors", "count/s", true),
    ("mem_oom", "count/s", true),
    ("cg_oom", "count/s", true),
    ("mem_swap", "pages/s", true),
    ("cg_cpu_cores", "cores", true),
    ("cg_memory_bytes", "bytes", false),
    ("cg_pids", "count", false),
];

fn timeline(
    context: &QueryContext,
    field: &str,
    range: TimeRange,
    cancelled: &dyn Fn() -> bool,
) -> Result<MetricSeries, QueryError> {
    let (_, unit, interval) = LANES
        .iter()
        .find(|(lane, _, _)| *lane == field)
        .copied()
        .ok_or_else(|| {
            QueryError::BadFilter(format!(
                "unknown timeline lane {field:?}; lanes: {}",
                LANES
                    .iter()
                    .map(|(lane, _, _)| *lane)
                    .collect::<Vec<_>>()
                    .join(", ")
            ))
        })?;
    let start = range.from().saturating_sub(MAX_GAP_US);
    let listing =
        context
            .dataset
            .catalog()?
            .segments(SegmentSelection::new(SegmentBounds::half_open(
                start,
                range.to_exclusive(),
            )))?;
    let mut segments = listing.segments;
    segments.sort_by_key(DatasetSegment::min_ts);
    let window = Window {
        from: Some(start),
        to: Some(range.to_exclusive() - 1),
    };
    let mut state = lanes::State::default();
    let mut points = Vec::new();
    let mut prior = None;
    for (i, descriptor) in segments.iter().enumerate() {
        if cancelled() {
            return Err(QueryError::Cancelled);
        }
        let segment = context.dataset.open(descriptor)?;
        let next = segments.get(i + 1).map(DatasetSegment::min_ts);
        let (samples, _) = lanes::collect(&segment, window, &mut state, next)?;
        for sample in samples.into_iter().filter(|p| p.key == field) {
            let before = prior.replace(sample.ts);
            if !range.contains(sample.ts) {
                continue;
            }
            let labels = match sample.device {
                Some(device) => serde_json::to_value(device)?,
                None => Value::Object(Map::new()),
            };
            let sample_from =
                before.filter(|ts| interval && sample.ts.saturating_sub(*ts) <= MAX_GAP_US);
            points.push(MetricPoint {
                ts: sample.ts,
                sample_from,
                value: sample
                    .value
                    .filter(|v| v.is_finite() && (!interval || sample_from.is_some())),
                labels: Arc::new(labels),
            });
        }
    }
    Ok(MetricSeries {
        unit,
        rate: false,
        catalog_warnings: listing.warnings.len(),
        points,
    })
}
