import assert from "node:assert/strict"
import { AFTER_AT, AT, AVAILABLE_HOURS, BEFORE_AT, HOUR, HOUR_US, ndjson, QUARTER_NEXT, QUARTER_PREVIOUS, SEGMENT } from "./artifact-browser.mjs"

export function timelineRecords(hour = HOUR, cgroups = false) {
  const shift = hour - HOUR
  const shifted = (timestamp) => String(timestamp + shift)
  return [
    { record: "hour", from: String(hour), to: String(hour + HOUR_US - 1), available_hours: AVAILABLE_HOURS.map(String) },
    { record: "lane_context", segment_id: SEGMENT, postgresql_interval_seconds: null, environment: cgroups ? 1 : 0 },
    {
      record: "catalog", from: String(hour), to: String(hour + HOUR_US - 1),
      source_families: [{ name: "postgresql", configured: true, present: true, metrics_present: true }],
    },
    {
      record: "finished_segment", id: SEGMENT, min_ts: String(hour), max_ts: shifted(AFTER_AT),
      sections: [{
        logical_name: "pg_stat_activity", physical_name: "pg_stat_activity", type_id: "1001004",
        implementation: "postgresql", source_family: "postgresql", rows: "1", bytes: "256",
      }, {
        logical_name: "pg_stat_statements", physical_name: "pg_stat_statements", type_id: "1002003",
        implementation: "postgresql", source_family: "postgresql", rows: "1", bytes: "512",
      }, {
        logical_name: "pg_store_plans", physical_name: "pg_store_plans", type_id: "1004001",
        implementation: "postgresql", source_family: "postgresql", rows: "1", bytes: "512",
      }, {
        logical_name: "pg_stat_database", physical_name: "pg_stat_database", type_id: "1005001",
        implementation: "postgresql", source_family: "postgresql", rows: "1", bytes: "256",
      }, {
        logical_name: "os_cpu", physical_name: "os_cpu", type_id: "1102001",
        implementation: "linux", source_family: "system", rows: "1", bytes: "128",
      }, {
        logical_name: "os_process", physical_name: "os_process", type_id: "1100001",
        implementation: "linux", source_family: "system", rows: "80", bytes: "16384",
      }, ...(cgroups ? [{
        logical_name: "instance_metadata", physical_name: "instance_metadata", type_id: "1000001",
        implementation: "linux", source_family: "system", rows: "1", bytes: "64",
      }, {
        logical_name: "os_cgroup_context", physical_name: "os_cgroup_context", type_id: "1205001",
        implementation: "linux", source_family: "system", rows: "1", bytes: "128",
      }, {
        logical_name: "os_cgroup_cpu", physical_name: "os_cgroup_cpu", type_id: "1201001",
        implementation: "linux", source_family: "system", rows: "2", bytes: "256",
      }, {
        logical_name: "os_cgroup_memory", physical_name: "os_cgroup_memory", type_id: "1202001",
        implementation: "linux", source_family: "system", rows: "2", bytes: "256",
      }, {
        logical_name: "os_cgroup_io", physical_name: "os_cgroup_io", type_id: "1203002",
        implementation: "linux", source_family: "system", rows: "4", bytes: "512",
      }, {
        logical_name: "os_cgroup_pids", physical_name: "os_cgroup_pids", type_id: "1204001",
        implementation: "linux", source_family: "system", rows: "1", bytes: "128",
      }] : []), {
        logical_name: "pg_stat_user_tables", physical_name: "pg_stat_user_tables", type_id: "1013005",
        implementation: "postgresql", source_family: "postgresql", rows: "1", bytes: "256",
      }, {
        logical_name: "pg_stat_user_indexes", physical_name: "pg_stat_user_indexes", type_id: "1014004",
        implementation: "postgresql", source_family: "postgresql", rows: "1", bytes: "256",
      }],
    },
    { record: "index", segment: { id: SEGMENT }, logical_name: "health", checksum: null },
    { record: "point", type_id: "0", series: "os_health", ts: shifted(QUARTER_PREVIOUS), identity: {}, value: 71 },
    { record: "point", type_id: "0", series: "overall_health", ts: shifted(QUARTER_PREVIOUS), identity: {}, value: 61 },
    { record: "point", type_id: "0", series: "postgres_health", ts: shifted(QUARTER_PREVIOUS), identity: {}, value: 90 },
    { record: "point", type_id: "0", series: "os_health", ts: shifted(QUARTER_NEXT), identity: {}, value: 73 },
    { record: "point", type_id: "0", series: "overall_health", ts: shifted(QUARTER_NEXT), identity: {}, value: 63 },
    { record: "point", type_id: "0", series: "os_health", ts: shifted(BEFORE_AT), identity: {}, value: null },
    { record: "point", type_id: "0", series: "overall_health", ts: shifted(BEFORE_AT), identity: {}, value: null },
    { record: "point", type_id: "0", series: "os_health", ts: shifted(AT), identity: {}, value: 82 },
    { record: "point", type_id: "0", series: "overall_health", ts: shifted(AT), identity: {}, value: 46 },
    { record: "point", type_id: "0", series: "os_health", ts: shifted(AFTER_AT), identity: {}, value: 84 },
    { record: "point", type_id: "0", series: "overall_health", ts: shifted(AFTER_AT), identity: {}, value: 48 },
    { record: "point", type_id: "0", series: "postgres_health", ts: shifted(AT), identity: {}, value: 64 },
    ...systemIndexRecords(shifted(AT)),
    { record: "lane", segment_id: SEGMENT, lane: "disk_busy", ts: shifted(BEFORE_AT), value: 34 },
    { record: "lane", segment_id: SEGMENT, lane: "disk_busy", ts: shifted(AT), value: 42 },
    // The container scope: lanes of the collector's own cgroup and its pressure.
    ...(cgroups ? [
      ["cg_cpu_share", 20, 25], ["cg_cpu_cores", 0.8, 1], ["cg_cpu_throttle", 0, 0], ["cg_cpu_psi", 0, 1.5],
      ["cg_memory", 30, 40], ["cg_memory_bytes", 1_073_741_824, 1_610_612_736], ["cg_mem_psi", 0, 0], ["cg_oom", null, 0],
      ["cg_io_read", 1_024, 2_048], ["cg_io_write", 2_048, 4_096], ["cg_io_psi", 0, 0],
      ["cg_pids_share", 3.125, 3.125], ["cg_pids", 4, 4],
    ].flatMap(([lane, before, at]) => [
      { record: "lane", segment_id: SEGMENT, lane, ts: shifted(BEFORE_AT), value: before },
      { record: "lane", segment_id: SEGMENT, lane, ts: shifted(AT), value: at },
    ]) : []),
    {
      record: "finding", logical_name: "pg_stat_statements", kind: "spike", type_id: "1002003",
      field_ordinal: 11, row_ordinal: "91", ts: shifted(AT),
    },
  ]
}

