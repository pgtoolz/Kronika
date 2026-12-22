import { registry } from "kronika:registry"
import type { DataRow, HourData, SectionRequest } from "./api"
import type { EntityColumn } from "./entity-table"
import { asNumber, snapshot, value, type Locale } from "./model"
import type { ChartPoint } from "./series-chart"
import {
  cgroupCpuPoints,
  cgroupOtherCpuPoints,
  counterRatioPoints,
  differencePoints,
  exactCounterRatePoints,
  exactDeltaPoints,
  gaugePercentPoints,
  INVENTORY_METRIC_IDS,
  latencyPoints,
  metricClass,
  normalizedMetricLanes,
  uniqueStrings,
} from "./system-values"
import type { RecordedSeries } from "./uplot-chart"
import type { LedgerKey, UseResourceKey } from "./use-table"

export interface MetricSpec {
  readonly id: string
  readonly group: SystemGroup
  readonly label: string
  readonly help: string
  readonly section?: string
  readonly field?: string
  readonly derive?:
    | "cpu_user"
    | "cpu_system"
    | "cpu_irq"
    | "cpu_iowait"
    | "cpu_steal"
    | "cpu_idle"
    | "cpu_used_cores"
    | "cpu_capacity"
    | "cpu_actual_frequency"
    | "cpu_scaling_frequency"
    | "mem_file_cache"
    | "mem_other"
    | "filesystem_free_min"
    | "device_busy"
    | "device_average_queue"
    | "device_count"
    | "device_active_io"
    | "filesystem_count"
    | "interface_count"
    | "network_rx"
    | "network_tx"
    | "network_errors"
    | "network_drops"
  readonly series?: string
  readonly resource?: number
  readonly unit: string
  readonly useOnly?: boolean
}

export interface SystemEntityColumn extends EntityColumn {
  readonly chartable?: boolean
  readonly detailOnly?: boolean
  readonly historyFields?: readonly string[]
  readonly points?: (rows: readonly DataRow[]) => readonly ChartPoint[]
}

export interface RegistryColumn {
  readonly class: "cumulative" | "gauge" | "label" | "timestamp"
  readonly name: string
  readonly type: string
  readonly unit: string | null
}

export function metricChartUnit(spec: MetricSpec, locale: Locale): string {
  if (spec.unit === "%") return "%"
  if (spec.unit === " KiB") return "B"
  if (spec.unit === " cores") return "cores"
  if (spec.unit === " MHz") return "MHz"
  if (spec.unit === " B") return ""
  if (["mem_swap", "net_drop", "network_errors", "network_drops"].includes(spec.id)) return locale === "ru" ? "1/с" : "1/s"
  if (metricClass(spec) === "cumulative") return locale === "ru" ? "1/с" : "1/s"
  return locale === "ru" ? "количество" : "count"
}

export interface MetricHistoryRequest {
  readonly fields: readonly string[]
  readonly section: string
  readonly where: Readonly<Record<string, string>>
}

export interface EntityHistoryRequest extends MetricHistoryRequest {
  readonly key: string
  readonly typeId: string
}

