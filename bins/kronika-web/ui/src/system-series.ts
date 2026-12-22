import { registry } from "kronika:registry"
import type { Cell, DataRow, HourData } from "./api"
import { buildMetricSamples } from "./chart"
import type { Translate } from "./help"
import { asNumber, humanBytes, humanCores, humanPercent, measure, rawText, value, type Locale } from "./model"
import { readingAt, type ChartPoint } from "./series-chart"
import {
  BREAKDOWN_COLORS,
  cgroupTableSection,
  CPU_BREAKDOWN_IDS,
  CPU_SHARE_BREAKDOWN_IDS,
  DERIVE_INPUTS,
  MEMORY_BREAKDOWN_IDS,
  MEMORY_FIELDS,
  metricChartUnit,
  SYSTEM_METRICS,
  SYSTEM_NAVIGATION_SECTIONS,
  type MetricHistoryRequest,
  type MetricSpec,
} from "./system-catalog"
import {
  cumulativeRate,
  difference,
  exactCounterRatePoints,
  INVENTORY_METRIC_IDS,
  metricClass,
  normalizedMetricLanes,
  point,
  secondMetricLane,
  sectionRows,
  storedNumber,
  sumStored,
  uniqueStrings,
} from "./system-values"
import type { RecordedSeries } from "./uplot-chart"

export function metricTabLabel(spec: MetricSpec): string {
  return secondMetricLane(spec) === null ? spec.label : "system.metric.network.label"
}

export function laneChartPoints(data: HourData, lane: string): readonly ChartPoint[] {
  return data.lanePoints.filter((point) => point.lane === lane).map((point) => ({
    segmentId: point.segmentId,
    timestamp: point.timestamp,
    value: point.value,
  }))
}

function normalizedMetricPoints(data: HourData, spec: MetricSpec): readonly ChartPoint[] {
  const selected = normalizedMetricLanes(spec)
  if (selected.length === 0) return []
  const [lane, transform] = selected[0]!
  return data.lanePoints.filter((point) => point.lane === lane).map((point) => ({
    segmentId: point.segmentId, timestamp: point.timestamp,
    ...(point.device === undefined ? {} : { device: point.device }),
    value: point.value === null ? null : transform(point.value),
  }))
}

export function metricPoints(data: HourData, spec: MetricSpec): readonly ChartPoint[] {
  const normalized = normalizedMetricPoints(data, spec)
  if (normalized.length !== 0) return normalized
  if (spec.series !== undefined) {
    const stored = data.points.filter((point) => point.series === spec.series).map(point)
    if (stored.length !== 0) return stored
  }
  if (spec.derive !== undefined) return derivedPoints(data, spec.derive)
  if (spec.section === undefined || spec.field === undefined) return []
  // A raw cumulative column is not a rate.
  if (metricClass(spec) === "cumulative" && !(data.rateColumns?.[spec.section] ?? []).includes(spec.field)) return []
  const field = spec.field
  return buildMetricSamples(sectionRows(data, spec.section), (row) => {
    if (spec.resource !== undefined && asNumber(value(row, "resource")) !== spec.resource) return undefined
    return storedNumber(row, field)
  })
}

const BREAKDOWN_MEMBER_IDS: ReadonlySet<string> = new Set([...CPU_BREAKDOWN_IDS, ...MEMORY_BREAKDOWN_IDS])

export function dockGroupMetrics(
  groupMetrics: readonly MetricSpec[],
  laneId: string | undefined,
): { readonly chips: readonly MetricSpec[]; readonly chartChip: (id: string) => string } {
  const ordinary = groupMetrics.filter((spec) => spec.useOnly !== true)
  groupMetrics = ordinary.length === 0 ? groupMetrics : ordinary
  const offered = groupMetrics.filter((spec) => !INVENTORY_METRIC_IDS.has(spec.id))
  groupMetrics = offered.length === 0 ? groupMetrics : offered
  const members = groupMetrics.filter((spec) => BREAKDOWN_MEMBER_IDS.has(spec.id))
  if (members.length === 0) return { chips: groupMetrics, chartChip: (id) => id }
  const anchor = members.find((spec) => spec.id === laneId) ?? members[0]!
  return {
    chips: groupMetrics.filter((spec) => !BREAKDOWN_MEMBER_IDS.has(spec.id) || spec.id === anchor.id),
    chartChip: (id) => BREAKDOWN_MEMBER_IDS.has(id) ? anchor.id : id,
  }
}