const POSTGRES_SUMMARY_FIELDS = [
  "surface", "active_count", "active_pct", "mean_exec_ms", "buffer_read_pct", "rollback_pct", "temp_bytes_per_transaction", "seq_scan_pct",
]

export function postgresSummaryRecords(hour) {
  const shift = hour - HOUR
  const records = [
    [BEFORE_AT, 1, { active_count: 1, active_pct: 20, mean_exec_ms: 5, buffer_read_pct: 40 }],
    [BEFORE_AT, 2, { active_count: 1, active_pct: 20, mean_exec_ms: 5, buffer_read_pct: 40 }],
    [BEFORE_AT, 3, { rollback_pct: 10, temp_bytes_per_transaction: 1_024, buffer_read_pct: 40 }],
    [BEFORE_AT, 4, { seq_scan_pct: 25, buffer_read_pct: 40 }],
    [BEFORE_AT, 5, { buffer_read_pct: 40 }],
    [AT, 1, { active_count: 3, active_pct: 60, mean_exec_ms: 15, buffer_read_pct: 20 }],
    [AT, 2, { active_count: 3, active_pct: 60, mean_exec_ms: 15, buffer_read_pct: 20 }],
    [AT, 3, { rollback_pct: 20, temp_bytes_per_transaction: 2_048, buffer_read_pct: 20 }],
    [AT, 4, { seq_scan_pct: 40, buffer_read_pct: 20 }],
    [AT, 5, { buffer_read_pct: 20 }],
  ]
  return [
    { record: "series_segment", segment: { id: SEGMENT } },
    layout("postgresql-summary", "postgresql_summary", POSTGRES_SUMMARY_FIELDS),
    ...records.map(([timestamp, surface, facts]) => row(
      "postgresql-summary",
      `${timestamp}-${surface}`,
      POSTGRES_SUMMARY_FIELDS.map((field) => field === "surface" ? surface : facts[field] ?? null),
      timestamp + shift,
    )),
  ]
}

export function snapshotTargetTimelineRecords() {
  return timelineRecords().map((record) => record.record !== "finished_segment"
    ? record
    : {
        ...record,
        sections: [...record.sections, {
          logical_name: "os_meminfo", physical_name: "os_meminfo", type_id: "1104001",
          implementation: "linux", source_family: "system", rows: "1", bytes: "128",
        }, {
          logical_name: "os_diskstats", physical_name: "os_diskstats", type_id: "1108001",
          implementation: "linux", source_family: "system", rows: "1", bytes: "256",
        }],
      })
}

export function systemIndexRecords(timestamp) {
  return [
    ["os_cpu_busy_percent", 42],
    ["os_mem_available_percent", 58],
    ["os_oom_kills", 0],
    ["os_min_filesystem_free_percent", 61],
    ["os_device_count", 3],
    ["os_device_active_io", 1],
    ["os_filesystem_count", 8],
    ["os_interface_count", 4],
    ["os_network_rx", 2_400_000],
    ["os_network_tx", 1_700_000],
    ["os_network_errors", 0],
    ["os_network_drops", 0],
  ].map(([series, value]) => ({ record: "point", type_id: "0", series, ts: timestamp, identity: {}, value }))
}