export const SYSTEM_METRICS: readonly MetricSpec[] = [
  laneMetric("cpu_busy", "cpu", "system.metric.cpu_busy", "%"),
  exactLaneMetric("cpu_stall", "cpu", "use.lane.cpu_stall", "lane.cpu_stall.help", "%"),
  derivedMetric("cpu_used_cores", "cpu", "system.metric.cpu_used_cores", "cpu_used_cores", "cpu_used_cores", " cores"),
  derivedMetric("cpu_capacity", "cpu", "system.metric.cpu_capacity", "cpu_capacity", "cpu_capacity", " cores"),
  derivedMetric("cpu_actual_frequency", "cpu", "system.metric.cpu_actual_frequency", "cpu_actual_frequency", "cpu_actual_frequency", " MHz"),
  derivedMetric("cpu_scaling_frequency", "cpu", "system.metric.cpu_scaling_frequency", "cpu_scaling_frequency", "cpu_scaling_frequency", " MHz"),
  derivedMetric("cpu_user", "cpu", "system.metric.cpu_user", "cpu_user", "cpu_user", "%"),
  derivedMetric("cpu_system", "cpu", "system.metric.cpu_system", "cpu_system", "cpu_system", "%"),
  derivedMetric("cpu_irq", "cpu", "system.metric.cpu_irq", "cpu_irq", "cpu_irq", "%"),
  derivedMetric("cpu_iowait", "cpu", "system.metric.cpu_iowait", "cpu_iowait", "cpu_iowait", "%"),
  derivedMetric("cpu_steal", "cpu", "system.metric.cpu_steal", "cpu_steal", "cpu_steal", "%"),
  derivedMetric("cpu_idle", "cpu", "system.metric.cpu_idle", "cpu_idle", "cpu_idle", "%"),
  metric("procs_running", "cpu", "system.metric.procs_running", "os_stat", "procs_running", ""),
  metric("procs_blocked", "cpu", "system.metric.procs_blocked", "os_stat", "procs_blocked", ""),
  metric("context_switches", "cpu", "system.metric.context_switches", "os_stat", "ctxt", ""),
  metric("load1", "cpu", "system.metric.load1", "os_loadavg", "load1", ""),
  metric("load5", "cpu", "system.metric.load5", "os_loadavg", "load5", ""),
  metric("load15", "cpu", "system.metric.load15", "os_loadavg", "load15", ""),
  metric("runnable", "cpu", "system.metric.runnable", "os_loadavg", "running", ""),
  metric("tasks", "cpu", "system.metric.tasks", "os_loadavg", "total", ""),
  exactLaneMetric("memory", "memory", "use.lane.memory", "lane.memory.help", "%"),
  exactLaneMetric("mem_swap", "memory", "use.lane.mem_swap", "use.lane.mem_swap.help", ""),
  metric("mem_available", "memory", "system.metric.mem_available", "os_meminfo", "mem_available", " KiB"),
  metric("mem_total", "memory", "system.metric.mem_total", "os_meminfo", "mem_total", " KiB"),
  metric("mem_anon", "memory", "system.metric.mem_anon", "os_meminfo", "anon_pages", " KiB"),
  derivedMetric("mem_file_cache", "memory", "system.metric.mem_file_cache", "mem_file_cache", "mem_file_cache", " KiB"),
  metric("mem_s_reclaimable", "memory", "system.metric.mem_s_reclaimable", "os_meminfo", "s_reclaimable", " KiB"),
  metric("mem_s_unreclaim", "memory", "system.metric.mem_s_unreclaim", "os_meminfo", "s_unreclaim", " KiB"),
  metric("mem_free", "memory", "system.metric.mem_free", "os_meminfo", "mem_free", " KiB"),
  derivedMetric("mem_other", "memory", "system.metric.mem_other", "mem_other", "mem_other", " KiB"),
  metric("swap_free", "memory", "system.metric.swap_free", "os_meminfo", "swap_free", " KiB"),
  metric("swap_total", "memory", "system.metric.swap_total", "os_meminfo", "swap_total", " KiB"),
  seriesSectionMetric("oom_kill", "memory", "system.metric.oom_kill", "os_oom_kills", "os_vmstat", "oom_kill", ""),
  pressureMetric("cpu_pressure", "cpu", "system.metric.cpu_pressure", 0),
  pressureMetric("memory_pressure", "memory", "system.metric.memory_pressure", 1),
  pressureMetric("io_pressure", "storage", "system.metric.io_pressure", 2),
  exactLaneMetric("disk_busy", "storage", "use.lane.disk_busy", "use.lane.disk_busy.help", "%"),
  exactLaneMetric("disk_queue", "storage", "use.lane.disk_queue", "use.lane.disk_queue.help", ""),
  derivedMetric("device_busy", "storage", "system.metric.device_busy", "os_device_busy", "device_busy", "%"),
  derivedMetric("device_average_queue", "storage", "system.metric.device_average_queue", "os_device_average_queue", "device_average_queue", ""),
  derivedMetric("filesystem_free_min", "storage", "system.metric.filesystem_free_min", "os_min_filesystem_free_percent", "filesystem_free_min", "%"),
  derivedMetric("device_count", "storage", "system.metric.device_count", "os_device_count", "device_count", ""),
  derivedMetric("device_active_io", "storage", "system.metric.device_active_io", "os_device_active_io", "device_active_io", ""),
  derivedMetric("filesystem_count", "storage", "system.metric.filesystem_count", "os_filesystem_count", "filesystem_count", ""),
  derivedMetric("interface_count", "network", "system.metric.interface_count", "os_interface_count", "interface_count", ""),
  derivedMetric("network_rx", "network", "system.metric.network_rx", "os_network_rx", "network_rx", " B"),
  derivedMetric("network_tx", "network", "system.metric.network_tx", "os_network_tx", "network_tx", " B"),
  exactLaneMetric("net_drop", "network", "use.lane.net_drop", "use.lane.net_drop.help", ""),
  derivedMetric("network_errors", "network", "system.metric.network_errors", "os_network_errors", "network_errors", ""),
  derivedMetric("network_drops", "network", "system.metric.network_drops", "os_network_drops", "network_drops", ""),
]