export function resourceBreakdownSeries(
  selectedId: string,
  rows: readonly DataRow[],
  rates: boolean,
  locale: Locale,
  t: Translate,
): readonly RecordedSeries[] {
  if (selectedId === "cpu_actual_frequency") return frequencyBreakdownSeries(rows, "actual_frequency_hz", t)
  if (selectedId === "cpu_scaling_frequency") return frequencyBreakdownSeries(rows, "scaling_cur_freq_hz", t)
  if (selectedId === "device_busy") return deviceBreakdownSeries(rows, "io_time_ms", 0.1, rates, locale)
  if (selectedId === "device_average_queue") return deviceBreakdownSeries(rows, "io_weighted_time_ms", 0.001, rates, locale)
  const ids: readonly string[] = selectedId === "cpu_busy"
    ? CPU_SHARE_BREAKDOWN_IDS
    : CPU_BREAKDOWN_IDS.includes(selectedId as typeof CPU_BREAKDOWN_IDS[number])
      ? CPU_BREAKDOWN_IDS
      : MEMORY_BREAKDOWN_IDS.includes(selectedId as typeof MEMORY_BREAKDOWN_IDS[number]) ? MEMORY_BREAKDOWN_IDS : []
  return ids.flatMap((id, index) => {
    const spec = SYSTEM_METRICS.find((candidate) => candidate.id === id)
    // The prepended usage line owns the first series color.
    const color = BREAKDOWN_COLORS[selectedId === "cpu_busy" ? index + 1 : index]
    if (spec === undefined || color === undefined) return []
    const points = spec.derive === undefined
      ? buildMetricSamples(rows, (row) => spec.field === undefined ? undefined : storedNumber(row, spec.field))
      : derivedRowPoints(rows, spec.derive, rates)
    const format = (reading: number, place: Locale) => metricChartValue(reading, place, spec.unit)
    return [{
      color,
      helpKey: spec.help,
      id,
      label: t(spec.label),
      labelKey: spec.label,
      points,
      scale: spec.unit === "%" ? "percent" as const : "nonnegative" as const,
      tick: format,
      unit: metricChartUnit(spec, locale),
      value: format,
    }]
  })
}

export function metricHistoryRequest(spec: MetricSpec): MetricHistoryRequest | null {
  if (spec.id === "cpu_busy") {
    spec = SYSTEM_METRICS.find((candidate) => candidate.id === "cpu_user") ?? spec
  }
  const section = spec.derive === undefined ? spec.section : DERIVE_INPUTS[spec.derive][0]
  if (section === undefined) return null
  const derivedFields = spec.derive === undefined ? [] : DERIVE_INPUTS[spec.derive][1]
  const pairedFields = spec.id === "network_rx" ? ["tx_bytes"] : []
  const compositionFields = MEMORY_BREAKDOWN_IDS.includes(spec.id as typeof MEMORY_BREAKDOWN_IDS[number]) ? MEMORY_FIELDS : []
  const fields = uniqueStrings([
    ...(spec.field === undefined ? [] : [spec.field]),
    ...derivedFields,
    ...pairedFields,
    ...compositionFields,
    ...(spec.resource === undefined ? [] : ["resource"]),
    ...registry.filter((layout) => layout.logicalName === section).flatMap((layout) => layout.identity),
  ])
  if (fields.length === 0) return null
  return {
    fields,
    section,
    where: spec.resource === undefined ? {} : { resource: String(spec.resource) },
  }
}