export function systemSnapshotRecords(cgroupContext = false, at = AT) {
  const cpuColumns = ["ts", "cpu_id", "user", "nice", "system", "idle", "iowait", "irq", "softirq", "steal", "scope"]
  const cgroupPath = at === BEFORE_AT ? "/collector-before" : "/collector"
  return [
    { record: "layout", rates: ["user", "nice", "system", "idle", "iowait", "irq", "softirq", "steal"], layout: { type_id: "1102001", logical_name: "os_cpu", columns: cpuColumns.map((name) => ({ name })) } },
    row("1102001", "cpu-all", [String(at), -1, 20, 5, 10, 50, 5, 2, 3, 5, 0], at),
    row("1102001", "cpu-0", [String(at), 0, 0, 0, 0, 0, 0, 0, 0, 0, 0], at),
    row("1102001", "cpu-1", [String(at), 1, 0, 0, 0, 0, 0, 0, 0, 0, 0], at),
    layout("1113001", "os_topology", ["ts", "cpu_id", "model_name", "mhz_max", "core_id", "socket_id", "numa_node", "scope"]),
    row("1113001", "topology-0", [String(at), 0, "Artifact CPU", null, 0, 0, 0, 0], at),
    layout("1103001", "os_stat", ["ts", "ctxt", "procs_running", "procs_blocked"]),
    row("1103001", "1", [String(at), 1_234_567, 3, 1], at),
    layout("1105001", "os_loadavg", ["ts", "load1", "load5", "load15", "running", "total"]),
    row("1105001", "2", [String(at), 1.25, 1.1, 0.9, 3, 214], at),
    layout("1104001", "os_meminfo", ["ts", "mem_available", "mem_total", "mem_free", "cached", "buffers", "anon_pages", "s_reclaimable", "s_unreclaim", "swap_free", "swap_total"]),
    row("1104001", "3", [String(at), 8_388_608, 16_777_216, 1_048_576, 4_194_304, 131_072, 5_242_880, 524_288, 262_144, 1_048_576, 2_097_152], at),
    layout("1107001", "os_psi", ["ts", "resource", "some_avg10"]),
    row("1107001", "4", [String(at), 0, 2.5], at),
    row("1107001", "5", [String(at), 1, 1.2], at),
    row("1107001", "6", [String(at), 2, 0.4], at),
    layout("1108001", "os_diskstats", ["ts", "major", "minor", "device", "reads", "writes", "read_sectors", "write_sectors", "read_time_ms", "write_time_ms", "io_time_ms", "io_weighted_time_ms", "io_in_progress", "scope"]),
    row("1108001", "7", [String(at), 8, 0, "device_target_A", 100, 50, 200, 150, 1_000, 500, 2_000, 2_500, 1, 0], at),
    ...(cgroupContext ? [
      layout("1000001", "instance_metadata", ["environment"]),
      row("1000001", "metadata", [1], at),
      layout("1205001", "os_cgroup_context", [
        "ts", "cgroup_version", "cpu_path", "memory_path", "io_path", "cpuset_cpus",
        "effective_cpu_quota_usec", "effective_cpu_period_usec", "effective_memory_max", "scope",
      ]),
      row("1205001", "context", [String(at), 2, cgroupPath, cgroupPath, cgroupPath, 2, -1, 100_000, null, 3], at),
    ] : []),
  ]
}

export function cgroupSnapshotRecords(url) {
  const sections = url.searchParams.getAll("section")
  const requestedFields = url.searchParams.getAll("field")
  const at = Number(url.searchParams.get("at") ?? AT)
  const path = url.searchParams.get("where.cgroup_path") ?? (at === BEFORE_AT ? "/collector-before" : "/collector")
  const definitions = {
    os_cgroup_cpu: {
      typeId: "1201001",
      values: { ts: at, cgroup_path: path, usage_usec: 1_500_000, user_usec: 1_000_000, system_usec: 400_000, throttled_usec: 0, nr_throttled: 0, quota_usec: 400_000, period_usec: 100_000, scope: 3 },
    },
    os_cgroup_memory: {
      typeId: "1202001",
      values: { ts: at, cgroup_path: path, current: 1024, max: 4096, anon: 512, file: 256, kernel: 128, slab: 64, low_events: 0, high_events: 0, max_events: 0, oom_events: 0, oom_kill: 0, scope: 3 },
    },
    os_cgroup_io: {
      typeId: "1203002",
      values: { ts: at, cgroup_path: path, major: 8, minor: 0, rbytes: 1024, wbytes: 2048, rios: 2, wios: 3, scope: 3 },
    },
    os_cgroup_pids: {
      typeId: "1204001",
      values: { ts: at, cgroup_path: path, current: 4, max: 128, scope: 3 },
    },
  }
  return sections.flatMap((section) => {
    const definition = definitions[section]
    if (definition === undefined) return []
    const fields = requestedFields.length === 0
      ? Object.keys(definition.values)
      : requestedFields.filter((field) => Object.hasOwn(definition.values, field))
    const values = section === "os_cgroup_io"
      ? [definition.values, { ...definition.values, major: 253, minor: 0, rbytes: 4096, wbytes: 8192, rios: 5, wios: 7 }]
      : [definition.values]
    return [
      layout(definition.typeId, section, fields),
      ...values.map((stored, index) => row(definition.typeId, `${section}-${index}`, fields.map((field) => stored[field] ?? null), at)),
    ]
  })
}

export function layout(typeId, logicalName, columns) {
  return { record: "layout", rates: [], layout: { type_id: typeId, logical_name: logicalName, columns: columns.map((name) => ({ name })) } }
}

export function row(typeId, ordinal, values, timestamp = AT) {
  return { record: "row", segment_id: SEGMENT, type_id: typeId, ordinal, timestamp: String(timestamp), values }
}