const CPU_FIELDS = ["cpu_id", "scope", "user", "nice", "system", "idle", "iowait", "irq", "softirq", "steal"] as const
export const MEMORY_FIELDS = ["mem_total", "mem_available", "mem_free", "cached", "buffers", "anon_pages", "s_reclaimable", "s_unreclaim"] as const
export const CPU_BREAKDOWN_IDS = ["cpu_used_cores", "cpu_capacity", "cpu_user", "cpu_system", "cpu_irq", "cpu_iowait", "cpu_steal", "cpu_idle"] as const
export const CPU_SHARE_BREAKDOWN_IDS = ["cpu_user", "cpu_system", "cpu_irq", "cpu_iowait", "cpu_steal", "cpu_idle"] as const
export const MEMORY_BREAKDOWN_IDS = ["mem_total", "mem_available", "mem_anon", "mem_file_cache", "mem_s_reclaimable", "mem_s_unreclaim", "mem_free", "mem_other"] as const
export const BREAKDOWN_COLORS: readonly RecordedSeries["color"][] = ["cyan", "amber", "green", "violet", "red", "blue", "gray", "rose"]

export const MOUNT_PAIR_COLUMN: SystemEntityColumn = { ...bytes("free_bytes"), historyFields: ["free_bytes", "total_bytes"] }
export const MOUNT_INODE_PAIR_COLUMN: SystemEntityColumn = { ...number("available_inodes"), historyFields: ["available_inodes", "total_inodes"] }

export function sectionEntities(section: string, mode: HostMode | null): readonly string[] {
  if (section === "cpu") return []
  if (section === "storage") {
    if (mode === "filesystems") return ["os_mountinfo"]
    if (mode === "topology") return []
    return ["os_diskstats"]
  }
  if (section === "network") return ["os_netdev"]
  return []
}

export const DERIVE_INPUTS: Readonly<Record<NonNullable<MetricSpec["derive"]>, readonly [string, readonly string[]]>> = {
  cpu_user: ["os_cpu", CPU_FIELDS],
  cpu_system: ["os_cpu", CPU_FIELDS],
  cpu_irq: ["os_cpu", CPU_FIELDS],
  cpu_iowait: ["os_cpu", CPU_FIELDS],
  cpu_steal: ["os_cpu", CPU_FIELDS],
  cpu_idle: ["os_cpu", CPU_FIELDS],
  cpu_used_cores: ["os_cpu", CPU_FIELDS],
  cpu_capacity: ["os_cpu", CPU_FIELDS],
  cpu_actual_frequency: ["os_cpufreq", ["policy_id", "actual_source", "actual_frequency_hz", "online_cpus"]],
  cpu_scaling_frequency: ["os_cpufreq", ["policy_id", "scaling_cur_freq_hz", "online_cpus"]],
  mem_file_cache: ["os_meminfo", ["cached", "buffers"]],
  mem_other: ["os_meminfo", ["mem_total", "mem_free", "cached", "buffers", "anon_pages", "s_reclaimable", "s_unreclaim"]],
  filesystem_free_min: ["os_mountinfo", ["total_bytes", "free_bytes"]],
  device_busy: ["os_diskstats", ["io_time_ms", "device"]],
  device_average_queue: ["os_diskstats", ["io_weighted_time_ms", "device"]],
  device_count: ["os_diskstats", []],
  device_active_io: ["os_diskstats", ["io_in_progress"]],
  filesystem_count: ["os_mountinfo", []],
  interface_count: ["os_netdev", []],
  network_rx: ["os_netdev", ["rx_bytes"]],
  network_tx: ["os_netdev", ["tx_bytes"]],
  network_errors: ["os_netdev", ["rx_errs", "tx_errs"]],
  network_drops: ["os_netdev", ["rx_drop", "tx_drop"]],
}

