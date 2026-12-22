import {
  AFTER_AT,
  AT,
  EVENT_SCOPE_AFTER,
  EVENT_SCOPE_AT,
  HOUR,
  HOUR_US,
  SEGMENT,
  SLOW_DETAIL_REF,
  SLOW_PATTERN,
  SLOW_STORED_TEXT,
} from "./artifact-browser.mjs"
import { layout, row, snapshotRecords, systemIndexRecords } from "./artifact-records.mjs"

export function healthContractTimeline(hour) {
  const evaluation = hour + 1_800_000_000
  const scenario = Math.round((hour - HOUR) / HOUR_US)
  const postgresql = scenario !== 2
  const postgresAt = evaluation - (scenario === 0 ? 5_000_000 : 15_000_000)
  const health = scenario === 2
    ? [
        { record: "point", type_id: "0", series: "os_health", ts: String(evaluation), identity: {}, value: 84 },
        { record: "point", type_id: "0", series: "overall_health", ts: String(evaluation), identity: {}, value: 84 },
      ]
    : [
        { record: "point", type_id: "0", series: "postgres_health", ts: String(postgresAt), identity: {}, value: 90 },
        { record: "point", type_id: "0", series: "os_health", ts: String(evaluation), identity: {}, value: 80 },
        { record: "point", type_id: "0", series: "overall_health", ts: String(evaluation), identity: {}, value: scenario === 0 ? 70 : null },
      ]
  return [
    { record: "hour", from: String(hour), to: String(hour + HOUR_US - 1), available_hours: [HOUR, HOUR + HOUR_US, HOUR + 2 * HOUR_US].map(String) },
    {
      record: "catalog", from: String(hour), to: String(hour + HOUR_US - 1),
      source_families: [{ name: "postgresql", configured: postgresql, present: postgresql, metrics_present: postgresql }],
    },
    {
      record: "finished_segment", id: SEGMENT, min_ts: String(hour), max_ts: String(evaluation),
      sections: [
        { logical_name: "os_cpu", physical_name: "os_cpu", type_id: "1102001", implementation: "linux", source_family: "system", rows: "3", bytes: "384" },
        ...(postgresql ? [{ logical_name: "pg_stat_activity", physical_name: "pg_stat_activity", type_id: "1001004", implementation: "postgresql", source_family: "postgresql", rows: "1", bytes: "256" }] : []),
      ],
    },
    { record: "index", segment: { id: SEGMENT }, logical_name: "health", checksum: null },
    ...health,
  ]
}

export function healthMetadataRecords(at) {
  return [
    {
      record: "layout", rates: [],
      layout: { type_id: "1000001", logical_name: "instance_metadata", columns: [{ name: "postgresql_interval_seconds" }] },
    },
    { record: "row", segment_id: SEGMENT, type_id: "1000001", ordinal: "0", timestamp: String(at), values: [10] },
  ]
}

export function productionSystemTimeline() {
  return [
    { record: "hour", from: String(HOUR), to: String(HOUR + HOUR_US - 1), available_hours: [String(HOUR)] },
    {
      record: "catalog", from: String(HOUR), to: String(HOUR + HOUR_US - 1),
      source_families: [{ name: "postgresql", configured: false, present: false, metrics_present: false }],
    },
    {
      record: "finished_segment", id: SEGMENT, min_ts: String(HOUR), max_ts: String(AT),
      sections: [
        { logical_name: "os_cpu", physical_name: "os_cpu", type_id: "1102001", implementation: "linux", source_family: "system", rows: "6", bytes: "768" },
        { logical_name: "os_meminfo", physical_name: "os_meminfo", type_id: "1104001", implementation: "linux", source_family: "system", rows: "2", bytes: "256" },
        { logical_name: "os_diskstats", physical_name: "os_diskstats", type_id: "1108001", implementation: "linux", source_family: "system", rows: "4", bytes: "512" },
      ],
    },
    { record: "index", segment: { id: SEGMENT }, logical_name: "health", checksum: null },
    { record: "point", type_id: "0", series: "os_health", ts: String(AT), identity: {}, value: 88 },
    { record: "point", type_id: "0", series: "overall_health", ts: String(AT), identity: {}, value: 88 },
  ]
}