export function systemNavigationSections(metric: string | null): readonly string[] {
  const cgroup = cgroupTableSection(metric)
  if (cgroup !== null) return [cgroup, cgroup.replace("_v2_", "_")]
  const spec = SYSTEM_METRICS.find((candidate) => candidate.id === metric)
  const section = spec === undefined ? undefined : metricHistoryRequest(spec)?.section
  if (section !== undefined) return [section]
  const laneSections: Readonly<Record<string, string>> = {
    cpu_stall: "os_psi", memory: "os_meminfo", mem_swap: "os_vmstat",
    disk_busy: "os_diskstats", disk_queue: "os_diskstats", device_busy: "os_diskstats", device_average_queue: "os_diskstats", net_drop: "os_netdev",
  }
  if (metric !== null && laneSections[metric] !== undefined) return [laneSections[metric]!]
  return SYSTEM_NAVIGATION_SECTIONS
}

export function metricRequestKey(hour: number, spec: MetricSpec, request: MetricHistoryRequest): string {
  return JSON.stringify([hour, spec.id, request.section, request.fields, Object.entries(request.where).sort()])
}

export function metricHistoryPoints(spec: MetricSpec, rows: readonly DataRow[]): readonly ChartPoint[] {
  if (spec.derive !== undefined) return derivedRowPoints(rows, spec.derive, false)
  if (spec.field === undefined) return []
  const field = spec.field
  const points = buildMetricSamples(rows, (row) => {
    if (spec.resource !== undefined && asNumber(value(row, "resource")) !== spec.resource) return undefined
    return storedNumber(row, field)
  })
  return metricClass(spec) === "cumulative" ? cumulativeRate(points) : points
}

export function hasMetric(data: HourData, spec: MetricSpec): boolean {
  return metricPoints(data, spec).some((point) => point.value !== null && Number.isFinite(point.value))
}

function derivedPoints(data: HourData, derive: NonNullable<MetricSpec["derive"]>): readonly ChartPoint[] {
  const [section, fields] = DERIVE_INPUTS[derive]
  const announced = data.rateColumns?.[section] ?? []
  const rates = fields.length === 0 ? announced.length !== 0 : fields.some((field) => announced.includes(field))
  return derivedRowPoints(sectionRows(data, section), derive, rates)
}

function derivedRowPoints(rows: readonly DataRow[], derive: NonNullable<MetricSpec["derive"]>, rates: boolean): readonly ChartPoint[] {
  if (derive === "cpu_actual_frequency") return frequencyPoints(rows, "actual_frequency_hz")
  if (derive === "cpu_scaling_frequency") return frequencyPoints(rows, "scaling_cur_freq_hz")
  if (derive.startsWith("cpu_")) return cpuPoints(rows, derive, rates)
  if (derive === "mem_file_cache") return buildMetricSamples(rows, (row) => sumStored(row, ["cached", "buffers"]))
  if (derive === "mem_other") return buildMetricSamples(rows, (row) => difference(row, "mem_total", ["mem_free", "cached", "buffers", "anon_pages", "s_reclaimable", "s_unreclaim"]))
  if (derive === "filesystem_free_min") return aggregateRows(rows, (sampleRows) => {
    const percentages = sampleRows.map((row) => {
      const total = storedNumber(row, "total_bytes")
      const free = storedNumber(row, "free_bytes")
      if (total === undefined || free === undefined) return undefined
      return total === null || free === null || total <= 0 ? null : free / total * 100
    })
    if (percentages.some((number) => number === undefined)) return undefined
    return percentages.some((number) => number === null) ? null : Math.min(...percentages as number[])
  })
  if (derive === "device_busy") return peakDeviceRate(rows, "io_time_ms", rates, 0.1)
  if (derive === "device_average_queue") return peakDeviceRate(rows, "io_weighted_time_ms", rates, 0.001)
  if (derive === "device_count" || derive === "filesystem_count" || derive === "interface_count") return aggregateRows(rows, (sampleRows) => sampleRows.length)
  if (derive === "device_active_io") return aggregateRows(rows, (sampleRows) => sumFields(sampleRows, ["io_in_progress"]))
  if (derive === "network_rx") return cumulativeRate(aggregateRows(rows, (sampleRows) => sumFields(sampleRows, ["rx_bytes"])))
  if (derive === "network_tx") return cumulativeRate(aggregateRows(rows, (sampleRows) => sumFields(sampleRows, ["tx_bytes"])))
  if (derive === "network_errors") return cumulativeRate(aggregateRows(rows, (sampleRows) => sumFields(sampleRows, ["rx_errs", "tx_errs"])))
  return cumulativeRate(aggregateRows(rows, (sampleRows) => sumFields(sampleRows, ["rx_drop", "tx_drop"])))
}