export const RESOURCE_GROUP: Partial<Readonly<Record<UseResourceKey, MetricSpec["group"]>>> = {
  cpu: "cpu",
  memory: "memory",
  disk: "storage",
  network: "network",
}
export type SystemGroup = "cpu" | "memory" | "storage" | "network"
export type HostMode = "topology" | "io" | "filesystems" | "cpu" | "memory" | "tasks"

export const LEDGER_SECTION: Readonly<Record<LedgerKey, string>> = {
  cpu: "cpu",
  memory: "memory",
  disk: "storage",
  network: "network",
  cgroup_cpu: "os_cgroup_cpu",
  cgroup_memory: "os_cgroup_memory",
  cgroup_io: "os_cgroup_io",
  cgroup_pids: "os_cgroup_pids",
}
export const CONTAINER_KEYS: readonly UseResourceKey[] = ["cgroup_cpu", "cgroup_memory", "cgroup_io", "cgroup_pids"]
export const LEDGER_MODES: Partial<Readonly<Record<LedgerKey, readonly HostMode[]>>> = {
  cpu: ["topology"],
  disk: ["io", "filesystems", "topology"],
}
export const LEDGER_DEFAULT_MODE: Partial<Readonly<Record<LedgerKey, HostMode>>> = {
  disk: "io",
}

export const RESOURCE_LANE: Partial<Readonly<Record<UseResourceKey, string>>> = {
  cpu: "cpu_busy",
  memory: "memory",
  disk: "disk_busy",
  network: "network_rx",
}
const EXACT_TIMELINE_METRIC_LANES: ReadonlySet<string> = new Set(["cpu_busy", "cpu_stall", "memory", "disk_busy"])

export function resourceSelection(available: readonly { readonly points: readonly ChartPoint[]; readonly spec: MetricSpec }[], resource: UseResourceKey): string | null {
  const lane = RESOURCE_LANE[resource]
  const target = available.find(({ spec }) => spec.id === lane)
    ?? available.find(({ spec }) => spec.group === RESOURCE_GROUP[resource] && !INVENTORY_METRIC_IDS.has(spec.id))
  return target?.spec.id ?? null
}

export function metricResource(spec: MetricSpec): UseResourceKey | null {
  return (Object.keys(RESOURCE_GROUP) as UseResourceKey[]).find((key) => RESOURCE_GROUP[key] === spec.group) ?? null
}

export function hostTimelineLane(metric: string | null, environment: "container" | "machine" | null): string {
  const spec = SYSTEM_METRICS.find((candidate) => candidate.id === metric)
  return environment === "container" || spec === undefined ? "health" : metricLane(spec)
}

export function metricLane(spec: MetricSpec): string {
  return normalizedMetricLanes(spec).map(([lane]) => lane).find((lane) => EXACT_TIMELINE_METRIC_LANES.has(lane)) ?? "health"
}