export function productionSystemSnapshotRecords(at = AT) {
  const cpuColumns = ["ts", "cpu_id", "user", "nice", "system", "idle", "iowait", "irq", "softirq", "steal", "scope"]
  const cpuRates = ["user", "nice", "system", "idle", "iowait", "irq", "softirq", "steal"]
  const memoryColumns = ["ts", "mem_available", "mem_total", "mem_free", "cached", "buffers", "anon_pages", "s_reclaimable", "s_unreclaim", "swap_free", "swap_total"]
  const diskColumns = ["ts", "major", "minor", "device", "reads", "writes", "read_sectors", "write_sectors", "read_time_ms", "write_time_ms", "io_in_progress", "io_time_ms", "io_weighted_time_ms", "scope"]
  const diskRates = ["reads", "writes", "read_sectors", "write_sectors", "read_time_ms", "write_time_ms", "io_time_ms", "io_weighted_time_ms"]
  return [
    { record: "layout", rates: cpuRates, layout: { type_id: "1102001", logical_name: "os_cpu", columns: cpuColumns.map((name) => ({ name })) } },
    row("1102001", "cpu-all", [String(at), -1, 20, 5, 10, 50, 5, 2, 3, 5, 0], at),
    row("1102001", "cpu-0", [String(at), 0, 0, 0, 0, 0, 0, 0, 0, 0, 0], at),
    row("1102001", "cpu-1", [String(at), 1, 0, 0, 0, 0, 0, 0, 0, 0, 0], at),
    { record: "layout", rates: [], layout: { type_id: "1104001", logical_name: "os_meminfo", columns: memoryColumns.map((name) => ({ name })) } },
    row("1104001", "memory", [String(at), 512, 1024, 128, 128, 64, 256, 64, 32, 64, 128], at),
    { record: "layout", rates: diskRates, layout: { type_id: "1108001", logical_name: "os_diskstats", columns: diskColumns.map((name) => ({ name })) } },
    row("1108001", "disk-8-0", [String(at), 8, 0, "sda", 4, 2, 16, 24, 20, 14, 1, 300, 600, 0], at),
    row("1108001", "disk-8-1", [String(at), 8, 1, "sdb", 0, 0, 0, 0, 0, 0, 0, 0, 0, 0], at),
  ]
}