export function relationRecords(url, mode) {
  const indexes = url.searchParams.getAll("section").includes("pg_stat_user_indexes")
  const logicalName = indexes ? "pg_stat_user_indexes" : "pg_stat_user_tables"
  const group = url.searchParams.get("group") ?? "object"
  const state = url.searchParams.getAll("field").includes("invalid_count")
  const requestedFields = url.searchParams.getAll("field")
  const sized = requestedFields.includes("reltuples") || requestedFields.includes("main_fork_bytes")
  const page = url.searchParams.get("cursor")
  const count = mode === "long" ? page === null ? 200 : 5 : mode === "short" ? 3 : 1
  const offset = page === null ? 0 : 200
  const baseKey = group === "database"
    ? { datid: "42", datname: "artifact_db" }
    : group === "schema"
      ? { datid: "42", datname: "artifact_db", schemaname: "public" }
      : group === "tablespace"
        ? { tablespace_oid: "1663" }
      : indexes
        ? { datid: "42", datname: "artifact_db", schemaname: "public", relid: "73", relname: "artifact_table", indexrelid: "74", indexrelname: "artifact_index" }
        : { datid: "42", datname: "artifact_db", schemaname: "public", relid: "73", relname: "artifact_table" }
  const columns = indexes
    ? state
      ? group === "object"
        ? [wire("tablespace", "text", "none"), wire("amname", "text", "none"), wire("indisvalid", "bool", "none"), wire("indisready", "bool", "none"), wire("indisunique", "bool", "none"), wire("indisprimary", "bool", "none")]
        : [...(group === "tablespace" ? [wire("tablespace", "text", "none")] : []), wire("index_count"), wire("invalid_count"), wire("unready_count"), wire("unique_count"), wire("primary_count"), wire("exclusion_count")]
      : sized
        ? [wire("tablespace", "text", "none"), wire("amname", "text", "none"), wire("main_fork_bytes", "number", "bytes"), wire("idx_blks_read", "number", "per_second"), wire("idx_blks_hit", "number", "per_second"), wire("buffer_hit_pct", "number", "percent")]
        : [wire("tablespace", "text", "none"), wire("amname", "text", "none"), wire("idx_scan", "number", "per_second")]
    : sized
      ? [wire("tablespace", "text", "none"), wire("main_fork_bytes", "number", "bytes"), wire("toast_bytes", "number", "bytes"), wire("reltuples"), wire("toast_n_live_tup"), wire("toast_n_dead_tup")]
      : group === "tablespace"
        ? [wire("tablespace", "text", "none"), wire("table_count"), wire("seq_scan", "number", "per_second")]
        : [wire("tablespace", "text", "none"), wire("seq_scan", "number", "per_second")]
  const baseValues = indexes
    ? state
      ? group === "object"
        ? { tablespace: "pg_default", amname: "btree", indisvalid: true, indisready: true, indisunique: true, indisprimary: true }
        : { ...(group === "tablespace" ? { tablespace: "fast_ssd" } : {}), index_count: 363, invalid_count: 0, unready_count: 0, unique_count: 223, primary_count: 111, exclusion_count: 0 }
      : sized
        ? { tablespace: "pg_default", amname: "btree", main_fork_bytes: 524_288, idx_blks_read: 2, idx_blks_hit: 14, buffer_hit_pct: 87.5 }
        : { tablespace: "pg_default", amname: "btree", idx_scan: 3 }
    : sized
      ? { tablespace: "pg_default", main_fork_bytes: 1_048_576, toast_bytes: 131_072, reltuples: "9007199254740993", toast_n_live_tup: "713456", toast_n_dead_tup: "12876" }
      : { tablespace: group === "tablespace" ? "fast_ssd" : "pg_default", ...(group === "tablespace" ? { table_count: 17 } : {}), seq_scan: 3 }
  const rows = Array.from({ length: count }, (_, local) => {
    const index = offset + local
    const key = group !== "object" ? baseKey : indexes
      ? { ...baseKey, indexrelid: String(74 + index), indexrelname: index === 0 ? "artifact_index" : `artifact_index_${index}` }
      : { ...baseKey, relid: String(73 + index), relname: index === 0 ? "artifact_table" : `artifact_table_${index}` }
    return {
      record: "relation", logical_name: logicalName, group, key, values: baseValues,
      sample_from: String(AT - 5_000_000), sample_to: String(AT),
      source: group === "object" ? { segment_id: SEGMENT, type_id: indexes ? "1014004" : "1013005", ordinal: String((indexes ? 8 : 7) + index), timestamp: String(AT) } : null,
    }
  })
  const hasMore = mode === "long" && page === null
  return [
    {
      record: "relation_layout", logical_name: logicalName, group, columns,
    },
    ...rows,
    {
      record: "snapshot_page", logical_name: logicalName, group,
      eligible: String(mode === "long" ? 205 : count), returned: String(count), has_more: hasMore, truncated: false, next_cursor: hasMore ? "viewport-page-two" : null,
      page_size: 200, order_by: url.searchParams.getAll("by"), order_direction: url.searchParams.get("order") ?? "desc",
      from: String(AT - 5_000_000), to: String(AT),
    },
  ]
}