export const SYSTEM_ENTITIES: readonly {
  readonly section: string
  readonly label: string
  readonly columns: readonly SystemEntityColumn[]
}[] = [
  {
    section: "os_diskstats", label: "system.entities.devices",
    columns: [
      machineText("device", 150, true), virtualText("device_id", ["major", "minor"]), rateNumber("reads"), rateNumber("writes"),
      derivedRateBytes("read_bytes", ["read_sectors"], (rows) => exactCounterRatePoints(rows, "read_sectors", 512)),
      derivedRateBytes("write_bytes", ["write_sectors"], (rows) => exactCounterRatePoints(rows, "write_sectors", 512)),
      latency("read_latency_ms", "reads", "read_time_ms"), latency("write_latency_ms", "writes", "write_time_ms"),
      derivedPercent("device_busy", ["io_time_ms"], (rows) => exactCounterRatePoints(rows, "io_time_ms", 0.1)),
      derivedNumber("average_queue", ["io_weighted_time_ms"], (rows) => exactCounterRatePoints(rows, "io_weighted_time_ms", 0.001)),
      number("io_in_progress"),
      { ...virtualText("disk_mounts", ["major", "minor"]), detailOnly: true },
      { ...virtualText("disk_links", ["major", "minor"]), detailOnly: true },
    ],
  },
  {
    section: "os_cgroup_cpu", label: "system.entities.cgroup_cpu",
    columns: [
      machineText("cgroup_path", 240, true),
      derivedCores("cgroup_used_cores", ["usage_usec"], (rows) => cgroupCpuPoints(rows, "usage_usec")),
      derivedCores("cgroup_user_cores", ["user_usec"], (rows) => cgroupCpuPoints(rows, "user_usec")),
      derivedCores("cgroup_system_cores", ["system_usec"], (rows) => cgroupCpuPoints(rows, "system_usec")),
      derivedCores("cgroup_other_cores", ["usage_usec", "user_usec", "system_usec"], cgroupOtherCpuPoints),
      nonChartCores("cgroup_capacity", []), nonChartCores("cgroup_quota", ["quota_usec", "period_usec"]), nonChartNumber("cpuset_cpus", []),
    ],
  },
  {
    section: "os_cgroup_memory", label: "system.entities.cgroup_memory",
    columns: [
      machineText("cgroup_path", 240, true), bytes("current"), nonChartBytes("effective_memory_max", []), bytes("max"), bytes("anon"), bytes("file"), bytes("slab"),
      derivedBytes("kernel_other", ["kernel", "slab"], (rows) => differencePoints(rows, "kernel", ["slab"])),
      derivedBytes("memory_unclassified", ["current", "anon", "file", "kernel"], (rows) => differencePoints(rows, "current", ["anon", "file", "kernel"])),
    ],
  },
  {
    section: "os_cgroup_io", label: "system.entities.cgroup_io",
    columns: [
      machineText("cgroup_path", 240, true),
      { ...machineText("cgroup_device", 250, true), chartable: false, historyFields: ["major", "minor"] },
      virtualText("device_id", ["major", "minor"]),
      rateBytes("rbytes", 120), rateBytes("wbytes", 120), rateNumber("rios", 110), rateNumber("wios", 110),
      { ...machineText("cgroup_device_chain", 280), chartable: false, detailOnly: true, historyFields: ["major", "minor"] },
      { ...machineText("cgroup_mount_associations", 280), chartable: false, detailOnly: true, historyFields: ["major", "minor"] },
      { ...machineText("cgroup_lower_layers", 280), chartable: false, detailOnly: true, historyFields: ["major", "minor"] },
    ],
  },
  {
    section: "os_cgroup_pids", label: "system.entities.cgroup_tasks",
    columns: [machineText("cgroup_path", 240, true), physicalNumber("tasks_current", "current"), physicalNumber("tasks_max", "max")],
  },
  {
    section: "os_mountinfo", label: "system.entities.mounts",
    columns: [
      machineText("mount_point", 240, true), machineText("root", 160), machineText("source", 180), machineText("fstype", 120), virtualText("device_id", ["major", "minor"]),
      bytes("free_bytes"), derivedPercent("filesystem_available_percent", ["free_bytes", "total_bytes"], (rows) => gaugePercentPoints(rows, "free_bytes", "total_bytes")), bytes("total_bytes"),
      number("available_inodes"), derivedPercent("inode_available_percent", ["available_inodes", "total_inodes"], (rows) => gaugePercentPoints(rows, "available_inodes", "total_inodes")), number("total_inodes"), boolean("is_k8s_infra"),
    ],
  },
  {
    section: "os_netdev", label: "system.entities.network",
    columns: [machineText("iface", 150, true), rateBytes("rx_bytes"), rateBytes("tx_bytes"), rateNumber("rx_packets"), rateNumber("tx_packets"), rateNumber("rx_errs"), rateNumber("tx_errs"), rateNumber("rx_drop"), rateNumber("tx_drop"), nonChartNumber("speed_mbit", []), id("duplex")],
  },
  {
    section: "os_topology", label: "system.entities.topology",
    columns: [id("cpu_id", 90, true), id("socket_id"), id("core_id"), id("numa_node"), text("model_name", 300), number("mhz_max")]
      .map((column) => ({ ...column, chartable: false })),
  },
]

export const CGROUP_TABLE_SECTIONS = ["os_cgroup_v2_cpu", "os_cgroup_v2_memory", "os_cgroup_v2_io", "os_cgroup_v2_pids"] as const