export function productionSystemHistoryRecords(url) {
  const section = url.searchParams.get("section")
  const before = AT - 5_000_000
  if (section === "os_cpu") {
    const columns = ["ts", "cpu_id", "user", "nice", "system", "idle", "iowait", "irq", "softirq", "steal", "scope"]
    return [
      { record: "series_segment", segment: { id: SEGMENT } },
      { record: "layout", rates: [], layout: { type_id: "1102001", logical_name: section, columns: columns.map((name) => ({ name })) } },
      row("1102001", "cpu-all-before", [String(before), -1, 100, 20, 50, 500, 10, 5, 5, 10, 0], before),
      row("1102001", "cpu-0-before", [String(before), 0, 0, 0, 0, 0, 0, 0, 0, 0, 0], before),
      row("1102001", "cpu-1-before", [String(before), 1, 0, 0, 0, 0, 0, 0, 0, 0, 0], before),
      row("1102001", "cpu-all-current", [String(AT), -1, 120, 25, 60, 550, 15, 7, 8, 15, 0], AT),
      row("1102001", "cpu-0-current", [String(AT), 0, 0, 0, 0, 0, 0, 0, 0, 0, 0], AT),
      row("1102001", "cpu-1-current", [String(AT), 1, 0, 0, 0, 0, 0, 0, 0, 0, 0], AT),
    ]
  }
  if (section === "os_meminfo") {
    const columns = ["ts", "mem_available", "mem_total", "mem_free", "cached", "buffers", "anon_pages", "s_reclaimable", "s_unreclaim", "swap_free", "swap_total"]
    const values = [512, 1024, 128, 128, 64, 256, 64, 32, 64, 128]
    return [
      { record: "series_segment", segment: { id: SEGMENT } },
      { record: "layout", rates: [], layout: { type_id: "1104001", logical_name: section, columns: columns.map((name) => ({ name })) } },
      row("1104001", "memory-before", [String(before), ...values], before),
      row("1104001", "memory-current", [String(AT), ...values], AT),
    ]
  }
  if (section === "os_diskstats") {
    const columns = ["ts", "major", "minor", "device", "reads", "writes", "read_sectors", "write_sectors", "read_time_ms", "write_time_ms", "io_in_progress", "io_time_ms", "io_weighted_time_ms", "scope"]
    const major = Number(url.searchParams.get("where.major") ?? 8)
    const minor = Number(url.searchParams.get("where.minor") ?? 0)
    const current = minor === 0
      ? [String(AT), major, minor, "sda", 104, 202, 1016, 2024, 1020, 514, 1, 1300, 2600, 0]
      : [String(AT), major, minor, "sdb", 100, 200, 1000, 2000, 1000, 500, 0, 1000, 2000, 0]
    return [
      { record: "series_segment", segment: { id: SEGMENT } },
      { record: "layout", rates: [], layout: { type_id: "1108001", logical_name: section, columns: columns.map((name) => ({ name })) } },
      row("1108001", "disk-before", [String(before), major, minor, minor === 0 ? "sda" : "sdb", 100, 200, 1000, 2000, 1000, 500, 0, 1000, 2000, 0], before),
      row("1108001", "disk-current", current, AT),
    ]
  }
  return []
}

export function processSummaryRecords(hour, count, processes) {
  const fields = [
    "processes", "threads", "runnable", "postgresql", "user_cores", "system_cores", "run_delay_ms_per_second", "context_switches_per_second",
    "resident_kib", "virtual_kib", "swap_kib", "major_faults_per_second", "read_bytes_per_second", "write_bytes_per_second", "read_calls_per_second", "write_calls_per_second",
  ]
  const values = [processes, processes * 2, 2, 1, 1.5, 0.5, 12, 33, 1024, 2048, 0, 1, 4096, 8192, 3, 4]
  return [
    { record: "series_segment", segment: { id: SEGMENT } },
    layout("0", "os_process_summary", fields),
    ...Array.from({ length: count }, (_, index) => ({
      record: "row", type_id: "0", ordinal: String(index), timestamp: String(hour + Math.min(3_590_000_000, (index + 1) * Math.max(5_000_000, Math.floor(3_590_000_000 / (count + 1))))), values,
    })),
  ]
}

export function viewportActivityTimeline() {
  return [
    { record: "hour", from: String(HOUR), to: String(HOUR + HOUR_US - 1), available_hours: [String(HOUR)] },
    { record: "catalog", from: String(HOUR), to: String(HOUR + HOUR_US - 1), source_families: [{ name: "postgresql", configured: true, present: true, metrics_present: true }] },
    {
      record: "finished_segment", id: SEGMENT, min_ts: String(HOUR), max_ts: String(AFTER_AT),
      sections: [{ logical_name: "pg_stat_activity", physical_name: "pg_stat_activity", type_id: "1001004", implementation: "postgresql", source_family: "postgresql", rows: "120", bytes: "4096" }],
    },
    { record: "index", segment: { id: SEGMENT }, logical_name: "health", checksum: null },
    { record: "point", type_id: "0", series: "os_health", ts: String(AT), identity: {}, value: 81 },
    { record: "point", type_id: "0", series: "overall_health", ts: String(AT), identity: {}, value: 76 },
    { record: "lane", segment_id: SEGMENT, lane: "pg_waiting", ts: String(AT), value: 4 },
  ]
}