export function aggregateRelationHistoryRecords(url) {
  const logicalName = url.searchParams.get("section")
  const group = url.searchParams.get("group")
  const fields = url.searchParams.getAll("field")
  const values = (offset) => Object.fromEntries(fields.map((field) => [field, ({
    index_count: 363,
    invalid_count: offset,
    unready_count: 0,
    unique_count: 223 + offset,
    primary_count: 111,
    exclusion_count: 0,
  })[field] ?? 0]))
  return [
    { record: "hour", from: String(HOUR), to: String(AT), available_hours: [String(HOUR)] },
    { record: "relation_layout", logical_name: logicalName, group, columns: fields.map((field) => wire(field)) },
    { record: "series_segment", segment: { id: SEGMENT } },
    {
      record: "relation", logical_name: logicalName, group,
      key: group === "tablespace" ? { tablespace_oid: "1663" } : { datid: "42", datname: "artifact_db" }, values: values(0),
      sample_from: String(BEFORE_AT - 5_000_000), sample_to: String(BEFORE_AT), source: null,
    },
    {
      record: "relation", logical_name: logicalName, group,
      key: group === "tablespace" ? { tablespace_oid: "1663" } : { datid: "42", datname: "artifact_db" }, values: values(1),
      sample_from: String(BEFORE_AT), sample_to: String(AT), source: null,
    },
  ]
}

function wire(name, kind = "number", unit = "count") {
  return { name, kind, unit, nullable: true }
}

export function exactIndexRecords() {
  const columns = ["ts", "datid", "datname", "schemaname", "relid", "relname", "indexrelid", "indexrelname", "indexdef", "idx_scan"]
  return [{ record: "layout", rates: ["idx_scan"], layout: { type_id: "1014004", logical_name: "pg_stat_user_indexes", columns: columns.map((name) => ({ name })) } }, {
    record: "row", segment_id: SEGMENT, type_id: "1014004", ordinal: "8", timestamp: String(AT),
    values: [String(AT), "42", "artifact_db", "public", "73", "artifact_table", "74", "artifact_index", "CREATE UNIQUE INDEX artifact_index ON public.artifact_table USING btree (id)", 15],
  }]
}

export function snapshotRecords() {
  const processColumns = [
    "ts", "pid", "comm", "cmdline", "ppid", "uid", "euid", "gid", "egid", "num_threads", "tty", "exit_signal",
    "state", "starttime", "utime", "stime", "rundelay_ns", "blkdelay_ticks", "nvcsw", "nivcsw", "curcpu", "nice", "prio", "rtprio", "policy",
    "rmem_kb", "vmem_kb", "vswap_kb", "minflt", "majflt", "read_bytes", "write_bytes", "syscr", "syscw", "rchar", "wchar", "cancelled_write_bytes",
    "user", "effective_user",
  ]
  const columns = [
    "ts", "pid", "leader_pid", "datid", "datname", "usename", "application_name", "client_addr", "backend_type",
    "state", "wait_event_type", "wait_event", "query", "query_id", "backend_xid_age", "backend_xmin_age",
    "backend_start", "xact_start", "query_start", "state_change",
  ]
  const processValues = (pid, index) => [
    String(AT), pid, pid === 2_686_712 ? "postgres" : `worker-${index}`, pid === 2_686_712 ? "postgres: artifact_db artifact_role 192.0.2.72" : null,
    pid === 2_686_712 ? 2_686_800 : 1, pid === 2_686_712 ? 26 : 1000, pid === 2_686_712 ? 27 : 1000, 1000, 1000, 2 + index % 4, 0, 17, index % 3 === 0 ? 82 : 83,
    String(Date.UTC(2022, 5, 16, 4, 30, index % 60) * 1_000),
    1000 + index, 300 + index, 5_000_000 + index, 12 + index, 50 + index, 3 + index, index % 8, -5, 15, 0, 0,
    1024 + index, 4096 + index, index % 3, 20 + index, 2 + index, 4096 + index, 8192 + index, 4 + index, 5 + index, 16_384 + index, 32_768 + index, 0,
    pid === 2_686_712 ? "postgres" : "app", pid === 2_686_712 ? "postgres-worker" : "app",
  ]
  return [
    layout("1100001", "os_process", processColumns),
    ...Array.from({ length: 80 }, (_, index) => {
      const pid = index === 27 ? 2_686_712 : 2_686_800 + index
      return row("1100001", String(index), processValues(pid, index), AT)
    }),
    {
      record: "layout", rates: [],
      layout: { type_id: "1001004", logical_name: "pg_stat_activity", columns: columns.map((name) => ({ name })) },
    },
    {
      record: "row", segment_id: SEGMENT, type_id: "1001004", ordinal: "73", timestamp: String(AT),
      values: [
        String(AT), 4242, null, 20, "operators", "kronika", "artifact-test", "127.0.0.1", "client backend",
        "active", null, null, "select artifact_wire_contract", "991", null, "7",
        String(AT - 60_000_000), String(AT - 30_000_000), String(AT - 5_000_000), String(AT - 1_000_000),
      ],
    },
    {
      record: "row", segment_id: SEGMENT, type_id: "1001004", ordinal: "74", timestamp: String(AT - 2_000_000),
      values: [
        String(AT - 2_000_000), 2_686_712, null, 21, "artifact_db", "artifact_role", "offset-activity", "192.0.2.72", "client backend",
        "active", "IO", "DataFileRead", "select activity_for_2686712", "992", "3", "8",
        String(AT - 120_000_000), String(AT - 45_000_000), String(AT - 7_000_000), String(AT - 2_500_000),
      ],
    },
  ]
}