export function cgroupTableSection(metric: string | null, availableSections?: readonly string[]): string | null {
  const resource = metric?.split(".")[0]
  if (resource === undefined || !["cgroup_cpu", "cgroup_memory", "cgroup_io", "cgroup_pids"].includes(resource)) return null
  const current = `os_cgroup_v2_${resource.slice(7)}`
  return availableSections === undefined || availableSections.includes(current) ? current : `os_cgroup_${resource.slice(7)}`
}

export function cgroupTableRequest(section: string): SectionRequest {
  return {
    section, pageSize: 200,
    defaultOrder: section.endsWith("cpu") ? ["usage_usec"] : section.endsWith("io") ? ["rbytes"] : ["current"],
    fallbackOrder: ["cgroup_path"],
    order: {
      tasks_current: ["current"], tasks_max: ["max"], cgroup_path: ["cgroup_path"], cgroup_used_cores: ["usage_usec"], cgroup_user_cores: ["user_usec"], cgroup_system_cores: ["system_usec"],
      cgroup_quota: ["derived.quota_cores"], cpuset_cpus: ["cpuset_cpus"], throttled_period_ratio: ["derived.throttled_period_ratio"],
      throttled_interval: ["derived.throttled_interval"], local_oom_kill_delta: ["derived.local_oom_kill_delta"], failure_max_delta: ["derived.failure_max_delta"],
      ...Object.fromEntries(["current", "max", "high", "local_oom_kill", "failure_max", "rbytes", "wbytes", "rios", "wios", "throttled_usec"].map((field) => [field, [field]])),
    },
  }
}

export const CGROUP_TABLE_COLUMNS: Readonly<Record<string, readonly SystemEntityColumn[]>> = {
  os_cgroup_v2_cpu: [
    machineText("cgroup_path", 240, true),
    derivedCores("cgroup_used_cores", ["usage_usec"], (rows) => cgroupCpuPoints(rows, "usage_usec")),
    nonChartCores("cgroup_quota", ["quota_usec", "period_usec"]), number("cpuset_cpus"),
    derivedPercent("throttled_period_ratio", ["nr_periods", "nr_throttled"], (rows) => counterRatioPoints(rows, "nr_throttled", "nr_periods")),
    derived("throttled_interval", "microseconds", ["throttled_usec"], (rows) => exactDeltaPoints(rows, ["throttled_usec"], ([delta]) => Number(delta))),
    ...[
      derivedCores("cgroup_user_cores", ["user_usec"], (rows) => cgroupCpuPoints(rows, "user_usec")),
      derivedCores("cgroup_system_cores", ["system_usec"], (rows) => cgroupCpuPoints(rows, "system_usec")),
      cgroupRateNumber("nr_periods"), cgroupRateNumber("nr_throttled"), number("quota_usec"), number("period_usec"),
      { ...systemColumn("throttled_usec", "microseconds", 145), rate: true, points: (rows: readonly DataRow[]) => exactCounterRatePoints(rows, "throttled_usec", 1) },
    ].map((column) => ({ ...column, detailOnly: true })),
  ],
  os_cgroup_v2_memory: [
    machineText("cgroup_path", 240, true), bytes("current"), bytes("max"), bytes("high"), derivedNumber("local_oom_kill_delta", ["local_oom_kill"], (rows) => exactDeltaPoints(rows, ["local_oom_kill"], ([delta]) => Number(delta))),
    { ...cgroupRateNumber("local_oom_kill"), detailOnly: true },
    ...["anon", "file", "kernel", "slab"].map((field) => ({ ...bytes(field), detailOnly: true })),
    ...["low_events", "high_events", "max_events", "oom_events", "oom_kill", "local_high_events", "local_max_events", "local_oom_events", "local_oom_group_kill"].map((field) => ({ ...cgroupRateNumber(field), detailOnly: true })),
  ],
  os_cgroup_v2_io: [machineText("cgroup_path", 240, true), virtualText("device_id", ["major", "minor"]), cgroupRateBytes("rbytes"), cgroupRateBytes("wbytes"), cgroupRateNumber("rios"), cgroupRateNumber("wios")],
  os_cgroup_v2_pids: [machineText("cgroup_path", 240, true), physicalNumber("tasks_current", "current"), physicalNumber("tasks_max", "max"), derivedNumber("failure_max_delta", ["failure_max"], (rows) => exactDeltaPoints(rows, ["failure_max"], ([delta]) => Number(delta))), { ...cgroupRateNumber("failure_max"), detailOnly: true }, { ...number("events_source"), chartable: false, detailOnly: true }],
}