export function viewportActivityRows(url) {
  const selected = url.searchParams.get("where.pid")
  const [activityLayout, template] = activityFixtureSeed()
  const rows = Array.from({ length: 120 }, (_, index) => viewportActivityRow(template, 3_000 + index, AT, index))
    .filter((record) => selected === null || String(record.values[1]) === selected)
  return [activityLayout, ...rows]
}

export function viewportActivityHistory(url) {
  const pid = Number(url.searchParams.get("where.pid") ?? "3000")
  const [activityLayout, template] = activityFixtureSeed()
  return [
    { record: "series_segment", segment: { id: SEGMENT } },
    activityLayout,
    ...Array.from({ length: 24 }, (_, index) => {
      const timestamp = HOUR + (index + 1) * 120_000_000
      return viewportActivityRow(template, pid, timestamp, index)
    }),
  ]
}

export function activityFixtureSeed() {
  const records = snapshotRecords().filter((record) => (record.record === "layout" ? record.layout.type_id : record.type_id) === "1001004")
  return [records.find(({ record }) => record === "layout"), records.find(({ record }) => record === "row")]
}

export function viewportActivityRow(template, pid, timestamp, index) {
  const query = `select pg_sleep(0.01), payload from operator_activity where pid = ${pid} and payload = '${"activity-detail-".repeat(24)}'`
  const values = [
    String(timestamp), pid, 1, 20, "operator_database", "operator_role", "viewport-regression", "192.0.2.42", "client backend",
    "active", "Lock", "transactionid", query, String(9_000_000 + pid), 42 + index, 21 + index,
    String(timestamp - 3_000_000_000), String(timestamp - 900_000_000), String(timestamp - 180_000_000), String(timestamp - 60_000_000),
  ]
  return { ...template, ordinal: String(pid), timestamp: String(timestamp), values }
}

export function sourceTimelineRecords(historical) {
  const sections = [{ logical_name: "os_cpu", physical_name: "os_cpu", type_id: "1102001", implementation: "linux", source_family: "system", rows: "1", bytes: "128" }]
  if (historical) sections.push({ logical_name: "pg_stat_activity", physical_name: "pg_stat_activity", type_id: "1001004", implementation: "postgresql", source_family: "postgresql", rows: "1", bytes: "256" })
  return [
    { record: "hour", from: String(HOUR), to: String(HOUR + HOUR_US - 1), available_hours: [String(HOUR)] },
    { record: "catalog", from: String(HOUR), to: String(HOUR + HOUR_US - 1), source_families: [{ name: "postgresql", configured: false, present: historical, metrics_present: historical }] },
    { record: "finished_segment", id: SEGMENT, min_ts: String(HOUR), max_ts: String(AFTER_AT), sections },
    { record: "index", segment: { id: SEGMENT }, logical_name: "health", checksum: null },
    { record: "point", type_id: "0", series: "overall_health", ts: String(AT), identity: {}, value: 73 },
    { record: "point", type_id: "0", series: "os_health", ts: String(AT), identity: {}, value: 73 },
    ...systemIndexRecords(String(AT)),
  ]
}