function frequencyPoints(rows: readonly DataRow[], field: string): readonly ChartPoint[] {
  return aggregateRows(rows, (sampleRows) => {
    let weighted = 0
    let online = 0
    let actualSource: string | null = null
    for (const row of sampleRows) {
      const frequency = storedNumber(row, field)
      const count = storedNumber(row, "online_cpus")
      if (frequency === undefined || count === undefined) return undefined
      if (frequency === null || count === null || count < 0) return null
      if (field === "actual_frequency_hz") {
        const source = rawText(value(row, "actual_source"))
        if (source === null) return null
        if (actualSource !== null && actualSource !== source) return null
        actualSource = source
      }
      weighted += frequency * count
      online += count
    }
    return online > 0 ? weighted / online / 1_000_000 : null
  })
}

function frequencyBreakdownSeries(rows: readonly DataRow[], field: string, t: Translate): readonly RecordedSeries[] {
  const metricKey = field === "actual_frequency_hz" ? "system.metric.cpu_actual_frequency" : "system.metric.cpu_scaling_frequency"
  const policies = new Map<string, DataRow[]>()
  for (const row of rows) {
    const id = rawText(value(row, "policy_id"))
    if (id === null) continue
    const stored = policies.get(id) ?? []
    stored.push(row)
    policies.set(id, stored)
  }
  return [...policies.entries()].sort(([left], [right]) => left.localeCompare(right, undefined, { numeric: true })).map(([id, policyRows], index) => ({
    color: BREAKDOWN_COLORS[index % BREAKDOWN_COLORS.length]!,
    helpKey: `${metricKey}.help`,
    id: `cpufreq_policy_${id}`,
    label: t("system.topology.policy", { policy: id }),
    labelKey: `${metricKey}.label`,
    points: buildMetricSamples(policyRows, (row) => {
      const hertz = storedNumber(row, field)
      return hertz === undefined || hertz === null ? hertz : hertz / 1_000_000
    }),
    scale: "nonnegative" as const,
    tick: (reading: number, place: Locale) => measure(reading, place),
    unit: "MHz",
    value: (reading: number, place: Locale) => measure(reading, place, " MHz"),
  }))
}

// Compute counter rates per device before taking the per-instant maximum.
function peakDeviceRate(rows: readonly DataRow[], field: string, rates: boolean, scale: number): readonly ChartPoint[] {
  if (rates) return aggregateRows(rows, (sampleRows) => maxField(sampleRows, field, scale))
  const devices = new Map<string, DataRow[]>()
  for (const row of rows) {
    const key = rawText(value(row, "major")) + ":" + rawText(value(row, "minor"))
    const stored = devices.get(key) ?? []
    stored.push(row)
    devices.set(key, stored)
  }
  const instants = new Map<string, { readonly segmentId: string; readonly timestamp: number; peak: number | null }>()
  for (const deviceRows of devices.values()) {
    for (const point of exactCounterRatePoints(deviceRows, field, scale)) {
      const key = `${point.segmentId}:${point.timestamp}`
      const stored = instants.get(key) ?? { segmentId: point.segmentId, timestamp: point.timestamp, peak: null }
      if (point.value !== null && (stored.peak === null || point.value > stored.peak)) stored.peak = point.value
      instants.set(key, stored)
    }
  }
  return [...instants.values()]
    .sort((left, right) => left.timestamp - right.timestamp || left.segmentId.localeCompare(right.segmentId))
    .map(({ segmentId, timestamp, peak }) => ({ segmentId, timestamp, value: peak }))
}