export function processReviewTimelineRecords() {
  return snapshotTargetTimelineRecords().map((record) => record.record !== "finished_segment"
    ? record
    : {
        ...record,
        sections: [...record.sections, {
          logical_name: "instance_metadata", physical_name: "instance_metadata", type_id: "1000001",
          implementation: "linux", source_family: "system", rows: "1", bytes: "64",
        }],
      })
}

export function snapshotRecordsAt(timestamp) {
  const records = snapshotRecords()
  const columns = new Map(records
    .filter((record) => record.record === "layout")
    .map((record) => [record.layout.type_id, record.layout.columns.map(({ name }) => name)]))
  return records.map((record) => {
    if (record.record !== "row") return record
    const names = columns.get(record.type_id) ?? []
    const ts = names.indexOf("ts")
    return {
      ...record,
      timestamp: String(timestamp),
      values: ts < 0 ? record.values : record.values.map((value, index) => index === ts ? String(timestamp) : value),
    }
  })
}

export function processSnapshotRecordsAt(timestamp) {
  return snapshotRecordsAt(timestamp).filter((record) => (record.record === "layout" ? record.layout.type_id : record.type_id) === "1100001")
}

export function instanceMetadataRecords(timestamp, ticksPerSecond = 100) {
  return [
    layout("1000001", "instance_metadata", ["ts", "postgresql_interval_seconds", "clock_ticks_per_sec", "environment"]),
    row("1000001", "metadata", [String(timestamp), 30, ticksPerSecond, 1], timestamp),
  ]
}

export function processHistoryRecords(url) {
  const fields = url.searchParams.getAll("field")
  const records = snapshotRecords()
  const sourceLayout = records.find((record) => record.record === "layout" && record.layout.type_id === "1100001")
  const sourceRow = records.find((record) => record.record === "row" && record.type_id === "1100001")
  const sourceFields = sourceLayout.layout.columns.map(({ name }) => name)
  const source = Object.fromEntries(sourceFields.map((field, index) => [field, sourceRow.values[index]]))
  const counterStep = {
    blkdelay_ticks: 7, cancelled_write_bytes: 512, majflt: 2, minflt: 19, nivcsw: 4, nvcsw: 13,
    rchar: 4096, read_bytes: 2048, rundelay_ns: 900_000, stime: 80, syscr: 5, syscw: 6,
    utime: 170, wchar: 8192, write_bytes: 3072,
  }
  return [
    { record: "series_segment", segment: { id: SEGMENT } },
    layout("1100001", "os_process", fields),
    ...[BEFORE_AT, AT, AFTER_AT].map((timestamp, index) => row(
      "1100001",
      `history-${index}`,
      fields.map((field) => {
        if (field === "pid") return Number(url.searchParams.get("where.pid") ?? source.pid)
        const base = source[field]
        const step = counterStep[field]
        return step === undefined || typeof base !== "number" ? base ?? null : base + step * index
      }),
      timestamp,
    )),
  ]
}

export function progressVacuumRecords() {
  const columns = [
    "ts", "pid", "datid", "datname", "relid", "schemaname", "relname", "is_autovacuum", "phase", "heap_blks_total",
    "heap_blks_scanned", "heap_blks_vacuumed", "index_vacuum_count", "max_dead_tuple_bytes", "dead_tuple_bytes",
    "num_dead_item_ids", "indexes_total", "indexes_processed", "delay_time",
  ]
  return [layout("1012006", "pg_stat_progress_vacuum", columns), row("1012006", "1", [
    String(AT), 4343, 20, "operators", 73, "public", "bulk_events", true, "vacuuming heap", 8000, 3200, 1200, 1, 67_108_864, 4_194_304, 2400, 5, 2, 17.5,
  ], AT)]
}

// Mirrors the server's real rule (query.rs output_names): an empty `field`
// list answers with every column the segment's own layout defines, not a
// fixed union across every PG-version shape. VacuumView relies on exactly
// this — asking by name for a column an older layout never defines is a
// hard error server-side, not a null fill, so the hour fetch must omit the
// field list entirely.
const VACUUM_V3_COLUMNS = [
  "ts", "pid", "datid", "datname", "relid", "schemaname", "relname", "is_autovacuum", "phase", "heap_blks_total",
  "heap_blks_scanned", "heap_blks_vacuumed", "index_vacuum_count", "max_dead_tuple_bytes", "dead_tuple_bytes",
  "num_dead_item_ids", "indexes_total", "indexes_processed", "delay_time",
]

export function vacuumHourRecords(url) {
  const requested = url.searchParams.getAll("field")
  if (requested.some((field) => !VACUUM_V3_COLUMNS.includes(field))) {
    return [{ record: "error", error: "bad_parameter" }]
  }
  const columns = requested.length > 0 ? requested : VACUUM_V3_COLUMNS.filter((field) => field !== "ts")
  const sample = {
    datid: 20, datname: "operators", dead_tuple_bytes: 4_194_304, delay_time: 17.5, heap_blks_scanned: 3200,
    heap_blks_total: 8000, heap_blks_vacuumed: 1200, index_vacuum_count: 1, indexes_processed: 2, indexes_total: 5,
    is_autovacuum: true, max_dead_tuple_bytes: 67_108_864, num_dead_item_ids: 2400, phase: "vacuuming heap", pid: 4343,
    relid: 73, relname: "bulk_events", schemaname: "public",
  }
  return [
    { record: "series_segment", segment: { id: SEGMENT } },
    layout("1012006", "pg_stat_progress_vacuum", columns),
    row("1012006", "1", columns.map((field) => sample[field] ?? null), AT),
  ]
}