function cgroupRateNumber(field: string): SystemEntityColumn {
  return { ...rateNumber(field), points: (rows) => exactCounterRatePoints(rows, field, 1) }
}

function cgroupRateBytes(field: string): SystemEntityColumn {
  return { ...rateBytes(field), points: (rows) => exactCounterRatePoints(rows, field, 1) }
}

function systemRequests(): readonly SectionRequest[] {
  const wanted = new Map<string, Set<string>>()
  const need = (section: string, fields: readonly string[]) => {
    const stored = wanted.get(section) ?? new Set<string>()
    for (const field of fields) stored.add(field)
    wanted.set(section, stored)
  }
  for (const spec of SYSTEM_METRICS) {
    if (spec.derive !== undefined) {
      const [section, fields] = DERIVE_INPUTS[spec.derive]
      need(section, fields)
    } else if (spec.section !== undefined && spec.field !== undefined) {
      need(spec.section, spec.resource === undefined ? [spec.field] : [spec.field, "resource"])
    }
  }
  for (const panel of SYSTEM_ENTITIES) need(panel.section, [
    ...panel.columns.flatMap((column) => column.historyFields ?? (typeof column.physicalField === "string"
      ? [column.physicalField]
      : column.physicalField === undefined ? [column.field] : Object.values(column.physicalField))),
    ...registry.filter((layout) => layout.logicalName === panel.section).flatMap((layout) => layout.identity),
  ])
  for (const section of ["os_cgroup_cpu", "os_cgroup_memory", "os_cgroup_io", "os_cgroup_pids"]) need(section, ["cgroup_path", "scope"])
  need("os_cgroup_context", [
    "cpu_path", "memory_path", "io_path", "cpuset_cpus", "effective_cpu_quota_usec",
    "effective_cpu_period_usec", "effective_memory_max", "cgroup_version", "scope",
  ])
  need("os_cgroup_memory", ["max_unlimited"])
  need("instance_metadata", ["environment"])
  need("os_cpufreq_policy", [
    "policy_id", "related_cpus", "scaling_driver", "actual_source",
    "cpuinfo_min_freq_hz", "cpuinfo_max_freq_hz", "scope",
  ])
  need("os_block_topology", ["major", "minor", "parent_major", "parent_minor", "scope"])
  return [...wanted].map(([section, fields]) => ({ section, fields: [...fields] }))
}

const ALL_SYSTEM_REQUESTS = systemRequests()
const CGROUP_SECTIONS = new Set(["os_cgroup_context", "os_cgroup_cpu", "os_cgroup_memory", "os_cgroup_io", "os_cgroup_pids"])

export const SYSTEM_REQUESTS = ALL_SYSTEM_REQUESTS.filter(({ section }) => !CGROUP_SECTIONS.has(section) || section === "os_cgroup_context")
export const SYSTEM_NAVIGATION_SECTIONS = uniqueStrings([
  ...SYSTEM_REQUESTS.map(({ section }) => section),
  ...CGROUP_TABLE_SECTIONS.flatMap((name) => [name, name.replace("_v2_", "_")]),
])

export function recordedEnvironment(data: Pick<HourData, "sections">, cursor: number): "machine" | "container" | null {
  const row = snapshot(data.sections.instance_metadata ?? [], cursor)[0]
  const environment = asNumber(value(row ?? null, "environment"))
  return environment === 0 ? "machine" : environment === 1 ? "container" : null
}

export const NO_TIMES: readonly number[] = []

function metric(id: string, group: MetricSpec["group"], label: string, section: string, field: string, unit: string): MetricSpec {
  return { id, group, label: `${label}.label`, help: `${label}.help`, section, field, unit }
}

function seriesSectionMetric(id: string, group: MetricSpec["group"], label: string, series: string, section: string, field: string, unit: string): MetricSpec {
  return { id, group, label: `${label}.label`, help: `${label}.help`, series, section, field, unit }
}

function derivedMetric(id: string, group: MetricSpec["group"], label: string, series: string, derive: NonNullable<MetricSpec["derive"]>, unit: string): MetricSpec {
  return { id, group, label: `${label}.label`, help: `${label}.help`, series, derive, unit }
}