// Hide all-hour-zero devices unless every device was idle.
function deviceBreakdownSeries(
  rows: readonly DataRow[],
  field: string,
  scale: number,
  rates: boolean,
  locale: Locale,
): readonly RecordedSeries[] {
  const devices = new Map<string, { readonly name: string; readonly rows: DataRow[] }>()
  for (const row of rows) {
    const key = `${rawText(value(row, "major"))}:${rawText(value(row, "minor"))}`
    const stored = devices.get(key) ?? { name: rawText(value(row, "device")) ?? key, rows: [] }
    stored.rows.push(row)
    devices.set(key, stored)
  }
  const series = [...devices.entries()].map(([key, device]) => {
    const points = rates
      ? buildMetricSamples(device.rows, (row) => {
          const stored = storedNumber(row, field)
          return stored === undefined ? undefined : stored === null ? null : stored * scale
        })
      : exactCounterRatePoints(device.rows, field, scale)
    const peak = points.reduce((max, point) => point.value !== null && point.value > max ? point.value : max, 0)
    return { device, key, peak, points }
  })
  const active = series.filter(({ points }) => points.some((point) => point.value !== null && point.value > 0))
  const shown = (active.length === 0 ? series : active).sort((left, right) => right.peak - left.peak || left.key.localeCompare(right.key))
  const percent = scale === 0.1
  const format = percent
    ? (reading: number, place: Locale) => metricChartValue(reading, place, "%")
    : (reading: number, place: Locale) => measure(reading, place)
  return shown.map(({ device, key, points }, index) => ({
    color: BREAKDOWN_COLORS[index % BREAKDOWN_COLORS.length]!,
    helpKey: percent ? "system.field.device_busy.help" : "system.field.average_queue.help",
    id: `device_${key}`,
    label: device.name,
    labelKey: device.name,
    points,
    scale: percent ? "percent" as const : "nonnegative" as const,
    tick: format,
    unit: percent ? "%" : locale === "ru" ? "количество" : "count",
    value: format,
  }))
}

function maxField(rows: readonly DataRow[], field: string, scale: number): number | null | undefined {
  let peak: number | null = null
  for (const row of rows) {
    const stored = storedNumber(row, field)
    if (stored === undefined) return undefined
    if (stored === null) continue
    if (peak === null || stored > peak) peak = stored
  }
  return peak === null ? null : peak * scale
}

function aggregateRows(rows: readonly DataRow[], aggregate: (rows: readonly DataRow[]) => number | null | undefined): readonly ChartPoint[] {
  const groups = new Map<string, { readonly rows: DataRow[]; readonly segmentId: string; readonly timestamp: number }>()
  for (const row of rows) {
    const key = `${row.segmentId}:${row.timestamp}`
    const stored = groups.get(key) ?? { rows: [], segmentId: row.segmentId, timestamp: row.timestamp }
    stored.rows.push(row)
    groups.set(key, stored)
  }
  return buildMetricSamples(
    [...groups.values()].sort((left, right) => left.timestamp - right.timestamp || left.segmentId.localeCompare(right.segmentId)),
    (stored) => aggregate(stored.rows),
  )
}

function sumFields(rows: readonly DataRow[], fields: readonly string[]): number | null | undefined {
  let total = 0
  for (const row of rows) {
    for (const field of fields) {
      const number = storedNumber(row, field)
      if (number === undefined) return undefined
      if (number === null) return null
      total += number
    }
  }
  return total
}