export function activityHistoryRecords(url) {
  const fields = url.searchParams.getAll("field")
  const samples = [
    { pid: 4242, query_start: String(BEFORE_AT - 5_000_000), state: "active", timestamp: BEFORE_AT, xact_start: String(BEFORE_AT - 12_000_000) },
    { pid: 4242, query_start: String(AT - 5_000_000), state: "active", timestamp: AT, xact_start: String(AT - 30_000_000) },
  ]
  return [
    { record: "series_segment", segment: { id: SEGMENT } },
    layout("1001004", "pg_stat_activity", fields),
    ...samples.map((sample, index) => row("1001004", String(70 + index), fields.map((field) => sample[field] ?? null), sample.timestamp)),
  ]
}

export function statementRecords(page, eligible = 1, hasMore = false, rowCount = eligible) {
  const columns = ["ts", "queryid", "userid", "dbid", "toplevel", "datname", "usename", "query", "calls", "rows", "total_exec_time"]
  return [
    {
      record: "layout", rates: ["calls", "rows", "total_exec_time"],
      layout: { type_id: "1002003", logical_name: "pg_stat_statements", columns: columns.map((name) => ({ name })) },
    },
    ...Array.from({ length: rowCount }, (_, index) => ({
      record: "row", segment_id: SEGMENT, type_id: "1002003", ordinal: String(91 + index), timestamp: String(AT),
      values: [String(AT), String(9_007_199_254_740_991n - BigInt(index)), 10, 20, true, "operators", "reporter", index === 0 ? "select artifact_exact_context" : `select artifact_page_${index}`, 2 + index, 1, 7.5 + index],
    })),
    ...(page ? [{
      record: "snapshot_page", logical_name: "pg_stat_statements", eligible: String(eligible), returned: String(rowCount),
      has_more: hasMore, truncated: hasMore, next_cursor: hasMore ? "next-statement-page" : null, page_size: 200,
      order_by: ["total_exec_time", "calls"], order_direction: "desc", from: String(AT - 5_000_000), to: String(AT),
    }] : []),
  ]
}

export const VADV_TEXT_PLAN = [
  "Merge Join  (cost=0.85..81.42 rows=12 width=64)",
  "  Merge Cond: (orders.customer_id = customers.id)",
  "  ->  Seq Scan on orders  (cost=0.00..20.00 rows=400 width=32)",
  "        Filter: (status = 'open'::text)",
  "  ->  Index Scan using customers_pkey on customers  (cost=0.42..8.44 rows=1 width=32)",
  "        Index Cond: (id > 0)",
].join("\n")

export const INLINE_QUERY_PRIMARY = [
  "  SELECT jobs.id, jobs.payload",
  "  FROM jobs",
  "  WHERE jobs.state = 'ready'",
  ...Array.from({ length: 70 }, (_, index) => `    AND jobs.partition_${index} = ${index}`),
  "  ORDER BY jobs.created_at",
].join("\n")
export function planRecords() {
  const columns = ["ts", "userid", "dbid", "queryid", "planid", "queryid_stat_statements", "datname", "usename", "plan", "calls", "total_time", "rows"]
  return [
    { record: "layout", rates: ["calls", "total_time", "rows"], layout: { type_id: "1004001", logical_name: "pg_store_plans", columns: columns.map((name) => ({ name })) } },
    { record: "row", segment_id: SEGMENT, type_id: "1004001", ordinal: "201", timestamp: String(AT), values: [String(AT), 10, 20, 0, 77, 42, "operators", "reporter", VADV_TEXT_PLAN, 3, 12, 4] },
    { record: "snapshot_page", logical_name: "pg_store_plans", eligible: "1", returned: "1", has_more: false, truncated: false, next_cursor: null, page_size: 200, order_by: ["total_time", "calls"], order_direction: "desc", from: String(AT - 5_000_000), to: String(AT) },
  ]
}

export function planStatementRecords() {
  return statementRecords(true).map((record) => record.record !== "row" ? record : {
    ...record,
    values: record.values.map((stored, index) => index === 1 ? "42" : index === 7 ? "select from plan_navigation" : stored),
  })
}

export function inlinePlanQueryRecords() {
  const columns = ["query"]
  return [
    { record: "layout", layout: { type_id: "1002003", logical_name: "pg_stat_statements", columns: columns.map((name) => ({ name })) } },
    { record: "row", segment_id: SEGMENT, type_id: "1002003", ordinal: "301", timestamp: String(AT), values: [INLINE_QUERY_PRIMARY] },
    { record: "snapshot_page", logical_name: "pg_stat_statements", eligible: "1", returned: "1", has_more: false, truncated: false, next_cursor: null, page_size: 1, order_by: [], order_direction: "desc", from: null, to: String(AT) },
  ]
}

export function emptyPlanQueryRecords() {
  return [{
    record: "snapshot_page", logical_name: "pg_stat_statements", eligible: "0", returned: "0", has_more: false,
    truncated: false, next_cursor: null, page_size: 1, order_by: [], order_direction: "desc", from: null, to: null,
  }]
}