export function slowQueryTimelineRecords() {
  return [
    { record: "hour", from: String(HOUR), to: String(HOUR + HOUR_US - 1), available_hours: [String(HOUR)] },
    {
      record: "catalog", from: String(HOUR), to: String(HOUR + HOUR_US - 1),
      source_families: [{ name: "postgresql", configured: true, present: true, metrics_present: true }],
    },
    {
      record: "finished_segment", id: SEGMENT, min_ts: String(HOUR), max_ts: String(EVENT_SCOPE_AFTER),
      sections: [
        {
          logical_name: "pg_log_slow_queries", physical_name: "pg_log_slow_queries", type_id: "2004001",
          implementation: "postgresql", source_family: "postgresql", rows: "3", bytes: "512",
        },
        {
          logical_name: "os_mountinfo", physical_name: "os_mountinfo", type_id: "1112002",
          implementation: "linux", source_family: "system", rows: "1", bytes: "128",
        },
        {
          logical_name: "pg_locks", physical_name: "pg_locks", type_id: "1011002",
          implementation: "postgresql", source_family: "postgresql", rows: "1", bytes: "128",
        },
      ],
    },
    { record: "index", segment: { id: SEGMENT }, logical_name: "health", checksum: null },
    { record: "lane", segment_id: SEGMENT, lane: "pg_running", ts: String(AT), value: 1 },
    {
      record: "finding", logical_name: "pg_log_slow_queries", kind: "event", type_id: "2004001",
      field_ordinal: 0, row_ordinal: "3", ts: String(AT),
    },
    {
      record: "finding", logical_name: "pg_log_slow_queries", kind: "event", type_id: "2004001",
      field_ordinal: 0, row_ordinal: "4", ts: String(EVENT_SCOPE_AT),
    },
    {
      record: "finding", logical_name: "pg_log_slow_queries", kind: "known_bad", type_id: "2004001",
      field_ordinal: 0, row_ordinal: "4", ts: String(EVENT_SCOPE_AT),
    },
    {
      record: "finding", logical_name: "os_mountinfo", kind: "known_bad", type_id: "1112002",
      field_ordinal: 9, row_ordinal: "8", ts: String(EVENT_SCOPE_AT),
    },
    {
      record: "finding", logical_name: "pg_log_slow_queries", kind: "event", type_id: "2004001",
      field_ordinal: 0, row_ordinal: "5", ts: String(EVENT_SCOPE_AFTER),
    },
    {
      record: "finding", logical_name: "pg_locks", kind: "known_bad", type_id: "1011002",
      field_ordinal: 2, row_ordinal: "9", ts: String(EVENT_SCOPE_AFTER),
    },
  ]
}

export function slowQueryEventRecords(from = HOUR) {
  const minutes = Array.from({ length: 60 }, () => 0)
  const selected = from === EVENT_SCOPE_AT
  if (selected) minutes[0] = 2
  else {
    minutes[Math.floor((AT - HOUR) / 60_000_000)] = 1
    minutes[Math.floor((EVENT_SCOPE_AT - HOUR) / 60_000_000)] = 2
  }
  return [
    { record: "events", representation: "groups", truncated: true },
    {
      record: "event_group",
      key: `slow:${SLOW_PATTERN}`,
      section: "pg_log_slow_queries",
      tier: "notable",
      label: SLOW_PATTERN,
      count: selected ? 2 : 3,
      firstTs: selected ? EVENT_SCOPE_AT : AT,
      lastTs: EVENT_SCOPE_AFTER,
      minutes,
      stat: { kind: "pg.slow", maxMs: 6_290, totalMs: 12_580, thresholdMs: null },
      detail_ref: SLOW_DETAIL_REF,
      representativeTs: selected ? EVENT_SCOPE_AT : AT,
    },
  ]
}

export function slowQueryDetailRecords() {
  return [{
    record: "row_detail",
    section: "pg_log_slow_queries",
    at: String(AT),
    fields: {
      sample: {
        stored_text: SLOW_STORED_TEXT,
        full_len: String(SLOW_STORED_TEXT.length),
        truncated: false,
        sha256: null,
      },
    },
  }]
}

// At or below 520 px the preview grows by the 44 px cursor row, which is the
// only way to step the cursor without a keyboard.
// The network row is the only ledger cell that prints two readings, so it is
// the only one that can name one series and show two.
export function networkLaneRecords(hour) {
  const at = hour + (AT - HOUR)
  return [
    { record: "lane", segment_id: SEGMENT, lane: "net_rx", ts: String(at), value: 884 },
    { record: "lane", segment_id: SEGMENT, lane: "net_tx", ts: String(at), value: 888 },
  ]
}