function cpuPoints(rows: readonly DataRow[], derive: NonNullable<MetricSpec["derive"]>, rates: boolean): readonly ChartPoint[] {
  const fields = ["user", "nice", "system", "idle", "iowait", "irq", "softirq", "steal"] as const
  const groups = new Map<string, { readonly rows: DataRow[]; readonly segmentId: string; readonly timestamp: number }>()
  for (const row of rows) {
    if (asNumber(value(row, "scope")) !== 0) continue
    const key = `${row.segmentId}:${row.timestamp}`
    const stored = groups.get(key) ?? { rows: [], segmentId: row.segmentId, timestamp: row.timestamp }
    stored.rows.push(row)
    groups.set(key, stored)
  }
  const points: ChartPoint[] = []
  let previous: readonly number[] | null = null
  for (const group of [...groups.values()].sort((left, right) => left.timestamp - right.timestamp || left.segmentId.localeCompare(right.segmentId))) {
    const online = new Set(group.rows.flatMap((row) => {
      const id = asNumber(value(row, "cpu_id"))
      return id === null || id < 0 ? [] : [id]
    })).size
    if (derive === "cpu_capacity") {
      points.push({ segmentId: group.segmentId, timestamp: group.timestamp, value: online > 0 ? online : null })
      continue
    }
    const aggregate = group.rows.find((row) => asNumber(value(row, "cpu_id")) === -1)
    if (aggregate === undefined) continue
    const counters = fields.map((field) => storedNumber(aggregate, field))
    if (!counters.every((counter): counter is number => counter !== null && counter !== undefined)) {
      previous = null
      points.push({ segmentId: group.segmentId, timestamp: group.timestamp, value: null })
      continue
    }
    const deltas = rates ? counters : previous === null ? null : counters.map((counter, index) => counter - previous![index]!)
    previous = counters
    points.push({ segmentId: group.segmentId, timestamp: group.timestamp, value: deltas === null ? null : cpuValue(deltas, derive, online) })
  }
  return points
}

function cpuValue(parts: readonly number[], derive: NonNullable<MetricSpec["derive"]>, online: number): number | null {
  if (parts.some((part) => part < 0 || !Number.isFinite(part))) return null
  const total = parts.reduce((sum, part) => sum + part, 0)
  if (total <= 0) return null
  const values: Readonly<Record<string, number>> = {
    cpu_user: parts[0]! + parts[1]!, cpu_system: parts[2]!, cpu_idle: parts[3]!, cpu_iowait: parts[4]!,
    cpu_irq: parts[5]! + parts[6]!, cpu_steal: parts[7]!,
  }
  if (derive === "cpu_used_cores") return online <= 0 ? null : online * (total - parts[3]! - parts[4]!) / total
  const selected = values[derive]
  return selected === undefined ? null : selected / total * 100
}

export function currentValue(data: HourData, spec: MetricSpec, cursor: number, locale: Locale): string {
  return currentPointValue(metricPoints(data, spec), cursor, locale, spec.unit)
}

export function currentPointValue(points: readonly ChartPoint[], cursor: number, locale: Locale, unit: string): string {
  return metricValue(readingAt(points, cursor), locale, unit)
}

export function metricValue(value: Cell, locale: Locale, unit: string): string {
  if (unit === "%") return humanPercent(value, locale)
  if (unit === " cores") return humanCores(value, locale)
  if (unit === " KiB") return humanBytes(asNumber(value) === null ? null : (asNumber(value) ?? 0) * 1024, locale)
  if (unit === " B") return humanBytes(value, locale, "/s")
  return measure(value, locale, unit)
}

export function metricChartValue(value: number, locale: Locale, unit: string): string {
  if (unit === "%") return humanPercent(value, locale)
  if (unit === " cores") return humanCores(value, locale)
  if (unit === " KiB") return humanBytes(value * 1024, locale)
  if (unit === " B") return humanBytes(value, locale, "/s")
  return measure(value, locale)
}

export function fallbackMetric(logicalName: string): string | null {
  if (logicalName === "os_cpu" || logicalName === "os_stat") return "cpu_used_cores"
  if (logicalName === "os_loadavg") return "load1"
  if (logicalName === "os_meminfo") return "mem_available"
  if (logicalName === "os_vmstat") return "oom_kill"
  return logicalName === "health" ? "health" : null
}