export function targetedActivityRecords(query, timestamp) {
  return snapshotRecords().map((record) => record.record !== "row"
    ? record
    : {
        ...record,
        timestamp: String(timestamp),
        values: record.values.map((value, index) => index === 0 ? String(timestamp) : index === 12 ? query : value),
      })
}

export function targetedStatementRecords(query, eligible) {
  return statementRecords(true, eligible, false, 1).map((record) => record.record === "row"
    ? { ...record, values: record.values.map((value, index) => index === 7 ? query : value) }
    : record)
}

export function targetedRelationRecords(url, label, eligible) {
  return relationRecords(url, "single").map((record) => {
    if (record.record === "snapshot_page") return { ...record, eligible: String(eligible) }
    if (record.record !== "relation") return record
    const key = record.group === "database"
      ? { ...record.key, datname: label }
      : record.group === "schema"
        ? { ...record.key, schemaname: label }
        : record.group === "tablespace"
          ? record.key
        : { ...record.key, relname: label }
    return record.group === "tablespace" ? { ...record, key, values: { ...record.values, tablespace: label } } : { ...record, key }
  })
}

export function answerSnapshotNeighbor(url, response) {
  const at = Number(url.searchParams.get("at"))
  const next = url.searchParams.get("direction") === "next"
  const candidates = [BEFORE_AT, AT, AFTER_AT].filter((timestamp) => next ? timestamp - at >= 1_000_000 : at - timestamp >= 1_000_000)
  const chosen = candidates.length === 0 ? null : next ? Math.min(...candidates) : Math.max(...candidates)
  response.setHeader("Cache-Control", "private,no-store")
  return ndjson(response, [{ record: "snapshot_neighbor", at: chosen === null ? null : String(chosen), segment_id: chosen === null ? null : SEGMENT }])
}

export function answerProcessHeatmap(url, response) {
  const from = Number(url.searchParams.get("from") ?? "0")
  const to = Number(url.searchParams.get("to") ?? "0")
  const columns = Number(url.searchParams.get("columns") ?? "60")
  const span = to - from + 1
  const intervals = Array.from({ length: columns }, (_at, index) => ({ start: String(from + Math.floor((index * span) / columns)), end: String(from + Math.floor(((index + 1) * span) / columns) - 1) }))
  const cells = Array.from({ length: columns }, () => null)
  response.setHeader("Cache-Control", "private,no-store")
  return ndjson(response, [
    { record: "heatmap", from: String(from), to: String(to), section: "os_process", fields: url.searchParams.getAll("field"), class: "cumulative", summary: "sum", labels: ["comm"], intervals },
    { record: "heatmap_row", type_id: "1100001", identity: ["worker"], cells, bands: { total: cells } },
  ])
}

export function answerHeatmap(url, response) {
  assert.equal(url.searchParams.has("label"), false)
  const from = Number(url.searchParams.get("from") ?? "0")
  const to = Number(url.searchParams.get("to") ?? "0")
  const columns = Number(url.searchParams.get("columns") ?? "60")
  const section = url.searchParams.get("section") ?? ""
  const labels = {
    pg_stat_database: ["datname"],
    pg_stat_statements: ["datname", "usename"],
    pg_stat_user_indexes: ["datname", "schemaname", "relname", "indexrelname"],
    pg_stat_user_tables: ["datname", "schemaname", "relname"],
    pg_store_plans: ["datname", "usename"],
  }[section] ?? []
  const labelValues = labels.map(() => "demo")
  const span = to - from + 1
  const intervals = Array.from({ length: columns }, (_at, index) => ({
    start: String(from + Math.floor((index * span) / columns)),
    end: String(from + Math.floor(((index + 1) * span) / columns) - 1),
  }))
  const cells = Array.from({ length: columns }, (_at, index) => index < 3 ? (index + 1) * 0.5 : null)
  const identities = section === "pg_store_plans"
    ? [
        { identity: ["10", "20", "42", "77", "42"], total: 120, typeId: "1004001" },
        { identity: ["10", "20", "43", "78", "43"], total: 60, typeId: "1004001" },
      ]
    : [
        { identity: ["101", "10", "5", "true"], total: 120, typeId: "1002006" },
        { identity: ["102", "10", "5", "true"], total: 60, typeId: "1002006" },
      ]
  // Only Statements rankings may be scoped; the workload scope drops the collector's own query id 102.
  const scope = url.searchParams.get("scope")
  assert.ok(scope === null || (scope === "workload" && section === "pg_stat_statements"), `${section} ${scope}`)
  const ranked = scope === "workload" ? identities.filter(({ identity }) => identity[0] !== "102") : identities
  return ndjson(response, [
    {
      record: "heatmap", from: String(from), to: String(to), section,
      fields: url.searchParams.getAll("field"), class: "cumulative", summary: "sum", labels,
      top: ranked.length, entity_count: ranked.length + 1, others_count: 1, out_of_order: "0", intervals,
    },
    ...ranked.map(({ identity, total, typeId }) => ({ record: "heatmap_row", type_id: typeId, identity, labels: labelValues, total, cells })),
    { record: "heatmap_band", band: "totals", total: 200, cells },
    { record: "heatmap_band", band: "others", total: 20, cells },
  ])
}