function laneMetric(id: string, group: MetricSpec["group"], label: string, unit: string): MetricSpec {
  return { id, group, label: `${label}.label`, help: `${label}.help`, unit }
}

function exactLaneMetric(id: string, group: MetricSpec["group"], label: string, help: string, unit: string): MetricSpec {
  return { id, group, label, help, unit, useOnly: true }
}

function pressureMetric(id: string, group: SystemGroup, label: string, resource: number): MetricSpec {
  return { id, group, label: `${label}.label`, help: `${label}.help`, section: "os_psi", field: "some_avg10", resource, unit: "%" }
}
function systemColumn(field: string, kind: NonNullable<EntityColumn["kind"]>, width: number, sticky = false): SystemEntityColumn {
  const obvious = new Set(["device", "device_id", "cgroup_path", "mount_point", "root", "fstype", "source", "iface", "cpu_id", "model_name"])
  return { field, label: `system.field.${field}.label`, ...(obvious.has(field) ? {} : { help: `system.field.${field}.help` }), kind, width, sticky }
}
function text(field: string, width = 130, sticky = false): SystemEntityColumn { return systemColumn(field, "text", width, sticky) }
function machineText(field: string, width = 130, sticky = false): SystemEntityColumn { return { ...text(field, width, sticky), detailValueRole: "machine" } }
function virtualText(field: string, fields: readonly string[]): SystemEntityColumn { return { ...machineText(field, 90), chartable: false, historyFields: fields } }
function number(field: string, width = 126): SystemEntityColumn { return systemColumn(field, "number", width) }
function physicalNumber(field: string, physicalField: string, width = 126): SystemEntityColumn { return { ...number(field, width), physicalField } }
function id(field: string, width = 110, sticky = false): SystemEntityColumn { return systemColumn(field, "id", width, sticky) }
function bytes(field: string, width = 145): SystemEntityColumn { return systemColumn(field, "bytes", width) }
function boolean(field: string, width = 130): SystemEntityColumn { return systemColumn(field, "boolean", width) }
function rateColumn(column: SystemEntityColumn): SystemEntityColumn { return { ...column, rate: true } }
function rateNumber(field: string, width = 126): SystemEntityColumn { return rateColumn(number(field, width)) }
function rateBytes(field: string, width = 145): SystemEntityColumn { return rateColumn(bytes(field, width)) }
function derived(field: string, kind: NonNullable<EntityColumn["kind"]>, fields: readonly string[], points: (rows: readonly DataRow[]) => readonly ChartPoint[]): SystemEntityColumn {
  return { ...systemColumn(field, kind, 145), historyFields: fields, points }
}
function derivedNumber(field: string, fields: readonly string[], points: (rows: readonly DataRow[]) => readonly ChartPoint[]): SystemEntityColumn { return derived(field, "number", fields, points) }
function derivedCores(field: string, fields: readonly string[], points: (rows: readonly DataRow[]) => readonly ChartPoint[]): SystemEntityColumn { return derived(field, "cores", fields, points) }
function derivedBytes(field: string, fields: readonly string[], points: (rows: readonly DataRow[]) => readonly ChartPoint[]): SystemEntityColumn { return derived(field, "bytes", fields, points) }
function derivedRateBytes(field: string, fields: readonly string[], points: (rows: readonly DataRow[]) => readonly ChartPoint[]): SystemEntityColumn { return rateColumn(derivedBytes(field, fields, points)) }
function derivedPercent(field: string, fields: readonly string[], points: (rows: readonly DataRow[]) => readonly ChartPoint[]): SystemEntityColumn { return derived(field, "percent", fields, points) }
function latency(field: string, operations: string, duration: string): SystemEntityColumn { return derived(field, "milliseconds", [operations, duration], (rows) => latencyPoints(rows, operations, duration)) }
function nonChartNumber(field: string, fields: readonly string[]): SystemEntityColumn { return { ...number(field), chartable: false, historyFields: fields } }
function nonChartBytes(field: string, fields: readonly string[]): SystemEntityColumn { return { ...bytes(field), chartable: false, historyFields: fields } }
function nonChartCores(field: string, fields: readonly string[]): SystemEntityColumn { return { ...systemColumn(field, "cores", 145), chartable: false, historyFields: fields } }
